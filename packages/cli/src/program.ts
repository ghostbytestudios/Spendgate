import { Command, CommanderError } from 'commander';
import { ZodError } from 'zod';
import {
  assertProvider,
  createKeyStore,
  ensureConfig,
  formatUsd,
  microsToUsd,
  openStore,
  PROVIDERS,
  proxyBaseUrls,
  redact,
  SpndrError,
  toCsv,
  TOKEN_PREFIX,
  VERSION,
  type CapPeriod,
  type Store,
  type UsageFilter,
  type UsageRow,
} from '@spndr/core';
import { type Context, emit, ExitCode, fail, makeContext, type RunIo } from './context.js';
import { daemonStatus, startDaemon, stopDaemon } from './daemon-control.js';
import {
  formatCap,
  formatLogRow,
  parsePort,
  parseSince,
  parseTail,
  parseUntil,
  parseUsd,
  sumGroups,
  table,
  usageJson,
  writeCsv,
} from './format.js';

const defaultIo: RunIo = {
  write: (text) => {
    process.stdout.write(text);
  },
  error: (text) => {
    process.stderr.write(text);
  },
};

export async function run(argv: string[], io: RunIo = defaultIo): Promise<number> {
  try {
    const { context, rest } = makeContext(argv, io);
    const program = buildProgram(context);
    await program.parseAsync([argv[0] ?? 'node', argv[1] ?? 'spndr', ...rest]);
    return 0;
  } catch (error) {
    if (error instanceof ExitCode) return error.exitCode;
    if (error instanceof CommanderError) return error.exitCode;
    const message =
      error instanceof ZodError
        ? error.issues.map((issue) => issue.message).join('; ')
        : error instanceof Error
          ? error.message
          : 'Unknown error';
    io.error(`spndr: ${redact(message)}\n`);
    return 1;
  }
}

function buildProgram(context: Context): Command {
  const program = new Command();
  program
    .name('spndr')
    .description('Local-first API key and spend-cap proxy for AI providers.')
    .version(VERSION)
    .showHelpAfterError(true)
    .exitOverride()
    .configureOutput({
      writeOut: (text) => context.write(text),
      writeErr: (text) => context.error(text),
    })
    .addHelpText(
      'after',
      `
Global options, before or after the command:
  --json           print JSON on stdout
  --home <dir>     config directory (default: ~/.spndr, or $SPNDR_HOME)

Examples:
  spndr keys add openai
  spndr apps add cursor
  spndr caps set cursor daily 5
  spndr caps set cursor --daily 5 --monthly 40
  spndr start
  spndr log --tail 20
  spndr usage --by day
`,
    );

  program
    .command('start')
    .description('Start the local proxy on 127.0.0.1')
    .option('--port <port>', 'port to bind')
    .option('--foreground', 'stay in this terminal instead of detaching')
    .action(
      act(context, async function (this: Command) {
        const opts = this.opts<{ port?: string; foreground?: boolean }>();
        const config = ensureConfig(context.home);
        const port = opts.port ? parsePort(opts.port) : config.port;
        const state = await startDaemon({
          home: context.home,
          port,
          foreground: Boolean(opts.foreground),
        });
        emit(context, `Spndr is listening on http://127.0.0.1:${state.port} (pid ${state.pid}).`, {
          ok: true,
          running: true,
          pid: state.pid,
          host: '127.0.0.1',
          port: state.port,
        });
      }),
    );

  program
    .command('stop')
    .description('Stop the local proxy')
    .action(
      act(context, async () => {
        const result = await stopDaemon(context.home);
        emit(
          context,
          result.stopped ? `Stopped Spndr (pid ${result.pid}).` : 'Spndr is not running.',
          { ok: true, stopped: result.stopped, pid: result.pid },
        );
      }),
    );

  program
    .command('status')
    .description('Show whether the local proxy is running')
    .action(
      act(context, async () => {
        const status = await daemonStatus(context.home);
        const line = status.running
          ? `Spndr is running at http://127.0.0.1:${status.port} (pid ${status.pid}).`
          : 'Spndr is not running.';
        emit(context, line, { ok: true, ...status });
      }),
    );

  const keys = program.command('keys').description('Provider keys, stored in the OS keychain');
  keys
    .command('add')
    .description('Store a provider key')
    .argument('<provider>', 'openai, anthropic, openrouter, or ollama')
    .option('--key <key>', 'the key (a terminal prompt is used when this is omitted)')
    .action(
      act(context, async (providerArg: string, opts: { key?: string }) => {
        const provider = assertProvider(providerArg);
        if (PROVIDERS[provider].auth === 'none') {
          fail(context, `${PROVIDERS[provider].label} does not use a provider key.`);
        }
        const secret = opts.key ?? (await promptSecret(`${PROVIDERS[provider].label} key: `));
        const store = createKeyStore(context.home);
        await store.set(provider, secret.trim());
        if (store.backend === 'memory') {
          context.error(
            'spndr: SPNDR_KEYSTORE=memory stores this key in plaintext under the Spndr home directory. Tests only.\n',
          );
        }
        const human =
          store.backend === 'memory'
            ? `Stored the ${PROVIDERS[provider].label} key in the test keystore.`
            : `Stored the ${PROVIDERS[provider].label} key in the OS keychain (service "spndr"). It is not written to disk.`;
        emit(context, human, { ok: true, provider, backend: store.backend });
      }),
    );
  keys
    .command('list')
    .description('Show whether each provider key is set, never the key itself')
    .action(
      act(context, async () => {
        const statuses = await createKeyStore(context.home).list();
        const lines = statuses.map((status) => {
          if (!status.required) return `${status.provider}\tnot required`;
          if (!status.set) return `${status.provider}\tnot set`;
          return `${status.provider}\tset\t····${status.hint ?? ''}`;
        });
        emit(context, lines.join('\n'), { ok: true, keys: statuses });
      }),
    );
  keys
    .command('remove')
    .description('Delete a provider key from the keychain')
    .argument('<provider>')
    .action(
      act(context, async (providerArg: string) => {
        const provider = assertProvider(providerArg);
        const removed = await createKeyStore(context.home).delete(provider);
        emit(
          context,
          removed
            ? `Removed the ${PROVIDERS[provider].label} key from the keychain.`
            : `No ${PROVIDERS[provider].label} key was stored.`,
          { ok: true, provider, removed },
        );
      }),
    );

  const apps = program.command('apps').description('Local apps and their spndr_ tokens');
  apps
    .command('add')
    .description('Create an app and print its token once')
    .argument('<name>', 'lowercase name, for example cursor')
    .action(
      act(context, async (name: string) => {
        await withStore(context, async (store) => {
          const created = store.createApp(name);
          const config = ensureConfig(context.home);
          const bases = proxyBaseUrls(config.port);
          const human = [
            `Added app ${created.app.name}.`,
            '',
            'App token (shown once):',
            '',
            `  ${created.token}`,
            '',
            'Point the app at Spndr and use this token as the API key:',
            '',
            `  OPENAI_BASE_URL=${bases.openai}`,
            `  OPENAI_API_KEY=${created.token}`,
            '',
            'The token is stored as a hash. Spndr cannot show it again.',
          ].join('\n');
          emit(context, human, {
            ok: true,
            app: created.app.name,
            token: created.token,
            baseUrls: bases,
          });
        });
      }),
    );
  apps
    .command('list')
    .description('List apps, hints, and caps')
    .action(
      act(context, async () => {
        await withStore(context, async (store) => {
          const apps = store.listApps();
          const rows = apps.map((app) => [
            app.name,
            `${TOKEN_PREFIX}····${app.tokenHint}`,
            formatCap(app.dailyMicros),
            formatCap(app.monthlyMicros),
            app.createdAt,
          ]);
          const human =
            apps.length === 0
              ? 'No apps yet. Add one with: spndr apps add <name>'
              : table(['app', 'token', 'daily', 'monthly', 'created'], rows);
          emit(context, human, {
            ok: true,
            apps: apps.map((app) => ({
              name: app.name,
              tokenHint: `${TOKEN_PREFIX}····${app.tokenHint}`,
              dailyUsd: app.dailyMicros === null ? null : microsToUsd(app.dailyMicros),
              monthlyUsd: app.monthlyMicros === null ? null : microsToUsd(app.monthlyMicros),
              createdAt: app.createdAt,
            })),
          });
        });
      }),
    );
  apps
    .command('remove')
    .description('Delete an app token. Usage history is kept.')
    .argument('<name>')
    .action(
      act(context, async (name: string) => {
        await withStore(context, async (store) => {
          const removed = store.removeApp(name);
          if (!removed) fail(context, `No app named "${name}".`);
          emit(context, `Removed app ${name}. Its token no longer works.`, {
            ok: true,
            app: name,
            removed: true,
          });
        });
      }),
    );

  const caps = program.command('caps').description('Daily and monthly spend caps');
  caps
    .command('set')
    .description('Set a daily cap, a monthly cap, or both')
    .argument('<app>')
    .argument('[period]', 'daily or monthly')
    .argument('[amount]', 'dollars, for example 5 or 12.50')
    .option('--daily <usd>', 'daily cap in USD')
    .option('--monthly <usd>', 'monthly cap in USD')
    .action(
      act(
        context,
        async (
          app: string,
          period: string | undefined,
          amount: string | undefined,
          opts: { daily?: string; monthly?: string },
        ) => {
          const updates: Array<[CapPeriod, number]> = [];
          if (opts.daily !== undefined) updates.push(['daily', parseUsd(opts.daily)]);
          if (opts.monthly !== undefined) updates.push(['monthly', parseUsd(opts.monthly)]);
          if (period !== undefined || amount !== undefined) {
            if (updates.length > 0) {
              fail(
                context,
                'Use either `daily <amount>` or the --daily/--monthly flags, not both.',
              );
            }
            if (period !== 'daily' && period !== 'monthly') {
              fail(context, 'The period is daily or monthly.');
            }
            if (amount === undefined) fail(context, 'Missing the dollar amount.');
            updates.push([period, parseUsd(amount)]);
          }
          if (updates.length === 0) {
            fail(context, 'Set a cap with `spndr caps set <app> daily 5` or --daily / --monthly.');
          }
          await withStore(context, async (store) => {
            for (const [capPeriod, usd] of updates) store.setCap(app, capPeriod, usd);
            const saved = store.findAppByName(app);
            emit(
              context,
              updates
                .map(
                  ([capPeriod, usd]) =>
                    `Set the ${capPeriod} cap for ${app} to ${formatUsd(Math.round(usd * 1_000_000))}.`,
                )
                .join('\n'),
              {
                ok: true,
                app,
                dailyUsd:
                  saved?.dailyMicros === null || saved === null
                    ? null
                    : microsToUsd(saved.dailyMicros),
                monthlyUsd:
                  saved?.monthlyMicros === null || saved === null
                    ? null
                    : microsToUsd(saved.monthlyMicros),
              },
            );
          });
        },
      ),
    );
  caps
    .command('get')
    .description('Show the caps for one app')
    .argument('<app>')
    .action(
      act(context, async (app: string) => {
        await withStore(context, async (store) => {
          const saved = store.findAppByName(app);
          if (!saved) fail(context, `No app named "${app}".`);
          emit(
            context,
            `${app}: daily ${formatCap(saved.dailyMicros)}, monthly ${formatCap(saved.monthlyMicros)}`,
            {
              ok: true,
              app,
              dailyUsd: saved.dailyMicros === null ? null : microsToUsd(saved.dailyMicros),
              monthlyUsd: saved.monthlyMicros === null ? null : microsToUsd(saved.monthlyMicros),
            },
          );
        });
      }),
    );
  caps
    .command('clear')
    .description('Remove caps. With no flags, both periods are cleared.')
    .argument('<app>')
    .option('--daily', 'clear only the daily cap')
    .option('--monthly', 'clear only the monthly cap')
    .action(
      act(context, async (app: string, opts: { daily?: boolean; monthly?: boolean }) => {
        const periods: CapPeriod[] = !opts.daily && !opts.monthly ? ['daily', 'monthly'] : [];
        if (opts.daily) periods.push('daily');
        if (opts.monthly) periods.push('monthly');
        await withStore(context, async (store) => {
          store.clearCaps(app, periods);
          emit(context, `Cleared ${periods.join(' and ')} cap for ${app}.`, {
            ok: true,
            app,
            cleared: periods,
          });
        });
      }),
    );

  program
    .command('log')
    .description('Show the local usage log. Request and response text is never stored.')
    .option('--tail <n>', 'number of rows', '20')
    .option('--follow', 'keep printing new rows')
    .option('--app <name>')
    .option('--provider <provider>')
    .option('--status <status>', 'ok, error, or rejected')
    .option('--since <date>')
    .option('--until <date>')
    .option('--csv <file>', 'write CSV to a file, or - for stdout')
    .action(
      act(context, async function (this: Command) {
        const opts = this.opts<{
          tail: string;
          follow?: boolean;
          app?: string;
          provider?: string;
          status?: string;
          since?: string;
          until?: string;
          csv?: string;
        }>();
        if (opts.follow && (context.json || opts.csv)) {
          fail(context, 'Follow mode prints text. Omit --json and --csv.');
        }
        const filter = usageFilter(context, opts, parseTail(opts.tail));
        await withStore(context, async (store) => {
          const rows = store.listUsage({ ...filter, order: 'desc' }).reverse();
          if (opts.csv) {
            writeCsv(context, opts.csv, logCsv(rows), rows.length);
            return;
          }
          if (opts.follow) {
            await followLog(context, store, filter, rows);
            return;
          }
          const human =
            rows.length === 0 ? 'No usage yet.' : rows.map((row) => formatLogRow(row)).join('\n');
          emit(context, human, { ok: true, entries: rows.map(usageJson) });
        });
      }),
    );

  program
    .command('usage')
    .description('Summarize spend by app, provider, model, or day')
    .option('--by <group>', 'app, provider, model, or day', 'app')
    .option('--app <name>')
    .option('--provider <provider>')
    .option('--model <model>')
    .option('--since <date>')
    .option('--until <date>')
    .option('--csv <file>', 'write CSV to a file, or - for stdout')
    .action(
      act(context, async function (this: Command) {
        const opts = this.opts<{
          by: string;
          app?: string;
          provider?: string;
          model?: string;
          since?: string;
          until?: string;
          csv?: string;
        }>();
        const by = opts.by;
        if (by !== 'app' && by !== 'provider' && by !== 'model' && by !== 'day') {
          fail(context, '--by must be app, provider, model, or day.');
        }
        const filter = usageFilter(context, opts, 10_000);
        await withStore(context, async (store) => {
          const groups = store.summarize(by, { ...filter, excludeRejected: true });
          const total = sumGroups(groups);
          if (opts.csv) {
            const csv = toCsv([
              ['bucket', 'requests', 'input_tokens', 'output_tokens', 'cost_usd', 'cost_micros'],
              ...groups.map((group) => [
                group.bucket,
                String(group.requests),
                String(group.inputTokens),
                String(group.outputTokens),
                String(microsToUsd(group.costMicros)),
                String(group.costMicros),
              ]),
            ]);
            writeCsv(context, opts.csv, csv, groups.length);
            return;
          }
          const rows = groups.map((group) => [
            group.bucket,
            String(group.requests),
            String(group.inputTokens),
            String(group.outputTokens),
            formatUsd(group.costMicros),
          ]);
          const human =
            groups.length === 0
              ? `No spend yet for ${by}.`
              : `${table(['bucket', 'requests', 'input', 'output', 'cost'], rows)}\n${table(['bucket', 'requests', 'input', 'output', 'cost'], [[total.bucket, String(total.requests), String(total.inputTokens), String(total.outputTokens), formatUsd(total.costMicros)]])}`;
          emit(context, `Spend by ${by} (UTC)\n\n${human}`, {
            ok: true,
            by,
            groups: groups.map((group) => ({
              ...group,
              costUsd: microsToUsd(group.costMicros),
            })),
            total: { ...total, costUsd: microsToUsd(total.costMicros) },
          });
        });
      }),
    );

  return program;
}

function act<Args extends unknown[]>(
  context: Context,
  fn: (this: Command, ...args: Args) => Promise<void>,
): (this: Command, ...args: Args) => Promise<void> {
  return async function (this: Command, ...args: Args) {
    try {
      await fn.apply(this, args);
    } catch (error) {
      if (error instanceof ExitCode) throw error;
      if (error instanceof ZodError) {
        fail(context, error.issues.map((issue) => issue.message).join('; '));
      }
      fail(context, error instanceof Error ? error.message : 'Unknown error');
    }
  };
}

async function withStore(context: Context, fn: (store: Store) => Promise<void>): Promise<void> {
  const store = openStore(context.home);
  try {
    await fn(store);
  } finally {
    store.close();
  }
}

function usageFilter(
  context: Context,
  opts: {
    app?: string;
    provider?: string;
    model?: string;
    status?: string;
    since?: string;
    until?: string;
  },
  limit: number,
): UsageFilter {
  if (opts.provider) assertProvider(opts.provider);
  const status = parseStatus(context, opts.status);
  return {
    limit,
    ...(opts.app ? { app: opts.app } : {}),
    ...(opts.provider ? { provider: opts.provider } : {}),
    ...(opts.model ? { model: opts.model } : {}),
    ...(status ? { status } : {}),
    ...(opts.since ? { since: parseSince(opts.since) } : {}),
    ...(opts.until ? { until: parseUntil(opts.until) } : {}),
  };
}

function parseStatus(context: Context, status: string | undefined): UsageFilter['status'] {
  if (status === undefined) return undefined;
  if (status === 'ok' || status === 'error' || status === 'rejected') return status;
  fail(context, '--status must be ok, error, or rejected.');
}

function logCsv(rows: UsageRow[]): string {
  return toCsv([
    [
      'time',
      'app',
      'provider',
      'model',
      'input_tokens',
      'output_tokens',
      'cost_usd',
      'cost_micros',
      'cost_source',
      'status',
      'http_status',
      'request_id',
    ],
    ...rows.map((row) => [
      row.createdAt,
      row.appName,
      row.provider,
      row.model,
      String(row.inputTokens),
      String(row.outputTokens),
      String(microsToUsd(row.costMicros)),
      String(row.costMicros),
      row.costSource,
      row.status,
      String(row.httpStatus),
      row.requestId,
    ]),
  ]);
}

async function followLog(
  context: Context,
  store: Store,
  filter: UsageFilter,
  initial: UsageRow[],
): Promise<void> {
  for (const row of initial) context.write(`${formatLogRow(row)}\n`);
  let cursor = initial.at(-1)
    ? { createdAt: initial.at(-1)?.createdAt ?? '', id: initial.at(-1)?.id ?? '' }
    : null;
  const stop = new Promise<void>((resolve) => {
    process.once('SIGINT', () => resolve());
  });
  while (true) {
    const tick = new Promise<'tick'>((resolve) => setTimeout(() => resolve('tick'), 400));
    const winner = await Promise.race([stop.then(() => 'stop' as const), tick]);
    if (winner === 'stop') return;
    const fresh = store.listUsageAfter(filter, cursor);
    for (const row of fresh) {
      context.write(`${formatLogRow(row)}\n`);
      cursor = { createdAt: row.createdAt, id: row.id };
    }
  }
}

async function promptSecret(label: string): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new SpndrError('Pass --key, or run this in a terminal so the key is not echoed.');
  }
  process.stderr.write(label);
  return await new Promise((resolve, reject) => {
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let buffer = '';
    const cleanup = (): void => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
    };
    const onData = (chunk: string): void => {
      if (chunk === '\u0003') {
        cleanup();
        reject(new ExitCode(130));
        return;
      }
      if (chunk === '\r' || chunk === '\n' || chunk === '\u0004') {
        cleanup();
        process.stderr.write('\n');
        resolve(buffer);
        return;
      }
      if (chunk === '\u007f' || chunk === '\b') {
        buffer = buffer.slice(0, -1);
        return;
      }
      if (chunk.startsWith('\u001b')) return;
      buffer += chunk;
    };
    stdin.on('data', onData);
  });
}
