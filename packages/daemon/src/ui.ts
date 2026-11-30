import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

export function uiRoot(): string | null {
  const fromEnv = process.env.SPNDR_UI_DIR;
  const candidates = [
    fromEnv,
    fileURLToPath(new URL('../../web/dist', import.meta.url)),
    fileURLToPath(new URL('../../../web/dist', import.meta.url)),
  ].filter((value): value is string => Boolean(value));
  return candidates.find((candidate) => fs.existsSync(path.join(candidate, 'index.html'))) ?? null;
}

/** Serves the dashboard at /ui. Returns true when the request was for that path. */
export function serveUi(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  if (pathname !== '/ui' && !pathname.startsWith('/ui/')) return false;
  const root = uiRoot();
  if (!root) {
    res.writeHead(503, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end('The Spndr dashboard has not been built. Run pnpm --filter @spndr/web build.');
    return true;
  }
  const requested = pathname === '/ui' ? '/index.html' : pathname.slice('/ui'.length);
  const safe = safeFile(root, requested);
  const file =
    safe && fs.existsSync(safe) && fs.statSync(safe).isFile()
      ? safe
      : path.join(root, 'index.html');
  const body = fs.readFileSync(file);
  const ext = path.extname(file);
  res.writeHead(200, {
    'content-type': TYPES[ext] ?? 'application/octet-stream',
    'cache-control': ext === '.html' ? 'no-store' : 'public, max-age=3600',
    'referrer-policy': 'no-referrer',
    'permissions-policy': 'camera=(), microphone=(), geolocation=()',
    'x-content-type-options': 'nosniff',
  });
  if (req.method === 'HEAD') res.end();
  else res.end(body);
  return true;
}

function safeFile(root: string, requested: string): string | null {
  const normalized = path.normalize(requested).replace(/^(\.\.(\/|\\|$))+/, '');
  const file = path.join(root, normalized);
  const rootResolved = path.resolve(root);
  const fileResolved = path.resolve(file);
  if (!fileResolved.startsWith(rootResolved + path.sep) && fileResolved !== rootResolved)
    return null;
  return fileResolved;
}
