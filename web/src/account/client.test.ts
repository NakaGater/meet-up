import { describe, expect, it } from 'vitest';
import { createAccountClient } from './client.js';
import type { FetchLike } from './client.js';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  credentials: string;
  body?: string;
}

/** A server that answers each request with the next of `answers` (status and body; a body of `Error` makes json() throw). */
function server(...answers: Array<[number, unknown]>): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  let at = 0;
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, ...init });
      const [status, body] = answers[at++] ?? [500, {}];
      if (body === 'offline') throw new TypeError('network');
      return {
        status,
        json: async () => {
          // A 204 has no body to read, as at a real server.
          if (body === 'garbage' || status === 204) throw new SyntaxError('bad json');
          return body;
        },
      };
    },
  };
}

const PAGE = { pageId: '0123456789abcdef0123456789abcdef'.replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5'), notionUrl: 'https://www.notion.so/0123', registeredBy: 'u1', createdAt: '2026-12-01T00:00:00.000Z' };
const ME = { account: { id: 'o', plan: 'free', role: 'owner' }, user: { id: 'u', name: '田中' }, notion: { connected: true } };

describe('the account client: requests', () => {
  it('reads without the header of a write, from this site with its cookie', async () => {
    const s = server([200, ME], [200, { pages: [] }], [200, { meetings: [] }]);
    const client = createAccountClient(s.fetch);
    await client.me();
    await client.watchedPages();
    await client.meetings();
    expect(s.calls).toEqual([
      { url: '/api/me', method: 'GET', headers: {}, credentials: 'same-origin' },
      { url: '/api/watched-pages', method: 'GET', headers: {}, credentials: 'same-origin' },
      { url: '/api/my/meetings', method: 'GET', headers: {}, credentials: 'same-origin' },
    ]);
  });
  it('sends the CSRF header with every write', async () => {
    const s = server([200, { pages: [PAGE] }], [200, { pages: [] }], [204, null], [204, null], [204, null]);
    const client = createAccountClient(s.fetch);
    await client.addPage('https://www.notion.so/x');
    await client.removePage(PAGE.pageId);
    expect(await client.signOut()).toEqual({ ok: true, data: null });
    expect(await client.disconnectNotion()).toEqual({ ok: true, data: null });
    expect(await client.deleteAccount()).toEqual({ ok: true, data: null });
    expect(s.calls.map((call) => [call.method, call.url, call.headers['X-Requested-With'], call.credentials])).toEqual([
      ['POST', '/api/watched-pages', 'meetup', 'same-origin'],
      ['DELETE', `/api/watched-pages/${PAGE.pageId}`, 'meetup', 'same-origin'],
      ['POST', '/api/session/sign-out', 'meetup', 'same-origin'],
      ['DELETE', '/api/connections/notion', 'meetup', 'same-origin'],
      ['DELETE', '/api/account', 'meetup', 'same-origin'],
    ]);
  });
  it('sends the page typed as JSON, as typed', async () => {
    const s = server([200, { pages: [] }]);
    await createAccountClient(s.fetch).addPage(' https://www.notion.so/x ');
    expect(s.calls[0]?.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(s.calls[0]?.body ?? '')).toEqual({ page: ' https://www.notion.so/x ' });
  });
  it('sends no body and no content type when there is nothing to send', async () => {
    const s = server([204, null]);
    await createAccountClient(s.fetch).signOut();
    expect(s.calls[0]).not.toHaveProperty('body');
    expect(s.calls[0]?.headers).not.toHaveProperty('Content-Type');
  });
  it('escapes the id of a page and the cursor it sends', async () => {
    const s = server([200, { pages: [] }], [200, { meetings: [] }]);
    const client = createAccountClient(s.fetch);
    await client.removePage('a/b?c');
    await client.meetings('x y&z=1');
    expect(s.calls.map((call) => call.url)).toEqual(['/api/watched-pages/a%2Fb%3Fc', '/api/my/meetings?cursor=x%20y%26z%3D1']);
  });
});

describe('the account client: answers', () => {
  it('reads who is signed in', async () => {
    expect(await createAccountClient(server([200, ME]).fetch).me()).toStrictEqual({ ok: true, data: { name: '田中', plan: 'free', notionConnected: true } });
  });
  it('reads the usage of the month with the limits the plan has', async () => {
    const me = async (usage: unknown) => {
      const result = await createAccountClient(server([200, { ...ME, account: { ...ME.account, usage } }]).fetch).me();
      return result.ok ? result.data.usage : 'refused';
    };
    const END = '2026-01-31T15:00:00.000Z';
    expect(await me({ usedSeconds: 120, meetingsUsed: 2, meetingsLimit: 5, periodEnd: END })).toStrictEqual({ usedSeconds: 120, meetingsUsed: 2, meetingsLimit: 5, periodEnd: END });
    expect(await me({ usedSeconds: 0, limitSeconds: 36_000, periodEnd: END, more: 'x' })).toStrictEqual({ usedSeconds: 0, limitSeconds: 36_000, periodEnd: END });
    expect(await me({ usedSeconds: 7, periodEnd: END })).toStrictEqual({ usedSeconds: 7, periodEnd: END });
    // A limit that is not a count is left out; the rest is shown.
    expect(await me({ usedSeconds: 7, limitSeconds: '10', meetingsUsed: -1, meetingsLimit: Number.NaN, periodEnd: END })).toStrictEqual({ usedSeconds: 7, periodEnd: END });
    expect(await me({ usedSeconds: 7, limitSeconds: null, meetingsUsed: null, meetingsLimit: '5', periodEnd: END })).toStrictEqual({ usedSeconds: 7, periodEnd: END });
    // Usage that cannot be read is no usage: who is signed in is shown all the same.
    for (const usage of [undefined, null, 'x', 7, [], { periodEnd: END }, { usedSeconds: '7', periodEnd: END }, { usedSeconds: -1, periodEnd: END }, { usedSeconds: 7 }, { usedSeconds: 7, periodEnd: 5 }]) {
      expect(await me(usage)).toBeUndefined();
    }
  });
  it('reads the pages, keeping what the screen shows', async () => {
    const result = await createAccountClient(server([200, { pages: [PAGE] }]).fetch).watchedPages();
    expect(result).toEqual({ ok: true, data: [{ pageId: PAGE.pageId, notionUrl: PAGE.notionUrl, createdAt: PAGE.createdAt }] });
  });
  it('reads meetings and the cursor of the next page', async () => {
    const meeting = { id: 'm1', title: '定例', state: 'live', createdAt: '2026-12-01T00:00:00.000Z', pageId: PAGE.pageId, notionUrl: PAGE.notionUrl };
    const more = await createAccountClient(server([200, { meetings: [meeting], next: 'c2' }]).fetch).meetings();
    expect(more).toEqual({ ok: true, data: { meetings: [{ id: 'm1', title: '定例', state: 'live', createdAt: meeting.createdAt, notionUrl: PAGE.notionUrl }], next: 'c2' } });
    const last = await createAccountClient(server([200, { meetings: [] }]).fetch).meetings();
    expect(last).toEqual({ ok: true, data: { meetings: [] } });
    const odd = await createAccountClient(server([200, { meetings: [], next: 5 }]).fetch).meetings();
    expect(odd).toEqual({ ok: true, data: { meetings: [] } });
  });
  it('reports a refusal with its status and the code the server named', async () => {
    expect(await createAccountClient(server([401, { error: 'unauthorized' }]).fetch).me()).toEqual({ ok: false, status: 401, code: 'unauthorized' });
    expect(await createAccountClient(server([409, { error: 'full', message: 'x' }]).fetch).addPage('p')).toEqual({ ok: false, status: 409, code: 'full' });
    expect(await createAccountClient(server([404, {}]).fetch).me()).toStrictEqual({ ok: false, status: 404, code: undefined });
    expect(await createAccountClient(server([401, { error: 'unauthorized' }]).fetch).meetings()).toEqual({ ok: false, status: 401, code: 'unauthorized' });
    expect(await createAccountClient(server([401, { error: 'unauthorized' }]).fetch).watchedPages()).toEqual({ ok: false, status: 401, code: 'unauthorized' });
    expect(await createAccountClient(server([503, 'garbage']).fetch).signOut()).toEqual({ ok: false, status: 503 });
    expect(await createAccountClient(server([500, { error: 7 }]).fetch).signOut()).toEqual({ ok: false, status: 500 });
    expect(await createAccountClient(server([500, null]).fetch).signOut()).toEqual({ ok: false, status: 500 });
  });
  it('does not take a different success status for success', async () => {
    expect(await createAccountClient(server([200, null]).fetch).signOut()).toEqual({ ok: false, status: 200 });
    expect(await createAccountClient(server([204, null]).fetch).me()).toEqual({ ok: false, status: 204 });
  });
  it('is "no usable answer" (status 0) without a connection, and for an answer of the wrong shape', async () => {
    const none = { ok: false, status: 0 };
    expect(await createAccountClient(server([200, 'offline']).fetch).me()).toEqual(none);
    expect(await createAccountClient(server([200, 'garbage']).fetch).me()).toEqual(none);
    for (const body of [null, 'x', {}, { user: { name: 'a' }, account: { plan: 'free' } }, { ...ME, user: { name: 7 } }, { ...ME, account: { plan: null } }, { ...ME, notion: { connected: 'yes' } }, { ...ME, notion: null }, { ...ME, user: null }, { ...ME, account: null }]) {
      expect(await createAccountClient(server([200, body]).fetch).me()).toEqual(none);
    }
    for (const body of [null, {}, { pages: {} }, { pages: [null] }, { pages: ['x'] }, { pages: [{ ...PAGE, pageId: 1 }] }, { pages: [{ ...PAGE, notionUrl: null }] }, { pages: [{ ...PAGE, createdAt: 1 }] }]) {
      expect(await createAccountClient(server([200, body]).fetch).watchedPages()).toEqual(none);
    }
    const meeting = { id: 'm1', title: 't', state: 'live', createdAt: 'c', notionUrl: 'u' };
    for (const body of [null, {}, { meetings: {} }, { meetings: [1] }, ...(['id', 'title', 'state', 'createdAt', 'notionUrl'] as const).map((field) => ({ meetings: [{ ...meeting, [field]: 1 }] }))]) {
      expect(await createAccountClient(server([200, body]).fetch).meetings()).toEqual(none);
    }
  });
});
