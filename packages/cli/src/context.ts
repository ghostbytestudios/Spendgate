import { redact, SpndrError, spndrHome } from '@spndr/core';

export interface Context {
  json: boolean;
  home: string;
  write(text: string): void;
  error(text: string): void;
}

export interface RunIo {
  write(text: string): void;
  error(text: string): void;
}

export class ExitCode extends Error {
  readonly exitCode: number;

  constructor(exitCode: number) {
    super(`exit ${exitCode}`);
    this.name = 'ExitCode';
    this.exitCode = exitCode;
  }
}

export function emit(context: Context, human: string, data: unknown): void {
  if (context.json) context.write(`${JSON.stringify(data)}\n`);
  else context.write(human.endsWith('\n') ? human : `${human}\n`);
}

export function fail(context: Context, message: string): never {
  const safe = redact(message);
  if (context.json) {
    context.write(`${JSON.stringify({ ok: false, error: { message: safe } })}\n`);
  } else {
    context.error(`spndr: ${safe}\n`);
  }
  throw new ExitCode(1);
}

export function splitArgs(argv: string[]): { json: boolean; home?: string; rest: string[] } {
  const args = argv.slice(2);
  let json = false;
  let home: string | undefined;
  const rest: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--home') {
      const value = args[index + 1];
      if (!value || value.startsWith('--'))
        throw new SpndrError('Missing the directory after --home.');
      home = value;
      index += 1;
      continue;
    }
    if (arg?.startsWith('--home=')) {
      home = arg.slice('--home='.length);
      continue;
    }
    if (arg !== undefined) rest.push(arg);
  }
  return { json, ...(home !== undefined ? { home } : {}), rest };
}

export function makeContext(argv: string[], io: RunIo): { context: Context; rest: string[] } {
  const split = splitArgs(argv);
  return {
    rest: split.rest,
    context: {
      json: split.json,
      home: spndrHome(split.home),
      write: io.write,
      error: io.error,
    },
  };
}
