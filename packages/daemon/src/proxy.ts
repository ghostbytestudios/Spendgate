import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import {
  classifyEndpoint,
  estimateRequest,
  extractUsage,
  formatUsd,
  isRecord,
  microsToUsd,
  priceTokens,
  PROVIDERS,
  redact,
  UsageAccumulator,
  usdToMicros,
  type CapDecision,
  type EndpointKind,
  type KeyStore,
  type PricingTable,
  type ProviderId,
  type Store,
  type TokenUsage,
  type UsageEstimate,
} from '@spndr/core';
import { prepareBody } from './body.js';
import { applyOutputLimit, isGenerationRequest, quoteCappedGeneration } from './output-limit.js';
import { errorBody, hasRequestBody, headerValue, readBody, sendJson } from './http.js';
import type { ApprovalQueue } from './approvals.js';
import type { EventHub } from './events.js';
import type { Logger } from './logger.js';
import { joinUpstream, type ProviderRoute } from './route.js';

const REQUEST_TIMEOUT_MS = 120_000;
const STREAM_TIMEOUT_MS = 10 * 60 * 1000;
/**
 * Hop-by-hop response headers, plus content-encoding and content-length.
 * Fetch has already decoded the body, so those two no longer describe the bytes.
 * Anything named by Connection is dropped as well.
 */
const RESPONSE_DROP = new Set([
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-encoding',
  'content-length',
]);
/**
 * Headers that must not reach the provider. Node's fetch rejects Keep-Alive,
 * Upgrade, Expect, Transfer-Encoding, and a Content-Length that does not match
 * the body we re-send, and turns that rejection into a 502. Connection names
 * further hop-by-hop headers. Cookie, Origin, Referer, and Sec-Fetch-* stay on
 * this machine. The client's Spndr token is replaced with the provider key.
 */
const REQUEST_DROP = new Set([
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'expect',
  'host',
  'content-length',
  'cookie',
  'origin',
  'referer',
  'authorization',
  'x-api-key',
]);
/** Ollama streams NDJSON from these paths when `stream` is omitted. */
const OLLAMA_NATIVE_STREAMS = new Set(['/api/chat', '/api/generate']);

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

  const prepared = prepareBody(
    route.provider,
    raw,
    headerValue(req.headers['content-type']),
    route.rest,
  );
  const endpoint = classifyEndpoint(route.provider, req.method, route.rest);
  const draft = estimateRequest(
    route.provider,
    prepared.json,
    prepared.raw.length,
    context.pricing,
  );
  let estimate: UsageEstimate =
    endpoint === 'readonly'
      ? { model: draft.model, inputTokens: 0, outputTokens: 0, costMicros: 0 }
      : draft;
  const info = PROVIDERS[route.provider];
  const rule = context.store.getApprovalRule(app.id);
  if (endpoint === 'unpriced' && !rule) {
    context.store.insertUsage(
      usageFrom(app, route.provider, estimate, requestId, {
        status: 'rejected',
        httpStatus: 403,
        costMicros: 0,
        costSource: 'none',
        inputTokens: 0,
        outputTokens: 0,
      }),
    );
    context.logger.info(
      `rejected provider=${route.provider} app=${app.name} path=${route.rest} reason=endpoint_not_priceable request=${requestId}`,
    );
    context.events.publish({
      type: 'request.rejected',
      at: new Date().toISOString(),
      app: app.name,
      provider: route.provider,
      reason: 'endpoint_not_priceable',
      requestId,
    });
    const method = req.method ?? 'POST';
    sendJson(
      res,
      403,
      errorBody(
        'endpoint_not_priceable',
        `Spndr does not price ${method} ${route.rest} for ${info.label}. Priced calls are chat completions, responses, and embeddings (Ollama chat, generate, and embeddings too). This request was refused. Set an approval rule to hold paths like this for review. Read-only GETs such as /models stay allowed.`,
        { method, path: route.rest, provider: route.provider },
      ),
    );
    return;
  }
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

  const capApplies = app.dailyMicros !== null || app.monthlyMicros !== null;
  const generation = endpoint === 'priced' && isGenerationRequest(route.rest, prepared.json);
  const jsonBody = isRecord(prepared.json) ? prepared.json : null;
  const unchecked =
    capApplies && generation && jsonBody === null
      ? estimateAtModelMax(context.pricing, route.provider, draft)
      : draft;
  const reservation = context.store.tryReserve({
    appId: app.id,
    estimateMicros: endpoint === 'readonly' ? 0 : unchecked.costMicros,
    now: context.now(),
    ...(capApplies && generation && jsonBody
      ? {
          quote: (remainingMicros: number) =>
            quoteCappedGeneration(
              context.pricing,
              route.provider,
              jsonBody,
              draft,
              remainingMicros,
            ),
        }
      : {}),
  });
  if (endpoint !== 'readonly') {
    estimate = {
      model: draft.model,
      inputTokens: draft.inputTokens,
      outputTokens: reservation.outputTokens ?? unchecked.outputTokens,
      costMicros: reservation.estimateMicros,
    };
  }
  if (reservation.ok && reservation.rewrite && jsonBody && reservation.outputTokens !== undefined) {
    applyOutputLimit(route.provider, route.rest, jsonBody, reservation.outputTokens);
    prepared.raw = Buffer.from(JSON.stringify(jsonBody));
  }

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

  const reservationId = reservation.reservationId ?? '';
  try {
    const knownModel = context.pricing.rateFor(route.provider, estimate.model).known;
    const approvalReason = approvalHoldReason(endpoint, knownModel, estimate.costMicros, rule);
    if (rule && approvalReason) {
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
      const decision = await context.approvals.hold(approval.id, rule.timeoutMs);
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
        context.store.release(reservationId);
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
            approvalDenialMessage(decision, approvalReason, info.label, estimate.model, route.rest),
            { approvalId: approval.id, app: app.name, reason: approvalReason },
          ),
        );
        return;
      }
    }
  } catch (error) {
    try {
      context.store.release(reservationId);
    } catch {
      // The hold was already released, or the database is closing.
    }
    throw error;
  }

  const controller = new AbortController();
  context.inflight.add(controller);
  const streaming = requestStreams(route, prepared.json, prepared.stream);
  const timeoutMs = streaming
    ? (context.streamTimeoutMs ?? STREAM_TIMEOUT_MS)
    : (context.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onClose = (): void => {
    if (!res.writableEnded) controller.abort();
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
    const observed = await pipeUpstream(upstream, res, streaming);
    const settled =
      endpoint === 'readonly'
        ? { inputTokens: 0, outputTokens: 0, costMicros: 0, costSource: 'none' as const }
        : settleCost(context.pricing, route.provider, estimate, observed, upstream.status);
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
    const message = aborted
      ? `The ${info.label} request timed out.`
      : error instanceof Error
        ? error.message
        : 'The upstream request failed.';
    const reservationId = reservation.reservationId;
    if (reservationId) {
      try {
        context.store.settle({
          reservationId,
          ...usageFrom(app, route.provider, estimate, requestId, {
            status: 'error',
            httpStatus: aborted ? 504 : 502,
            costMicros: 0,
            costSource: 'none',
            inputTokens: 0,
            outputTokens: 0,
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
        aborted ? 504 : 502,
        errorBody(aborted ? 'upstream_timeout' : 'upstream_unreachable', redact(message), {
          provider: route.provider,
        }),
      );
    } else if (!res.writableEnded) {
      res.end();
    }
  } finally {
    clearTimeout(timer);
    res.off('close', onClose);
    context.inflight.delete(controller);
  }
}

function estimateAtModelMax(
  pricing: PricingTable,
  provider: ProviderId,
  draft: UsageEstimate,
): UsageEstimate {
  const outputTokens = pricing.maxOutputFor(provider, draft.model);
  return {
    ...draft,
    outputTokens,
    costMicros: priceTokens(pricing, provider, draft.model, draft.inputTokens, outputTokens),
  };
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
  const listed = connectionTargets(req.headers.connection);
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || dropRequestHeader(name, listed)) continue;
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

function dropRequestHeader(name: string, listed: Set<string>): boolean {
  const lower = name.toLowerCase();
  if (REQUEST_DROP.has(lower) || lower.startsWith('proxy-') || lower.startsWith('sec-fetch-')) {
    return true;
  }
  return listed.has(lower);
}

function dropResponseHeader(name: string, listed: Set<string>): boolean {
  const lower = name.toLowerCase();
  if (RESPONSE_DROP.has(lower) || lower.startsWith('proxy-')) return true;
  return listed.has(lower);
}

/** Header names listed by Connection. Those headers are hop-by-hop too. */
function connectionTargets(value: string | string[] | null | undefined): Set<string> {
  const targets = new Set<string>();
  if (!value) return targets;
  const parts = Array.isArray(value) ? value : [value];
  for (const part of parts) {
    for (const token of part.split(',')) {
      const name = token.trim().toLowerCase();
      if (name) targets.add(name);
    }
  }
  return targets;
}

/**
 * Ollama's `/api/chat` and `/api/generate` stream NDJSON unless the client
 * sets `stream` to false. Every other route streams only when the client asks.
 */
function requestStreams(route: ProviderRoute, json: unknown, markedStream: boolean): boolean {
  if (markedStream) return true;
  if (route.provider !== 'ollama' || !isRecord(json) || json.stream === false) return false;
  const path = route.rest.replace(/\/+$/, '') || '/';
  return OLLAMA_NATIVE_STREAMS.has(path);
}

function contentTypeStreams(contentType: string): boolean {
  const type = contentType.toLowerCase();
  return (
    type.includes('text/event-stream') ||
    type.includes('application/x-ndjson') ||
    type.includes('application/ndjson')
  );
}

async function pipeUpstream(
  upstream: Response,
  res: ServerResponse,
  clientAskedForStream: boolean,
): Promise<TokenUsage | null> {
  const contentType = upstream.headers.get('content-type') ?? '';
  const stream = clientAskedForStream || contentTypeStreams(contentType);
  if (!res.headersSent) {
    const listed = connectionTargets(upstream.headers.get('connection'));
    for (const [key, value] of upstream.headers) {
      if (dropResponseHeader(key, listed)) continue;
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
      accumulator.push(decoder.decode(value, { stream: true }));
      if (!res.write(Buffer.from(value))) await once(res, 'drain');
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
    const fromTokens = priceTokens(
      pricing,
      provider,
      estimate.model,
      observed.inputTokens,
      observed.outputTokens,
      {
        cacheCreationInputTokens: observed.cacheCreationInputTokens,
        cacheReadInputTokens: observed.cacheReadInputTokens,
      },
    );
    const reported =
      provider === 'openrouter' &&
      observed.costUsd !== undefined &&
      Number.isFinite(observed.costUsd) &&
      observed.costUsd >= 0
        ? usdToMicros(observed.costUsd)
        : null;
    return {
      inputTokens: observed.inputTokens,
      outputTokens: observed.outputTokens,
      costMicros: reported ?? fromTokens,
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

function approvalHoldReason(
  endpoint: EndpointKind,
  knownModel: boolean,
  estimateMicros: number,
  rule: { aboveMicros: number } | null,
): 'unpriced_endpoint' | 'unknown_model' | 'over_threshold' | null {
  if (!rule) return null;
  if (endpoint === 'unpriced') return 'unpriced_endpoint';
  if (endpoint === 'priced' && !knownModel) return 'unknown_model';
  if (estimateMicros > rule.aboveMicros) return 'over_threshold';
  return null;
}

function approvalDenialMessage(
  decision: 'denied' | 'expired',
  reason: 'unpriced_endpoint' | 'unknown_model' | 'over_threshold',
  label: string,
  model: string,
  path: string,
): string {
  if (reason === 'unpriced_endpoint') {
    return decision === 'expired'
      ? `No one approved this unpriced ${label} call to ${path} before the timeout, so Spndr denied it.`
      : `This unpriced ${label} call to ${path} was denied.`;
  }
  if (reason === 'unknown_model') {
    return decision === 'expired'
      ? `No one approved the unknown model ${model} before the timeout, so Spndr denied it. Unknown models are priced at the most expensive known rate until then.`
      : `The unknown model ${model} was denied.`;
  }
  return decision === 'expired'
    ? `No one approved this ${label} request before the timeout, so Spndr denied it.`
    : `This ${label} request was denied.`;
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
