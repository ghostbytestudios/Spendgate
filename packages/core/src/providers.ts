import { z } from 'zod';
import { SpndrError } from './errors.js';

export const ProviderIdSchema = z.enum(['openai', 'anthropic', 'openrouter', 'ollama']);
export type ProviderId = z.infer<typeof ProviderIdSchema>;
export const PROVIDER_IDS: readonly ProviderId[] = ProviderIdSchema.options;

export type ProviderAuth = 'bearer' | 'x-api-key' | 'none';

export interface ProviderInfo {
  id: ProviderId;
  label: string;
  /** Origin plus any path prefix, with no trailing slash. */
  baseUrl: string;
  auth: ProviderAuth;
  /** Local runtimes are priced at zero unless the pricing file says otherwise. */
  local: boolean;
}

export const PROVIDERS: Record<ProviderId, ProviderInfo> = {
  openai: {
    id: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com',
    auth: 'bearer',
    local: false,
  },
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic',
    baseUrl: 'https://api.anthropic.com',
    auth: 'x-api-key',
    local: false,
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api',
    auth: 'bearer',
    local: false,
  },
  ollama: {
    id: 'ollama',
    label: 'Ollama',
    baseUrl: 'http://127.0.0.1:11434',
    auth: 'none',
    local: true,
  },
};

/** Base URLs an SDK should use. OpenAI-compatible ones include `/v1`. */
export function proxyBaseUrls(port: number): Record<ProviderId, string> {
  const root = `http://127.0.0.1:${port}`;
  return {
    openai: `${root}/openai/v1`,
    anthropic: `${root}/anthropic`,
    openrouter: `${root}/openrouter/v1`,
    ollama: `${root}/ollama`,
  };
}

export function assertProvider(value: string): ProviderId {
  const parsed = ProviderIdSchema.safeParse(value);
  if (!parsed.success) {
    throw new SpndrError(
      `Unknown provider "${value}". Spndr knows ${PROVIDER_IDS.join(', ')}.`,
      'unknown_provider',
    );
  }
  return parsed.data;
}
