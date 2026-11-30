import { describe, expect, it } from 'vitest';
import { controlFetch, postProxy, startFixture } from './test/harness.js';

describe('approvals', () => {
  it('holds a request above the threshold and denies it when nobody answers', async () => {
    const fixture = await startFixture({ dailyUsd: 20 });
    try {
      const rule = await controlFetch(fixture.home, fixture.daemon.port, '/apps/demo/approval', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ aboveUsd: 0, timeoutSeconds: 1 }),
      });
      expect(rule.status).toBe(200);

      const response = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/chat/completions',
        {
          model: 'gpt-4o-mini',
          max_tokens: 20,
          messages: [{ role: 'user', content: 'SECRET_PROMPT_DO_NOT_LOG' }],
        },
      );
      expect(response.status).toBe(403);
      const body = (await response.json()) as { error: { type: string } };
      expect(body.error.type).toBe('approval_expired');
      expect(fixture.mock.requests).toHaveLength(0);
    } finally {
      await fixture.close();
    }
  });

  it('forwards the request after it is allowed', async () => {
    const fixture = await startFixture({ dailyUsd: 20 });
    try {
      await controlFetch(fixture.home, fixture.daemon.port, '/apps/demo/approval', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ aboveUsd: 0, timeoutSeconds: 30 }),
      });
      const pending = postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/chat/completions',
        {
          model: 'gpt-4o-mini',
          max_tokens: 20,
          messages: [{ role: 'user', content: 'please hold' }],
        },
      );
      const id = await waitForApproval(fixture.home, fixture.daemon.port);
      const decision = await controlFetch(fixture.home, fixture.daemon.port, `/approvals/${id}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'allow' }),
      });
      expect(decision.status).toBe(200);
      const response = await pending;
      expect(response.status).toBe(200);
      expect(fixture.mock.requests).toHaveLength(1);
      expect(fixture.mock.requests[0]?.body).not.toContain('SECRET');
    } finally {
      await fixture.close();
    }
  });
});

async function waitForApproval(home: string, port: number): Promise<string> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const response = await controlFetch(home, port, '/approvals?status=pending');
    const body = (await response.json()) as { approvals: Array<{ id: string }> };
    const id = body.approvals[0]?.id;
    if (id) return id;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('no held request appeared');
}
