import { spawn, spawnSync } from 'node:child_process';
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
  /** Echoed by /health so a recycled pid is not signaled. */
  nonce: z.string().min(8).max(128).optional(),
});

const HealthIdentitySchema = z.object({
  service: z.literal('spndr'),
  pid: z.number().int().positive().optional(),
  nonce: z.string().min(8).optional(),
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
    nonce: handle.nonce,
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
  const managed = await stopManagedService(home);
  if (managed === 'stopped') {
    // launchctl bootout / systemctl stop owns the process. A recycled pid is
    // left alone. SIGKILL only if this pid is still Spndr after the manager
    // returns; under systemd that kill is skipped once systemctl has reaped it,
    // so Restart=on-failure does not see an outside signal.
    if (state && isProcessAlive(state.pid) && (await isVerifiedSpndr(state))) {
      await waitForExit(state.pid, 5_000);
      if (isProcessAlive(state.pid)) signal(state.pid, 'SIGKILL');
    }
    removeState(home);
    return { stopped: true, pid: state?.pid ?? null };
  }

  if (!state || !isProcessAlive(state.pid)) {
    if (state) removeState(home);
    return { stopped: false, pid: null };
  }
  if (!(await isVerifiedSpndr(state))) {
    removeState(home);
    return { stopped: false, pid: null };
  }
  signal(state.pid, 'SIGTERM');
  await waitForExit(state.pid, 5_000);
  if (isProcessAlive(state.pid)) signal(state.pid, 'SIGKILL');
  removeState(home);
  return { stopped: true, pid: state.pid };
}

async function stopManagedService(home: string): Promise<'not-installed' | 'stopped' | 'failed'> {
  const { stopInstalledUnit } = await import('./service.js');
  const result = await stopInstalledUnit(home);
  if (!result.installed) return 'not-installed';
  return result.ok ? 'stopped' : 'failed';
}

/**
 * The pid file is not proof. /health must echo the nonce and pid written at
 * start. If the port does not answer, the command line has to be this Spndr
 * program before a signal is sent.
 */
async function isVerifiedSpndr(state: DaemonState): Promise<boolean> {
  const probe = await probeHealth(state.port);
  if (probe.kind === 'unreachable') return commandLineIsSpndr(state.pid);
  if (probe.kind !== 'spndr') return false;
  if (state.nonce) {
    if (probe.nonce !== state.nonce) return false;
    if (probe.pid === undefined) return commandLineIsSpndr(state.pid);
    return probe.pid === state.pid;
  }
  return commandLineIsSpndr(state.pid);
}

async function probeHealth(
  port: number,
): Promise<
  { kind: 'unreachable' } | { kind: 'other' } | { kind: 'spndr'; pid?: number; nonce?: string }
> {
  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(1_000),
    });
  } catch {
    return { kind: 'unreachable' };
  }
  try {
    const parsed = HealthIdentitySchema.safeParse(await response.json());
    if (!response.ok || !parsed.success) return { kind: 'other' };
    return {
      kind: 'spndr',
      ...(parsed.data.pid !== undefined ? { pid: parsed.data.pid } : {}),
      ...(parsed.data.nonce !== undefined ? { nonce: parsed.data.nonce } : {}),
    };
  } catch {
    return { kind: 'other' };
  }
}

function commandLineIsSpndr(pid: number): boolean {
  const command = processCommandLine(pid);
  if (!command) return false;
  let entry = '';
  try {
    entry = cliEntryPath();
  } catch {
    return false;
  }
  return command.includes(entry) && command.includes('--foreground');
}

function processCommandLine(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === 'linux') {
    try {
      return fs.readFileSync(`/proc/${pid}/cmdline`).toString('utf8').replaceAll('\0', ' ').trim();
    } catch {
      return null;
    }
  }
  if (process.platform === 'darwin') {
    const result = spawnSync('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      timeout: 1_000,
    });
    if (result.status !== 0 || typeof result.stdout !== 'string') return null;
    return result.stdout.trim();
  }
  return null;
}

function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code === 'ESRCH') return;
    throw error;
  }
}

async function waitForExit(pid: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (isProcessAlive(pid) && Date.now() < deadline) await delay(50);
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
