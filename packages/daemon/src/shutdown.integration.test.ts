import { describe, expect, it } from 'vitest';
import { openStore } from '@spndr/core';
import { controlFetch, postProxy, startFixture } from './test/harness.js';

describe('daemon shutdown', () => {
  it('finishes promptly while a dashboard SSE client is attached', async () => {
    const fixture = await startFixture();
    try {
      const events = await controlFetch(fixture.home, fixture.daemon.port, '/events');
      expect(events.ok).toBe(true);
      const reader = events.body?.getReader();
      if (!reader) throw new Error('missing event stream');
      const first = await reader.read();
      expect(first.done).toBe(false);

      const started = Date.now();
      await fixture.daemon.close();
      expect(Date.now() - started).toBeLessThan(1_000);
      await reader.cancel().catch(() => undefined);
    } finally {
      await fixture.close();
    }
  });

  it('denies a held approval and aborts an upstream request before closing', async () => {
    const held = await startFixture({ dailyUsd: 20 });
    const upstream = await startFixture({ holdFirst: true, dailyUsd: 20 });
    try {
      await controlFetch(held.home, held.daemon.port, '/apps/demo/approval', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ aboveUsd: 0, timeoutSeconds: 30 }),
      });
      const waiting = postProxy(held.daemon.port, held.token, 'openai', '/v1/chat/completions', {
        model: 'gpt-4o-mini',
        max_tokens: 20,
        messages: [{ role: 'user', content: 'please hold' }],
      });
      const approvalId = await waitForApproval(held.home, held.daemon.port);

      const proxied = postProxy(
        upstream.daemon.port,
        upstream.token,
        'openai',
        '/v1/chat/completions',
        {
          model: 'gpt-4o-mini',
          max_tokens: 20,
          messages: [{ role: 'user', content: 'please stall' }],
        },
      );
      const seen = Date.now() + 3_000;
      while (upstream.mock.requests.length === 0 && Date.now() < seen) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(upstream.mock.requests.length).toBe(1);

      const started = Date.now();
      await held.daemon.close();
      await upstream.daemon.close();
      expect(Date.now() - started).toBeLessThan(1_000);

      const denied = await waiting;
      expect(denied.status).toBe(403);
      const deniedBody = (await denied.json()) as { error: { type: string } };
      expect(deniedBody.error.type).toBe('approval_denied');

      const store = openStore(held.home);
      const rows = store.listApprovals('denied');
      store.close();
      expect(rows.map((row) => row.id)).toContain(approvalId);

      const settled = openStore(upstream.home);
      const usage = settled.listUsage({ limit: 10 });
      settled.close();
      expect(usage[0]).toMatchObject({ status: 'error' });
      expect(usage[0]?.httpStatus).toBeGreaterThanOrEqual(499);
      await proxied.catch(() => undefined);
    } finally {
      held.mock.release();
      upstream.mock.release();
      await held.close();
      await upstream.close();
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
