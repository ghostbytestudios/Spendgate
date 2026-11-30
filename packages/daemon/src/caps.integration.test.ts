import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { estimateRequest, loadPricing, MemoryKeyStore, openStore } from '@spndr/core';
import { createDaemon } from '@spndr/daemon';
import { postProxy, startFixture } from './test/harness.js';

describe('spend caps', () => {
  it('rejects an over-cap request with 402 and does not call the provider', async () => {
    const fixture = await startFixture({ dailyUsd: 0.01 });
    try {
      const response = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/chat/completions',
        {
          model: 'gpt-4o',
          messages: [{ role: 'user', content: 'x'.repeat(20_000) }],
        },
      );
      expect(response.status).toBe(402);
      const body = (await response.json()) as {
        error: { type: string; message: string; period: string; capUsd: number };
      };
      expect(body.error.type).toBe('spend_cap_exceeded');
      expect(body.error.period).toBe('daily');
      expect(body.error.capUsd).toBe(0.01);
      expect(body.error.message).toContain('daily spend cap');
      expect(fixture.mock.requests).toHaveLength(0);
    } finally {
      await fixture.close();
    }
  });

  it('clamps a missing output limit so the worst case fits the remaining cap', async () => {
    const fixture = await startFixture({ dailyUsd: 1 });
    try {
      const response = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/chat/completions',
        {
          model: 'unlisted-200k',
          messages: [{ role: 'user', content: 'hi' }],
        },
      );
      expect(response.status).toBe(200);
      const pricing = loadPricing();
      const sent = JSON.parse(fixture.mock.requests[0]?.body ?? '{}') as {
        max_completion_tokens?: number;
      };
      expect(sent.max_completion_tokens).toBeGreaterThan(1024);
      const estimate = estimateRequest('openai', sent, 0, pricing);
      expect(estimate.costMicros).toBeLessThanOrEqual(1_000_000);
      expect(estimate.outputTokens).toBeLessThan(200_000);
      expect(
        estimateRequest('openai', { ...sent, max_completion_tokens: 200_000 }, 0, pricing)
          .costMicros,
      ).toBeGreaterThan(1_000_000);

      const anthropic = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'anthropic',
        '/v1/messages',
        { model: 'claude-3-5-haiku-latest', messages: [{ role: 'user', content: 'hi' }] },
      );
      expect(anthropic.status).toBe(200);
      const anthropicBody = JSON.parse(fixture.mock.requests[1]?.body ?? '{}') as {
        max_tokens?: number;
      };
      expect(anthropicBody.max_tokens).toBeGreaterThan(0);

      const responses = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/responses',
        { model: 'gpt-4o', input: 'hi' },
      );
      expect(responses.status).toBe(200);
      const responsesBody = JSON.parse(fixture.mock.requests[2]?.body ?? '{}') as {
        max_output_tokens?: number;
      };
      expect(responsesBody.max_output_tokens).toBeGreaterThan(0);

      const ollama = await postProxy(fixture.daemon.port, fixture.token, 'ollama', '/api/chat', {
        model: 'llama3.1',
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect(ollama.status).toBe(200);
      expect(fixture.mock.requests[3]?.body).not.toContain('num_predict');
    } finally {
      await fixture.close();
    }
  });

  it('lowers an explicit max_tokens that would cost more than the cap', async () => {
    const fixture = await startFixture({ dailyUsd: 0.5 });
    try {
      const response = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/chat/completions',
        {
          model: 'gpt-4o',
          max_tokens: 100_000,
          messages: [{ role: 'user', content: 'hi' }],
        },
      );
      expect(response.status).toBe(200);
      const sent = JSON.parse(fixture.mock.requests[0]?.body ?? '{}') as { max_tokens?: number };
      expect(sent.max_tokens).toBeLessThan(100_000);
      expect(sent.max_tokens).toBeGreaterThan(0);
      const estimate = estimateRequest('openai', sent, 0, loadPricing());
      expect(estimate.costMicros).toBeLessThanOrEqual(500_000);
    } finally {
      await fixture.close();
    }
  });

  it('lets an under-cap request through', async () => {
    const fixture = await startFixture({ dailyUsd: 1 });
    try {
      const response = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/chat/completions',
        {
          model: 'gpt-4o-mini',
          max_tokens: 10,
          messages: [{ role: 'user', content: 'hi' }],
        },
      );
      expect(response.status).toBe(200);
      expect(fixture.mock.requests).toHaveLength(1);
      const sent = JSON.parse(fixture.mock.requests[0]?.body ?? '{}') as { max_tokens?: number };
      expect(sent.max_tokens).toBe(10);
    } finally {
      await fixture.close();
    }
  });

  it('counts an in-flight reservation so a second request cannot slip past the cap', async () => {
    const fixture = await startFixture({ dailyUsd: 1, holdFirst: true });
    try {
      const first = postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/chat/completions',
        {
          model: 'gpt-4o',
          max_tokens: 90_000,
          messages: [{ role: 'user', content: 'one' }],
        },
      );
      await waitFor(() => fixture.mock.requests.length === 1);
      const second = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/chat/completions',
        {
          model: 'gpt-4o',
          max_tokens: 90_000,
          messages: [{ role: 'user', content: 'two' }],
        },
      );
      expect(second.status).toBe(200);
      const pricing = loadPricing();
      const sent = fixture.mock.requests.map(
        (request) => JSON.parse(request.body) as { max_tokens?: number },
      );
      expect(sent[0]?.max_tokens).toBe(90_000);
      expect(sent[1]?.max_tokens).toBeLessThan(90_000);
      const worst = sent.reduce(
        (sum, body) => sum + estimateRequest('openai', body, 0, pricing).costMicros,
        0,
      );
      expect(worst).toBeLessThanOrEqual(1_000_000);

      const blocked = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/chat/completions',
        {
          model: 'gpt-4o',
          messages: [{ role: 'user', content: 'x'.repeat(200_000) }],
        },
      );
      expect(blocked.status).toBe(402);
      expect(fixture.mock.requests).toHaveLength(2);
      fixture.mock.release();
      expect((await first).status).toBe(200);
    } finally {
      fixture.mock.release();
      await fixture.close();
    }
  });

  it('drops reservations left by a crash when the daemon starts', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spndr-cap-'));
    const setup = openStore(home);
    const created = setup.createApp('demo');
    setup.setCap('demo', 'daily', 1);
    expect(setup.tryReserve({ appId: created.app.id, estimateMicros: 900_000 }).ok).toBe(true);
    setup.close();
    const daemon = await createDaemon({ home, port: 0, keystore: new MemoryKeyStore() });
    try {
      const store = openStore(home);
      expect(store.tryReserve({ appId: created.app.id, estimateMicros: 900_000 }).ok).toBe(true);
      store.close();
    } finally {
      await daemon.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the upstream request');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
