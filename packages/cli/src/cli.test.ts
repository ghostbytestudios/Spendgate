import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStore } from '@spndr/core';
import { createDaemon, type DaemonHandle } from '@spndr/daemon';
import { removeState, writeState } from './daemon-control.js';
import { run } from './program.js';
import { renderLaunchd, renderSystemd } from './service.js';

const homes: string[] = [];
const daemons: DaemonHandle[] = [];
let previousKeystore: string | undefined;

beforeEach(() => {
  previousKeystore = process.env.SPNDR_KEYSTORE;
  process.env.SPNDR_KEYSTORE = 'memory';
});

afterEach(async () => {
  for (const daemon of daemons) {
    removeState(daemon.home);
    await daemon.close();
  }
  daemons.length = 0;
  if (previousKeystore === undefined) delete process.env.SPNDR_KEYSTORE;
  else process.env.SPNDR_KEYSTORE = previousKeystore;
  delete process.env.SPNDR_SERVICE_DIR;
  delete process.env.SPNDR_SERVICE_DRY_RUN;
  for (const home of homes) fs.rmSync(home, { recursive: true, force: true });
  homes.length = 0;
});

async function boot(home: string): Promise<void> {
  const daemon = await createDaemon({ home, port: 0 });
  writeState(home, {
    pid: process.pid,
    port: daemon.port,
    host: '127.0.0.1',
    startedAt: new Date().toISOString(),
  });
  daemons.push(daemon);
}

describe('spndr cli', () => {
  it('creates an app, sets caps, and does not show the token again', async () => {
    const home = tempHome();
    await boot(home);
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
    await boot(home);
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
    await boot(home);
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

  it('sets an approval rule through the API', async () => {
    const home = tempHome();
    await boot(home);
    await capture(['node', 'spndr', '--home', home, 'apps', 'add', 'cursor']);
    const set = await capture([
      'node',
      'spndr',
      '--home',
      home,
      'approvals',
      'set',
      'cursor',
      '--above',
      '0.25',
      '--timeout',
      '30',
    ]);
    expect(set.code).toBe(0);
    expect(set.stdout).toContain('0.25');
    const cleared = await capture([
      'node',
      'spndr',
      '--home',
      home,
      'approvals',
      'clear',
      'cursor',
    ]);
    expect(cleared.code).toBe(0);
  });

  it('revokes dashboard sessions from the home directory', async () => {
    const home = tempHome();
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(
      path.join(home, 'sessions.json'),
      JSON.stringify({
        sessions: [{ hash: 'abc', csrf: 'def', createdAt: expiresAt, expiresAt }],
      }),
    );
    const revoked = await capture(['node', 'spndr', '--home', home, 'sessions', 'revoke']);
    expect(revoked.code).toBe(0);
    expect(revoked.stdout).toContain('Revoked 1 dashboard session');
    const stored = JSON.parse(fs.readFileSync(path.join(home, 'sessions.json'), 'utf8')) as {
      sessions: unknown[];
    };
    expect(stored.sessions).toEqual([]);

    const again = await capture(['node', 'spndr', '--home', home, '--json', 'sessions', 'revoke']);
    expect(again.code).toBe(0);
    expect(JSON.parse(again.stdout)).toMatchObject({ ok: true, revoked: 0 });
  });

  it('writes a user service unit without loading it', async () => {
    const home = tempHome();
    const dir = path.join(home, 'unit');
    process.env.SPNDR_SERVICE_DIR = dir;
    process.env.SPNDR_SERVICE_DRY_RUN = '1';
    expect(renderSystemd({ node: '/usr/bin/node', entry: '/opt/spndr/main.js', home })).toContain(
      'start --foreground',
    );
    expect(renderLaunchd({ node: '/usr/bin/node', entry: '/opt/spndr/main.js', home })).toContain(
      'com.ghostbytestudios.spndr',
    );
    const installed = await capture(['node', 'spndr', '--home', home, 'service', 'install']);
    expect(installed.code).toBe(0);
    const unitPath = path.join(
      dir,
      process.platform === 'darwin' ? 'com.ghostbytestudios.spndr.plist' : 'spndr.service',
    );
    const unit = fs.readFileSync(unitPath, 'utf8');
    expect(unit).toContain('start');
    expect(unit).toContain(home);
    const removed = await capture(['node', 'spndr', '--home', home, 'service', 'uninstall']);
    expect(removed.code).toBe(0);
    expect(fs.existsSync(unitPath)).toBe(false);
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
