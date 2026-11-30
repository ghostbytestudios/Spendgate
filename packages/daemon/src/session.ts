import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ensureHome } from '@spndr/core';

const COOKIE = 'spndr_session';
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export interface Session {
  id: string;
  csrf: string;
}

interface StoredSession {
  hash: string;
  csrf: string;
  createdAt: string;
}

export function pairingFile(home: string): string {
  return path.join(home, 'pairing-code');
}

function sessionsFile(home: string): string {
  return path.join(home, 'sessions.json');
}

const PAIRING_TTL_MS = 10 * 60 * 1000;
const PAIRING_ATTEMPTS = 5;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

interface PairingRecord {
  code: string;
  expiresAt: string;
  attempts: number;
}

export function createPairingCode(home: string): string {
  ensureHome(home);
  let code = '';
  const bytes = randomBytes(8);
  for (const byte of bytes) code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  writePairing(home, {
    code,
    expiresAt: new Date(Date.now() + PAIRING_TTL_MS).toISOString(),
    attempts: 0,
  });
  return code;
}

export function ensurePairingCode(home: string): string | null {
  const existing = readPairing(home);
  if (existing && Date.parse(existing.expiresAt) > Date.now()) return existing.code;
  if (readSessions(home).length > 0) return null;
  return createPairingCode(home);
}

export function pair(home: string, code: string, res: ServerResponse): Session | null {
  const record = readPairing(home);
  if (!record) return null;
  if (Date.parse(record.expiresAt) <= Date.now() || record.attempts >= PAIRING_ATTEMPTS) {
    fs.rmSync(pairingFile(home), { force: true });
    return null;
  }
  const left = Buffer.from(record.code.toUpperCase());
  const right = Buffer.from(code.trim().toUpperCase());
  if (left.length !== right.length || !timingSafeEqual(left, right)) {
    writePairing(home, { ...record, attempts: record.attempts + 1 });
    return null;
  }
  const session = issueSession(home);
  fs.rmSync(pairingFile(home), { force: true });
  writeCookie(res, session.id);
  return session;
}

export function revokeSessions(home: string): void {
  writeSessions(home, []);
}

export function readSession(home: string, req: IncomingMessage): Session | null {
  const token = readCookie(req, COOKIE);
  if (!token) return null;
  const hash = createHash('sha256').update(token).digest('hex');
  const match = readSessions(home).find((session) => session.hash === hash);
  if (!match) return null;
  if (Date.now() - Date.parse(match.createdAt) > SESSION_TTL_MS) return null;
  return { id: token, csrf: match.csrf };
}

export function csrfMatches(session: Session, header: string | string[] | undefined): boolean {
  const presented = Array.isArray(header) ? header[0] : header;
  if (!presented) return false;
  const left = Buffer.from(session.csrf);
  const right = Buffer.from(presented);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function isBrowserRequest(req: IncomingMessage): boolean {
  return (
    typeof req.headers.origin === 'string' || typeof req.headers['sec-fetch-site'] === 'string'
  );
}

function readPairing(home: string): PairingRecord | null {
  const file = pairingFile(home);
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as PairingRecord;
    if (!parsed.code || !parsed.expiresAt) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writePairing(home: string, record: PairingRecord): void {
  const file = pairingFile(home);
  fs.writeFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

function issueSession(home: string): Session {
  const id = randomBytes(32).toString('base64url');
  const csrf = randomBytes(32).toString('base64url');
  const sessions = readSessions(home);
  sessions.push({
    hash: createHash('sha256').update(id).digest('hex'),
    csrf,
    createdAt: new Date().toISOString(),
  });
  writeSessions(home, sessions);
  return { id, csrf };
}

function readSessions(home: string): StoredSession[] {
  const file = sessionsFile(home);
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { sessions?: StoredSession[] };
    return Array.isArray(parsed.sessions) ? parsed.sessions : [];
  } catch {
    return [];
  }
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
    `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=2592000`,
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
