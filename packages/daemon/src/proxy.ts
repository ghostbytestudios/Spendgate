import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import {
  estimateRequest,
  extractUsage,
  formatUsd,
  microsToUsd,
  priceTokens,
  PROVIDERS,
  redact,
  UsageAccumulator,
  type CapDecision,
  type KeyStore,
  type PricingTable,
  type ProviderId,
  type Store,
  type TokenUsage,
  type UsageEstimate,
} from '@spndr/core';
import { prepareBody } from './body.js';
import { errorBody, hasRequestBody, headerValue, readBody, sendJson } from './http.js';
import type { ApprovalQueue } from './approvals.js';
import type { EventHub } from './events.js';
import type { Logger } from './logger.js';
import { joinUpstream, type ProviderRoute } from './route.js';

/** Silence allowed while a non-streaming upstream call is in progress. */
const REQUEST_IDLE_MS = 120_000;
/** Silence allowed while a streaming upstream call is in progress. */
const STREAM_IDLE_MS = 10 * 60 * 1000;
/** Wall-clock cap for a non-streaming call that keeps making progress. */
const REQUEST_HARD_MS = 10 * 60 * 1000;
/** Wall-clock cap for a stream that keeps making progress. */
const STREAM_HARD_MS = 30 * 60 * 1000;

const RESPONSE_DROP = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-encoding',
  'content-length',
  'upgrade',
  'trailer',
]);
const REQUEST_DROP = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'authorization',
  'x-api-key',
  'proxy-authorization',
  'proxy-authenticate',
]);

export interface ProxyContext {
  store: Store;
  keystore: KeyStore;
  pricing: PricingTable;
  logger: Logger;
  events: EventHub;
  approvals: ApprovalQueue;
  upstreams: Record<ProviderId, string>;
  fetchImpl: typeof fetch;
  inflight: Set<AbortController>;
  now: () => Date;
  /** Idle timeout for a non-streaming upstream call. Defaults to 120 seconds. */
  requestTimeoutMs?: number;
  /** Idle timeout for a streaming upstream call. Defaults to 10 minutes. */
  streamTimeoutMs?: number;
  /** Hard cap for a non-streaming call. Defaults to 10 minutes. */
  requestHardTimeoutMs?: number;
  /** Hard cap for a streaming call. Defaults to 30 minutes. */
  streamHardTimeoutMs?: number;
}

type AbortReason = 'timeout' | 'client';

interface UpstreamProgress {
  usage: TokenUsage | null;
  outputBytes: number;
}

export async function proxyRequest(
  context: ProxyContext,
  route: ProviderRoute,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const requestId = randomUUID();
  res.setHeader('x-spndr-request-id', requestId);
  const token = extractAppToken(req);
  if (!token) {
    sendJson(
      res,
      401,
      errorBody(
        'unauthorized',
        'Missing Spndr app token. Send Authorization: Bearer spndr_... (or x-api-key).',
      ),
    );
    return;
  }
  const app = context.store.findAppByToken(token);
  if (!app) {
    sendJson(
      res,
      401,
      errorBody('unauthorized', 'Unknown Spndr app token. Create one with: spndr apps add <name>'),
    );
    return;
  }

  let raw: Buffer;
  try {
    raw = await readBody(req);
  } catch (error) {
    const tooLarge = error instanceof Error && error.name === 'PayloadTooLarge';
    sendJson(
      res,
      tooLarge ? 413 : 400,
      errorBody(
        tooLarge ? 'request_too_large' : 'bad_request',
        error instanceof Error ? error.message : 'Bad request',
      ),
    );
    return;
  }

  const prepared = prepareBody(route.provider, raw, headerValue(req.headers['content-type']));
  const estimate = estimateRequest(
    route.provider,
    prepared.json,
    prepared.raw.length,
    context.pricing,
  );
  const info = PROVIDERS[route.provider];
  let providerKey: string | null = null;
  if (info.auth !== 'none') {
    providerKey = await context.keystore.get(route.provider);
    if (!providerKey) {
      context.store.insertUsage(
        usageFrom(app, route.provider, estimate, requestId, {
          status: 'rejected',
          httpStatus: 401,
          costMicros: 0,
          costSource: 'none',
          inputTokens: 0,
          outputTokens: 0,
        }),
      );
      sendJson(
        res,
        401,
        errorBody(
          'provider_key_missing',
          `No ${info.label} key is stored in the OS keychain. Run: spndr keys add ${route.provider}`,
        ),
      );
      return;
    }
  }

  const reservation = context.store.tryReserve({
    appId: app.id,
    estimateMicros: estimate.costMicros,
    now: context.now(),
  });
  if (!reservation.ok) {
    context.store.insertUsage(
      usageFrom(app, route.provider, estimate, requestId, {
        status: 'rejected',
        httpStatus: 402,
        costMicros: 0,
        costSource: 'none',
      }),
    );
    sendJson(res, 402, capBody(app.name, reservation));
    context.logger.info(
      `rejected provider=${route.provider} app=${app.name} period=${reservation.period} request=${requestId}`,
    );
    context.events.publish({
      type: 'request.rejected',
      at: new Date().toISOString(),
      app: app.name,
      provider: route.provider,
      reason: 'spend_cap_exceeded',
      requestId,
    });
    return;
  }

  const reservationId = reservation.reservationId;
  if (!reservationId) throw new Error('missing reservation');

  let abortReason: AbortReason | null = null;
  let approvalId: string | null = null;
  let controller: AbortController | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  let upstreamCalled = false;
  const progress: UpstreamProgress = { usage: null, outputBytes: 0 };
  const pauseIdle = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = undefined;
  };

  const onDisconnect = (): void => {
    if (res.writableEnded || res.writableFinished) return;
    if (!abortReason) abortReason = 'client';
    if (approvalId) context.approvals.decide(approvalId, 'denied');
    controller?.abort();
    if (req.socket && !req.socket.destroyed) req.socket.destroy();
  };
  res.on('close', onDisconnect);

  const touch = (): void => {
    if (abortReason) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(
      () => {
        if (!abortReason) abortReason = 'timeout';
        controller?.abort();
      },
      idleMs(context, prepared.stream),
    );
  };

  try {
    const rule = context.store.getApprovalRule(app.id);
    if (rule && estimate.costMicros > rule.aboveMicros) {
      const approval = context.store.createApproval({
        appId: app.id,
        appName: app.name,
        provider: route.provider,
        model: estimate.model,
        estimateMicros: estimate.costMicros,
        timeoutMs: rule.timeoutMs,
        now: context.now(),
      });
      context.events.publish({
        type: 'approval.requested',
        at: approval.createdAt,
        id: approval.id,
        app: app.name,
        provider: route.provider,
        model: estimate.model,
        estimateMicros: estimate.costMicros,
        expiresAt: approval.expiresAt,
      });
      approvalId = approval.id;
      const pending = context.approvals.hold(approval.id, rule.timeoutMs);
      if (abortReason === 'client' || res.destroyed) {
        context.approvals.decide(approval.id, 'denied');
      }
      const decision = await pending;
      approvalId = null;
      const clientLeft = abortReason === 'client' || res.destroyed;
      const status = clientLeft
        ? 'denied'
        : decision === 'allowed'
          ? 'allowed'
          : decision === 'denied'
            ? 'denied'
            : 'expired';
      context.store.resolveApproval(approval.id, status);
      context.events.publish({
        type: 'approval.resolved',
        at: new Date().toISOString(),
        id: approval.id,
        app: app.name,
        decision: status,
      });
      if (decision !== 'allowed' || clientLeft) {
        releaseRejected(context, reservationId, app, route.provider, estimate, requestId, {
          httpStatus: clientLeft ? 499 : 403,
          costMicros: 0,
          costSource: 'none',
          inputTokens: 0,
          outputTokens: 0,
        });
        if (!clientLeft) {
          sendJson(
            res,
            403,
            errorBody(
              decision === 'expired' ? 'approval_expired' : 'approval_denied',
              decision === 'expired'
                ? `No one approved this ${info.label} request before the timeout, so Spndr denied it.`
                : `This ${info.label} request was denied.`,
              { approvalId: approval.id, app: app.name },
            ),
          );
        }
        return;
      }
    }

    if (abortReason === 'client' || res.destroyed) {
      releaseRejected(context, reservationId, app, route.provider, estimate, requestId, {
        httpStatus: 499,
        costMicros: 0,
        costSource: 'none',
        inputTokens: 0,
        outputTokens: 0,
      });
      return;
    }

    controller = new AbortController();
    context.inflight.add(controller);
    hardTimer = setTimeout(
      () => {
        if (!abortReason) abortReason = 'timeout';
        controller?.abort();
      },
      hardMs(context, prepared.stream),
    );
    touch();

    const upstreamUrl = joinUpstream(
      context.upstreams[route.provider],
      route.rest,
      req.url ?? route.rest,
    );
    const headers = buildUpstreamHeaders(req, route.provider, providerKey);
    upstreamCalled = true;
    const upstream = await context.fetchImpl(upstreamUrl, {
      method: req.method,
      headers,
      body: hasRequestBody(req.method) ? new Uint8Array(prepared.raw) : undefined,
      signal: controller.signal,
    });
    touch();
    const observed = await pipeUpstream(
      upstream,
      res,
      prepared.stream,
      controller.signal,
      touch,
      pauseIdle,
      progress,
    );
    const settled = settleCost(
      context.pricing,
      route.provider,
      estimate,
      observed,
      upstream.status,
    );
    context.store.settle({
      reservationId,
      ...usageFrom(app, route.provider, estimate, requestId, {
        status: upstream.status >= 400 ? 'error' : 'ok',
        httpStatus: upstream.status,
        ...settled,
      }),
    });
    context.logger.info(
      `proxy provider=${route.provider} app=${app.name} model=${estimate.model} status=${upstream.status} costMicros=${settled.costMicros} request=${requestId}`,
    );
    publishUsage(context, app.name, route.provider, estimate.model, requestId, {
      ...settled,
      status: upstream.status >= 400 ? 'error' : 'ok',
      httpStatus: upstream.status,
    });
  } catch (error) {
    if (!upstreamCalled) {
      context.store.release(reservationId);
      throw error;
    }
    if (!abortReason && (res.destroyed || !res.writable)) abortReason = 'client';
    const httpStatus = abortReason === 'client' ? 499 : abortReason === 'timeout' ? 504 : 502;
    const message =
      abortReason === 'client'
        ? `Client abort (499) before the ${info.label} response finished.`
        : abortReason === 'timeout'
          ? `The ${info.label} request timed out.`
          : error instanceof Error
            ? error.message
            : 'The upstream request failed.';
    const settled = settleInterrupted(context.pricing, route.provider, estimate, progress);
    try {
      context.store.settle({
        reservationId,
        ...usageFrom(app, route.provider, estimate, requestId, {
          status: 'error',
          httpStatus,
          ...settled,
        }),
      });
    } catch {
      context.store.release(reservationId);
    }
    const line = `proxy provider=${route.provider} app=${app.name} model=${estimate.model} status=${httpStatus} costMicros=${settled.costMicros} request=${requestId} ${redact(message)}`;
    if (abortReason === 'client') context.logger.info(line);
    else context.logger.error(line);
    publishUsage(context, app.name, route.provider, estimate.model, requestId, {
      ...settled,
      status: 'error',
      httpStatus,
    });
    if (abortReason === 'client') {
      if (!res.destroyed) res.destroy();
    } else if (!res.headersSent && !res.destroyed) {
      sendJson(
        res,
        httpStatus,
        errorBody(
          abortReason === 'timeout' ? 'upstream_timeout' : 'upstream_unreachable',
          redact(message),
          {
            provider: route.provider,
          },
        ),
      );
    } else if (!res.writableEnded && !res.destroyed) {
      try {
        res.end();
      } catch {
        // The socket is already gone.
      }
    }
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    if (hardTimer) clearTimeout(hardTimer);
    res.off('close', onDisconnect);
    if (controller) context.inflight.delete(controller);
  }
}

function idleMs(context: ProxyContext, stream: boolean): number {
  return stream
    ? (context.streamTimeoutMs ?? STREAM_IDLE_MS)
    : (context.requestTimeoutMs ?? REQUEST_IDLE_MS);
}

function hardMs(context: ProxyContext, stream: boolean): number {
  return stream
    ? (context.streamHardTimeoutMs ?? STREAM_HARD_MS)
    : (context.requestHardTimeoutMs ?? REQUEST_HARD_MS);
}

function extractAppToken(req: IncomingMessage): string | null {
  const authorization = headerValue(req.headers.authorization);
  if (authorization && /^bearer\s+/i.test(authorization)) {
    return authorization.replace(/^bearer\s+/i, '').trim();
  }
  const apiKey = headerValue(req.headers['x-api-key']);
  if (apiKey) return apiKey.trim();
  return null;
}

function buildUpstreamHeaders(
  req: IncomingMessage,
  provider: ProviderId,
  key: string | null,
): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (REQUEST_DROP.has(name.toLowerCase()) || value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, value);
    }
  }
  const auth = PROVIDERS[provider].auth;
  if (auth === 'bearer' && key) headers.set('authorization', `Bearer ${key}`);
  if (auth === 'x-api-key' && key) headers.set('x-api-key', key);
  if (provider === 'anthropic' && !headers.has('anthropic-version')) {
    headers.set('anthropic-version', '2023-06-01');
  }
  return headers;
}

async function pipeUpstream(
  upstream: Response,
  res: ServerResponse,
  clientAskedForStream: boolean,
  signal: AbortSignal,
  onActivity: () => void,
  pauseIdle: () => void,
  progress: UpstreamProgress,
): Promise<TokenUsage | null> {
  const contentType = upstream.headers.get('content-type') ?? '';
  const stream = clientAskedForStream || contentType.includes('text/event-stream');
  if (!res.headersSent) {
    for (const [key, value] of upstream.headers) {
      if (RESPONSE_DROP.has(key.toLowerCase())) continue;
      res.setHeader(key, value);
    }
    res.writeHead(upstream.status);
  }
  if (!upstream.body) {
    endResponse(res);
    return null;
  }
  const reader = upstream.body.getReader();
  try {
    if (!stream) return await readBuffered(reader, res, signal, onActivity, progress, contentType);
    return await readStream(reader, res, signal, onActivity, pauseIdle, progress);
  } finally {
    await reader.cancel().catch(() => undefined);
    try {
      reader.releaseLock();
    } catch {
      // cancel() already released the reader.
    }
  }
}

async function readBuffered(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  res: ServerResponse,
  signal: AbortSignal,
  onActivity: () => void,
  progress: UpstreamProgress,
  contentType: string,
): Promise<TokenUsage | null> {
  const chunks: Uint8Array[] = [];
  while (true) {
    const { done, value } = await readWithSignal(reader, signal);
    if (done) break;
    if (!value) continue;
    onActivity();
    progress.outputBytes += value.byteLength;
    chunks.push(value);
  }
  const bytes = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
  progress.usage = usageFromBuffer(bytes, contentType);
  endResponse(res, bytes);
  return progress.usage;
}

async function readStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  res: ServerResponse,
  signal: AbortSignal,
  onActivity: () => void,
  pauseIdle: () => void,
  progress: UpstreamProgress,
): Promise<TokenUsage | null> {
  const accumulator = new UsageAccumulator();
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await readWithSignal(reader, signal);
      if (done) break;
      if (!value) continue;
      onActivity();
      progress.outputBytes += value.byteLength;
      accumulator.push(decoder.decode(value, { stream: true }));
      if (!writeChunk(res, value) && res.writableNeedDrain) {
        pauseIdle();
        try {
          await waitForDrain(res, signal);
        } finally {
          onActivity();
        }
      }
    }
    accumulator.push(decoder.decode());
  } finally {
    progress.usage = accumulator.finish();
  }
  endResponse(res);
  return progress.usage;
}

function writeChunk(res: ServerResponse, value: Uint8Array): boolean {
  if (res.destroyed || res.writableEnded || !res.writable) {
    throw clientAbortError();
  }
  return res.write(Buffer.from(value));
}

function endResponse(res: ServerResponse, body?: Buffer): void {
  if (res.writableEnded || res.destroyed || !res.writable) return;
  try {
    if (body) res.end(body);
    else res.end();
  } catch {
    // The client went away as the body finished.
  }
}

function readWithSignal(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal.aborted) return Promise.reject(clientAbortError());
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener('abort', onAbort);
      void reader.cancel().catch(() => undefined);
      reject(clientAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    reader.read().then(
      (result) => {
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : clientAbortError());
      },
    );
  });
}

function waitForDrain(res: ServerResponse, signal: AbortSignal): Promise<void> {
  if (signal.aborted || res.destroyed || res.writableEnded || !res.writable) {
    return Promise.reject(clientAbortError());
  }
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      res.off('drain', onDrain);
      res.off('close', onStop);
      res.off('error', onStop);
      signal.removeEventListener('abort', onStop);
    };
    const onDrain = (): void => {
      cleanup();
      resolve();
    };
    const onStop = (): void => {
      cleanup();
      reject(clientAbortError());
    };
    res.on('drain', onDrain);
    res.on('close', onStop);
    res.on('error', onStop);
    signal.addEventListener('abort', onStop, { once: true });
  });
}

function clientAbortError(): Error {
  const error = new Error('The client disconnected.');
  error.name = 'AbortError';
  return error;
}

function usageFromBuffer(bytes: Buffer, contentType: string): TokenUsage | null {
  if (!contentType.includes('json') && !bytes[0]) return null;
  if (bytes.length === 0) return null;
  if (bytes[0] !== 0x7b && bytes[0] !== 0x5b) return null;
  try {
    return extractUsage(JSON.parse(bytes.toString('utf8')) as unknown);
  } catch {
    return null;
  }
}

function tokensFromBytes(bytes: number): number {
  if (bytes <= 0) return 0;
  return Math.ceil(bytes / 4);
}

/**
 * A call that reached the provider is never settled at zero. Partial usage
 * wins. Otherwise charge the reserved estimate, and more when the bytes
 * already streamed imply a larger output than that estimate.
 */
function settleInterrupted(
  pricing: PricingTable,
  provider: ProviderId,
  estimate: UsageEstimate,
  progress: UpstreamProgress,
): {
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
  costSource: 'usage' | 'estimate';
} {
  const observed = progress.usage;
  if (observed && (observed.inputTokens > 0 || observed.outputTokens > 0)) {
    return {
      inputTokens: observed.inputTokens,
      outputTokens: observed.outputTokens,
      costMicros: priceTokens(
        pricing,
        provider,
        estimate.model,
        observed.inputTokens,
        observed.outputTokens,
      ),
      costSource: 'usage',
    };
  }
  const outputTokens = Math.max(estimate.outputTokens, tokensFromBytes(progress.outputBytes));
  const inputTokens = estimate.inputTokens;
  const priced = priceTokens(pricing, provider, estimate.model, inputTokens, outputTokens);
  return {
    inputTokens,
    outputTokens,
    costMicros: Math.max(estimate.costMicros, priced),
    costSource: 'estimate',
  };
}

function settleCost(
  pricing: PricingTable,
  provider: ProviderId,
  estimate: UsageEstimate,
  observed: TokenUsage | null,
  httpStatus: number,
): {
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
  costSource: 'usage' | 'estimate' | 'none';
} {
  if (observed) {
    return {
      inputTokens: observed.inputTokens,
      outputTokens: observed.outputTokens,
      costMicros: priceTokens(
        pricing,
        provider,
        estimate.model,
        observed.inputTokens,
        observed.outputTokens,
      ),
      costSource: 'usage',
    };
  }
  if (httpStatus >= 400) {
    return { inputTokens: 0, outputTokens: 0, costMicros: 0, costSource: 'none' };
  }
  return {
    inputTokens: estimate.inputTokens,
    outputTokens: estimate.outputTokens,
    costMicros: estimate.costMicros,
    costSource: 'estimate',
  };
}

function usageFrom(
  app: { id: string; name: string },
  provider: ProviderId,
  estimate: UsageEstimate,
  requestId: string,
  patch: {
    status: 'ok' | 'error' | 'rejected';
    httpStatus: number;
    costMicros?: number;
    costSource?: 'usage' | 'estimate' | 'none';
    inputTokens?: number;
    outputTokens?: number;
  },
) {
  return {
    appId: app.id,
    appName: app.name,
    provider,
    model: estimate.model,
    inputTokens: patch.inputTokens ?? estimate.inputTokens,
    outputTokens: patch.outputTokens ?? estimate.outputTokens,
    costMicros: patch.costMicros ?? 0,
    costSource: patch.costSource ?? 'none',
    status: patch.status,
    httpStatus: patch.httpStatus,
    requestId,
  };
}

function releaseRejected(
  context: ProxyContext,
  reservationId: string,
  app: { id: string; name: string },
  provider: ProviderId,
  estimate: UsageEstimate,
  requestId: string,
  patch: {
    httpStatus: number;
    costMicros: number;
    costSource: 'none';
    inputTokens: number;
    outputTokens: number;
  },
): void {
  context.store.release(reservationId);
  context.store.insertUsage(
    usageFrom(app, provider, estimate, requestId, {
      status: 'rejected',
      ...patch,
    }),
  );
}

function publishUsage(
  context: ProxyContext,
  app: string,
  provider: ProviderId,
  model: string,
  requestId: string,
  settled: {
    inputTokens: number;
    outputTokens: number;
    costMicros: number;
    status: string;
    httpStatus: number;
  },
): void {
  context.events.publish({
    type: 'usage.recorded',
    at: new Date().toISOString(),
    app,
    provider,
    model,
    inputTokens: settled.inputTokens,
    outputTokens: settled.outputTokens,
    costMicros: settled.costMicros,
    status: settled.status,
    httpStatus: settled.httpStatus,
    requestId,
  });
}

function capBody(appName: string, decision: Extract<CapDecision, { ok: false }>): unknown {
  const capUsd = microsToUsd(decision.capMicros);
  const spentUsd = microsToUsd(decision.spentMicros);
  const estimateUsd = microsToUsd(decision.estimateMicros);
  const period = decision.period;
  return errorBody(
    'spend_cap_exceeded',
    `This request would exceed the ${period} spend cap for ${appName}. Cap ${formatUsd(decision.capMicros)}, already used ${formatUsd(decision.spentMicros)} (including in-flight requests), this request estimates ${formatUsd(decision.estimateMicros)}.`,
    {
      app: appName,
      period,
      capUsd,
      spentUsd,
      estimateUsd,
    },
  );
}
