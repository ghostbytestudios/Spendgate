import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SpndrError } from './errors.js';

export const APP_NAME = 'Spndr';
export const VERSION = '0.1.0';
export const CONFIG_DIR_NAME = '.spndr';
/** OS keychain service. Entries are named by provider id. */
export const KEYCHAIN_SERVICE = 'spndr';
/** App tokens look like `spndr_` plus a random secret. Only the hash is stored. */
export const TOKEN_PREFIX = 'spndr_';
export const DEFAULT_PORT = 8787;
export const DEFAULT_HOST = '127.0.0.1' as const;
/**
 * A reservation that stops being refreshed stops counting after this long.
 * In-flight requests (an approval wait of up to 24 hours, then a stream of up
 * to 30 minutes) refresh sooner than this, so a live hold is not deleted.
 */
export const RESERVATION_TTL_MS = 15 * 60 * 1000;
/** How often an in-flight reservation extends its expiry by `RESERVATION_TTL_MS`. */
export const RESERVATION_HEARTBEAT_MS = 60 * 1000;
/** Output size used when the request sets no limit and no spend cap applies. */
export const DEFAULT_OUTPUT_TOKEN_ESTIMATE = 1024;

export function assertNodeVersion(): void {
  const major = Number(process.versions.node.split('.')[0]);
  if (!Number.isFinite(major) || major < 22) {
    throw new SpndrError('Spndr needs Node.js 22 or newer.');
  }
}

/** Config, the sqlite log, and daemon state. Override with SPNDR_HOME. */
export function spndrHome(override?: string): string {
  const fromArg = override?.trim();
  if (fromArg) return path.resolve(fromArg);
  const fromEnv = process.env.SPNDR_HOME?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(os.homedir(), CONFIG_DIR_NAME);
}

export function ensureHome(home: string): void {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.chmodSync(home, 0o700);
}

export function configFile(home: string): string {
  return path.join(home, 'config.json');
}

export function databaseFile(home: string): string {
  return path.join(home, 'spndr.sqlite');
}

export function daemonStateFile(home: string): string {
  return path.join(home, 'daemon.json');
}

export function daemonLogFile(home: string): string {
  return path.join(home, 'daemon.log');
}

export function keystoreFile(home: string): string {
  return path.join(home, 'keystore.json');
}

export function pricingOverrideFile(home: string): string {
  return path.join(home, 'pricing.json');
}
