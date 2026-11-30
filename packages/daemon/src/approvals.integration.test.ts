import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { databaseFile, daemonLogFile } from '@spndr/core';
import { adminAuth, postProxy, startFixture } from './test/harness.js';

describe('approvals', () => {
  it('holds a request above the threshold and denies it when nobody answers', async () => {
    const fixture = await startFixture({ dailyUsd: 20 });
    try {
      const rule = await fetch(
        `http://127.0.0.1:${fixture.daemon.port}/api/v1/apps/demo/approval`,
        {
          method: 'PUT',
          headers: { ...adminAuth(fixture.home), 'content-type': 'application/json' },
          body: JSON.stringify({ aboveUsd: 0, timeoutSeconds: 1 }),
        },
      );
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
      const auth = adminAuth(fixture.home);
      await fetch(`http://127.0.0.1:${fixture.daemon.port}/api/v1/apps/demo/approval`, {
        method: 'PUT',
        headers: { ...auth, 'content-type': 'application/json' },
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
          messages: [{ role: 'user', content: 'SECRET_PROMPT_DO_NOT_LOG' }],
        },
      );
      const id = await waitForApproval(fixture.daemon.port, auth);
      const decision = await fetch(
        `http://127.0.0.1:${fixture.daemon.port}/api/v1/approvals/${id}`,
        {
          method: 'POST',
          headers: { ...auth, 'content-type': 'application/json' },
          body: JSON.stringify({ decision: 'allow' }),
        },
      );
      expect(decision.status).toBe(200);
      const response = await pending;
      expect(response.status).toBe(200);
      expect(fixture.mock.requests).toHaveLength(1);
      expect(fixture.mock.requests[0]?.body).toContain('SECRET_PROMPT_DO_NOT_LOG');
      const disk =
        fs.readFileSync(databaseFile(fixture.home)) +
        (fs.existsSync(daemonLogFile(fixture.home))
          ? fs.readFileSync(daemonLogFile(fixture.home), 'utf8')
          : '');
      expect(disk.includes('SECRET_PROMPT_DO_NOT_LOG')).toBe(false);
    } finally {
      await fixture.close();
    }
  });
});

async function waitForApproval(port: number, auth: { authorization: string }): Promise<string> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/approvals?status=pending`, {
      headers: auth,
    });
    const body = (await response.json()) as { approvals: Array<{ id: string }> };
    const id = body.approvals[0]?.id;
    if (id) return id;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('no held request appeared');
}
