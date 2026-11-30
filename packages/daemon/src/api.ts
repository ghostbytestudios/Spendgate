import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import {
  assertProvider,
  isAppToken,
  microsToUsd,
  PROVIDERS,
  proxyBaseUrls,
  readAdminToken,
  redact,
  secretsEqual,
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
import { errorBody, headerValue, readBody, sendJson } from './http.js';
import { createPairingCode, csrfMatches, isBrowserRequest, pair, readSession } from './session.js';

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
}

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
    if (method === 'POST' && path === '/session/pair') {
      const body = z.object({ code: z.string().trim().min(4).max(32) }).parse(await readJson(req));
      const session = pair(context.home, body.code, res);
      if (!session) {
        sendJson(res, 401, errorBody('pairing_failed', 'That pairing code is not valid.'));
        return true;
      }
      sendJson(res, 200, { ok: true, csrfToken: session.csrf });
      return true;
    }
    if (rejectUnauthenticated(context.home, req, res, method)) return true;
    if (method === 'GET' && path === '/session') {
      const session = readSession(context.home, req);
      if (!session) {
        sendJson(res, 401, errorBody('unpaired', 'Pair this browser before using the dashboard.'));
        return true;
      }
      sendJson(res, 200, { ok: true, csrfToken: session.csrf });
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
        keys: isBrowserRequest(req) ? keys.map(({ hint: _hint, ...rest }) => rest) : keys,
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
      sendJson(res, 200, { ok: true, entries: rows.map(usageJson) });
      return true;
    }
    if (method === 'GET' && path === '/approvals') {
      const status = url.searchParams.get('status');
      const rows =
        status === 'pending' || status === 'allowed' || status === 'denied' || status === 'expired'
          ? context.store.listApprovals(status)
          : context.store.listApprovals();
      sendJson(res, 200, { ok: true, approvals: rows.map(approvalJson) });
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

function rejectUnauthenticated(
  home: string,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
): boolean {
  const bearer = bearerToken(req);
  if (bearer && isAppToken(bearer)) {
    sendJson(res, 401, errorBody('unauthorized', 'App tokens cannot call the control API.'));
    return true;
  }
  const admin = readAdminToken(home);
  if (bearer && admin && secretsEqual(admin, bearer)) return false;
  const session = readSession(home, req);
  if (session) {
    if (
      method !== 'GET' &&
      method !== 'HEAD' &&
      !csrfMatches(session, req.headers['x-csrf-token'])
    ) {
      sendJson(res, 403, errorBody('csrf', 'Missing or wrong CSRF token.'));
      return true;
    }
    return false;
  }
  sendJson(
    res,
    401,
    errorBody(
      'unauthorized',
      'This control API call needs the local admin token or a paired browser session.',
    ),
  );
  return true;
}

function bearerToken(req: IncomingMessage): string | null {
  const authorization = headerValue(req.headers.authorization);
  if (!authorization || !/^bearer\s+/i.test(authorization)) return null;
  return authorization.replace(/^bearer\s+/i, '').trim();
}

function approvalJson(row: {
  id: string;
  appName: string;
  provider: string;
  model: string;
  estimateMicros: number;
  status: string;
  createdAt: string;
  expiresAt: string;
}) {
  return {
    id: row.id,
    app: row.appName,
    provider: row.provider,
    model: row.model,
    estimateUsd: row.estimateMicros / 1_000_000,
    status: row.status,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  };
}

function healthBody(context: ApiContext): Record<string, unknown> {
  return {
    ok: true,
    service: 'spndr',
    version: VERSION,
    apiVersion: 1,
    pricingVersion: context.pricing.version,
    uptimeSeconds: Math.round((Date.now() - context.startedAt) / 1000),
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

function usageJson(row: UsageRow) {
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
  const untrack = context.events.track(() => {
    if (!res.writableEnded) res.end();
  });
  const unsubscribe = context.events.subscribe((event) => {
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  });
  const ping = setInterval(() => {
    res.write(': ping\n\n');
  }, 15_000);
  const stop = (): void => {
    clearInterval(ping);
    unsubscribe();
    untrack();
  };
  req.on('close', stop);
  res.on('close', stop);
}
