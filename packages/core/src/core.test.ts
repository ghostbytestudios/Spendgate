import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decideCap } from './caps.js';
import { toCsv } from './csv.js';
import { estimateRequest } from './estimate.js';
import { createKeyStore, FileKeyStore } from './keystore.js';
import { usdToMicros } from './money.js';
import { loadPricing, priceTokens } from './pricing.js';
import { hashToken, isAppToken, tokenMatches } from './tokens.js';
import { UsageAccumulator } from './usage-parse.js';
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

  it('falls back to the provider default for an unknown model', () => {
    const rate = pricing.rateFor('openai', 'not-a-real-model');
    expect(rate.inputPerMillion).toBe(5);
    expect(rate.outputPerMillion).toBe(15);
  });

  it('matches an OpenRouter id by its suffix', () => {
    const rate = pricing.rateFor('openrouter', 'vendor/gpt-4o-mini');
    expect(rate).toEqual({ inputPerMillion: 0.15, outputPerMillion: 0.6 });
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

describe('usage accumulator', () => {
  it('keeps the latest token counts from SSE and drops the completion text', () => {
    const accumulator = new UsageAccumulator();
    accumulator.push(
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'SECRET_REPLY_DO_NOT_LOG' } }] })}\n\n`,
    );
    accumulator.push(
      'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":4}}\n\ndata: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":7}}\n\ndata: [DONE]\n\n',
    );
    expect(accumulator.finish()).toEqual({ inputTokens: 5, outputTokens: 7 });
  });

  it('merges Anthropic input and output events', () => {
    const accumulator = new UsageAccumulator();
    accumulator.push(
      `data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } })}\n`,
    );
    accumulator.push(
      `data: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 7 } })}\n`,
    );
    expect(accumulator.finish()).toEqual({ inputTokens: 10, outputTokens: 7 });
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

  it('expires every still-pending approval when the database opens again', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spndr-store-'));
    homes.push(home);
    const store = openStore(home);
    const created = store.createApp('cursor');
    const pending = store.createApproval({
      appId: created.app.id,
      appName: 'cursor',
      provider: 'openai',
      model: 'gpt-4o-mini',
      estimateMicros: 50_000,
      timeoutMs: 120_000,
    });
    const kept = store.createApproval({
      appId: created.app.id,
      appName: 'cursor',
      provider: 'openai',
      model: 'gpt-4o-mini',
      estimateMicros: 10_000,
      timeoutMs: 120_000,
    });
    expect(store.resolveApproval(kept.id, 'allowed')?.status).toBe('allowed');
    expect(pending.expiresAt > new Date().toISOString()).toBe(true);
    store.close();

    const reopened = openStore(home);
    expect(reopened.listApprovals('pending')).toEqual([]);
    expect(reopened.listApprovals('expired').map((row) => row.id)).toContain(pending.id);
    expect(reopened.listApprovals('allowed').map((row) => row.id)).toContain(kept.id);
    expect(reopened.resolveApproval(pending.id, 'allowed')).toBeNull();
    reopened.close();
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
