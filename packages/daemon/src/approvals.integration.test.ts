import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MemoryKeyStore, openStore } from '@spndr/core';
import { createDaemon } from './server.js';
import { postProxy, startFixture } from './test/harness.js';

describe('approvals', () => {
  it('holds a request above the threshold and denies it when nobody answers', async () => {
    const fixture = await startFixture({ dailyUsd: 20 });
    try {
      const rule = await fetch(
        `http://127.0.0.1:${fixture.daemon.port}/api/v1/apps/demo/approval`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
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
      await fetch(`http://127.0.0.1:${fixture.daemon.port}/api/v1/apps/demo/approval`, {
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
      expect(fixture.mock.requests[0]?.body).not.toContain('SECRET');
    } finally {
      await fixture.close();
    }
  });

  it('expires approvals left pending by the previous process, so allow is not a live hold', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spndr-restart-'));
    const store = openStore(home);
    const created = store.createApp('demo');
    const pending = store.createApproval({
      appId: created.app.id,
      appName: 'demo',
      provider: 'openai',
      model: 'gpt-4o-mini',
      estimateMicros: 50_000,
      timeoutMs: 120_000,
    });
    store.close();
    const daemon = await createDaemon({ home, port: 0, keystore: new MemoryKeyStore() });
    try {
      const listed = await fetch(`http://127.0.0.1:${daemon.port}/api/v1/approvals?status=pending`);
      const body = (await listed.json()) as { approvals: Array<{ id: string }> };
      expect(body.approvals).toEqual([]);

      const expired = await fetch(
        `http://127.0.0.1:${daemon.port}/api/v1/approvals?status=expired`,
      );
      const expiredBody = (await expired.json()) as { approvals: Array<{ id: string }> };
      expect(expiredBody.approvals.map((row) => row.id)).toContain(pending.id);

      const allow = await fetch(`http://127.0.0.1:${daemon.port}/api/v1/approvals/${pending.id}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'allow' }),
      });
      expect(allow.status).toBe(404);
    } finally {
      await daemon.close();
      fs.rmSync(home, { recursive: true, force: true });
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
