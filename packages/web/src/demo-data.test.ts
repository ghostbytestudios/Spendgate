import { describe, expect, it } from 'vitest';
import { demoResponse } from './demo-data';

describe('demo data', () => {
  it('contains no provider keys or app tokens', () => {
    const blob =
      JSON.stringify(demoResponse('/api/v1/keys', 'GET')) +
      JSON.stringify(demoResponse('/api/v1/apps', 'GET'));
    expect(blob).not.toMatch(/sk-|sk-ant-|spndr_[A-Za-z0-9_-]{8,}/);
    const keys = demoResponse('/api/v1/keys', 'GET') as { keys: Array<Record<string, unknown>> };
    expect(keys.keys.every((item) => !('hint' in item) && !('key' in item))).toBe(true);
  });
});
