import { describe, expect, it } from 'vitest';
import { assertDemoText, MAX_PNG_BYTES, shots } from './screenshots.mjs';

describe('readme screenshots', () => {
  it('covers the demo console at desktop width and one narrow width', () => {
    expect(shots.map((shot) => shot.file)).toEqual([
      'overview.png',
      'queue.png',
      'apps.png',
      'log.png',
      'overview-narrow.png',
    ]);
    for (const shot of shots) {
      expect(shot.route.startsWith('/')).toBe(true);
      expect(shot.route.includes('?')).toBe(false);
      expect(shot.heading.length).toBeGreaterThan(0);
      if (shot.file === 'overview-narrow.png') {
        expect(shot.width).toBeGreaterThanOrEqual(450);
        expect(shot.width).toBeLessThanOrEqual(860);
      } else expect(shot.width).toBe(1440);
    }
    expect(MAX_PNG_BYTES).toBe(400 * 1024);
  });

  it('rejects a page that shows a key or a full app token', () => {
    expect(() => assertDemoText('Token hint spndr_····demo. Daily 5.')).not.toThrow();
    expect(() => assertDemoText('OPENAI_API_KEY=sk-live-abcdefghijklmnop')).toThrow(/key or token/);
    expect(() => assertDemoText('spndr_abcdefghijklmnopqrstuvwxyz')).toThrow(/key or token/);
    expect(() => assertDemoText('csrf demo-csrf')).toThrow(/key or token/);
  });
});
