import { type ProviderId } from './providers.js';
import { firstNumber, isRecord } from './record.js';

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  /** Anthropic tokens written to the prompt cache. Priced at 1.25× input. */
  cacheCreationInputTokens: number;
  /** Anthropic tokens read from the prompt cache. Priced at 0.1× input. */
  cacheReadInputTokens: number;
  /**
   * USD reported by the provider. Set only when `usage.cost` is present.
   * OpenRouter's value replaces the price-table estimate at settlement.
   */
  costUsd?: number;
}

/**
 * Pull token counts out of a provider payload. Returns null when the payload
 * has no usage block. Does not retain the payload.
 *
 * Responses API streams put the counts on `response.usage` inside the
 * `response.completed` event. Non-streaming responses put them on top-level
 * `usage`. Both shapes are read.
 */
export function extractUsage(payload: unknown): TokenUsage | null {
  if (!isRecord(payload)) return null;
  const parts: TokenUsage[] = [];
  if (isRecord(payload.usage)) {
    const direct = usageFromRecord(payload.usage);
    if (direct) parts.push(direct);
  }
  if (isRecord(payload.response) && payload.response !== payload) {
    const nested = extractUsage(payload.response);
    if (nested) parts.push(nested);
  }
  if (isRecord(payload.message) && payload.message !== payload) {
    const nested = extractUsage(payload.message);
    if (nested) parts.push(nested);
  }
  if (parts.length > 0) return mergeUsage(parts);
  const promptEval = firstNumber(payload.prompt_eval_count);
  const evalCount = firstNumber(payload.eval_count);
  if (promptEval !== null || evalCount !== null) {
    return {
      inputTokens: nonNegative(promptEval ?? 0),
      outputTokens: nonNegative(evalCount ?? 0),
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
    };
  }
  return null;
}

/**
 * Walk an SSE or NDJSON stream and keep only the latest token counts.
 * The text buffer is capped so a long completion is not retained.
 */
export class UsageAccumulator {
  private buffer = '';
  private inputTokens = 0;
  private outputTokens = 0;
  private cacheCreationInputTokens = 0;
  private cacheReadInputTokens = 0;
  private costUsd: number | undefined;
  private seen = false;

  push(text: string): void {
    this.buffer += text;
    if (this.buffer.length > 2_000_000) {
      const lastBreak = this.buffer.lastIndexOf('\n');
      this.buffer = lastBreak === -1 ? '' : this.buffer.slice(lastBreak + 1);
    }
    const lines = this.buffer.split(/\r?\n/);
    this.buffer = lines.pop() ?? '';
    for (const line of lines) this.consumeLine(line);
  }

  finish(): TokenUsage | null {
    if (this.buffer.trim()) this.consumeLine(this.buffer);
    this.buffer = '';
    if (!this.seen) return null;
    const usage: TokenUsage = {
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      cacheCreationInputTokens: this.cacheCreationInputTokens,
      cacheReadInputTokens: this.cacheReadInputTokens,
    };
    if (this.costUsd !== undefined) usage.costUsd = this.costUsd;
    return usage;
  }

  private consumeLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('event:') || trimmed.startsWith(':')) return;
    let payload = trimmed;
    if (payload.startsWith('data:')) payload = payload.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    if (!payload.startsWith('{')) return;
    try {
      const usage = extractUsage(JSON.parse(payload) as unknown);
      if (!usage) return;
      this.inputTokens = Math.max(this.inputTokens, usage.inputTokens);
      this.outputTokens = Math.max(this.outputTokens, usage.outputTokens);
      this.cacheCreationInputTokens = Math.max(
        this.cacheCreationInputTokens,
        usage.cacheCreationInputTokens,
      );
      this.cacheReadInputTokens = Math.max(this.cacheReadInputTokens, usage.cacheReadInputTokens);
      if (usage.costUsd !== undefined) this.costUsd = usage.costUsd;
      this.seen = true;
    } catch {
      // A partial line is completed on the next chunk. Ignore it here.
    }
  }
}

/** Provider is part of the call site so callers stay explicit about the route. */
export function usageForProvider(_provider: ProviderId, payload: unknown): TokenUsage | null {
  return extractUsage(payload);
}

function usageFromRecord(usage: Record<string, unknown>): TokenUsage | null {
  const input = firstNumber(usage.prompt_tokens, usage.input_tokens);
  const output = firstNumber(usage.completion_tokens, usage.output_tokens);
  const cacheCreation = firstNumber(usage.cache_creation_input_tokens);
  const cacheRead = firstNumber(usage.cache_read_input_tokens);
  const cost = firstNumber(usage.cost);
  if (
    input === null &&
    output === null &&
    cacheCreation === null &&
    cacheRead === null &&
    cost === null
  ) {
    return null;
  }
  const parsed: TokenUsage = {
    inputTokens: nonNegative(input ?? 0),
    outputTokens: nonNegative(output ?? 0),
    cacheCreationInputTokens: nonNegative(cacheCreation ?? 0),
    cacheReadInputTokens: nonNegative(cacheRead ?? 0),
  };
  if (cost !== null && cost >= 0) parsed.costUsd = cost;
  return parsed;
}

function mergeUsage(parts: TokenUsage[]): TokenUsage {
  const merged: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
  };
  for (const part of parts) {
    merged.inputTokens = Math.max(merged.inputTokens, part.inputTokens);
    merged.outputTokens = Math.max(merged.outputTokens, part.outputTokens);
    merged.cacheCreationInputTokens = Math.max(
      merged.cacheCreationInputTokens,
      part.cacheCreationInputTokens,
    );
    merged.cacheReadInputTokens = Math.max(merged.cacheReadInputTokens, part.cacheReadInputTokens);
    if (part.costUsd !== undefined) merged.costUsd = part.costUsd;
  }
  return merged;
}

function nonNegative(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return value;
}
