import { describe, expect, it } from 'vitest';
import { routerBasename } from './basename';

describe('routerBasename', () => {
  it('strips the trailing slash Vite adds to a subdirectory base', () => {
    expect(routerBasename('/ui/')).toBe('/ui');
    expect(routerBasename('/Spendgate/')).toBe('/Spendgate');
  });

  it('leaves a base that already has no trailing slash', () => {
    expect(routerBasename('/Spendgate')).toBe('/Spendgate');
  });

  it('uses an empty basename at the site root', () => {
    expect(routerBasename('/')).toBe('');
    expect(routerBasename('')).toBe('');
  });

  it('reads import.meta.env.BASE_URL when called with no argument', () => {
    expect(routerBasename().endsWith('/')).toBe(false);
  });
});
