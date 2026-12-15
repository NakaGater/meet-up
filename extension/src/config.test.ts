// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { DEFAULT_SELECTORS, normalizeSettings, originPattern } from './config.js';

describe('normalizeSettings', () => {
  it.each([undefined, null, 'garbage', 42, {}, { selectors: 'x' }])('falls back to defaults for %j', (raw) => {
    expect(normalizeSettings(raw)).toEqual({ apiBase: '', adminKey: '', selectors: DEFAULT_SELECTORS });
  });

  it('keeps stored values, trimming whitespace and trailing slashes of the API base', () => {
    expect(
      normalizeSettings({
        apiBase: '  https://api.example.com/prod//  ',
        adminKey: ' secret ',
        selectors: { root: ' .root ', recording: ' .rec ', line: ' .line ', title: ' h1 ' },
      }),
    ).toEqual({
      apiBase: 'https://api.example.com/prod',
      adminKey: 'secret',
      selectors: { root: '.root', recording: '.rec', line: '.line', title: 'h1' },
    });
  });

  it('ignores non-string values', () => {
    expect(normalizeSettings({ apiBase: 1, adminKey: {}, selectors: { root: 1, recording: 2, line: 3, title: 4 } })).toEqual({
      apiBase: '',
      adminKey: '',
      selectors: DEFAULT_SELECTORS,
    });
  });

  it('allows empty root/title (whole page / tab title) but not empty recording/line selectors', () => {
    expect(normalizeSettings({ selectors: { root: '', recording: ' ', line: '', title: '' } }).selectors).toEqual({
      root: '',
      recording: DEFAULT_SELECTORS.recording,
      line: DEFAULT_SELECTORS.line,
      title: '',
    });
  });

  it('ships non-empty, syntactically valid default selectors', () => {
    for (const selector of Object.values(DEFAULT_SELECTORS)) {
      expect(selector).not.toBe('');
      expect(() => document.querySelector(selector)).not.toThrow();
    }
  });
});

describe('originPattern', () => {
  it('builds a host-permission pattern without port or path', () => {
    expect(originPattern('https://api.example.com/prod')).toBe('https://api.example.com/*');
    expect(originPattern('http://localhost:8787')).toBe('http://localhost/*');
  });

  it('returns an empty string for an invalid URL', () => {
    expect(originPattern('')).toBe('');
    expect(originPattern('not a url')).toBe('');
  });
});
