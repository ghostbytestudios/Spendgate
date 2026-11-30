import fs from 'node:fs';
import { z } from 'zod';
import { SpndrError } from './errors.js';
import { ensureHome, KEYCHAIN_SERVICE, keystoreFile } from './paths.js';
import { PROVIDERS, type ProviderId, ProviderIdSchema } from './providers.js';
import { redact } from './redact.js';

export interface KeyStatus {
  provider: ProviderId;
  required: boolean;
  set: boolean;
  hint: string | null;
}

export interface KeyStore {
  get(provider: ProviderId): Promise<string | null>;
  set(provider: ProviderId, secret: string): Promise<void>;
  delete(provider: ProviderId): Promise<boolean>;
  list(): Promise<KeyStatus[]>;
  /** memory: plaintext test file. keychain: OS keychain. */
  readonly backend: 'memory' | 'keychain';
}

const FileSchema = z.object({
  warning: z.string().optional(),
  keys: z.record(z.string(), z.string()).default({}),
});

const FILE_WARNING =
  'TEST ONLY. Spndr writes this file only when SPNDR_KEYSTORE=memory. Production uses the OS keychain and never stores provider keys on disk.';

/** In-process store for tests that share one daemon instance. Nothing is written. */
export class MemoryKeyStore implements KeyStore {
  readonly backend = 'memory' as const;
  private readonly keys = new Map<ProviderId, string>();

  async get(provider: ProviderId): Promise<string | null> {
    return this.keys.get(provider) ?? null;
  }

  async set(provider: ProviderId, secret: string): Promise<void> {
    assertSecret(secret);
    this.keys.set(provider, secret);
  }

  async delete(provider: ProviderId): Promise<boolean> {
    return this.keys.delete(provider);
  }

  async list(): Promise<KeyStatus[]> {
    return listFrom(this);
  }
}

/**
 * Plaintext file used only when SPNDR_KEYSTORE=memory, so CI and the offline
 * quickstart can run without an OS keychain. Refused as the default.
 */
export class FileKeyStore implements KeyStore {
  readonly backend = 'memory' as const;

  constructor(private readonly home: string) {}

  async get(provider: ProviderId): Promise<string | null> {
    const secret = this.read().keys[provider];
    return secret ?? null;
  }

  async set(provider: ProviderId, secret: string): Promise<void> {
    assertSecret(secret);
    const data = this.read();
    data.keys[provider] = secret;
    this.write(data);
  }

  async delete(provider: ProviderId): Promise<boolean> {
    const data = this.read();
    if (!(provider in data.keys)) return false;
    delete data.keys[provider];
    this.write(data);
    return true;
  }

  async list(): Promise<KeyStatus[]> {
    return listFrom(this);
  }

  private read(): z.infer<typeof FileSchema> {
    const file = keystoreFile(this.home);
    if (!fs.existsSync(file)) return { warning: FILE_WARNING, keys: {} };
    try {
      const parsed = FileSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')) as unknown);
      return parsed;
    } catch {
      throw new SpndrError(
        `The test keystore at ${file} is unreadable. It is only used when SPNDR_KEYSTORE=memory.`,
        'keystore',
      );
    }
  }

  private write(data: z.infer<typeof FileSchema>): void {
    ensureHome(this.home);
    const file = keystoreFile(this.home);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(
      tmp,
      `${JSON.stringify({ warning: FILE_WARNING, keys: data.keys }, null, 2)}\n`,
      {
        mode: 0o600,
      },
    );
    fs.renameSync(tmp, file);
    fs.chmodSync(file, 0o600);
  }
}

/** Production store. A keychain failure is an error, never a fallback to disk. */
export class OsKeychainStore implements KeyStore {
  readonly backend = 'keychain' as const;

  async get(provider: ProviderId): Promise<string | null> {
    const entry = await this.entry(provider);
    try {
      return entry.getPassword();
    } catch (error) {
      throw keychainError('read', provider, error);
    }
  }

  async set(provider: ProviderId, secret: string): Promise<void> {
    assertSecret(secret);
    const entry = await this.entry(provider);
    try {
      entry.setPassword(secret);
    } catch (error) {
      throw keychainError('store', provider, error);
    }
  }

  async delete(provider: ProviderId): Promise<boolean> {
    const entry = await this.entry(provider);
    try {
      return entry.deletePassword();
    } catch (error) {
      throw keychainError('delete', provider, error);
    }
  }

  async list(): Promise<KeyStatus[]> {
    return listFrom(this);
  }

  private async entry(provider: ProviderId) {
    try {
      const { Entry } = await import('@napi-rs/keyring');
      return new Entry(KEYCHAIN_SERVICE, provider);
    } catch (error) {
      throw new SpndrError(
        `The OS keychain is unavailable (${redact(error instanceof Error ? error.message : 'unknown error')}). Spndr does not store provider keys on disk.`,
        'keychain_unavailable',
      );
    }
  }
}

export function createKeyStore(home: string): KeyStore {
  const mode = process.env.SPNDR_KEYSTORE;
  if (mode === 'memory') return new FileKeyStore(home);
  if (mode && mode !== 'keychain') {
    throw new SpndrError(
      `Unknown SPNDR_KEYSTORE value "${mode}". Use "memory" for tests, or leave it unset to use the OS keychain.`,
      'keystore',
    );
  }
  return new OsKeychainStore();
}

function assertSecret(secret: string): void {
  const trimmed = secret.trim();
  if (trimmed.length < 8 || trimmed.length > 500) {
    throw new SpndrError('A provider key should be between 8 and 500 characters.', 'invalid_key');
  }
  if (trimmed.startsWith('spndr_')) {
    throw new SpndrError(
      'That looks like a Spndr app token, not a provider key. Provider keys go in the keychain; apps get spndr_ tokens.',
      'invalid_key',
    );
  }
}

async function listFrom(store: KeyStore): Promise<KeyStatus[]> {
  const statuses: KeyStatus[] = [];
  for (const provider of ProviderIdSchema.options) {
    const info = PROVIDERS[provider];
    if (info.auth === 'none') {
      statuses.push({ provider, required: false, set: false, hint: null });
      continue;
    }
    const secret = await store.get(provider);
    statuses.push({
      provider,
      required: true,
      set: secret !== null,
      hint: secret ? secret.slice(-4) : null,
    });
  }
  return statuses;
}

function keychainError(action: string, provider: ProviderId, error: unknown): SpndrError {
  const detail = redact(error instanceof Error ? error.message : 'unknown error');
  return new SpndrError(
    `Could not ${action} the ${provider} key in the OS keychain (${detail}). Spndr will not copy it onto disk.`,
    'keychain',
  );
}
