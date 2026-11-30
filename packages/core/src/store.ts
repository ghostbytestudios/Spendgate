import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import './suppress-sqlite-warning.js';
import { DatabaseSync } from 'node:sqlite';
import { decideCap, type CapDecision } from './caps.js';
import { SpndrError } from './errors.js';
import { usdToMicros } from './money.js';
import { databaseFile, ensureHome, RESERVATION_HEARTBEAT_MS, RESERVATION_TTL_MS } from './paths.js';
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

export interface ApprovalRecord {
  id: string;
  appId: string;
  appName: string;
  provider: string;
  model: string;
  estimateMicros: number;
  status: 'pending' | 'allowed' | 'denied' | 'expired';
  createdAt: string;
  expiresAt: string;
  resolvedAt: string | null;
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

/**
 * Result of pricing a request against the headroom left under the app's caps.
 * Computed inside the reservation transaction. Must be synchronous and must
 * not touch this database.
 */
export type ReservationQuote =
  | { ok: true; estimateMicros: number; outputTokens: number; rewrite: boolean }
  | { ok: false; estimateMicros: number };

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

const MIGRATION_V2 = `
CREATE TABLE IF NOT EXISTS approval_rules (
  app_id TEXT PRIMARY KEY,
  above_micros INTEGER NOT NULL CHECK (above_micros >= 0),
  timeout_ms INTEGER NOT NULL CHECK (timeout_ms >= 1000),
  FOREIGN KEY (app_id) REFERENCES apps(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  app_name TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  estimate_micros INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'allowed', 'denied', 'expired')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS approvals_status ON approvals (status, created_at);
`;

const MIGRATION_V3 = `
ALTER TABLE reservations ADD COLUMN expires_at TEXT;
UPDATE reservations SET expires_at = created_at WHERE expires_at IS NULL;
`;

export class Store {
  private readonly db: DatabaseSync;
  private readonly heartbeats = new Map<string, ReturnType<typeof setInterval>>();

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
    for (const id of [...this.heartbeats.keys()]) this.disarm(id);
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
   * `quote`, when set, runs inside that transaction with the micros still
   * available and chooses the amount to reserve.
   */
  tryReserve(input: {
    appId: string;
    estimateMicros: number;
    now?: Date;
    quote?: (remainingMicros: number) => ReservationQuote;
  }): CapDecision & {
    reservationId?: string;
    outputTokens?: number;
    rewrite?: boolean;
  } {
    const now = input.now ?? new Date();
    let decision: CapDecision = { ok: true, estimateMicros: input.estimateMicros };
    let reservationId = '';
    let outputTokens: number | undefined;
    let rewrite = false;
    this.transaction(() => {
      this.db
        .prepare('DELETE FROM reservations WHERE expires_at IS NULL OR expires_at <= ?')
        .run(now.toISOString());
      const room = this.headroom(input.appId, now);
      if (input.quote) {
        const visible = Number.isFinite(room.remainingMicros)
          ? Math.max(0, room.remainingMicros)
          : room.remainingMicros;
        const quoted = input.quote(visible);
        const estimateMicros = Number.isFinite(quoted.estimateMicros) ? quoted.estimateMicros : 0;
        const affordable = Number.isFinite(room.remainingMicros)
          ? Math.max(0, room.remainingMicros)
          : Number.POSITIVE_INFINITY;
        if (!quoted.ok || estimateMicros < 0 || estimateMicros > affordable) {
          decision = capRejection(room, estimateMicros);
          if (decision.ok) {
            throw new SpndrError('A capped request did not fit and no cap was found.', 'cap');
          }
          return;
        }
        decision = { ok: true, estimateMicros };
        outputTokens = quoted.outputTokens;
        rewrite = quoted.rewrite;
      } else {
        decision = decideCap({
          dailyCapMicros: room.caps.dailyMicros,
          monthlyCapMicros: room.caps.monthlyMicros,
          dailySpentMicros: room.dailySpent,
          monthlySpentMicros: room.monthlySpent,
          estimateMicros: input.estimateMicros,
        });
        if (!decision.ok) return;
      }
      reservationId = randomUUID();
      const expiresAt = new Date(now.getTime() + RESERVATION_TTL_MS).toISOString();
      this.db
        .prepare(
          `INSERT INTO reservations (id, app_id, estimate_micros, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(reservationId, input.appId, decision.estimateMicros, now.toISOString(), expiresAt);
    });
    if (!decision.ok) return decision;
    this.armHeartbeat(reservationId);
    return { ...decision, reservationId, outputTokens, rewrite };
  }

  release(reservationId: string): void {
    this.db.prepare('DELETE FROM reservations WHERE id = ?').run(reservationId);
    this.disarm(reservationId);
  }

  settle(input: SettleUsage): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM reservations WHERE id = ?').run(input.reservationId);
      this.insertUsageRow(input);
    });
    this.disarm(input.reservationId);
  }

  /**
   * Drop every reservation. The daemon calls this on startup: requests do not
   * survive a restart, so rows left by a crash must stop counting immediately.
   */
  discardReservations(): void {
    this.db.prepare('DELETE FROM reservations').run();
    for (const id of [...this.heartbeats.keys()]) this.disarm(id);
  }

  insertUsage(input: InsertUsage): void {
    this.insertUsageRow(input);
  }

  setApprovalRule(appName: string, aboveUsd: number, timeoutMs: number): void {
    const app = this.requireApp(appName);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 24 * 60 * 60 * 1000) {
      throw new SpndrError('Approval timeout must be between 1 second and 24 hours.', 'approval');
    }
    const above = usdToMicros(aboveUsd);
    if (above < 0) throw new SpndrError('The approval threshold cannot be negative.', 'approval');
    this.db
      .prepare(
        `INSERT INTO approval_rules (app_id, above_micros, timeout_ms) VALUES (?, ?, ?)
         ON CONFLICT(app_id) DO UPDATE SET above_micros = excluded.above_micros, timeout_ms = excluded.timeout_ms`,
      )
      .run(app.id, above, timeoutMs);
  }

  clearApprovalRule(appName: string): boolean {
    const app = this.requireApp(appName);
    const result = this.db.prepare('DELETE FROM approval_rules WHERE app_id = ?').run(app.id);
    return Number(result.changes) > 0;
  }

  getApprovalRule(appId: string): { aboveMicros: number; timeoutMs: number } | null {
    const row = this.db
      .prepare('SELECT above_micros, timeout_ms FROM approval_rules WHERE app_id = ?')
      .get(appId);
    if (!row) return null;
    const record = asRecord(row);
    return {
      aboveMicros: integer(record.above_micros, 'above_micros'),
      timeoutMs: integer(record.timeout_ms, 'timeout_ms'),
    };
  }

  getApprovalRuleByName(appName: string): { aboveUsd: number; timeoutMs: number } | null {
    const app = this.requireApp(appName);
    const rule = this.getApprovalRule(app.id);
    if (!rule) return null;
    return { aboveUsd: rule.aboveMicros / 1_000_000, timeoutMs: rule.timeoutMs };
  }

  createApproval(input: {
    appId: string;
    appName: string;
    provider: string;
    model: string;
    estimateMicros: number;
    timeoutMs: number;
    now?: Date;
  }): ApprovalRecord {
    const now = input.now ?? new Date();
    const record: ApprovalRecord = {
      id: randomUUID(),
      appId: input.appId,
      appName: input.appName,
      provider: input.provider,
      model: input.model,
      estimateMicros: input.estimateMicros,
      status: 'pending',
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + input.timeoutMs).toISOString(),
      resolvedAt: null,
    };
    this.db
      .prepare(
        `INSERT INTO approvals (
           id, app_id, app_name, provider, model, estimate_micros, status, created_at, expires_at, resolved_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL)`,
      )
      .run(
        record.id,
        record.appId,
        record.appName,
        record.provider,
        record.model,
        record.estimateMicros,
        record.createdAt,
        record.expiresAt,
      );
    return record;
  }

  listApprovals(status?: ApprovalRecord['status']): ApprovalRecord[] {
    const rows = status
      ? this.db
          .prepare(
            `SELECT id, app_id, app_name, provider, model, estimate_micros, status, created_at, expires_at, resolved_at
             FROM approvals WHERE status = ? ORDER BY created_at ASC`,
          )
          .all(status)
      : this.db
          .prepare(
            `SELECT id, app_id, app_name, provider, model, estimate_micros, status, created_at, expires_at, resolved_at
             FROM approvals ORDER BY created_at DESC LIMIT 100`,
          )
          .all();
    return rows.map((row) => mapApproval(row));
  }

  resolveApproval(id: string, status: 'allowed' | 'denied' | 'expired'): ApprovalRecord | null {
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `UPDATE approvals SET status = ?, resolved_at = ? WHERE id = ? AND status = 'pending'`,
      )
      .run(status, now, id);
    if (Number(result.changes) === 0) return null;
    const row = this.db
      .prepare(
        `SELECT id, app_id, app_name, provider, model, estimate_micros, status, created_at, expires_at, resolved_at
         FROM approvals WHERE id = ?`,
      )
      .get(id);
    return row ? mapApproval(row) : null;
  }

  /**
   * Pending rows are the in-memory holds of the process that created them.
   * Opening the database after a restart means those holds are gone, so every
   * pending row is expired. A later allow would otherwise 404 while the list
   * still showed the request as waiting.
   */
  expireApprovals(now: Date): void {
    this.db
      .prepare(`UPDATE approvals SET status = 'expired', resolved_at = ? WHERE status = 'pending'`)
      .run(now.toISOString());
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
    if (current > 3) {
      throw new SpndrError('This Spndr database was written by a newer version.', 'schema');
    }
    if (current < 1) this.applyMigration(MIGRATION_V1, 1);
    if (this.schemaVersion() < 2) this.applyMigration(MIGRATION_V2, 2);
    if (this.schemaVersion() < 3) this.applyMigration(MIGRATION_V3, 3);
    this.expireApprovals(new Date());
  }

  private applyMigration(sql: string, version: number): void {
    this.transaction(() => {
      this.db.exec(sql);
      this.db
        .prepare(
          `INSERT INTO meta (key, value) VALUES ('schema_version', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(String(version));
    });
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
    // In-flight holds count against the period being checked even when they
    // were opened on a previous UTC day or month. Usage stays inside the period.
    const reserved = this.db
      .prepare(
        `SELECT COALESCE(SUM(estimate_micros), 0) AS total
         FROM reservations
         WHERE app_id = ?`,
      )
      .get(appId);
    return integer(asRecord(usage).total, 'spent') + integer(asRecord(reserved).total, 'reserved');
  }

  private headroom(
    appId: string,
    now: Date,
  ): {
    caps: { dailyMicros: number | null; monthlyMicros: number | null };
    dailySpent: number;
    monthlySpent: number;
    remainingMicros: number;
  } {
    const caps = this.capsFor(appId);
    const dailySpent = caps.dailyMicros === null ? 0 : this.spent(appId, 'daily', now);
    const monthlySpent = caps.monthlyMicros === null ? 0 : this.spent(appId, 'monthly', now);
    let remainingMicros = Number.POSITIVE_INFINITY;
    if (caps.dailyMicros !== null) {
      remainingMicros = Math.min(remainingMicros, caps.dailyMicros - dailySpent);
    }
    if (caps.monthlyMicros !== null) {
      remainingMicros = Math.min(remainingMicros, caps.monthlyMicros - monthlySpent);
    }
    return { caps, dailySpent, monthlySpent, remainingMicros };
  }

  private armHeartbeat(id: string): void {
    this.disarm(id);
    const timer = setInterval(() => {
      try {
        this.touchReservation(id);
      } catch {
        this.disarm(id);
      }
    }, RESERVATION_HEARTBEAT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    this.heartbeats.set(id, timer);
  }

  private disarm(id: string): void {
    const timer = this.heartbeats.get(id);
    if (!timer) return;
    clearInterval(timer);
    this.heartbeats.delete(id);
  }

  private touchReservation(id: string, now = new Date()): void {
    const expiresAt = new Date(now.getTime() + RESERVATION_TTL_MS).toISOString();
    this.db.prepare('UPDATE reservations SET expires_at = ? WHERE id = ?').run(expiresAt, id);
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

function mapApproval(row: unknown): ApprovalRecord {
  const record = asRecord(row);
  const status = text(record.status, 'status');
  if (status !== 'pending' && status !== 'allowed' && status !== 'denied' && status !== 'expired') {
    throw new SpndrError('Unexpected approval status in the local database.', 'schema');
  }
  return {
    id: text(record.id, 'id'),
    appId: text(record.app_id, 'app_id'),
    appName: text(record.app_name, 'app_name'),
    provider: text(record.provider, 'provider'),
    model: text(record.model, 'model'),
    estimateMicros: integer(record.estimate_micros, 'estimate_micros'),
    status,
    createdAt: text(record.created_at, 'created_at'),
    expiresAt: text(record.expires_at, 'expires_at'),
    resolvedAt: record.resolved_at === null ? null : text(record.resolved_at, 'resolved_at'),
  };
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

function capRejection(
  room: {
    caps: { dailyMicros: number | null; monthlyMicros: number | null };
    dailySpent: number;
    monthlySpent: number;
  },
  estimateMicros: number,
): CapDecision {
  const decision = decideCap({
    dailyCapMicros: room.caps.dailyMicros,
    monthlyCapMicros: room.caps.monthlyMicros,
    dailySpentMicros: room.dailySpent,
    monthlySpentMicros: room.monthlySpent,
    estimateMicros,
  });
  if (!decision.ok) return decision;
  if (room.caps.dailyMicros !== null) {
    return {
      ok: false,
      period: 'daily',
      capMicros: room.caps.dailyMicros,
      spentMicros: room.dailySpent,
      estimateMicros,
    };
  }
  if (room.caps.monthlyMicros !== null) {
    return {
      ok: false,
      period: 'monthly',
      capMicros: room.caps.monthlyMicros,
      spentMicros: room.monthlySpent,
      estimateMicros,
    };
  }
  return { ok: true, estimateMicros };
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
