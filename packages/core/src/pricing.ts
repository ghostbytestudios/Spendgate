import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { SpndrError } from './errors.js';
import { pricingOverrideFile } from './paths.js';
import { type ProviderId, ProviderIdSchema } from './providers.js';
import { usdToMicros } from './money.js';
import type { TokenUsage } from './usage-parse.js';

const RateSchema = z.object({
  inputPerMillion: z.number().nonnegative(),
  outputPerMillion: z.number().nonnegative(),
});

const PricingFileSchema = z.object({
  version: z.number().int().positive(),
  updated: z.string().min(4),
  models: z.array(
    z.object({
      provider: ProviderIdSchema,
      id: z.string().trim().min(1).max(200),
      inputPerMillion: z.number().nonnegative(),
      outputPerMillion: z.number().nonnegative(),
    }),
  ),
  defaults: z.object({
    openai: RateSchema,
    anthropic: RateSchema,
    openrouter: RateSchema,
    ollama: RateSchema,
  }),
});

export interface TokenRate {
  inputPerMillion: number;
  outputPerMillion: number;
}

export interface PricingTable {
  version: number;
  updated: string;
  source: string;
  rateFor(provider: ProviderId, model: string): TokenRate;
}

interface PricingData {
  version: number;
  updated: string;
  source: string;
  models: Map<string, TokenRate>;
  defaults: Record<ProviderId, TokenRate>;
}

export function bundledPricingPath(): string {
  return fileURLToPath(new URL('./pricing.json', import.meta.url));
}

/** User file at ~/.spndr/pricing.json wins when it is present and valid. */
export function loadPricing(home?: string): PricingTable {
  const override = home ? pricingOverrideFile(home) : null;
  const source = override && fs.existsSync(override) ? override : bundledPricingPath();
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(source, 'utf8')) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'unreadable';
    throw new SpndrError(`Could not read the pricing file ${source}: ${detail}`, 'pricing');
  }
  return parsePricing(raw, source);
}

export function parsePricing(raw: unknown, source: string): PricingTable {
  const parsed = PricingFileSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((issue) => issue.message).join('; ');
    throw new SpndrError(`Pricing file ${source} is invalid: ${detail}`, 'pricing');
  }
  const models = new Map<string, TokenRate>();
  for (const model of parsed.data.models) {
    const key = modelKey(model.provider, model.id);
    if (models.has(key)) {
      throw new SpndrError(
        `Pricing file ${source} lists ${model.provider}/${model.id} more than once.`,
        'pricing',
      );
    }
    models.set(key, {
      inputPerMillion: model.inputPerMillion,
      outputPerMillion: model.outputPerMillion,
    });
  }
  const data: PricingData = {
    version: parsed.data.version,
    updated: parsed.data.updated,
    source,
    models,
    defaults: parsed.data.defaults,
  };
  return {
    version: data.version,
    updated: data.updated,
    source: data.source,
    rateFor(provider, model) {
      return rateFor(data, provider, model);
    },
  };
}

/** Unknown billable models use an o1-pro-class rate so a missing row cannot undercharge. */
export const UNKNOWN_MODEL_RATE: TokenRate = { inputPerMillion: 150, outputPerMillion: 600 };

export function priceTokens(
  pricing: PricingTable,
  provider: ProviderId,
  model: string,
  inputTokens: number,
  outputTokens: number,
): number {
  const rate = pricing.rateFor(provider, model);
  const usd =
    (inputTokens / 1_000_000) * rate.inputPerMillion +
    (outputTokens / 1_000_000) * rate.outputPerMillion;
  return usdToMicros(usd);
}

/** Price observed usage, including cache tokens and a provider-reported cost. */
export function priceObserved(
  pricing: PricingTable,
  provider: ProviderId,
  model: string,
  usage: TokenUsage,
): number {
  if (
    usage.providerCostUsd !== undefined &&
    Number.isFinite(usage.providerCostUsd) &&
    usage.providerCostUsd >= 0
  ) {
    return usdToMicros(usage.providerCostUsd);
  }
  const rate = pricing.rateFor(provider, model);
  const cacheCreate = usage.cacheCreationTokens ?? 0;
  const cacheRead = usage.cacheReadTokens ?? 0;
  const usd =
    ((usage.inputTokens + cacheCreate * 1.25 + cacheRead * 0.1) / 1_000_000) *
      rate.inputPerMillion +
    (usage.outputTokens / 1_000_000) * rate.outputPerMillion;
  return usdToMicros(usd);
}

function rateFor(data: PricingData, provider: ProviderId, model: string): TokenRate {
  const exact = data.models.get(modelKey(provider, model));
  if (exact) return exact;
  const slash = model.lastIndexOf('/');
  const suffix = slash >= 0 ? model.slice(slash + 1) : model;
  const bySuffix = data.models.get(modelKey(provider, suffix));
  if (bySuffix) return bySuffix;
  const prefix = `${provider}\0`;
  for (const [key, rate] of data.models) {
    if (!key.startsWith(prefix)) continue;
    const id = key.slice(prefix.length);
    if (id === suffix || id.endsWith(`/${suffix}`) || suffix.endsWith(`/${id}`)) return rate;
  }
  if (provider === 'ollama') return data.defaults.ollama;
  return UNKNOWN_MODEL_RATE;
}

function modelKey(provider: ProviderId, id: string): string {
  return `${provider}\0${id}`;
}
