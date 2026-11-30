import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import {
  assertProvider,
  microsToUsd,
  PROVIDERS,
  proxyBaseUrls,
  redact,
  SpndrError,
  VERSION,
  type KeyStore,
  type PricingTable,
  type Store,
  type UsageFilter,
  type UsageRow,
} from '@spndr/core';
import type { ApprovalQueue } from './approvals.js';
import { type EventHub } from './events.js';
import { errorBody, readBody, sendJson } from './http.js';
import { bearerMatchesAdmin } from './admin-token.js';
import {
  createPairingCode,
  csrfMatches,
  isAllowedApiRequest,
  pair,
  readSession,
  type Session,
} from './session.js';

const CapBodySchema = z
  .object({
    dailyUsd: z.number().finite().min(0).max(1_000_000).nullable().optional(),
    monthlyUsd: z.number().finite().min(0).max(1_000_000).nullable().optional(),
  })
  .strict();

const AppBodySchema = z.object({ name: z.string() }).strict();
const KeyBodySchema = z.object({ key: z.string() }).strict();
const ApprovalRuleSchema = z
  .object({
    aboveUsd: z.number().finite().min(0).max(1_000_000).nullable(),
    timeoutSeconds: z.number().int().min(1).max(86_400).optional(),
  })
  .strict();
const DecisionSchema = z.object({ decision: z.enum(['allow', 'deny']) }).strict();

export interface ApiContext {
  store: Store;
  keystore: KeyStore;
  pricing: PricingTable;
  events: EventHub;
  approvals: ApprovalQueue;
  port: number;
  startedAt: number;
  home: string;
  /** Process-local control credential. App `spndr_` tokens are not this. */
  adminToken: string;
  /** Echoed by /health so stop can tell this process from a reused pid. */
  nonce: string;
}

type ApiAuth = { kind: 'admin' } | { kind: 'session'; session: Session };

/** Versioned control API. Returns true when the request was for /api/v1. */
export async function handleApi(
  context: ApiContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<boolean> {
  if (url.pathname !== '/api/v1' && !url.pathname.startsWith('/api/v1/')) return false;
  const path = url.pathname.slice('/api/v1'.length) || '/';
  const method = req.method ?? 'GET';
  try {
    if (!isAllowedApiRequest(req, context.port)) {
      sendJson(
        res,
        403,
        errorBody('forbidden_origin', 'Spndr only accepts this API from its own loopback origin.'),
      );
      return true;
    }
    if (method === 'POST' && path === '/session/pair') {
      const body = z.object({ code: z.string().trim().min(4).max(32) }).parse(await readJson(req));
      const paired = pair(context.home, body.code, res);
      if (!paired.ok) {
        if (paired.reason === 'locked') {
          sendJson(
            res,
            429,
            errorBody(
              'pairing_backoff',
              'Too many pairing attempts. Wait a moment, then try again.',
              { retryAfterMs: paired.retryAfterMs ?? 1000 },
            ),
          );
          return true;
        }
        sendJson(res, 401, errorBody('pairing_failed', 'That pairing code is not valid.'));
        return true;
      }
      sendJson(res, 200, { ok: true, csrfToken: paired.session.csrf });
      return true;
    }
    const auth = authenticate(context, req);
    if (!auth) {
      sendJson(
        res,
        401,
        errorBody(
          'unauthorized',
          'This API needs the local admin token or a paired dashboard session.',
        ),
      );
      return true;
    }
    if (auth.kind === 'session' && !csrfSatisfied(auth.session, req, method, path)) {
      sendJson(res, 403, errorBody('csrf', 'Missing or wrong CSRF token.'));
      return true;
    }
    const browser = auth.kind === 'session';
    if (method === 'GET' && path === '/session') {
      if (auth.kind === 'admin') {
        sendJson(res, 200, { ok: true, authenticated: 'admin' });
        return true;
      }
      sendJson(res, 200, { ok: true, csrfToken: auth.session.csrf });
      return true;
    }
    if (method === 'POST' && path === '/session/pairing') {
      const code = createPairingCode(context.home);
      sendJson(res, 200, { ok: true, code });
      return true;
    }
    if (method === 'GET' && path === '/health') {
      sendJson(res, 200, healthBody(context));
      return true;
    }
    if (method === 'GET' && path === '/status') {
      sendJson(res, 200, {
        ok: true,
        ...healthBody(context),
        port: context.port,
        host: '127.0.0.1',
      });
      return true;
    }
    if (method === 'GET' && path === '/pricing') {
      sendJson(res, 200, {
        ok: true,
        version: context.pricing.version,
        updated: context.pricing.updated,
        source: context.pricing.source,
      });
      return true;
    }
    if (method === 'GET' && path === '/events') {
      streamEvents(context, req, res);
      return true;
    }
    if (method === 'GET' && path === '/keys') {
      const keys = await context.keystore.list();
      sendJson(res, 200, {
        ok: true,
        keys: browser ? keys.map(({ hint: _hint, ...rest }) => rest) : keys,
      });
      return true;
    }
    const keyMatch = /^\/keys\/([^/]+)$/.exec(path);
    if (keyMatch && (method === 'POST' || method === 'DELETE')) {
      await keyWrite(context, req, res, method, decodeURIComponent(keyMatch[1] ?? ''));
      return true;
    }
    if (method === 'GET' && path === '/apps') {
      sendJson(res, 200, { ok: true, apps: context.store.listApps().map(appJson) });
      return true;
    }
    if (method === 'POST' && path === '/apps') {
      const body = AppBodySchema.parse(await readJson(req));
      const created = context.store.createApp(body.name);
      context.events.publish({
        type: 'app.changed',
        at: new Date().toISOString(),
        app: created.app.name,
        action: 'created',
      });
      sendJson(res, 201, {
        ok: true,
        app: created.app.name,
        token: created.token,
        baseUrls: proxyBaseUrls(context.port),
      });
      return true;
    }
    const appMatch = /^\/apps\/([^/]+)$/.exec(path);
    if (appMatch && method === 'DELETE') {
      const name = decodeURIComponent(appMatch[1] ?? '');
      const removed = context.store.removeApp(name);
      if (!removed) {
        sendJson(res, 404, errorBody('unknown_app', `No app named "${name}".`));
        return true;
      }
      context.events.publish({
        type: 'app.changed',
        at: new Date().toISOString(),
        app: name,
        action: 'removed',
      });
      sendJson(res, 200, { ok: true, app: name, removed: true });
      return true;
    }
    const capsMatch = /^\/apps\/([^/]+)\/caps$/.exec(path);
    if (capsMatch && method === 'GET') {
      const name = decodeURIComponent(capsMatch[1] ?? '');
      const app = context.store.findAppByName(name);
      if (!app) {
        sendJson(res, 404, errorBody('unknown_app', `No app named "${name}".`));
        return true;
      }
      sendJson(res, 200, { ok: true, ...capsJson(app) });
      return true;
    }
    if (capsMatch && method === 'PUT') {
      const name = decodeURIComponent(capsMatch[1] ?? '');
      const body = CapBodySchema.parse(await readJson(req));
      applyCaps(context, name, body);
      const app = context.store.findAppByName(name);
      if (!app) {
        sendJson(res, 404, errorBody('unknown_app', `No app named "${name}".`));
        return true;
      }
      context.events.publish({ type: 'cap.changed', at: new Date().toISOString(), app: name });
      sendJson(res, 200, { ok: true, ...capsJson(app) });
      return true;
    }
    if (method === 'GET' && path === '/log') {
      const filter = logFilter(url);
      const rows =
        url.searchParams.get('order') === 'asc' && url.searchParams.get('after')
          ? context.store.listUsageAfter(filter, {
              createdAt: url.searchParams.get('after') ?? '',
              id: url.searchParams.get('afterId') ?? '',
            })
          : context.store.listUsage({ ...filter, order: 'desc' }).reverse();
      sendJson(res, 200, {
        ok: true,
        entries: rows.map((row) => usageJson(context, row)),
      });
      return true;
    }
    if (method === 'GET' && path === '/approvals') {
      const status = url.searchParams.get('status');
      const rows =
        status === 'pending' || status === 'allowed' || status === 'denied' || status === 'expired'
          ? context.store.listApprovals(status)
          : context.store.listApprovals();
      sendJson(res, 200, {
        ok: true,
        approvals: rows.map((row) => approvalJson(context, row)),
      });
      return true;
    }
    const approvalRule = /^\/apps\/([^/]+)\/approval$/.exec(path);
    if (approvalRule && method === 'GET') {
      const name = decodeURIComponent(approvalRule[1] ?? '');
      const rule = context.store.getApprovalRuleByName(name);
      sendJson(res, 200, { ok: true, app: name, rule });
      return true;
    }
    if (approvalRule && method === 'PUT') {
      const name = decodeURIComponent(approvalRule[1] ?? '');
      const body = ApprovalRuleSchema.parse(await readJson(req));
      if (body.aboveUsd === null) {
        context.store.clearApprovalRule(name);
      } else {
        context.store.setApprovalRule(name, body.aboveUsd, (body.timeoutSeconds ?? 120) * 1000);
      }
      sendJson(res, 200, {
        ok: true,
        app: name,
        rule: context.store.getApprovalRuleByName(name),
      });
      return true;
    }
    const decisionMatch = /^\/approvals\/([^/]+)$/.exec(path);
    if (decisionMatch && method === 'POST') {
      const id = decodeURIComponent(decisionMatch[1] ?? '');
      const body = DecisionSchema.parse(await readJson(req));
      const decision = body.decision === 'allow' ? 'allowed' : 'denied';
      const held = context.approvals.decide(id, decision === 'allowed' ? 'allowed' : 'denied');
      if (!held) {
        sendJson(
          res,
          404,
          errorBody('approval_missing', 'That request is not waiting. It may have timed out.'),
        );
        return true;
      }
      sendJson(res, 200, { ok: true, id, decision });
      return true;
    }
    if (method === 'GET' && path === '/usage') {
      const by = url.searchParams.get('by') ?? 'app';
      if (by !== 'app' && by !== 'provider' && by !== 'model' && by !== 'day') {
        sendJson(res, 400, errorBody('bad_request', '--by must be app, provider, model, or day.'));
        return true;
      }
      const groups = context.store.summarize(by, { ...logFilter(url), excludeRejected: true });
      sendJson(res, 200, { ok: true, by, groups });
      return true;
    }
    sendJson(res, 404, errorBody('not_found', `No API route ${method} ${path}.`));
  } catch (error) {
    if (error instanceof z.ZodError) {
      sendJson(
        res,
        400,
        errorBody('bad_request', error.issues.map((issue) => issue.message).join('; ')),
      );
      return true;
    }
    if (error instanceof SpndrError) {
      const code = error.code === 'app_exists' ? 409 : error.code === 'unknown_app' ? 404 : 400;
      sendJson(res, code, errorBody(error.code, redact(error.message)));
      return true;
    }
    if (error instanceof Error && error.name === 'PayloadTooLarge') {
      sendJson(res, 413, errorBody('request_too_large', error.message));
      return true;
    }
    throw error;
  }
  return true;
}

/**
 * Admin bearer, or a dashboard session.
 * A presented `Authorization` header that is not the admin token is rejected.
 * App tokens (`spndr_…`) never authorize this API.
 */
function authenticate(context: ApiContext, req: IncomingMessage): ApiAuth | null {
  if (req.headers.authorization !== undefined) {
    const presented = parseBearer(req.headers.authorization);
    if (presented !== null && bearerMatchesAdmin(presented, context.adminToken)) {
      return { kind: 'admin' };
    }
    return null;
  }
  const session = readSession(context.home, req);
  if (!session) return null;
  return { kind: 'session', session };
}

function parseBearer(header: string | string[]): string | null {
  if (Array.isArray(header)) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

/**
 * Session calls need the CSRF token as well as the cookie.
 * GET /session may omit it so the dashboard can learn the token after a reload.
 * GET /events may omit it because EventSource cannot set headers; the cookie still has to match.
 */
function csrfSatisfied(
  session: Session,
  req: IncomingMessage,
  method: string,
  path: string,
): boolean {
  const header = req.headers['x-csrf-token'];
  if (Array.isArray(header)) return false;
  const bootstrap =
    (method === 'GET' || method === 'HEAD') && (path === '/session' || path === '/events');
  if (bootstrap && (header === undefined || header.length === 0)) return true;
  return csrfMatches(session, header);
}

function approvalJson(
  context: ApiContext,
  row: {
    id: string;
    appName: string;
    provider: string;
    model: string;
    estimateMicros: number;
    status: string;
    createdAt: string;
    expiresAt: string;
  },
) {
  return {
    id: row.id,
    app: row.appName,
    provider: row.provider,
    model: row.model,
    estimateUsd: row.estimateMicros / 1_000_000,
    status: row.status,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    known: modelKnown(context, row.provider, row.model),
  };
}

function modelKnown(context: ApiContext, provider: string, model: string): boolean {
  try {
    return context.pricing.rateFor(assertProvider(provider), model).known;
  } catch {
    return true;
  }
}

function healthBody(context: ApiContext): Record<string, unknown> {
  return {
    ok: true,
    service: 'spndr',
    version: VERSION,
    apiVersion: 1,
    pricingVersion: context.pricing.version,
    uptimeSeconds: Math.round((Date.now() - context.startedAt) / 1000),
    pid: process.pid,
    nonce: context.nonce,
  };
}

async function keyWrite(
  context: ApiContext,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  providerArg: string,
): Promise<void> {
  const provider = assertProvider(providerArg);
  if (method === 'DELETE') {
    const removed = await context.keystore.delete(provider);
    context.events.publish({
      type: 'key.changed',
      at: new Date().toISOString(),
      provider,
      action: 'removed',
    });
    sendJson(res, 200, { ok: true, provider, removed });
    return;
  }
  if (PROVIDERS[provider].auth === 'none') {
    sendJson(
      res,
      400,
      errorBody('invalid_key', `${PROVIDERS[provider].label} does not use a provider key.`),
    );
    return;
  }
  const body = KeyBodySchema.parse(await readJson(req));
  await context.keystore.set(provider, body.key.trim());
  context.events.publish({
    type: 'key.changed',
    at: new Date().toISOString(),
    provider,
    action: 'set',
  });
  sendJson(res, 200, { ok: true, provider, backend: context.keystore.backend });
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const raw = await readBody(req);
  if (raw.length === 0) return {};
  try {
    return JSON.parse(raw.toString('utf8')) as unknown;
  } catch {
    throw new SpndrError('Request body is not JSON.', 'bad_request');
  }
}

function applyCaps(context: ApiContext, name: string, body: z.infer<typeof CapBodySchema>): void {
  if (body.dailyUsd === null) context.store.clearCaps(name, ['daily']);
  if (typeof body.dailyUsd === 'number') context.store.setCap(name, 'daily', body.dailyUsd);
  if (body.monthlyUsd === null) context.store.clearCaps(name, ['monthly']);
  if (typeof body.monthlyUsd === 'number') context.store.setCap(name, 'monthly', body.monthlyUsd);
}

function capsJson(app: { name: string; dailyMicros: number | null; monthlyMicros: number | null }) {
  return {
    app: app.name,
    dailyUsd: app.dailyMicros === null ? null : microsToUsd(app.dailyMicros),
    monthlyUsd: app.monthlyMicros === null ? null : microsToUsd(app.monthlyMicros),
  };
}

function appJson(app: {
  name: string;
  tokenHint: string;
  dailyMicros: number | null;
  monthlyMicros: number | null;
  createdAt: string;
}) {
  return {
    name: app.name,
    tokenHint: `spndr_····${app.tokenHint}`,
    dailyUsd: app.dailyMicros === null ? null : microsToUsd(app.dailyMicros),
    monthlyUsd: app.monthlyMicros === null ? null : microsToUsd(app.monthlyMicros),
    createdAt: app.createdAt,
  };
}

function usageJson(context: ApiContext, row: UsageRow) {
  return {
    id: row.id,
    createdAt: row.createdAt,
    app: row.appName,
    provider: row.provider,
    model: row.model,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    costMicros: row.costMicros,
    costUsd: microsToUsd(row.costMicros),
    costSource: row.costSource,
    status: row.status,
    httpStatus: row.httpStatus,
    requestId: row.requestId,
    known: modelKnown(context, row.provider, row.model),
  };
}

function logFilter(url: URL): UsageFilter {
  const tail = Number(url.searchParams.get('tail') ?? '50');
  const limit = Number.isInteger(tail) && tail > 0 ? Math.min(tail, 1000) : 50;
  const provider = url.searchParams.get('provider') ?? undefined;
  if (provider) assertProvider(provider);
  const status = url.searchParams.get('status') ?? undefined;
  if (status && status !== 'ok' && status !== 'error' && status !== 'rejected') {
    throw new SpndrError('status must be ok, error, or rejected.', 'bad_request');
  }
  return {
    limit,
    ...(url.searchParams.get('app') ? { app: url.searchParams.get('app') ?? '' } : {}),
    ...(provider ? { provider } : {}),
    ...(url.searchParams.get('model') ? { model: url.searchParams.get('model') ?? '' } : {}),
    ...(status === 'ok' || status === 'error' || status === 'rejected' ? { status } : {}),
    ...(url.searchParams.get('since') ? { since: url.searchParams.get('since') ?? '' } : {}),
    ...(url.searchParams.get('until') ? { until: url.searchParams.get('until') ?? '' } : {}),
  };
}

function streamEvents(context: ApiContext, req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write(`event: hello\ndata: ${JSON.stringify({ service: 'spndr', version: VERSION })}\n\n`);
  let stopped = false;
  let unsubscribe = (): void => {};
  let untrack = (): void => {};
  const ping = setInterval(() => {
    if (stopped || res.writableEnded) return;
    res.write(': ping\n\n');
  }, 15_000);
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(ping);
    unsubscribe();
    untrack();
    if (!res.writableEnded) res.end();
  };
  unsubscribe = context.events.subscribe((event) => {
    if (stopped || res.writableEnded) return;
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  });
  untrack = context.events.trackStream(stop);
  req.on('close', stop);
  res.on('close', stop);
}
