import { afterEach, describe, expect, it } from 'vitest';
import { demoResponse, resetDemoData } from './demo-data';

describe('demo data', () => {
  it('contains no provider keys or app tokens', () => {
    const blob =
      JSON.stringify(demoResponse('/api/v1/keys', 'GET')) +
      JSON.stringify(demoResponse('/api/v1/apps', 'GET'));
    expect(blob).not.toMatch(/sk-|sk-ant-|spndr_[A-Za-z0-9_-]{8,}/);
    const keys = demoResponse('/api/v1/keys', 'GET') as { keys: Array<Record<string, unknown>> };
    expect(keys.keys.every((item) => !('hint' in item) && !('key' in item))).toBe(true);
  });

  it('scopes log rows and approvals to the selected app', () => {
    const all = demoResponse('/api/v1/log?tail=8', 'GET') as { entries: { app: string }[] };
    const cursor = demoResponse('/api/v1/log?tail=8&app=cursor', 'GET') as {
      entries: { app: string }[];
    };
    expect(all.entries.length).toBeGreaterThan(cursor.entries.length);
    expect(cursor.entries.every((row) => row.app === 'cursor')).toBe(true);
    const waiting = demoResponse('/api/v1/approvals?status=pending&app=scripts', 'GET') as {
      approvals: { app: string }[];
    };
    expect(waiting.approvals.map((row) => row.app)).toEqual(['scripts']);
  });

  it('limits usage groups and log rows to the since window', () => {
    const day = demoResponse('/api/v1/usage?by=day&since=2026-11-30T00:00:00.000Z', 'GET') as {
      groups: { bucket: string }[];
    };
    expect(day.groups.map((group) => group.bucket)).toEqual(['2026-11-30']);
    const month = demoResponse('/api/v1/usage?by=day&since=2026-11-01T00:00:00.000Z', 'GET') as {
      groups: { bucket: string; costMicros: number }[];
    };
    expect(month.groups.every((group) => group.bucket >= '2026-11-01')).toBe(true);
    const apps = demoResponse('/api/v1/usage?by=app&since=2026-11-30T00:00:00.000Z', 'GET') as {
      groups: { bucket: string; costMicros: number }[];
    };
    const allTime = demoResponse('/api/v1/usage?by=app', 'GET') as {
      groups: { costMicros: number }[];
    };
    const sinceTotal = apps.groups.reduce((sum, group) => sum + group.costMicros, 0);
    const allTotal = allTime.groups.reduce((sum, group) => sum + group.costMicros, 0);
    expect(sinceTotal).toBeGreaterThan(0);
    expect(sinceTotal).toBeLessThan(allTotal);
    const log = demoResponse('/api/v1/log?tail=8&since=2026-11-30T00:00:00.000Z', 'GET') as {
      entries: { createdAt: string }[];
    };
    expect(log.entries.length).toBeGreaterThan(0);
    expect(log.entries.every((row) => row.createdAt >= '2026-11-30T00:00:00.000Z')).toBe(true);
  });

  it('includes a client-closed row and an unknown-model hold', () => {
    const log = demoResponse('/api/v1/log?tail=20', 'GET') as {
      entries: { httpStatus: number; known?: boolean; costSource: string; model: string }[];
    };
    const closed = log.entries.find((row) => row.httpStatus === 499);
    expect(closed).toMatchObject({
      model: 'gpt-unlisted',
      known: false,
      costSource: 'estimate',
    });
    const waiting = demoResponse('/api/v1/approvals?status=pending', 'GET') as {
      approvals: { model: string; known?: boolean }[];
    };
    expect(waiting.approvals.some((row) => row.known === false)).toBe(true);
  });
});

afterEach(() => {
  resetDemoData();
});
