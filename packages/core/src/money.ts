import { SpndrError } from './errors.js';

/** Integer micro-dollars keep cap checks exact. 1 USD = 1_000_000. */
export const MICROS_PER_USD = 1_000_000;

export function usdToMicros(usd: number): number {
  if (!Number.isFinite(usd)) throw new SpndrError('A dollar amount has to be a finite number.');
  return Math.round(usd * MICROS_PER_USD);
}

export function microsToUsd(micros: number): number {
  return micros / MICROS_PER_USD;
}

export function formatUsd(micros: number): string {
  const usd = microsToUsd(micros);
  const abs = Math.abs(usd);
  if (abs === 0) return '$0.00';
  if (abs < 0.01) return `$${usd.toFixed(6)}`;
  if (abs < 1) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}
