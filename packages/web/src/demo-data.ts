/** Fixture responses for the GitHub Pages demo. No real keys, tokens, or prompts. */

export function demoResponse(path: string, method: string): unknown {
  if (path.startsWith('/api/v1/session') && method === 'GET') {
    return { ok: true, csrfToken: 'demo-csrf' };
  }
  if (path.startsWith('/api/v1/status') || path.startsWith('/api/v1/health')) {
    return {
      ok: true,
      service: 'spndr',
      version: '0.1.0',
      apiVersion: 1,
      pricingVersion: 1,
      port: 8787,
      uptimeSeconds: 3600,
    };
  }
  if (path.startsWith('/api/v1/pricing')) {
    return { ok: true, version: 1, updated: '2026-11-30', source: 'demo' };
  }
  if (path.startsWith('/api/v1/keys')) {
    return {
      ok: true,
      keys: [
        { provider: 'openai', required: true, set: true },
        { provider: 'anthropic', required: true, set: false },
        { provider: 'openrouter', required: true, set: true },
        { provider: 'ollama', required: false, set: false },
      ],
    };
  }
  if (path.startsWith('/api/v1/apps')) {
    return {
      ok: true,
      apps: [
        {
          name: 'cursor',
          tokenHint: 'spndr_····demo',
          dailyUsd: 5,
          monthlyUsd: 40,
          createdAt: '2026-11-01T00:00:00.000Z',
        },
        {
          name: 'scripts',
          tokenHint: 'spndr_····demo',
          dailyUsd: 1,
          monthlyUsd: null,
          createdAt: '2026-11-12T00:00:00.000Z',
        },
      ],
    };
  }
  if (path.startsWith('/api/v1/approvals')) {
    return {
      ok: true,
      approvals: [
        {
          id: 'demo-approval',
          app: 'cursor',
          provider: 'openai',
          model: 'gpt-4o-mini',
          estimateUsd: 0.42,
          status: 'pending',
          createdAt: '2026-11-30T12:00:00.000Z',
          expiresAt: '2026-11-30T12:02:00.000Z',
        },
      ],
    };
  }
  if (path.startsWith('/api/v1/usage')) {
    const byDay = path.includes('by=day');
    return {
      ok: true,
      by: byDay ? 'day' : 'app',
      groups: byDay
        ? [
            {
              bucket: '2026-11-26',
              requests: 4,
              inputTokens: 800,
              outputTokens: 300,
              costMicros: 120000,
            },
            {
              bucket: '2026-11-27',
              requests: 9,
              inputTokens: 2100,
              outputTokens: 900,
              costMicros: 340000,
            },
            {
              bucket: '2026-11-28',
              requests: 6,
              inputTokens: 1500,
              outputTokens: 400,
              costMicros: 210000,
            },
            {
              bucket: '2026-11-29',
              requests: 11,
              inputTokens: 3200,
              outputTokens: 1100,
              costMicros: 480000,
            },
            {
              bucket: '2026-11-30',
              requests: 3,
              inputTokens: 600,
              outputTokens: 200,
              costMicros: 90000,
            },
          ]
        : [
            {
              bucket: 'cursor',
              requests: 28,
              inputTokens: 7000,
              outputTokens: 2500,
              costMicros: 980000,
            },
            {
              bucket: 'scripts',
              requests: 5,
              inputTokens: 1200,
              outputTokens: 400,
              costMicros: 260000,
            },
          ],
    };
  }
  if (path.startsWith('/api/v1/log')) {
    return {
      ok: true,
      entries: [
        {
          id: 'demo-1',
          createdAt: '2026-11-30T15:04:00.000Z',
          app: 'cursor',
          provider: 'openai',
          model: 'gpt-4o-mini',
          inputTokens: 120,
          outputTokens: 40,
          costMicros: 18000,
          costUsd: 0.018,
          costSource: 'usage',
          status: 'ok',
          httpStatus: 200,
          requestId: 'demo-req',
        },
      ],
    };
  }
  return { ok: true };
}
