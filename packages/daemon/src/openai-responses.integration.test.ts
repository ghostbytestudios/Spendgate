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

describe('OpenAI Responses API usage', () => {
  it('settles a JSON response from input_tokens and output_tokens', async () => {
    await expectUsage(false);
  });

  it('settles a stream from the response.completed usage object', async () => {
    await expectUsage(true);
  });
});

async function expectUsage(stream: boolean): Promise<void> {
  const upstream = await startResponsesUpstream();
  try {
    const fixture = await startDaemon(upstream.url);
    try {
      const response = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/responses',
        {
          model: 'gpt-4o-mini',
          stream,
          input: SECRET_PROMPT,
        },
      );
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).toContain(SECRET_REPLY);
      expect(upstream.requests).toHaveLength(1);
      expect(upstream.requests[0]?.url).toBe('/v1/responses');
      expect(upstream.requests[0]?.headers.authorization).toBe('Bearer sk-provider-test-key');
      expect(upstream.requests[0]?.body).toContain(SECRET_PROMPT);

      const store = openStore(fixture.home);
      const rows = store.listUsage({ limit: 10 });
      store.close();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        provider: 'openai',
        model: 'gpt-4o-mini',
        inputTokens: 21,
        outputTokens: 8,
        costSource: 'usage',
        status: 'ok',
        httpStatus: 200,
      });
      expect(rows[0]?.costMicros).toBe(
        priceTokens(loadPricing(fixture.home), 'openai', 'gpt-4o-mini', 21, 8),
      );
      expect(rows[0]?.outputTokens).not.toBe(1024);
      const dumped = [
        databaseFile(fixture.home),
        `${databaseFile(fixture.home)}-wal`,
        daemonLogFile(fixture.home),
      ]
        .filter((file) => fs.existsSync(file))
        .map((file) => fs.readFileSync(file).toString('utf8'))
        .join('\n');
      expect(dumped).toContain('gpt-4o-mini');
      expect(dumped).not.toContain(SECRET_PROMPT);
      expect(dumped).not.toContain(SECRET_REPLY);
    } finally {
      await fixture.close();
    }
  } finally {
    await upstream.close();
  }
}

function startResponsesUpstream(): Promise<{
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
    const body = Buffer.concat(chunks).toString('utf8');
    requests.push({ url: req.url, headers: req.headers, body });
    let streaming = false;
    try {
      streaming = (JSON.parse(body) as { stream?: boolean }).stream === true;
    } catch {
      streaming = false;
    }
    if (streaming) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        `event: response.output_text.delta\ndata: ${JSON.stringify({
          type: 'response.output_text.delta',
          delta: SECRET_REPLY,
        })}\n\n`,
      );
      res.write(
        `event: response.completed\ndata: ${JSON.stringify({
          type: 'response.completed',
          response: {
            id: 'resp_test',
            usage: { input_tokens: 21, output_tokens: 8, total_tokens: 29 },
          },
        })}\n\n`,
      );
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'resp_test',
        object: 'response',
        output: [{ type: 'message', content: [{ type: 'output_text', text: SECRET_REPLY }] }],
        usage: { input_tokens: 21, output_tokens: 8, total_tokens: 29 },
      }),
    );
  });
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
  await keystore.set('openai', 'sk-provider-test-key');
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
