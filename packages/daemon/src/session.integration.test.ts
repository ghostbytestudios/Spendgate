import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { startFixture } from './test/harness.js';

describe('dashboard session', () => {
  it('pairs once with an HttpOnly cookie and requires CSRF on browser writes', async () => {
    const fixture = await startFixture();
    try {
      const stored = JSON.parse(
        fs.readFileSync(path.join(fixture.home, 'pairing-code'), 'utf8'),
      ) as { code: string };
      const code = stored.code;
      const origin = `http://127.0.0.1:${fixture.daemon.port}`;
      const paired = await fetch(`${origin}/api/v1/session/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ code }),
      });
      expect(paired.status).toBe(200);
      const setCookie = paired.headers.get('set-cookie') ?? '';
      expect(setCookie).toMatch(/HttpOnly/i);
      expect(setCookie).toMatch(/SameSite=Strict/i);
      expect(setCookie).toMatch(/Path=\/api/i);
      expect(fs.existsSync(path.join(fixture.home, 'pairing-code'))).toBe(false);
      const token = /spndr_session=([^;]+)/.exec(setCookie)?.[1] ?? '';
      const session = await fetch(`${origin}/api/v1/session`, {
        headers: { origin, cookie: `spndr_session=${token}` },
      });
      expect(session.status).toBe(200);
      const body = (await session.json()) as { csrfToken: string };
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
        headers: { origin, cookie: `spndr_session=${token}` },
      });
      const keyBody = (await keys.json()) as { keys: Array<Record<string, unknown>> };
      expect(keyBody.keys.every((item) => !('hint' in item))).toBe(true);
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
