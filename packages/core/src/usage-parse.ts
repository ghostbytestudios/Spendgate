import { type ProviderId } from './providers.js';
import { firstNumber, isRecord } from './record.js';

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  /** Anthropic cache writes, billed at 1.25x the input rate. */
  cacheCreationTokens?: number;
  /** Anthropic cache reads, billed at 0.1x the input rate. */
  cacheReadTokens?: number;
  /** Provider-reported dollar cost, such as OpenRouter usage.cost. */
  providerCostUsd?: number;
}

/**
 * Pull token counts out of a provider payload. Returns null when the payload
 * has no usage block. Does not retain the payload.
 */
export function extractUsage(payload: unknown): TokenUsage | null {
  if (!isRecord(payload)) return null;
  if (isRecord(payload.response)) {
    const nested = extractUsage(payload.response);
    if (nested) return nested;
  }
  if (isRecord(payload.usage)) {
    const input = firstNumber(payload.usage.prompt_tokens, payload.usage.input_tokens);
    const output = firstNumber(payload.usage.completion_tokens, payload.usage.output_tokens);
    const cacheCreation = firstNumber(payload.usage.cache_creation_input_tokens) ?? undefined;
    const cacheRead = firstNumber(payload.usage.cache_read_input_tokens) ?? undefined;
    const providerCostUsd = firstNumber(payload.usage.cost) ?? undefined;
    if (
      input !== null ||
      output !== null ||
      cacheCreation ||
      cacheRead ||
      providerCostUsd !== undefined
    ) {
      return {
        inputTokens: input ?? 0,
        outputTokens: output ?? 0,
        ...(cacheCreation ? { cacheCreationTokens: cacheCreation } : {}),
        ...(cacheRead ? { cacheReadTokens: cacheRead } : {}),
        ...(providerCostUsd !== undefined ? { providerCostUsd } : {}),
      };
    }
  }
  if (isRecord(payload.message)) {
    const nested = extractUsage(payload.message);
    if (nested) return nested;
  }
  const promptEval = firstNumber(payload.prompt_eval_count);
  const evalCount = firstNumber(payload.eval_count);
  if (promptEval !== null || evalCount !== null) {
    return { inputTokens: promptEval ?? 0, outputTokens: evalCount ?? 0 };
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
    return { inputTokens: this.inputTokens, outputTokens: this.outputTokens };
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
