import {
  fitOutputBudget,
  isRecord,
  readOutputCeiling,
  type PricingTable,
  type ProviderId,
  type ReservationQuote,
  type UsageEstimate,
} from '@spndr/core';

export type OutputLimitField =
  'max_tokens' | 'max_completion_tokens' | 'max_output_tokens' | 'num_predict';

const OPENAI_FIELDS = ['max_completion_tokens', 'max_tokens', 'max_output_tokens'] as const;

/** Completion-style calls. Embeddings, images, and audio are left alone. */
export function isGenerationRequest(restPath: string, body: unknown): boolean {
  const path = restPath.split('?')[0]?.replace(/\/+$/, '') ?? '';
  if (
    path.endsWith('/chat/completions') ||
    path.endsWith('/responses') ||
    path.endsWith('/messages') ||
    path.endsWith('/api/chat') ||
    path.endsWith('/api/generate') ||
    path.endsWith('/completions')
  ) {
    return true;
  }
  if (
    path.endsWith('/embeddings') ||
    path.endsWith('/moderations') ||
    path.includes('/images') ||
    path.includes('/audio')
  ) {
    return false;
  }
  if (!isRecord(body)) return false;
  return Array.isArray(body.messages) || typeof body.prompt === 'string';
}

/** Field to inject when the client did not set one. */
export function outputLimitField(provider: ProviderId, restPath: string): OutputLimitField {
  const path = restPath.split('?')[0]?.replace(/\/+$/, '') ?? '';
  if (provider === 'ollama' && (path.endsWith('/api/chat') || path.endsWith('/api/generate'))) {
    return 'num_predict';
  }
  if (path.endsWith('/responses')) return 'max_output_tokens';
  if (provider === 'anthropic' || provider === 'openrouter' || provider === 'ollama') {
    return 'max_tokens';
  }
  if (path.endsWith('/chat/completions')) return 'max_completion_tokens';
  return 'max_tokens';
}

/**
 * Write `outputTokens` onto the body. An existing higher limit is lowered.
 * When the client set none, the provider's field is added.
 */
export function applyOutputLimit(
  provider: ProviderId,
  restPath: string,
  body: Record<string, unknown>,
  outputTokens: number,
): void {
  const primary = outputLimitField(provider, restPath);
  if (primary === 'num_predict') {
    const options = isRecord(body.options) ? body.options : {};
    const current = positiveInteger(options.num_predict);
    if (current === null || current > outputTokens) {
      options.num_predict = outputTokens;
      body.options = options;
    }
    lowerOpenAiFields(body, outputTokens);
    return;
  }
  let bounded = false;
  for (const field of OPENAI_FIELDS) {
    const current = positiveInteger(body[field]);
    if (current === null) continue;
    bounded = true;
    if (current > outputTokens) body[field] = outputTokens;
  }
  if (!bounded) body[primary] = outputTokens;
}

export function quoteCappedGeneration(
  pricing: PricingTable,
  provider: ProviderId,
  body: Record<string, unknown>,
  draft: UsageEstimate,
  remainingMicros: number,
): ReservationQuote {
  const fit = fitOutputBudget({
    pricing,
    provider,
    model: draft.model,
    inputTokens: draft.inputTokens,
    requestedOutputTokens: readOutputCeiling(body),
    remainingMicros,
  });
  if (!fit.ok) return { ok: false, estimateMicros: fit.minimumMicros };
  return {
    ok: true,
    estimateMicros: fit.costMicros,
    outputTokens: fit.outputTokens,
    rewrite: fit.rewrite,
  };
}

function lowerOpenAiFields(body: Record<string, unknown>, outputTokens: number): void {
  for (const field of OPENAI_FIELDS) {
    const current = positiveInteger(body[field]);
    if (current !== null && current > outputTokens) body[field] = outputTokens;
  }
}

function positiveInteger(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return Math.floor(value);
}
