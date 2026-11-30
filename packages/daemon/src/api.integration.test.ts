import { describe, expect, it } from 'vitest';
import { controlFetch, startFixture } from './test/harness.js';

describe('control API', () => {
  it('serves health, pricing, and an SSE stream of metadata events', async () => {
    const fixture = await startFixture();
    try {
      const health = await controlFetch(fixture.home, fixture.daemon.port, '/health');
      expect(health.status).toBe(200);
      const healthBody = (await health.json()) as { apiVersion: number; pricingVersion: number };
      expect(healthBody.apiVersion).toBe(1);
      expect(healthBody.pricingVersion).toBe(1);

      const pricing = await controlFetch(fixture.home, fixture.daemon.port, '/pricing');
      const pricingBody = (await pricing.json()) as { version: number };
      expect(pricingBody.version).toBe(1);

      const events = await controlFetch(fixture.home, fixture.daemon.port, '/events');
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

      const created = await controlFetch(fixture.home, fixture.daemon.port, '/apps', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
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
