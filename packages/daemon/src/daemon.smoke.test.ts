import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const entry = path.join(root, 'packages/cli/dist/main.js');

describe('daemon smoke', () => {
  const children: ChildProcess[] = [];
  const homes: string[] = [];

  afterEach(async () => {
    for (const child of children) {
      if (!child.killed && child.exitCode === null) child.kill('SIGTERM');
    }
    children.length = 0;
    for (const home of homes) fs.rmSync(home, { recursive: true, force: true });
    homes.length = 0;
  });

  it('starts on 127.0.0.1 and answers /health', async () => {
    expect(fs.existsSync(entry), 'Run pnpm build before the smoke test.').toBe(true);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spndr-smoke-'));
    homes.push(home);
    const port = await freePort();
    const child = spawn(
      process.execPath,
      [entry, 'start', '--foreground', '--port', String(port)],
      {
        env: { ...process.env, SPNDR_HOME: home, SPNDR_KEYSTORE: 'memory' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    children.push(child);
    let logs = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      logs += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      logs += chunk.toString('utf8');
    });

    const health = await waitForHealth(port, () => logs);
    expect(health.ok).toBe(true);
    expect(health.service).toBe('spndr');

    const state = JSON.parse(fs.readFileSync(path.join(home, 'daemon.json'), 'utf8')) as {
      host: string;
      pid: number;
      nonce: string;
    };
    expect(state.host).toBe('127.0.0.1');
    expect(state.pid).toBe(health.pid);
    expect(state.nonce).toBe(health.nonce);
    expect(state.nonce.length).toBeGreaterThanOrEqual(16);

    child.kill('SIGTERM');
    const exited = await waitForExit(child);
    expect(exited).toEqual({ code: 0, signal: null });
  });
});

async function freePort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('could not reserve a port');
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  return address.port;
}

async function waitForHealth(
  port: number,
  logs: () => string,
): Promise<{ ok: boolean; service: string; pid: number; nonce: string }> {
  const deadline = Date.now() + 8_000;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) {
        return (await response.json()) as {
          ok: boolean;
          service: string;
          pid: number;
          nonce: string;
        };
      }
      last = `status ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : 'not up';
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`daemon did not answer /health (${last}). Logs:\n${logs()}`);
}

async function waitForExit(
  child: ChildProcess,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { code: child.exitCode, signal: child.signalCode };
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('daemon did not exit after SIGTERM')), 3_000);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}
