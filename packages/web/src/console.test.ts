import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  approvalArrivalAction,
  capUpdateBody,
  capUtilization,
  controlsDirty,
  formatLogCost,
  formatUsd,
  liveLabel,
  logStatusLabel,
  logPath,
  logRowDeferred,
  matchingTabs,
  matchingToday,
  moveSelectedId,
  moveSelection,
  onUtcDay,
  pageTitle,
  prefsDirty,
  queueDecision,
  queueJumpBlocked,
  queueKeyAction,
  rejectionNotice,
  selectedRowId,
  startOfUtcDay,
  startOfUtcMonth,
  streamClosedAction,
  todayMicros,
  usagePath,
  usageRecordedNotice,
  utcDay,
  visibleNav,
  type TodayItem,
} from './console';

const today: TodayItem[] = [
  { id: '1', kind: 'request', title: 'cursor · openai', detail: 'gpt-4o-mini', app: 'cursor' },
  { id: '2', kind: 'approval', title: 'scripts waiting', detail: '$0.10', app: 'scripts' },
];

describe('ops console helpers', () => {
  it('filters sidebar groups from the search field', () => {
    expect(visibleNav('').monitor.map((item) => item.label)).toEqual([
      'Overview',
      'Queue',
      'Audit log',
    ]);
    expect(visibleNav('queue').monitor.map((item) => item.label)).toEqual(['Queue']);
    expect(visibleNav('queue').configure).toEqual([]);
    expect(visibleNav('configure').configure.map((item) => item.label)).toEqual([
      'Providers',
      'Apps & Caps',
    ]);
  });

  it('scopes the today list by app and search text', () => {
    expect(matchingToday(today, '', 'cursor').map((item) => item.id)).toEqual(['1']);
    expect(matchingToday(today, 'waiting', '').map((item) => item.id)).toEqual(['2']);
  });

  it('builds app-scoped usage and log paths', () => {
    expect(usagePath('day', '')).toBe('/api/v1/usage?by=day');
    expect(usagePath('app', 'cursor')).toBe('/api/v1/usage?by=app&app=cursor');
    expect(logPath('scripts', '8')).toBe('/api/v1/log?tail=8&app=scripts');
    const usage = new URL(
      usagePath('app', 'cursor', { since: '2026-11-30T00:00:00.000Z' }),
      'http://127.0.0.1',
    );
    expect(usage.searchParams.get('by')).toBe('app');
    expect(usage.searchParams.get('app')).toBe('cursor');
    expect(usage.searchParams.get('since')).toBe('2026-11-30T00:00:00.000Z');
    const month = new URL(
      usagePath('app', '', { since: '2026-11-01T00:00:00.000Z' }),
      'http://127.0.0.1',
    );
    expect(month.searchParams.get('since')).toBe('2026-11-01T00:00:00.000Z');
    expect(month.searchParams.get('app')).toBeNull();
    const log = new URL(logPath('', '8', '2026-11-30T00:00:00.000Z'), 'http://127.0.0.1');
    expect(log.searchParams.get('tail')).toBe('8');
    expect(log.searchParams.get('since')).toBe('2026-11-30T00:00:00.000Z');
  });

  it('uses the UTC day and month that cap windows use', () => {
    const now = new Date('2026-11-30T15:04:00.000Z');
    expect(utcDay(now)).toBe('2026-11-30');
    expect(startOfUtcDay(now)).toBe('2026-11-30T00:00:00.000Z');
    expect(startOfUtcMonth(now)).toBe('2026-11-01T00:00:00.000Z');
    expect(startOfUtcMonth(new Date('2026-12-01T00:30:00.000Z'))).toBe('2026-12-01T00:00:00.000Z');
    expect(onUtcDay('2026-11-30T23:30:00.000Z', '2026-11-30')).toBe(true);
    expect(onUtcDay('2026-11-29T23:30:00.000Z', '2026-11-30')).toBe(false);
    expect(todayMicros([{ bucket: '2026-11-30', costMicros: 90000 }], '2026-11-30')).toBe(90000);
    expect(todayMicros([{ bucket: '2026-11-29', costMicros: 1 }], '2026-11-30')).toBe(0);
    expect(capUtilization(2.5, 5)).toBe(0.5);
    expect(capUtilization(1, null)).toBeNull();
  });

  it('names client disconnects, estimate settlements, and unknown models', () => {
    expect(logStatusLabel('error', 499)).toBe('client closed');
    expect(logStatusLabel('error', 504)).toBe('timed out');
    expect(logStatusLabel('ok', 200)).toBe('ok 200');
    expect(formatLogCost(0.018, 'usage')).toBe('$0.018000');
    expect(formatLogCost(0.42, 'estimate')).toBe('~$0.420000');
    expect(usageRecordedNotice({ app: 'cursor', model: 'gpt-unlisted', httpStatus: 499 })).toMatch(
      /closed before the response finished/,
    );
    expect(
      usageRecordedNotice({ app: 'cursor', model: 'gpt-4o-mini', httpStatus: 200 }),
    ).toBeNull();
    expect(usageRecordedNotice({ app: 'cursor', model: 'gpt-unlisted', known: false })).toMatch(
      /unknown model/,
    );
    expect(rejectionNotice({ app: 'scripts', reason: 'endpoint_not_priceable' })).toMatch(
      /does not price/,
    );
  });

  it('keeps sub-cent estimates from rounding to zero', () => {
    expect(formatUsd(0)).toBe('$0.00');
    expect(formatUsd(0.0042)).toBe('$0.0042');
    expect(formatUsd(0.0099)).toBe('$0.0099');
    expect(formatUsd(0.01)).toBe('$0.01');
    expect(formatUsd(0.42)).toBe('$0.42');
    expect(formatUsd(1.2)).toBe('$1.20');
  });

  it('keeps the first audit rows eager and defers the rest', () => {
    expect(logRowDeferred(0)).toBe(false);
    expect(logRowDeferred(7)).toBe(false);
    expect(logRowDeferred(8)).toBe(true);
  });

  it('maps A and D to allow and deny, and moves the selection with arrows', () => {
    expect(queueDecision('a')).toBe('allow');
    expect(queueDecision('D')).toBe('deny');
    expect(queueDecision('x')).toBeNull();
    expect(moveSelection(0, 'ArrowDown', 3)).toBe(1);
    expect(moveSelection(0, 'ArrowUp', 3)).toBe(0);
    expect(queueKeyAction({ key: 'a', repeat: false, blocked: false })).toBe('allow');
    expect(queueKeyAction({ key: 'd', repeat: true, blocked: false })).toBeNull();
    expect(queueKeyAction({ key: 'A', repeat: false, blocked: true })).toBeNull();
    expect(queueKeyAction({ key: 'ArrowDown', repeat: true, blocked: false })).toBe('down');
    expect(queueKeyAction({ key: 'ArrowUp', repeat: false, blocked: true })).toBeNull();
  });

  it('keeps the queue selection on the same approval when the list shifts', () => {
    expect(selectedRowId(['new', 'a', 'b'], 'b')).toBe('b');
    expect(selectedRowId(['b', 'a'], 'missing')).toBe('b');
    expect(moveSelectedId(['new', 'a', 'b'], 'b', 'up')).toBe('a');
    expect(moveSelectedId(['a', 'b', 'c'], 'a', 'down')).toBe('b');
  });

  it('holds the queue jump while a form is dirty or focused', () => {
    expect(
      queueJumpBlocked({
        fieldFocused: true,
        formFocused: false,
        formDirty: false,
        dialogOpen: false,
      }),
    ).toBe(true);
    expect(
      queueJumpBlocked({
        fieldFocused: false,
        formFocused: false,
        formDirty: true,
        dialogOpen: false,
      }),
    ).toBe(true);
    expect(
      queueJumpBlocked({
        fieldFocused: false,
        formFocused: false,
        formDirty: false,
        dialogOpen: false,
      }),
    ).toBe(false);
    expect(approvalArrivalAction({ openQueue: true, onQueue: false, blocked: false })).toBe(
      'navigate',
    );
    expect(approvalArrivalAction({ openQueue: true, onQueue: false, blocked: true })).toBe(
      'notify',
    );
    expect(approvalArrivalAction({ openQueue: true, onQueue: true, blocked: false })).toBe(
      'ignore',
    );
    expect(approvalArrivalAction({ openQueue: false, onQueue: false, blocked: true })).toBe(
      'ignore',
    );
    expect(controlsDirty([{ type: 'text', value: '2', defaultValue: '1' }])).toBe(true);
    expect(
      controlsDirty([
        { type: 'checkbox', value: 'on', defaultValue: 'on', checked: true, defaultChecked: true },
      ]),
    ).toBe(false);
  });

  it('clears a cap only through the explicit no-cap choice', () => {
    expect(
      capUpdateBody({ daily: '', monthly: '40', dailyNoCap: true, monthlyNoCap: false }),
    ).toEqual({ dailyUsd: null, monthlyUsd: 40 });
    expect(
      capUpdateBody({ daily: '5', monthly: '', dailyNoCap: false, monthlyNoCap: true }),
    ).toEqual({ dailyUsd: 5, monthlyUsd: null });
    expect(
      capUpdateBody({ daily: 'nope', monthly: '1', dailyNoCap: false, monthlyNoCap: false }),
    ).toBeNull();
    expect(
      capUpdateBody({ daily: '', monthly: '1', dailyNoCap: false, monthlyNoCap: false }),
    ).toBeNull();
  });

  it('treats a lost session as pairing and a draft preference as unsaved', () => {
    expect(streamClosedAction(401)).toBe('setup');
    expect(streamClosedAction(200)).toBe('reconnecting');
    expect(streamClosedAction(503)).toBe('reconnecting');
    expect(prefsDirty({ openQueue: false }, { openQueue: true })).toBe(true);
    expect(prefsDirty({ openQueue: true }, { openQueue: true })).toBe(false);
  });

  it('filters settings tabs and names pages', () => {
    expect(matchingTabs('pair').map((tab) => tab.id)).toEqual(['pairing']);
    expect(matchingTabs('').map((tab) => tab.id)).toHaveLength(5);
    expect(pageTitle('/log')).toBe('Audit log');
    expect(pageTitle('/settings')).toBe('Settings');
    expect(liveLabel('live')).toBe('Live');
  });

  it('ships the console CSS features', () => {
    const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
    expect(css).toContain('color-scheme: dark light');
    expect(css).toContain('light-dark(');
    expect(css).toContain('container-type: inline-size');
    expect(css).toContain(':has(');
    expect(css).toContain('content-visibility: auto');
    expect(css).toContain('contain-intrinsic-size:');
    expect(css).toContain('prefers-reduced-motion');
    expect(css).toContain('@supports not selector(:popover-open)');
  });
});
