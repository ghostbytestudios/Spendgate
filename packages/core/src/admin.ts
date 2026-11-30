import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import { adminTokenFile, ensureHome } from './paths.js';

/** Create the local admin token if it is missing. The file is mode 0600. */
export function ensureAdminToken(home: string): string {
  ensureHome(home);
  const file = adminTokenFile(home);
  if (fs.existsSync(file)) {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing) {
      fs.chmodSync(file, 0o600);
      return existing;
    }
  }
  const token = randomBytes(32).toString('base64url');
  fs.writeFileSync(file, `${token}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return token;
}

export function readAdminToken(home: string): string | null {
  const file = adminTokenFile(home);
  if (!fs.existsSync(file)) return null;
  const token = fs.readFileSync(file, 'utf8').trim();
  return token || null;
}

/** Compare two secrets without leaking which bytes differ or how long they are. */
export function secretsEqual(expected: string, presented: string): boolean {
  const left = createHash('sha256').update(expected).digest();
  const right = createHash('sha256').update(presented).digest();
  return timingSafeEqual(left, right);
}
