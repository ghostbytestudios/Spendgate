import type { IncomingMessage, ServerResponse } from 'node:http';

const MAX_BODY_BYTES = 10 * 1024 * 1024;

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(payload);
}

export function errorBody(type: string, message: string, extra?: Record<string, unknown>): unknown {
  return { error: { type, message, ...extra } };
}

export async function readBody(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > limit) {
      const error = new Error(`Request body exceeds ${limit} bytes.`);
      error.name = 'PayloadTooLarge';
      throw error;
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

export function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

export function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.trim().toLowerCase();
  if (host === '127.0.0.1' || host === 'localhost' || host === '[::1]') return true;
  if (host.startsWith('127.0.0.1:')) return isPort(host.slice('127.0.0.1:'.length));
  if (host.startsWith('localhost:')) return isPort(host.slice('localhost:'.length));
  if (host.startsWith('[::1]:')) return isPort(host.slice('[::1]:'.length));
  return false;
}

function isPort(value: string): boolean {
  if (!/^\d+$/.test(value)) return false;
  const port = Number(value);
  return port >= 1 && port <= 65535;
}

export function hasRequestBody(method: string | undefined): boolean {
  return method !== 'GET' && method !== 'HEAD';
}
