import { DEFAULT_OUTPUT_TOKEN_ESTIMATE } from './paths.js';
import { priceTokens, type PricingTable } from './pricing.js';
import { type ProviderId } from './providers.js';
import { isRecord } from './record.js';

/** Smallest completion a capped request may still send. Below this, the cap returns 402. */
const MIN_OUTPUT_TOKENS = 1;
/** Search bound so a huge client limit cannot blow the binary search or the reservation. */
const ABSOLUTE_OUTPUT_CEILING = 2_000_000;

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
  return readOutputCeiling(record) ?? DEFAULT_OUTPUT_TOKEN_ESTIMATE;
}

/**
 * Highest explicit output limit on the body. When several are set, the larger
 * one is the worst case, because a provider may honor that field.
 */
export function readOutputCeiling(body: unknown): number | null {
  if (!isRecord(body)) return null;
  const values: number[] = [];
  for (const key of ['max_completion_tokens', 'max_tokens', 'max_output_tokens']) {
    const parsed = positiveInteger(body[key]);
    if (parsed !== null) values.push(parsed);
  }
  if (isRecord(body.options)) {
    const parsed = positiveInteger(body.options.num_predict);
    if (parsed !== null) values.push(parsed);
  }
  if (values.length === 0) return null;
  return Math.max(...values);
}

export type OutputFit =
  | { ok: true; outputTokens: number; costMicros: number; rewrite: boolean }
  | { ok: false; minimumMicros: number };

/**
 * Output budget whose worst-case price fits in `remainingMicros`.
 * A missing limit is the model's max output. That budget is then lowered until
 * it fits. `rewrite` means the outbound body must carry `outputTokens`.
 */
export function fitOutputBudget(input: {
  pricing: PricingTable;
  provider: ProviderId;
  model: string;
  inputTokens: number;
  requestedOutputTokens: number | null;
  remainingMicros: number;
}): OutputFit {
  const remaining =
    input.remainingMicros === Number.POSITIVE_INFINITY
      ? Number.POSITIVE_INFINITY
      : Number.isFinite(input.remainingMicros)
        ? input.remainingMicros
        : 0;
  const rate = input.pricing.rateFor(input.provider, input.model);
  if (rate.outputPerMillion === 0) {
    const outputTokens = input.requestedOutputTokens ?? DEFAULT_OUTPUT_TOKEN_ESTIMATE;
    const costMicros = priceTokens(
      input.pricing,
      input.provider,
      input.model,
      input.inputTokens,
      outputTokens,
    );
    if (costMicros > remaining) {
      return {
        ok: false,
        minimumMicros: priceTokens(
          input.pricing,
          input.provider,
          input.model,
          input.inputTokens,
          0,
        ),
      };
    }
    return { ok: true, outputTokens, costMicros, rewrite: false };
  }

  const modelMax = input.pricing.maxOutputFor(input.provider, input.model);
  const ceiling = Math.min(input.requestedOutputTokens ?? modelMax, ABSOLUTE_OUTPUT_CEILING);
  const inputOnly = priceTokens(input.pricing, input.provider, input.model, input.inputTokens, 0);
  if (inputOnly > remaining) return { ok: false, minimumMicros: inputOnly };
  const minimum = priceTokens(
    input.pricing,
    input.provider,
    input.model,
    input.inputTokens,
    MIN_OUTPUT_TOKENS,
  );
  if (minimum > remaining || ceiling < MIN_OUTPUT_TOKENS) {
    return { ok: false, minimumMicros: minimum };
  }
  const outputTokens = largestAffordable(
    (tokens) => priceTokens(input.pricing, input.provider, input.model, input.inputTokens, tokens),
    remaining,
    ceiling,
  );
  const costMicros = priceTokens(
    input.pricing,
    input.provider,
    input.model,
    input.inputTokens,
    outputTokens,
  );
  const rewrite =
    input.requestedOutputTokens === null || input.requestedOutputTokens > outputTokens;
  return { ok: true, outputTokens, costMicros, rewrite };
}

function largestAffordable(
  costAt: (tokens: number) => number,
  remaining: number,
  ceiling: number,
): number {
  let lo = MIN_OUTPUT_TOKENS;
  let hi = ceiling;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (costAt(mid) <= remaining) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function positiveInteger(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return Math.floor(value);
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
