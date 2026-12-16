// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { DEFAULT_SELECTORS, apiOrigin, normalizeSettings, originPattern } from './config.js';

describe('normalizeSettings', () => {
  it.each([undefined, null, 'garbage', 42, {}, { selectors: 'x' }])('falls back to defaults for %j', (raw) => {
    expect(normalizeSettings(raw)).toEqual({ apiBase: '', pushToken: '', selectors: DEFAULT_SELECTORS });
  });

  it('keeps stored values, trimming whitespace and trailing slashes of the API base', () => {
    expect(
      normalizeSettings({
        apiBase: '  https://api.example.com/prod//  ',
        pushToken: ' secret ',
        selectors: { root: ' .root ', recording: ' .rec ', line: ' .line ', title: ' h1 ' },
      }),
    ).toEqual({
      apiBase: 'https://api.example.com/prod',
      pushToken: 'secret',
      selectors: { root: '.root', recording: '.rec', line: '.line', title: 'h1' },
    });
  });

  it('ignores non-string values', () => {
    expect(normalizeSettings({ apiBase: 1, pushToken: {}, selectors: { root: 1, recording: 2, line: 3, title: 4 } })).toEqual({
      apiBase: '',
      pushToken: '',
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

describe('normalizeSettings: credentials', () => {
  it('never carries an admin key over from older settings', () => {
    const settings = normalizeSettings({ apiBase: 'https://b.test', adminKey: 'the-admin-key', pushToken: 'pt' });
    expect(settings).toEqual({ apiBase: 'https://b.test', pushToken: 'pt', selectors: DEFAULT_SELECTORS });
    expect(JSON.stringify(settings)).not.toContain('the-admin-key');
  });
});

describe('apiOrigin', () => {
  it('is the origin of an https URL, without path, query or trailing slash', () => {
    expect(apiOrigin('https://d123.cloudfront.net')).toBe('https://d123.cloudfront.net');
    expect(apiOrigin('https://board.example.com:8443/some/path?x=1#y')).toBe('https://board.example.com:8443');
  });

  it('accepts plain http only on the local machine', () => {
    expect(apiOrigin('http://localhost:8787')).toBe('http://localhost:8787');
    expect(apiOrigin('http://127.0.0.1:8787/')).toBe('http://127.0.0.1:8787');
    expect(apiOrigin('http://board.example.com')).toBe('');
    expect(apiOrigin('http://localhost.evil.example')).toBe('');
    expect(apiOrigin('http://evil.example/localhost')).toBe('');
  });

  it('refuses other schemes, even on the local machine, and things that are not URLs', () => {
    expect(apiOrigin('ftp://localhost/x')).toBe('');
    expect(apiOrigin('ws://localhost:8787')).toBe('');
    expect(apiOrigin('javascript:alert(1)')).toBe('');
    expect(apiOrigin('')).toBe('');
    expect(apiOrigin('not a url')).toBe('');
  });
});

describe('originPattern', () => {
  it('builds a host-permission pattern without port or path', () => {
    expect(originPattern('https://api.example.com/prod')).toBe('https://api.example.com/*');
    expect(originPattern('http://localhost:8787')).toBe('http://localhost/*');
  });

  it('returns an empty string for an invalid URL or an origin the token must not be sent to', () => {
    expect(originPattern('')).toBe('');
    expect(originPattern('not a url')).toBe('');
    expect(originPattern('http://board.example.com')).toBe('');
  });
});
