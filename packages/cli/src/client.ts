import fs from 'node:fs';
import { adminTokenFile, SpndrError, type UsageGroup, type UsageRow } from '@spndr/core';
import { isProcessAlive, readState } from './daemon-control.js';

export interface ApiUsageEntry {
  id: string;
  createdAt: string;
  app: string;
  provider: UsageRow['provider'];
  model: string;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
  costUsd: number;
  costSource: UsageRow['costSource'];
  status: UsageRow['status'];
  httpStatus: number;
  requestId: string;
}

export function entryToRow(entry: ApiUsageEntry): UsageRow {
  return {
    id: entry.id,
    appId: '',
    appName: entry.app,
    provider: entry.provider,
    model: entry.model,
    inputTokens: entry.inputTokens,
    outputTokens: entry.outputTokens,
    costMicros: entry.costMicros,
    costSource: entry.costSource,
    status: entry.status,
    httpStatus: entry.httpStatus,
    requestId: entry.requestId,
    createdAt: entry.createdAt,
  };
}

/** Every management command talks to the local daemon. Nothing here holds a provider key. */
export async function apiRequest(
  home: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Record<string, unknown>> {
  const state = readState(home);
  if (!state || !isProcessAlive(state.pid)) {
    throw new SpndrError('Spndr is not running. Start it with: spndr start');
  }
  const tokenFile = adminTokenFile(home);
  if (!fs.existsSync(tokenFile)) {
    throw new SpndrError('The daemon has no admin token yet. Start it with: spndr start');
  }
  const adminToken = fs.readFileSync(tokenFile, 'utf8').trim();
  const headers: Record<string, string> = { authorization: `Bearer ${adminToken}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${state.port}/api/v1${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'request failed';
    throw new SpndrError(`Could not reach the Spndr daemon on 127.0.0.1:${state.port}. ${detail}`);
  }
  const payload = (await response.json()) as { error?: { message?: string } };
  if (!response.ok) {
    throw new SpndrError(payload.error?.message ?? `The daemon returned ${response.status}.`);
  }
  return payload as Record<string, unknown>;
}

export async function apiLog(home: string, query: URLSearchParams): Promise<UsageRow[]> {
  const payload = await apiRequest(home, 'GET', `/log?${query.toString()}`);
  const entries = payload.entries;
  if (!Array.isArray(entries)) return [];
  return entries.map((entry) => entryToRow(entry as ApiUsageEntry));
}

export async function apiUsage(home: string, query: URLSearchParams): Promise<UsageGroup[]> {
  const payload = await apiRequest(home, 'GET', `/usage?${query.toString()}`);
  const groups = payload.groups;
  if (!Array.isArray(groups)) return [];
  return groups as UsageGroup[];
}
