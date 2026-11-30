/**
 * `node:sqlite` works on Node 22, but Node still emits an ExperimentalWarning
 * the first time it is loaded. That warning is printed by `process.emit`
 * itself, so a `'warning'` listener does not hide it. Drop only that notice.
 * This module has to be imported before `node:sqlite`.
 */
const emit = process.emit.bind(process) as (event: string, ...args: unknown[]) => boolean;

process.emit = ((event: string, ...args: unknown[]): boolean => {
  const warning = args[0];
  if (
    event === 'warning' &&
    warning instanceof Error &&
    warning.name === 'ExperimentalWarning' &&
    warning.message.includes('SQLite')
  ) {
    return false;
  }
  return emit(event, ...args);
}) as typeof process.emit;
