import fs from 'node:fs';
import { daemonLogFile, ensureHome, redact } from '@spndr/core';

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  close(): void;
}

export function createLogger(home: string, options?: { stderr?: boolean }): Logger {
  ensureHome(home);
  const file = daemonLogFile(home);
  const fd = fs.openSync(file, 'a', 0o600);
  fs.chmodSync(file, 0o600);
  const stderr = options?.stderr === true;
  return {
    info(message) {
      write('info', message);
    },
    warn(message) {
      write('warn', message);
    },
    error(message) {
      write('error', message);
    },
    close() {
      fs.closeSync(fd);
    },
  };

  function write(level: string, message: string): void {
    const line = `${new Date().toISOString()} ${level} ${redact(message)}\n`;
    fs.writeSync(fd, line);
    if (stderr) process.stderr.write(line);
  }
}
