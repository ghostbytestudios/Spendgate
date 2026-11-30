import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { daemonLogFile, databaseFile, MemoryKeyStore, openStore } from '@spndr/core';
import { createDaemon } from './server.js';
import { controlFetch, postProxy, startFixture } from './test/harness.js';

const SECRET_PROMPT = 'SECRET_PROMPT_DO_NOT_LOG';

describe('approvals', () => {
  it('holds a request above the threshold and denies it when nobody answers', async () => {
    const fixture = await startFixture({ dailyUsd: 20 });
    try {
      const events = await openEvents(fixture.home, fixture.daemon.port);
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
            messages: [{ role: 'user', content: SECRET_PROMPT }],
          },
        );
        expect(response.status).toBe(403);
        const body = (await response.json()) as { error: { type: string } };
        expect(body.error.type).toBe('approval_expired');
        expect(fixture.mock.requests).toHaveLength(0);
        const streamed = await events.until('approval.resolved');
        expect(streamed).toContain('approval.requested');
        assertSecretUnstored(fixture.home, streamed);
      } finally {
        await events.cancel();
      }
    } finally {
      await fixture.close();
    }
  });

  it('forwards the request after it is allowed without storing the prompt', async () => {
    const fixture = await startFixture({ dailyUsd: 20 });
    try {
      const events = await openEvents(fixture.home, fixture.daemon.port);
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
            messages: [{ role: 'user', content: SECRET_PROMPT }],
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
        await response.text();
        expect(fixture.mock.requests).toHaveLength(1);
        expect(fixture.mock.requests[0]?.body).toContain(SECRET_PROMPT);

        const streamed = await events.until('usage.recorded');
        expect(streamed).toContain('approval.resolved');
        const store = openStore(fixture.home);
        const rows = store.listUsage({ limit: 10 });
        store.close();
        expect(rows[0]).toMatchObject({ status: 'ok', httpStatus: 200, model: 'gpt-4o-mini' });
        assertSecretUnstored(fixture.home, streamed);
        expect(readPersisted(fixture.home)).toContain('status=200');
      } finally {
        await events.cancel();
      }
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
      const listed = await controlFetch(home, daemon.port, '/approvals?status=pending');
      const body = (await listed.json()) as { approvals: Array<{ id: string }> };
      expect(body.approvals).toEqual([]);

      const expired = await controlFetch(home, daemon.port, '/approvals?status=expired');
      const expiredBody = (await expired.json()) as { approvals: Array<{ id: string }> };
      expect(expiredBody.approvals.map((row) => row.id)).toContain(pending.id);

      const allow = await controlFetch(home, daemon.port, `/approvals/${pending.id}`, {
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

function assertSecretUnstored(home: string, events: string): void {
  const persisted = readPersisted(home);
  expect(persisted).toContain('gpt-4o-mini');
  expect(persisted).not.toContain('SECRET');
  expect(events).not.toContain('SECRET');
}

/** Raw sqlite and the daemon log. The marker must not be in either. */
function readPersisted(home: string): string {
  const database = databaseFile(home);
  const log = daemonLogFile(home);
  expect(fs.existsSync(database)).toBe(true);
  expect(fs.existsSync(log)).toBe(true);
  return [database, `${database}-wal`, log]
    .filter((file) => fs.existsSync(file))
    .map((file) => fs.readFileSync(file).toString('utf8'))
    .join('\n');
}

function openEvents(
  home: string,
  port: number,
): Promise<{
  until: (needle: string) => Promise<string>;
  cancel: () => Promise<void>;
}> {
  return controlFetch(home, port, '/events').then((response) => {
    if (response.status !== 200) {
      throw new Error(`event stream rejected (${response.status})`);
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error('missing event stream');
    const decoder = new TextDecoder();
    let text = '';
    return {
      async until(needle: string): Promise<string> {
        const deadline = Date.now() + 5_000;
        while (!text.includes(needle)) {
          if (Date.now() >= deadline) {
            throw new Error(`event stream did not include ${needle}: ${text}`);
          }
          const remaining = Math.max(1, deadline - Date.now());
          const chunk = await readWithTimeout(reader, remaining, needle);
          if (chunk.done) break;
          if (chunk.value) text += decoder.decode(chunk.value, { stream: true });
        }
        return text;
      },
      cancel: () => reader.cancel(),
    };
  });
}

function readWithTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  remaining: number,
  needle: string,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`event stream stalled waiting for ${needle}`));
    }, remaining);
    reader.read().then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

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
