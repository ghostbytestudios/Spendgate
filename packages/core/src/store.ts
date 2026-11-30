import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import './suppress-sqlite-warning.js';
import { DatabaseSync } from 'node:sqlite';
import { decideCap, type CapDecision } from './caps.js';
import { SpndrError } from './errors.js';
import { usdToMicros } from './money.js';
import { databaseFile, ensureHome, RESERVATION_TTL_MS } from './paths.js';
import { type CapPeriod, periodStart } from './period.js';
import { type ProviderId, ProviderIdSchema } from './providers.js';
import { generateToken, hashToken } from './tokens.js';

const AppNameSchema = z
  .string()
  .trim()
  .regex(
    /^[a-z0-9][a-z0-9_-]{0,63}$/,
    'App names use lowercase letters, digits, dashes, and underscores',
  );

const UsdSchema = z.number().finite().min(0).max(1_000_000);

export interface AppRecord {
  id: string;
  name: string;
  tokenHint: string;
  createdAt: string;
  dailyMicros: number | null;
  monthlyMicros: number | null;
}

export interface CreatedApp {
  app: AppRecord;
  /** Returned once. The database stores only the hash. */
  token: string;
}

export interface UsageRow {
  id: string;
  appId: string;
  appName: string;
  provider: ProviderId;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
  costSource: 'usage' | 'estimate' | 'none';
  status: 'ok' | 'error' | 'rejected';
  httpStatus: number;
  requestId: string;
  createdAt: string;
}

export interface UsageFilter {
  app?: string;
  provider?: string;
  model?: string;
  status?: UsageRow['status'];
  since?: string;
  until?: string;
  limit: number;
  order?: 'asc' | 'desc';
  /** Spend summaries skip cap rejections. The log shows them. */
  excludeRejected?: boolean;
}

export interface UsageGroup {
  bucket: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
}

export interface InsertUsage {
  appId: string;
  appName: string;
  provider: ProviderId;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
  costSource: UsageRow['costSource'];
  status: UsageRow['status'];
  httpStatus: number;
  requestId: string;
  createdAt?: Date;
}

export interface SettleUsage extends InsertUsage {
  reservationId: string;
}

const MIGRATION_V1 = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS apps (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  token_hash TEXT NOT NULL UNIQUE,
  token_hint TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS caps (
  app_id TEXT NOT NULL,
  period TEXT NOT NULL CHECK (period IN ('daily', 'monthly')),
  amount_micros INTEGER NOT NULL CHECK (amount_micros >= 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (app_id, period),
  FOREIGN KEY (app_id) REFERENCES apps(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS reservations (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  estimate_micros INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS usage (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  app_name TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cost_micros INTEGER NOT NULL,
  cost_source TEXT NOT NULL CHECK (cost_source IN ('usage', 'estimate', 'none')),
  status TEXT NOT NULL CHECK (status IN ('ok', 'error', 'rejected')),
  http_status INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_created_at ON usage (created_at);
CREATE INDEX IF NOT EXISTS usage_app_created ON usage (app_id, created_at);
CREATE INDEX IF NOT EXISTS reservations_app ON reservations (app_id, created_at);
`;

export class Store {
  private readonly db: DatabaseSync;

  constructor(home: string) {
    ensureHome(home);
    const file = databaseFile(home);
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.migrate();
    chmodDatabase(file);
  }

  close(): void {
    this.db.close();
  }

  createApp(name: string, now = new Date()): CreatedApp {
    const parsed = AppNameSchema.parse(name);
    const generated = generateToken();
    const id = randomUUID();
    const createdAt = now.toISOString();
    try {
      this.db
        .prepare(
          'INSERT INTO apps (id, name, token_hash, token_hint, created_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(id, parsed, generated.hash, generated.hint, createdAt);
    } catch (error) {
      if (String(error).includes('UNIQUE')) {
        throw new SpndrError(`An app named "${parsed}" already exists.`, 'app_exists');
      }
      throw error;
    }
    return {
      token: generated.token,
      app: {
        id,
        name: parsed,
        tokenHint: generated.hint,
        createdAt,
        dailyMicros: null,
        monthlyMicros: null,
      },
    };
  }

  listApps(): AppRecord[] {
    const rows = this.db
      .prepare('SELECT id, name, token_hint, created_at FROM apps ORDER BY name')
      .all();
    return rows.map((row) => this.hydrateApp(row));
  }

  findAppByName(name: string): AppRecord | null {
    const row = this.db
      .prepare('SELECT id, name, token_hint, created_at FROM apps WHERE name = ?')
      .get(name);
    if (!row) return null;
    return this.hydrateApp(row);
  }

  findAppByToken(token: string): AppRecord | null {
    const row = this.db
      .prepare('SELECT id, name, token_hint, created_at FROM apps WHERE token_hash = ?')
      .get(hashToken(token));
    if (!row) return null;
    return this.hydrateApp(row);
  }

  removeApp(name: string): boolean {
    const app = this.findAppByName(name);
    if (!app) return false;
    this.transaction(() => {
      this.db.prepare('DELETE FROM reservations WHERE app_id = ?').run(app.id);
      this.db.prepare('DELETE FROM apps WHERE id = ?').run(app.id);
    });
    return true;
  }

  setCap(appName: string, period: CapPeriod, usd: number, now = new Date()): void {
    const app = this.requireApp(appName);
    const micros = usdToMicros(UsdSchema.parse(usd));
    this.db
      .prepare(
        `INSERT INTO caps (app_id, period, amount_micros, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(app_id, period) DO UPDATE SET
           amount_micros = excluded.amount_micros,
           updated_at = excluded.updated_at`,
      )
      .run(app.id, period, micros, now.toISOString());
  }

  clearCaps(appName: string, periods: CapPeriod[]): void {
    const app = this.requireApp(appName);
    const statement = this.db.prepare('DELETE FROM caps WHERE app_id = ? AND period = ?');
    for (const period of periods) statement.run(app.id, period);
  }

  /**
   * Hold the estimate against the cap. The check and the insert are one
   * transaction so two requests cannot both pass a cap they would share.
   */
  tryReserve(input: { appId: string; estimateMicros: number; now?: Date }): CapDecision & {
    reservationId?: string;
  } {
    const now = input.now ?? new Date();
    let decision: CapDecision = { ok: true, estimateMicros: input.estimateMicros };
    let reservationId = '';
    this.transaction(() => {
      this.db
        .prepare('DELETE FROM reservations WHERE created_at < ?')
        .run(new Date(now.getTime() - RESERVATION_TTL_MS).toISOString());
      const caps = this.capsFor(input.appId);
      const dailySpent = caps.dailyMicros === null ? 0 : this.spent(input.appId, 'daily', now);
      const monthlySpent =
        caps.monthlyMicros === null ? 0 : this.spent(input.appId, 'monthly', now);
      decision = decideCap({
        dailyCapMicros: caps.dailyMicros,
        monthlyCapMicros: caps.monthlyMicros,
        dailySpentMicros: dailySpent,
        monthlySpentMicros: monthlySpent,
        estimateMicros: input.estimateMicros,
      });
      if (!decision.ok) return;
      reservationId = randomUUID();
      this.db
        .prepare(
          'INSERT INTO reservations (id, app_id, estimate_micros, created_at) VALUES (?, ?, ?, ?)',
        )
        .run(reservationId, input.appId, input.estimateMicros, now.toISOString());
    });
    if (!decision.ok) return decision;
    return { ...decision, reservationId };
  }

  release(reservationId: string): void {
    this.db.prepare('DELETE FROM reservations WHERE id = ?').run(reservationId);
  }

  settle(input: SettleUsage): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM reservations WHERE id = ?').run(input.reservationId);
      this.insertUsageRow(input);
    });
  }

  insertUsage(input: InsertUsage): void {
    this.insertUsageRow(input);
  }

  listUsage(filter: UsageFilter): UsageRow[] {
    const { sql, params } = usageWhere(filter);
    const order = filter.order === 'asc' ? 'ASC' : 'DESC';
    const limit = clampLimit(filter.limit);
    const rows = this.db
      .prepare(
        `SELECT id, app_id, app_name, provider, model, input_tokens, output_tokens,
                cost_micros, cost_source, status, http_status, request_id, created_at
         FROM usage ${sql}
         ORDER BY created_at ${order}, id ${order}
         LIMIT ?`,
      )
      .all(...params, limit);
    return rows.map((row) => mapUsage(row));
  }

  listUsageAfter(
    filter: UsageFilter,
    cursor: { createdAt: string; id: string } | null,
  ): UsageRow[] {
    const { sql, params } = usageWhere(filter);
    const limit = clampLimit(filter.limit);
    const cursorSql = cursor
      ? `${sql ? `${sql} AND` : 'WHERE'} (created_at > ? OR (created_at = ? AND id > ?))`
      : sql;
    const cursorParams = cursor ? [cursor.createdAt, cursor.createdAt, cursor.id] : [];
    const rows = this.db
      .prepare(
        `SELECT id, app_id, app_name, provider, model, input_tokens, output_tokens,
                cost_micros, cost_source, status, http_status, request_id, created_at
         FROM usage ${cursorSql}
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
      )
      .all(...params, ...cursorParams, limit);
    return rows.map((row) => mapUsage(row));
  }

  summarize(by: 'app' | 'provider' | 'model' | 'day', filter: UsageFilter): UsageGroup[] {
    const bucket = {
      app: 'app_name',
      provider: 'provider',
      model: 'model',
      day: 'substr(created_at, 1, 10)',
    }[by];
    const { sql, params } = usageWhere({
      ...filter,
      excludeRejected: filter.excludeRejected ?? true,
    });
    const rows = this.db
      .prepare(
        `SELECT ${bucket} AS bucket,
                COUNT(*) AS requests,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(cost_micros), 0) AS cost_micros
         FROM usage ${sql}
         GROUP BY bucket
         ORDER BY cost_micros DESC, bucket ASC`,
      )
      .all(...params);
    return rows.map((row) => {
      const record = asRecord(row);
      return {
        bucket: text(record.bucket, 'bucket'),
        requests: integer(record.requests, 'requests'),
        inputTokens: integer(record.input_tokens, 'input_tokens'),
        outputTokens: integer(record.output_tokens, 'output_tokens'),
        costMicros: integer(record.cost_micros, 'cost_micros'),
      };
    });
  }

  schemaSql(): string {
    const rows = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type IN ('table', 'index') AND sql IS NOT NULL")
      .all();
    return rows.map((row) => text(asRecord(row).sql, 'sql')).join('\n');
  }

  private migrate(): void {
    this.db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const current = this.schemaVersion();
    if (current > 1) {
      throw new SpndrError('This Spndr database was written by a newer version.', 'schema');
    }
    if (current < 1) {
      this.transaction(() => {
        this.db.exec(MIGRATION_V1);
        this.db
          .prepare(
            `INSERT INTO meta (key, value) VALUES ('schema_version', '1')
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          )
          .run();
      });
    }
  }

  private schemaVersion(): number {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
    if (!row) return 0;
    return integer(asRecord(row).value, 'schema_version');
  }

  private requireApp(name: string): AppRecord {
    const parsed = AppNameSchema.safeParse(name);
    if (!parsed.success) {
      throw new SpndrError(parsed.error.issues.map((issue) => issue.message).join(' '), 'app_name');
    }
    const app = this.findAppByName(parsed.data);
    if (!app) throw new SpndrError(`No app named "${parsed.data}".`, 'unknown_app');
    return app;
  }

  private hydrateApp(row: unknown): AppRecord {
    const record = asRecord(row);
    const id = text(record.id, 'id');
    const caps = this.capsFor(id);
    return {
      id,
      name: text(record.name, 'name'),
      tokenHint: text(record.token_hint, 'token_hint'),
      createdAt: text(record.created_at, 'created_at'),
      dailyMicros: caps.dailyMicros,
      monthlyMicros: caps.monthlyMicros,
    };
  }

  private capsFor(appId: string): { dailyMicros: number | null; monthlyMicros: number | null } {
    const rows = this.db
      .prepare('SELECT period, amount_micros FROM caps WHERE app_id = ?')
      .all(appId);
    let dailyMicros: number | null = null;
    let monthlyMicros: number | null = null;
    for (const row of rows) {
      const record = asRecord(row);
      const period = text(record.period, 'period');
      const amount = integer(record.amount_micros, 'amount_micros');
      if (period === 'daily') dailyMicros = amount;
      if (period === 'monthly') monthlyMicros = amount;
    }
    return { dailyMicros, monthlyMicros };
  }

  private spent(appId: string, period: CapPeriod, now: Date): number {
    const start = periodStart(period, now);
    const usage = this.db
      .prepare(
        `SELECT COALESCE(SUM(cost_micros), 0) AS total
         FROM usage
         WHERE app_id = ? AND created_at >= ? AND status != 'rejected'`,
      )
      .get(appId, start);
    const reserved = this.db
      .prepare(
        `SELECT COALESCE(SUM(estimate_micros), 0) AS total
         FROM reservations
         WHERE app_id = ? AND created_at >= ?`,
      )
      .get(appId, start);
    return integer(asRecord(usage).total, 'spent') + integer(asRecord(reserved).total, 'reserved');
  }

  private insertUsageRow(input: InsertUsage): void {
    const provider = ProviderIdSchema.parse(input.provider);
    this.db
      .prepare(
        `INSERT INTO usage (
           id, app_id, app_name, provider, model, input_tokens, output_tokens,
           cost_micros, cost_source, status, http_status, request_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        input.appId,
        input.appName,
        provider,
        input.model.slice(0, 200),
        input.inputTokens,
        input.outputTokens,
        input.costMicros,
        input.costSource,
        input.status,
        input.httpStatus,
        input.requestId,
        (input.createdAt ?? new Date()).toISOString(),
      );
  }

  private transaction(fn: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // The transaction is already closed.
      }
      throw error;
    }
  }
}

export function openStore(home: string): Store {
  return new Store(home);
}

function usageWhere(filter: UsageFilter): { sql: string; params: Array<string | number> } {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (filter.app) {
    clauses.push('app_name = ?');
    params.push(filter.app);
  }
  if (filter.provider) {
    clauses.push('provider = ?');
    params.push(filter.provider);
  }
  if (filter.model) {
    clauses.push('model = ?');
    params.push(filter.model);
  }
  if (filter.status) {
    clauses.push('status = ?');
    params.push(filter.status);
  }
  if (filter.since) {
    clauses.push('created_at >= ?');
    params.push(filter.since);
  }
  if (filter.until) {
    clauses.push('created_at <= ?');
    params.push(filter.until);
  }
  if (filter.excludeRejected) clauses.push("status != 'rejected'");
  return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

function mapUsage(row: unknown): UsageRow {
  const record = asRecord(row);
  const provider = ProviderIdSchema.parse(text(record.provider, 'provider'));
  const costSource = text(record.cost_source, 'cost_source');
  const status = text(record.status, 'status');
  if (costSource !== 'usage' && costSource !== 'estimate' && costSource !== 'none') {
    throw new SpndrError('Unexpected cost source in the local database.', 'schema');
  }
  if (status !== 'ok' && status !== 'error' && status !== 'rejected') {
    throw new SpndrError('Unexpected status in the local database.', 'schema');
  }
  return {
    id: text(record.id, 'id'),
    appId: text(record.app_id, 'app_id'),
    appName: text(record.app_name, 'app_name'),
    provider,
    model: text(record.model, 'model'),
    inputTokens: integer(record.input_tokens, 'input_tokens'),
    outputTokens: integer(record.output_tokens, 'output_tokens'),
    costMicros: integer(record.cost_micros, 'cost_micros'),
    costSource,
    status,
    httpStatus: integer(record.http_status, 'http_status'),
    requestId: text(record.request_id, 'request_id'),
    createdAt: text(record.created_at, 'created_at'),
  };
}

function clampLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1) return 1;
  return Math.min(limit, 10_000);
}

function chmodDatabase(file: string): void {
  fs.chmodSync(file, 0o600);
  for (const suffix of ['-wal', '-shm']) {
    const extra = `${file}${suffix}`;
    if (fs.existsSync(extra)) fs.chmodSync(extra, 0o600);
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object') {
    throw new SpndrError('The local database returned an unexpected row.', 'schema');
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string): string {
  if (typeof value === 'string') return value;
  throw new SpndrError(`Unexpected ${label} in the local database.`, 'schema');
}

function integer(value: unknown, label: string): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value)))
    return Number(value);
  throw new SpndrError(`Unexpected ${label} in the local database.`, 'schema');
}
