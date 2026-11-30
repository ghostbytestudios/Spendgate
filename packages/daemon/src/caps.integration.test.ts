import { describe, expect, it } from 'vitest';
import { postProxy, startFixture } from './test/harness.js';

describe('spend caps', () => {
  it('rejects an over-cap request with 402 and does not call the provider', async () => {
    const fixture = await startFixture({ dailyUsd: 0.5 });
    try {
      const response = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/chat/completions',
        {
          model: 'o1-pro',
          max_tokens: 100_000,
          messages: [{ role: 'user', content: 'x'.repeat(20_000) }],
        },
      );
      expect(response.status).toBe(402);
      const body = (await response.json()) as {
        error: { type: string; message: string; period: string; capUsd: number };
      };
      expect(body.error.type).toBe('spend_cap_exceeded');
      expect(body.error.period).toBe('daily');
      expect(body.error.capUsd).toBe(0.5);
      expect(body.error.message).toContain('daily spend cap');
      expect(fixture.mock.requests).toHaveLength(0);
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
          model: 'o1-pro',
          max_tokens: 10,
          messages: [{ role: 'user', content: 'x'.repeat(16_000) }],
        },
      );
      await waitFor(() => fixture.mock.requests.length === 1);
      const second = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/chat/completions',
        {
          model: 'o1-pro',
          max_tokens: 10,
          messages: [{ role: 'user', content: 'y'.repeat(16_000) }],
        },
      );
      expect(second.status).toBe(402);
      fixture.mock.release();
      expect((await first).status).toBe(200);
      expect(fixture.mock.requests).toHaveLength(1);
    } finally {
      fixture.mock.release();
      await fixture.close();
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
