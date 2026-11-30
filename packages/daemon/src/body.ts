import { isChatCompletionsPath, isRecord, type ProviderId } from '@spndr/core';

export interface PreparedBody {
  raw: Buffer;
  json: unknown | null;
  stream: boolean;
}

/**
 * Parse JSON when we can, and ask OpenAI-compatible providers to include
 * usage on the final stream event so the cap can settle from real tokens.
 */
export function prepareBody(
  provider: ProviderId,
  raw: Buffer,
  contentType: string | undefined,
  requestPath: string,
): PreparedBody {
  if (raw.length === 0) return { raw, json: null, stream: false };
  const looksJson = (contentType ?? '').includes('json') || raw[0] === 0x7b || raw[0] === 0x5b;
  if (!looksJson) return { raw, json: null, stream: false };
  let json: unknown;
  try {
    json = JSON.parse(raw.toString('utf8')) as unknown;
  } catch {
    return { raw, json: null, stream: false };
  }
  if (!isRecord(json)) return { raw, json, stream: false };
  const stream = json.stream === true;
  // Responses rejects stream_options. Usage arrives on response.completed instead.
  if (
    stream &&
    (provider === 'openai' || provider === 'openrouter') &&
    isChatCompletionsPath(requestPath)
  ) {
    const existing = isRecord(json.stream_options) ? { ...json.stream_options } : {};
    if (existing.include_usage !== true) {
      existing.include_usage = true;
      json.stream_options = existing;
      return { raw: Buffer.from(JSON.stringify(json)), json, stream: true };
    }
  }
  return { raw, json, stream };
}
