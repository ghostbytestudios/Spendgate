import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStore } from '@spndr/core';
import { run } from './program.js';

const homes: string[] = [];
let previousKeystore: string | undefined;

beforeEach(() => {
  previousKeystore = process.env.SPNDR_KEYSTORE;
  process.env.SPNDR_KEYSTORE = 'memory';
});

afterEach(() => {
  if (previousKeystore === undefined) delete process.env.SPNDR_KEYSTORE;
  else process.env.SPNDR_KEYSTORE = previousKeystore;
  for (const home of homes) fs.rmSync(home, { recursive: true, force: true });
  homes.length = 0;
});

describe('spndr cli', () => {
  it('creates an app, sets caps, and does not show the token again', async () => {
    const home = tempHome();
    const created = await capture([
      'node',
      'spndr',
      '--home',
      home,
      '--json',
      'apps',
      'add',
      'cursor',
    ]);
    expect(created.code).toBe(0);
    const parsed = JSON.parse(created.stdout) as { token: string; app: string };
    expect(parsed.token.startsWith('spndr_')).toBe(true);

    const listed = await capture(['node', 'spndr', '--home', home, '--json', 'apps', 'list']);
    expect(listed.stdout).not.toContain(parsed.token);
    expect(JSON.parse(listed.stdout)).toMatchObject({ apps: [{ name: 'cursor' }] });

    const duplicate = await capture(['node', 'spndr', '--home', home, 'apps', 'add', 'cursor']);
    expect(duplicate.code).toBe(1);
    expect(duplicate.stderr).toMatch(/already exists/);

    expect(
      (await capture(['node', 'spndr', '--home', home, 'caps', 'set', 'cursor', 'daily', '5']))
        .code,
    ).toBe(0);
    expect(
      (await capture(['node', 'spndr', '--home', home, 'caps', 'set', 'cursor', '--monthly', '40']))
        .code,
    ).toBe(0);
    const got = await capture(['node', 'spndr', '--home', home, '--json', 'caps', 'get', 'cursor']);
    expect(JSON.parse(got.stdout)).toMatchObject({ dailyUsd: 5, monthlyUsd: 40 });

    const invalid = await capture([
      'node',
      'spndr',
      '--home',
      home,
      'caps',
      'set',
      'cursor',
      'daily',
      'abc',
    ]);
    expect(invalid.code).toBe(1);
    expect(invalid.stderr).toMatch(/dollar amount/);

    const missing = await capture(['node', 'spndr', '--home', home, 'caps', 'get', 'nope']);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toMatch(/No app named/);

    expect(
      (await capture(['node', 'spndr', '--home', home, 'caps', 'clear', 'cursor', '--daily'])).code,
    ).toBe(0);
    const cleared = JSON.parse(
      (await capture(['node', 'spndr', '--home', home, '--json', 'caps', 'get', 'cursor'])).stdout,
    ) as { dailyUsd: number | null; monthlyUsd: number | null };
    expect(cleared.dailyUsd).toBeNull();
    expect(cleared.monthlyUsd).toBe(40);
  });

  it('stores a test key without echoing it', async () => {
    const home = tempHome();
    const secret = 'sk-test-UNIQUE-SECRET-9999';
    const added = await capture([
      'node',
      'spndr',
      '--home',
      home,
      '--json',
      'keys',
      'add',
      'openai',
      '--key',
      secret,
    ]);
    expect(added.code).toBe(0);
    expect(added.stdout).not.toContain(secret);
    expect(added.stderr).toMatch(/plaintext/);

    const listed = await capture(['node', 'spndr', '--home', home, 'keys', 'list']);
    expect(listed.stdout).toContain('9999');
    expect(listed.stdout).not.toContain('UNIQUE-SECRET');
    expect(listed.stdout).toContain('ollama');
    expect(listed.stdout).toContain('not required');

    const removed = await capture(['node', 'spndr', '--home', home, 'keys', 'remove', 'openai']);
    expect(removed.code).toBe(0);
    const after = await capture(['node', 'spndr', '--home', home, 'keys', 'list']);
    expect(after.stdout).toContain('not set');
  });

  it('prints usage summaries and a filtered log', async () => {
    const home = tempHome();
    const store = openStore(home);
    const app = store.createApp('cursor');
    store.insertUsage({
      appId: app.app.id,
      appName: 'cursor',
      provider: 'openai',
      model: 'gpt-4o-mini',
      inputTokens: 10,
      outputTokens: 4,
      costMicros: 1234,
      costSource: 'usage',
      status: 'ok',
      httpStatus: 200,
      requestId: 'req-1',
      createdAt: new Date('2026-11-30T12:00:00.000Z'),
    });
    store.close();

    const usage = await capture(['node', 'spndr', '--home', home, 'usage', '--by', 'model']);
    expect(usage.code).toBe(0);
    expect(usage.stdout).toContain('gpt-4o-mini');
    expect(usage.stdout).toContain('$0.001234');

    const log = await capture([
      'node',
      'spndr',
      '--home',
      home,
      'log',
      '--app',
      'cursor',
      '--tail',
      '5',
    ]);
    expect(log.stdout).toContain('gpt-4o-mini');
    expect(log.stdout).not.toContain('req-body');

    const csvPath = path.join(home, 'usage.csv');
    const exported = await capture(['node', 'spndr', '--home', home, 'log', '--csv', csvPath]);
    expect(exported.code).toBe(0);
    const csv = fs.readFileSync(csvPath, 'utf8');
    expect(csv).toContain('input_tokens');
    expect(csv).not.toMatch(/prompt|content/);
    expect(fs.statSync(csvPath).mode & 0o777).toBe(0o600);
  });
});

function tempHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spndr-cli-'));
  homes.push(home);
  return home;
}

async function capture(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const code = await run(argv, {
    write: (text) => {
      stdout += text;
    },
    error: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}
