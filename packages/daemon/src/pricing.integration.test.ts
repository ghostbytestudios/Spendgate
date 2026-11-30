import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  daemonLogFile,
  databaseFile,
  loadPricing,
  openStore,
  priceTokens,
  usdToMicros,
} from '@spndr/core';
import { postProxy, startFixture } from './test/harness.js';
import type { CapturedRequest, MockResponse } from './test/mock-upstream.js';

const SECRET_REPLY = 'SECRET_REPLY_DO_NOT_LOG';

describe('pricing settlement', () => {
  it('refuses unpriced posts and records model lists at $0', async () => {
    const fixture = await startFixture({ dailyUsd: 5 });
    try {
      for (const path of [
        '/v1/images/generations',
        '/v1/audio/transcriptions',
        '/v1/fine_tuning/jobs',
        '/v1/batches',
        '/v1/files',
      ]) {
        const refused = await postProxy(fixture.daemon.port, fixture.token, 'openai', path, {
          model: 'dall-e-3',
          prompt: 'a cat',
        });
        expect(refused.status).toBe(403);
        const body = (await refused.json()) as { error: { type: string; message: string } };
        expect(body.error.type).toBe('endpoint_not_priceable');
        expect(body.error.message).toContain(path);
      }
      expect(fixture.mock.requests).toHaveLength(0);

      const models = await fetch(`http://127.0.0.1:${fixture.daemon.port}/openai/v1/models`, {
        headers: { authorization: `Bearer ${fixture.token}` },
      });
      expect(models.status).toBe(200);
      expect(fixture.mock.requests).toHaveLength(1);
      expect(fixture.mock.requests[0]?.method).toBe('GET');

      const store = openStore(fixture.home);
      const rows = store.listUsage({ limit: 20 });
      store.close();
      const listed = rows.find((row) => row.httpStatus === 200);
      expect(listed).toMatchObject({
        costMicros: 0,
        inputTokens: 0,
        outputTokens: 0,
        costSource: 'none',
        status: 'ok',
      });
      expect(rows.filter((row) => row.httpStatus === 403).length).toBe(5);
    } finally {
      await fixture.close();
    }
  });

  it('holds an unpriced path and an unknown model when an approval rule exists', async () => {
    const fixture = await startFixture({ dailyUsd: 50 });
    try {
      const rule = await fetch(
        `http://127.0.0.1:${fixture.daemon.port}/api/v1/apps/demo/approval`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ aboveUsd: 1000, timeoutSeconds: 1 }),
        },
      );
      expect(rule.status).toBe(200);

      const known = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/chat/completions',
        {
          model: 'gpt-4o-mini',
          max_tokens: 16,
          messages: [{ role: 'user', content: 'hi' }],
        },
      );
      expect(known.status).toBe(200);

      const images = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/images/generations',
        { model: 'dall-e-3', prompt: 'a cat' },
      );
      expect(images.status).toBe(403);
      const imageBody = (await images.json()) as { error: { type: string; reason: string } };
      expect(imageBody.error.type).toBe('approval_expired');
      expect(imageBody.error.reason).toBe('unpriced_endpoint');

      const unknown = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/chat/completions',
        {
          model: 'not-a-real-model',
          max_tokens: 16,
          messages: [{ role: 'user', content: 'hi' }],
        },
      );
      expect(unknown.status).toBe(403);
      const unknownBody = (await unknown.json()) as { error: { type: string; reason: string } };
      expect(unknownBody.error.type).toBe('approval_expired');
      expect(unknownBody.error.reason).toBe('unknown_model');
      expect(fixture.mock.requests).toHaveLength(1);
    } finally {
      await fixture.close();
    }
  });

  it('settles a Responses stream from response.usage instead of the 1024 estimate', async () => {
    const fixture = await startFixture({ dailyUsd: 20, respond: responsesUpstream });
    try {
      const streamed = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/responses',
        { model: 'gpt-4o-mini', stream: true, input: 'hello' },
      );
      expect(streamed.status).toBe(200);
      expect(await streamed.text()).toContain('response.completed');
      expect(fixture.mock.requests[0]?.body).not.toContain('include_usage');
      expect(fixture.mock.requests[0]?.body).not.toContain('stream_options');

      const final = await postProxy(fixture.daemon.port, fixture.token, 'openai', '/v1/responses', {
        model: 'gpt-4o-mini',
        input: 'hello',
      });
      expect(final.status).toBe(200);

      const store = openStore(fixture.home);
      const rows = store.listUsage({ limit: 10 });
      store.close();
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row).toMatchObject({
          inputTokens: 20,
          outputTokens: 90_000,
          costSource: 'usage',
          status: 'ok',
        });
        expect(row.outputTokens).not.toBe(1024);
        expect(row.costMicros).toBe(
          priceTokens(loadPricing(fixture.home), 'openai', 'gpt-4o-mini', 20, 90_000),
        );
      }
      const dumped = [
        databaseFile(fixture.home),
        `${databaseFile(fixture.home)}-wal`,
        daemonLogFile(fixture.home),
      ]
        .filter((file) => fs.existsSync(file))
        .map((file) => fs.readFileSync(file).toString('utf8'))
        .join('\n');
      expect(dumped).not.toContain(SECRET_REPLY);
    } finally {
      await fixture.close();
    }
  });

  it('uses OpenRouter usage.cost and Anthropic cache token rates', async () => {
    const fixture = await startFixture({ dailyUsd: 20, respond: costUpstream });
    try {
      const openrouter = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openrouter',
        '/v1/chat/completions',
        { model: 'openai/gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] },
      );
      expect(openrouter.status).toBe(200);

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

      const pricing = loadPricing(fixture.home);
      const store = openStore(fixture.home);
      const rows = store.listUsage({ limit: 10 });
      store.close();
      const router = rows.find((row) => row.provider === 'openrouter');
      const claude = rows.find((row) => row.provider === 'anthropic');
      expect(router).toMatchObject({
        inputTokens: 100,
        outputTokens: 40,
        costMicros: usdToMicros(0.42),
        costSource: 'usage',
      });
      expect(router?.costMicros).not.toBe(
        priceTokens(pricing, 'openrouter', 'openai/gpt-4o-mini', 100, 40),
      );
      expect(claude).toMatchObject({ inputTokens: 100, outputTokens: 50, costSource: 'usage' });
      expect(claude?.costMicros).toBe(
        priceTokens(pricing, 'anthropic', 'claude-3-5-haiku-latest', 100, 50, {
          cacheCreationInputTokens: 1_000,
          cacheReadInputTokens: 2_000,
        }),
      );
    } finally {
      await fixture.close();
    }
  });

  it('forwards an unpriced path once an approval allows it', async () => {
    const fixture = await startFixture({ dailyUsd: 20 });
    try {
      const rule = await fetch(
        `http://127.0.0.1:${fixture.daemon.port}/api/v1/apps/demo/approval`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ aboveUsd: 1000, timeoutSeconds: 30 }),
        },
      );
      expect(rule.status).toBe(200);
      const pending = postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/images/generations',
        { model: 'dall-e-3', prompt: 'a cat' },
      );
      const id = await waitForApproval(fixture.daemon.port);
      const decision = await fetch(
        `http://127.0.0.1:${fixture.daemon.port}/api/v1/approvals/${id}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ decision: 'allow' }),
        },
      );
      expect(decision.status).toBe(200);
      const response = await pending;
      expect(response.status).toBe(200);
      expect(fixture.mock.requests).toHaveLength(1);
      expect(fixture.mock.requests[0]?.url).toBe('/v1/images/generations');
    } finally {
      await fixture.close();
    }
  });

  it('prices an unknown model at the o1-pro tier when nobody is approving calls', async () => {
    const fixture = await startFixture({ dailyUsd: 20 });
    try {
      const response = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/chat/completions',
        {
          model: 'not-a-real-model',
          max_tokens: 16,
          messages: [{ role: 'user', content: 'hi' }],
        },
      );
      expect(response.status).toBe(200);
      const store = openStore(fixture.home);
      const rows = store.listUsage({ limit: 5 });
      store.close();
      expect(rows[0]?.costMicros).toBe(
        priceTokens(loadPricing(fixture.home), 'openai', 'not-a-real-model', 11, 13),
      );
      expect(rows[0]?.costMicros).toBe(
        usdToMicros((11 / 1_000_000) * 150 + (13 / 1_000_000) * 600),
      );
    } finally {
      await fixture.close();
    }
  });
});

async function waitForApproval(port: number): Promise<string> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/approvals?status=pending`);
    const body = (await response.json()) as { approvals: Array<{ id: string }> };
    const id = body.approvals[0]?.id;
    if (id) return id;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('no held request appeared');
}

function responsesUpstream(request: CapturedRequest): MockResponse | undefined {
  if (request.url?.split('?')[0] !== '/v1/responses') return undefined;
  let stream = false;
  try {
    stream = (JSON.parse(request.body || '{}') as { stream?: boolean }).stream === true;
  } catch {
    stream = false;
  }
  const usage = { input_tokens: 20, output_tokens: 90_000 };
  if (!stream) {
    return {
      body: JSON.stringify({
        id: 'resp_test',
        object: 'response',
        output: [{ content: [{ text: SECRET_REPLY }] }],
        usage,
      }),
    };
  }
  const completed = {
    type: 'response.completed',
    response: {
      id: 'resp_test',
      output: [{ content: [{ text: SECRET_REPLY }] }],
      usage,
    },
  };
  return {
    contentType: 'text/event-stream',
    body: `event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`,
  };
}

function costUpstream(request: CapturedRequest): MockResponse | undefined {
  if (request.url?.startsWith('/v1/chat/completions')) {
    return {
      body: JSON.stringify({
        usage: { prompt_tokens: 100, completion_tokens: 40, cost: 0.42 },
      }),
    };
  }
  if (request.url?.startsWith('/v1/messages')) {
    return {
      body: JSON.stringify({
        usage: {
          input_tokens: 100,
          output_tokens: 50,
          cache_creation_input_tokens: 1_000,
          cache_read_input_tokens: 2_000,
        },
      }),
    };
  }
  return undefined;
}
