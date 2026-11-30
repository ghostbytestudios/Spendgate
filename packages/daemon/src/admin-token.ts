import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureHome, TOKEN_PREFIX } from '@spndr/core';

/** Local control-plane credential. Not an app token, so it must not use the `spndr_` prefix. */
export const ADMIN_TOKEN_FILE = 'admin-token';

export function adminTokenFile(home: string): string {
  return path.join(home, ADMIN_TOKEN_FILE);
}

/**
 * Create the admin token on first start and reuse it after that.
 * A second process that fails to bind must not rotate the running daemon's token.
 */
export function ensureAdminToken(home: string): string {
  ensureHome(home);
  const existing = readAdminToken(home);
  if (existing) {
    fs.chmodSync(adminTokenFile(home), 0o600);
    return existing;
  }
  const token = randomBytes(32).toString('base64url');
  writeAdminToken(home, token);
  return token;
}

export function readAdminToken(home: string): string | null {
  const file = adminTokenFile(home);
  if (!fs.existsSync(file)) return null;
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const token = raw.trim();
  if (!isAdminTokenShape(token)) return null;
  return token;
}

/**
 * Compare a presented bearer with the process admin token.
 * Always hashes both sides so the check does not return early on length.
 * A `spndr_` app token never matches, even if the strings were equal.
 */
export function bearerMatchesAdmin(presented: string, adminToken: string): boolean {
  const matches = secretEqual(presented, adminToken);
  if (presented.startsWith(TOKEN_PREFIX)) return false;
  if (!isAdminTokenShape(adminToken)) return false;
  return matches;
}

/** SHA-256 both strings, then compare the digests in constant time. */
export function secretEqual(left: string, right: string): boolean {
  const actual = createHash('sha256').update(left).digest();
  const expected = createHash('sha256').update(right).digest();
  return timingSafeEqual(actual, expected);
}

function isAdminTokenShape(token: string): boolean {
  if (token.length < 32) return false;
  if (token.startsWith(TOKEN_PREFIX)) return false;
  return /^[A-Za-z0-9_-]+$/.test(token);
}

function writeAdminToken(home: string, token: string): void {
  const file = adminTokenFile(home);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${token}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}
