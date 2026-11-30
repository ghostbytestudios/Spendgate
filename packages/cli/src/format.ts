import fs from 'node:fs';
import { formatUsd, microsToUsd, SpndrError, type UsageGroup, type UsageRow } from '@spndr/core';
import { type Context, emit } from './context.js';

export function parseUsd(input: string): number {
  const cleaned = input.trim().replace(/^\$/, '');
  if (!/^\d+(\.\d{1,6})?$/.test(cleaned)) {
    throw new SpndrError(`"${input}" is not a dollar amount. Use a number like 5 or 12.50.`);
  }
  return Number(cleaned);
}

export function parsePort(input: string): number {
  if (!/^\d+$/.test(input)) throw new SpndrError(`"${input}" is not a port.`);
  const port = Number(input);
  if (port < 1 || port > 65535) throw new SpndrError('Ports are between 1 and 65535.');
  return port;
}

export function parseTail(input: string): number {
  if (!/^\d+$/.test(input)) throw new SpndrError('--tail needs a positive number.');
  const value = Number(input);
  if (value < 1 || value > 1000) throw new SpndrError('--tail must be between 1 and 1000.');
  return value;
}

export function parseSince(input: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(input)) return `${input}T00:00:00.000Z`;
  const date = new Date(input);
  if (Number.isNaN(date.getTime())) {
    throw new SpndrError(`"${input}" is not a date. Use YYYY-MM-DD or an ISO timestamp.`);
  }
  return date.toISOString();
}

export function parseUntil(input: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(input)) return `${input}T23:59:59.999Z`;
  const date = new Date(input);
  if (Number.isNaN(date.getTime())) {
    throw new SpndrError(`"${input}" is not a date. Use YYYY-MM-DD or an ISO timestamp.`);
  }
  return date.toISOString();
}

export function formatCap(micros: number | null): string {
  if (micros === null) return 'none';
  return formatUsd(micros);
}

export function formatLogRow(row: UsageRow): string {
  const cost =
    row.costSource === 'estimate' ? `~${formatUsd(row.costMicros)}` : formatUsd(row.costMicros);
  return [
    row.createdAt,
    row.appName,
    row.provider,
    row.model,
    `in ${row.inputTokens}`,
    `out ${row.outputTokens}`,
    cost,
    row.status,
    String(row.httpStatus),
  ].join('  ');
}

export function usageJson(row: UsageRow): Record<string, unknown> {
  return {
    id: row.id,
    createdAt: row.createdAt,
    app: row.appName,
    provider: row.provider,
    model: row.model,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    costMicros: row.costMicros,
    costUsd: microsToUsd(row.costMicros),
    costSource: row.costSource,
    status: row.status,
    httpStatus: row.httpStatus,
    requestId: row.requestId,
  };
}

export function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((header, index) => {
    let width = header.length;
    for (const row of rows) width = Math.max(width, (row[index] ?? '').length);
    return width;
  });
  const format = (row: string[]): string =>
    row
      .map((cell, index) => (cell ?? '').padEnd(widths[index] ?? 0))
      .join('  ')
      .trimEnd();
  const lines = [format(headers), format(widths.map((width) => '-'.repeat(width)))];
  for (const row of rows) lines.push(format(row));
  return lines.join('\n');
}

export function writeCsv(context: Context, file: string, csv: string, rows: number): void {
  if (context.json) {
    throw new SpndrError('Choose either --json or --csv.');
  }
  if (file === '-') {
    context.write(csv);
    return;
  }
  fs.writeFileSync(file, csv, { mode: 0o600 });
  emit(context, `Wrote ${rows} rows to ${file}.`, { ok: true, file, rows });
}

export function sumGroups(groups: UsageGroup[]): UsageGroup {
  return groups.reduce(
    (total, group) => ({
      bucket: 'total',
      requests: total.requests + group.requests,
      inputTokens: total.inputTokens + group.inputTokens,
      outputTokens: total.outputTokens + group.outputTokens,
      costMicros: total.costMicros + group.costMicros,
    }),
    { bucket: 'total', requests: 0, inputTokens: 0, outputTokens: 0, costMicros: 0 },
  );
}
