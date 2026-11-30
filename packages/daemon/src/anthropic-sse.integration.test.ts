import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  daemonLogFile,
  databaseFile,
  loadPricing,
  MemoryKeyStore,
  openStore,
  priceTokens,
  type ProviderId,
} from '@spndr/core';
import { createDaemon } from '@spndr/daemon';
import { postProxy } from './test/harness.js';

const SECRET_PROMPT = 'SECRET_PROMPT_DO_NOT_LOG';
const SECRET_REPLY = 'SECRET_REPLY_DO_NOT_LOG';

describe('anthropic SSE usage', () => {
  it('settles a message stream from message_start and message_delta', async () => {
    const upstream = await startAnthropicSse();
    try {
      const fixture = await startDaemon(upstream.url);
      try {
        const response = await postProxy(
          fixture.daemon.port,
          fixture.token,
          'anthropic',
          '/v1/messages',
          {
            model: 'claude-3-5-haiku-latest',
            max_tokens: 32,
            stream: true,
            messages: [{ role: 'user', content: SECRET_PROMPT }],
          },
        );
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(text).toContain(SECRET_REPLY);
        expect(text).toContain('message_delta');
        expect(upstream.requests).toHaveLength(1);
        expect(upstream.requests[0]?.url).toBe('/v1/messages');
        expect(upstream.requests[0]?.headers['x-api-key']).toBe('sk-ant-provider-test');
        expect(upstream.requests[0]?.body).toContain(SECRET_PROMPT);

        const store = openStore(fixture.home);
        const rows = store.listUsage({ limit: 10 });
        store.close();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          provider: 'anthropic',
          model: 'claude-3-5-haiku-latest',
          inputTokens: 10,
          outputTokens: 7,
          costSource: 'usage',
          status: 'ok',
          httpStatus: 200,
        });
        expect(rows[0]?.costMicros).toBe(
          priceTokens(loadPricing(fixture.home), 'anthropic', 'claude-3-5-haiku-latest', 10, 7),
        );
        expect(rows[0]?.outputTokens).not.toBe(32);
        assertSecretsUnstored(fixture.home);
      } finally {
        await fixture.close();
      }
    } finally {
      await upstream.close();
    }
  });
});

function assertSecretsUnstored(home: string): void {
  const dumped = [databaseFile(home), `${databaseFile(home)}-wal`, daemonLogFile(home)]
    .filter((file) => fs.existsSync(file))
    .map((file) => fs.readFileSync(file).toString('utf8'))
    .join('\n');
  expect(dumped).toContain('claude-3-5-haiku-latest');
  expect(dumped).not.toContain(SECRET_PROMPT);
  expect(dumped).not.toContain(SECRET_REPLY);
}

function startAnthropicSse(): Promise<{
  url: string;
  requests: Array<{ url: string | undefined; headers: http.IncomingHttpHeaders; body: string }>;
  close: () => Promise<void>;
}> {
  const requests: Array<{
    url: string | undefined;
    headers: http.IncomingHttpHeaders;
    body: string;
  }> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    requests.push({
      url: req.url,
      headers: req.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    });
    const events = [
      {
        type: 'message_start',
        message: {
          id: 'msg_test',
          type: 'message',
          role: 'assistant',
          content: [],
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: SECRET_REPLY },
      },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 7 },
      },
      { type: 'message_stop' },
    ];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of events) {
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    }
    res.end();
  });
  return listen(server, requests);
}

function listen(
  server: http.Server,
  requests: Array<{ url: string | undefined; headers: http.IncomingHttpHeaders; body: string }>,
): Promise<{
  url: string;
  requests: Array<{ url: string | undefined; headers: http.IncomingHttpHeaders; body: string }>;
  close: () => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('upstream failed to bind'));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        requests,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

async function startDaemon(upstream: string): Promise<{
  home: string;
  daemon: Awaited<ReturnType<typeof createDaemon>>;
  token: string;
  close: () => Promise<void>;
}> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spndr-'));
  const keystore = new MemoryKeyStore();
  await keystore.set('anthropic', 'sk-ant-provider-test');
  const upstreams = Object.fromEntries(
    (['openai', 'anthropic', 'openrouter', 'ollama'] as const).map((provider) => [
      provider,
      upstream,
    ]),
  ) as Record<ProviderId, string>;
  const daemon = await createDaemon({ home, port: 0, keystore, upstreams });
  const store = openStore(home);
  const created = store.createApp('demo');
  store.setCap('demo', 'daily', 5);
  store.close();
  return {
    home,
    daemon,
    token: created.token,
    close: async () => {
      await daemon.close();
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}
