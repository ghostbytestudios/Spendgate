import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { SpndrError } from './errors.js';
import { pricingOverrideFile } from './paths.js';
import { PROVIDER_IDS, type ProviderId, ProviderIdSchema } from './providers.js';
import { usdToMicros } from './money.js';

/** Anthropic cache writes (5-minute) are billed at 1.25× the input rate. */
export const CACHE_CREATION_INPUT_MULTIPLIER = 1.25;
/** Anthropic cache reads are billed at 0.1× the input rate. */
export const CACHE_READ_INPUT_MULTIPLIER = 0.1;

const RateSchema = z.object({
  inputPerMillion: z.number().nonnegative(),
  outputPerMillion: z.number().nonnegative(),
  /** Catalog ceiling for one completion. Omitted rows use the provider fallback. */
  maxOutputTokens: z.number().int().positive().optional(),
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
      maxOutputTokens: z.number().int().positive().optional(),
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

/** A table rate plus whether the model id was actually listed. */
export interface ResolvedRate extends TokenRate {
  /**
   * False when no row matched. The rate is then the provider floor raised to
   * the most expensive listed model, and the proxy can hold the call for approval.
   */
  known: boolean;
}

export interface TokenPriceParts {
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
}

export interface PricingTable {
  version: number;
  updated: string;
  source: string;
  rateFor(provider: ProviderId, model: string): ResolvedRate;
  /** Most tokens one completion can emit. Unknown models use a high provider ceiling. */
  maxOutputFor(provider: ProviderId, model: string): number;
}

interface CatalogEntry {
  rate: TokenRate;
  maxOutputTokens?: number;
}

interface PricingData {
  version: number;
  updated: string;
  source: string;
  models: Map<string, CatalogEntry>;
  /** Floor for an id that is not in the table. At least the priciest listed model. */
  unknown: Record<ProviderId, TokenRate>;
  defaultMax: Record<ProviderId, number>;
}

/** Used when the price file does not set a max output. High, so a cap fails closed. */
const FALLBACK_MAX_OUTPUT: Record<ProviderId, number> = {
  openai: 200_000,
  anthropic: 128_000,
  openrouter: 200_000,
  ollama: 128_000,
};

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
  const models = new Map<string, CatalogEntry>();
  for (const model of parsed.data.models) {
    const key = modelKey(model.provider, model.id);
    if (models.has(key)) {
      throw new SpndrError(
        `Pricing file ${source} lists ${model.provider}/${model.id} more than once.`,
        'pricing',
      );
    }
    models.set(key, {
      rate: {
        inputPerMillion: model.inputPerMillion,
        outputPerMillion: model.outputPerMillion,
      },
      ...(model.maxOutputTokens !== undefined ? { maxOutputTokens: model.maxOutputTokens } : {}),
    });
  }
  const data: PricingData = {
    version: parsed.data.version,
    updated: parsed.data.updated,
    source,
    models,
    unknown: unknownRates(models, parsed.data.defaults),
    defaultMax: {
      openai: parsed.data.defaults.openai.maxOutputTokens ?? FALLBACK_MAX_OUTPUT.openai,
      anthropic: parsed.data.defaults.anthropic.maxOutputTokens ?? FALLBACK_MAX_OUTPUT.anthropic,
      openrouter: parsed.data.defaults.openrouter.maxOutputTokens ?? FALLBACK_MAX_OUTPUT.openrouter,
      ollama: parsed.data.defaults.ollama.maxOutputTokens ?? FALLBACK_MAX_OUTPUT.ollama,
    },
  };
  return {
    version: data.version,
    updated: data.updated,
    source: data.source,
    rateFor(provider, model) {
      return rateFor(data, provider, model);
    },
    maxOutputFor(provider, model) {
      return maxOutputFor(data, provider, model);
    },
  };
}

export function priceTokens(
  pricing: PricingTable,
  provider: ProviderId,
  model: string,
  inputTokens: number,
  outputTokens: number,
  parts?: TokenPriceParts,
): number {
  const rate = pricing.rateFor(provider, model);
  const input = nonNegative(inputTokens);
  const output = nonNegative(outputTokens);
  // Cache multipliers are Anthropic's. Other providers bill cached tokens inside input_tokens.
  const creation = provider === 'anthropic' ? nonNegative(parts?.cacheCreationInputTokens ?? 0) : 0;
  const read = provider === 'anthropic' ? nonNegative(parts?.cacheReadInputTokens ?? 0) : 0;
  const usd =
    (input / 1_000_000) * rate.inputPerMillion +
    (creation / 1_000_000) * rate.inputPerMillion * CACHE_CREATION_INPUT_MULTIPLIER +
    (read / 1_000_000) * rate.inputPerMillion * CACHE_READ_INPUT_MULTIPLIER +
    (output / 1_000_000) * rate.outputPerMillion;
  return usdToMicros(usd);
}

function rateFor(data: PricingData, provider: ProviderId, model: string): ResolvedRate {
  const entry = findEntry(data, provider, model);
  if (entry) return knownRate(entry.rate, true);
  return knownRate(data.unknown[provider], false);
}

function maxOutputFor(data: PricingData, provider: ProviderId, model: string): number {
  return findEntry(data, provider, model)?.maxOutputTokens ?? data.defaultMax[provider];
}

function findEntry(data: PricingData, provider: ProviderId, model: string): CatalogEntry | null {
  const exact = data.models.get(modelKey(provider, model));
  if (exact) return exact;
  const slash = model.lastIndexOf('/');
  const suffix = slash >= 0 ? model.slice(slash + 1) : model;
  const bySuffix = data.models.get(modelKey(provider, suffix));
  if (bySuffix) return bySuffix;
  const prefix = `${provider}\0`;
  for (const [key, entry] of data.models) {
    if (!key.startsWith(prefix)) continue;
    const id = key.slice(prefix.length);
    if (id === suffix || id.endsWith(`/${suffix}`) || suffix.endsWith(`/${id}`)) return entry;
  }
  return null;
}

function unknownRates(
  models: Map<string, CatalogEntry>,
  defaults: Record<ProviderId, TokenRate>,
): Record<ProviderId, TokenRate> {
  const rates = {} as Record<ProviderId, TokenRate>;
  for (const provider of PROVIDER_IDS) {
    rates[provider] = {
      inputPerMillion: defaults[provider].inputPerMillion,
      outputPerMillion: defaults[provider].outputPerMillion,
    };
  }
  for (const [key, entry] of models) {
    const provider = key.slice(0, key.indexOf('\0')) as ProviderId;
    const current = rates[provider];
    current.inputPerMillion = Math.max(current.inputPerMillion, entry.rate.inputPerMillion);
    current.outputPerMillion = Math.max(current.outputPerMillion, entry.rate.outputPerMillion);
  }
  return rates;
}

function knownRate(rate: TokenRate, known: boolean): ResolvedRate {
  return {
    inputPerMillion: rate.inputPerMillion,
    outputPerMillion: rate.outputPerMillion,
    known,
  };
}

function nonNegative(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return value;
}

function modelKey(provider: ProviderId, id: string): string {
  return `${provider}\0${id}`;
}
