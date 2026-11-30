import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decideCap } from './caps.js';
import { toCsv } from './csv.js';
import { classifyEndpoint } from './endpoints.js';
import { estimateRequest } from './estimate.js';
import { createKeyStore, FileKeyStore } from './keystore.js';
import { usdToMicros } from './money.js';
import { loadPricing, parsePricing, priceTokens } from './pricing.js';
import { hashToken, isAppToken, tokenMatches } from './tokens.js';
import { extractUsage, UsageAccumulator } from './usage-parse.js';
import { generateToken } from './tokens.js';
import { openStore } from './store.js';
import { databaseFile } from './paths.js';

describe('tokens', () => {
  it('hashes app tokens and never keeps the secret in the hash comparison helper', () => {
    const generated = generateToken();
    expect(generated.token.startsWith('spndr_')).toBe(true);
    expect(isAppToken(generated.token)).toBe(true);
    expect(generated.hash).toBe(hashToken(generated.token));
    expect(generated.hash).not.toContain(generated.token.slice(TOKEN_SLICE));
    expect(tokenMatches(generated.token, generated.hash)).toBe(true);
    expect(tokenMatches(`${generated.token}x`, generated.hash)).toBe(false);
  });
});

const TOKEN_SLICE = 6;

describe('pricing and estimates', () => {
  const pricing = loadPricing();

  it('loads the versioned table and prices a known model', () => {
    expect(pricing.version).toBe(1);
    const micros = priceTokens(pricing, 'openai', 'gpt-4o-mini', 1_000_000, 1_000_000);
    expect(micros).toBe(usdToMicros(0.15 + 0.6));
  });

  it('prices o1-pro, o3-pro, and gpt-4.5-preview at the published rates', () => {
    expect(pricing.rateFor('openai', 'o1-pro')).toEqual({
      inputPerMillion: 150,
      outputPerMillion: 600,
      known: true,
    });
    expect(pricing.rateFor('openai', 'o1-pro-2025-03-19').known).toBe(true);
    expect(pricing.rateFor('openai', 'o3-pro')).toMatchObject({
      inputPerMillion: 20,
      outputPerMillion: 80,
      known: true,
    });
    expect(pricing.rateFor('openai', 'gpt-4.5-preview')).toMatchObject({
      inputPerMillion: 75,
      outputPerMillion: 150,
      known: true,
    });
    expect(pricing.rateFor('openrouter', 'openai/o1-pro')).toEqual({
      inputPerMillion: 150,
      outputPerMillion: 600,
      known: true,
    });
    expect(priceTokens(pricing, 'openai', 'o1-pro', 1_000_000, 1_000_000)).toBe(
      usdToMicros(150 + 600),
    );
  });

  it('prices an unknown model at the most expensive known tier and flags it', () => {
    const rate = pricing.rateFor('openai', 'not-a-real-model');
    expect(rate).toEqual({ inputPerMillion: 150, outputPerMillion: 600, known: false });
    expect(pricing.rateFor('openrouter', 'vendor/not-listed')).toMatchObject({
      inputPerMillion: 150,
      outputPerMillion: 600,
      known: false,
    });
    expect(pricing.rateFor('anthropic', 'claude-does-not-exist')).toMatchObject({
      inputPerMillion: 15,
      outputPerMillion: 75,
      known: false,
    });
    expect(pricing.rateFor('ollama', 'llama3.1').known).toBe(true);
    expect(pricing.rateFor('ollama', 'custom-tag').known).toBe(false);
  });

  it('raises the unknown floor to the pricier of the default and the listed models', () => {
    const table = parsePricing(
      {
        version: 1,
        updated: '2026-11-30',
        models: [
          { provider: 'openai', id: 'pricey-in', inputPerMillion: 10, outputPerMillion: 4 },
          { provider: 'openai', id: 'pricey-out', inputPerMillion: 1, outputPerMillion: 9 },
        ],
        defaults: {
          openai: { inputPerMillion: 3, outputPerMillion: 3 },
          anthropic: { inputPerMillion: 1, outputPerMillion: 1 },
          openrouter: { inputPerMillion: 1, outputPerMillion: 1 },
          ollama: { inputPerMillion: 0, outputPerMillion: 0 },
        },
      },
      'test',
    );
    expect(table.rateFor('openai', 'pricey-in')).toEqual({
      inputPerMillion: 10,
      outputPerMillion: 4,
      known: true,
    });
    expect(table.rateFor('openai', 'missing')).toEqual({
      inputPerMillion: 10,
      outputPerMillion: 9,
      known: false,
    });
  });

  it('matches an OpenRouter id by its suffix', () => {
    const rate = pricing.rateFor('openrouter', 'vendor/gpt-4o-mini');
    expect(rate).toEqual({ inputPerMillion: 0.15, outputPerMillion: 0.6, known: true });
  });

  it('prices Anthropic cache writes at 1.25x and cache reads at 0.1x', () => {
    const micros = priceTokens(pricing, 'anthropic', 'claude-3-5-haiku-latest', 1_000_000, 0, {
      cacheCreationInputTokens: 1_000_000,
      cacheReadInputTokens: 1_000_000,
    });
    expect(micros).toBe(usdToMicros(0.8 + 0.8 * 1.25 + 0.8 * 0.1));
    const ignored = priceTokens(pricing, 'openai', 'gpt-4o-mini', 0, 0, {
      cacheCreationInputTokens: 1_000_000,
      cacheReadInputTokens: 1_000_000,
    });
    expect(ignored).toBe(0);
  });

  it('estimates output from max_tokens and input from message text', () => {
    const estimate = estimateRequest(
      'openai',
      { model: 'gpt-4o-mini', max_tokens: 100, messages: [{ role: 'user', content: 'abcd' }] },
      10,
      pricing,
    );
    expect(estimate.model).toBe('gpt-4o-mini');
    expect(estimate.inputTokens).toBe(2);
    expect(estimate.outputTokens).toBe(100);
  });
});

describe('caps', () => {
  it('allows a request under the cap and rejects the period that would break', () => {
    expect(
      decideCap({
        dailyCapMicros: 1_000_000,
        monthlyCapMicros: null,
        dailySpentMicros: 100,
        monthlySpentMicros: 0,
        estimateMicros: 50,
      }).ok,
    ).toBe(true);

    const daily = decideCap({
      dailyCapMicros: 100,
      monthlyCapMicros: 1_000,
      dailySpentMicros: 80,
      monthlySpentMicros: 80,
      estimateMicros: 30,
    });
    expect(daily).toMatchObject({ ok: false, period: 'daily' });

    const monthly = decideCap({
      dailyCapMicros: null,
      monthlyCapMicros: 100,
      dailySpentMicros: 0,
      monthlySpentMicros: 90,
      estimateMicros: 20,
    });
    expect(monthly).toMatchObject({ ok: false, period: 'monthly' });
  });
});

describe('usage parsing', () => {
  it('keeps the latest token counts from SSE and drops the completion text', () => {
    const accumulator = new UsageAccumulator();
    accumulator.push(
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'SECRET_REPLY_DO_NOT_LOG' } }] })}\n\n`,
    );
    accumulator.push(
      'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":4}}\n\ndata: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":7}}\n\ndata: [DONE]\n\n',
    );
    expect(accumulator.finish()).toEqual({
      inputTokens: 5,
      outputTokens: 7,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
    });
  });

  it('reads Responses API usage from response.completed and from a final body', () => {
    const completed = {
      type: 'response.completed',
      response: {
        id: 'resp_test',
        output: [{ content: [{ text: 'SECRET_REPLY_DO_NOT_LOG' }] }],
        usage: { input_tokens: 20, output_tokens: 90_000 },
      },
    };
    expect(extractUsage(completed)).toEqual({
      inputTokens: 20,
      outputTokens: 90_000,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
    });
    const accumulator = new UsageAccumulator();
    accumulator.push(
      `event: response.output_text.delta\ndata: ${JSON.stringify({
        type: 'response.output_text.delta',
        delta: 'SECRET_REPLY_DO_NOT_LOG',
      })}\n\n`,
    );
    accumulator.push(`event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`);
    expect(accumulator.finish()).toMatchObject({ inputTokens: 20, outputTokens: 90_000 });

    expect(
      extractUsage({
        id: 'resp_test',
        object: 'response',
        usage: { input_tokens: 12, output_tokens: 90_000 },
      }),
    ).toMatchObject({ inputTokens: 12, outputTokens: 90_000 });
  });

  it('keeps OpenRouter usage.cost when the stream reports it', () => {
    const accumulator = new UsageAccumulator();
    accumulator.push(
      'data: {"choices":[{"delta":{"content":"hi"}}],"usage":null}\n\ndata: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":40,"cost":0.42}}\n\ndata: [DONE]\n\n',
    );
    expect(accumulator.finish()).toMatchObject({
      inputTokens: 100,
      outputTokens: 40,
      costUsd: 0.42,
    });
    expect(
      extractUsage({ usage: { prompt_tokens: 1, completion_tokens: 1, cost: '0.42' } }),
    ).toEqual({
      inputTokens: 1,
      outputTokens: 1,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
    });
  });

  it('merges Anthropic cache tokens across message_start and message_delta', () => {
    const accumulator = new UsageAccumulator();
    accumulator.push(
      `data: ${JSON.stringify({
        type: 'message_start',
        message: {
          usage: {
            input_tokens: 10,
            output_tokens: 1,
            cache_creation_input_tokens: 1000,
            cache_read_input_tokens: 2000,
          },
        },
      })}\n`,
    );
    accumulator.push(
      `data: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 7 } })}\n`,
    );
    expect(accumulator.finish()).toEqual({
      inputTokens: 10,
      outputTokens: 7,
      cacheCreationInputTokens: 1000,
      cacheReadInputTokens: 2000,
    });
  });
});

describe('priced endpoints', () => {
  it('allows token paths, zero-cost reads, and refuses the rest', () => {
    expect(classifyEndpoint('openai', 'POST', '/v1/chat/completions')).toBe('priced');
    expect(classifyEndpoint('openai', 'POST', '/v1/responses/')).toBe('priced');
    expect(classifyEndpoint('openai', 'POST', '/v1/embeddings')).toBe('priced');
    expect(classifyEndpoint('anthropic', 'POST', '/v1/messages')).toBe('priced');
    expect(classifyEndpoint('openrouter', 'POST', '/api/v1/chat/completions')).toBe('priced');
    expect(classifyEndpoint('ollama', 'POST', '/api/chat')).toBe('priced');
    expect(classifyEndpoint('ollama', 'POST', '/api/generate')).toBe('priced');
    expect(classifyEndpoint('ollama', 'POST', '/api/embed')).toBe('priced');
    expect(classifyEndpoint('ollama', 'POST', '/v1/chat/completions')).toBe('priced');
    expect(classifyEndpoint('ollama', 'POST', '/v1/completions')).toBe('priced');
    expect(classifyEndpoint('ollama', 'POST', '/v1/embeddings')).toBe('priced');
    expect(classifyEndpoint('openai', 'GET', '/v1/models')).toBe('readonly');
    expect(classifyEndpoint('ollama', 'GET', '/api/tags')).toBe('readonly');
    expect(classifyEndpoint('openai', 'HEAD', '/v1/models/gpt-4o-mini')).toBe('readonly');
    for (const path of [
      '/v1/images/generations',
      '/v1/audio/transcriptions',
      '/v1/audio/speech',
      '/v1/fine_tuning/jobs',
      '/v1/batches',
      '/v1/files',
    ]) {
      expect(classifyEndpoint('openai', 'POST', path)).toBe('unpriced');
    }
  });
});

describe('csv', () => {
  it('quotes commas and neutralizes formula cells', () => {
    expect(toCsv([['=cmd', 'a,b']])).toBe(`'=cmd,"a,b"\n`);
  });
});

describe('store', () => {
  const homes: string[] = [];
  afterEach(() => {
    for (const home of homes) fs.rmSync(home, { recursive: true, force: true });
    homes.length = 0;
  });

  it('stores a hash, enforces caps with reservations, and keeps usage metadata only', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spndr-store-'));
    homes.push(home);
    const store = openStore(home);
    const created = store.createApp('cursor');
    expect(fs.readFileSync(databaseFile(home)).includes(created.token)).toBe(false);
    expect(store.findAppByToken(created.token)?.name).toBe('cursor');
    expect(() => store.createApp('cursor')).toThrow(/already exists/);

    store.setCap('cursor', 'daily', 1);
    const first = store.tryReserve({ appId: created.app.id, estimateMicros: 600_000 });
    expect(first.ok).toBe(true);
    const second = store.tryReserve({ appId: created.app.id, estimateMicros: 600_000 });
    expect(second).toMatchObject({ ok: false, period: 'daily' });

    if (!first.ok || !first.reservationId) throw new Error('expected a reservation');
    store.settle({
      reservationId: first.reservationId,
      appId: created.app.id,
      appName: 'cursor',
      provider: 'openai',
      model: 'gpt-4o-mini',
      inputTokens: 11,
      outputTokens: 13,
      costMicros: 9,
      costSource: 'usage',
      status: 'ok',
      httpStatus: 200,
      requestId: 'req-1',
    });
    const rows = store.listUsage({ limit: 10 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ inputTokens: 11, outputTokens: 13, status: 'ok' });
    expect(store.schemaSql().toLowerCase()).not.toMatch(/prompt|content|message|body/);
    const mode = fs.statSync(databaseFile(home)).mode & 0o777;
    expect(mode).toBe(0o600);
    store.close();
  });
});

describe('keystore', () => {
  const previous = process.env.SPNDR_KEYSTORE;
  afterEach(() => {
    if (previous === undefined) delete process.env.SPNDR_KEYSTORE;
    else process.env.SPNDR_KEYSTORE = previous;
  });

  it('writes the test keystore only when SPNDR_KEYSTORE=memory', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spndr-keys-'));
    process.env.SPNDR_KEYSTORE = 'memory';
    const store = createKeyStore(home);
    expect(store).toBeInstanceOf(FileKeyStore);
    await store.set('openai', 'sk-test-memory-key');
    const file = path.join(home, 'keystore.json');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(await store.get('openai')).toBe('sk-test-memory-key');
    const listed = await store.list();
    expect(listed.find((item) => item.provider === 'openai')).toMatchObject({
      set: true,
      hint: 'm-key'.slice(-4),
    });
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('does not read the plaintext file when the keychain backend is selected', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spndr-keys-'));
    fs.writeFileSync(
      path.join(home, 'keystore.json'),
      JSON.stringify({ keys: { openai: 'sk-from-the-plaintext-file' } }),
    );
    delete process.env.SPNDR_KEYSTORE;
    const store = createKeyStore(home);
    try {
      const value = await store.get('openai');
      expect(value).not.toBe('sk-from-the-plaintext-file');
    } catch (error) {
      expect(String(error)).not.toContain('sk-from-the-plaintext-file');
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
});
