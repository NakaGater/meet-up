/**
 * "Sign in with Notion" and what follows from it, through the app's public surface: a person authorises
 * the public (OAuth) connection, is signed in to their own account, and from then on what Notion reports
 * of a page that account watches is that account's, read with the connection of the user who registered
 * the page, and nobody else's. (Sessions and the routes of a signed-in person: app.accounts.test.ts.)
 */
import { describe, expect, it, vi } from 'vitest';
import { hashKey } from '../core/auth.js';
import { OAuthExchangeError } from '../core/oauth.js';
import { DEFAULT_ORG_ID, isOrgId, OrgNotConnectedError } from '../core/org.js';
import type { NotionGrant } from '../core/ports.js';
import type { FakeNotion } from '../local/memory.js';
import { createApp, MAX_CONNECTION_TOKEN_LENGTH } from './app.js';
import { MAX_USER_NAME, NEW_ORG_PREFIX, OAUTH_STATE_SECONDS, SWEEP_WATCH_ORGS, SWEEP_WATCH_READS, SWEEP_WATCH_READS_PER_ORG } from './config.js';
import type { AppConfig } from './config.js';
import {
  ADMIN,
  BLOCK,
  CONNECTED,
  CONNECTION_TOKEN,
  FAILED,
  PAGE,
  SITE,
  TOKEN_A,
  TOKEN_B,
  USER_A,
  USER_B,
  WEBHOOK_TOKEN,
  WS,
  WS_OTHER,
  WS_OWN,
  connectionWebhook,
  deliver,
  expectAppError,
  failure,
  keys,
  liveOf,
  pageId,
  record,
  refusals,
  warnings,
  register,
  setup,
  signIn,
  twoPeople,
  userIdOf,
  webhook,
  deleteForGood,
} from './accounts.test.helper.js';
import type { Person, World } from './accounts.test.helper.js';

/** A grant as Notion would give it to A. */
const grantA = (more: Partial<NotionGrant> = {}): NotionGrant => ({ accessToken: TOKEN_A, workspaceId: WS, userId: USER_A, ...more });

describe('the public Notion connection is off unless it is configured', () => {
  it('answers not_found to both steps of the sign-in, and stores nothing', async () => {
    const w = setup({}, { oauth: false });
    await expectAppError(w.app.startNotionInstall(), 'not_found');
    await expectAppError(w.app.completeNotionInstall({ state: 's', cookieState: 's', code: 'c' }), 'not_found');
    expect(await keys(w)).toEqual([]);
    expect(w.log.entries).toEqual([]);
  });
});

describe('starting the install', () => {
  it("returns Notion's authorize URL for the site's callback and a fresh state, and remembers only the hash of that state, for ten minutes", async () => {
    const w = setup();
    const first = await w.app.startNotionInstall();
    expect(first).toEqual({ state: 'id-1', url: `https://notion.example/authorize?redirect_uri=${encodeURIComponent(`${SITE}/oauth/notion/callback`)}&state=id-1` });
    expect(await w.config.list('')).toEqual([{ key: `oauth:notion:state:${hashKey('id-1')}`, value: w.clock.now() }]);
    expect(OAUTH_STATE_SECONDS).toBe(600);
    w.clock.advance(599);
    expect(await keys(w)).toHaveLength(1);
    w.clock.advance(1);
    expect(await keys(w)).toEqual([]);
    // Every start is an install of its own.
    expect((await w.app.startNotionInstall()).state).toBe('id-2');
    expect(w.oauth.exchanges).toEqual([]);
  });

  it('sends Notion back to the API when that is served from another address than the site', async () => {
    const w = setup({ apiBaseUrl: 'https://api.board.example' });
    expect((await w.app.startNotionInstall()).url).toContain(encodeURIComponent('https://api.board.example/oauth/notion/callback'));
    w.oauth.grants.set('c', grantA());
    const { state } = await w.app.startNotionInstall();
    // The code is exchanged with the same redirect URI; the browser ends up on the site.
    expect((await w.app.completeNotionInstall({ state, cookieState: state, code: 'c' })).redirectUrl).toBe(CONNECTED);
    expect(w.oauth.exchanges).toEqual([{ code: 'c', redirectUri: 'https://api.board.example/oauth/notion/callback' }]);
  });
});

describe('completing the install: the state', () => {
  /** A started sign-in whose code Notion would exchange for A's grant. */
  async function started(w: World): Promise<{ state: string; code: string }> {
    const { state } = await w.app.startNotionInstall();
    w.oauth.grants.set('good-code', grantA());
    return { state, code: 'good-code' };
  }
  /** Nothing came of it: Notion was not asked, no account, no person, no session, no token. */
  async function expectNothingConnected(w: World, exchanges = 0): Promise<void> {
    expect(w.oauth.exchanges).toHaveLength(exchanges);
    expect((await keys(w)).filter((key) => key.startsWith('user:') || key.startsWith('session'))).toEqual([]);
    expect(w.orgTokens.reads).toEqual([]);
    expect(await w.orgTokens.get(`${NEW_ORG_PREFIX}id-2`, USER_A, 'notion')).toBeUndefined();
    expect(w.log.entries.filter((entry) => entry.level === 'info')).toEqual([]);
  }

  it('signs the person in for the browser that began: same state in the query and in its cookie', async () => {
    const w = setup();
    const { state, code } = await started(w);
    expect(await w.app.completeNotionInstall({ state, cookieState: state, code })).toEqual({ orgId: `${NEW_ORG_PREFIX}id-2`, userId: USER_A, session: 'id-3id-4', redirectUrl: CONNECTED });
    expect(w.oauth.exchanges).toEqual([{ code, redirectUri: `${SITE}/oauth/notion/callback` }]);
    expect(refusals(w)).toEqual([]);
  });

  it.each([
    ['no state in the query', (state: string) => ({ cookieState: state })],
    ['no cookie (another browser, or a forged link opened by a victim)', (state: string) => ({ state })],
    ['an empty cookie', (state: string) => ({ state, cookieState: '' })],
    ['a state that is not the one in the cookie', (state: string) => ({ state: `${state}x`, cookieState: state })],
    ['a cookie that is not the state', (state: string) => ({ state, cookieState: `${state}x` })],
    ['a state that only starts like the cookie', (state: string) => ({ state: state.slice(0, -1), cookieState: state })],
  ])('refuses %s, before Notion is asked', async (_name, callback) => {
    const w = setup();
    const { state, code } = await started(w);
    expect(await w.app.completeNotionInstall({ ...callback(state), code })).toEqual({ redirectUrl: FAILED });
    expect(refusals(w)).toEqual([{ reason: 'state' }]);
    await expectNothingConnected(w);
    // The state was not spent by the forgery: the browser that began can still finish.
    expect((await w.app.completeNotionInstall({ state, cookieState: state, code })).redirectUrl).toBe(CONNECTED);
  });

  it("refuses the state of an install another browser began: each browser's cookie holds its own", async () => {
    const w = setup();
    const attacker = await w.app.startNotionInstall();
    const victim = await w.app.startNotionInstall();
    w.oauth.grants.set('attackers-code', grantA());
    // The attacker's callback, opened in the victim's browser (which presents the victim's cookie).
    expect(await w.app.completeNotionInstall({ state: attacker.state, cookieState: victim.state, code: 'attackers-code' })).toEqual({ redirectUrl: FAILED });
    expect(refusals(w)).toEqual([{ reason: 'state' }]);
    await expectNothingConnected(w);
  });

  it('refuses a state that was never issued here, even when query and cookie agree', async () => {
    const w = setup();
    await started(w);
    expect(await w.app.completeNotionInstall({ state: 'made-up', cookieState: 'made-up', code: 'good-code' })).toEqual({ redirectUrl: FAILED });
    expect(refusals(w)).toEqual([{ reason: 'unknown_state' }]);
    await expectNothingConnected(w);
    // Nothing is remembered of a state that was never issued.
    expect((await keys(w)).filter((key) => key.includes(hashKey('made-up')))).toEqual([]);
  });

  it('accepts the state one second before the ten minutes are over, and refuses it at ten minutes', async () => {
    const early = setup();
    const a = await started(early);
    early.clock.advance(OAUTH_STATE_SECONDS - 1);
    expect((await early.app.completeNotionInstall({ state: a.state, cookieState: a.state, code: a.code })).redirectUrl).toBe(CONNECTED);

    const late = setup();
    const b = await started(late);
    late.clock.advance(OAUTH_STATE_SECONDS);
    expect(await late.app.completeNotionInstall({ state: b.state, cookieState: b.state, code: b.code })).toEqual({ redirectUrl: FAILED });
    expect(refusals(late)).toEqual([{ reason: 'unknown_state' }]);
    await expectNothingConnected(late);
  });

  it('accepts a state once: the same callback again is refused, and Notion is not asked again', async () => {
    const w = setup();
    const { state, code } = await started(w);
    expect((await w.app.completeNotionInstall({ state, cookieState: state, code })).redirectUrl).toBe(CONNECTED);
    w.oauth.grants.set('second-code', { accessToken: TOKEN_B, workspaceId: WS, userId: USER_B });
    expect(await w.app.completeNotionInstall({ state, cookieState: state, code: 'second-code' })).toEqual({ redirectUrl: FAILED });
    expect(await w.app.completeNotionInstall({ state, cookieState: state, code })).toEqual({ redirectUrl: FAILED });
    expect(refusals(w)).toEqual([{ reason: 'replayed' }, { reason: 'replayed' }]);
    expect(w.oauth.exchanges).toHaveLength(1);
    expect((await keys(w)).filter((key) => key.startsWith('user:'))).toEqual([`user:notion:${USER_A}`]);
    // What marks the state as used is its hash, kept for as long as the state could still be presented.
    expect(await w.config.get(`oauth:notion:used:${hashKey(state)}`)).toBe(w.clock.now());
    w.clock.advance(OAUTH_STATE_SECONDS);
    expect(await w.config.get(`oauth:notion:used:${hashKey(state)}`)).toBeUndefined();
  });

  it('spends the state whatever follows: an install that failed at Notion cannot be retried with it', async () => {
    const w = setup();
    const { state } = await started(w);
    expect(await w.app.completeNotionInstall({ state, cookieState: state, code: 'wrong-code' })).toEqual({ redirectUrl: FAILED });
    expect(await w.app.completeNotionInstall({ state, cookieState: state, code: 'good-code' })).toEqual({ redirectUrl: FAILED });
    expect(refusals(w).map((entry) => entry.reason)).toEqual(['exchange', 'replayed']);
    await expectNothingConnected(w, 1);
  });

  it('lets two callbacks that arrive at the same moment through once', async () => {
    const w = setup();
    const { state, code } = await started(w);
    const done = await Promise.all([1, 2, 3].map(() => w.app.completeNotionInstall({ state, cookieState: state, code })));
    expect(done.map((result) => result.redirectUrl).sort()).toEqual([FAILED, FAILED, CONNECTED]);
    expect(w.oauth.exchanges).toHaveLength(1);
  });
});

describe('completing the install: what Notion sent back', () => {
  async function begun(w: World): Promise<{ state: string; cookieState: string }> {
    const { state } = await w.app.startNotionInstall();
    return { state, cookieState: state };
  }
  async function expectNoOrg(w: World): Promise<void> {
    expect((await keys(w)).filter((key) => key.startsWith('user:') || key.startsWith('session'))).toEqual([]);
    expect(w.orgTokens.reads).toEqual([]);
    expect(w.log.entries.filter((entry) => entry.level === 'info')).toEqual([]);
  }

  it('refuses when the user did not authorise, saying which OAuth error Notion named and nothing else of it', async () => {
    const w = setup();
    expect(await w.app.completeNotionInstall({ ...(await begun(w)), error: 'access_denied' })).toEqual({ redirectUrl: FAILED });
    // An error is an error even next to a code; text that is no error code is not repeated.
    expect(await w.app.completeNotionInstall({ ...(await begun(w)), error: 'Something <b>else</b> secret', code: 'good' })).toEqual({ redirectUrl: FAILED });
    expect(await w.app.completeNotionInstall({ ...(await begun(w)), error: '' })).toEqual({ redirectUrl: FAILED });
    expect(refusals(w)).toEqual([
      { reason: 'denied', code: 'access_denied' },
      { reason: 'denied', code: 'unknown' },
      { reason: 'denied', code: 'unknown' },
    ]);
    expect(w.oauth.exchanges).toEqual([]);
    await expectNoOrg(w);
  });

  it('refuses a callback without a code', async () => {
    const w = setup();
    expect(await w.app.completeNotionInstall(await begun(w))).toEqual({ redirectUrl: FAILED });
    expect(await w.app.completeNotionInstall({ ...(await begun(w)), code: '' })).toEqual({ redirectUrl: FAILED });
    expect(refusals(w)).toEqual([{ reason: 'no_code' }, { reason: 'no_code' }]);
    expect(w.oauth.exchanges).toEqual([]);
    await expectNoOrg(w);
  });

  it('refuses when Notion does not exchange the code, with the status and the error code and nothing else', async () => {
    const w = setup();
    w.oauth.grants.set('refused', new OAuthExchangeError(401, 'invalid_client'));
    w.oauth.grants.set('silent', new OAuthExchangeError(0, 'network'));
    w.oauth.grants.set('broken', Object.assign(new TypeError(`boom ${TOKEN_A}`), { status: 599, code: `leaked-${TOKEN_A}` }));
    for (const code of ['refused', 'silent', 'broken', 'never-issued']) {
      expect(await w.app.completeNotionInstall({ ...(await begun(w)), code })).toEqual({ redirectUrl: FAILED });
    }
    expect(refusals(w)).toEqual([
      { reason: 'exchange', error: 'OAuthExchangeError', status: 401, code: 'invalid_client' },
      { reason: 'exchange', error: 'OAuthExchangeError', status: 0, code: 'network' },
      // Whatever else was thrown: its kind, and nothing it carries.
      { reason: 'exchange', error: 'TypeError' },
      { reason: 'exchange', error: 'OAuthExchangeError', status: 400, code: 'invalid_grant' },
    ]);
    expect(w.oauth.exchanges).toHaveLength(4);
    await expectNoOrg(w);
  });

  it.each([
    ['a workspace id that is not a Notion id', grantA({ workspaceId: 'acme' })],
    ['no workspace id', grantA({ workspaceId: undefined as unknown as string })],
    ['a workspace id that is not text', grantA({ workspaceId: 7 as unknown as string })],
    ['a user id that is not a Notion id', grantA({ userId: 'ann' })],
    ['an empty user id', grantA({ userId: '' })],
    ['no user id', grantA({ userId: undefined as unknown as string })],
    ['a user id that is not text', grantA({ userId: 7 as unknown as string })],
    ['an empty token', grantA({ accessToken: '' })],
    ['a token with a space in it', grantA({ accessToken: 'ntn_a b' })],
    ['a token with a line break in it', grantA({ accessToken: 'ntn_a\nx-injected: 1' })],
    ['a token that is not ASCII', grantA({ accessToken: 'ntn_ト' })],
    ['a token of more than 2,048 characters', grantA({ accessToken: 'n'.repeat(MAX_CONNECTION_TOKEN_LENGTH + 1) })],
    ['a token that is not text', grantA({ accessToken: { token: TOKEN_A } as unknown as string })],
  ])('refuses a grant with %s, and makes no account for it', async (_name, grant) => {
    const w = setup();
    w.oauth.grants.set('code', grant);
    expect(await w.app.completeNotionInstall({ ...(await begun(w)), code: 'code' })).toEqual({ redirectUrl: FAILED });
    expect(refusals(w)).toEqual([{ reason: 'grant' }]);
    await expectNoOrg(w);
  });

  it('accepts a token of exactly 2,048 characters', async () => {
    const w = setup();
    const token = 'n'.repeat(MAX_CONNECTION_TOKEN_LENGTH);
    const { orgId } = await signIn(w, USER_A, token);
    expect(await w.orgTokens.get(orgId, USER_A, 'notion')).toBe(token);
  });

  it("refuses the deployment's own workspace: its meetings are the default org's, and no account reads it as well", async () => {
    const w = setup({ notionWorkspaceId: WS_OWN });
    w.oauth.grants.set('code', grantA({ workspaceId: WS_OWN.replaceAll('-', '').toUpperCase() }));
    expect(await w.app.completeNotionInstall({ ...(await begun(w)), code: 'code' })).toEqual({ redirectUrl: FAILED });
    expect(refusals(w)).toEqual([{ reason: 'own_workspace' }]);
    await expectNoOrg(w);
    // With any other workspace the same person signs in as usual.
    expect(isOrgId((await signIn(w, USER_A, TOKEN_A)).orgId)).toBe(true);
  });

  it('puts no token, code, state, cookie or session id into a log line or a redirect, whether it signs in or refuses', async () => {
    const w = setup();
    const REFRESH = 'nrt_REFRESH-TOKEN-do-not-leak';
    const secrets = [TOKEN_A, TOKEN_B, REFRESH, 'the-code-do-not-leak', 'another-code-do-not-leak'];
    const redirects: string[] = [];
    const run = async (callback: (state: string) => Parameters<World['app']['completeNotionInstall']>[0]): Promise<void> => {
      const { state } = await w.app.startNotionInstall();
      secrets.push(state, hashKey(state));
      const done = await w.app.completeNotionInstall(callback(state));
      if (done.session !== undefined) secrets.push(done.session, hashKey(done.session));
      redirects.push(done.redirectUrl);
    };
    w.oauth.grants.set('the-code-do-not-leak', grantA({ refreshToken: REFRESH, userName: 'Ann Example' }));
    w.oauth.grants.set('another-code-do-not-leak', { accessToken: 'bad token', workspaceId: WS, userId: USER_B });
    await run((state) => ({ state, cookieState: state, code: 'the-code-do-not-leak' }));
    await run((state) => ({ state, cookieState: state, code: 'the-code-do-not-leak' }));
    await run((state) => ({ state, cookieState: state, code: 'another-code-do-not-leak' }));
    await run((state) => ({ state, cookieState: 'forged-cookie-do-not-leak', code: 'the-code-do-not-leak' }));
    await run((state) => ({ state, cookieState: state, error: 'the-code-do-not-leak' }));
    secrets.push('forged-cookie-do-not-leak', 'bad token');
    expect(redirects).toEqual([CONNECTED, CONNECTED, FAILED, FAILED, FAILED]);
    const said = JSON.stringify(w.log.entries) + redirects.join(' ');
    for (const secret of secrets) expect(said, secret).not.toContain(secret);
    // Nor anything of the person: the log names the account, never who signed in.
    for (const personal of [USER_A, 'Ann Example']) expect(said).not.toContain(personal);
    expect(secrets).toContain('id-3id-4');
    expect(w.log.entries.map((entry) => entry.data)).toEqual([
      { orgId: expect.stringMatching(/^org_/), created: true },
      { orgId: expect.stringMatching(/^org_/), created: false },
      { reason: 'grant' },
      { reason: 'state' },
      { reason: 'denied', code: 'unknown' },
    ]);
  });
});

describe('the account of a person', () => {
  it('makes a new account with a random id at the first sign-in, with the person as its owner and the token as their own connection', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A, { userName: 'Ann Example' });
    expect(a.orgId).toBe(`${NEW_ORG_PREFIX}id-2`);
    expect(NEW_ORG_PREFIX).toBe('org_');
    expect(a.orgId).not.toBe(DEFAULT_ORG_ID);
    expect(a.userId).toBe(USER_A);
    expect(await w.orgTokens.get(a.orgId, USER_A, 'notion')).toBe(TOKEN_A);
    expect(await w.orgConnections.notionFor(a.orgId, USER_A)).toBe(a.notion);
    expect(w.log.entries).toEqual([{ level: 'info', message: 'signed in', data: { orgId: a.orgId, created: true } }]);
  });

  it('stores of a person the Notion user id and the name, and nothing else: no e-mail, no workspace, no token outside the token store', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A, { userName: 'Ann Example', refreshToken: 'nrt_REFRESH' });
    const hash = hashKey(a.session);
    const everything = [...(await w.config.list('')), ...(await w.config.forOrg(a.orgId).list(''))];
    expect(everything.sort((x, y) => x.key.localeCompare(y.key))).toEqual(
      [
        // System-wide: the states of the sign-in (they expire), who the person is, and the session.
        { key: `oauth:notion:state:${hashKey('id-1')}`, value: w.clock.now() },
        { key: `oauth:notion:used:${hashKey('id-1')}`, value: w.clock.now() },
        { key: `session-seen:${hash}`, value: w.clock.now() },
        { key: `session:${hash}`, value: JSON.stringify({ orgId: a.orgId, userId: USER_A }) },
        { key: `user:notion:${USER_A}`, value: a.orgId },
        // The account's own: its member, and the list of its sessions.
        { key: `member:${USER_A}`, value: JSON.stringify({ role: 'owner', name: 'Ann Example', joinedAt: w.clock.now() }) },
        { key: `session:${hash}`, value: USER_A },
      ].sort((x, y) => x.key.localeCompare(y.key)),
    );
    const stored = JSON.stringify(everything);
    for (const absent of [TOKEN_A, 'nrt_REFRESH', WS, a.session]) expect(stored).not.toContain(absent);
  });

  it.each([
    ['as Notion sent it', 'Ann Example', 'Ann Example'],
    ['without what cannot be seen, and without the space around it', '  A\u200bnn\u202e \u0007Example\n ', 'Ann Example'],
    ['cut after 100 characters', 'x'.repeat(MAX_USER_NAME + 1), 'x'.repeat(100)],
    ['whole when it has exactly 100 characters', 'y'.repeat(MAX_USER_NAME), 'y'.repeat(100)],
    ['empty when Notion sent none', undefined, ''],
    ['empty when Notion sent something that is no text', 7 as unknown as string, ''],
  ])('keeps the name %s', async (_what, userName, expected) => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A, userName === undefined ? {} : { userName });
    expect((await w.app.me(a.read)).user).toEqual({ id: USER_A, name: expected });
  });

  it('knows the person again however Notion spells their id, and shows the name Notion shows now', async () => {
    const w = setup();
    const first = await signIn(w, USER_A, TOKEN_A, { userName: 'Ann' });
    const again = await signIn(w, USER_A.replaceAll('-', '').toUpperCase(), TOKEN_A, { userName: 'Ann Example' });
    expect([again.orgId, again.userId]).toEqual([first.orgId, USER_A]);
    expect(w.log.entries.at(-1)).toEqual({ level: 'info', message: 'signed in', data: { orgId: first.orgId, created: false } });
    expect((await w.app.me(again.read)).user.name).toBe('Ann Example');
    expect((await keys(w)).filter((key) => key.startsWith('user:'))).toEqual([`user:notion:${USER_A}`]);
  });

  it('keeps the role a member has: only whoever makes the account becomes its owner by signing in', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    expect((await w.app.me(a.read)).account).toMatchObject({ id: a.orgId, plan: 'free', role: 'owner' });
    // (Without an invitation: a member with another role is stored by hand.)
    await w.config.forOrg(a.orgId).set(`member:${USER_A}`, JSON.stringify({ role: 'member', name: 'Ann' }));
    const again = await signIn(w, USER_A, TOKEN_A);
    expect((await w.app.me(again.read)).account.role).toBe('member');
  });

  it("replaces the person's own connection when they sign in again, at once", async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    expect(await w.orgConnections.notionFor(a.orgId, USER_A)).toBe(w.workspace(TOKEN_A));
    const again = await signIn(w, USER_A, 'ntn_SECOND-TOKEN-OF-A');
    expect(again.orgId).toBe(a.orgId);
    expect(await w.orgTokens.get(a.orgId, USER_A, 'notion')).toBe('ntn_SECOND-TOKEN-OF-A');
    // Not the gateway remembered a moment ago.
    expect(await w.orgConnections.notionFor(a.orgId, USER_A)).toBe(w.workspace('ntn_SECOND-TOKEN-OF-A'));
  });

  it('gives two people of the SAME workspace an account each: the second sign-in touches nothing of the first', async () => {
    const w = setup();
    const { a, b } = await twoPeople(w);
    expect(a.orgId).not.toBe(b.orgId);
    expect(await w.orgTokens.get(a.orgId, USER_A, 'notion')).toBe(TOKEN_A);
    expect(await w.orgTokens.get(b.orgId, USER_B, 'notion')).toBe(TOKEN_B);
    // Neither has a connection in the other's account, nor the other's in their own.
    for (const [org, user] of [[a.orgId, USER_B], [b.orgId, USER_A]] as const) expect(await w.orgConnections.notionFor(org, user)).toBeUndefined();
    expect(await w.orgConnections.notionFor(a.orgId, USER_A)).toBe(a.notion);
    expect(await keys(w, a.orgId)).toEqual([`member:${USER_A}`, `session:${hashKey(a.session)}`]);
    expect(await keys(w, b.orgId)).toEqual([`member:${USER_B}`, `session:${hashKey(b.session)}`]);
  });

  it('puts two first sign-ins of one person that arrive at the same moment into one account', async () => {
    const w = setup();
    const people = await Promise.all([signIn(w, USER_A, TOKEN_A), signIn(w, USER_A, TOKEN_A)]);
    expect(people[0].orgId).toBe(people[1].orgId);
    expect(people[0].session).not.toBe(people[1].session);
    expect(await w.config.get(`user:notion:${USER_A}`)).toBe(people[0].orgId);
  });

  it('keeps a refresh token as a token of its own kind, and not beyond the grant it came with', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A, { refreshToken: 'nrt_REFRESH-1' });
    expect(await w.orgTokens.get(a.orgId, USER_A, 'notion-refresh')).toBe('nrt_REFRESH-1');
    expect(await w.orgTokens.get(a.orgId, USER_A, 'notion')).toBe(TOKEN_A);
    await signIn(w, USER_A, TOKEN_A, { refreshToken: 'nrt_REFRESH-2' });
    expect(await w.orgTokens.get(a.orgId, USER_A, 'notion-refresh')).toBe('nrt_REFRESH-2');
    // A grant without one: the old refresh token is not kept (it is removed; nothing is stored in its place).
    // Nor is one that could not be stored as a token.
    const put = w.orgTokens.put.bind(w.orgTokens);
    const stored: string[] = [];
    w.orgTokens.put = async (orgId, userId, kind, token) => (stored.push(kind), put(orgId, userId, kind, token));
    await signIn(w, USER_A, TOKEN_A);
    expect(stored).toEqual(['notion']);
    expect(await w.orgTokens.get(a.orgId, USER_A, 'notion-refresh')).toBeUndefined();
    await signIn(w, USER_A, TOKEN_A, { refreshToken: 'nrt_REFRESH-3' });
    await signIn(w, USER_A, TOKEN_A, { refreshToken: 'nrt with a space' });
    expect(await w.orgTokens.get(a.orgId, USER_A, 'notion-refresh')).toBeUndefined();
  });
});

describe('webhook events are handled for the account that watches the page', () => {
  const PAGE_B = pageId(2);
  const BLOCK_B = pageId(902);
  /**
   * A and B signed in (same workspace), the webhooks armed. A watches PAGE and B watches PAGE_B; B's
   * connection can see A's page as well, and the deployment's own workspace has a page of the same id.
   */
  async function connected(overrides: Partial<AppConfig> = {}, options: { oauth?: boolean } = {}) {
    const w = setup(overrides);
    const { a, b } = await twoPeople(w);
    // Two subscriptions: `path` is the public connection's, `own` that of the deployment's own integration.
    const path = await connectionWebhook(w);
    const own = await webhook(w);
    record(a.notion);
    record(b.notion);
    record(b.notion, PAGE_B, BLOCK_B, "B's sync");
    record(w.notion);
    await w.app.addWatchedPage(a.write, PAGE);
    await w.app.addWatchedPage(b.write, PAGE_B);
    // Later, in a container that remembers no connection: whichever token is used from here on is fetched, and seen.
    w.clock.advance(301);
    w.fromNowOn();
    // The same stores, seen by a function that was (or was not) given the public connection.
    const app = options.oauth === false ? createApp({ ...w, notionOAuth: undefined }, w.appConfig) : w.app;
    return { ...w, app, a, b, path, own, nw: { a: a.notion, b: b.notion, own: w.notion } };
  }
  type Connected = Awaited<ReturnType<typeof connected>>;
  const untouched = (w: Connected, ...workspaces: Array<keyof Connected['nw']>): void => {
    for (const name of workspaces) expect(w.calls(w.nw[name]), name).toEqual({});
  };
  const live = (person: Person, blockId = BLOCK) => ({ orgId: person.orgId, userId: person.userId, blockId });

  it('reads the page with the connection of the user who registered it and creates the meeting in that account, with the link where that user sees the page', async () => {
    const w = await connected();
    expect(await deliver(w, w.path)).toBe('page_changed');
    expect(w.calls(w.nw.a)).toEqual({ findMeetingBlocks: 1, postBoardLink: 1 });
    // B's connection could read the very same page; it is not asked, and its token is not even fetched.
    untouched(w, 'b', 'own');
    expect(w.orgTokens.reads).toEqual([{ orgId: w.a.orgId, userId: USER_A, provider: 'notion' }]);
    expect(await liveOf(w)).toEqual([live(w.a)]);
    const [meetingId] = await w.meetings.listLiveMeetingIds();
    expect(w.nw.a.boardLinks).toMatchObject([{ pageId: PAGE, blockId: BLOCK, url: expect.stringContaining(`${SITE}/#/m/${meetingId}/`) }]);
    expect((await w.meetings.listMeetings(w.a.orgId, 10)).meetings.map((meeting) => meeting.id)).toEqual([meetingId]);
    expect((await w.meetings.listMeetings(w.b.orgId, 10)).meetings).toEqual([]);
    expect((await w.meetings.listMeetings(DEFAULT_ORG_ID, 10)).meetings).toEqual([]);
  });

  it("never uses A's connection for an event about B's page, nor the deployment's own for either", async () => {
    const w = await connected();
    expect(await deliver(w, w.path, PAGE_B)).toBe('page_changed');
    expect(w.calls(w.nw.b)).toEqual({ findMeetingBlocks: 1, postBoardLink: 1 });
    untouched(w, 'a', 'own');
    expect(w.orgTokens.reads).toEqual([{ orgId: w.b.orgId, userId: USER_B, provider: 'notion' }]);
    expect(await liveOf(w)).toEqual([live(w.b, BLOCK_B)]);
    expect(w.nw.a.boardLinks).toEqual([]);
  });

  it('goes by the page alone: whatever workspace the event names, or none, it is the watching account\'s', async () => {
    const w = await connected();
    for (const workspace of [WS_OTHER, undefined, 'local-workspace', WS_OWN]) expect(await deliver(w, w.path, PAGE, workspace)).toBe('page_changed');
    expect(w.calls(w.nw.a)).toEqual({ findMeetingBlocks: 4, postBoardLink: 1 });
    untouched(w, 'b', 'own');
    expect(await liveOf(w)).toEqual([live(w.a)]);
    // Also where a workspace is the deployment's own: it decides nothing here.
    const own = await connected({ notionWorkspaceId: WS_OWN });
    expect(await deliver(own, own.path, PAGE, WS_OWN)).toBe('page_changed');
    expect(await liveOf(own)).toEqual([live(own.a)]);
  });

  it('ignores an event about a page nobody watches: no call to Notion with any connection, no token read, nothing stored, one log line that names nothing', async () => {
    const w = await connected();
    const before = await keys(w);
    // A page that exists, with a recording meeting, readable by B: but nobody registered it.
    record(w.nw.b, pageId(3), pageId(903));
    expect(await deliver(w, w.path, pageId(3))).toBe('ignore');
    expect(await deliver(w, w.path, pageId(4), undefined)).toBe('ignore');
    untouched(w, 'a', 'b', 'own');
    expect(w.orgTokens.reads).toEqual([]);
    expect(await keys(w)).toEqual(before);
    expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
    expect(w.scheduler.drain()).toEqual([]);
    expect(w.log.entries).toEqual([
      { level: 'info', message: 'webhook event about a page that nobody watches ignored', data: undefined },
      { level: 'info', message: 'webhook event about a page that nobody watches ignored', data: undefined },
    ]);
  });

  it('follows the claim: a page that was given up is nobody\'s, and the next account that registers it gets its events', async () => {
    const w = await connected();
    await w.app.removeWatchedPage(w.a.write, PAGE);
    w.fromNowOn();
    expect(await deliver(w, w.path)).toBe('ignore');
    untouched(w, 'a', 'b', 'own');
    await w.app.addWatchedPage(w.b.write, PAGE);
    w.fromNowOn();
    expect(await deliver(w, w.path)).toBe('page_changed');
    expect(w.calls(w.nw.b)).toEqual({ findMeetingBlocks: 1, postBoardLink: 1 });
    untouched(w, 'a', 'own');
    expect(await liveOf(w)).toEqual([live(w.b)]);
  });

  it('gives the same block id under two accounts and the default org a board each: neither binds, finds or blocks the other', async () => {
    const w = await connected();
    // B watches a page of its own that holds a block with the id of A's block.
    const pageOfB = pageId(5);
    const other = await signIn(w, userIdOf(3), 'ntn_THIRD');
    record(other.notion, pageOfB, BLOCK);
    await w.app.addWatchedPage(other.write, pageOfB);
    w.fromNowOn();
    expect(await deliver(w, w.path)).toBe('page_changed');
    expect(await deliver(w, w.path, pageOfB)).toBe('page_changed');
    expect(await deliver(w, w.own)).toBe('page_changed');
    const expected = [{ orgId: DEFAULT_ORG_ID, userId: '', blockId: BLOCK }, live(w.a), live(other)].sort((x, y) => `${x.orgId}`.localeCompare(`${y.orgId}`));
    expect(await liveOf(w)).toEqual(expected);
    // The keys the three boards are bound by: the default org's as before there were orgs, the others' name their account.
    const bound = async (key: string) => (await w.meetings.getMeeting((await w.meetings.findMeetingIdBySource(key)) as string))?.orgId;
    expect(await bound(`notion:${BLOCK}`)).toBe(DEFAULT_ORG_ID);
    expect(await bound(`org:${w.a.orgId}:notion:${BLOCK}`)).toBe(w.a.orgId);
    expect(await bound(`org:${other.orgId}:notion:${BLOCK}`)).toBe(other.orgId);
    // Each block has its board: a second event creates nothing anywhere.
    expect(await deliver(w, w.path)).toBe('page_changed');
    expect(await deliver(w, w.path, pageOfB)).toBe('page_changed');
    expect(await deliver(w, w.own)).toBe('page_changed');
    expect(await w.meetings.listLiveMeetingIds()).toHaveLength(3);
    for (const notion of [w.nw.a, other.notion, w.nw.own]) expect(w.calls(notion)).toEqual({ findMeetingBlocks: 2, postBoardLink: 1 });
  });

  it("leaves one account's deleted board deleted without keeping another account's page from getting its board", async () => {
    const w = await connected();
    await deliver(w, w.path);
    const [meetingId] = await w.meetings.listLiveMeetingIds();
    await w.app.deleteMeeting(meetingId as string, ADMIN);
    expect(await keys(w, w.a.orgId)).toContain(`deleted-source:org:${w.a.orgId}:notion:${BLOCK}`);
    // The callout was removed with the connection of the user the meeting was created for.
    expect(w.calls(w.nw.a).removeBoardLink).toBe(1);
    expect(await deliver(w, w.path)).toBe('page_changed');
    expect(await liveOf(w)).toEqual([]);
    expect(await deliver(w, w.path, PAGE_B)).toBe('page_changed');
    expect(await liveOf(w)).toEqual([live(w.b, BLOCK_B)]);
    untouched(w, 'own');
  });

  it("takes every event at the URL of the deployment's own integration for the default org's, whatever page it is about: as before there were accounts", async () => {
    const w = await connected();
    let page = 10;
    for (const workspace of [undefined, WS_OWN, WS_OTHER, 'local-workspace', WS]) {
      const pageOfIt = pageId((page += 1));
      w.nw.own.addMeetingBlock({ pageId: pageOfIt, blockId: pageId(100 + page) });
      expect(await deliver(w, w.own, pageOfIt, workspace)).toBe('page_changed');
    }
    // Even the page an account watches: the URL (and the token it is signed with) decides.
    expect(await deliver(w, w.own, PAGE)).toBe('page_changed');
    expect((await liveOf(w)).map((meeting) => [meeting.orgId, meeting.userId])).toEqual(Array.from({ length: 6 }, () => [DEFAULT_ORG_ID, '']));
    expect(w.calls(w.nw.own)).toEqual({ findMeetingBlocks: 6, postBoardLink: 6 });
    untouched(w, 'a', 'b');
    expect(w.orgTokens.reads).toEqual([]);
    expect(w.log.entries.filter((entry) => entry.level !== 'info')).toEqual([]);
  });

  it('each subscription has its own URL and its own token: neither is good at the other', async () => {
    const w = await connected();
    expect(w.path.path).not.toBe(w.own.path);
    // Signed with the token of the other subscription.
    await expectAppError(deliver(w, { path: w.path.path, secret: w.own.secret }), 'unauthorized');
    await expectAppError(deliver(w, { path: w.own.path, secret: w.path.secret }), 'unauthorized');
    await expectAppError(deliver(w, { path: 'no-such-path', secret: w.path.secret }), 'not_found');
    untouched(w, 'a', 'b', 'own');
    expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
    // What an admin sees of the two: each its own token.
    expect(await w.app.setupInfo(ADMIN)).toEqual({
      webhookPathConfigured: true,
      verificationTokenStored: true,
      verificationToken: WEBHOOK_TOKEN,
      connection: { webhookPathConfigured: true, verificationTokenStored: true, verificationToken: CONNECTION_TOKEN },
    });
  });

  it('arming one subscription leaves the other as it is', async () => {
    const w = await connected();
    // A new URL for the connection: the old one is dead, its token forgotten, the handshake open; the integration's still works.
    const { webhookUrl, armedUntil } = await w.app.armConnectionWebhook(ADMIN);
    expect(webhookUrl).toMatch(new RegExp(`^${SITE}/webhooks/notion/[^/]+$`));
    expect(armedUntil).toBe(new Date(Date.parse(w.clock.now()) + 600_000).toISOString());
    await expectAppError(deliver(w, w.path), 'not_found');
    expect(await deliver(w, w.own)).toBe('page_changed');
    expect((await w.app.setupInfo(ADMIN)).connection).toEqual({ webhookPathConfigured: true, verificationTokenStored: false });
    // Before the handshake nothing signed is accepted at the new URL; one handshake is, within the window.
    const renewed = { path: webhookUrl.slice(webhookUrl.lastIndexOf('/') + 1), secret: 'secret_second_token_of_the_connection' };
    await expectAppError(deliver(w, renewed), 'unauthorized');
    expect(await w.app.handleWebhook(renewed.path, JSON.stringify({ verification_token: renewed.secret }), undefined)).toBe('verification');
    await expectAppError(w.app.handleWebhook(renewed.path, JSON.stringify({ verification_token: 'secret_of_an_attacker' }), undefined), 'unauthorized');
    expect(await deliver(w, renewed)).toBe('page_changed');
    // And the other way round: a new URL for the integration does not touch the connection's.
    await w.app.armWebhook(ADMIN);
    await expectAppError(deliver(w, w.own), 'not_found');
    expect(await deliver(w, renewed, PAGE_B)).toBe('page_changed');
    expect(await w.app.setupInfo(ADMIN)).toEqual({
      webhookPathConfigured: true,
      verificationTokenStored: false,
      connection: { webhookPathConfigured: true, verificationTokenStored: true, verificationToken: renewed.secret },
    });
  });

  it('refuses a handshake at the connection URL outside its window, and logs no path, token or URL when arming', async () => {
    const w = setup();
    const { webhookUrl } = await w.app.armConnectionWebhook(ADMIN);
    const path = webhookUrl.slice(webhookUrl.lastIndexOf('/') + 1);
    expect(w.log.entries).toEqual([{ level: 'info', message: 'webhook url renewed, handshake armed', data: { armedUntil: expect.any(String), subscription: 'connection' } }]);
    expect(JSON.stringify(w.log.entries)).not.toContain(path);
    expect(await keys(w)).toEqual(['notion.connection.handshakeArmedUntil', 'notion.connection.webhookPathHash']);
    expect(await w.config.get('notion.connection.webhookPathHash')).toBe(hashKey(path));
    w.clock.advance(600);
    await expectAppError(w.app.handleWebhook(path, JSON.stringify({ verification_token: CONNECTION_TOKEN }), undefined), 'unauthorized');
    expect(await w.config.get('notion.connection.verificationToken')).toBeUndefined();
    // The integration's subscription is told apart in the log by having no name, as before.
    await w.app.armWebhook(ADMIN);
    expect(w.log.entries.at(-1)).toEqual({ level: 'info', message: 'webhook url renewed, handshake armed', data: { armedUntil: expect.any(String) } });
  });

  it('only an admin arms the connection webhook, and only where the public connection is configured', async () => {
    const w = setup();
    await expectAppError(w.app.armConnectionWebhook(undefined), 'unauthorized');
    await expectAppError(w.app.armConnectionWebhook('wrong'), 'unauthorized');
    expect(await keys(w)).toEqual([]);
    const off = setup({}, { oauth: false });
    await expectAppError(off.app.armConnectionWebhook(ADMIN), 'not_found');
    await expectAppError(off.app.armConnectionWebhook('wrong'), 'unauthorized');
    expect(await keys(off)).toEqual([]);
    // Without the public connection the admin sees what was always shown, and nothing of a connection.
    expect(await off.app.setupInfo(ADMIN)).toEqual({ webhookPathConfigured: false, verificationTokenStored: false });
    expect(await w.app.setupInfo(ADMIN)).toEqual({ webhookPathConfigured: false, verificationTokenStored: false, connection: { webhookPathConfigured: false, verificationTokenStored: false } });
  });

  it("without the public connection its webhook URL does not exist, even one that was armed before; the integration's works as ever", async () => {
    const w = await connected({}, { oauth: false });
    await expectAppError(deliver(w, w.path), 'not_found');
    await expectAppError(w.app.handleWebhook(w.path.path, JSON.stringify({ verification_token: 'secret_x' }), undefined), 'not_found');
    untouched(w, 'a', 'b', 'own');
    expect(await deliver(w, w.own, PAGE, undefined)).toBe('page_changed');
    expect(await liveOf(w)).toEqual([{ orgId: DEFAULT_ORG_ID, userId: '', blockId: BLOCK }]);
    expect(w.calls(w.nw.own)).toEqual({ findMeetingBlocks: 1, postBoardLink: 1 });
  });

  it('acts on a delivery once, and on a retry of one that failed', async () => {
    const w = await connected();
    const eventId = 'aaaaaaaa-0000-4000-8000-0000000000ff';
    w.nw.a.failures.findMeetingBlocks = new Error('Notion is down');
    expect(await failure(deliver(w, w.path, PAGE, WS, eventId))).toEqual(new Error('Notion is down'));
    delete w.nw.a.failures.findMeetingBlocks;
    expect(await deliver(w, w.path, PAGE, WS, eventId)).toBe('page_changed');
    expect(await deliver(w, w.path, PAGE, WS, eventId)).toBe('ignore');
    expect(w.calls(w.nw.a)).toEqual({ findMeetingBlocks: 2, postBoardLink: 1 });
    untouched(w, 'b', 'own');
  });

  it("fails an event about a page whose registering user has no connection any more, without borrowing anybody's: not even one that can read the page", async () => {
    const w = await connected();
    await w.app.disconnectNotion(w.a.write);
    w.fromNowOn();
    expect(await failure(deliver(w, w.path))).toBeInstanceOf(OrgNotConnectedError);
    untouched(w, 'a', 'b', 'own');
    expect(w.orgTokens.reads).toEqual([{ orgId: w.a.orgId, userId: USER_A, provider: 'notion' }]);
    expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
  });
});

describe('the sweep reads the watched pages of the accounts, within a budget', () => {
  /** People `1..count`, each with an account and a connection of their own, watching `pages(n)` pages that each hold a recording block. */
  async function orgs(count: number, pages: (n: number) => number, overrides: Partial<AppConfig> = {}) {
    const w = setup({ maxLiveMeetingsPerOrg: 1000, ...overrides });
    const list: Array<{ orgId: string; person: Person; notion: FakeNotion; pages: string[] }> = [];
    for (let n = 1; n <= count; n += 1) {
      const person = await signIn(w, userIdOf(n), `ntn_ORG-${n}`);
      // (A paid plan: the free one has 2 live boards at once, and this is about the sweep.)
      await w.app.setAccountPlan(ADMIN, person.orgId, { plan: 'business' });
      const watched = Array.from({ length: pages(n) }, (_, i) => pageId(n * 100 + i + 1));
      for (const page of watched) {
        record(person.notion, page, page.replace(/^0/, 'b'));
        await w.app.addWatchedPage(person.write, page);
      }
      list.push({ orgId: person.orgId, person, notion: person.notion, pages: watched });
    }
    // The sweep serves the accounts in the order of their ids.
    list.sort((x, y) => x.orgId.localeCompare(y.orgId));
    // Later, in a container that remembers no connection: whichever token is used from here on is fetched, and seen.
    w.clock.advance(301);
    w.fromNowOn();
    w.scheduler.drain();
    /** The pages one sweep read, per account (in the fixture's order), and how many meetings it created. */
    const sweep = async (): Promise<{ read: string[][]; created: number }> => {
      const spies = list.map((org) => vi.spyOn(org.notion, 'findMeetingBlocks'));
      const created = await w.app.sweep();
      const read = spies.map((spy) => spy.mock.calls.map(([page]) => page as string));
      for (const spy of spies) spy.mockRestore();
      return { read, created: created.length };
    };
    return { ...w, list, sweep };
  }
  const counts = (read: string[][]): number[] => read.map((pages) => pages.length);

  it('has the documented budget', () => {
    expect({ SWEEP_WATCH_READS, SWEEP_WATCH_READS_PER_ORG, SWEEP_WATCH_ORGS }).toEqual({ SWEEP_WATCH_READS: 16, SWEEP_WATCH_READS_PER_ORG: 4, SWEEP_WATCH_ORGS: 16 });
  });

  it("reads an account's watched pages with the connection of the user who registered them and creates the meetings in that account; the workspace-wide query is the default org's alone", async () => {
    const w = await orgs(2, () => 2);
    record(w.notion, PAGE, BLOCK);
    const { read, created } = await w.sweep();
    expect(read).toEqual(w.list.map((org) => org.pages));
    expect(created).toBe(5);
    for (const org of w.list) {
      expect(w.calls(org.notion)).toEqual({ findMeetingBlocks: 2, postBoardLink: 2 });
      const found = (await w.meetings.listMeetings(org.orgId, 10)).meetings;
      expect(found.map((meeting) => (meeting.source as { pageId: string }).pageId).sort()).toEqual(org.pages);
      expect(found.map((meeting) => meeting.connectionUserId)).toEqual([org.person.userId, org.person.userId]);
    }
    // Each account's token was fetched for its own user, and no other.
    expect(w.orgTokens.reads).toEqual(w.list.map((org) => ({ orgId: org.orgId, userId: org.person.userId, provider: 'notion' })));
    // The default org: the query, as before; no page of it is read one by one.
    expect(w.calls(w.notion)).toEqual({ listRecentMeetingBlocks: 1, postBoardLink: 1 });
    expect((await w.meetings.listMeetings(DEFAULT_ORG_ID, 10)).meetings).toHaveLength(1);
    // Every block has its board: the next sweep creates nothing.
    expect((await w.sweep()).created).toBe(0);
  });

  it('reads at most 4 pages of one account per sweep, and goes on where it stopped, round and round', async () => {
    const w = await orgs(1, () => 6);
    const { pages } = w.list[0] as (typeof w.list)[number];
    expect((await w.sweep()).read).toEqual([pages.slice(0, 4)]);
    expect((await w.sweep()).read).toEqual([[pages[4], pages[5], pages[0], pages[1]]]);
    expect((await w.sweep()).read).toEqual([pages.slice(2, 6)]);
    expect((await w.sweep()).read).toEqual([pages.slice(0, 4)]);
  });

  it('reads each page of an account with fewer than 4 once per sweep, not twice', async () => {
    const w = await orgs(3, (n) => n);
    const expected = w.list.map((org) => org.pages);
    expect((await w.sweep()).read).toEqual(expected);
    expect((await w.sweep()).read).toEqual(expected);
    // Exactly as many as the budget of one account: all four, once.
    const four = await orgs(1, () => 4);
    expect(counts((await four.sweep()).read)).toEqual([4]);
    expect(counts((await four.sweep()).read)).toEqual([4]);
  });

  it('reads at most 16 pages per sweep in all, and starts the next sweep with the account after the last one served', async () => {
    const w = await orgs(6, () => 20);
    expect(counts((await w.sweep()).read)).toEqual([4, 4, 4, 4, 0, 0]);
    expect(counts((await w.sweep()).read)).toEqual([4, 4, 0, 0, 4, 4]);
    expect(counts((await w.sweep()).read)).toEqual([0, 0, 4, 4, 4, 4]);
    expect(counts((await w.sweep()).read)).toEqual([4, 4, 4, 4, 0, 0]);
  });

  it('never reads more pages in one sweep than the budget, also when the shares do not add up to it', async () => {
    // Five accounts take 3 each (15); one page is left of the 16 for the sixth.
    const w = await orgs(6, () => 3);
    expect(counts((await w.sweep()).read)).toEqual([3, 3, 3, 3, 3, 1]);
  });

  it('remembers where it stopped under the documented keys', async () => {
    const w = await orgs(2, () => 6);
    await w.sweep();
    expect(await w.config.get('sweep.notion.orgCursor')).toBe('0');
    for (const org of w.list) expect(await w.config.forOrg(org.orgId).get('notion.watchCursor')).toBe('4');
  });

  it('serves every account equally often, however many pages the others watch', async () => {
    const w = await orgs(5, (n) => (n === 1 ? 20 : 1));
    const total = [0, 0, 0, 0, 0];
    for (let run = 0; run < 10; run += 1) {
      const read = counts((await w.sweep()).read);
      read.forEach((n, i) => (total[i] = (total[i] as number) + n));
      // 8 pages are wanted per sweep, 16 are allowed: nobody waits.
      expect(read.reduce((sum, n) => sum + n, 0)).toBe(8);
    }
    expect(total.sort((x, y) => x - y)).toEqual([10, 10, 10, 10, 40]);
  });

  it('serves 17 accounts in turn when one sweep cannot serve them all', async () => {
    const w = await orgs(17, () => 1);
    const first = counts((await w.sweep()).read);
    expect(first).toEqual([...Array.from({ length: 16 }, () => 1), 0]);
    const second = counts((await w.sweep()).read);
    expect(second).toEqual([...Array.from({ length: 15 }, () => 1), 0, 1]);
  });

  it('gives at most 16 accounts a turn per sweep, even when they have nothing to read', async () => {
    const w = await orgs(17, () => 1);
    // All but the last stopped watching their page (they stay on the sweep's list).
    for (const org of w.list.slice(0, 16)) await w.app.removeWatchedPage(org.person.write, org.pages[0] as string);
    expect(counts((await w.sweep()).read)).toEqual(Array.from({ length: 17 }, () => 0));
    expect(counts((await w.sweep()).read)).toEqual([...Array.from({ length: 16 }, () => 0), 1]);
  });

  it('ends the turn of an account at a page that cannot be read, logs it without the page, and serves the others; the next turn starts after that page', async () => {
    const w = await orgs(2, () => 3);
    const [bad, good] = w.list as [(typeof w.list)[number], (typeof w.list)[number]];
    const original = bad.notion.findMeetingBlocks.bind(bad.notion);
    bad.notion.findMeetingBlocks = async (page, hints) => {
      if (page === bad.pages[1]) throw Object.assign(new Error(`cannot read ${page}`), { name: 'NotionHttpError' });
      return original(page, hints);
    };
    const first = await w.sweep();
    expect(first.read).toEqual([[bad.pages[0], bad.pages[1]], good.pages]);
    expect(first.created).toBe(4);
    expect(w.log.entries.filter((entry) => entry.level !== 'info')).toEqual([{ level: 'warn', message: 'reading a watched page failed', data: { orgId: bad.orgId, error: 'NotionHttpError' } }]);
    // The page after the unreadable one is not held up by it.
    const second = await w.sweep();
    expect(second.read).toEqual([[bad.pages[2], bad.pages[0], bad.pages[1]], good.pages]);
    expect(second.created).toBe(1);
  });

  it('makes no request for a user whose connection is gone, with that connection or any other; it costs the account one page of its turn', async () => {
    const w = await orgs(5, () => 4);
    const [gone, ...rest] = w.list as [(typeof w.list)[number], ...typeof w.list];
    await w.app.disconnectNotion(gone.person.write);
    w.fromNowOn();
    // 1 (the page that could not be read) + 4 + 4 + 4 = 13 of the 16: three are left for the last account.
    expect(counts((await w.sweep()).read)).toEqual([0, 4, 4, 4, 3]);
    expect(w.log.entries.filter((entry) => entry.level === 'warn')).toEqual([{ level: 'warn', message: 'reading a watched page failed', data: { orgId: gone.orgId, error: 'OrgNotConnectedError' } }]);
    expect(w.calls(gone.notion)).toEqual({});
    expect(w.calls(w.notion)).toEqual({ listRecentMeetingBlocks: 1 });
    expect(await w.config.forOrg(gone.orgId).get('notion.watchCursor')).toBe('1');
    for (const org of rest.slice(0, 3)) expect((await w.meetings.listMeetings(org.orgId, 10)).meetings).toHaveLength(4);
    // The pages stay registered and claimed: signing in again is all it takes.
    expect((await w.app.listWatchedPages(gone.person.read)).pages.map((page) => page.pageId)).toEqual(gone.pages);
    expect(await w.config.get(`claim:notion:${gone.pages[0]}`)).toBe(JSON.stringify({ orgId: gone.orgId, userId: gone.person.userId }));
  });

  it('reads a page only for the account that holds its claim: one it merely lists is passed by without a request, and counted', async () => {
    const w = await orgs(2, () => 3);
    const [first, second] = w.list as [(typeof w.list)[number], (typeof w.list)[number]];
    // (No route leaves such a state behind; a crash between two writes could.) The first account's second page is claimed by the other, and its third by nobody.
    await w.config.set(`claim:notion:${first.pages[1]}`, JSON.stringify({ orgId: second.orgId, userId: second.person.userId }));
    await w.config.delete(`claim:notion:${first.pages[2]}`);
    record(second.notion, first.pages[1], pageId(999));
    const { read, created } = await w.sweep();
    expect(read).toEqual([[first.pages[0]], second.pages]);
    expect(created).toBe(4);
    expect(await w.config.forOrg(first.orgId).get('notion.watchCursor')).toBe('0');
    expect((await w.meetings.listMeetings(first.orgId, 10)).meetings).toHaveLength(1);
    // Passing a page by is no failure: nothing is logged for it.
    expect(warnings(w)).toEqual([]);
  });

  it("serves the accounts before the default org's query, whose failure fails the sweep as it always did", async () => {
    const w = await orgs(2, () => 1);
    w.notion.failures.listRecentMeetingBlocks = new Error('permission_denied');
    expect(await failure(w.app.sweep())).toEqual(new Error('permission_denied'));
    for (const org of w.list) expect((await w.meetings.listMeetings(org.orgId, 10)).meetings).toHaveLength(1);
  });

  it('does nothing for accounts when none watches a page: the sweep is the one of a deployment without accounts', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    record(a.notion);
    record(w.notion);
    w.fromNowOn();
    const before = await keys(w);
    expect(await w.app.sweep()).toHaveLength(1);
    expect(w.calls(a.notion)).toEqual({});
    expect(w.orgTokens.reads).toEqual([]);
    expect(w.calls(w.notion)).toEqual({ listRecentMeetingBlocks: 1, postBoardLink: 1 });
    expect(await keys(w)).toEqual(before);
  });

  it('leaves an account that watches nothing any more alone', async () => {
    const w = await orgs(1, () => 1);
    const [org] = w.list as [(typeof w.list)[number]];
    await w.app.removeWatchedPage(org.person.write, org.pages[0] as string);
    const before = await keys(w, org.orgId);
    expect(counts((await w.sweep()).read)).toEqual([0]);
    expect(await keys(w, org.orgId)).toEqual(before);
    expect(before).not.toContain('notion.watchCursor');
    expect(w.calls(org.notion)).toEqual({});
  });

  it('sweeps an account whose list shrank below where its last turn stopped', async () => {
    const w = await orgs(1, () => 6);
    const [org] = w.list as [(typeof w.list)[number]];
    await w.sweep();
    for (const page of org.pages.slice(1)) await w.app.removeWatchedPage(org.person.write, page);
    expect((await w.sweep()).read).toEqual([[org.pages[0]]]);
  });

  it('carries on among the accounts after some of them were deleted', async () => {
    const w = await orgs(6, () => 20);
    await w.sweep();
    await w.sweep();
    for (const org of w.list.slice(1)) await deleteForGood(w, org.person);
    expect(counts((await w.sweep()).read)).toEqual([4, 0, 0, 0, 0, 0]);
  });
});

describe('the cap on live boards is per account', () => {
  async function capped(cap: number) {
    const w = setup({ maxLiveMeetingsPerOrg: cap });
    const { a, b } = await twoPeople(w);
    const path = await connectionWebhook(w);
    let n = 0;
    /** One more recording page that the person registers, and Notion's event for it. */
    const meet = async (person: Person): Promise<string> => {
      const page = pageId((n += 1));
      record(person.notion, page, page.replace(/^0/, 'b'));
      await w.app.addWatchedPage(person.write, page);
      w.fromNowOn();
      await deliver(w, path, page);
      return page;
    };
    return { ...w, a, b, path, meet };
  }
  const meetingsOf = async (w: World, person: Person) => (await w.meetings.listMeetings(person.orgId, 10)).meetings;

  it('counts no board whose meeting is gone, though it is still listed as live', async () => {
    const w = await capped(2);
    await w.meet(w.a);
    const live = w.meetings.listLiveMeetingIds.bind(w.meetings);
    vi.spyOn(w.meetings, 'listLiveMeetingIds').mockImplementation(async () => [...(await live()), 'gone-meeting']);
    await w.meet(w.a);
    expect(await meetingsOf(w, w.a)).toHaveLength(2);
  });

  it('gives an account at its cap no further board, without a write to Notion for it, while another account still gets its boards', async () => {
    const w = await capped(2);
    await w.meet(w.a);
    await w.meet(w.a);
    const refused = await w.meet(w.a);
    // The page was read (that is how the block was found), nothing was written, no meeting made, no tick queued.
    expect(w.calls(w.a.notion)).toEqual({ findMeetingBlocks: 1 });
    expect(await meetingsOf(w, w.a)).toHaveLength(2);
    expect(w.log.entries.filter((entry) => entry.level === 'warn')).toEqual([
      { level: 'warn', message: 'too many live boards of the org: this meeting gets none for now', data: { orgId: w.a.orgId } },
    ]);
    // A at its cap does not keep B from its boards.
    await w.meet(w.b);
    await w.meet(w.b);
    expect(await meetingsOf(w, w.b)).toHaveLength(2);
    await w.meet(w.b);
    expect(await meetingsOf(w, w.b)).toHaveLength(2);

    // Once one of A's boards ended, the meeting that was refused gets its board with the next event.
    const [first] = await meetingsOf(w, w.a);
    await w.meetings.commit({ ...(first as NonNullable<typeof first>), status: 'ended', writeCount: (first?.writeCount as number) + 1 }, first?.writeCount as number, []);
    expect(await deliver(w, w.path, refused)).toBe('page_changed');
    expect(await meetingsOf(w, w.a)).toHaveLength(3);
  });

  it("counts only the account's own live boards: B's do not use up A's cap", async () => {
    const w = await capped(1);
    await w.meet(w.b);
    await w.meet(w.a);
    expect(await liveOf(w)).toHaveLength(2);
    expect(w.log.entries.filter((entry) => entry.level === 'warn')).toEqual([]);
  });

  it('does not cap the default org', async () => {
    const w = setup({ maxLiveMeetingsPerOrg: 1 });
    const path = await webhook(w);
    for (const n of [1, 2, 3]) {
      record(w.notion, pageId(n), pageId(n).replace(/^0/, 'b'));
      await deliver(w, path, pageId(n), WS_OWN);
    }
    expect((await w.meetings.listMeetings(DEFAULT_ORG_ID, 10)).meetings).toHaveLength(3);
    expect(w.log.entries.filter((entry) => entry.level === 'warn')).toEqual([]);
  });

  it('the free plan has at most 2 live boards at once, whatever the operator allows an account; a paid plan has what the operator allows', async () => {
    const w = await capped(4);
    await w.meet(w.a);
    await w.meet(w.a);
    const third = await w.meet(w.a);
    expect(await meetingsOf(w, w.a)).toHaveLength(2);
    expect(w.log.entries.filter((entry) => entry.level === 'warn')).toEqual([
      { level: 'warn', message: 'too many live boards of the org: this meeting gets none for now', data: { orgId: w.a.orgId } },
    ]);
    await w.app.setAccountPlan(ADMIN, w.a.orgId, { plan: 'personal' });
    expect(await deliver(w, w.path, third)).toBe('page_changed');
    await w.meet(w.a);
    expect(await meetingsOf(w, w.a)).toHaveLength(4);
    await w.meet(w.a);
    expect(await meetingsOf(w, w.a)).toHaveLength(4);
  });

  it('the operator\'s cap per account holds for the free plan too when it is the lower one', async () => {
    const w = await capped(1);
    await w.meet(w.a);
    await w.meet(w.a);
    expect(await meetingsOf(w, w.a)).toHaveLength(1);
  });

  it('the accounts on the free plan together have at most as many live boards as the operator set; the boards of the default org neither count nor are capped', async () => {
    const w = setup({ maxLiveAccountMeetings: 2 });
    const { a, b } = await twoPeople(w);
    const own = await webhook(w);
    const path = await connectionWebhook(w);
    const page = (n: number) => [pageId(n), pageId(n).replace(/^0/, 'b')] as const;
    const meet = async (person: Person, n: number) => {
      record(person.notion, ...page(n));
      await w.app.addWatchedPage(person.write, pageId(n));
      await deliver(w, path, pageId(n));
    };
    for (const n of [1, 2, 3]) {
      record(w.notion, ...page(n));
      await deliver(w, own, pageId(n), WS_OWN);
    }
    await meet(a, 4);
    await meet(b, 5);
    w.fromNowOn();
    await meet(b, 6);
    expect((await liveOf(w)).length).toBe(5);
    expect(w.log.entries.filter((entry) => entry.level === 'warn')).toEqual([
      { level: 'warn', message: 'too many live boards of the accounts on the free plan: this meeting gets none for now', data: { orgId: b.orgId } },
    ]);
    expect(w.calls(b.notion).postBoardLink).toBeUndefined();
    // The default org still gets its boards.
    record(w.notion, ...page(7));
    await deliver(w, own, pageId(7), WS_OWN);
    expect((await w.meetings.listMeetings(DEFAULT_ORG_ID, 10)).meetings).toHaveLength(4);
    // Once a board of any account ended there is room again.
    const [first] = (await w.meetings.listMeetings(a.orgId, 10)).meetings;
    await w.meetings.commit({ ...(first as NonNullable<typeof first>), status: 'ended', writeCount: (first?.writeCount as number) + 1 }, first?.writeCount as number, []);
    await deliver(w, path, pageId(6));
    expect((await w.meetings.listMeetings(b.orgId, 10)).meetings).toHaveLength(2);
  });

  it('an account that pays is never refused a board because the free ones filled theirs, and its boards take no room of theirs', async () => {
    const w = setup({ maxLiveAccountMeetings: 2 });
    const { a, b } = await twoPeople(w);
    const paid = await signIn(w, userIdOf(3), 'ntn_ACCESS-TOKEN-OF-WHO-PAYS');
    await w.app.setAccountPlan(ADMIN, paid.orgId, { plan: 'business' });
    const path = await connectionWebhook(w);
    let n = 0;
    const meet = async (person: Person) => {
      n += 1;
      record(person.notion, pageId(n), pageId(n).replace(/^0/, 'b'));
      await w.app.addWatchedPage(person.write, pageId(n));
      await deliver(w, path, pageId(n));
    };
    const liveBoards = async (person: Person) => (await liveOf(w)).filter((meeting) => meeting.orgId === person.orgId).length;
    // Three boards of the one that pays: more than the free plans may have together, and none of theirs.
    for (let board = 0; board < 3; board += 1) await meet(paid);
    await meet(a);
    await meet(b);
    expect([await liveBoards(paid), await liveBoards(a), await liveBoards(b)]).toEqual([3, 1, 1]);
    // The free plans are full now; the one that pays is not.
    w.fromNowOn();
    await meet(b);
    await meet(paid);
    expect([await liveBoards(paid), await liveBoards(a), await liveBoards(b)]).toEqual([4, 1, 1]);
    expect(w.log.entries.filter((entry) => entry.level === 'warn')).toEqual([
      { level: 'warn', message: 'too many live boards of the accounts on the free plan: this meeting gets none for now', data: { orgId: b.orgId } },
    ]);
    // Its own limit still holds for it (the operator's cap per account).
    for (let board = 0; board < 8; board += 1) await meet(paid);
    expect(await liveBoards(paid)).toBe(w.appConfig.maxLiveMeetingsPerOrg);
  });

  it('holds for boards the sweep would make as well', async () => {
    const w = await capped(1);
    for (const n of [1, 2]) {
      record(w.a.notion, pageId(n), pageId(n).replace(/^0/, 'b'));
      await w.app.addWatchedPage(w.a.write, pageId(n));
    }
    w.fromNowOn();
    expect(await w.app.sweep()).toHaveLength(1);
    expect(await meetingsOf(w, w.a)).toHaveLength(1);
    expect(w.calls(w.a.notion)).toEqual({ findMeetingBlocks: 2, postBoardLink: 1 });
  });
});
