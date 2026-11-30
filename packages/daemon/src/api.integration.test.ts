import { describe, expect, it } from 'vitest';
import { adminAuth, startFixture } from './test/harness.js';

describe('control API', () => {
  it('serves health, pricing, and an SSE stream of metadata events', async () => {
    const fixture = await startFixture();
    try {
      const auth = adminAuth(fixture.home);
      const health = await fetch(`http://127.0.0.1:${fixture.daemon.port}/api/v1/health`, {
        headers: auth,
      });
      expect(health.status).toBe(200);
      const healthBody = (await health.json()) as { apiVersion: number; pricingVersion: number };
      expect(healthBody.apiVersion).toBe(1);
      expect(healthBody.pricingVersion).toBe(2);

      const pricing = await fetch(`http://127.0.0.1:${fixture.daemon.port}/api/v1/pricing`, {
        headers: auth,
      });
      const pricingBody = (await pricing.json()) as { version: number };
      expect(pricingBody.version).toBe(2);

      const events = await fetch(`http://127.0.0.1:${fixture.daemon.port}/api/v1/events`, {
        headers: auth,
      });
      const reader = events.body?.getReader();
      if (!reader) throw new Error('missing event stream');
      const decoder = new TextDecoder();
      let text = '';
      const read = async (): Promise<void> => {
        const chunk = await reader.read();
        if (chunk.value) text += decoder.decode(chunk.value);
      };
      await read();
      expect(text).toContain('event: hello');

      const created = await fetch(`http://127.0.0.1:${fixture.daemon.port}/api/v1/apps`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'cursor' }),
      });
      expect(created.status).toBe(201);
      const createdBody = (await created.json()) as { token: string };
      expect(createdBody.token.startsWith('spndr_')).toBe(true);
      await read();
      expect(text).toContain('app.changed');
      expect(text).not.toContain(createdBody.token);
      await reader.cancel();
    } finally {
      await fixture.close();
    }
  });
});
