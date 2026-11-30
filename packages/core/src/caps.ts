import { type CapPeriod } from './period.js';

export interface CapCheck {
  dailyCapMicros: number | null;
  monthlyCapMicros: number | null;
  dailySpentMicros: number;
  monthlySpentMicros: number;
  estimateMicros: number;
}

export type CapDecision =
  | { ok: true; estimateMicros: number }
  | {
      ok: false;
      period: CapPeriod;
      capMicros: number;
      spentMicros: number;
      estimateMicros: number;
    };

/** Daily is checked first. Spent totals must already include in-flight reservations. */
export function decideCap(input: CapCheck): CapDecision {
  const checks: Array<[CapPeriod, number | null, number]> = [
    ['daily', input.dailyCapMicros, input.dailySpentMicros],
    ['monthly', input.monthlyCapMicros, input.monthlySpentMicros],
  ];
  for (const [period, cap, spent] of checks) {
    if (cap === null) continue;
    if (spent + input.estimateMicros > cap) {
      return {
        ok: false,
        period,
        capMicros: cap,
        spentMicros: spent,
        estimateMicros: input.estimateMicros,
      };
    }
  }
  return { ok: true, estimateMicros: input.estimateMicros };
}
