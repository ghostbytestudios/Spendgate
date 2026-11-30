import { PROVIDER_IDS, type ProviderId } from '@spndr/core';

export interface ProviderRoute {
  provider: ProviderId;
  /** Path after the provider prefix, always starting with `/`. */
  rest: string;
}

export function matchProvider(pathname: string): ProviderRoute | null {
  for (const provider of PROVIDER_IDS) {
    const prefix = `/${provider}`;
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      const rest = pathname.slice(prefix.length);
      return { provider, rest: rest.length > 0 ? rest : '/' };
    }
  }
  return null;
}

const OPENAI_PATHS = ['/v1/chat/completions', '/v1/responses', '/v1/embeddings'];
const ANTHROPIC_PATHS = ['/v1/messages'];
const OLLAMA_PATHS = ['/api/chat', '/api/generate', '/api/embeddings', '/api/embed'];

/** Paths whose usage Spndr can price. Other provider paths are refused. */
export function isPriceablePath(provider: ProviderId, rest: string): boolean {
  const path = (rest.split('?')[0] ?? rest).replace(/\/+$/, '') || '/';
  const allowed =
    provider === 'ollama'
      ? OLLAMA_PATHS
      : provider === 'anthropic'
        ? ANTHROPIC_PATHS
        : OPENAI_PATHS;
  return allowed.some((item) => path === item);
}

export function joinUpstream(base: string, restPath: string, originalUrl: string): string {
  const queryAt = originalUrl.indexOf('?');
  const search = queryAt >= 0 ? originalUrl.slice(queryAt) : '';
  const baseClean = base.replace(/\/+$/, '');
  const path = restPath.startsWith('/') ? restPath : `/${restPath}`;
  return `${baseClean}${path}${search}`;
}
