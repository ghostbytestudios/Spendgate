import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { bearerMatchesAdmin, ensureAdminToken, secretEqual } from './admin-token.js';
import {
  PAIRING_MAX_ATTEMPTS,
  PAIRING_TTL_MS,
  SESSION_TTL_MS,
  createPairingCode,
  pair,
  readSession,
  revokeSessions,
} from './session.js';

const homes: string[] = [];

afterEach(() => {
  for (const home of homes) fs.rmSync(home, { recursive: true, force: true });
  homes.length = 0;
});

function tempHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spndr-session-'));
  homes.push(home);
  return home;
}

function responseStub(): { res: ServerResponse; cookie: () => string } {
  let cookie = '';
  const res = {
    setHeader(name: string, value: string) {
      if (name.toLowerCase() === 'set-cookie') cookie = String(value);
    },
  } as ServerResponse;
  return { res, cookie: () => cookie };
}

function requestWithCookie(cookie: string): IncomingMessage {
  return { headers: { cookie } } as IncomingMessage;
}

describe('admin token', () => {
  it('writes a mode 0600 token and refuses app-token shapes', () => {
    const home = tempHome();
    const token = ensureAdminToken(home);
    expect(token.startsWith('spndr_')).toBe(false);
    expect(fs.statSync(path.join(home, 'admin-token')).mode & 0o777).toBe(0o600);
    expect(ensureAdminToken(home)).toBe(token);
    expect(bearerMatchesAdmin(token, token)).toBe(true);
    expect(bearerMatchesAdmin(`${token}x`, token)).toBe(false);
    expect(bearerMatchesAdmin('short', token)).toBe(false);
    const appShaped = `spndr_${'a'.repeat(32)}`;
    expect(bearerMatchesAdmin(appShaped, appShaped)).toBe(false);
    expect(secretEqual('a', 'abc')).toBe(false);
    expect(secretEqual('same', 'same')).toBe(true);

    fs.writeFileSync(path.join(home, 'admin-token'), `${appShaped}\n`, { mode: 0o600 });
    const replaced = ensureAdminToken(home);
    expect(replaced.startsWith('spndr_')).toBe(false);
    expect(replaced).not.toBe(token);
  });
});

describe('pairing code', () => {
  it('accepts any case once and then rejects the code', () => {
    const home = tempHome();
    const now = 1_700_000_000_000;
    const code = createPairingCode(home, now);
    expect(fs.statSync(path.join(home, 'pairing-code')).mode & 0o777).toBe(0o600);
    const stub = responseStub();
    const paired = pair(home, code.toLowerCase(), stub.res, now + 1000);
    expect(paired.ok).toBe(true);
    const parts = stub
      .cookie()
      .split(';')
      .map((part) => part.trim());
    expect(parts).toContain('Path=/api');
    expect(parts).not.toContain('Path=/');
    expect(fs.existsSync(path.join(home, 'pairing-code'))).toBe(false);
    expect(pair(home, code, responseStub().res, now + 1000).ok).toBe(false);
  });

  it('expires after ten minutes', () => {
    const home = tempHome();
    const now = 1_700_000_000_000;
    const code = createPairingCode(home, now);
    expect(pair(home, code, responseStub().res, now + PAIRING_TTL_MS - 1).ok).toBe(true);
    const later = createPairingCode(home, now);
    expect(pair(home, later, responseStub().res, now + PAIRING_TTL_MS + 1)).toMatchObject({
      ok: false,
      reason: 'expired',
    });
  });

  it('backs off and then burns the code', () => {
    const home = tempHome();
    const start = 1_700_000_000_000;
    const code = createPairingCode(home, start);
    let now = start;
    for (let attempt = 1; attempt < PAIRING_MAX_ATTEMPTS; attempt += 1) {
      expect(pair(home, 'WRONGCODE', responseStub().res, now)).toMatchObject({
        ok: false,
        reason: 'invalid',
      });
      const locked = pair(home, code, responseStub().res, now);
      expect(locked.ok).toBe(false);
      if (locked.ok || locked.reason !== 'locked') {
        throw new Error(`attempt ${attempt} did not lock`);
      }
      now += (locked.retryAfterMs ?? 0) + 1;
    }
    expect(pair(home, 'WRONGCODE', responseStub().res, now)).toMatchObject({
      ok: false,
      reason: 'exhausted',
    });
    expect(fs.existsSync(path.join(home, 'pairing-code'))).toBe(false);
    expect(pair(home, code, responseStub().res, now).ok).toBe(false);
  });
});

describe('dashboard sessions', () => {
  it('expires on the server and revoke drops a live session', () => {
    const home = tempHome();
    const now = 1_700_000_000_000;
    const code = createPairingCode(home, now);
    const stub = responseStub();
    expect(pair(home, code, stub.res, now).ok).toBe(true);
    const cookie = /spndr_session=([^;]+)/.exec(stub.cookie())?.[1] ?? '';
    const req = requestWithCookie(`spndr_session=${cookie}`);
    expect(readSession(home, req, now + 1000)?.csrf).toBeTruthy();
    expect(readSession(home, req, now + SESSION_TTL_MS)).toBeNull();

    const again = createPairingCode(home, now);
    const second = responseStub();
    expect(pair(home, again, second.res, now).ok).toBe(true);
    const cookie2 = /spndr_session=([^;]+)/.exec(second.cookie())?.[1] ?? '';
    expect(revokeSessions(home, now)).toBe(1);
    expect(readSession(home, requestWithCookie(`spndr_session=${cookie2}`), now)).toBeNull();
    expect(fs.statSync(path.join(home, 'sessions.json')).mode & 0o777).toBe(0o600);
  });
});
