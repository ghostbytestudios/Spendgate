import fs from 'node:fs';
import http from 'node:http';
import type { ServerResponse } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { createDaemon, isLoopbackHost, joinUpstream, matchProvider } from '@spndr/daemon';
import {
  daemonLogFile,
  databaseFile,
  estimateRequest,
  loadPricing,
  openStore,
  priceTokens,
  type UsageRow,
} from '@spndr/core';
import { prepareBody } from './body.js';
import { postProxy, startFixture } from './test/harness.js';

describe('routing', () => {
  it('maps provider prefixes onto upstream paths', () => {
    expect(matchProvider('/openai/v1/chat/completions')).toEqual({
      provider: 'openai',
      rest: '/v1/chat/completions',
    });
    expect(matchProvider('/ollama/api/chat')?.rest).toBe('/api/chat');
    expect(matchProvider('/health')).toBeNull();
    expect(
      joinUpstream(
        'https://api.openai.com',
        '/v1/chat/completions',
        '/openai/v1/chat/completions?x=1',
      ),
    ).toBe('https://api.openai.com/v1/chat/completions?x=1');
    expect(isLoopbackHost('127.0.0.1:8787')).toBe(true);
    expect(isLoopbackHost('evil.example')).toBe(false);
  });

  it('asks OpenAI-compatible streams to include usage', () => {
    const prepared = prepareBody(
      'openai',
      Buffer.from(JSON.stringify({ model: 'gpt-4o-mini', stream: true })),
      'application/json',
    );
    expect(JSON.parse(prepared.raw.toString('utf8'))).toMatchObject({
      stream_options: { include_usage: true },
    });
  });
});

describe('proxy', () => {
  it('injects provider keys and passes through each provider', async () => {
    const fixture = await startFixture();
    try {
      const openai = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/chat/completions',
        {
          model: 'gpt-4o-mini',
          messages: [{ role: 'user', content: 'hi' }],
        },
      );
      expect(openai.status).toBe(200);
      expect(fixture.mock.requests[0]?.headers.authorization).toBe('Bearer sk-provider-test-key');
      expect(fixture.mock.requests[0]?.url).toBe('/v1/chat/completions');

      const anthropic = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'anthropic',
        '/v1/messages',
        {
          model: 'claude-3-5-haiku-latest',
          max_tokens: 16,
          messages: [{ role: 'user', content: 'hi' }],
        },
      );
      expect(anthropic.status).toBe(200);
      expect(fixture.mock.requests[1]?.headers['x-api-key']).toBe('sk-ant-provider-test');
      expect(fixture.mock.requests[1]?.headers['anthropic-version']).toBe('2023-06-01');

      const openrouter = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openrouter',
        '/v1/chat/completions',
        { model: 'openai/gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] },
      );
      expect(openrouter.status).toBe(200);
      expect(fixture.mock.requests[2]?.headers.authorization).toBe(
        'Bearer sk-or-provider-test-key',
      );

      const ollama = await postProxy(fixture.daemon.port, fixture.token, 'ollama', '/api/chat', {
        model: 'llama3.1',
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect(ollama.status).toBe(200);
      expect(fixture.mock.requests[3]?.url).toBe('/api/chat');
      expect(fixture.mock.requests[3]?.headers.authorization).toBeUndefined();
    } finally {
      await fixture.close();
    }
  });

  it('streams SSE to the client and settles the final usage', async () => {
    const fixture = await startFixture({ dailyUsd: 5 });
    try {
      const response = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/chat/completions',
        {
          model: 'gpt-4o-mini',
          stream: true,
          messages: [{ role: 'user', content: 'SECRET_PROMPT_DO_NOT_LOG' }],
        },
      );
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).toContain('SECRET_REPLY_DO_NOT_LOG');
      expect(text).toContain('[DONE]');
      expect(fixture.mock.requests[0]?.body).toContain('include_usage');

      const store = openStore(fixture.home);
      const rows = store.listUsage({ limit: 10 });
      store.close();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        provider: 'openai',
        model: 'gpt-4o-mini',
        inputTokens: 5,
        outputTokens: 7,
        status: 'ok',
        httpStatus: 200,
        costSource: 'usage',
      });
      expect(rows[0]?.costMicros).toBe(
        priceTokens(loadPricing(fixture.home), 'openai', 'gpt-4o-mini', 5, 7),
      );
      expect(rows[0]?.costMicros).toBeGreaterThan(0);
      expect(reservationCount(fixture.home)).toBe(0);
    } finally {
      await fixture.close();
    }
  });

  it('rejects a bad token and a missing provider key before calling upstream', async () => {
    const fixture = await startFixture();
    try {
      const missing = await fetch(
        `http://127.0.0.1:${fixture.daemon.port}/openai/v1/chat/completions`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        },
      );
      expect(missing.status).toBe(401);
      const bad = await postProxy(
        fixture.daemon.port,
        'spndr_not-a-real-token-value',
        'openai',
        '/v1/models',
        {},
      );
      expect(bad.status).toBe(401);
      expect(fixture.mock.requests).toHaveLength(0);

      const bare = await createDaemon({
        home: fixture.home,
        port: 0,
        keystore: {
          async get() {
            return null;
          },
          async set() {},
          async delete() {
            return false;
          },
          async list() {
            return [];
          },
          backend: 'memory',
        },
        upstreams: {
          openai: fixture.mock.url,
          anthropic: fixture.mock.url,
          openrouter: fixture.mock.url,
          ollama: fixture.mock.url,
        },
      });
      try {
        const response = await postProxy(
          bare.port,
          fixture.token,
          'openai',
          '/v1/chat/completions',
          {
            model: 'gpt-4o-mini',
            messages: [{ role: 'user', content: 'hi' }],
          },
        );
        expect(response.status).toBe(401);
        const body = (await response.json()) as { error: { type: string } };
        expect(body.error.type).toBe('provider_key_missing');
      } finally {
        await bare.close();
      }
      expect(fixture.mock.requests).toHaveLength(0);
    } finally {
      await fixture.close();
    }
  });

  it('only accepts loopback Host headers and only binds 127.0.0.1', async () => {
    const fixture = await startFixture();
    try {
      expect(fixture.daemon.host).toBe('127.0.0.1');
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: fixture.daemon.port,
            path: '/health',
            headers: { host: 'evil.example' },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end();
      });
      expect(status).toBe(403);
      await expect(createDaemon({ home: fixture.home, host: '0.0.0.0', port: 0 })).rejects.toThrow(
        /127\.0\.0\.1/,
      );
    } finally {
      await fixture.close();
    }
  });
});

describe('proxy settlement on abort, timeout, and backpressure', () => {
  it('settles partial usage when the client cancels after one chunk', async () => {
    const body = {
      model: 'gpt-4o-mini',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    };
    const fixture = await startFixture({
      dailyUsd: 20,
      handle(_request, res) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: 'partial' } }],
            usage: { prompt_tokens: 12, completion_tokens: 51_000 },
          })}\n\n`,
        );
        return holdUntilClose(res);
      },
    });
    try {
      await readOneChunkThenCancel(fixture.daemon.port, fixture.token, body);
      const rows = await waitForUsage(fixture.home, (entries) => entries.length === 1);
      const pricing = loadPricing(fixture.home);
      expect(rows[0]).toMatchObject({
        status: 'error',
        httpStatus: 499,
        costSource: 'usage',
        inputTokens: 12,
        outputTokens: 51_000,
      });
      expect(rows[0]?.costMicros).toBe(priceTokens(pricing, 'openai', 'gpt-4o-mini', 12, 51_000));
      expect(rows[0]?.costMicros).toBeGreaterThan(0);
      expect(reservationCount(fixture.home)).toBe(0);
      const log = fs.readFileSync(daemonLogFile(fixture.home), 'utf8');
      expect(log).toContain('Client abort (499)');
      expect(log).not.toContain('timed out');
    } finally {
      await fixture.close();
    }
  });

  it('charges the streamed bytes when a disconnect has no usage block', async () => {
    const body = {
      model: 'gpt-4o-mini',
      stream: true,
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
    };
    const frame = `data: ${'y'.repeat(8_000)}\n\n`;
    const fixture = await startFixture({
      dailyUsd: 20,
      handle(_request, res) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(frame);
        return holdUntilClose(res);
      },
    });
    try {
      await readOneChunkThenCancel(fixture.daemon.port, fixture.token, body);
      const rows = await waitForUsage(fixture.home, (entries) => entries.length === 1);
      const estimate = requestEstimate(fixture.home, body);
      expect(rows[0]).toMatchObject({
        status: 'error',
        httpStatus: 499,
        costSource: 'estimate',
      });
      expect(rows[0]?.outputTokens).toBeGreaterThan(estimate.outputTokens);
      expect(rows[0]?.costMicros).toBeGreaterThan(estimate.costMicros);
      expect(rows[0]?.costMicros).toBeGreaterThan(0);
      expect(reservationCount(fixture.home)).toBe(0);
    } finally {
      await fixture.close();
    }
  });

  it('settles and releases the reservation when the client disconnects during backpressure', async () => {
    const body = {
      model: 'gpt-4o-mini',
      stream: true,
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    };
    const frame = `data: ${JSON.stringify({ choices: [{ delta: { content: 'z'.repeat(64 * 1024) } }] })}\n\n`;
    const fixture = await startFixture({
      dailyUsd: 20,
      handle(_request, res) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(frame);
        return holdUntilClose(res);
      },
    });
    try {
      const started = Date.now();
      const req = postRaw(fixture.daemon.port, fixture.token, body, (res) => {
        res.pause();
      });
      await waitFor(() => fixture.mock.requests.length === 1);
      await delay(150);
      req.destroy();
      const rows = await waitForUsage(fixture.home, (entries) => entries.length === 1);
      const estimate = requestEstimate(fixture.home, body);
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(rows[0]).toMatchObject({
        status: 'error',
        httpStatus: 499,
        costSource: 'estimate',
      });
      expect(rows[0]?.costMicros).toBeGreaterThanOrEqual(estimate.costMicros);
      expect(rows[0]?.costMicros).toBeGreaterThan(0);
      expect(rows[0]?.outputTokens).toBeGreaterThan(estimate.outputTokens);
      expect(reservationCount(fixture.home)).toBe(0);
    } finally {
      await fixture.close();
    }
  });

  it('lets a slow reader finish and settles the final usage', async () => {
    const body = {
      model: 'gpt-4o-mini',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    };
    const fixture = await startFixture({
      dailyUsd: 20,
      handle(_request, res) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'q'.repeat(64 * 1024) } }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 9 } })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      },
    });
    try {
      const text = await readSlowly(fixture.daemon.port, fixture.token, body, 300);
      expect(text).toContain('[DONE]');
      const rows = await waitForUsage(
        fixture.home,
        (entries) => entries[0]?.status === 'ok' && entries[0].outputTokens === 9,
      );
      expect(rows[0]).toMatchObject({
        status: 'ok',
        httpStatus: 200,
        costSource: 'usage',
        inputTokens: 3,
        outputTokens: 9,
      });
      expect(rows[0]?.costMicros).toBe(
        priceTokens(loadPricing(fixture.home), 'openai', 'gpt-4o-mini', 3, 9),
      );
    } finally {
      await fixture.close();
    }
  });

  it('charges the estimate when a non-streaming call times out before any bytes', async () => {
    const body = {
      model: 'gpt-4o-mini',
      max_tokens: 32,
      messages: [{ role: 'user', content: 'hi' }],
    };
    const fixture = await startFixture({
      dailyUsd: 20,
      requestTimeoutMs: 300,
      requestHardTimeoutMs: 5_000,
      handle(_request, res) {
        return holdUntilClose(res);
      },
    });
    try {
      const started = Date.now();
      const response = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/chat/completions',
        body,
      );
      expect(response.status).toBe(504);
      const payload = (await response.json()) as { error: { type: string } };
      expect(payload.error.type).toBe('upstream_timeout');
      expect(Date.now() - started).toBeLessThan(3_000);
      const rows = await waitForUsage(fixture.home, (entries) => entries.length === 1);
      const estimate = requestEstimate(fixture.home, body);
      expect(rows[0]).toMatchObject({
        status: 'error',
        httpStatus: 504,
        costSource: 'estimate',
        inputTokens: estimate.inputTokens,
        outputTokens: estimate.outputTokens,
        costMicros: estimate.costMicros,
      });
      expect(rows[0]?.costMicros).toBeGreaterThan(0);
      expect(reservationCount(fixture.home)).toBe(0);
      const log = fs.readFileSync(daemonLogFile(fixture.home), 'utf8');
      expect(log).toContain('timed out');
      expect(log).not.toContain('client abort');
    } finally {
      await fixture.close();
    }
  });

  it('resets the non-streaming idle timer while bytes are still arriving', async () => {
    const body = {
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'hi' }],
    };
    const fixture = await startFixture({
      dailyUsd: 20,
      requestTimeoutMs: 800,
      requestHardTimeoutMs: 8_000,
      async handle(_request, res) {
        res.socket?.setNoDelay(true);
        res.writeHead(200, { 'content-type': 'application/json' });
        const payload = JSON.stringify({
          id: 'mock',
          usage: { prompt_tokens: 2, completion_tokens: 3 },
        });
        const parts = payload.match(/.{1,8}/g) ?? [payload];
        for (let index = 0; index < parts.length; index += 1) {
          if (res.destroyed) return;
          res.write(parts[index] ?? '');
          if (index < parts.length - 1) await delay(250, res);
        }
        if (!res.destroyed) res.end();
      },
    });
    try {
      const started = Date.now();
      const response = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/chat/completions',
        body,
      );
      expect(response.status).toBe(200);
      expect(Date.now() - started).toBeGreaterThan(800);
      const rows = await waitForUsage(fixture.home, (entries) => entries.length === 1);
      expect(rows[0]).toMatchObject({
        status: 'ok',
        httpStatus: 200,
        costSource: 'usage',
        inputTokens: 2,
        outputTokens: 3,
      });
    } finally {
      await fixture.close();
    }
  });

  it('treats the stream timeout as idle time instead of a total deadline', async () => {
    const body = {
      model: 'gpt-4o-mini',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    };
    const fixture = await startFixture({
      dailyUsd: 20,
      streamTimeoutMs: 800,
      streamHardTimeoutMs: 8_000,
      async handle(_request, res) {
        res.socket?.setNoDelay(true);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (let index = 0; index < 6; index += 1) {
          if (res.destroyed) return;
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'a' } }] })}\n\n`);
          await delay(250, res);
        }
        if (res.destroyed) return;
        res.write(
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 4, completion_tokens: 6 } })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      },
    });
    try {
      const started = Date.now();
      const response = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/chat/completions',
        body,
      );
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).toContain('[DONE]');
      expect(Date.now() - started).toBeGreaterThan(800);
      const rows = await waitForUsage(fixture.home, (entries) => entries.length === 1);
      expect(rows[0]).toMatchObject({
        status: 'ok',
        costSource: 'usage',
        inputTokens: 4,
        outputTokens: 6,
      });
    } finally {
      await fixture.close();
    }
  });

  it('stops a stream at the hard cap even while bytes keep arriving', async () => {
    const body = {
      model: 'gpt-4o-mini',
      stream: true,
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    };
    const fixture = await startFixture({
      dailyUsd: 20,
      streamTimeoutMs: 30_000,
      streamHardTimeoutMs: 700,
      async handle(_request, res) {
        res.socket?.setNoDelay(true);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (let index = 0; index < 40; index += 1) {
          if (res.destroyed || res.writableEnded) return;
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'a' } }] })}\n\n`);
          const closed = await delay(100, res);
          if (closed) return;
        }
        if (!res.destroyed) res.end();
      },
    });
    try {
      const started = Date.now();
      const response = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/chat/completions',
        body,
      );
      expect(response.status).toBe(200);
      await response.text();
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThan(400);
      expect(elapsed).toBeLessThan(3_000);
      const rows = await waitForUsage(fixture.home, (entries) => entries.length === 1);
      const estimate = requestEstimate(fixture.home, body);
      expect(rows[0]).toMatchObject({
        status: 'error',
        httpStatus: 504,
      });
      expect(rows[0]?.costMicros).toBeGreaterThanOrEqual(estimate.costMicros);
      expect(rows[0]?.costMicros).toBeGreaterThan(0);
      expect(reservationCount(fixture.home)).toBe(0);
    } finally {
      await fixture.close();
    }
  });

  it('records a client abort instead of a timeout when the caller disconnects mid-request', async () => {
    const body = {
      model: 'gpt-4o-mini',
      max_tokens: 32,
      messages: [{ role: 'user', content: 'hi' }],
    };
    const fixture = await startFixture({
      dailyUsd: 20,
      requestTimeoutMs: 8_000,
      requestHardTimeoutMs: 8_000,
      handle(_request, res) {
        return holdUntilClose(res);
      },
    });
    try {
      const started = Date.now();
      const req = postRaw(fixture.daemon.port, fixture.token, body, (res) => {
        res.resume();
      });
      await waitFor(() => fixture.mock.requests.length === 1);
      req.destroy();
      const rows = await waitForUsage(fixture.home, (entries) => entries.length === 1);
      const estimate = requestEstimate(fixture.home, body);
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(rows[0]).toMatchObject({
        status: 'error',
        httpStatus: 499,
        costSource: 'estimate',
        inputTokens: estimate.inputTokens,
        outputTokens: estimate.outputTokens,
        costMicros: estimate.costMicros,
      });
      expect(rows[0]?.costMicros).toBeGreaterThan(0);
      const log = fs.readFileSync(daemonLogFile(fixture.home), 'utf8');
      expect(log).toContain('Client abort (499)');
      expect(log).not.toContain('timed out');
    } finally {
      await fixture.close();
    }
  });

  it('denies a held approval when the client leaves and does not call upstream', async () => {
    const body = {
      model: 'gpt-4o-mini',
      max_tokens: 20,
      messages: [{ role: 'user', content: 'please hold' }],
    };
    const fixture = await startFixture({ dailyUsd: 20 });
    try {
      const rule = await fetch(
        `http://127.0.0.1:${fixture.daemon.port}/api/v1/apps/demo/approval`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ aboveUsd: 0, timeoutSeconds: 30 }),
        },
      );
      expect(rule.status).toBe(200);
      const req = postRaw(fixture.daemon.port, fixture.token, body, (res) => {
        res.resume();
      });
      const id = await waitForApproval(fixture.daemon.port);
      req.destroy();
      await waitFor(async () => {
        const response = await fetch(
          `http://127.0.0.1:${fixture.daemon.port}/api/v1/approvals?status=denied`,
        );
        const payload = (await response.json()) as { approvals: Array<{ id: string }> };
        return payload.approvals.some((approval) => approval.id === id);
      });
      expect(fixture.mock.requests).toHaveLength(0);
      const allow = await fetch(`http://127.0.0.1:${fixture.daemon.port}/api/v1/approvals/${id}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'allow' }),
      });
      expect(allow.status).toBe(404);
      expect(fixture.mock.requests).toHaveLength(0);
      const rows = await waitForUsage(fixture.home, (entries) => entries.length === 1);
      expect(rows[0]).toMatchObject({
        status: 'rejected',
        httpStatus: 499,
        costMicros: 0,
        costSource: 'none',
      });
      expect(reservationCount(fixture.home)).toBe(0);
    } finally {
      await fixture.close();
    }
  });
});

function requestEstimate(home: string, body: { model: string }) {
  const raw = Buffer.from(JSON.stringify(body));
  return estimateRequest(
    'openai',
    JSON.parse(raw.toString('utf8')) as unknown,
    raw.length,
    loadPricing(home),
  );
}

function holdUntilClose(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    if (res.destroyed || res.writableEnded) {
      resolve();
      return;
    }
    res.on('close', () => resolve());
  });
}

function delay(ms: number, res?: ServerResponse): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    res?.on('close', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

async function waitFor(predicate: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await delay(15);
  }
}

async function waitForUsage(
  home: string,
  predicate: (rows: UsageRow[]) => boolean,
): Promise<UsageRow[]> {
  const deadline = Date.now() + 5_000;
  let last: UsageRow[] = [];
  while (Date.now() < deadline) {
    const store = openStore(home);
    try {
      last = store.listUsage({ limit: 10 });
    } finally {
      store.close();
    }
    if (predicate(last)) return last;
    await delay(20);
  }
  throw new Error(`usage row did not appear: ${JSON.stringify(last)}`);
}

function reservationCount(home: string): number {
  const db = new DatabaseSync(databaseFile(home), { readOnly: true, timeout: 5_000 });
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM reservations').get() as { n: number };
    return Number(row.n);
  } finally {
    db.close();
  }
}

async function readOneChunkThenCancel(port: number, token: string, body: unknown): Promise<void> {
  const payload = JSON.stringify(body);
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const fail = (error: Error): void => {
      if (settled) return;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ECONNRESET' || code === 'EPIPE') {
        finish();
        return;
      }
      settled = true;
      reject(error);
    };
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/openai/v1/chat/completions',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        res.once('data', (chunk: Buffer) => {
          if (!chunk.byteLength) {
            fail(new Error('expected one streamed chunk'));
            return;
          }
          req.destroy();
          finish();
        });
        res.on('error', fail);
        res.on('aborted', finish);
      },
    );
    req.on('error', fail);
    req.end(payload);
  });
}

function postRaw(
  port: number,
  token: string,
  body: unknown,
  onResponse: (res: http.IncomingMessage) => void,
): http.ClientRequest {
  const payload = JSON.stringify(body);
  const req = http.request(
    {
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/openai/v1/chat/completions',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      },
    },
    onResponse,
  );
  req.on('error', () => undefined);
  req.end(payload);
  return req;
}

function readSlowly(port: number, token: string, body: unknown, pauseMs: number): Promise<string> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/openai/v1/chat/completions',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        res.pause();
        setTimeout(() => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
          res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
          res.on('error', reject);
          res.resume();
        }, pauseMs);
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

async function waitForApproval(port: number): Promise<string> {
  let id = '';
  await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/approvals?status=pending`);
    const payload = (await response.json()) as { approvals: Array<{ id: string }> };
    id = payload.approvals[0]?.id ?? '';
    return id !== '';
  });
  return id;
}
