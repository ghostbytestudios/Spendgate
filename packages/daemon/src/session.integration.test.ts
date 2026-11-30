import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { revokeSessions } from './session.js';
import { startFixture } from './test/harness.js';

function readPairingCode(home: string): string {
  const parsed = JSON.parse(fs.readFileSync(path.join(home, 'pairing-code'), 'utf8')) as {
    code: string;
    expiresAt: number;
  };
  return parsed.code;
}

describe('dashboard session', () => {
  it('pairs once with an HttpOnly cookie and requires CSRF on browser reads and writes', async () => {
    const fixture = await startFixture();
    try {
      const code = readPairingCode(fixture.home);
      const origin = `http://127.0.0.1:${fixture.daemon.port}`;
      const paired = await fetch(`${origin}/api/v1/session/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ code: code.toLowerCase() }),
      });
      expect(paired.status).toBe(200);
      const setCookie = paired.headers.get('set-cookie') ?? '';
      const parts = setCookie.split(';').map((part) => part.trim());
      expect(parts).toContain('HttpOnly');
      expect(parts).toContain('SameSite=Strict');
      expect(parts).toContain('Path=/api');
      expect(parts).not.toContain('Path=/');
      expect(fs.existsSync(path.join(fixture.home, 'pairing-code'))).toBe(false);
      const again = await fetch(`${origin}/api/v1/session/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ code }),
      });
      expect(again.status).toBe(401);
      const token = /spndr_session=([^;]+)/.exec(setCookie)?.[1] ?? '';
      const session = await fetch(`${origin}/api/v1/session`, {
        headers: { origin, cookie: `spndr_session=${token}` },
      });
      expect(session.status).toBe(200);
      const body = (await session.json()) as { csrfToken: string };
      const readBlocked = await fetch(`${origin}/api/v1/apps`, {
        headers: { origin, cookie: `spndr_session=${token}` },
      });
      expect(readBlocked.status).toBe(403);
      const blocked = await fetch(`${origin}/api/v1/apps`, {
        method: 'POST',
        headers: { origin, cookie: `spndr_session=${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'from-browser' }),
      });
      expect(blocked.status).toBe(403);
      const allowed = await fetch(`${origin}/api/v1/apps`, {
        method: 'POST',
        headers: {
          origin,
          cookie: `spndr_session=${token}`,
          'content-type': 'application/json',
          'x-csrf-token': body.csrfToken,
        },
        body: JSON.stringify({ name: 'from-browser' }),
      });
      expect(allowed.status).toBe(201);
      const keys = await fetch(`${origin}/api/v1/keys`, {
        headers: { origin, cookie: `spndr_session=${token}`, 'x-csrf-token': body.csrfToken },
      });
      const keyBody = (await keys.json()) as { keys: Array<Record<string, unknown>> };
      expect(keyBody.keys.every((item) => !('hint' in item))).toBe(true);
      const events = await fetch(`${origin}/api/v1/events`, {
        headers: { origin, cookie: `spndr_session=${token}` },
      });
      expect(events.status).toBe(200);
      expect(events.headers.get('content-type')).toContain('text/event-stream');
      await events.body?.cancel();
    } finally {
      await fixture.close();
    }
  });

  it('locks pairing after a wrong code, expires old codes, and revoke kills the cookie', async () => {
    const fixture = await startFixture();
    try {
      const origin = `http://127.0.0.1:${fixture.daemon.port}`;
      const code = readPairingCode(fixture.home);
      const wrong = await fetch(`${origin}/api/v1/session/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ code: 'WRONGCODE' }),
      });
      expect(wrong.status).toBe(401);
      const locked = await fetch(`${origin}/api/v1/session/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ code }),
      });
      expect(locked.status).toBe(429);

      const record = JSON.parse(
        fs.readFileSync(path.join(fixture.home, 'pairing-code'), 'utf8'),
      ) as {
        code: string;
        expiresAt: number;
        attempts: number;
        lockedUntil: number | null;
      };
      record.lockedUntil = null;
      record.expiresAt = Date.now() - 1000;
      fs.writeFileSync(path.join(fixture.home, 'pairing-code'), JSON.stringify(record));
      const expired = await fetch(`${origin}/api/v1/session/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ code: record.code }),
      });
      expect(expired.status).toBe(401);
      expect(fs.existsSync(path.join(fixture.home, 'pairing-code'))).toBe(false);

      const minted = record.code;
      fs.writeFileSync(
        path.join(fixture.home, 'pairing-code'),
        JSON.stringify({
          code: minted,
          expiresAt: Date.now() + 60_000,
          attempts: 0,
          lockedUntil: null,
        }),
      );
      const paired = await fetch(`${origin}/api/v1/session/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ code: minted }),
      });
      expect(paired.status).toBe(200);
      const setCookie = paired.headers.get('set-cookie') ?? '';
      const token = /spndr_session=([^;]+)/.exec(setCookie)?.[1] ?? '';
      const file = path.join(fixture.home, 'sessions.json');
      const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as {
        sessions: Array<{ expiresAt: string }>;
      };
      const first = stored.sessions[0];
      if (!first) throw new Error('expected a stored session');
      first.expiresAt = new Date(Date.now() - 1000).toISOString();
      fs.writeFileSync(file, JSON.stringify(stored));
      const stale = await fetch(`${origin}/api/v1/session`, {
        headers: { origin, cookie: `spndr_session=${token}` },
      });
      expect(stale.status).toBe(401);

      fs.writeFileSync(
        path.join(fixture.home, 'pairing-code'),
        JSON.stringify({
          code: minted,
          expiresAt: Date.now() + 60_000,
          attempts: 0,
          lockedUntil: null,
        }),
      );
      const repaired = await fetch(`${origin}/api/v1/session/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ code: minted }),
      });
      expect(repaired.status).toBe(200);
      const live =
        /spndr_session=([^;]+)/.exec(repaired.headers.get('set-cookie') ?? '')?.[1] ?? '';
      expect(revokeSessions(fixture.home)).toBe(1);
      const revoked = await fetch(`${origin}/api/v1/session`, {
        headers: { origin, cookie: `spndr_session=${live}` },
      });
      expect(revoked.status).toBe(401);
    } finally {
      await fixture.close();
    }
  });

  it('serves the dashboard shell from /ui', async () => {
    const fixture = await startFixture();
    const dir = path.join(fixture.home, 'ui');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>Spndr</title>');
    process.env.SPNDR_UI_DIR = dir;
    try {
      const page = await fetch(`http://127.0.0.1:${fixture.daemon.port}/ui/`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('Spndr');
    } finally {
      delete process.env.SPNDR_UI_DIR;
      await fixture.close();
    }
  });
});
