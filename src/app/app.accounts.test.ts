/**
 * What a signed-in person may do, through the app's public surface: sessions (how one begins, how long it
 * lasts, how it ends), the defence against requests another site makes a browser send, and the rule that
 * runs through all of it: a caller reaches what belongs to the account of their own session, and nothing
 * of any other account, whatever they put into a request.
 */
import { describe, expect, it } from 'vitest';
import { hashKey } from '../core/auth.js';
import { DEFAULT_ORG_ID, OrgNotConnectedError } from '../core/org.js';
import type { Meeting } from '../core/types.js';
import { meeting as fixtureMeeting } from '../core/fixture.test.helper.js';
import { notionPageUrl, PAGE_TAKEN } from './accounts.js';
import type { SessionCaller } from './accounts.js';
import { createApp } from './app.js';
import { CSRF_HEADER, CSRF_VALUE, MAX_WATCHED_PAGES, MY_MEETINGS_PAGE, ORG_PURGE_MEETINGS, SESSION_IDLE_SECONDS, SESSION_SECONDS } from './config.js';
import {
  ADMIN,
  BLOCK,
  PAGE,
  SITE,
  TOKEN_A,
  TOKEN_B,
  USER_A,
  USER_B,
  connectionWebhook,
  deleteForGood,
  deliver,
  endLive,
  expectAppError,
  keys,
  liveOf,
  pageId,
  reading,
  record,
  register,
  setup,
  signIn,
  twoPeople,
  userIdOf,
  writing,
} from './accounts.test.helper.js';
import type { Person, World } from './accounts.test.helper.js';

const PAGE_2 = pageId(2);
const DAY = 24 * 3600;

/** Every use case of a signed-in person: whether it changes something, and a call of it. */
const ROUTES: Array<{ name: string; write: boolean; call: (w: World, caller: SessionCaller) => Promise<unknown> }> = [
  { name: 'me', write: false, call: (w, caller) => w.app.me(caller) },
  { name: 'listWatchedPages', write: false, call: (w, caller) => w.app.listWatchedPages(caller) },
  { name: 'listMyMeetings', write: false, call: (w, caller) => w.app.listMyMeetings(caller) },
  { name: 'addWatchedPage', write: true, call: (w, caller) => w.app.addWatchedPage(caller, PAGE_2) },
  { name: 'removeWatchedPage', write: true, call: (w, caller) => w.app.removeWatchedPage(caller, PAGE) },
  { name: 'disconnectNotion', write: true, call: (w, caller) => w.app.disconnectNotion(caller) },
  { name: 'signOut', write: true, call: (w, caller) => w.app.signOut(caller) },
  { name: 'deleteAccount', write: true, call: (w, caller) => w.app.deleteAccount(caller) },
];
const WRITES = ROUTES.filter((route) => route.write);

/** Everything that is stored, anywhere: the config store (system-wide and of the two accounts), the tokens, the meetings. */
async function everything(w: World, people: Person[]): Promise<string> {
  const spaces = [await w.config.list(''), ...(await Promise.all(people.map((person) => w.config.forOrg(person.orgId).list(''))))];
  const tokens = [];
  for (const person of people) for (const kind of ['notion', 'notion-refresh'] as const) tokens.push(await w.orgTokens.get(person.orgId, person.userId, kind));
  w.orgTokens.reads.length = 0;
  const meetings = await Promise.all([...people.map((person) => person.orgId), DEFAULT_ORG_ID].map((orgId) => w.meetings.listMeetings(orgId, 100)));
  return JSON.stringify({ spaces, tokens, meetings, pending: await w.meetings.listPendingDeletions() });
}

describe('a session', () => {
  it('begins with a sign-in: an id of two random ids that only the browser holds; the server keeps its hash', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    // Two ids of the generator (192 bits each in production): at least 256 bits.
    expect(a.session).toBe('id-3id-4');
    expect(await w.config.get(`session:${hashKey(a.session)}`)).toBe(JSON.stringify({ orgId: a.orgId, userId: USER_A }));
    expect(JSON.stringify([...(await w.config.list('')), ...(await w.config.forOrg(a.orgId).list(''))])).not.toContain(a.session);
    expect((await w.app.me(a.read)).user.id).toBe(USER_A);
  });

  it('is a new one with every sign-in: the id a browser brought along is never adopted, and stops working (rotation)', async () => {
    const w = setup();
    const first = await signIn(w, USER_A, TOKEN_A);
    const second = await signIn(w, USER_A, TOKEN_A, { cookieSession: first.session });
    expect(second.session).not.toBe(first.session);
    await expectAppError(w.app.me(first.read), 'unauthorized');
    expect((await w.app.me(second.read)).user.id).toBe(USER_A);
    // Nothing of the old one is left, system-wide or in the account's list.
    const left = [...(await keys(w)), ...(await keys(w, first.orgId))].filter((key) => key.startsWith('session'));
    expect(left.sort()).toEqual([`session-seen:${hashKey(second.session)}`, `session:${hashKey(second.session)}`, `session:${hashKey(second.session)}`]);
  });

  it('cannot be fixed by an attacker: a session id planted in the browser before the sign-in is not the session afterwards', async () => {
    const w = setup();
    const planted = 'planted-by-an-attacker-0123456789';
    const victim = await signIn(w, USER_A, TOKEN_A, { cookieSession: planted });
    expect(victim.session).not.toBe(planted);
    await expectAppError(w.app.me(reading(planted)), 'unauthorized');
    expect((await keys(w)).filter((key) => key.includes(hashKey(planted)))).toEqual([]);
    // Nor does the attacker's OWN valid session, planted in the victim's browser, become the victim's:
    // it ends, and the victim gets a session of their own.
    const attacker = await signIn(w, USER_B, TOKEN_B);
    const again = await signIn(w, USER_A, TOKEN_A, { cookieSession: attacker.session });
    await expectAppError(w.app.me(attacker.read), 'unauthorized');
    expect((await w.app.me(again.read)).user.id).toBe(USER_A);
    expect(await keys(w, attacker.orgId)).toEqual([`member:${USER_B}`]);
  });

  it('a sign-in in another browser leaves the session of this one alone', async () => {
    const w = setup();
    const laptop = await signIn(w, USER_A, TOKEN_A);
    const phone = await signIn(w, USER_A, TOKEN_A);
    expect((await w.app.me(laptop.read)).user.id).toBe(USER_A);
    expect((await w.app.me(phone.read)).user.id).toBe(USER_A);
  });

  it('lasts 30 days from the sign-in however much it is used, and not a second longer', async () => {
    expect([SESSION_SECONDS, SESSION_IDLE_SECONDS]).toEqual([30 * DAY, 7 * DAY]);
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    for (let day = 5; day < 30; day += 5) {
      w.clock.advance(5 * DAY);
      await w.app.me(a.read);
    }
    w.clock.advance(5 * DAY - 1);
    expect((await w.app.me(a.read)).user.id).toBe(USER_A);
    w.clock.advance(1);
    await expectAppError(w.app.me(a.read), 'unauthorized');
    await expectAppError(w.app.listWatchedPages(a.read), 'unauthorized');
  });

  it('ends after 7 days without use; every use, of any route, starts the 7 days again', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    w.clock.advance(7 * DAY - 1);
    await w.app.listMyMeetings(a.read);
    w.clock.advance(7 * DAY - 1);
    expect((await w.app.me(a.read)).user.id).toBe(USER_A);
    w.clock.advance(7 * DAY);
    await expectAppError(w.app.me(a.read), 'unauthorized');
    // Idle from the very sign-in:
    const b = await signIn(w, USER_B, TOKEN_B);
    w.clock.advance(7 * DAY);
    await expectAppError(w.app.me(b.read), 'unauthorized');
  });

  it('a request refused for its session does not keep that session, or any other, alive', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    w.clock.advance(7 * DAY - 1);
    await expectAppError(w.app.me(reading(`${a.session}x`)), 'unauthorized');
    await expectAppError(w.app.addWatchedPage({ ...a.write, origin: 'https://evil.example' }, PAGE), 'forbidden');
    w.clock.advance(1);
    await expectAppError(w.app.me(a.read), 'unauthorized');
  });

  it.each([
    ['no cookie', () => undefined],
    ['an empty cookie', () => ''],
    ['a made-up id', () => 'id-3id-5'],
    ['the id with something added', (a: Person) => `${a.session}0`],
    ['only the first half of the id', () => 'id-3'],
    ['the stored hash instead of the id', (a: Person) => hashKey(a.session)],
    ['the name of the row', (a: Person) => `session:${hashKey(a.session)}`],
  ])('is not what %s is: unauthorized on every route, and nothing changes', async (_what, credential) => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    await register(w, a);
    const before = await everything(w, [a]);
    for (const route of ROUTES.filter((candidate) => candidate.name !== 'signOut')) {
      await expectAppError(route.call(w, writing(credential(a))), 'unauthorized');
    }
    expect(await everything(w, [a])).toBe(before);
  });

  it('counts only while the mark of its last use is there, and while its user is a member of its account', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    const b = await signIn(w, USER_B, TOKEN_B);
    await w.config.delete(`session-seen:${hashKey(a.session)}`);
    await expectAppError(w.app.me(a.read), 'unauthorized');
    // Being refused writes no mark: the session stays over.
    await expectAppError(w.app.me(a.read), 'unauthorized');
    await w.config.forOrg(b.orgId).delete(`member:${USER_B}`);
    await expectAppError(w.app.me(b.read), 'unauthorized');
    expect(await w.config.get(`session-seen:${hashKey(b.session)}`)).toBe(w.clock.now());
    w.clock.advance(60);
    await expectAppError(w.app.me(b.read), 'unauthorized');
    expect(await w.config.get(`session-seen:${hashKey(b.session)}`)).not.toBe(w.clock.now());
  });

  it('signing out ends it on the server: the cookie is worth nothing afterwards, and other sessions go on', async () => {
    const w = setup();
    const laptop = await signIn(w, USER_A, TOKEN_A);
    const phone = await signIn(w, USER_A, TOKEN_A);
    const b = await signIn(w, USER_B, TOKEN_B);
    await w.app.signOut(laptop.write);
    for (const route of ROUTES.filter((candidate) => candidate.name !== 'signOut')) await expectAppError(route.call(w, laptop.write), 'unauthorized');
    expect([...(await keys(w)), ...(await keys(w, laptop.orgId))].filter((key) => key.includes(hashKey(laptop.session)))).toEqual([]);
    expect((await w.app.me(phone.read)).user.id).toBe(USER_A);
    expect((await w.app.me(b.read)).user.id).toBe(USER_B);
    // Signing out again, with a cookie that is no session, or without one, is fine: there is nothing left to end.
    await w.app.signOut(laptop.write);
    await w.app.signOut(writing('never-a-session'));
    await w.app.signOut(writing(undefined));
    expect((await w.app.me(phone.read)).user.id).toBe(USER_A);
    // The connection is the person's, not the session's: it stays.
    expect(await w.orgTokens.get(laptop.orgId, USER_A, 'notion')).toBe(TOKEN_A);
  });

  it('signing out ends a session that is over for another reason as well (its rows do not linger)', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.config.delete(`session-seen:${hashKey(a.session)}`);
    await w.app.signOut(a.write);
    expect([...(await keys(w)), ...(await keys(w, a.orgId))].filter((key) => key.startsWith('session'))).toEqual([]);
  });

  it('signing out fails as it failed when the store does: an error that is no refusal is not swallowed', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    const get = w.config.get.bind(w.config);
    w.config.get = async (key) => {
      if (key.startsWith('session:')) throw new Error('store down');
      return get(key);
    };
    await expect(w.app.signOut(a.write)).rejects.toThrow('store down');
  });
});

describe('requests that change something must come from a page of this site (CSRF)', () => {
  it('names the header a page has to send', () => {
    expect([CSRF_HEADER, CSRF_VALUE]).toEqual(['x-requested-with', 'meetup']);
  });

  const FORGED: Array<[string, (session: string) => SessionCaller]> = [
    ['without the header (a form another site submits)', (session) => ({ session, origin: SITE, requestedWith: undefined })],
    ['with another value in the header', (session) => ({ session, origin: SITE, requestedWith: 'XMLHttpRequest' })],
    ['with the value in other letters', (session) => ({ session, origin: SITE, requestedWith: 'Meetup' })],
    ['with an empty header', (session) => ({ session, origin: SITE, requestedWith: '' })],
    ['without an Origin', (session) => ({ session, origin: undefined, requestedWith: 'meetup' })],
    ['with the Origin of another site', (session) => ({ session, origin: 'https://evil.example', requestedWith: 'meetup' })],
    ['with an Origin that only begins like the site', (session) => ({ session, origin: `${SITE}.evil.example`, requestedWith: 'meetup' })],
    ['with the site over plain HTTP as its Origin', (session) => ({ session, origin: SITE.replace('https:', 'http:'), requestedWith: 'meetup' })],
    ['with the site and a slash as its Origin', (session) => ({ session, origin: `${SITE}/`, requestedWith: 'meetup' })],
    ['with an opaque Origin (a sandboxed frame)', (session) => ({ session, origin: 'null', requestedWith: 'meetup' })],
    ['with an empty Origin', (session) => ({ session, origin: '', requestedWith: 'meetup' })],
    ['with neither', (session) => ({ session, origin: undefined, requestedWith: undefined })],
  ];

  it.each(FORGED)('refuses every one of them %s: forbidden, with a valid session, and nothing changes', async (_how, forge) => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    await register(w, a);
    a.notion.sharePage(PAGE_2);
    const before = await everything(w, [a]);
    for (const route of WRITES) await expectAppError(route.call(w, forge(a.session)), 'forbidden');
    expect(await everything(w, [a])).toBe(before);
    expect((await w.app.me(a.read)).notion.connected).toBe(true);
  });

  it('refuses them before it looks at the session: whoever sends a forged request learns nothing of a session', async () => {
    const w = setup();
    await signIn(w, USER_A, TOKEN_A);
    const reads: string[] = [];
    const get = w.config.get.bind(w.config);
    w.config.get = async (key) => (reads.push(key), get(key));
    for (const route of WRITES) await expectAppError(route.call(w, { session: 'not-a-session', origin: 'https://evil.example', requestedWith: 'meetup' }), 'forbidden');
    expect(reads).toEqual([]);
  });

  it('lets every one of them through with the header and the Origin of the site; reading needs neither', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    a.notion.sharePage(PAGE);
    a.notion.sharePage(PAGE_2);
    await w.app.addWatchedPage(a.write, PAGE);
    for (const route of ROUTES.filter((candidate) => !candidate.write)) await route.call(w, a.read);
    for (const route of WRITES.filter((candidate) => candidate.name !== 'signOut')) {
      const again = await signIn(w, USER_A, TOKEN_A);
      await route.call(w, again.write);
    }
  });

  it('accepts no Origin at all where the site has no address: an empty Origin is not "the site"', async () => {
    const w = setup({ publicBaseUrl: '' });
    const { state } = await w.app.startNotionInstall();
    w.oauth.grants.set('c', { accessToken: TOKEN_A, workspaceId: pageId(77), userId: USER_A });
    const { session } = await w.app.completeNotionInstall({ state, cookieState: state, code: 'c' });
    expect((await w.app.me(reading(session))).user.id).toBe(USER_A);
    for (const route of WRITES) await expectAppError(route.call(w, { session, origin: '', requestedWith: 'meetup' }), 'forbidden');
  });
});

describe('without the public Notion connection there are no accounts', () => {
  it('every route of a signed-in person is not_found, also for a session that exists and a request that is forged', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    const off = createApp({ ...w, notionOAuth: undefined }, w.appConfig);
    const before = await everything(w, [a]);
    for (const route of ROUTES) {
      await expectAppError(route.call({ ...w, app: off }, a.write), 'not_found');
      await expectAppError(route.call({ ...w, app: off }, reading(undefined)), 'not_found');
    }
    expect(await everything(w, [a])).toBe(before);
  });
});

describe('me', () => {
  it('says who is signed in, to which account, on which plan, and whether their Notion connection is there', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A, { userName: 'Ann Example' });
    expect(await w.app.me(a.read)).toEqual({
      account: { id: a.orgId, plan: 'free', role: 'owner', usage: { usedSeconds: 0, meetingsUsed: 0, meetingsLimit: 5, periodEnd: '2026-01-31T15:00:00.000Z' } },
      user: { id: USER_A, name: 'Ann Example' },
      notion: { connected: true },
    });
    await w.app.disconnectNotion(a.write);
    expect((await w.app.me(a.read)).notion).toEqual({ connected: false });
  });
});

describe('watched pages', () => {
  it('registers a page the caller\'s connection can read, however it is named, and lists it with who registered it and when', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    a.notion.sharePage(PAGE);
    a.notion.sharePage(PAGE_2);
    const hex = PAGE.replaceAll('-', '');
    const first = await w.app.addWatchedPage(a.write, `https://www.notion.so/acme/Weekly-sync-${hex}?pvs=4`);
    const at = w.clock.now();
    expect(first).toEqual({ pages: [{ pageId: PAGE, notionUrl: `https://www.notion.so/${hex}`, readerId: USER_A, readerName: '', needsReader: false, createdAt: at }] });
    expect(notionPageUrl(PAGE)).toBe(`https://www.notion.so/${hex}`);
    w.clock.advance(60);
    const second = await w.app.addWatchedPage(a.write, PAGE_2.replaceAll('-', '').toUpperCase());
    // Sorted by page id.
    expect(second.pages.map((page) => [page.pageId, page.createdAt])).toEqual([[PAGE_2, w.clock.now()], [PAGE, at]]);
    expect(await w.app.listWatchedPages(a.read)).toEqual(second);
    // What is stored: the entry in the account, the claim system-wide, and the account on the sweep's list.
    expect(await w.config.forOrg(a.orgId).get(`watch:notion:${PAGE}`)).toBe(JSON.stringify({ userId: USER_A, createdAt: at }));
    expect(await w.config.get(`claim:notion:${PAGE}`)).toBe(JSON.stringify({ orgId: a.orgId, userId: USER_A }));
    expect(await w.config.get(`watchers:notion:${a.orgId}`)).toBe(w.clock.now());
    // The page was looked at with the caller's own connection: one request each.
    // (The titles of the three lists answered: 1 page, 2, and 2.)
    expect(w.calls(a.notion)).toEqual({ canReadPage: 2, pageTitle: 5 });
    expect(w.calls(w.notion)).toEqual({});
  });

  it('registering a page the account watches already changes nothing, and asks Notion nothing', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    await register(w, a);
    const before = await everything(w, [a]);
    expect(await w.app.addWatchedPage(a.write, PAGE)).toEqual(await w.app.listWatchedPages(a.read));
    expect(await everything(w, [a])).toBe(before);
    expect(w.calls(a.notion)).toEqual({ canReadPage: 1, pageTitle: 3 });
  });

  it.each(['', 'weekly', 'page-1', `${pageId(1)}x`, pageId(1).slice(1), '../../watch', 7, null, undefined, { id: pageId(1) }, [pageId(1)]])(
    'refuses %j, which names no page: invalid, and nothing is asked of Notion or stored',
    async (page) => {
      const w = setup();
      const a = await signIn(w, USER_A, TOKEN_A);
      const before = await keys(w);
      await expectAppError(w.app.addWatchedPage(a.write, page), 'invalid');
      expect(await keys(w)).toEqual(before);
      expect(w.calls(a.notion)).toEqual({});
    },
  );

  it('refuses a page the caller\'s own connection cannot read: not_found, nothing stored, nothing claimed, whoever else can read it', async () => {
    const w = setup();
    const { a, b } = await twoPeople(w);
    // B can see the page, and so can the deployment's own integration. A cannot.
    b.notion.sharePage(PAGE);
    record(w.notion);
    const before = await everything(w, [a, b]);
    await expectAppError(w.app.addWatchedPage(a.write, PAGE), 'not_found');
    expect(await everything(w, [a, b])).toBe(before);
    expect(w.calls(a.notion)).toEqual({ canReadPage: 1 });
    expect(w.calls(b.notion)).toEqual({});
    expect(w.calls(w.notion)).toEqual({});
    // Nobody claimed it: B, who can read it, registers it.
    expect((await w.app.addWatchedPage(b.write, PAGE)).pages).toHaveLength(1);
  });

  it('answers the same for a page that does not exist as for one somebody else watches but the caller cannot read: nothing is learnt about a page one cannot see', async () => {
    const w = setup();
    const { a, b } = await twoPeople(w);
    await register(w, b);
    const watched = await expectAppError(w.app.addWatchedPage(a.write, PAGE), 'not_found');
    const missing = await expectAppError(w.app.addWatchedPage(a.write, pageId(404)), 'not_found');
    expect([watched.code, watched.message]).toEqual([missing.code, missing.message]);
  });

  it('refuses a caller who has no connection: not_found, with no request to anybody\'s Notion', async () => {
    const w = setup();
    const { a, b } = await twoPeople(w);
    a.notion.sharePage(PAGE);
    b.notion.sharePage(PAGE);
    await w.app.disconnectNotion(a.write);
    w.fromNowOn();
    await expectAppError(w.app.addWatchedPage(a.write, PAGE), 'not_found');
    expect(w.calls(a.notion)).toEqual({});
    expect(w.calls(b.notion)).toEqual({});
    expect(w.orgTokens.reads).toEqual([{ orgId: a.orgId, userId: USER_A, provider: 'notion' }]);
    expect(await w.config.get(`claim:notion:${PAGE}`)).toBeUndefined();
  });

  it('is busy when Notion cannot be asked: nothing is stored, and the log names the kind of failure only', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    a.notion.sharePage(PAGE);
    w.fromNowOn();
    a.notion.failures.canReadPage = Object.assign(new Error(`429 for ${TOKEN_A} on ${PAGE}`), { name: 'NotionHttpError' });
    await expectAppError(w.app.addWatchedPage(a.write, PAGE), 'busy');
    a.notion.failures.canReadPage = 'not an error' as unknown as Error;
    await expectAppError(w.app.addWatchedPage(a.write, PAGE), 'busy');
    expect(w.log.entries).toEqual([
      { level: 'warn', message: 'asking notion for a page failed', data: { orgId: a.orgId, error: 'NotionHttpError' } },
      { level: 'warn', message: 'asking notion for a page failed', data: { orgId: a.orgId, error: 'unknown' } },
    ]);
    expect((await w.app.listWatchedPages(a.read)).pages).toEqual([]);
    expect(await w.config.get(`claim:notion:${PAGE}`)).toBeUndefined();
    delete a.notion.failures.canReadPage;
    expect((await w.app.addWatchedPage(a.write, PAGE)).pages).toHaveLength(1);
  });

  it('holds at most 20 pages per account, and another account its own 20', async () => {
    expect(MAX_WATCHED_PAGES).toBe(20);
    const w = setup();
    const { a, b } = await twoPeople(w);
    for (let n = 1; n <= 20; n += 1) await register(w, a, pageId(n));
    a.notion.sharePage(pageId(21));
    w.fromNowOn();
    await expectAppError(w.app.addWatchedPage(a.write, pageId(21)), 'full');
    // Refused before Notion is asked, and nothing of the page is kept.
    expect(w.calls(a.notion)).toEqual({});
    expect((await w.app.listWatchedPages(a.read)).pages).toHaveLength(20);
    expect(await w.config.get(`claim:notion:${pageId(21)}`)).toBeUndefined();
    // A page that is among the 20 already is not "one more".
    expect((await w.app.addWatchedPage(a.write, pageId(20))).pages).toHaveLength(20);
    await register(w, b, pageId(21));
    expect((await w.app.listWatchedPages(b.read)).pages).toHaveLength(1);
    // With room again, the page is taken.
    await w.app.removeWatchedPage(a.write, pageId(1));
    await expectAppError(w.app.addWatchedPage(a.write, pageId(21)), 'conflict');
    expect((await w.app.addWatchedPage(a.write, pageId(1))).pages).toHaveLength(20);
  });

  it('holds at most 20 also when two pages are registered at the same moment: none is kept, listed or claimed beyond the cap', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    for (let n = 1; n <= 19; n += 1) await register(w, a, pageId(n));
    for (const n of [20, 21]) a.notion.sharePage(pageId(n));
    const results = await Promise.allSettled([w.app.addWatchedPage(a.write, pageId(20)), w.app.addWatchedPage(a.write, pageId(21))]);
    const listed = (await w.app.listWatchedPages(a.read)).pages.map((page) => page.pageId);
    expect(listed.length).toBeLessThanOrEqual(20);
    for (const result of results) if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'full' });
    // Whatever was refused left neither an entry nor a claim behind.
    for (const n of [20, 21]) expect((await w.config.get(`claim:notion:${pageId(n)}`)) !== undefined).toBe(listed.includes(pageId(n)));
    // And the account can still fill up to exactly 20.
    for (const n of [20, 21]) if (listed.length < 20 && !listed.includes(pageId(n))) listed.push(...(await w.app.addWatchedPage(a.write, pageId(n))).pages.slice(-1).map((page) => page.pageId));
    expect((await w.app.listWatchedPages(a.read)).pages).toHaveLength(20);
  });

  it('removing a page takes it off the list and frees it, however it is named; another account can register it then', async () => {
    const w = setup();
    const { a, b } = await twoPeople(w);
    await register(w, a);
    await register(w, a, PAGE_2);
    b.notion.sharePage(PAGE);
    expect((await w.app.removeWatchedPage(a.write, PAGE.replaceAll('-', '').toUpperCase())).pages.map((page) => page.pageId)).toEqual([PAGE_2]);
    expect(await w.config.get(`claim:notion:${PAGE}`)).toBeUndefined();
    expect(await w.config.get(`claim:notion:${PAGE_2}`)).toBe(JSON.stringify({ orgId: a.orgId, userId: USER_A }));
    expect((await w.app.addWatchedPage(b.write, PAGE)).pages.map((page) => page.readerId)).toEqual([USER_B]);
    // Removed once: a second time it is not one of the account's pages any more.
    await expectAppError(w.app.removeWatchedPage(a.write, PAGE), 'not_found');
    expect(await w.config.get(`claim:notion:${PAGE}`)).toBe(JSON.stringify({ orgId: b.orgId, userId: USER_B }));
  });
});

describe('a page is watched by one account at a time', () => {
  it('refuses a second account that can read the page too, with a message that says nothing of who watches it', async () => {
    const w = setup();
    const { a, b } = await twoPeople(w);
    await register(w, a);
    b.notion.sharePage(PAGE);
    const before = await everything(w, [a, b]);
    const refused = await expectAppError(w.app.addWatchedPage(b.write, PAGE), 'conflict');
    expect(refused.message).toBe('this page cannot be registered');
    expect(refused.message).toBe(PAGE_TAKEN);
    for (const telling of [a.orgId, USER_A, 'org_', 'Ann']) expect(JSON.stringify({ ...refused, message: refused.message })).not.toContain(telling);
    expect(await everything(w, [a, b])).toBe(before);
    expect((await w.app.listWatchedPages(b.read)).pages).toEqual([]);
    expect(w.log.entries.filter((entry) => entry.level !== 'info')).toEqual([]);
  });

  it('lets exactly one of two accounts that register the page at the same moment have it; the other learns only that it cannot', async () => {
    for (let round = 0; round < 5; round += 1) {
      const w = setup();
      const people = await Promise.all([1, 2, 3].map((n) => signIn(w, userIdOf(n), `ntn_RACER-${n}`)));
      for (const person of people) person.notion.sharePage(PAGE);
      const results = await Promise.allSettled(people.map((person) => w.app.addWatchedPage(person.write, PAGE)));
      const won = results.flatMap((result, index) => (result.status === 'fulfilled' ? [people[index] as Person] : []));
      expect(won).toHaveLength(1);
      const [winner] = won as [Person];
      expect(await w.config.get(`claim:notion:${PAGE}`)).toBe(JSON.stringify({ orgId: winner.orgId, userId: winner.userId }));
      for (const [index, result] of results.entries()) {
        const person = people[index] as Person;
        const listed = (await w.app.listWatchedPages(person.read)).pages.map((page) => page.pageId);
        expect(listed).toEqual(person === winner ? [PAGE] : []);
        if (result.status === 'fulfilled') continue;
        expect(result.reason).toMatchObject({ code: 'conflict', message: PAGE_TAKEN });
        expect(JSON.stringify({ ...result.reason, message: result.reason.message })).not.toContain(winner.orgId);
        expect(await keys(w, person.orgId)).not.toContain(`watch:notion:${PAGE}`);
      }
    }
  });

  it('repairs what a crash between two writes left behind: an entry without its claim is claimed again by its account, or given up to the account that holds the claim', async () => {
    const w = setup();
    const { a, b } = await twoPeople(w);
    await register(w, a);
    b.notion.sharePage(PAGE);
    // The claim is gone, the entry is not.
    await w.config.delete(`claim:notion:${PAGE}`);
    expect((await w.app.addWatchedPage(a.write, PAGE)).pages).toHaveLength(1);
    expect(await w.config.get(`claim:notion:${PAGE}`)).toBe(JSON.stringify({ orgId: a.orgId, userId: USER_A }));
    // The claim is another account's by now: registering again is refused, and the stale entry goes.
    await w.config.set(`claim:notion:${PAGE}`, JSON.stringify({ orgId: b.orgId, userId: USER_B }));
    await expectAppError(w.app.addWatchedPage(a.write, PAGE), 'conflict');
    expect((await w.app.listWatchedPages(a.read)).pages).toEqual([]);
    expect(await w.config.get(`claim:notion:${PAGE}`)).toBe(JSON.stringify({ orgId: b.orgId, userId: USER_B }));
    // The other way round: a claim without its entry is the account's own, and registering completes it.
    expect((await w.app.addWatchedPage(b.write, PAGE)).pages.map((page) => page.pageId)).toEqual([PAGE]);
    // Removing an entry that has no claim at all removes the entry, and that is all.
    await w.config.forOrg(a.orgId).set(`watch:notion:${PAGE_2}`, JSON.stringify({ userId: USER_A, createdAt: w.clock.now() }));
    expect((await w.app.removeWatchedPage(a.write, PAGE_2)).pages).toEqual([]);
    expect(await w.config.get(`claim:notion:${PAGE_2}`)).toBeUndefined();
    // Removing an entry whose claim is somebody else's leaves that claim alone.
    await w.config.forOrg(a.orgId).set(`watch:notion:${PAGE}`, JSON.stringify({ userId: USER_A, createdAt: w.clock.now() }));
    expect((await w.app.removeWatchedPage(a.write, PAGE)).pages).toEqual([]);
    expect(await w.config.get(`claim:notion:${PAGE}`)).toBe(JSON.stringify({ orgId: b.orgId, userId: USER_B }));
  });
});

describe('no account reaches anything of another account', () => {
  /** A and B, each with a watched page, a live meeting from it, and a connection. */
  async function both() {
    const w = setup();
    const { a, b } = await twoPeople(w);
    const hook = await connectionWebhook(w);
    for (const [person, page, block] of [[a, PAGE, BLOCK], [b, PAGE_2, pageId(902)]] as const) {
      record(person.notion, page, block);
      await w.app.addWatchedPage(person.write, page);
      expect(await deliver(w, hook, page)).toBe('page_changed');
    }
    return { ...w, a, b };
  }

  it("A's session lists A's pages, meetings and connection only", async () => {
    const w = await both();
    expect((await w.app.listWatchedPages(w.a.read)).pages.map((page) => page.pageId)).toEqual([PAGE]);
    expect((await w.app.listMyMeetings(w.a.read)).meetings.map((meeting) => meeting.pageId)).toEqual([PAGE]);
    expect(await w.app.me(w.a.read)).toMatchObject({ account: { id: w.a.orgId }, user: { id: USER_A } });
    expect((await w.app.listWatchedPages(w.b.read)).pages.map((page) => page.pageId)).toEqual([PAGE_2]);
    expect((await w.app.listMyMeetings(w.b.read)).meetings.map((meeting) => meeting.pageId)).toEqual([PAGE_2]);
    const said = JSON.stringify([await w.app.listWatchedPages(w.a.read), await w.app.listMyMeetings(w.a.read), await w.app.me(w.a.read)]);
    for (const foreign of [w.b.orgId, USER_B, PAGE_2, PAGE_2.replaceAll('-', '')]) expect(said).not.toContain(foreign);
  });

  it.each([
    ["B's watched page", (w: Awaited<ReturnType<typeof both>>) => PAGE_2],
    ["B's watched page, as a URL", (w: Awaited<ReturnType<typeof both>>) => notionPageUrl(PAGE_2)],
    ['a page nobody watches', () => pageId(404)],
    ["B's account id", (w: Awaited<ReturnType<typeof both>>) => w.b.orgId],
    ["B's user id", () => USER_B],
    ['the key of the claim', () => `claim:notion:${PAGE_2}`],
    ['a path out of the list', () => `../${PAGE_2}`],
    ['nothing', () => ''],
  ])("removing %s with A's session is not_found, the same answer as for an unknown id, and B keeps everything", async (_what, target) => {
    const w = await both();
    const before = await everything(w, [w.a, w.b]);
    const unknown = await expectAppError(w.app.removeWatchedPage(w.a.write, pageId(31337)), 'not_found');
    const refused = await expectAppError(w.app.removeWatchedPage(w.a.write, target(w)), 'not_found');
    expect([refused.code, refused.message]).toEqual([unknown.code, unknown.message]);
    expect(await everything(w, [w.a, w.b])).toBe(before);
  });

  it("whatever A does with A's session (every route, to the end of A's account), B's pages, claim, meetings, connection, sessions and membership are as they were", async () => {
    const w = await both();
    const mine = async (person: Person) => JSON.stringify({
      space: await w.config.forOrg(person.orgId).list(''),
      claims: (await w.config.list('claim:')).filter((entry) => entry.value.includes(person.orgId)),
      user: await w.config.get(`user:notion:${person.userId}`),
      session: await w.config.get(`session:${hashKey(person.session)}`),
      tokens: [await w.orgTokens.get(person.orgId, person.userId, 'notion'), await w.orgTokens.get(person.orgId, person.userId, 'notion-refresh')],
      meetings: (await w.meetings.listMeetings(person.orgId, 100)).meetings.map((meeting) => [meeting.id, meeting.status, meeting.connectionUserId]),
    });
    await w.app.sweep();
    const before = await mine(w.b);
    for (const route of ROUTES) {
      const a = await signIn(w, USER_A, TOKEN_A);
      // (Registering B's page is refused: A cannot read it.)
      await route.call(w, a.write).catch((error: unknown) => expect(error).toMatchObject({ code: 'not_found' }));
    }
    // A's account is gone by now (the last route deleted it); the sweep removes its meetings.
    await w.app.sweep();
    expect(await mine(w.b)).toBe(before);
    expect((await w.app.me(w.b.read)).notion.connected).toBe(true);
    expect((await w.app.listMyMeetings(w.b.read)).meetings).toHaveLength(1);
  });

  it("a meeting of A is read with A's own connection alone, also when B (same workspace) and the deployment could read the very same block", async () => {
    const w = await both();
    // B's connection and the deployment's own see A's page and block as well, with other words in it.
    record(w.b.notion);
    record(w.notion);
    w.a.notion.appendTranscript(BLOCK, 'said where A sees it', 'Ann');
    w.b.notion.appendTranscript(BLOCK, 'said where B sees it', 'Bob');
    w.notion.appendTranscript(BLOCK, 'said where the deployment sees it', 'Cid');
    const [meeting] = (await w.meetings.listMeetings(w.a.orgId, 10)).meetings as [Meeting];
    expect(meeting.connectionUserId).toBe(USER_A);
    w.clock.advance(301);
    w.fromNowOn();
    await w.app.tick(meeting.id, 0);
    expect((await w.meetings.listSegments(meeting.id)).map((segment) => segment.text)).toEqual(['said where A sees it']);
    expect(w.orgTokens.reads.every((read) => read.orgId === w.a.orgId && read.userId === USER_A)).toBe(true);
    expect(w.orgTokens.reads.length).toBeGreaterThan(0);
    expect(w.calls(w.b.notion)).toEqual({});
    expect(w.calls(w.notion)).toEqual({});
    // Rotating its key rewrites the link where A sees the page, and deleting it removes it there.
    await w.app.rotateKeys(meeting.id, ADMIN);
    await w.app.deleteMeeting(meeting.id, ADMIN);
    expect(w.calls(w.a.notion)).toMatchObject({ updateBoardLink: 1, removeBoardLink: 1 });
    expect(w.calls(w.b.notion)).toEqual({});
    expect(w.calls(w.notion)).toEqual({});
  });

  it("a meeting is never read with the connection of another user of the SAME account either: not the colleague's, and not when its own user has none", async () => {
    const w = await both();
    const [meeting] = (await w.meetings.listMeetings(w.a.orgId, 10)).meetings as [Meeting];
    // (Stored by hand, without an invitation.) A colleague of A, in A's account, whose connection reads the same block.
    await w.app.storeConnection(w.a.orgId, 'colleague', 'notion', 'ntn_COLLEAGUE');
    const colleague = w.workspace('ntn_COLLEAGUE');
    record(colleague);
    colleague.appendTranscript(BLOCK, 'said where the colleague sees it', 'Dan');
    w.a.notion.appendTranscript(BLOCK, 'said where A sees it', 'Ann');
    await w.app.tick(meeting.id, 0);
    expect((await w.meetings.listSegments(meeting.id)).map((segment) => segment.text)).toEqual(['said where A sees it']);
    expect(w.calls(colleague)).toEqual({});
    // A disconnects: the meeting has no source any more. The colleague's connection is not borrowed.
    await w.app.disconnectNotion(w.a.write);
    w.fromNowOn();
    await w.app.tick(meeting.id, 1);
    expect(w.calls(colleague)).toEqual({});
    expect(w.calls(w.a.notion)).toEqual({});
    expect(w.log.entries.filter((entry) => entry.level === 'warn').map((entry) => entry.data)).toEqual([{ meetingId: meeting.id, orgId: w.a.orgId, error: 'OrgNotConnectedError' }]);
    expect(OrgNotConnectedError.name).toBe('OrgNotConnectedError');
  });
});

describe('my meetings', () => {
  /** A meeting of an account, stored directly. */
  async function store(w: World, person: Pick<Person, 'orgId' | 'userId'>, n: number, over: Partial<Meeting> = {}): Promise<Meeting> {
    const createdAt = new Date(Date.parse('2026-02-01T00:00:00.000Z') + n * 60_000).toISOString();
    const meeting: Meeting = {
      ...fixtureMeeting,
      id: `m-${person.orgId}-${n}`,
      orgId: person.orgId,
      connectionUserId: person.userId,
      title: `Meeting ${n}`,
      status: 'live',
      source: { type: 'notion', pageId: pageId(n), blockId: pageId(900 + n) },
      editKeyHash: hashKey(`key-${n}`),
      createdAt,
      ...over,
    };
    expect(await w.meetings.createMeeting(meeting, undefined)).toBe(true);
    return meeting;
  }

  it('lists the meetings from pages the caller registered, newest first: title, state, creation time, and the Notion page in which the board link is', async () => {
    const w = setup();
    const { a, b } = await twoPeople(w);
    await store(w, a, 1, { status: 'ended' });
    await store(w, a, 2);
    await store(w, b, 3);
    expect(await w.app.listMyMeetings(a.read)).toEqual({
      meetings: [
        { id: `m-${a.orgId}-2`, title: 'Meeting 2', state: 'live', createdAt: '2026-02-01T00:02:00.000Z', pageId: pageId(2), notionUrl: notionPageUrl(pageId(2)) },
        { id: `m-${a.orgId}-1`, title: 'Meeting 1', state: 'ended', createdAt: '2026-02-01T00:01:00.000Z', pageId: pageId(1), notionUrl: notionPageUrl(pageId(1)) },
      ],
    });
  });

  it('hands out no key to a board, and nothing a key could be made from: the link in the Notion page is the way in', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    const hook = await connectionWebhook(w);
    record(a.notion);
    await w.app.addWatchedPage(a.write, PAGE);
    await deliver(w, hook);
    const [link] = a.notion.boardLinks;
    const key = (link?.url as string).split('/').at(-1) as string;
    const said = JSON.stringify(await w.app.listMyMeetings(a.read));
    expect(said).not.toContain(key);
    expect(said).not.toContain(hashKey(key));
    expect(said).not.toContain('#/m/');
    expect(Object.keys((await w.app.listMyMeetings(a.read)).meetings[0] as object).sort()).toEqual(['createdAt', 'id', 'notionUrl', 'pageId', 'state', 'title']);
    // The stored key hash is the one of the link in the page, and of no other key: none was minted.
    const [meeting] = (await w.meetings.listMeetings(a.orgId, 10)).meetings as [Meeting];
    expect(meeting.editKeyHash).toBe(hashKey(key));
  });

  it("leaves out what is not from a page the caller registered: a colleague's meetings, and meetings without a Notion page", async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    await store(w, a, 1);
    await store(w, { orgId: a.orgId, userId: 'colleague' }, 2);
    await store(w, a, 3, { source: { type: 'push' } });
    await store(w, { orgId: a.orgId, userId: '' }, 4);
    expect((await w.app.listMyMeetings(a.read)).meetings.map((meeting) => meeting.title)).toEqual(['Meeting 1']);
  });

  it('goes through an account\'s meetings a page of 50 at a time, with a cursor that leads nowhere else', async () => {
    expect(MY_MEETINGS_PAGE).toBe(50);
    const w = setup();
    const { a, b } = await twoPeople(w);
    for (let n = 1; n <= 51; n += 1) await store(w, a, n);
    await store(w, b, 60);
    const first = await w.app.listMyMeetings(a.read);
    expect(first.meetings).toHaveLength(50);
    expect(first.meetings[0]?.title).toBe('Meeting 51');
    const second = await w.app.listMyMeetings(a.read, first.next);
    expect(second).toEqual({ meetings: [expect.objectContaining({ title: 'Meeting 1' })] });
    expect('next' in second).toBe(false);
    // A's cursor in B's session continues in B's list, and only there.
    const crossed = await w.app.listMyMeetings(b.read, first.next);
    expect(crossed.meetings.every((meeting) => meeting.id.startsWith(`m-${b.orgId}-`))).toBe(true);
    for (const cursor of ['nonsense', `ORG#${b.orgId}`, '']) await expectAppError(w.app.listMyMeetings(a.read, cursor), 'invalid');
  });

  it('fails as the store failed when the list cannot be read: only a cursor is the caller\'s mistake', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    w.meetings.listMeetings = async () => {
      throw new Error('table unavailable');
    };
    await expect(w.app.listMyMeetings(a.read)).rejects.toThrow('table unavailable');
  });
});

describe('disconnecting Notion', () => {
  it("removes the caller's own tokens, at once, and nobody else's; the session goes on", async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A, { refreshToken: 'nrt_A' });
    const b = await signIn(w, USER_B, TOKEN_B, { refreshToken: 'nrt_B' });
    await w.app.storeConnection(a.orgId, 'colleague', 'notion', 'ntn_COLLEAGUE');
    await w.app.storeConnection(a.orgId, USER_A, 'slack', 'xoxb-OF-A');
    expect(await w.orgConnections.notionFor(a.orgId, USER_A)).toBe(a.notion);
    w.fromNowOn();
    await w.app.disconnectNotion(a.write);
    expect(await w.orgTokens.get(a.orgId, USER_A, 'notion')).toBeUndefined();
    expect(await w.orgTokens.get(a.orgId, USER_A, 'notion-refresh')).toBeUndefined();
    expect(await w.orgConnections.notionFor(a.orgId, USER_A)).toBeUndefined();
    expect(await w.orgTokens.get(a.orgId, 'colleague', 'notion')).toBe('ntn_COLLEAGUE');
    expect(await w.orgTokens.get(a.orgId, USER_A, 'slack')).toBe('xoxb-OF-A');
    expect(await w.orgTokens.get(b.orgId, USER_B, 'notion')).toBe(TOKEN_B);
    expect(await w.orgTokens.get(b.orgId, USER_B, 'notion-refresh')).toBe('nrt_B');
    expect(await w.app.me(a.read)).toMatchObject({ user: { id: USER_A }, notion: { connected: false } });
    expect(w.log.entries).toEqual([{ level: 'info', message: 'notion disconnected', data: { orgId: a.orgId } }]);
    // Again: nothing left to remove.
    await w.app.disconnectNotion(a.write);
  });

  it('keeps the pages registered and claimed but unread; the live meeting from them ends like any whose source is unreachable; signing in again reads them again', async () => {
    const w = setup();
    const { a, b } = await twoPeople(w);
    const hook = await connectionWebhook(w);
    record(a.notion);
    b.notion.sharePage(PAGE);
    await w.app.addWatchedPage(a.write, PAGE);
    await deliver(w, hook);
    const [meetingId] = (await w.meetings.listLiveMeetingIds()) as [string];
    await w.app.disconnectNotion(a.write);
    w.fromNowOn();
    // Still A's page: listed, claimed, and nobody else's to take.
    expect((await w.app.listWatchedPages(a.read)).pages.map((page) => page.pageId)).toEqual([PAGE]);
    await expectAppError(w.app.addWatchedPage(b.write, PAGE), 'conflict');
    // Not read: by the sweep, by an event, or by the meeting's ticks.
    await w.app.sweep();
    await expect(deliver(w, hook)).rejects.toBeInstanceOf(OrgNotConnectedError);
    await w.app.tick(meetingId, 0);
    expect(w.calls(a.notion)).toEqual({});
    expect((await w.meetings.getMeeting(meetingId))?.status).toBe('live');
    w.clock.advance(w.appConfig.lifecycle.idleTimeoutSeconds + 1);
    await w.app.tick(meetingId, 1);
    await w.app.tick(meetingId, 2);
    expect((await w.meetings.getMeeting(meetingId))?.status).toBe('ended');
    expect(w.calls(a.notion)).toEqual({});
    // Signing in again (a new token for the same person) is all it takes for a new meeting on the page.
    const again = await signIn(w, USER_A, 'ntn_A-AGAIN');
    record(again.notion, PAGE, pageId(950));
    expect(await deliver(w, hook)).toBe('page_changed');
    expect(await liveOf(w)).toEqual([{ orgId: a.orgId, userId: USER_A, blockId: pageId(950) }]);
  });
});

describe('deleting the account', () => {
  async function accountWithEverything() {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A, { refreshToken: 'nrt_A', userName: 'Ann' });
    const phone = await signIn(w, USER_A, TOKEN_A, { refreshToken: 'nrt_A' });
    const b = await signIn(w, USER_B, TOKEN_B);
    const hook = await connectionWebhook(w);
    for (const n of [1, 2, 3]) {
      record(a.notion, pageId(n), pageId(900 + n));
      await w.app.addWatchedPage(a.write, pageId(n));
      await deliver(w, hook, pageId(n));
      // (The free plan has 2 live boards at once: each meeting is over before the next.)
      await endLive(w, a.orgId);
    }
    record(b.notion, PAGE, BLOCK);
    await w.app.addWatchedPage(b.write, PAGE);
    await deliver(w, hook, PAGE);
    await w.app.sweep();
    return { ...w, a, phone, b, hook };
  }

  it('removes its sessions, its connections, its pages and their claims, its members and what led the person to it; another account keeps everything', async () => {
    const w = await accountWithEverything();
    await w.app.storeConnection(w.a.orgId, USER_A, 'slack', 'xoxb-OF-A');
    const others = async () => JSON.stringify([await w.config.forOrg(w.b.orgId).list(''), await w.config.get(`claim:notion:${PAGE}`), await w.config.get(`user:notion:${USER_B}`), await w.orgTokens.get(w.b.orgId, USER_B, 'notion')]);
    const before = await others();
    await deleteForGood(w, w.a);
    // Every session of the account is over, not only the one that asked.
    for (const session of [w.a, w.phone]) for (const route of ROUTES.filter((candidate) => candidate.name !== 'signOut')) await expectAppError(route.call(w, session.write), 'unauthorized');
    for (const kind of ['notion', 'notion-refresh', 'slack'] as const) expect(await w.orgTokens.get(w.a.orgId, USER_A, kind)).toBeUndefined();
    expect(await w.orgConnections.notionFor(w.a.orgId, USER_A)).toBeUndefined();
    // Nothing is left in the account's key space but the marks of what is deleted (none here), nothing system-wide names it but the queue of its meetings.
    // Of the person, one entry stays for 40 days: what the account had used this month, two numbers (see app.metering.test.ts).
    expect(await keys(w, w.a.orgId)).toEqual([]);
    expect((await w.config.list('')).filter((entry) => entry.key.includes(w.a.orgId) || entry.value.includes(w.a.orgId) || entry.key.includes(USER_A)).map((entry) => entry.key)).toEqual([`purge:org:${w.a.orgId}`, `usage-carry:${USER_A}`]);
    expect(await w.config.get(`usage-carry:${USER_A}`)).toBe(JSON.stringify({ period: '2026-01', seconds: 0, meetings: 3 }));
    expect((await keys(w)).filter((key) => key.startsWith('session')).sort()).toEqual([`session-seen:${hashKey(w.b.session)}`, `session:${hashKey(w.b.session)}`]);
    expect(await others()).toBe(before);
    expect(w.log.entries.at(-1)).toEqual({ level: 'info', message: 'account deleted', data: { orgId: w.a.orgId } });
  });

  it('frees its pages: another account registers them right away, and the old account gets nothing of them any more', async () => {
    const w = await accountWithEverything();
    w.b.notion.sharePage(pageId(1));
    await expectAppError(w.app.addWatchedPage(w.b.write, pageId(1)), 'conflict');
    await deleteForGood(w, w.a);
    w.fromNowOn();
    expect((await w.app.addWatchedPage(w.b.write, pageId(1))).pages.map((page) => page.pageId).sort()).toEqual([pageId(1), PAGE].sort());
    // An event about a page that is nobody's now is ignored; the sweep has no turn for the account.
    expect(await deliver(w, w.hook, pageId(2))).toBe('ignore');
    await w.app.sweep();
    expect(w.calls(w.a.notion)).toEqual({});
  });

  it('queues its meetings: the sweep deletes them a few per run, drops whoever is connected, and forgets the account when none is left', async () => {
    const w = await accountWithEverything();
    for (let n = 4; n <= 7; n += 1) {
      record(w.a.notion, pageId(n), pageId(900 + n));
      await w.app.addWatchedPage(w.a.write, pageId(n));
      await deliver(w, w.hook, pageId(n));
      await endLive(w, w.a.orgId);
    }
    expect(ORG_PURGE_MEETINGS).toBe(5);
    const [someMeeting] = (await w.meetings.listMeetings(w.a.orgId, 1)).meetings as [Meeting];
    await w.connections.addConnection({ connectionId: 'c1', meetingId: someMeeting.id, peer: 'p1', name: 'Ann' });
    await deleteForGood(w, w.a);
    expect(await w.config.get(`purge:org:${w.a.orgId}`)).toBe(w.clock.now());
    // Nothing happened to the meetings yet: deleting the account does not wait for them.
    expect((await w.meetings.listMeetings(w.a.orgId, 100)).meetings).toHaveLength(7);
    w.fromNowOn();
    await w.app.sweep();
    expect((await w.meetings.listMeetings(w.a.orgId, 100)).meetings).toHaveLength(2);
    expect(await w.connections.getConnection('c1')).toBeUndefined();
    expect(w.broadcaster.closed).toEqual(['c1']);
    expect(await w.config.get(`purge:org:${w.a.orgId}`)).toBeDefined();
    await w.app.sweep();
    expect((await w.meetings.listMeetings(w.a.orgId, 100)).meetings).toEqual([]);
    expect(await w.config.get(`purge:org:${w.a.orgId}`)).toBeDefined();
    await w.app.sweep();
    expect(await w.config.get(`purge:org:${w.a.orgId}`)).toBeUndefined();
    expect(w.log.entries.filter((entry) => entry.message === 'meetings of a deleted account removed').map((entry) => entry.data)).toEqual([
      { orgId: w.a.orgId, meetings: 5 },
      { orgId: w.a.orgId, meetings: 2 },
      { orgId: w.a.orgId, meetings: 0 },
    ]);
    // Nothing was written to Notion with anybody's connection, and B's meeting is where it was.
    expect(w.calls(w.a.notion)).toEqual({});
    expect((await w.meetings.listMeetings(w.b.orgId, 100)).meetings).toHaveLength(1);
    expect(await liveOf(w)).toEqual([{ orgId: w.b.orgId, userId: USER_B, blockId: BLOCK }]);
    await w.app.sweep();
    expect(w.log.entries.filter((entry) => entry.message === 'meetings of a deleted account removed')).toHaveLength(3);
  });

  it('leaves what one call cannot delete of a meeting to the sweep that finishes deletions', async () => {
    const w = setup({ deleteRowsPerCall: 1 });
    const a = await signIn(w, USER_A, TOKEN_A);
    const hook = await connectionWebhook(w);
    record(a.notion);
    await w.app.addWatchedPage(a.write, PAGE);
    await deliver(w, hook);
    const [meeting] = (await w.meetings.listMeetings(a.orgId, 1)).meetings as [Meeting];
    await w.meetings.putSegments(meeting.id, [1, 2, 3].map((seq) => ({ seq, sourceId: `s${seq}`, speaker: 'Ann', text: 'x', revision: 0 })) as never);
    await deleteForGood(w, a);
    await w.app.sweep();
    expect(await w.meetings.getMeeting(meeting.id)).toBeUndefined();
    expect(await w.meetings.listPendingDeletions()).toEqual([{ meetingId: meeting.id, orgId: a.orgId }]);
    for (let run = 0; run < 6; run += 1) await w.app.sweep();
    expect(await w.meetings.listPendingDeletions()).toEqual([]);
  });

  it('the same person signing in again begins a NEW account, with nothing of the old one but what it used this month', async () => {
    const w = await accountWithEverything();
    await deleteForGood(w, w.a);
    const again = await signIn(w, USER_A, 'ntn_A-NEW');
    expect(again.orgId).not.toBe(w.a.orgId);
    expect(await w.app.me(again.read)).toEqual({
      account: { id: again.orgId, plan: 'free', role: 'owner', usage: { usedSeconds: 0, meetingsUsed: 3, meetingsLimit: 5, periodEnd: '2026-01-31T15:00:00.000Z' } },
      user: { id: USER_A, name: '' },
      notion: { connected: true },
    });
    expect((await w.app.listWatchedPages(again.read)).pages).toEqual([]);
    expect((await w.app.listMyMeetings(again.read)).meetings).toEqual([]);
    // The old sessions are no way into the new account.
    await expectAppError(w.app.me(w.phone.read), 'unauthorized');
  });

  it('removes every member of the account: their connections, and what leads each of them to it', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    // (Without an invitation: one is stored by hand.)
    const colleague = userIdOf(9);
    await w.config.forOrg(a.orgId).set(`member:${colleague}`, JSON.stringify({ role: 'member', name: 'Dan' }));
    await w.config.set(`user:notion:${colleague}`, a.orgId);
    await w.app.storeConnection(a.orgId, colleague, 'notion', 'ntn_COLLEAGUE');
    await w.orgConnections.notionFor(a.orgId, colleague);
    await deleteForGood(w, a);
    expect(await w.orgTokens.get(a.orgId, colleague, 'notion')).toBeUndefined();
    expect(await w.orgConnections.notionFor(a.orgId, colleague)).toBeUndefined();
    expect(await w.config.get(`user:notion:${colleague}`)).toBeUndefined();
    expect(await keys(w, a.orgId)).toEqual([]);
  });
});

describe('nothing secret leaves through an answer or a log line', () => {
  it('no route of a signed-in person returns, and no line logs, a token, a session id or its hash, a state or a code', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A, { refreshToken: 'nrt_REFRESH-OF-A-do-not-leak', userName: 'Ann Example' });
    const hook = await connectionWebhook(w);
    record(a.notion);
    a.notion.sharePage(PAGE_2);
    await w.app.addWatchedPage(a.write, PAGE);
    await deliver(w, hook);
    const secrets = [TOKEN_A, 'nrt_REFRESH-OF-A-do-not-leak', a.session, hashKey(a.session), 'id-1', hashKey('id-1'), 'code-'];
    const answers: unknown[] = [];
    for (const route of ROUTES.filter((candidate) => candidate.name !== 'deleteAccount')) {
      const again = await signIn(w, USER_A, TOKEN_A, { refreshToken: 'nrt_REFRESH-OF-A-do-not-leak' });
      secrets.push(again.session, hashKey(again.session));
      answers.push(await route.call(w, again.write));
    }
    const last = await signIn(w, USER_A, TOKEN_A);
    secrets.push(last.session, hashKey(last.session));
    answers.push(await w.app.deleteAccount(last.write));
    await w.app.sweep();
    const said = JSON.stringify(answers) + JSON.stringify(w.log.entries);
    for (const secret of secrets) expect(said, secret).not.toContain(secret);
    // Nor does a log line name the person: the account is all it says.
    for (const personal of [USER_A, 'Ann Example']) expect(JSON.stringify(w.log.entries)).not.toContain(personal);
  });
});
