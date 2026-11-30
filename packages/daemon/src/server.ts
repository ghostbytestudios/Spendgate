import { randomBytes } from 'node:crypto';
import http from 'node:http';
import {
  assertNodeVersion,
  createKeyStore,
  DEFAULT_HOST,
  ensureConfig,
  ensureHome,
  loadPricing,
  openStore,
  PROVIDERS,
  redact,
  SpndrError,
  VERSION,
  type KeyStore,
  type PricingTable,
  type ProviderId,
} from '@spndr/core';
import { ensureAdminToken } from './admin-token.js';
import { handleApi } from './api.js';
import { ApprovalQueue } from './approvals.js';
import { EventHub } from './events.js';
import { errorBody, isLoopbackHost, sendJson } from './http.js';
import { createLogger, type Logger } from './logger.js';
import { proxyRequest, type ProxyContext } from './proxy.js';
import { matchProvider } from './route.js';
import { ensurePairingCode } from './session.js';
import { serveUi } from './ui.js';

export interface DaemonHandle {
  host: '127.0.0.1';
  port: number;
  url: string;
  home: string;
  /** Matches daemon.json so stop can tell this process from a reused pid. */
  nonce: string;
  close: () => Promise<void>;
}

export interface CreateDaemonOptions {
  home: string;
  port?: number;
  host?: string;
  keystore?: KeyStore;
  pricing?: PricingTable;
  upstreams?: Partial<Record<ProviderId, string>>;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  logStderr?: boolean;
  /** Idle timeout for a non-streaming upstream call. */
  requestTimeoutMs?: number;
  /** Idle timeout for a streaming upstream call. */
  streamTimeoutMs?: number;
  /** Hard cap for a non-streaming upstream call. */
  requestHardTimeoutMs?: number;
  /** Hard cap for a streaming upstream call. */
  streamHardTimeoutMs?: number;
  /** Identity echoed by /health. Generated when omitted. */
  nonce?: string;
}

export async function createDaemon(options: CreateDaemonOptions): Promise<DaemonHandle> {
  assertNodeVersion();
  if (options.host && options.host !== DEFAULT_HOST) {
    throw new SpndrError('Spndr only binds to 127.0.0.1.', 'host');
  }
  const home = options.home;
  ensureHome(home);
  const adminToken = ensureAdminToken(home);
  const config = ensureConfig(home);
  const port = options.port ?? config.port;
  const store = openStore(home);
  // Requests do not survive a restart. Rows left by a crash would keep counting.
  store.discardReservations();
  const keystore = options.keystore ?? createKeyStore(home);
  const pricing = options.pricing ?? loadPricing(home);
  const logger = createLogger(home, { stderr: options.logStderr });
  const upstreams = resolveUpstreams(options.upstreams, logger);
  if (process.env.SPNDR_KEYSTORE === 'memory') {
    logger.warn(
      'SPNDR_KEYSTORE=memory is a test backend. Provider keys are stored in plaintext in the Spndr home directory.',
    );
  }
  const inflight = new Set<AbortController>();
  const events = new EventHub();
  const approvals = new ApprovalQueue();
  let closing = false;
  const startedAt = Date.now();
  const nonce = options.nonce?.trim() || randomBytes(16).toString('hex');
  const context: ProxyContext = {
    store,
    keystore,
    pricing,
    logger,
    events,
    approvals,
    upstreams,
    fetchImpl: options.fetchImpl ?? fetch,
    inflight,
    now: options.now ?? (() => new Date()),
    ...(options.requestTimeoutMs !== undefined
      ? { requestTimeoutMs: options.requestTimeoutMs }
      : {}),
    ...(options.streamTimeoutMs !== undefined ? { streamTimeoutMs: options.streamTimeoutMs } : {}),
    ...(options.requestHardTimeoutMs !== undefined
      ? { requestHardTimeoutMs: options.requestHardTimeoutMs }
      : {}),
    ...(options.streamHardTimeoutMs !== undefined
      ? { streamHardTimeoutMs: options.streamHardTimeoutMs }
      : {}),
  };

  const server = http.createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      logger.error(redact(error instanceof Error ? error.message : 'internal error'));
      if (!res.headersSent) {
        sendJson(res, 500, errorBody('internal', 'Spndr hit an internal error.'));
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 20_000;
  server.keepAliveTimeout = 5_000;
  server.on('connection', (socket) => {
    const address = socket.remoteAddress;
    if (address !== '127.0.0.1' && address !== '::ffff:127.0.0.1' && address !== '::1') {
      socket.destroy();
    }
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      if (error.code === 'EADDRINUSE') {
        reject(new SpndrError(`Port ${port} is already in use on 127.0.0.1.`, 'port_in_use'));
        return;
      }
      reject(error);
    };
    server.once('error', onError);
    server.listen(port, DEFAULT_HOST, () => {
      server.off('error', onError);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string' || address.address !== '127.0.0.1') {
    server.close();
    store.close();
    logger.close();
    throw new SpndrError('Spndr refused to bind to anything except 127.0.0.1.', 'host');
  }

  const boundPort = address.port;
  const pairing = ensurePairingCode(home);
  if (pairing) {
    logger.info('A pairing code is waiting in the Spndr home directory. It expires in 10 minutes.');
  }
  logger.info(`listening on http://127.0.0.1:${boundPort}`);

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (closing) {
      sendJson(res, 503, errorBody('shutting_down', 'Spndr is shutting down.'));
      return;
    }
    if (!isLoopbackHost(typeof req.headers.host === 'string' ? req.headers.host : undefined)) {
      sendJson(
        res,
        403,
        errorBody(
          'forbidden_host',
          'Spndr only accepts requests addressed to 127.0.0.1 or localhost.',
        ),
      );
      return;
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/ui') {
      res.writeHead(302, { location: '/ui/' });
      res.end();
      return;
    }
    if (serveUi(req, res, url.pathname)) return;
    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/health/')) {
      sendJson(res, 200, {
        ok: true,
        service: 'spndr',
        version: VERSION,
        pricingVersion: pricing.version,
        uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
        pid: process.pid,
        nonce,
      });
      return;
    }
    if (
      await handleApi(
        {
          store,
          keystore,
          pricing,
          events,
          approvals,
          port: boundPort,
          startedAt,
          home,
          adminToken,
          nonce,
        },
        req,
        res,
        url,
      )
    ) {
      return;
    }
    const route = matchProvider(url.pathname);
    if (!route) {
      sendJson(
        res,
        404,
        errorBody(
          'not_found',
          'No Spndr route at this path. Provider prefixes are /openai, /anthropic, /openrouter, and /ollama.',
        ),
      );
      return;
    }
    await proxyRequest(context, route, req, res);
  }

  return {
    host: '127.0.0.1',
    port: boundPort,
    url: `http://127.0.0.1:${boundPort}`,
    home,
    nonce,
    close: async () => {
      if (closing) return;
      closing = true;
      // server.close() waits for open connections. A dashboard SSE stream never
      // ends on its own, so end those streams, deny held approvals, and abort
      // upstream work first. The abort path settles or releases each reservation
      // before the socket is closed.
      events.endStreams();
      approvals.denyAll();
      await new Promise((resolve) => setImmediate(resolve));
      for (const controller of inflight) controller.abort();
      const deadline = Date.now() + 5_000;
      while (inflight.size > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      server.closeIdleConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      store.close();
      logger.close();
    },
  };
}

function resolveUpstreams(
  overrides: Partial<Record<ProviderId, string>> | undefined,
  logger: Logger,
): Record<ProviderId, string> {
  const resolved = {} as Record<ProviderId, string>;
  for (const provider of Object.keys(PROVIDERS) as ProviderId[]) {
    const fromOptions = overrides?.[provider];
    const fromEnv = process.env[`SPNDR_UPSTREAM_${provider.toUpperCase()}`]?.trim();
    const chosen = fromOptions ?? (fromEnv ? fromEnv : PROVIDERS[provider].baseUrl);
    let parsed: URL;
    try {
      parsed = new URL(chosen);
    } catch {
      throw new SpndrError(`Upstream URL for ${provider} is not a valid URL.`, 'upstream');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new SpndrError(`Upstream URL for ${provider} must be http or https.`, 'upstream');
    }
    if (chosen !== PROVIDERS[provider].baseUrl) {
      logger.warn(
        `Upstream override for ${provider} sends that provider's key to ${chosen}. This is a test hook.`,
      );
    }
    resolved[provider] = chosen.replace(/\/+$/, '');
  }
  return resolved;
}
