import { type ProviderId } from './providers.js';

/**
 * `priced` calls are settled from tokens. `readonly` GETs (model lists and
 * similar) are forwarded at $0. `unpriced` is everything else: images, audio,
 * files, batches, fine-tunes. The proxy refuses those, or holds them when the
 * app has an approval rule.
 */
export type EndpointKind = 'priced' | 'readonly' | 'unpriced';

const PRICED_PATHS: Record<ProviderId, ReadonlySet<string>> = {
  openai: new Set(['/v1/chat/completions', '/v1/responses', '/v1/embeddings']),
  anthropic: new Set(['/v1/messages']),
  openrouter: new Set(['/v1/chat/completions', '/api/v1/chat/completions']),
  ollama: new Set([
    '/api/chat',
    '/api/generate',
    '/api/embed',
    '/api/embeddings',
    '/v1/chat/completions',
    '/v1/completions',
    '/v1/embeddings',
  ]),
};

export function normalizeProxyPath(requestPath: string): string {
  const withoutQuery = requestPath.split('?')[0] ?? '/';
  const prefixed = withoutQuery.startsWith('/') ? withoutQuery : `/${withoutQuery}`;
  if (prefixed.length > 1) return prefixed.replace(/\/+$/, '');
  return prefixed;
}

/** Chat Completions is the only API that accepts stream_options.include_usage. */
export function isChatCompletionsPath(requestPath: string): boolean {
  const path = normalizeProxyPath(requestPath);
  return path === '/v1/chat/completions' || path === '/api/v1/chat/completions';
}

export function classifyEndpoint(
  provider: ProviderId,
  method: string | undefined,
  requestPath: string,
): EndpointKind {
  const verb = (method ?? '').toUpperCase();
  if (verb === 'GET' || verb === 'HEAD') return 'readonly';
  if (verb === 'POST' && PRICED_PATHS[provider].has(normalizeProxyPath(requestPath))) {
    return 'priced';
  }
  return 'unpriced';
}
