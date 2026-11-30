import fs from 'node:fs';
import { z } from 'zod';
import { SpndrError } from './errors.js';
import { configFile, DEFAULT_HOST, DEFAULT_PORT, ensureHome } from './paths.js';

export const ConfigSchema = z
  .object({
    version: z.literal(1).default(1),
    port: z.number().int().min(1).max(65535).default(DEFAULT_PORT),
    host: z.string().default(DEFAULT_HOST),
  })
  .superRefine((value, context) => {
    if (value.host !== DEFAULT_HOST) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['host'],
        message: 'Spndr only binds to 127.0.0.1',
      });
    }
  });

export type SpndrConfig = z.infer<typeof ConfigSchema>;

export function ensureConfig(home: string): SpndrConfig {
  ensureHome(home);
  const file = configFile(home);
  if (!fs.existsSync(file)) {
    const config = ConfigSchema.parse({});
    writeConfig(home, config);
    return config;
  }
  return readConfig(home);
}

export function readConfig(home: string): SpndrConfig {
  const file = configFile(home);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'unreadable';
    throw new SpndrError(`Could not read ${file}: ${detail}`, 'config');
  }
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((issue) => issue.message).join('; ');
    throw new SpndrError(`Config ${file} is invalid: ${detail}`, 'config');
  }
  return parsed.data;
}

export function writeConfig(home: string, config: SpndrConfig): void {
  ensureHome(home);
  const file = configFile(home);
  const parsed = ConfigSchema.parse(config);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}
