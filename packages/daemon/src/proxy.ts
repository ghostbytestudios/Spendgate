import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import {
  costAfterFailure,
  estimateRequest,
  extractUsage,
  fitEstimateToHeadroom,
  formatUsd,
  isRecord,
  microsToUsd,
  priceObserved,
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
import { prepareBody, type PreparedBody } from './body.js';
import { errorBody, hasRequestBody, headerValue, readBody, sendJson } from './http.js';
import type { ApprovalQueue } from './approvals.js';
import type { EventHub } from './events.js';
import type { Logger } from './logger.js';
import { isPriceablePath, joinUpstream, type ProviderRoute } from './route.js';

const IDLE_TIMEOUT_MS = 120_000;
const HARD_TIMEOUT_MS = 10 * 60 * 1000;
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
  'keep-alive',
  'content-length',
  'transfer-encoding',
  'te',
  'trailers',
  'trailer',
  'upgrade',
  'expect',
  'authorization',
  'x-api-key',
  'proxy-authorization',
  'proxy-authenticate',
  'cookie',
  'origin',
  'referer',
  'referrer',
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
  requestTimeoutMs?: number;
  streamTimeoutMs?: number;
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

  if (!isPriceablePath(route.provider, route.rest)) {
    sendJson(
      res,
      403,
      errorBody(
        'path_not_priced',
        `Spndr does not price ${route.rest}. Allowed paths are chat completions, responses, messages, embeddings, and Ollama chat, generate, and embeddings.`,
      ),
    );
    return;
  }

  let prepared = prepareBody(
    route.provider,
    raw,
    headerValue(req.headers['content-type']),
    route.rest,
  );
  const headroom = context.store.headroomMicros(app.id, context.now());
  const estimate = fitEstimateToHeadroom(
    estimateRequest(route.provider, prepared.json, prepared.raw.length, context.pricing),
    context.pricing,
    route.provider,
    headroom,
  );
  prepared = applyOutputLimit(prepared, estimate.outputTokens, headroom !== null);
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

  const rule = context.store.getApprovalRule(app.id);
  const holdMs =
    rule && estimate.costMicros > rule.aboveMicros
      ? rule.timeoutMs + 15 * 60 * 1000
      : prepared.stream || ollamaStreamsByDefault(route.provider, prepared.json)
        ? 15 * 60 * 1000
        : 30 * 60 * 1000;
  const reservation = context.store.tryReserve({
    appId: app.id,
    estimateMicros: estimate.costMicros,
    now: context.now(),
    holdMs,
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

  let clientLeft = false;
  const noteClientLeft = (): void => {
    clientLeft = true;
  };
  res.on('close', noteClientLeft);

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
    if (clientLeft) {
      context.approvals.decide(approval.id, 'denied');
    }
    const decision = clientLeft
      ? 'denied'
      : await context.approvals.hold(approval.id, rule.timeoutMs);
    const status =
      decision === 'allowed' ? 'allowed' : decision === 'denied' ? 'denied' : 'expired';
    context.store.resolveApproval(approval.id, status);
    context.events.publish({
      type: 'approval.resolved',
      at: new Date().toISOString(),
      id: approval.id,
      app: app.name,
      decision: status,
    });
    if (decision !== 'allowed') {
      context.store.release(reservation.reservationId ?? '');
      context.store.insertUsage(
        usageFrom(app, route.provider, estimate, requestId, {
          status: 'rejected',
          httpStatus: 403,
          costMicros: 0,
          costSource: 'none',
        }),
      );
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
      return;
    }
  }

  const controller = new AbortController();
  context.inflight.add(controller);
  const streaming = prepared.stream || ollamaStreamsByDefault(route.provider, prepared.json);
  const abortReason: { value: 'client' | 'timeout' } = { value: 'timeout' };
  const idleMs = context.requestTimeoutMs ?? IDLE_TIMEOUT_MS;
  const hardMs = context.streamTimeoutMs ?? HARD_TIMEOUT_MS;
  let idleTimer = setTimeout(() => controller.abort(), streaming ? idleMs : idleMs);
  const hardTimer = setTimeout(() => controller.abort(), hardMs);
  const bumpIdle = (): void => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => controller.abort(), idleMs);
  };
  const onClose = (): void => {
    if (res.writableEnded) return;
    abortReason.value = 'client';
    clientLeft = true;
    controller.abort();
  };
  res.on('close', onClose);

  try {
    const upstreamUrl = joinUpstream(
      context.upstreams[route.provider],
      route.rest,
      req.url ?? route.rest,
    );
    const headers = buildUpstreamHeaders(req, route.provider, providerKey);
    const upstream = await context.fetchImpl(upstreamUrl, {
      method: req.method,
      headers,
      body: hasRequestBody(req.method) ? new Uint8Array(prepared.raw) : undefined,
      signal: controller.signal,
    });
    const observed = await pipeUpstream(upstream, res, streaming, bumpIdle);
    const settled = settleCost(
      context.pricing,
      route.provider,
      estimate,
      observed,
      upstream.status,
    );
    const reservationId = reservation.reservationId;
    if (!reservationId) throw new Error('missing reservation');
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
    context.events.publish({
      type: 'usage.recorded',
      at: new Date().toISOString(),
      app: app.name,
      provider: route.provider,
      model: estimate.model,
      inputTokens: settled.inputTokens,
      outputTokens: settled.outputTokens,
      costMicros: settled.costMicros,
      status: upstream.status >= 400 ? 'error' : 'ok',
      httpStatus: upstream.status,
      requestId,
    });
  } catch (error) {
    const aborted = controller.signal.aborted;
    const clientAbort = abortReason.value === 'client';
    const message = clientAbort
      ? `The client closed the ${info.label} request.`
      : aborted
        ? `The ${info.label} request timed out.`
        : error instanceof Error
          ? error.message
          : 'The upstream request failed.';
    const reservationId = reservation.reservationId;
    const charged = costAfterFailure(estimate, null, null);
    if (reservationId) {
      try {
        context.store.settle({
          reservationId,
          ...usageFrom(app, route.provider, estimate, requestId, {
            status: 'error',
            httpStatus: clientAbort ? 499 : aborted ? 504 : 502,
            costMicros: charged.costMicros,
            costSource: charged.costSource,
            inputTokens: charged.inputTokens,
            outputTokens: charged.outputTokens,
          }),
        });
      } catch {
        context.store.release(reservationId);
      }
    }
    context.logger.error(
      `upstream provider=${route.provider} app=${app.name} request=${requestId} ${redact(message)}`,
    );
    if (!res.headersSent) {
      sendJson(
        res,
        clientAbort ? 499 : aborted ? 504 : 502,
        errorBody(
          clientAbort ? 'client_closed' : aborted ? 'upstream_timeout' : 'upstream_unreachable',
          redact(message),
          { provider: route.provider },
        ),
      );
    } else if (!res.writableEnded) {
      res.end();
    }
  } finally {
    clearTimeout(idleTimer);
    clearTimeout(hardTimer);
    res.off('close', onClose);
    context.inflight.delete(controller);
  }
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
    const lower = name.toLowerCase();
    if (
      REQUEST_DROP.has(lower) ||
      lower.startsWith('proxy-') ||
      lower.startsWith('sec-fetch-') ||
      value === undefined
    ) {
      continue;
    }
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

function ollamaStreamsByDefault(provider: ProviderId, json: unknown): boolean {
  return provider === 'ollama' && (!isRecord(json) || json.stream !== false);
}

async function pipeUpstream(
  upstream: Response,
  res: ServerResponse,
  clientAskedForStream: boolean,
  onBytes: () => void,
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
    res.end();
    return null;
  }
  if (!stream) {
    const bytes = Buffer.from(await upstream.arrayBuffer());
    res.end(bytes);
    const type = contentType;
    if (!type.includes('json') && !bytes[0]) return null;
    if (bytes.length === 0) return null;
    if (bytes[0] !== 0x7b && bytes[0] !== 0x5b) return null;
    try {
      return extractUsage(JSON.parse(bytes.toString('utf8')) as unknown);
    } catch {
      return null;
    }
  }
  const accumulator = new UsageAccumulator();
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      onBytes();
      accumulator.push(decoder.decode(value, { stream: true }));
      if (!res.write(Buffer.from(value))) await waitForDrain(res);
    }
    accumulator.push(decoder.decode());
  } finally {
    reader.releaseLock();
  }
  res.end();
  return accumulator.finish();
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
      costMicros: priceObserved(pricing, provider, estimate.model, observed),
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

function applyOutputLimit(
  prepared: PreparedBody,
  outputTokens: number,
  capped: boolean,
): PreparedBody {
  if (!capped || !isRecord(prepared.json)) return prepared;
  const json = { ...prepared.json };
  const current = currentOutputLimit(json);
  if (current !== null && current <= outputTokens) return prepared;
  if ('max_output_tokens' in json) json.max_output_tokens = outputTokens;
  else if ('max_completion_tokens' in json) json.max_completion_tokens = outputTokens;
  else json.max_tokens = outputTokens;
  return { ...prepared, json, raw: Buffer.from(JSON.stringify(json)) };
}

function currentOutputLimit(json: Record<string, unknown>): number | null {
  for (const key of ['max_completion_tokens', 'max_tokens', 'max_output_tokens']) {
    const value = json[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value);
  }
  return null;
}

async function waitForDrain(res: ServerResponse): Promise<void> {
  if (res.writableEnded || res.destroyed) {
    throw new Error('The client closed the connection.');
  }
  await Promise.race([
    once(res, 'drain'),
    once(res, 'close').then(() => {
      throw new Error('The client closed the connection.');
    }),
  ]);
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
