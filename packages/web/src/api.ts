import { demoResponse } from './demo-data';

let csrfToken = '';
let onUnauthorized: (() => void) | null = null;

const demo = import.meta.env.VITE_SPNDR_DEMO === 'true';

/** Called when a signed-in request comes back unpaired. Pairing itself is not this. */
export function setUnauthorizedHandler(handler: (() => void) | null): void {
  onUnauthorized = handler;
}

export function setCsrf(token: string): void {
  csrfToken = token;
}

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const method = init.method ?? 'GET';
  if (demo) return demoResponse(path, method) as T;
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
  if (csrfToken) headers.set('x-csrf-token', csrfToken);
  const response = await fetch(path, { ...init, method, headers, credentials: 'same-origin' });
  const payload = (await response.json()) as { error?: { message?: string } };
  if (!response.ok) {
    if (
      response.status === 401 &&
      path !== '/api/v1/session' &&
      !path.startsWith('/api/v1/session/pair')
    ) {
      onUnauthorized?.();
    }
    throw new ApiError(
      response.status,
      payload.error?.message ?? 'The daemon rejected the request.',
    );
  }
  return payload as T;
}
