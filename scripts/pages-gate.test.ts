import { describe, expect, it } from 'vitest';
import { decidePagesDeploy } from './pages-gate.mjs';

describe('decidePagesDeploy', () => {
  it('skips the deploy when Pages is not enabled', () => {
    const decision = decidePagesDeploy(404, { message: 'Not Found' });
    expect(decision.deploy).toBe(false);
    expect(decision.fail).toBe(false);
    expect(decision.message).toMatch(/not enabled/i);
    expect(decision.message).toMatch(/GitHub Actions/);
  });

  it('deploys when the site uses the GitHub Actions source', () => {
    expect(decidePagesDeploy(200, { build_type: 'workflow' })).toEqual({
      deploy: true,
      fail: false,
      message: '',
    });
  });

  it('fails when Pages is on but the source is not GitHub Actions', () => {
    const decision = decidePagesDeploy(200, { build_type: 'legacy' });
    expect(decision.deploy).toBe(false);
    expect(decision.fail).toBe(true);
    expect(decision.message).toMatch(/GitHub Actions/);
    expect(decision.message).toMatch(/legacy/);
  });

  it('fails on any other Pages API status', () => {
    const decision = decidePagesDeploy(403, { message: 'Resource not accessible by integration' });
    expect(decision.fail).toBe(true);
    expect(decision.message).toMatch(/HTTP 403/);
  });
});
