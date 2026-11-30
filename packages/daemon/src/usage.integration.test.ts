import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { databaseFile, daemonLogFile, openStore, priceTokens, loadPricing } from '@spndr/core';
import { postProxy, startFixture } from './test/harness.js';

const SECRET_PROMPT = 'SECRET_PROMPT_DO_NOT_LOG';
const SECRET_REPLY = 'SECRET_REPLY_DO_NOT_LOG';

describe('usage log', () => {
  it('records token counts and cost, and never the prompt or the reply', async () => {
    const fixture = await startFixture({ dailyUsd: 5 });
    try {
      const response = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/chat/completions',
        {
          model: 'gpt-4o-mini',
          max_tokens: 32,
          messages: [{ role: 'user', content: SECRET_PROMPT }],
        },
      );
      expect(response.status).toBe(200);
      const reply = await response.text();
      expect(reply).toContain(SECRET_REPLY);

      const store = openStore(fixture.home);
      const rows = store.listUsage({ limit: 10, app: 'demo' });
      store.close();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        appName: 'demo',
        provider: 'openai',
        model: 'gpt-4o-mini',
        inputTokens: 11,
        outputTokens: 13,
        status: 'ok',
        httpStatus: 200,
        costSource: 'usage',
      });
      expect(rows[0]?.costMicros).toBe(
        priceTokens(loadPricing(fixture.home), 'openai', 'gpt-4o-mini', 11, 13),
      );

      const dumped = [
        databaseFile(fixture.home),
        `${databaseFile(fixture.home)}-wal`,
        daemonLogFile(fixture.home),
      ]
        .filter((file) => fs.existsSync(file))
        .map((file) => fs.readFileSync(file).toString('utf8'))
        .join('\n');
      expect(dumped).not.toContain(SECRET_PROMPT);
      expect(dumped).not.toContain(SECRET_REPLY);
      expect(dumped).not.toContain(fixture.token);
      expect(dumped).not.toContain('sk-provider-test-key');
    } finally {
      await fixture.close();
    }
  });

  it('settles a stream from the usage event rather than the pre-flight estimate', async () => {
    const fixture = await startFixture({ dailyUsd: 5 });
    try {
      const response = await postProxy(
        fixture.daemon.port,
        fixture.token,
        'openai',
        '/v1/chat/completions',
        {
          model: 'gpt-4o-mini',
          stream: true,
          messages: [{ role: 'user', content: SECRET_PROMPT }],
        },
      );
      expect(response.status).toBe(200);
      await response.text();
      const store = openStore(fixture.home);
      const rows = store.listUsage({ limit: 10 });
      store.close();
      expect(rows[0]).toMatchObject({
        inputTokens: 5,
        outputTokens: 7,
        costSource: 'usage',
        status: 'ok',
      });
      expect(rows[0]?.outputTokens).not.toBe(1024);
    } finally {
      await fixture.close();
    }
  });
});
