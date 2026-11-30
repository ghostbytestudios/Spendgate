import { describe, expect, it } from 'vitest';
import { formatLocalTime } from './time';

describe('formatLocalTime', () => {
  it('shows the instant in the viewer time zone instead of raw UTC', () => {
    const iso = '2026-11-30T15:04:00.000Z';
    expect(formatLocalTime(iso, { locales: 'en-US', timeZone: 'America/New_York' })).toBe(
      'Nov 30, 2026, 10:04:00 AM EST',
    );
  });

  it('keeps an unparseable value as the original string', () => {
    expect(formatLocalTime('not-a-time')).toBe('not-a-time');
  });
});
