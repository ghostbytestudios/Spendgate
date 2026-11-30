import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SpndrError } from '@spndr/core';
import { cliEntryPath } from './daemon-control.js';

const LAUNCHD_LABEL = 'com.ghostbytestudios.spndr';

export interface ServiceUnit {
  kind: 'launchd' | 'systemd';
  file: string;
  body: string;
}

export function renderLaunchd(input: { node: string; entry: string; home: string }): string {
  const args = [input.node, input.entry, 'start', '--foreground']
    .map(xml)
    .join('</string><string>');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${args}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>SPNDR_HOME</key>
    <string>${xml(input.home)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(path.join(input.home, 'daemon.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(path.join(input.home, 'daemon.log'))}</string>
</dict>
</plist>
`;
}

export function renderSystemd(input: { node: string; entry: string; home: string }): string {
  return `[Unit]
Description=Spndr local API proxy
After=default.target

[Service]
Type=simple
ExecStart=${systemdQuote(input.node)} ${systemdQuote(input.entry)} start --foreground
Environment=SPNDR_HOME=${systemdQuote(input.home)}
# on-failure does not relaunch after systemctl --user stop or a zero exit.
# A direct SIGKILL would be a failure and would start the unit again.
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
`;
}

export function planService(home: string): ServiceUnit {
  const node = process.execPath;
  const entry = cliEntryPath();
  const input = { node, entry, home };
  if (process.platform === 'darwin') {
    const dir = process.env.SPNDR_SERVICE_DIR ?? path.join(os.homedir(), 'Library', 'LaunchAgents');
    return {
      kind: 'launchd',
      file: path.join(dir, `${LAUNCHD_LABEL}.plist`),
      body: renderLaunchd(input),
    };
  }
  if (process.platform === 'linux') {
    const configHome = process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config');
    const dir = process.env.SPNDR_SERVICE_DIR ?? path.join(configHome, 'systemd', 'user');
    return { kind: 'systemd', file: path.join(dir, 'spndr.service'), body: renderSystemd(input) };
  }
  throw new SpndrError(
    'spndr service install supports per-user launchd on macOS and systemd --user on Linux.',
    'unsupported_platform',
  );
}

export async function installService(
  home: string,
): Promise<{ file: string; loaded: boolean; detail: string }> {
  const unit = planService(home);
  fs.mkdirSync(path.dirname(unit.file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(unit.file, unit.body, { mode: 0o600 });
  if (process.env.SPNDR_SERVICE_DRY_RUN === '1') {
    return {
      file: unit.file,
      loaded: false,
      detail: 'Wrote the unit file and skipped loading it.',
    };
  }
  const loaded = await loadUnit(unit);
  return loaded;
}

export interface ServiceStopPlan {
  command: string;
  args: string[];
}

/** How `spndr stop` asks the service manager to stop a unit it installed. */
export function serviceStopPlan(unit: ServiceUnit): ServiceStopPlan {
  if (unit.kind === 'systemd') {
    // A requested stop is not a failure, so Restart=on-failure does not fire.
    return { command: 'systemctl', args: ['--user', 'stop', 'spndr.service'] };
  }
  const uid = process.getuid?.() ?? '';
  // bootout unloads the job. KeepAlive SuccessfulExit=false is the backstop
  // when the process exits 0 before launchd would relaunch it.
  return { command: 'launchctl', args: ['bootout', `gui/${uid}`, unit.file] };
}

export function installedUnit(home: string): ServiceUnit | null {
  let unit: ServiceUnit;
  try {
    unit = planService(home);
  } catch (error) {
    if (error instanceof SpndrError && error.code === 'unsupported_platform') return null;
    throw error;
  }
  return fs.existsSync(unit.file) ? unit : null;
}

export async function stopInstalledUnit(
  home: string,
): Promise<{ installed: false } | { installed: true; ok: boolean; detail: string }> {
  const unit = installedUnit(home);
  if (!unit) return { installed: false };
  const plan = serviceStopPlan(unit);
  if (process.env.SPNDR_SERVICE_DRY_RUN === '1') {
    return {
      installed: true,
      ok: true,
      detail: `dry-run: ${plan.command} ${plan.args.join(' ')}`,
    };
  }
  const detail = await runQuiet(plan.command, plan.args);
  return { installed: true, ok: !detail.startsWith('failed:'), detail };
}

export async function uninstallServiceAt(
  home: string,
): Promise<{ removed: boolean; file: string; detail: string }> {
  const unit = planService(home);
  return uninstallAt(unit);
}

async function uninstallAt(
  unit: ServiceUnit,
): Promise<{ removed: boolean; file: string; detail: string }> {
  let detail = 'Removed the unit file.';
  if (process.env.SPNDR_SERVICE_DRY_RUN !== '1') {
    if (unit.kind === 'systemd') {
      detail = await runQuiet('systemctl', ['--user', 'disable', '--now', 'spndr.service']);
    } else {
      detail = await runQuiet('launchctl', [
        'bootout',
        `gui/${process.getuid?.() ?? ''}`,
        unit.file,
      ]);
    }
  }
  const removed = fs.existsSync(unit.file);
  if (removed) fs.rmSync(unit.file);
  return { removed: fs.existsSync(unit.file) === false && removed, file: unit.file, detail };
}

async function loadUnit(
  unit: ServiceUnit,
): Promise<{ file: string; loaded: boolean; detail: string }> {
  if (unit.kind === 'systemd') {
    const reload = await runQuiet('systemctl', ['--user', 'daemon-reload']);
    const enable = await runQuiet('systemctl', ['--user', 'enable', '--now', 'spndr.service']);
    const loaded = !enable.startsWith('failed:');
    return {
      file: unit.file,
      loaded,
      detail: loaded ? 'Enabled the systemd user service.' : `${reload} ${enable}`.trim(),
    };
  }
  const detail = await runQuiet('launchctl', [
    'bootstrap',
    `gui/${process.getuid?.() ?? ''}`,
    unit.file,
  ]);
  return { file: unit.file, loaded: !detail.startsWith('failed:'), detail };
}

function runQuiet(command: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    child.on('error', () => resolve(`failed: could not run ${command}`));
    child.on('close', (code) => {
      if (code === 0) resolve(output.trim() || 'ok');
      else resolve(`failed: ${command} exited ${code ?? 'unknown'}. ${output.trim()}`.trim());
    });
  });
}

function xml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function systemdQuote(value: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(value)) return value;
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}
