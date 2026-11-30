import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDaemon, type DaemonHandle } from '@spndr/daemon';
import { MemoryKeyStore, openStore, type ProviderId } from '@spndr/core';
import {
  startMock,
  type CapturedRequest,
  type MockHandler,
  type MockResponse,
} from './mock-upstream.js';

export async function startFixture(options?: {
  holdFirst?: boolean;
  dailyUsd?: number;
  requestTimeoutMs?: number;
  streamTimeoutMs?: number;
  requestHardTimeoutMs?: number;
  streamHardTimeoutMs?: number;
  respond?: (request: CapturedRequest) => MockResponse | undefined;
  handle?: MockHandler;
}): Promise<{
  home: string;
  daemon: DaemonHandle;
  token: string;
  mock: Awaited<ReturnType<typeof startMock>>;
  close: () => Promise<void>;
}> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spndr-'));
  const mock = await startMock({
    holdFirst: options?.holdFirst,
    respond: options?.respond,
    handle: options?.handle,
  });
  const keystore = new MemoryKeyStore();
  await keystore.set('openai', 'sk-provider-test-key');
  await keystore.set('anthropic', 'sk-ant-provider-test');
  await keystore.set('openrouter', 'sk-or-provider-test-key');
  const upstreams = Object.fromEntries(
    (['openai', 'anthropic', 'openrouter', 'ollama'] as const).map((provider) => [
      provider,
      mock.url,
    ]),
  ) as Record<ProviderId, string>;
  const daemon = await createDaemon({
    home,
    port: 0,
    keystore,
    upstreams,
    ...(options?.requestTimeoutMs !== undefined
      ? { requestTimeoutMs: options.requestTimeoutMs }
      : {}),
    ...(options?.streamTimeoutMs !== undefined ? { streamTimeoutMs: options.streamTimeoutMs } : {}),
    ...(options?.requestHardTimeoutMs !== undefined
      ? { requestHardTimeoutMs: options.requestHardTimeoutMs }
      : {}),
    ...(options?.streamHardTimeoutMs !== undefined
      ? { streamHardTimeoutMs: options.streamHardTimeoutMs }
      : {}),
  });
  const store = openStore(home);
  const created = store.createApp('demo');
  if (options?.dailyUsd !== undefined) store.setCap('demo', 'daily', options.dailyUsd);
  store.close();
  return {
    home,
    daemon,
    token: created.token,
    mock,
    close: async () => {
      await daemon.close();
      await mock.close();
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

/** Call `/api/v1` with the daemon's admin token, the same way the CLI does. */
export function controlFetch(
  home: string,
  port: number,
  apiPath: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has('authorization')) {
    const token = fs.readFileSync(path.join(home, 'admin-token'), 'utf8').trim();
    headers.set('authorization', `Bearer ${token}`);
  }
  return fetch(`http://127.0.0.1:${port}/api/v1${apiPath}`, { ...init, headers });
}

export function postProxy(
  port: number,
  token: string,
  provider: string,
  path: string,
  body: unknown,
): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/${provider}${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}
