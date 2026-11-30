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

export function joinUpstream(base: string, restPath: string, originalUrl: string): string {
  const queryAt = originalUrl.indexOf('?');
  const search = queryAt >= 0 ? originalUrl.slice(queryAt) : '';
  const baseClean = base.replace(/\/+$/, '');
  const path = restPath.startsWith('/') ? restPath : `/${restPath}`;
  return `${baseClean}${path}${search}`;
}
