import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decideCap } from './caps.js';
import { toCsv } from './csv.js';
import { estimateRequest, fitOutputBudget } from './estimate.js';
import { createKeyStore, FileKeyStore } from './keystore.js';
import { usdToMicros } from './money.js';
import { loadPricing, parsePricing, priceTokens } from './pricing.js';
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
    expect(pricing.maxOutputFor('openrouter', 'vendor/gpt-4o-mini')).toBe(16_384);
  });

  it('uses a high output ceiling for an unknown model', () => {
    expect(pricing.maxOutputFor('openai', 'gpt-4o')).toBe(16_384);
    expect(pricing.maxOutputFor('openai', 'not-a-real-model')).toBe(200_000);
  });

  it('keeps the provider fallback when a price file omits max output', () => {
    const parsed = parsePricing(
      {
        version: 1,
        updated: '2026-11-30',
        models: [{ provider: 'openai', id: 'custom', inputPerMillion: 1, outputPerMillion: 2 }],
        defaults: {
          openai: { inputPerMillion: 5, outputPerMillion: 15 },
          anthropic: { inputPerMillion: 15, outputPerMillion: 75 },
          openrouter: { inputPerMillion: 5, outputPerMillion: 15 },
          ollama: { inputPerMillion: 0, outputPerMillion: 0 },
        },
      },
      'memory',
    );
    expect(parsed.maxOutputFor('openai', 'custom')).toBe(200_000);
    expect(parsed.rateFor('openai', 'custom')).toEqual({ inputPerMillion: 1, outputPerMillion: 2 });
  });

  it('prices a missing output limit at the model ceiling, then clamps it to the cap', () => {
    const fit = fitOutputBudget({
      pricing,
      provider: 'openai',
      model: 'unlisted-200k',
      inputTokens: 0,
      requestedOutputTokens: null,
      remainingMicros: 1_000_000,
    });
    expect(fit.ok).toBe(true);
    if (!fit.ok) return;
    expect(fit.outputTokens).toBeGreaterThan(1024);
    expect(fit.outputTokens).toBeLessThan(200_000);
    expect(fit.costMicros).toBeLessThanOrEqual(1_000_000);
    expect(fit.rewrite).toBe(true);
    expect(priceTokens(pricing, 'openai', 'unlisted-200k', 0, 200_000)).toBeGreaterThan(1_000_000);
    expect(
      priceTokens(pricing, 'openai', 'unlisted-200k', 0, fit.outputTokens + 1),
    ).toBeGreaterThan(1_000_000);
  });

  it('keeps a requested limit that already fits and rejects when one token does not', () => {
    const fits = fitOutputBudget({
      pricing,
      provider: 'openai',
      model: 'gpt-4o-mini',
      inputTokens: 2,
      requestedOutputTokens: 100,
      remainingMicros: 1_000_000,
    });
    expect(fits).toMatchObject({ ok: true, outputTokens: 100, rewrite: false });

    const clamped = fitOutputBudget({
      pricing,
      provider: 'openai',
      model: 'gpt-4o',
      inputTokens: 2,
      requestedOutputTokens: 100_000,
      remainingMicros: 500_000,
    });
    expect(clamped.ok).toBe(true);
    if (!clamped.ok) return;
    expect(clamped.outputTokens).toBeLessThan(100_000);
    expect(clamped.rewrite).toBe(true);
    expect(clamped.costMicros).toBeLessThanOrEqual(500_000);

    const blocked = fitOutputBudget({
      pricing,
      provider: 'openai',
      model: 'gpt-4o',
      inputTokens: 0,
      requestedOutputTokens: null,
      remainingMicros: 5,
    });
    expect(blocked.ok).toBe(false);
    if (blocked.ok) return;
    expect(blocked.minimumMicros).toBeGreaterThan(5);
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

  it('drops a reservation that has not been refreshed for 15 minutes', () => {
    const { store, app } = openApp();
    const start = new Date('2026-06-01T00:00:00.000Z');
    const held = store.tryReserve({ appId: app.id, estimateMicros: 800_000, now: start });
    expect(held.ok).toBe(true);
    const later = new Date(start.getTime() + 20 * 60 * 1000);
    const next = store.tryReserve({ appId: app.id, estimateMicros: 800_000, now: later });
    expect(next.ok).toBe(true);
    store.close();
  });

  it('refreshes an in-flight reservation past the old 15 minute ttl', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const start = new Date('2026-06-01T00:00:00.000Z');
    vi.setSystemTime(start);
    const { store, app } = openApp();
    try {
      const held = store.tryReserve({ appId: app.id, estimateMicros: 800_000, now: start });
      expect(held.ok).toBe(true);
      vi.advanceTimersByTime(23 * 60 * 60 * 1000);
      const later = new Date(start.getTime() + 23 * 60 * 60 * 1000);
      const blocked = store.tryReserve({ appId: app.id, estimateMicros: 300_000, now: later });
      expect(blocked.ok).toBe(false);
    } finally {
      store.close();
      vi.useRealTimers();
    }
  });

  it('counts an in-flight reservation against the new UTC day and month', () => {
    const { store, app } = openApp();
    const beforeMidnight = new Date('2026-11-29T23:55:00.000Z');
    const afterMidnight = new Date('2026-11-30T00:05:00.000Z');
    const held = store.tryReserve({
      appId: app.id,
      estimateMicros: 800_000,
      now: beforeMidnight,
    });
    expect(held.ok).toBe(true);
    expect(
      store.tryReserve({ appId: app.id, estimateMicros: 300_000, now: afterMidnight }),
    ).toMatchObject({ ok: false, period: 'daily' });
    if (!held.ok || !held.reservationId) throw new Error('expected a reservation');
    store.release(held.reservationId);

    store.insertUsage(usage(app.id, 900_000, beforeMidnight));
    const today = store.tryReserve({ appId: app.id, estimateMicros: 200_000, now: afterMidnight });
    expect(today.ok).toBe(true);
    if (!today.ok || !today.reservationId) throw new Error('expected a reservation');
    store.release(today.reservationId);

    const other = store.createApp('other');
    store.setCap('other', 'monthly', 1);
    const november = new Date('2026-11-30T23:55:00.000Z');
    const december = new Date('2026-12-01T00:05:00.000Z');
    const crossing = store.tryReserve({
      appId: other.app.id,
      estimateMicros: 800_000,
      now: november,
    });
    expect(crossing.ok).toBe(true);
    expect(
      store.tryReserve({ appId: other.app.id, estimateMicros: 300_000, now: december }),
    ).toMatchObject({ ok: false, period: 'monthly' });
    if (!crossing.ok || !crossing.reservationId) throw new Error('expected a reservation');
    store.release(crossing.reservationId);
    store.insertUsage({ ...usage(other.app.id, 900_000, november), appName: 'other' });
    expect(
      store.tryReserve({ appId: other.app.id, estimateMicros: 200_000, now: december }).ok,
    ).toBe(true);
    store.close();
  });

  it('quotes the second reserve against the headroom left by the first', () => {
    const { store, app } = openApp();
    const seen: number[] = [];
    const first = store.tryReserve({
      appId: app.id,
      estimateMicros: 0,
      quote: (remaining) => {
        seen.push(remaining);
        return { ok: true, estimateMicros: 600_000, outputTokens: 10, rewrite: false };
      },
    });
    const second = store.tryReserve({
      appId: app.id,
      estimateMicros: 1,
      quote: (remaining) => {
        seen.push(remaining);
        return {
          ok: true,
          estimateMicros: Math.min(remaining, 600_000),
          outputTokens: 4,
          rewrite: true,
        };
      },
    });
    expect(seen).toEqual([1_000_000, 400_000]);
    expect(first).toMatchObject({ ok: true, estimateMicros: 600_000, outputTokens: 10 });
    expect(second).toMatchObject({
      ok: true,
      estimateMicros: 400_000,
      outputTokens: 4,
      rewrite: true,
    });
    const third = store.tryReserve({
      appId: app.id,
      estimateMicros: 1,
      quote: () => ({ ok: false, estimateMicros: 1 }),
    });
    expect(third).toMatchObject({ ok: false, period: 'daily', estimateMicros: 1 });
    store.close();
  });

  it('clears every reservation on discard, including one that has not expired', () => {
    const { store, app } = openApp();
    expect(store.tryReserve({ appId: app.id, estimateMicros: 900_000 }).ok).toBe(true);
    store.discardReservations();
    expect(store.tryReserve({ appId: app.id, estimateMicros: 900_000 }).ok).toBe(true);
    store.close();
  });

  it('migrates a reservation that has no expiry and then stops counting it', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spndr-store-'));
    homes.push(home);
    const createdAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const db = new DatabaseSync(databaseFile(home));
    db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '2');
      CREATE TABLE apps (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        token_hash TEXT NOT NULL UNIQUE,
        token_hint TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE caps (
        app_id TEXT NOT NULL,
        period TEXT NOT NULL,
        amount_micros INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (app_id, period)
      );
      CREATE TABLE reservations (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL,
        estimate_micros INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE usage (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL,
        app_name TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cost_micros INTEGER NOT NULL,
        cost_source TEXT NOT NULL,
        status TEXT NOT NULL,
        http_status INTEGER NOT NULL,
        request_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE approval_rules (
        app_id TEXT PRIMARY KEY,
        above_micros INTEGER NOT NULL,
        timeout_ms INTEGER NOT NULL
      );
      CREATE TABLE approvals (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL,
        app_name TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        estimate_micros INTEGER NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        resolved_at TEXT
      );
      INSERT INTO apps (id, name, token_hash, token_hint, created_at)
        VALUES ('app-1', 'cursor', 'hash', 'hint', '${createdAt}');
      INSERT INTO caps (app_id, period, amount_micros, updated_at)
        VALUES ('app-1', 'daily', 1000000, '${createdAt}');
      INSERT INTO reservations (id, app_id, estimate_micros, created_at)
        VALUES ('res-old', 'app-1', 900000, '${createdAt}');
    `);
    db.close();
    const store = openStore(home);
    expect(store.schemaSql()).toContain('expires_at');
    expect(store.tryReserve({ appId: 'app-1', estimateMicros: 900_000 }).ok).toBe(true);
    store.close();
  });

  function openApp(): { store: ReturnType<typeof openStore>; app: { id: string } } {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spndr-store-'));
    homes.push(home);
    const store = openStore(home);
    const created = store.createApp('cursor');
    store.setCap('cursor', 'daily', 1);
    return { store, app: created.app };
  }

  function usage(appId: string, costMicros: number, createdAt: Date) {
    return {
      appId,
      appName: 'cursor',
      provider: 'openai' as const,
      model: 'gpt-4o',
      inputTokens: 1,
      outputTokens: 1,
      costMicros,
      costSource: 'usage' as const,
      status: 'ok' as const,
      httpStatus: 200,
      requestId: 'req-old',
      createdAt,
    };
  }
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
