// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { DEFAULT_SELECTORS, apiOrigin, normalizeSettings, originPattern,
  boardLink,
  fromStorage,
  isNotionUrl,
  normalizePageSettings,
  pageSettings,
  SETTINGS_KEY,
  STORAGE_KEYS,
  toStorage,
  TOKEN_KEY,
} from './config.js';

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

describe('storage layout (third audit, X1)', () => {
  const selectors = { root: '.m', recording: '.rec', line: '.l', title: '.t' };
  const settings = { apiBase: 'https://board.test', pushToken: 'push-token', selectors };

  it('stores the push token under its own key, apart from the settings', () => {
    expect(toStorage(settings)).toEqual({ settings: { apiBase: 'https://board.test', selectors }, pushToken: 'push-token' });
    expect([SETTINGS_KEY, TOKEN_KEY]).toEqual(['settings', 'pushToken']);
    expect(STORAGE_KEYS).toEqual(['settings', 'pushToken']);
  });

  it('reads back what it stored', () => {
    expect(fromStorage(toStorage(settings))).toEqual(settings);
  });

  it('still understands a token stored inside the settings, unless a separate one exists', () => {
    expect(fromStorage({ settings }).pushToken).toBe('push-token');
    expect(fromStorage({ settings, pushToken: ' newer ' }).pushToken).toBe('newer');
    expect(fromStorage({ settings, pushToken: '' }).pushToken).toBe('');
    expect(fromStorage({ settings, pushToken: 7 }).pushToken).toBe('push-token');
  });

  it('reads an empty or broken storage as the defaults', () => {
    for (const stored of [undefined, null, {}, { settings: 5 }, { pushToken: 't', settings: null }]) {
      expect(fromStorage(stored)).toMatchObject({ apiBase: '', selectors: DEFAULT_SELECTORS });
    }
    expect(fromStorage({ pushToken: 't' }).pushToken).toBe('t');
  });
});

describe('page settings (third audit, X1)', () => {
  const selectors = { root: '.m', recording: '.rec', line: '.l', title: '.t' };

  it('are the selectors and the board origin, and nothing else', () => {
    expect(pageSettings({ apiBase: 'https://board.test/x', pushToken: 'push-token', selectors })).toEqual({ selectors, boardOrigin: 'https://board.test' });
    expect(pageSettings({ apiBase: 'http://board.test', pushToken: 'push-token', selectors }).boardOrigin).toBe('');
  });

  it('are read tolerantly on the other side', () => {
    expect(normalizePageSettings({ selectors, boardOrigin: ' https://board.test ', pushToken: 'x' })).toEqual({ selectors, boardOrigin: 'https://board.test' });
    for (const raw of [undefined, null, 'x', {}, { selectors: 5, boardOrigin: 7 }]) {
      expect(normalizePageSettings(raw)).toEqual({ selectors: DEFAULT_SELECTORS, boardOrigin: '' });
    }
  });
});

describe('isNotionUrl', () => {
  it('accepts https pages of notion.so and notion.com and of their subdomains', () => {
    for (const url of ['https://www.notion.so/page', 'https://notion.so/', 'https://team.notion.com/x?y#z', 'https://notion.com', 'https://a.b.notion.so/']) {
      expect([url, isNotionUrl(url)]).toEqual([url, true]);
    }
  });

  it('refuses everything else', () => {
    const others: unknown[] = [
      'http://www.notion.so/page',
      'https://notion.so.evil.example/',
      'https://evilnotion.so/',
      'https://notion.sox/',
      'https://notion.company/',
      'https://xnotion.com/',
      'https://notionXso/',
      'https://www.notion.org/',
      'chrome-extension://abc/options.html',
      'notion.so',
      '',
      undefined,
      null,
      5,
      { href: 'https://www.notion.so/' },
      // Only a string is a URL here, whatever something else would read as.
      { toString: () => 'https://www.notion.so/' },
      ['https://www.notion.so/'],
    ];
    for (const url of others) expect([url, isNotionUrl(url)]).toEqual([url, false]);
  });
});

describe('boardLink (third audit, X2)', () => {
  const ORIGIN = 'https://board.test';

  it('keeps a URL on the configured board origin as it is', () => {
    expect(boardLink('https://board.test/#/m/m1/k', ORIGIN)).toBe('https://board.test/#/m/m1/k');
    expect(boardLink('http://localhost:8787/#/m/m1/k', 'http://localhost:8787')).toBe('http://localhost:8787/#/m/m1/k');
  });

  it('is empty for another origin, another scheme, and for what is not a URL', () => {
    const urls = ['https://evil.example/#/m/m1/k', 'http://board.test/x', 'https://board.test:444/x', 'javascript:alert(1)', 'data:text/html,x', '/#/m/m1/k', '', 7, null, undefined];
    for (const url of urls) expect([url, boardLink(url, ORIGIN)]).toEqual([url, '']);
    expect(boardLink('http://localhost:8787/x', 'http://localhost:9999')).toBe('');
    // Only a string is a link, whatever something else would read as.
    expect(boardLink({ toString: () => 'https://board.test/x' }, ORIGIN)).toBe('');
    expect(boardLink(['https://board.test/x'], ORIGIN)).toBe('');
  });

  it('is empty while no board origin is configured, even for a URL that has no acceptable origin either', () => {
    expect(boardLink('https://board.test/x', '')).toBe('');
    expect(boardLink('javascript:alert(1)', '')).toBe('');
    expect(boardLink('not a url', '')).toBe('');
  });
});
