import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ensureHome } from '@spndr/core';
import { secretEqual } from './admin-token.js';

const COOKIE = 'spndr_session';
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Pairing codes stop working after this long, whether or not they were used. */
export const PAIRING_TTL_MS = 10 * 60 * 1000;
/** Wrong codes burn the pairing code after this many failures. */
export const PAIRING_MAX_ATTEMPTS = 5;
const PAIRING_BACKOFF_BASE_MS = 1000;
const PAIRING_BACKOFF_CAP_MS = 60_000;
/** Matches the session cookie Max-Age. The server enforces this even if the cookie is replayed. */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_MAX_AGE_SECONDS = SESSION_TTL_MS / 1000;

export interface Session {
  id: string;
  csrf: string;
}

interface StoredSession {
  hash: string;
  csrf: string;
  createdAt: string;
  expiresAt: string;
}

interface PairingRecord {
  code: string;
  expiresAt: number;
  attempts: number;
  lockedUntil: number | null;
}

export type PairResult =
  | { ok: true; session: Session }
  | { ok: false; reason: 'invalid' | 'expired' | 'locked' | 'exhausted'; retryAfterMs?: number };

export function pairingFile(home: string): string {
  return path.join(home, 'pairing-code');
}

function sessionsFile(home: string): string {
  return path.join(home, 'sessions.json');
}

export function createPairingCode(home: string, now = Date.now()): string {
  ensureHome(home);
  let code = '';
  const bytes = randomBytes(8);
  for (const byte of bytes) {
    code += CODE_ALPHABET[byte % CODE_ALPHABET.length] ?? 'A';
  }
  writePairing(home, {
    code,
    expiresAt: now + PAIRING_TTL_MS,
    attempts: 0,
    lockedUntil: null,
  });
  return code;
}

export function ensurePairingCode(home: string, now = Date.now()): string | null {
  const existing = readPairing(home);
  if (existing && existing.expiresAt > now) return existing.code;
  if (existing) fs.rmSync(pairingFile(home), { force: true });
  if (readSessions(home).some((session) => !isExpired(session, now))) return null;
  return createPairingCode(home, now);
}

export function pair(
  home: string,
  code: string,
  res: ServerResponse,
  now = Date.now(),
): PairResult {
  const record = readPairing(home);
  if (!record) return { ok: false, reason: 'invalid' };
  if (record.expiresAt <= now) {
    fs.rmSync(pairingFile(home), { force: true });
    return { ok: false, reason: 'expired' };
  }
  if (record.lockedUntil !== null && record.lockedUntil > now) {
    return { ok: false, reason: 'locked', retryAfterMs: record.lockedUntil - now };
  }
  const presented = normalizeCode(code);
  const expected = normalizeCode(record.code);
  if (!secretEqual(presented, expected)) return recordFailure(home, record, now);
  if (!consumePairing(home)) return { ok: false, reason: 'invalid' };
  const session = issueSession(home, now);
  writeCookie(res, session.id);
  return { ok: true, session };
}

export function readSession(home: string, req: IncomingMessage, now = Date.now()): Session | null {
  const token = readCookie(req, COOKIE);
  if (!token) return null;
  const hash = createHash('sha256').update(token).digest('hex');
  const sessions = readSessions(home);
  const active = sessions.filter((session) => !isExpired(session, now));
  if (active.length !== sessions.length) writeSessions(home, active);
  let match: StoredSession | null = null;
  for (const session of active) {
    if (secretEqual(session.hash, hash)) match = session;
  }
  if (!match) return null;
  return { id: token, csrf: match.csrf };
}

/** Delete every dashboard session. Returns how many were still unexpired. */
export function revokeSessions(home: string, now = Date.now()): number {
  const active = readSessions(home).filter((session) => !isExpired(session, now)).length;
  writeSessions(home, []);
  return active;
}

export function csrfMatches(session: Session, header: string | string[] | undefined): boolean {
  if (typeof header !== 'string' || header.length === 0) return false;
  return secretEqual(session.csrf, header);
}

/**
 * Origin allowlist for the control API, beside the Host check.
 * A missing Origin is allowed (the CLI and curl do not send one). A present Origin
 * must be this daemon's own loopback host and port.
 */
export function isAllowedApiRequest(req: IncomingMessage, port: number): boolean {
  if (!isAllowedOrigin(req.headers.origin, port)) return false;
  const site = req.headers['sec-fetch-site'];
  if (Array.isArray(site)) return false;
  return site !== 'cross-site';
}

export function isAllowedOrigin(origin: string | string[] | undefined, port: number): boolean {
  if (Array.isArray(origin)) return false;
  if (origin === undefined || origin.trim() === '') return true;
  const value = origin.trim().toLowerCase();
  return (
    value === `http://127.0.0.1:${port}` ||
    value === `http://localhost:${port}` ||
    value === `http://[::1]:${port}`
  );
}

function recordFailure(home: string, record: PairingRecord, now: number): PairResult {
  const attempts = record.attempts + 1;
  if (attempts >= PAIRING_MAX_ATTEMPTS) {
    fs.rmSync(pairingFile(home), { force: true });
    return { ok: false, reason: 'exhausted' };
  }
  const retryAfterMs = backoffMs(attempts);
  writePairing(home, { ...record, attempts, lockedUntil: now + retryAfterMs });
  return { ok: false, reason: 'invalid' };
}

function backoffMs(attempts: number): number {
  const shift = Math.min(Math.max(attempts - 1, 0), 16);
  return Math.min(PAIRING_BACKOFF_BASE_MS * 2 ** shift, PAIRING_BACKOFF_CAP_MS);
}

function normalizeCode(code: string): string {
  return code.trim().toUpperCase();
}

function consumePairing(home: string): boolean {
  const file = pairingFile(home);
  const consumed = `${file}.consumed`;
  try {
    fs.renameSync(file, consumed);
  } catch {
    return false;
  }
  fs.rmSync(consumed, { force: true });
  return true;
}

function issueSession(home: string, now: number): Session {
  const id = randomBytes(32).toString('base64url');
  const csrf = randomBytes(32).toString('base64url');
  const sessions = readSessions(home).filter((session) => !isExpired(session, now));
  sessions.push({
    hash: createHash('sha256').update(id).digest('hex'),
    csrf,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
  });
  writeSessions(home, sessions);
  return { id, csrf };
}

function isExpired(session: StoredSession, now: number): boolean {
  const expires = Date.parse(session.expiresAt);
  if (!Number.isFinite(expires)) return true;
  return expires <= now;
}

function readPairing(home: string): PairingRecord | null {
  const file = pairingFile(home);
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<PairingRecord>;
    if (typeof parsed.code !== 'string' || parsed.code.length === 0) return null;
    if (typeof parsed.expiresAt !== 'number' || !Number.isFinite(parsed.expiresAt)) return null;
    return {
      code: parsed.code,
      expiresAt: parsed.expiresAt,
      attempts: typeof parsed.attempts === 'number' ? parsed.attempts : 0,
      lockedUntil: typeof parsed.lockedUntil === 'number' ? parsed.lockedUntil : null,
    };
  } catch {
    return null;
  }
}

function writePairing(home: string, record: PairingRecord): void {
  ensureHome(home);
  const file = pairingFile(home);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

function readSessions(home: string): StoredSession[] {
  const file = sessionsFile(home);
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { sessions?: unknown };
    if (!Array.isArray(parsed.sessions)) return [];
    return parsed.sessions.filter(isStoredSession);
  } catch {
    return [];
  }
}

function isStoredSession(value: unknown): value is StoredSession {
  if (!value || typeof value !== 'object') return false;
  const row = value as Partial<StoredSession>;
  return (
    typeof row.hash === 'string' &&
    typeof row.csrf === 'string' &&
    typeof row.createdAt === 'string' &&
    typeof row.expiresAt === 'string'
  );
}

function writeSessions(home: string, sessions: StoredSession[]): void {
  ensureHome(home);
  const file = sessionsFile(home);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ sessions })}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

function writeCookie(res: ServerResponse, token: string): void {
  res.setHeader(
    'Set-Cookie',
    `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=${SESSION_MAX_AGE_SECONDS}`,
  );
}

function readCookie(req: IncomingMessage, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return null;
}
