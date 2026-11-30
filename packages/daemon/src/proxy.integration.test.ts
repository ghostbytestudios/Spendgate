import http from 'node:http';
import { describe, expect, it } from 'vitest';
import { createDaemon, isLoopbackHost, joinUpstream, matchProvider } from '@spndr/daemon';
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

  it('asks chat completion streams to include usage and leaves Responses alone', () => {
    const prepared = prepareBody(
      'openai',
      Buffer.from(JSON.stringify({ model: 'gpt-4o-mini', stream: true })),
      'application/json',
      '/v1/chat/completions',
    );
    expect(JSON.parse(prepared.raw.toString('utf8'))).toMatchObject({
      stream_options: { include_usage: true },
    });
    const responses = prepareBody(
      'openai',
      Buffer.from(JSON.stringify({ model: 'gpt-4o-mini', stream: true })),
      'application/json',
      '/v1/responses',
    );
    expect(JSON.parse(responses.raw.toString('utf8'))).not.toHaveProperty('stream_options');
    const openrouter = prepareBody(
      'openrouter',
      Buffer.from(JSON.stringify({ model: 'openai/gpt-4o-mini', stream: true })),
      'application/json',
      '/v1/chat/completions',
    );
    expect(JSON.parse(openrouter.raw.toString('utf8'))).toMatchObject({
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
