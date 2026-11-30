export type CapPeriod = 'daily' | 'monthly';

/** Caps reset on UTC boundaries so the same clock is used on every machine. */
export function periodStart(period: CapPeriod, now: Date): string {
  if (period === 'daily') {
    return new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    ).toISOString();
  }
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}
