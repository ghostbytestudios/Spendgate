import { microsToUsd } from './money.js';
import { DEFAULT_OUTPUT_TOKEN_ESTIMATE } from './paths.js';
import { priceTokens, type PricingTable, type TokenRate } from './pricing.js';
import { type ProviderId } from './providers.js';
import { isRecord } from './record.js';

export interface UsageEstimate {
  model: string;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
}

/** Rough pre-flight cost. Actual usage replaces this after the provider responds. */
export function estimateRequest(
  provider: ProviderId,
  body: unknown,
  rawByteLength: number,
  pricing: PricingTable,
): UsageEstimate {
  const record = isRecord(body) ? body : null;
  const model = readModel(record);
  const inputTokens = record
    ? countStrings(record, new Set(['model', 'stream', 'stream_options']))
    : rawByteLength === 0
      ? 0
      : Math.ceil(rawByteLength / 4);
  const outputTokens = record ? outputBudget(record) : 0;
  return {
    model,
    inputTokens,
    outputTokens,
    costMicros: priceTokens(pricing, provider, model, inputTokens, outputTokens),
  };
}

/**
 * When an app has a cap, shrink the reserved output so one call cannot
 * overrun the remaining headroom. The caller should also inject that limit.
 */
export function fitEstimateToHeadroom(
  estimate: UsageEstimate,
  pricing: PricingTable,
  provider: ProviderId,
  headroomMicros: number | null,
): UsageEstimate {
  if (headroomMicros === null || estimate.costMicros <= headroomMicros) return estimate;
  const rate = pricing.rateFor(provider, estimate.model);
  const inputCost = priceTokens(pricing, provider, estimate.model, estimate.inputTokens, 0);
  if (inputCost >= headroomMicros) {
    return { ...estimate, outputTokens: 0, costMicros: inputCost };
  }
  const outputTokens = Math.min(
    estimate.outputTokens,
    affordableOutputTokens(headroomMicros - inputCost, rate),
  );
  return {
    ...estimate,
    outputTokens,
    costMicros: priceTokens(pricing, provider, estimate.model, estimate.inputTokens, outputTokens),
  };
}

function affordableOutputTokens(remainingMicros: number, rate: TokenRate): number {
  if (rate.outputPerMillion <= 0) return Number.MAX_SAFE_INTEGER;
  const remainingUsd = microsToUsd(remainingMicros);
  return Math.max(0, Math.floor((remainingUsd * 1_000_000) / rate.outputPerMillion));
}

/** Charge at least the reservation when a call ends without usage. */
export function costAfterFailure(
  estimate: UsageEstimate,
  observed: { inputTokens: number; outputTokens: number; providerCostUsd?: number } | null,
  pricedMicros: number | null,
): {
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
  costSource: 'usage' | 'estimate';
} {
  const sawUsage =
    observed !== null &&
    (observed.inputTokens > 0 ||
      observed.outputTokens > 0 ||
      (observed.providerCostUsd !== undefined && observed.providerCostUsd > 0));
  if (sawUsage && pricedMicros !== null && pricedMicros > 0) {
    return {
      inputTokens: observed.inputTokens,
      outputTokens: observed.outputTokens,
      costMicros: pricedMicros,
      costSource: 'usage',
    };
  }
  return {
    inputTokens: estimate.inputTokens,
    outputTokens: estimate.outputTokens,
    costMicros: Math.max(estimate.costMicros, 1),
    costSource: 'estimate',
  };
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

function readModel(record: Record<string, unknown> | null): string {
  if (!record) return 'unknown';
  const model = record.model;
  if (typeof model !== 'string') return 'unknown';
  const trimmed = model.trim();
  if (!trimmed) return 'unknown';
  return trimmed.slice(0, 200);
}

function outputBudget(record: Record<string, unknown>): number {
  for (const key of ['max_completion_tokens', 'max_tokens', 'max_output_tokens']) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return Math.floor(value);
    }
  }
  return DEFAULT_OUTPUT_TOKEN_ESTIMATE;
}

function countStrings(value: unknown, skipKeys: Set<string>): number {
  if (typeof value === 'string') return estimateTokens(value);
  if (Array.isArray(value)) {
    let total = 0;
    for (const item of value) total += countStrings(item, skipKeys);
    return total;
  }
  if (!isRecord(value)) return 0;
  let total = 0;
  for (const [key, child] of Object.entries(value)) {
    if (skipKeys.has(key)) continue;
    total += countStrings(child, skipKeys);
  }
  return total;
}
