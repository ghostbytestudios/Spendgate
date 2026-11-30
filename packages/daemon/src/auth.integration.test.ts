import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { adminAuth, postProxy, startFixture } from './test/harness.js';

describe('control API authentication', () => {
  it('rejects header-less calls and app tokens, and accepts the admin token', async () => {
    const fixture = await startFixture();
    try {
      const origin = `http://127.0.0.1:${fixture.daemon.port}`;
      const open = await fetch(`${origin}/api/v1/apps`);
      expect(open.status).toBe(401);

      const appToken = await fetch(`${origin}/api/v1/apps`, {
        headers: { authorization: `Bearer ${fixture.token}` },
      });
      expect(appToken.status).toBe(401);

      const file = path.join(fixture.home, 'admin-token');
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      const admin = await fetch(`${origin}/api/v1/apps`, { headers: adminAuth(fixture.home) });
      expect(admin.status).toBe(200);

      const images = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/images/generations',
        {
          model: 'gpt-image-1',
          prompt: 'a cat',
        },
      );
      expect(images.status).toBe(403);
      const imageBody = (await images.json()) as { error: { type: string } };
      expect(imageBody.error.type).toBe('path_not_priced');
    } finally {
      await fixture.close();
    }
  });
});
