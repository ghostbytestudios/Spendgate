import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  daemonLogFile,
  daemonStateFile,
  ensureConfig,
  ensureHome,
  redact,
  SpndrError,
  writeConfig,
} from '@spndr/core';
import { createDaemon } from '@spndr/daemon';

const StateSchema = z.object({
  pid: z.number().int().positive(),
  port: z.number().int().min(1).max(65535),
  host: z.literal('127.0.0.1'),
  startedAt: z.string(),
});

export type DaemonState = z.infer<typeof StateSchema>;

export function readState(home: string): DaemonState | null {
  const file = daemonStateFile(home);
  if (!fs.existsSync(file)) return null;
  try {
    return StateSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')) as unknown);
  } catch {
    return null;
  }
}

export function writeState(home: string, state: DaemonState): void {
  ensureHome(home);
  const file = daemonStateFile(home);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

export function removeState(home: string): void {
  const file = daemonStateFile(home);
  if (fs.existsSync(file)) fs.rmSync(file);
}

export function isSpndrProcess(pid: number): boolean {
  if (!isProcessAlive(pid)) return false;
  try {
    const command = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    return command.includes('spndr');
  } catch {
    return false;
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    return code === 'EPERM';
  }
}

export function cliEntryPath(): string {
  const entry = process.argv[1];
  if (!entry) throw new SpndrError('Cannot find the spndr program path.');
  return path.resolve(entry);
}

export async function startDaemon(options: {
  home: string;
  port: number;
  foreground: boolean;
}): Promise<DaemonState> {
  const existing = readState(options.home);
  if (existing && isProcessAlive(existing.pid)) {
    throw new SpndrError(
      `Spndr is already running (pid ${existing.pid}) at http://127.0.0.1:${existing.port}.`,
      'already_running',
    );
  }
  if (existing) removeState(options.home);
  const config = ensureConfig(options.home);
  if (config.port !== options.port) writeConfig(options.home, { ...config, port: options.port });

  if (options.foreground) return runForeground(options.home, options.port);

  const child = spawn(
    process.execPath,
    [cliEntryPath(), 'start', '--foreground', '--port', String(options.port)],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, SPNDR_HOME: options.home },
    },
  );
  child.unref();
  const state = await waitForReady(options.port, options.home, 8_000);
  if (!state) {
    const log = tailLog(options.home);
    throw new SpndrError(
      `Spndr did not answer /health on 127.0.0.1:${options.port}.${log ? `\n${log}` : ''}`,
      'start_failed',
    );
  }
  return state;
}

async function runForeground(home: string, port: number): Promise<DaemonState> {
  const handle = await createDaemon({ home, port, logStderr: true });
  const state: DaemonState = {
    pid: process.pid,
    port: handle.port,
    host: '127.0.0.1',
    startedAt: new Date().toISOString(),
  };
  writeState(home, state);
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    await handle.close();
    removeState(home);
    process.exit(signal === 'SIGINT' ? 130 : 0);
  };
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  return new Promise(() => {
    // The HTTP server keeps the process alive until a signal.
  });
}

export async function stopDaemon(home: string): Promise<{ stopped: boolean; pid: number | null }> {
  const state = readState(home);
  if (!state || !isSpndrProcess(state.pid)) {
    removeState(home);
    return { stopped: false, pid: null };
  }
  process.kill(state.pid, 'SIGTERM');
  const deadline = Date.now() + 5_000;
  while (isSpndrProcess(state.pid) && Date.now() < deadline) {
    await delay(50);
  }
  if (isSpndrProcess(state.pid)) process.kill(state.pid, 'SIGKILL');
  removeState(home);
  return { stopped: true, pid: state.pid };
}

export async function daemonStatus(home: string): Promise<{
  running: boolean;
  pid: number | null;
  port: number | null;
  host: '127.0.0.1';
  health: unknown;
}> {
  const state = readState(home);
  if (!state || !isProcessAlive(state.pid)) {
    if (state) removeState(home);
    return { running: false, pid: null, port: null, host: '127.0.0.1', health: null };
  }
  let health: unknown = null;
  try {
    const response = await fetch(`http://127.0.0.1:${state.port}/health`);
    health = (await response.json()) as unknown;
  } catch {
    health = null;
  }
  return { running: true, pid: state.pid, port: state.port, host: '127.0.0.1', health };
}

async function waitForReady(
  port: number,
  home: string,
  timeoutMs: number,
): Promise<DaemonState | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = readState(home);
    if (state && isProcessAlive(state.pid)) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/health`);
        if (response.ok) return state;
      } catch {
        // The process is up and the socket is not accepting yet.
      }
    }
    await delay(50);
  }
  return null;
}

function tailLog(home: string): string {
  const file = daemonLogFile(home);
  if (!fs.existsSync(file)) return '';
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').slice(-20);
  return redact(lines.join('\n'));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
