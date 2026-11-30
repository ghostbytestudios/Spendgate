import { DEFAULT_OUTPUT_TOKEN_ESTIMATE } from './paths.js';
import { priceTokens, type PricingTable } from './pricing.js';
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
