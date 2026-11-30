import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { controlFetch, postProxy, startFixture } from './test/harness.js';

describe('control API authentication', () => {
  it('rejects header-less requests that used to skip the session check', async () => {
    const fixture = await startFixture();
    const base = `http://127.0.0.1:${fixture.daemon.port}`;
    try {
      const open = [
        fetch(`${base}/api/v1/apps/demo/caps`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ dailyUsd: 9 }),
        }),
        fetch(`${base}/api/v1/apps`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'curl-app' }),
        }),
        fetch(`${base}/api/v1/session/pairing`, { method: 'POST' }),
        fetch(`${base}/api/v1/approvals/not-a-real-id`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ decision: 'allow' }),
        }),
        fetch(`${base}/api/v1/keys/openai`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key: 'sk-should-not-land' }),
        }),
        fetch(`${base}/api/v1/events`),
        fetch(`${base}/api/v1/health`),
      ];
      const responses = await Promise.all(open);
      expect(responses.map((response) => response.status)).toEqual([
        401, 401, 401, 401, 401, 401, 401,
      ]);
      for (const response of responses) {
        const body = (await response.json()) as { error: { type: string } };
        expect(body.error.type).toBe('unauthorized');
      }
      const events = responses[5];
      expect(events?.headers.get('content-type')).toContain('application/json');
      expect(events?.headers.get('content-type')).not.toContain('text/event-stream');

      const caps = await controlFetch(fixture.home, fixture.daemon.port, '/apps/demo/caps');
      const capsBody = (await caps.json()) as { dailyUsd: number | null };
      expect(capsBody.dailyUsd).toBeNull();
      const apps = await controlFetch(fixture.home, fixture.daemon.port, '/apps');
      const appsBody = (await apps.json()) as { apps: Array<{ name: string }> };
      expect(appsBody.apps.map((app) => app.name)).toEqual(['demo']);
    } finally {
      await fixture.close();
    }
  });

  it('does not let an app token call /api/v1, and still lets it call the proxy', async () => {
    const fixture = await startFixture();
    try {
      const denied = await fetch(`http://127.0.0.1:${fixture.daemon.port}/api/v1/apps`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${fixture.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ name: 'from-app-token' }),
      });
      expect(denied.status).toBe(401);

      const browserShaped = await fetch(`http://127.0.0.1:${fixture.daemon.port}/api/v1/caps`, {
        headers: {
          authorization: `Bearer ${fixture.token}`,
          origin: `http://127.0.0.1:${fixture.daemon.port}`,
          'sec-fetch-site': 'same-origin',
        },
      });
      expect(browserShaped.status).toBe(401);

      const proxied = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/chat/completions',
        { model: 'gpt-4o-mini', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
      );
      expect(proxied.status).toBe(200);
    } finally {
      await fixture.close();
    }
  });

  it('accepts the admin token and rejects a different bearer, another origin, and cross-site', async () => {
    const fixture = await startFixture();
    const tokenPath = path.join(fixture.home, 'admin-token');
    try {
      expect(fs.statSync(tokenPath).mode & 0o777).toBe(0o600);
      const admin = fs.readFileSync(tokenPath, 'utf8').trim();
      expect(admin.startsWith('spndr_')).toBe(false);

      const caps = await controlFetch(fixture.home, fixture.daemon.port, '/apps/demo/caps', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dailyUsd: 3 }),
      });
      expect(caps.status).toBe(200);

      const wrong = await fetch(`http://127.0.0.1:${fixture.daemon.port}/api/v1/apps`, {
        headers: { authorization: `Bearer ${admin}nope` },
      });
      expect(wrong.status).toBe(401);

      const foreign = await fetch(`http://127.0.0.1:${fixture.daemon.port}/api/v1/apps`, {
        headers: {
          authorization: `Bearer ${admin}`,
          origin: 'http://evil.example',
        },
      });
      expect(foreign.status).toBe(403);

      const otherPort = await fetch(`http://127.0.0.1:${fixture.daemon.port}/api/v1/apps`, {
        headers: {
          authorization: `Bearer ${admin}`,
          origin: 'http://127.0.0.1:9',
        },
      });
      expect(otherPort.status).toBe(403);

      const crossSite = await fetch(`http://127.0.0.1:${fixture.daemon.port}/api/v1/apps`, {
        headers: {
          authorization: `Bearer ${admin}`,
          'sec-fetch-site': 'cross-site',
        },
      });
      expect(crossSite.status).toBe(403);

      const curl = await fetch(`http://127.0.0.1:${fixture.daemon.port}/api/v1/apps`, {
        headers: { authorization: `Bearer ${admin}` },
      });
      expect(curl.status).toBe(200);
    } finally {
      await fixture.close();
    }
  });
});
