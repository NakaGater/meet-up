/**
 * Teams, through the app's public surface: an account has members (owners and plain members), people join
 * it with an invite link, a watched page has a reader and can be handed over, and deleting an account is
 * scheduled before it happens. The rules that run through all of it:
 *  - what a caller may do follows from the session alone (the authorisation table at the end has every
 *    route of a signed-in person against every kind of caller);
 *  - nothing of one account ever reaches another;
 *  - membership widens nobody's view: a person is given the meetings of the pages THEY read, and of a
 *    colleague's page only that it is watched and by whom.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hashKey } from '../core/auth.js';
import type { ConfigStore } from '../core/ports.js';
import type { Meeting } from '../core/types.js';
import { meeting as fixtureMeeting } from '../core/fixture.test.helper.js';
import { DELETION_SCHEDULED, ERASURE_BEGUN, LAST_OWNER, NO_DELETION, READER_CANNOT_READ } from './accounts.js';
import type { SessionCaller } from './accounts.js';
import { JOINED, createApp } from './app.js';
import { BOARD_COUNT_MAX, BOARD_COUNT_PAGE, DELETION_GRACE_SECONDS, INVITE_SECONDS, LINK_RETRY_SECONDS, MAX_INVITES, MAX_MEMBERS, OAUTH_STATE_SECONDS, ROTATE_LINKS_PAGE, STALE_CLAIM_SECONDS, TITLE_BUDGET_MS } from './config.js';
import {
  ADMIN,
  BLOCK,
  CONNECTED,
  FAILED,
  PAGE,
  SITE,
  TOKEN_A,
  TOKEN_B,
  USER_A,
  USER_B,
  attemptSignIn,
  connectionWebhook,
  deleteForGood,
  deliver,
  endLive,
  expectAppError,
  inviteToken,
  joinAs,
  joinUrl,
  justBefore,
  keys,
  liveOf,
  pageId,
  reading,
  record,
  refusals,
  register,
  setup,
  signIn,
  userIdOf,
  writing,
} from './accounts.test.helper.js';
import type { Person, World } from './accounts.test.helper.js';

const DAY = 24 * 3600;
const PAGE_2 = pageId(2);
const PAGE_3 = pageId(3);
const USER_C = userIdOf(3);
const USER_D = userIdOf(4);
const USER_E = userIdOf(5);
const TOKEN_C = 'ntn_ACCESS-TOKEN-OF-C-do-not-leak';
const TOKEN_D = 'ntn_ACCESS-TOKEN-OF-D-do-not-leak';
const TOKEN_E = 'ntn_ACCESS-TOKEN-OF-E-do-not-leak';
/** Enough transcript for a summarizer call at once. */
const SPEECH = 'あ'.repeat(600);

/**
 * Two teams. Ann (owner) and Bob (member) are one account; Cid (owner) and Dee (member) another. Each of
 * the four has a connection of their own.
 */
async function teams() {
  const w = setup();
  const a = await signIn(w, USER_A, TOKEN_A, { userName: 'Ann' });
  const b = await joinAs(w, a, USER_B, TOKEN_B, { userName: 'Bob' });
  const c = await signIn(w, USER_C, TOKEN_C, { userName: 'Cid' });
  const d = await joinAs(w, c, USER_D, TOKEN_D, { userName: 'Dee' });
  const hook = await connectionWebhook(w);
  return { ...w, a, b, c, d, hook };
}
type Teams = Awaited<ReturnType<typeof teams>>;

/** Everything stored of the account `orgId` and for the people `userIds`: its key space, what names it system-wide, the tokens, the meetings. */
async function stateOf(w: World, orgId: string, userIds: string[]): Promise<string> {
  // (`org_id-2` is not named by `org_id-21`.)
  const named = new RegExp(`${orgId}(?!\\d)`);
  const system = (await w.config.list('')).filter((entry) => !entry.key.startsWith('oauth:') && (named.test(entry.key) || named.test(entry.value) || userIds.some((id) => entry.key.includes(id))));
  const tokens = [];
  for (const userId of userIds) for (const kind of ['notion', 'notion-refresh'] as const) tokens.push(await w.orgTokens.get(orgId, userId, kind));
  w.orgTokens.reads.length = 0;
  const { meetings } = await w.meetings.listMeetings(orgId, 100);
  return JSON.stringify({ space: await w.config.forOrg(orgId).list(''), system, tokens, meetings });
}

/** A meeting of an account, stored directly: from page `n`, created for `userId`. */
async function store(w: World, orgId: string, userId: string, n: number, over: Partial<Meeting> = {}): Promise<Meeting> {
  const createdAt = new Date(Date.parse('2026-02-01T00:00:00.000Z') + n * 60_000).toISOString();
  const meeting: Meeting = {
    ...fixtureMeeting,
    id: `m-${orgId}-${n}`,
    orgId,
    connectionUserId: userId,
    title: `Meeting ${n}`,
    status: 'ended',
    source: { type: 'notion', pageId: pageId(n), blockId: pageId(900 + n) },
    editKeyHash: hashKey(`key-${n}`),
    createdAt,
    ...over,
  };
  expect(await w.meetings.createMeeting(meeting, undefined)).toBe(true);
  return meeting;
}

/** Plays the tick queue once: every tick that is waiting runs, one after the other. */
async function pump(w: World): Promise<void> {
  for (const tick of w.scheduler.drain()) await w.app.tick(tick.meetingId, tick.seq);
}

/** An invitation written into the store by hand (no expiry of the row itself): what the server's own checks make of it. */
async function plant(w: World, orgId: string, token: string, expiresAt: string): Promise<void> {
  await w.config.set(`invite:${hashKey(token)}`, JSON.stringify({ orgId, id: `planted-${token}`, expiresAt }));
}

/** Forces an interleaving: `action` runs once, right before the first token of `userId` is stored. */
function beforeTokenOf(w: World, userId: string, action: () => Promise<unknown>): void {
  const put = w.orgTokens.put.bind(w.orgTokens);
  let pending = true;
  w.orgTokens.put = async (...args) => {
    if (pending && args[1] === userId) {
      pending = false;
      await action();
    }
    return put(...args);
  };
}
const TOKEN_KINDS = ['notion', 'notion-refresh', 'slack'] as const;
/** What is kept of `userId`'s connections in account `orgId`: nothing, when all is well with somebody who does not belong to it. */
async function tokensOf(w: World, orgId: string, userId: string): Promise<Array<string | undefined>> {
  const found = [];
  for (const kind of TOKEN_KINDS) found.push(await w.orgTokens.get(orgId, userId, kind));
  return found;
}
const NO_TOKENS = [undefined, undefined, undefined];

const membersOf = async (w: World, person: Person) => (await w.app.listMembers(person.read)).members;
const pagesOf = async (w: World, person: Person) => (await w.app.listWatchedPages(person.read)).pages;
const titlesOf = async (w: World, person: Person) => (await w.app.listMyMeetings(person.read)).meetings.map((meeting) => meeting.title);

describe('an invitation', () => {
  it('is a link with a random token of which the server keeps only the SHA-256, good for 7 days; no address is asked for or stored', async () => {
    expect(INVITE_SECONDS).toBe(7 * DAY);
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    const before = await keys(w);
    const { invite, url } = await w.app.createInvite(a.write);
    const token = url.slice(url.indexOf('#join=') + 6);
    expect(url).toBe(`${SITE}/account.html#join=${token}`);
    expect(invite).toEqual({ id: expect.any(String), createdAt: w.clock.now(), expiresAt: '2026-01-08T00:00:00.000Z' });
    expect(invite.id).not.toBe(token);
    // What is stored: the hash system-wide (it leads to the account), and the entry the owners list.
    expect((await keys(w)).filter((key) => !before.includes(key))).toEqual([`invite:${hashKey(token)}`]);
    expect(await w.config.get(`invite:${hashKey(token)}`)).toBe(JSON.stringify({ orgId: a.orgId, id: invite.id, expiresAt: invite.expiresAt }));
    expect(await w.config.forOrg(a.orgId).get(`invite:${invite.id}`)).toBe(JSON.stringify({ hash: hashKey(token), createdAt: invite.createdAt, expiresAt: invite.expiresAt }));
    const stored = JSON.stringify([await w.config.list(''), await w.config.forOrg(a.orgId).list(''), w.log.entries]);
    expect(stored).not.toContain(token);
    expect(await w.app.listInvites(a.read)).toEqual({ invites: [invite] });
    expect(w.log.entries.at(-1)).toEqual({ level: 'info', message: 'invitation made', data: { orgId: a.orgId } });
    // Both rows go by themselves when the 7 days are over.
    w.clock.advance(7 * DAY - 1);
    expect(await w.config.get(`invite:${hashKey(token)}`)).toBeDefined();
    expect(await w.config.forOrg(a.orgId).get(`invite:${invite.id}`)).toBeDefined();
    w.clock.advance(1);
    expect(await w.config.get(`invite:${hashKey(token)}`)).toBeUndefined();
    expect(await w.config.forOrg(a.orgId).get(`invite:${invite.id}`)).toBeUndefined();
  });

  it('is listed with the others that are outstanding, oldest first, without anything a link could be made from', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    const space = w.config.forOrg(a.orgId);
    // (By hand: the ids sort the other way round than the times.)
    await space.set('invite:z-first', JSON.stringify({ hash: 'h1', createdAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-08T00:00:00.000Z' }));
    await space.set('invite:m-second', JSON.stringify({ hash: 'h2', createdAt: '2026-01-01T00:00:01.000Z', expiresAt: '2026-01-08T00:00:01.000Z' }));
    await space.set('invite:a-third', JSON.stringify({ hash: 'h3', createdAt: '2026-01-01T00:00:02.000Z', expiresAt: '2026-01-08T00:00:02.000Z' }));
    await space.set('invite:b-over', JSON.stringify({ hash: 'h4', createdAt: '2025-12-25T00:00:00.000Z', expiresAt: w.clock.now() }));
    expect(await w.app.listInvites(a.read)).toEqual({
      invites: [
        { id: 'z-first', createdAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-08T00:00:00.000Z' },
        { id: 'm-second', createdAt: '2026-01-01T00:00:01.000Z', expiresAt: '2026-01-08T00:00:01.000Z' },
        { id: 'a-third', createdAt: '2026-01-01T00:00:02.000Z', expiresAt: '2026-01-08T00:00:02.000Z' },
      ],
    });
    // One that ran out is not outstanding, whether or not its row is gone yet: it cannot be revoked either.
    await expectAppError(w.app.revokeInvite(a.write, 'b-over'), 'not_found');
    w.clock.advance(7 * DAY - 1);
    expect((await w.app.listInvites(a.read)).invites.map((invite) => invite.id)).toEqual(['z-first', 'm-second', 'a-third']);
    w.clock.advance(1);
    expect((await w.app.listInvites(a.read)).invites.map((invite) => invite.id)).toEqual(['m-second', 'a-third']);
  });

  it('at most 20 are outstanding per account: one that was used, revoked or ran out makes room', async () => {
    expect(MAX_INVITES).toBe(20);
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    const c = await signIn(w, USER_C, TOKEN_C);
    const tokens: string[] = [];
    for (let n = 1; n <= 20; n += 1) tokens.push(await inviteToken(w, a));
    await expectAppError(w.app.createInvite(a.write), 'full');
    expect((await w.app.listInvites(a.read)).invites).toHaveLength(20);
    // Another account has its own 20.
    await w.app.createInvite(c.write);
    const [first] = (await w.app.listInvites(a.read)).invites;
    expect((await w.app.revokeInvite(a.write, first?.id as string)).invites).toHaveLength(19);
    await w.app.createInvite(a.write);
    await expectAppError(w.app.createInvite(a.write), 'full');
    await signIn(w, USER_B, TOKEN_B, { invite: tokens[5] as string });
    await w.app.createInvite(a.write);
    await expectAppError(w.app.createInvite(a.write), 'full');
    w.clock.advance(7 * DAY);
    const later = await signIn(w, USER_A, TOKEN_A);
    expect((await w.app.listInvites(later.read)).invites).toEqual([]);
    await w.app.createInvite(later.write);
  });

  it('can be revoked: the link is worth nothing from then on, also to somebody who had begun to sign in with it', async () => {
    const t = await teams();
    const { invite, url } = await t.app.createInvite(t.a.write);
    const token = url.split('#join=')[1] as string;
    const other = await inviteToken(t, t.a);
    const foreign = (await t.app.createInvite(t.c.write)).invite;
    const begun = await t.app.beginJoin(writing(undefined), token);
    // Not another account's, not an unknown one, not the token in place of the id.
    for (const id of [foreign.id, 'nothing', token, hashKey(token), '']) await expectAppError(t.app.revokeInvite(t.a.write, id), 'not_found');
    expect((await t.app.listInvites(t.c.read)).invites).toEqual([foreign]);
    expect((await t.app.revokeInvite(t.a.write, invite.id)).invites.map((left) => left.id)).not.toContain(invite.id);
    expect((await t.app.listInvites(t.a.read)).invites).toHaveLength(1);
    expect(await t.config.get(`invite:${hashKey(token)}`)).toBeUndefined();
    expect(await t.config.forOrg(t.a.orgId).get(`invite:${invite.id}`)).toBeUndefined();
    await expectAppError(t.app.beginJoin(writing(undefined), token), 'not_found');
    t.oauth.grants.set('late', { accessToken: TOKEN_E, workspaceId: pageId(77), userId: USER_E });
    expect(await t.app.completeNotionInstall({ state: begun.state, cookieState: begun.state, code: 'late' })).toEqual({ redirectUrl: joinUrl('invite') });
    await expectAppError(t.app.revokeInvite(t.a.write, invite.id), 'not_found');
    // The other one of the account still works.
    expect((await signIn(t, USER_E, TOKEN_E, { invite: other })).orgId).toBe(t.a.orgId);
  });
});

describe('beginning to join', () => {
  it('binds the invitation to the state of the sign-in on the server: the hash of its token is what is remembered of the state', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    const token = await inviteToken(w, a);
    const { url, state } = await w.app.beginJoin(writing(undefined), token);
    expect(url).toBe(`https://notion.example/authorize?redirect_uri=${encodeURIComponent(`${SITE}/oauth/notion/callback`)}&state=${state}`);
    expect(url).not.toContain(token);
    expect(await w.config.get(`oauth:notion:state:${hashKey(state)}`)).toBe(`invite:${hashKey(token)}`);
    // It is remembered as long as any state, and no longer.
    w.clock.advance(OAUTH_STATE_SECONDS - 1);
    expect(await w.config.get(`oauth:notion:state:${hashKey(state)}`)).toBeDefined();
    w.clock.advance(1);
    expect(await w.config.get(`oauth:notion:state:${hashKey(state)}`)).toBeUndefined();
    // A plain sign-in remembers when it began, which is no invitation.
    const plain = await w.app.startNotionInstall();
    expect(await w.config.get(`oauth:notion:state:${hashKey(plain.state)}`)).toBe(w.clock.now());
  });

  it('needs no session, but must be asked by a page of this site: no other site can send somebody into an account', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    const token = await inviteToken(w, a);
    const before = await keys(w);
    for (const caller of [
      { session: undefined, origin: SITE, requestedWith: undefined },
      { session: undefined, origin: 'https://evil.example', requestedWith: 'meetup' },
      { session: a.session, origin: undefined, requestedWith: 'meetup' },
      reading(a.session),
    ]) await expectAppError(w.app.beginJoin(caller, token), 'forbidden');
    // (Refused before the invitation is looked at: a wrong token reads the same.)
    await expectAppError(w.app.beginJoin(reading(undefined), 'no token!'), 'forbidden');
    expect(await keys(w)).toEqual(before);
    await w.app.beginJoin(writing(undefined), token);
    await w.app.beginJoin(a.write, token);
  });

  it.each([undefined, null, 7, '', ' ', 'no token!', 'a/b', 'a'.repeat(129), ['id-1'], { invite: 'id-1' }])('refuses %j as no invite token: invalid, before anything is looked up', async (invite) => {
    const w = setup();
    await signIn(w, USER_A, TOKEN_A);
    const reads: string[] = [];
    const get = w.config.get.bind(w.config);
    w.config.get = async (key) => (reads.push(key), get(key));
    await expectAppError(w.app.beginJoin(writing(undefined), invite), 'invalid');
    expect(reads).toEqual([]);
  });

  it('refuses a token that is no invitation now (never issued, used, run out, or of an account being deleted): not_found, the same for each', async () => {
    const t = await teams();
    const used = await inviteToken(t, t.a);
    await signIn(t, USER_E, TOKEN_E, { invite: used });
    const fresh = await inviteToken(t, t.a);
    await plant(t, t.a.orgId, 'kept-too-long', new Date(Date.parse(t.clock.now()) + 60_000).toISOString());
    await plant(t, t.c.orgId, 'of-an-account-being-deleted', '2027-01-01T00:00:00.000Z');
    await t.app.deleteAccount(t.c.write);
    const answers = [];
    for (const token of ['never-issued', 'a'.repeat(128), used, hashKey(fresh), 'of-an-account-being-deleted']) answers.push(await expectAppError(t.app.beginJoin(writing(undefined), token), 'not_found'));
    expect(new Set(answers.map((error) => error.message))).toEqual(new Set(['not_found']));
    // To the second: usable until the moment it runs out, and not at it.
    t.clock.advance(59);
    await t.app.beginJoin(writing(undefined), 'kept-too-long');
    t.clock.advance(1);
    await expectAppError(t.app.beginJoin(writing(undefined), 'kept-too-long'), 'not_found');
    await t.app.beginJoin(writing(undefined), fresh);
  });

  it('does not exist without the public Notion connection, whoever asks', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    const token = await inviteToken(w, a);
    const off = createApp({ ...w, notionOAuth: undefined }, w.appConfig);
    await expectAppError(off.beginJoin(writing(undefined), token), 'not_found');
    await expectAppError(off.beginJoin(reading(undefined), 7), 'not_found');
  });
});

describe('joining an account', () => {
  it('makes the invited person a member: of that account and no other, with their own connection and a session; the invitation is spent', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A, { userName: 'Ann' });
    const token = await inviteToken(w, a);
    w.clock.advance(3600);
    const b = await signIn(w, USER_B, TOKEN_B, { userName: 'Bob', refreshToken: 'nrt_B', invite: token });
    expect(w.log.entries.slice(-2)).toEqual([
      { level: 'info', message: 'member joined the account', data: { orgId: a.orgId } },
      { level: 'info', message: 'signed in', data: { orgId: a.orgId, created: false } },
    ]);
    expect(JOINED).toBe('joined');
    expect(joinUrl(JOINED)).toBe(`${SITE}/account.html?join=joined`);
    expect([b.orgId, b.userId]).toEqual([a.orgId, USER_B]);
    expect(await w.app.me(b.read)).toMatchObject({ account: { id: a.orgId, role: 'member' }, user: { id: USER_B, name: 'Bob' }, notion: { connected: true } });
    expect(await w.config.forOrg(a.orgId).get(`member:${USER_B}`)).toBe(JSON.stringify({ role: 'member', name: 'Bob', joinedAt: w.clock.now() }));
    expect(await w.config.get(`user:notion:${USER_B}`)).toBe(a.orgId);
    expect([await w.orgTokens.get(a.orgId, USER_B, 'notion'), await w.orgTokens.get(a.orgId, USER_B, 'notion-refresh')]).toEqual([TOKEN_B, 'nrt_B']);
    expect(await w.orgConnections.notionFor(a.orgId, USER_B)).toBe(b.notion);
    // Ann's own connection and role are as they were.
    expect(await w.orgTokens.get(a.orgId, USER_A, 'notion')).toBe(TOKEN_A);
    expect(await membersOf(w, a)).toEqual([
      { id: USER_A, name: 'Ann', role: 'owner', joinedAt: '2026-01-01T00:00:00.000Z' },
      { id: USER_B, name: 'Bob', role: 'member', joinedAt: w.clock.now() },
    ]);
    expect(await membersOf(w, b)).toEqual(await membersOf(w, a));
    // Spent: neither row is left, and nobody begins with the link again.
    expect((await keys(w)).filter((key) => key.startsWith('invite:'))).toEqual([]);
    expect((await keys(w, a.orgId)).filter((key) => key.startsWith('invite:'))).toEqual([]);
    await expectAppError(w.app.beginJoin(writing(undefined), token), 'not_found');
    // No account was made for Bob on the way.
    expect((await w.config.list('user:notion:')).map((entry) => entry.value)).toEqual([a.orgId, a.orgId]);
  });

  it('lets exactly ONE person use a link: of two who began with it, the second is refused, signed in nowhere, and nothing is stored of them', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    const token = await inviteToken(w, a);
    const first = await w.app.beginJoin(writing(undefined), token);
    const second = await w.app.beginJoin(writing(undefined), token);
    w.oauth.grants.set('b', { accessToken: TOKEN_B, workspaceId: pageId(77), userId: USER_B });
    w.oauth.grants.set('e', { accessToken: TOKEN_E, workspaceId: pageId(77), userId: USER_E });
    expect((await w.app.completeNotionInstall({ state: first.state, cookieState: first.state, code: 'b' })).redirectUrl).toBe(joinUrl('joined'));
    w.fromNowOn();
    const before = (await keys(w)).filter((key) => !key.startsWith('oauth:'));
    const refused = await w.app.completeNotionInstall({ state: second.state, cookieState: second.state, code: 'e' });
    expect(refused).toEqual({ redirectUrl: `${SITE}/account.html?join=invite` });
    expect((await keys(w)).filter((key) => !key.startsWith('oauth:'))).toEqual(before);
    expect((await keys(w, a.orgId)).filter((key) => key.includes(USER_E))).toEqual([]);
    expect(await w.orgTokens.get(a.orgId, USER_E, 'notion')).toBeUndefined();
    expect(w.log.entries).toEqual([{ level: 'warn', message: 'joining an account refused', data: { reason: 'invite' } }]);
    expect((await membersOf(w, a)).map((member) => member.id)).toEqual([USER_A, USER_B]);
  });

  it('lets exactly one of several people who come back with the same link at the same moment in', async () => {
    for (let round = 0; round < 5; round += 1) {
      const w = setup();
      const a = await signIn(w, USER_A, TOKEN_A);
      const token = await inviteToken(w, a);
      const racers = [1, 2, 3].map((n) => userIdOf(40 + n));
      const results = await Promise.all(racers.map((userId, n) => attemptSignIn(w, userId, `ntn_RACER-${n}`, { invite: token })));
      const joined = results.filter((result) => result.session !== undefined);
      expect(joined).toHaveLength(1);
      expect(results.map((result) => result.redirectUrl).sort()).toEqual([joinUrl('invite'), joinUrl('invite'), joinUrl('joined')]);
      expect((await membersOf(w, a)).map((member) => member.id)).toEqual([USER_A, joined[0]?.userId].sort());
      expect((await w.config.list('user:notion:')).map((entry) => entry.value)).toEqual([a.orgId, a.orgId]);
    }
  });

  it('is decided by what the server bound to the state when the sign-in began, and by nothing the browser brings back', async () => {
    const t = await teams();
    const toAnn = await inviteToken(t, t.a);
    const toCid = await inviteToken(t, t.c);
    // A sign-in that began plainly stays plain, whatever the store holds of invitations: an account of the person's own.
    const plain = await signIn(t, USER_E, TOKEN_E);
    expect([plain.orgId === t.a.orgId, plain.orgId === t.c.orgId, (await t.app.me(plain.read)).account.role]).toEqual([false, false, 'owner']);
    // A state that began with Cid's invitation leads into Cid's account, never into Ann's.
    const e = await signIn(t, USER_E, TOKEN_E, { invite: toCid });
    expect(e.orgId).toBe(t.c.orgId);
    expect((await membersOf(t, t.a)).map((member) => member.id)).toEqual([USER_A, USER_B]);
    // A state whose stored invitation is none (tampered with, or made up) signs nobody in.
    const { state } = await t.app.beginJoin(writing(undefined), toAnn);
    await t.config.set(`oauth:notion:state:${hashKey(state)}`, `invite:${hashKey('made-up')}`);
    t.oauth.grants.set('x', { accessToken: 'ntn_X', workspaceId: pageId(77), userId: userIdOf(66) });
    expect(await t.app.completeNotionInstall({ state, cookieState: state, code: 'x' })).toEqual({ redirectUrl: joinUrl('invite') });
    // The state of the invitation in a browser that did not begin with it is refused like any forged callback, before Notion is asked.
    const begun = await t.app.beginJoin(writing(undefined), toAnn);
    const exchanges = t.oauth.exchanges.length;
    expect(await t.app.completeNotionInstall({ state: begun.state, cookieState: plain.session, code: 'x' })).toEqual({ redirectUrl: `${SITE}/connect-failed.html` });
    expect(t.oauth.exchanges).toHaveLength(exchanges);
    // And Ann's invitation is still Ann's to give.
    expect((await t.app.listInvites(t.a.read)).invites).toHaveLength(1);
  });

  it('refuses an invitation that ran out, or whose account is being deleted, between beginning and coming back', async () => {
    const t = await teams();
    await plant(t, t.a.orgId, 'runs-out', new Date(Date.parse(t.clock.now()) + 60_000).toISOString());
    const late = await t.app.beginJoin(writing(undefined), 'runs-out');
    t.clock.advance(60);
    t.oauth.grants.set('e', { accessToken: TOKEN_E, workspaceId: pageId(77), userId: USER_E });
    expect(await t.app.completeNotionInstall({ state: late.state, cookieState: late.state, code: 'e' })).toEqual({ redirectUrl: joinUrl('invite') });
    expect(await t.config.get(`invite:${hashKey('runs-out')}`)).toBeDefined();
    const token = await inviteToken(t, t.c);
    const begun = await t.app.beginJoin(writing(undefined), token);
    await t.app.deleteAccount(t.c.write);
    // (Scheduling the deletion removed the invitation; one left behind all the same is as good as none.)
    expect(await t.config.get(`invite:${hashKey(token)}`)).toBeUndefined();
    await plant(t, t.c.orgId, token, '2027-01-01T00:00:00.000Z');
    t.oauth.grants.set('e2', { accessToken: TOKEN_E, workspaceId: pageId(77), userId: USER_E });
    expect(await t.app.completeNotionInstall({ state: begun.state, cookieState: begun.state, code: 'e2' })).toEqual({ redirectUrl: joinUrl('invite') });
    expect(await t.config.get(`user:notion:${USER_E}`)).toBeUndefined();
  });

  it('signs a person who is a member already in, and leaves the invitation for somebody else', async () => {
    const t = await teams();
    const token = await inviteToken(t, t.a);
    const again = await signIn(t, USER_B, 'ntn_B-AGAIN', { invite: token, cookieSession: t.b.session });
    expect(again.orgId).toBe(t.a.orgId);
    expect((await t.app.me(again.read)).account.role).toBe('member');
    await expectAppError(t.app.me(t.b.read), 'unauthorized');
    expect((await membersOf(t, t.a)).map((member) => [member.id, member.role])).toEqual([[USER_A, 'owner'], [USER_B, 'member']]);
    // The owner too (who stays the owner).
    const owner = await signIn(t, USER_A, TOKEN_A, { invite: token });
    expect((await t.app.me(owner.read)).account.role).toBe('owner');
    expect((await signIn(t, USER_E, TOKEN_E, { invite: token })).orgId).toBe(t.a.orgId);
  });

  it('a person whose own account is EMPTY joins: that account is erased, its sessions are over, and what it used this month counts in the account joined', async () => {
    const t = await teams();
    const e = await signIn(t, USER_E, TOKEN_E, { refreshToken: 'nrt_E' });
    await t.app.createInvite(e.write);
    await t.config.forOrg(e.orgId).advance('usage:2026-01:m:earlier', 0, 120, 'usage:2026-01:seconds', 3600);
    const before = (await t.app.me(t.a.read)).account.usage;
    const joined = await signIn(t, USER_E, 'ntn_E-NEW', { invite: await inviteToken(t, t.a), cookieSession: e.session });
    expect(joined.orgId).toBe(t.a.orgId);
    expect((await t.app.me(joined.read)).account.role).toBe('member');
    expect(await t.config.get(`user:notion:${USER_E}`)).toBe(t.a.orgId);
    // Nothing is left of the old account (counters are no values), and its session leads nowhere.
    expect(await keys(t, e.orgId)).toEqual([]);
    expect((await t.config.list('')).filter((entry) => entry.key.includes(e.orgId) || entry.value.includes(e.orgId)).map((entry) => entry.key)).toEqual([`purge:org:${e.orgId}`]);
    for (const kind of ['notion', 'notion-refresh'] as const) expect(await t.orgTokens.get(e.orgId, USER_E, kind)).toBeUndefined();
    await expectAppError(t.app.me(e.read), 'unauthorized');
    await t.app.sweep();
    expect(await t.config.get(`purge:org:${e.orgId}`)).toBeUndefined();
    // What it used is the team's now, counted once.
    expect((await t.app.me(t.a.read)).account).toMatchObject({ plan: 'free', usage: { ...before, usedSeconds: 120 } });
    expect(await t.config.get(`usage-carry:${USER_E}`)).toBeUndefined();
    const once = await signIn(t, USER_E, 'ntn_E-NEW');
    expect((await t.app.me(once.read)).account.usage.usedSeconds).toBe(120);
  });

  it.each([
    ['a paid plan', { plan: 'team' }],
    ['hours that were added to the free plan', { plan: 'free', extraHours: 1 }],
    ['a paid plan and added hours', { plan: 'personal', extraHours: 2 }],
  ])('a person whose own account is empty but has %s is refused, and told why: what was paid for is never erased by joining; back on the plain free plan they join', async (_what, plan) => {
    const t = await teams();
    const e = await signIn(t, USER_E, TOKEN_E);
    await t.app.setAccountPlan(ADMIN, e.orgId, plan);
    const token = await inviteToken(t, t.a);
    const before = [await stateOf(t, e.orgId, [USER_E]), await stateOf(t, t.a.orgId, [USER_A, USER_B, USER_E])];
    const refused = await attemptSignIn(t, USER_E, 'ntn_E-NEW', { invite: token, cookieSession: e.session });
    expect(refused).toEqual({ redirectUrl: `${SITE}/account.html?join=plan` });
    expect([await stateOf(t, e.orgId, [USER_E]), await stateOf(t, t.a.orgId, [USER_A, USER_B, USER_E])]).toEqual(before);
    expect(t.log.entries.at(-1)).toEqual({ level: 'warn', message: 'joining an account refused', data: { reason: 'plan' } });
    await t.app.setAccountPlan(ADMIN, e.orgId, { plan: 'free' });
    expect((await signIn(t, USER_E, 'ntn_E-NEW', { invite: token })).orgId).toBe(t.a.orgId);
  });

  it.each([
    ['a watched page', async (t: Teams, e: Person) => register(t, e, PAGE_3)],
    ['a meeting', async (t: Teams, e: Person) => void (await store(t, e.orgId, e.userId, 7))],
    ['another member', async (t: Teams, e: Person) => void (await joinAs(t, e, userIdOf(77), 'ntn_77'))],
    ['a meeting, while a leftover of them is in the account they are invited to', async (t: Teams, e: Person) => {
      await store(t, e.orgId, e.userId, 7);
      await t.config.forOrg(t.a.orgId).set(`member:${USER_E}`, JSON.stringify({ role: 'member', name: 'Eve' }));
    }],
    ['another member, and not the person themself any more', async (t: Teams, e: Person) => {
      await t.config.forOrg(e.orgId).set(`member:${userIdOf(77)}`, JSON.stringify({ role: 'owner', name: 'Fay' }));
      await t.config.forOrg(e.orgId).delete(`member:${USER_E}`);
    }],
  ])('a person whose own account holds %s is refused: nothing is merged, moved or deleted, and the invitation stays', async (_what, fill) => {
    const t = await teams();
    const e = await signIn(t, USER_E, TOKEN_E);
    await fill(t, e);
    const token = await inviteToken(t, t.a);
    const before = [await stateOf(t, e.orgId, [USER_E]), await stateOf(t, t.a.orgId, [USER_A, USER_B, USER_E])];
    const refused = await attemptSignIn(t, USER_E, 'ntn_E-NEW', { invite: token, cookieSession: e.session });
    expect(refused).toEqual({ redirectUrl: `${SITE}/account.html?join=account` });
    expect([await stateOf(t, e.orgId, [USER_E]), await stateOf(t, t.a.orgId, [USER_A, USER_B, USER_E])]).toEqual(before);
    expect(t.log.entries.at(-1)).toEqual({ level: 'warn', message: 'joining an account refused', data: { reason: 'account' } });
    // Somebody else can still use it.
    expect((await signIn(t, userIdOf(78), 'ntn_78', { invite: token })).orgId).toBe(t.a.orgId);
  });

  it('holds at most 50 members: the 51st is refused, and the invitation stays', async () => {
    expect(MAX_MEMBERS).toBe(50);
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    const space = w.config.forOrg(a.orgId);
    for (let n = 2; n <= 49; n += 1) await space.set(`member:${userIdOf(100 + n)}`, JSON.stringify({ role: 'member', name: `M${n}`, joinedAt: w.clock.now() }));
    const token = await inviteToken(w, a);
    const fifty = await signIn(w, USER_B, TOKEN_B, { invite: token });
    expect(await membersOf(w, fifty)).toHaveLength(50);
    const next = await inviteToken(w, a);
    const before = await stateOf(w, a.orgId, [USER_A, USER_B, USER_E]);
    expect(await attemptSignIn(w, USER_E, TOKEN_E, { invite: next })).toEqual({ redirectUrl: `${SITE}/account.html?join=full` });
    expect(await stateOf(w, a.orgId, [USER_A, USER_B, USER_E])).toBe(before);
    expect(await w.config.get(`user:notion:${USER_E}`)).toBeUndefined();
    // Once somebody left, it works.
    await w.app.leave(fifty.write);
    expect((await signIn(w, USER_E, TOKEN_E, { invite: next })).orgId).toBe(a.orgId);
  });

  it('holds at most 50 also when two people join at the same moment: whoever would be the 51st is taken out again, a member of nothing', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    const space = w.config.forOrg(a.orgId);
    for (let n = 2; n <= 49; n += 1) await space.set(`member:${userIdOf(100 + n)}`, JSON.stringify({ role: 'member', name: `M${n}`, joinedAt: w.clock.now() }));
    const token = await inviteToken(w, a);
    // Right when E's membership is written, somebody else's is too (they both passed the check).
    const forOrg = w.config.forOrg.bind(w.config);
    w.config.forOrg = (orgId: string): ConfigStore => {
      const org = forOrg(orgId);
      const set = org.set.bind(org);
      org.set = async (key, value, ttl) => {
        await set(key, value, ttl);
        if (key === `member:${USER_E}`) await set(`member:${USER_B}`, JSON.stringify({ role: 'member', name: 'Bob', joinedAt: w.clock.now() }));
      };
      return org;
    };
    expect(await attemptSignIn(w, USER_E, TOKEN_E, { invite: token })).toEqual({ redirectUrl: `${SITE}/account.html?join=full` });
    expect((await membersOf(w, a)).map((member) => member.id)).not.toContain(USER_E);
    expect(await membersOf(w, a)).toHaveLength(50);
    expect(await w.config.get(`user:notion:${USER_E}`)).toBeUndefined();
    expect(await w.orgTokens.get(a.orgId, USER_E, 'notion')).toBeUndefined();
  });

  it('never makes anybody more than a member: also somebody whom a stale entry already led to the account', async () => {
    const t = await teams();
    await t.config.set(`user:notion:${USER_E}`, t.a.orgId);
    const e = await signIn(t, USER_E, TOKEN_E, { invite: await inviteToken(t, t.a) });
    expect((await t.app.me(e.read)).account).toMatchObject({ id: t.a.orgId, role: 'member' });
    expect((await t.app.listInvites(t.a.read)).invites).toEqual([]);
  });

  /** Forces an interleaving: `action` runs once, right before the join writes what leads the person to the account joined. */
  function beforeLeadOf(w: World, userId: string, action: () => Promise<unknown>): void {
    let pending = true;
    const once = async (): Promise<void> => {
      if (!pending) return;
      pending = false;
      await action();
    };
    for (const method of ['set', 'setIfAbsent', 'replace'] as const) justBefore(w, undefined, method, `user:notion:${userId}`, once);
  }

  it('keeps nothing in the account that a plain sign-in of the same new person made while they joined (two tabs): it is erased as the empty account it is, and the join stands (fourth review, N1)', async () => {
    const t = await teams();
    const invite = await inviteToken(t, t.a);
    let plain: Awaited<ReturnType<typeof attemptSignIn>> | undefined;
    beforeLeadOf(t, USER_E, async () => {
      plain = await attemptSignIn(t, USER_E, 'ntn_OTHER-TAB-OF-E', { refreshToken: 'nrt_OTHER-TAB-OF-E' });
    });
    const joined = await signIn(t, USER_E, TOKEN_E, { invite });
    expect(plain?.redirectUrl).toBe(CONNECTED);
    const made = plain?.orgId as string;
    expect(made).not.toBe(t.a.orgId);
    expect(await t.config.get(`user:notion:${USER_E}`)).toBe(t.a.orgId);
    expect(await tokensOf(t, made, USER_E)).toEqual(NO_TOKENS);
    expect(await keys(t, made)).toEqual([]);
    await expectAppError(t.app.me(reading(plain?.session)), 'unauthorized');
    expect(await t.app.me(joined.read)).toMatchObject({ account: { id: t.a.orgId, role: 'member' }, notion: { connected: true } });
    expect(await tokensOf(t, t.a.orgId, USER_E)).toEqual([TOKEN_E, undefined, undefined]);
    // The sweep finishes with it like with any erased account: nothing names it any more.
    for (let turn = 0; turn < 2; turn += 1) await t.app.sweep();
    expect((await t.config.list('')).filter((entry) => entry.key.includes(made) || entry.value.includes(made))).toEqual([]);
  });

  it.each([
    ['account', 'holds something', async (t: Teams, e: Person) => register(t, e, PAGE_3)],
    ['plan', 'is paid for', (t: Teams, e: Person) => t.app.setAccountPlan(ADMIN, e.orgId, { plan: 'team' })],
  ])('refuses the join (%s) when the account the person got in another tab meanwhile %s: they stay in that one, a member of nothing else (fourth review, N1)', async (refusal, _why, fill) => {
    const t = await teams();
    const invite = await inviteToken(t, t.a);
    let e: Person | undefined;
    beforeLeadOf(t, USER_E, async () => {
      e = await signIn(t, USER_E, TOKEN_E);
      await fill(t, e);
    });
    expect(await attemptSignIn(t, USER_E, 'ntn_JOINING-TAB-OF-E', { invite })).toEqual({ redirectUrl: joinUrl(refusal) });
    const own = e as Person;
    expect(await t.config.get(`user:notion:${USER_E}`)).toBe(own.orgId);
    expect((await membersOf(t, t.a)).map((member) => member.id)).toEqual([USER_A, USER_B]);
    expect(await tokensOf(t, t.a.orgId, USER_E)).toEqual(NO_TOKENS);
    expect(await t.app.me(own.read)).toMatchObject({ account: { id: own.orgId, role: 'owner' }, notion: { connected: true } });
    expect(await t.config.get(`purge:org:${own.orgId}`)).toBeUndefined();
  });

  it('joins all the same when the empty account the person had is erased in that very moment: nothing leads them anywhere by then, and nothing is erased twice (fourth review, N1)', async () => {
    const t = await teams();
    const e = await signIn(t, USER_E, TOKEN_E);
    const invite = await inviteToken(t, t.a);
    beforeLeadOf(t, USER_E, async () => {
      await deleteForGood(t, e);
      for (let turn = 0; turn < 2; turn += 1) await t.app.sweep();
    });
    const joined = await signIn(t, USER_E, TOKEN_E, { invite });
    expect(await t.config.get(`user:notion:${USER_E}`)).toBe(t.a.orgId);
    expect((await t.app.me(joined.read)).account).toMatchObject({ id: t.a.orgId, role: 'member' });
    expect((await t.config.list('purge:org:')).map((entry) => entry.key)).toEqual([]);
  });
});

describe('signing in without an invitation', () => {
  it('never makes anybody a member of an account of other people: an entry that leads to one without a membership is replaced by an account of the person\'s own', async () => {
    const t = await teams();
    // (What a removal that stopped half-way would leave behind.)
    const before = await stateOf(t, t.a.orgId, [USER_A, USER_B]);
    await t.config.set(`user:notion:${USER_E}`, t.a.orgId);
    const e = await signIn(t, USER_E, TOKEN_E);
    expect(e.orgId).not.toBe(t.a.orgId);
    expect(e.orgId.startsWith('org_')).toBe(true);
    expect(await t.config.get(`user:notion:${USER_E}`)).toBe(e.orgId);
    expect(await t.app.me(e.read)).toMatchObject({ account: { id: e.orgId, role: 'owner' } });
    expect(await membersOf(t, e)).toEqual([{ id: USER_E, name: '', role: 'owner', joinedAt: t.clock.now() }]);
    expect(await stateOf(t, t.a.orgId, [USER_A, USER_B])).toBe(before);
    expect(t.log.entries.at(-1)).toEqual({ level: 'info', message: 'signed in', data: { orgId: e.orgId, created: true } });
    // The next sign-in finds that account.
    expect((await signIn(t, USER_E, TOKEN_E)).orgId).toBe(e.orgId);
    expect(t.log.entries.at(-1)).toEqual({ level: 'info', message: 'signed in', data: { orgId: e.orgId, created: false } });
  });

  it('an entry that leads to an account without any member leads nowhere either: nobody becomes the owner of an account by finding it empty', async () => {
    const w = setup();
    await w.config.set(`user:notion:${USER_A}`, 'org_left-behind');
    const a = await signIn(w, USER_A, TOKEN_A);
    expect(a.orgId).not.toBe('org_left-behind');
    expect(await w.config.get(`user:notion:${USER_A}`)).toBe(a.orgId);
    expect((await w.app.me(a.read)).account.role).toBe('owner');
    expect(await keys(w, 'org_left-behind')).toEqual([]);
  });

  it('two first sign-ins of one person at once: one account, the person its owner, and nothing left of the account that was not made', async () => {
    const w = setup();
    const [one, two] = await Promise.all([attemptSignIn(w, USER_A, TOKEN_A), attemptSignIn(w, USER_A, TOKEN_A)]);
    expect([one.redirectUrl, two.redirectUrl]).toEqual([CONNECTED, CONNECTED]);
    expect(one.orgId).toBe(two.orgId);
    expect((await w.app.me(reading(one.session))).account.role).toBe('owner');
    const made = w.log.entries.filter((entry) => entry.message === 'signed in').map((entry) => entry.data?.['created']);
    expect(made.sort()).toEqual([false, true]);
    // The owner's row was written in the account that lost, before what leads to it: it is gone again.
    const others = Array.from({ length: 20 }, (_, n) => `org_id-${n + 1}`).filter((orgId) => orgId !== one.orgId);
    expect(others).toHaveLength(19);
    for (const orgId of others) expect(await keys(w, orgId)).toEqual([]);
  });

  it.each(['get', 'replace'] as const)('refuses whoever is taken out of the account in the moment of signing in (before the %s of their membership): signed in nowhere, a member of nothing, no token stored', async (method) => {
    const t = await teams();
    justBefore(t, t.a.orgId, method, `member:${USER_B}`, () => t.app.removeMember(t.a.write, USER_B));
    const done = await attemptSignIn(t, USER_B, 'ntn_NEW-TOKEN-OF-B');
    expect(done).toEqual({ redirectUrl: `${FAILED}#membership` });
    expect(refusals(t).at(-1)).toEqual({ reason: 'membership' });
    expect((await membersOf(t, t.a)).map((member) => member.id)).toEqual([USER_A]);
    expect(await t.config.forOrg(t.a.orgId).get(`member:${USER_B}`)).toBeUndefined();
    expect(await t.orgTokens.get(t.a.orgId, USER_B, 'notion')).toBeUndefined();
    // The next sign-in is an ordinary first one: an account of their own.
    const b = await signIn(t, USER_B, TOKEN_B);
    expect(b.orgId).not.toBe(t.a.orgId);
  });

  it.each([
    ['their token is stored', (t: Teams, go: () => Promise<unknown>) => beforeTokenOf(t, USER_B, go)],
    ['their session is written', (t: Teams, go: () => Promise<unknown>) => justBefore(t, undefined, 'set', 'session:', go)],
  ])('keeps nothing of whoever is taken out of the account while they sign in (right before %s): no token, no session, signed in nowhere (third review, M1)', async (_when, arm) => {
    const t = await teams();
    arm(t, () => t.app.removeMember(t.a.write, USER_B));
    const done = await attemptSignIn(t, USER_B, 'ntn_NEW-TOKEN-OF-B', { refreshToken: 'nrt_NEW-OF-B' });
    expect(done).toEqual({ redirectUrl: `${FAILED}#membership` });
    expect(refusals(t).at(-1)).toEqual({ reason: 'membership' });
    expect(await tokensOf(t, t.a.orgId, USER_B)).toEqual(NO_TOKENS);
    expect(await t.orgConnections.notionFor(t.a.orgId, USER_B)).toBeUndefined();
    // No session was left behind, dead or alive: the owner's is the account's only one, and the system knows those of Ann, Cid and Dee.
    expect((await t.config.forOrg(t.a.orgId).list('session:')).map((entry) => entry.value)).toEqual([USER_A]);
    expect((await keys(t)).filter((key) => key.startsWith('session'))).toHaveLength(6);
    expect((await membersOf(t, t.a)).map((member) => member.id)).toEqual([USER_A]);
    // The next sign-in is an ordinary first one: an account of their own, with their connection.
    const b = await signIn(t, USER_B, TOKEN_B);
    expect(b.orgId).not.toBe(t.a.orgId);
    expect((await t.app.me(b.read)).notion).toEqual({ connected: true });
  });

  it('keeps nothing in the empty account of somebody who joins another one in the same moment (two tabs): the sign-in to the account that is given up is refused, the one that joined stands (third review, M1)', async () => {
    const t = await teams();
    const e = await signIn(t, USER_E, TOKEN_E);
    const invite = await inviteToken(t, t.a);
    let joined: Person | undefined;
    beforeTokenOf(t, USER_E, async () => {
      joined = await signIn(t, USER_E, TOKEN_E, { invite });
    });
    const done = await attemptSignIn(t, USER_E, 'ntn_OTHER-TAB-OF-E', { refreshToken: 'nrt_OTHER-TAB-OF-E' });
    expect(done).toEqual({ redirectUrl: `${FAILED}#membership` });
    expect(await tokensOf(t, e.orgId, USER_E)).toEqual(NO_TOKENS);
    expect((await keys(t, e.orgId)).filter((key) => key.startsWith('session'))).toEqual([]);
    expect(await t.app.me((joined as Person).read)).toMatchObject({ account: { id: t.a.orgId, role: 'member' }, notion: { connected: true } });
    expect(await tokensOf(t, t.a.orgId, USER_E)).toEqual([TOKEN_E, undefined, undefined]);
  });

  it('counts what an account the person deleted had used only for a sign-in that stands', async () => {
    const t = await teams();
    await t.config.set(`usage-carry:${USER_B}`, JSON.stringify({ period: '2026-01', seconds: 90, meetings: 1 }));
    beforeTokenOf(t, USER_B, () => t.app.removeMember(t.a.write, USER_B));
    expect((await attemptSignIn(t, USER_B, TOKEN_B)).redirectUrl).toBe(`${FAILED}#membership`);
    expect((await t.app.me(t.a.read)).account.usage).toMatchObject({ usedSeconds: 0, meetingsUsed: 0 });
    const b = await signIn(t, USER_B, TOKEN_B);
    expect((await t.app.me(b.read)).account.usage).toMatchObject({ usedSeconds: 90, meetingsUsed: 1 });
  });

  it('keeps the role and the day a member joined, and takes the name Notion shows now; a member from before the day was recorded gets it at the next sign-in', async () => {
    const t = await teams();
    const joinedAt = (await membersOf(t, t.a))[1]?.joinedAt;
    t.clock.advance(DAY);
    const b = await signIn(t, USER_B, TOKEN_B, { userName: ' Robert ' });
    expect(await membersOf(t, b)).toEqual([
      { id: USER_A, name: 'Ann', role: 'owner', joinedAt: '2026-01-01T00:00:00.000Z' },
      { id: USER_B, name: 'Robert', role: 'member', joinedAt },
    ]);
    await t.config.forOrg(t.a.orgId).set(`member:${USER_B}`, JSON.stringify({ role: 'member', name: 'Robert' }));
    expect((await membersOf(t, t.a))[1]).toEqual({ id: USER_B, name: 'Robert', role: 'member', joinedAt: '' });
    await signIn(t, USER_B, TOKEN_B, { userName: 'Robert' });
    expect((await membersOf(t, t.a))[1]).toEqual({ id: USER_B, name: 'Robert', role: 'member', joinedAt: t.clock.now() });
  });

  it('a session counts only while its account is the one its person belongs to', async () => {
    const t = await teams();
    await t.config.set(`user:notion:${USER_B}`, t.c.orgId);
    await expectAppError(t.app.me(t.b.read), 'unauthorized');
    await t.config.delete(`user:notion:${USER_B}`);
    await expectAppError(t.app.me(t.b.read), 'unauthorized');
    await t.config.set(`user:notion:${USER_B}`, t.a.orgId);
    expect((await t.app.me(t.b.read)).user.id).toBe(USER_B);
  });
});

describe('the brake on new accounts (the operator sets how many may be made per day)', () => {
  const STOPPED = `${FAILED}#signups`;

  it('refuses the first sign-in of whoever would make one account more than that: on the failure page with its own reason, signed in nowhere, nothing stored of them', async () => {
    const w = setup({ maxSignupsPerDay: 2 });
    const a = await signIn(w, USER_A, TOKEN_A);
    await signIn(w, USER_B, TOKEN_B);
    const before = await keys(w);
    for (const userId of [USER_C, USER_D]) {
      expect(await attemptSignIn(w, userId, TOKEN_C)).toEqual({ redirectUrl: STOPPED });
      expect(refusals(w).at(-1)).toEqual({ reason: 'signups' });
    }
    // (The count of the day is all that changed, and the note that the limit was reported.)
    expect((await keys(w)).filter((key) => !before.includes(key) && !key.startsWith('oauth:'))).toEqual(['signups:reported:2026-01-01']);
    expect(await w.config.forOrg(a.orgId).get(`member:${USER_C}`)).toBeUndefined();
    // The operator is told once a day, as an error.
    expect(w.log.entries.filter((entry) => entry.level === 'error')).toEqual([
      { level: 'error', message: 'the limit of new accounts per day is reached: nobody new can sign up until tomorrow (Tokyo)', data: { day: '2026-01-01', maxSignupsPerDay: 2 } },
    ]);
  });

  it('never stops anybody who has an account, nor anybody who joins one with an invitation', async () => {
    const w = setup({ maxSignupsPerDay: 1 });
    const a = await signIn(w, USER_A, TOKEN_A);
    expect((await attemptSignIn(w, USER_C, TOKEN_C)).redirectUrl).toBe(STOPPED);
    expect((await signIn(w, USER_A, TOKEN_A)).orgId).toBe(a.orgId);
    expect((await joinAs(w, a, USER_B, TOKEN_B)).orgId).toBe(a.orgId);
    expect((await signIn(w, USER_B, TOKEN_B)).orgId).toBe(a.orgId);
    // Signing in again never counted: the one account of the day is still the only one.
    expect(await w.config.counter('signups:2026-01-01')).toBe(2);
  });

  it('counts per day of Tokyo: the next day begins at 15:00 UTC, and yesterday\'s count is kept for two days at most', async () => {
    const w = setup({ maxSignupsPerDay: 1 });
    await signIn(w, USER_A, TOKEN_A);
    w.clock.advance(15 * 3600 - 1);
    expect((await attemptSignIn(w, USER_B, TOKEN_B)).redirectUrl).toBe(STOPPED);
    w.clock.advance(1);
    await signIn(w, USER_B, TOKEN_B);
    expect((await attemptSignIn(w, USER_C, TOKEN_C)).redirectUrl).toBe(STOPPED);
    expect(w.log.entries.filter((entry) => entry.level === 'error').map((entry) => entry.data?.['day'])).toEqual(['2026-01-01', '2026-01-02']);
    // (What is kept of a day runs out by itself, 2 days after it was first written.)
    w.clock.advance(2 * DAY - 1);
    expect([await w.config.counter('signups:2026-01-02'), await w.config.get('signups:reported:2026-01-02')]).toEqual([2, '2026-01-01T15:00:00.000Z']);
    w.clock.advance(1);
    expect([await w.config.counter('signups:2026-01-02'), await w.config.get('signups:reported:2026-01-02')]).toEqual([0, undefined]);
  });

  it('holds when several new people come back at the same moment: exactly as many accounts as allowed are made', async () => {
    const w = setup({ maxSignupsPerDay: 2 });
    const people = [USER_A, USER_B, USER_C, USER_D, USER_E];
    const done = await Promise.all(people.map((userId, n) => attemptSignIn(w, userId, `ntn_RACER-${n}`)));
    expect(done.map((result) => result.redirectUrl).sort()).toEqual([STOPPED, STOPPED, STOPPED, CONNECTED, CONNECTED]);
    expect((await keys(w)).filter((key) => key.startsWith('user:notion:'))).toHaveLength(2);
  });

  it('counts people, not accounts: whoever deletes their account and makes a new one, however often, takes one place of the day', async () => {
    const w = setup({ maxSignupsPerDay: 2 });
    for (let n = 0; n < 4; n += 1) await deleteForGood(w, await signIn(w, USER_A, TOKEN_A));
    expect(await w.config.counter('signups:2026-01-01')).toBe(1);
    // The other place of the day is still there for somebody new, and the day is full with them.
    await signIn(w, USER_B, TOKEN_B);
    expect((await attemptSignIn(w, USER_C, TOKEN_C)).redirectUrl).toBe(STOPPED);
    // Whoever was counted today makes an account again even on a full day.
    await signIn(w, USER_A, TOKEN_A);
    // What says that a person was counted names the person and the day and nothing else, and runs out with the count.
    const mark = `signups:counted:2026-01-01:${USER_A}`;
    expect((await keys(w)).filter((key) => key.startsWith('signups:'))).toEqual([mark, `signups:counted:2026-01-01:${USER_B}`, 'signups:reported:2026-01-01']);
    w.clock.advance(2 * DAY - 1);
    expect(await w.config.get(mark)).toBe('admitted');
    w.clock.advance(1);
    expect(await w.config.get(mark)).toBeUndefined();
  });

  it('takes one place for a person whose first sign-ins arrive at the same moment, and makes them one account', async () => {
    const w = setup({ maxSignupsPerDay: 2 });
    const done = await Promise.all([1, 2, 3].map(() => attemptSignIn(w, USER_A, TOKEN_A)));
    // (Only the one that is counted goes on: the others cannot know yet whether it will be let in.)
    expect(done.map((result) => result.redirectUrl).sort()).toEqual([STOPPED, STOPPED, CONNECTED]);
    expect(await w.config.counter('signups:2026-01-01')).toBe(1);
    expect((await signIn(w, USER_A, TOKEN_A)).orgId).toBe(done.find((result) => result.orgId !== undefined)?.orgId);
    await signIn(w, USER_B, TOKEN_B);
  });

  it('lets nobody in on a full day by trying twice at the same moment, and keeps nothing of who was refused', async () => {
    const w = setup({ maxSignupsPerDay: 1 });
    await signIn(w, USER_A, TOKEN_A);
    const before = await keys(w);
    const done = await Promise.all([1, 2].map(() => attemptSignIn(w, USER_C, TOKEN_C)));
    expect(done).toEqual([{ redirectUrl: STOPPED }, { redirectUrl: STOPPED }]);
    expect((await attemptSignIn(w, USER_C, TOKEN_C)).redirectUrl).toBe(STOPPED);
    expect((await keys(w)).filter((key) => !before.includes(key) && !key.startsWith('oauth:'))).toEqual(['signups:reported:2026-01-01']);
  });

  it('lets a person in whose sign-in stopped while they were being counted: half a minute later the next one takes over, and the day counts them once (third review, L1)', async () => {
    const w = setup({ maxSignupsPerDay: 2 });
    const increment = w.config.increment.bind(w.config);
    let failing = true;
    w.config.increment = async (...args) => {
      if (failing) {
        failing = false;
        throw new Error('throttled');
      }
      return increment(...args);
    };
    await expect(attemptSignIn(w, USER_A, TOKEN_A)).rejects.toThrow('throttled');
    // While the sign-in that is counting may still be under way, it is the one that goes on.
    expect((await attemptSignIn(w, USER_A, TOKEN_A)).redirectUrl).toBe(STOPPED);
    w.clock.advance(29);
    expect((await attemptSignIn(w, USER_A, TOKEN_A)).redirectUrl).toBe(STOPPED);
    w.clock.advance(1);
    const a = await signIn(w, USER_A, TOKEN_A);
    expect([await w.config.counter('signups:2026-01-01'), await w.config.get(`signups:counted:2026-01-01:${USER_A}`)]).toEqual([1, 'admitted']);
    expect((await signIn(w, USER_A, TOKEN_A)).orgId).toBe(a.orgId);
    // (The mark runs out when the day's count does, taken over or not.)
    w.clock.advance(2 * DAY - 31);
    expect(await w.config.get(`signups:counted:2026-01-01:${USER_A}`)).toBe('admitted');
    w.clock.advance(1);
    expect(await w.config.get(`signups:counted:2026-01-01:${USER_A}`)).toBeUndefined();
  });

  it('gives a mark that was left behind to one sign-in only: of two that find it at the same moment one takes the place, and it is counted once more at most', async () => {
    const w = setup({ maxSignupsPerDay: 5 });
    await w.config.set(`signups:counted:2026-01-01:${USER_A}`, w.clock.now(), 2 * DAY);
    await w.config.increment('signups:2026-01-01', 2 * DAY);
    w.clock.advance(30);
    const done = await Promise.all([1, 2].map(() => attemptSignIn(w, USER_A, TOKEN_A)));
    expect(done.map((result) => result.redirectUrl).sort()).toEqual([STOPPED, CONNECTED]);
    expect(await w.config.counter('signups:2026-01-01')).toBe(2);
  });

  it('refuses whoever takes over a mark on a day that is full by then, and keeps nothing of them', async () => {
    const w = setup({ maxSignupsPerDay: 1 });
    await w.config.set(`signups:counted:2026-01-01:${USER_C}`, w.clock.now(), 2 * DAY);
    await signIn(w, USER_A, TOKEN_A);
    w.clock.advance(30);
    expect((await attemptSignIn(w, USER_C, TOKEN_C)).redirectUrl).toBe(STOPPED);
    expect((await keys(w)).filter((key) => key.startsWith('signups:'))).toEqual([`signups:counted:2026-01-01:${USER_A}`, 'signups:reported:2026-01-01']);
  });

  it('refuses a sign-in whose other one was refused in the same moment (its mark is gone again): the day is full', async () => {
    const w = setup({ maxSignupsPerDay: 1 });
    await signIn(w, USER_A, TOKEN_A);
    const mark = `signups:counted:2026-01-01:${USER_C}`;
    await w.config.set(mark, w.clock.now(), 2 * DAY);
    justBefore(w, undefined, 'get', mark, () => w.config.delete(mark));
    expect((await attemptSignIn(w, USER_C, TOKEN_C)).redirectUrl).toBe(STOPPED);
    expect(await w.config.counter('signups:2026-01-01')).toBe(1);
    expect(await w.config.get(mark)).toBeUndefined();
  });

  it('is off unless the operator sets it (0)', async () => {
    const w = setup();
    expect(w.appConfig.maxSignupsPerDay).toBe(0);
    for (let n = 1; n <= 12; n += 1) await signIn(w, userIdOf(n), `ntn_PERSON-${n}`);
    expect((await keys(w)).filter((key) => key.startsWith('signups:'))).toEqual([]);
  });
});

describe('roles', () => {
  it('changes the role of a member whose row is rewritten in the same moment (they signed in under a new name): nobody is told the member is not there', async () => {
    const t = await teams();
    justBefore(t, t.a.orgId, 'replace', `member:${USER_B}`, () => signIn(t, USER_B, TOKEN_B, { userName: 'Robert' }));
    const { members } = await t.app.setMemberRole(t.a.write, USER_B, 'owner');
    expect(members.map(({ name, role }) => [name, role])).toEqual([['Ann', 'owner'], ['Robert', 'owner']]);
    justBefore(t, t.a.orgId, 'replace', `member:${USER_B}`, () => signIn(t, USER_B, TOKEN_B, { userName: 'Bob' }));
    expect((await t.app.setMemberRole(t.a.write, USER_B, 'member')).members.map(({ name, role }) => [name, role])).toEqual([['Ann', 'owner'], ['Bob', 'member']]);
  });

  it('an owner makes a member an owner, and an owner a member again', async () => {
    const t = await teams();
    const joinedAt = (await membersOf(t, t.a))[1]?.joinedAt;
    expect(await t.app.setMemberRole(t.a.write, USER_B, 'owner')).toEqual({
      members: [
        { id: USER_A, name: 'Ann', role: 'owner', joinedAt: '2026-01-01T00:00:00.000Z' },
        { id: USER_B, name: 'Bob', role: 'owner', joinedAt },
      ],
    });
    expect(await t.config.forOrg(t.a.orgId).get(`member:${USER_B}`)).toBe(JSON.stringify({ role: 'owner', name: 'Bob', joinedAt }));
    // It holds for the session Bob has: what a session may do is read from the membership every time.
    expect((await t.app.me(t.b.read)).account.role).toBe('owner');
    await t.app.createInvite(t.b.write);
    // The new owner may make the first one a member (there is still an owner), and the other way round.
    expect((await t.app.setMemberRole(t.b.write, USER_A, 'member')).members.map((member) => member.role)).toEqual(['member', 'owner']);
    await expectAppError(t.app.createInvite(t.a.write), 'forbidden');
    expect((await t.app.setMemberRole(t.b.write, USER_A, 'owner')).members.map((member) => member.role)).toEqual(['owner', 'owner']);
    // An owner may step down themself while another owner is there.
    expect((await t.app.setMemberRole(t.b.write, USER_B, 'member')).members.map((member) => member.role)).toEqual(['owner', 'member']);
    // Saying what is so already changes nothing.
    expect((await t.app.setMemberRole(t.a.write, USER_B, 'member')).members.map((member) => member.role)).toEqual(['owner', 'member']);
    expect((await t.app.setMemberRole(t.a.write, USER_A, 'owner')).members.map((member) => member.role)).toEqual(['owner', 'member']);
  });

  it('an account always has an owner: its only one cannot be made a member, by themself or anybody', async () => {
    const t = await teams();
    const before = await stateOf(t, t.a.orgId, [USER_A, USER_B]);
    const refused = await expectAppError(t.app.setMemberRole(t.a.write, USER_A, 'member'), 'conflict');
    expect([refused.message, LAST_OWNER]).toEqual(['the account needs an owner', 'the account needs an owner']);
    expect(await stateOf(t, t.a.orgId, [USER_A, USER_B])).toBe(before);
    expect((await t.app.me(t.a.read)).account.role).toBe('owner');
  });

  it('of two owners who step down at the same moment at least one stays an owner', async () => {
    const t = await teams();
    await t.app.setMemberRole(t.a.write, USER_B, 'owner');
    await Promise.allSettled([t.app.setMemberRole(t.a.write, USER_A, 'member'), t.app.setMemberRole(t.b.write, USER_B, 'member')]);
    expect((await membersOf(t, t.a)).filter((member) => member.role === 'owner').length).toBeGreaterThanOrEqual(1);
  });

  it.each(['get', 'replace'] as const)('gives no role to somebody who left in the same moment (before the %s of their membership): not_found, and no membership is written', async (method) => {
    const t = await teams();
    justBefore(t, t.a.orgId, method, `member:${USER_B}`, () => t.app.leave(t.b.write));
    await expectAppError(t.app.setMemberRole(t.a.write, USER_B, 'owner'), 'not_found');
    expect(await keys(t, t.a.orgId)).not.toContain(`member:${USER_B}`);
    expect((await membersOf(t, t.a)).map((member) => [member.id, member.role])).toEqual([[USER_A, 'owner']]);
  });

  it.each(['admin', 'Owner', '', undefined, null, 1, ['owner'], { role: 'owner' }])('knows the roles owner and member, and not %j: invalid', async (role) => {
    const t = await teams();
    const before = await stateOf(t, t.a.orgId, [USER_A, USER_B]);
    await expectAppError(t.app.setMemberRole(t.a.write, USER_B, role), 'invalid');
    expect(await stateOf(t, t.a.orgId, [USER_A, USER_B])).toBe(before);
  });

  it.each([
    ['a member of another account', USER_D],
    ['the owner of another account', USER_C],
    ['somebody unknown', userIdOf(404)],
    ['the key of a membership', `member:${USER_B}`],
    ['nothing', ''],
  ])('%s is nobody to an owner: not_found for a role, for a removal and for a handover, and nothing changes anywhere', async (_who, target) => {
    const t = await teams();
    await register(t, t.a);
    t.workspace(TOKEN_C).sharePage(PAGE);
    t.workspace(TOKEN_D).sharePage(PAGE);
    const before = [await stateOf(t, t.a.orgId, [USER_A, USER_B]), await stateOf(t, t.c.orgId, [USER_C, USER_D])];
    t.fromNowOn();
    const errors = [
      await expectAppError(t.app.setMemberRole(t.a.write, target, 'owner'), 'not_found'),
      await expectAppError(t.app.setMemberRole(t.a.write, target, 'member'), 'not_found'),
      await expectAppError(t.app.removeMember(t.a.write, target), 'not_found'),
      await expectAppError(t.app.setPageReader(t.a.write, PAGE, target), 'not_found'),
    ];
    expect(new Set(errors.map((error) => error.message))).toEqual(new Set(['not_found']));
    expect([await stateOf(t, t.a.orgId, [USER_A, USER_B]), await stateOf(t, t.c.orgId, [USER_C, USER_D])]).toEqual(before);
    // Nobody's Notion was asked on behalf of somebody who is no member.
    for (const token of [TOKEN_A, TOKEN_B, TOKEN_C, TOKEN_D]) expect(t.calls(t.workspace(token))).toEqual({});
  });
});

/** Ann's team with a page each: PAGE read by Ann, PAGE_2 by Bob; each has a live meeting. Cid could read both. */
async function teamWithPages() {
  const t = await teams();
  for (const [person, page, block] of [[t.a, PAGE, BLOCK], [t.b, PAGE_2, pageId(902)]] as const) {
    record(person.notion, page, block, `Notes of ${page === PAGE ? 'Ann' : 'Bob'}`);
    await t.app.addWatchedPage(person.write, page);
    expect(await deliver(t, t.hook, page)).toBe('page_changed');
  }
  t.c.notion.sharePage(PAGE);
  t.c.notion.sharePage(PAGE_2);
  return t;
}

describe('an owner renews the links of all boards of the account (security review, M4)', () => {
  /** The key in a board link. */
  const keyOf = (url: string): string => url.slice(url.lastIndexOf('/') + 1);
  const linkOf = (person: Person, block: string): string => person.notion.boardLinks.find((link) => link.blockId === block)?.url as string;
  const idOf = (url: string): string => url.split('/').at(-2) as string;
  const opens = async (t: World, url: string): Promise<boolean> => {
    try {
      await t.app.getSnapshot(idOf(url), keyOf(url));
      return true;
    } catch {
      return false;
    }
  };

  it('gives every board a new key and writes the new link into its Notion page with the connection of the page\'s reader; the old links open nothing, and whoever is connected is dropped', async () => {
    expect(ROTATE_LINKS_PAGE).toBe(3);
    const t = await teamWithPages();
    const before = [linkOf(t.a, BLOCK), linkOf(t.b, pageId(902))];
    await t.connections.addConnection({ connectionId: 'c1', meetingId: idOf(before[1] as string), peer: 'p1', name: 'Bob' });
    t.clock.advance(60);
    t.scheduler.drain();
    t.fromNowOn();
    expect(await t.app.rotateBoardLinks(t.a.write)).toEqual({ rotated: 2, pending: 0 });
    const after = [linkOf(t.a, BLOCK), linkOf(t.b, pageId(902))];
    for (const n of [0, 1]) {
      expect(after[n]).not.toBe(before[n]);
      expect(idOf(after[n] as string)).toBe(idOf(before[n] as string));
      expect([await opens(t, before[n] as string), await opens(t, after[n] as string)]).toEqual([false, true]);
    }
    // Each page was written with its own reader's connection, once, and with nobody else's.
    expect([t.calls(t.a.notion), t.calls(t.b.notion), t.calls(t.c.notion)]).toEqual([{ updateBoardLink: 1 }, { updateBoardLink: 1 }, {}]);
    expect(t.broadcaster.closed).toEqual(['c1']);
    expect(t.log.entries.at(-1)).toEqual({ level: 'info', message: 'board links of the account renewed', data: { orgId: t.a.orgId, rotated: 2, pending: 0 } });
    // (A live board has its ticks: none is queued for it.)
    expect(t.scheduler.ticks).toEqual([]);
  });

  it('gives a board whose page has no reader its new key all the same (the old link opens nothing from that moment) and counts its link as still to be written; it is written once somebody reads the page again', async () => {
    const t = await teamWithPages();
    const before = [linkOf(t.a, BLOCK), linkOf(t.b, pageId(902))];
    await t.app.removeMember(t.a.write, USER_B);
    t.clock.advance(60);
    t.fromNowOn();
    expect(await t.app.rotateBoardLinks(t.a.write)).toEqual({ rotated: 1, pending: 1 });
    expect(t.calls(t.b.notion)).toEqual({});
    expect([await opens(t, before[0] as string), await opens(t, before[1] as string)]).toEqual([false, false]);
    expect(t.log.entries.at(-1)?.data).toEqual({ orgId: t.a.orgId, rotated: 1, pending: 1 });
    // Nobody reads the page: the ticks have nobody's connection to write with.
    t.clock.advance(60);
    await pump(t);
    expect(t.a.notion.calls.filter((call) => call.method === 'updateBoardLink')).toHaveLength(1);
    // The owner takes the page over: the next tick writes a link that opens the board, with the owner's connection.
    t.a.notion.sharePage(PAGE_2);
    await t.app.setPageReader(t.a.write, PAGE_2, USER_A);
    t.clock.advance(60);
    await pump(t);
    const written = t.a.notion.calls.filter((call) => call.method === 'updateBoardLink').at(-1) as { url: string };
    expect([idOf(written.url), await opens(t, written.url)]).toEqual([idOf(before[1] as string), true]);
    expect(t.calls(t.b.notion)).toEqual({});
  });

  it('gives a board whose link could not be written (Notion failed) its new key all the same; the page gets a link that opens the board as soon as Notion answers again', async () => {
    const t = await teamWithPages();
    const before = linkOf(t.a, BLOCK);
    t.clock.advance(60);
    t.a.notion.failures.updateBoardLink = new Error('notion is down');
    expect(await t.app.rotateBoardLinks(t.a.write)).toEqual({ rotated: 1, pending: 1 });
    expect([linkOf(t.a, BLOCK), await opens(t, before)]).toEqual([before, false]);
    delete t.a.notion.failures.updateBoardLink;
    t.clock.advance(60);
    await pump(t);
    expect([linkOf(t.a, BLOCK) === before, await opens(t, linkOf(t.a, BLOCK))]).toEqual([false, true]);
  });

  it('counts as still to be written the link of a board whose key somebody else replaced while it was being written: that key is the board\'s', async () => {
    const t = await teamWithPages();
    const before = linkOf(t.a, BLOCK);
    t.clock.advance(60);
    const update = t.a.notion.updateBoardLink.bind(t.a.notion);
    let operators = '';
    t.a.notion.updateBoardLink = async (...args) => {
      operators = (await t.app.rotateKeys(idOf(before), ADMIN)).url;
      return update(...args);
    };
    expect(await t.app.rotateBoardLinks(t.a.write)).toEqual({ rotated: 1, pending: 1 });
    expect([await opens(t, before), await opens(t, operators), await opens(t, linkOf(t.a, BLOCK))]).toEqual([false, true, false]);
  });

  it('fails as the store failed when the boards cannot be listed: only a cursor is the caller\'s mistake', async () => {
    const t = await teamWithPages();
    t.meetings.listMeetings = async () => {
      throw new Error('table unavailable');
    };
    await expect(t.app.rotateBoardLinks(t.a.write)).rejects.toThrow('table unavailable');
  });

  it('replaces the key of a board whose link was written within the last 30 seconds as well (another write of it may be under way: this one waits for the tick)', async () => {
    const t = await teamWithPages();
    t.clock.advance(60);
    expect(await t.app.rotateBoardLinks(t.a.write)).toEqual({ rotated: 2, pending: 0 });
    const before = [linkOf(t.a, BLOCK), linkOf(t.b, pageId(902))];
    t.clock.advance(29);
    t.fromNowOn();
    expect(await t.app.rotateBoardLinks(t.a.write)).toEqual({ rotated: 0, pending: 2 });
    expect([t.calls(t.a.notion), t.calls(t.b.notion)]).toEqual([{}, {}]);
    expect([await opens(t, before[0] as string), await opens(t, before[1] as string)]).toEqual([false, false]);
    t.clock.advance(1);
    await pump(t);
    expect([await opens(t, linkOf(t.a, BLOCK)), await opens(t, linkOf(t.b, pageId(902)))]).toEqual([true, true]);
    t.clock.advance(30);
    expect(await t.app.rotateBoardLinks(t.a.write)).toEqual({ rotated: 2, pending: 0 });
  });

  it('counts a board whose link was never posted as renewed: its key is new, and there is nothing to write', async () => {
    const t = await teams();
    const meeting = await store(t, t.a.orgId, USER_A, 1);
    expect(await t.app.rotateBoardLinks(t.a.write)).toEqual({ rotated: 1, pending: 0 });
    await expectAppError(t.app.getSnapshot(meeting.id, 'key-1'), 'not_found');
    expect(t.scheduler.ticks).toEqual([]);
  });

  it('goes through the boards 3 at a time, newest first: an answer that is not the last says where to go on, and going on finishes', async () => {
    const t = await teamWithPages();
    await t.app.setAccountPlan(ADMIN, t.a.orgId, { plan: 'team' });
    for (const n of [3, 4]) {
      t.clock.advance(60);
      record(t.a.notion, pageId(n), pageId(900 + n));
      await t.app.addWatchedPage(t.a.write, pageId(n));
      await deliver(t, t.hook, pageId(n));
    }
    t.clock.advance(60);
    const before = [linkOf(t.a, BLOCK), linkOf(t.b, pageId(902)), linkOf(t.a, pageId(903)), linkOf(t.a, pageId(904))];
    const first = await t.app.rotateBoardLinks(t.a.write);
    expect(first).toEqual({ rotated: 3, pending: 0, next: expect.any(String) });
    expect(await Promise.all(before.map((url) => opens(t, url)))).toEqual([true, false, false, false]);
    const last = await t.app.rotateBoardLinks(t.a.write, first.next);
    expect(last).toEqual({ rotated: 1, pending: 0 });
    expect('next' in last).toBe(false);
    expect(await Promise.all(before.map((url) => opens(t, url)))).toEqual([false, false, false, false]);
    await expectAppError(t.app.rotateBoardLinks(t.a.write, 'no cursor'), 'invalid');
    await expectAppError(t.app.rotateBoardLinks(t.a.write, 7), 'invalid');
  });

  it('renews the link of a board that ended, too; a tick is queued for it before the link is written, in case this request does not finish', async () => {
    const t = await teamWithPages();
    const before = linkOf(t.a, BLOCK);
    await endLive(t, t.a.orgId);
    t.scheduler.drain();
    t.clock.advance(60);
    expect(await t.app.rotateBoardLinks(t.a.write)).toEqual({ rotated: 2, pending: 0 });
    expect([await opens(t, before), await opens(t, linkOf(t.a, BLOCK))]).toEqual([false, true]);
    expect(t.scheduler.ticks.map((tick) => [tick.delaySeconds, tick.seq]).sort()).toEqual([[30, 0], [30, 0]]);
    expect(t.scheduler.ticks.map((tick) => tick.meetingId).sort()).toEqual([idOf(before), idOf(linkOf(t.b, pageId(902)))].sort());
  });

  it('queues one tick for an ended board whose link is owed, however often the links are renewed; each new key is tried for an hour of its own, on that one chain of ticks (third review, L3; fourth review, N5)', async () => {
    expect(LINK_RETRY_SECONDS).toBe(3600);
    const t = await teamWithPages();
    const ids = [idOf(linkOf(t.a, BLOCK)), idOf(linkOf(t.b, pageId(902)))].sort();
    await endLive(t, t.a.orgId);
    t.scheduler.drain();
    t.clock.advance(60);
    for (const person of [t.a, t.b]) person.notion.failures.updateBoardLink = new Error('notion is down');
    let last = t.clock.now();
    for (let n = 0; n < 40; n += 1) {
      last = t.clock.now();
      expect(await t.app.rotateBoardLinks(t.a.write)).toEqual({ rotated: 0, pending: 2 });
      t.clock.advance(1);
    }
    expect(t.scheduler.ticks.map((tick) => [tick.meetingId, tick.delaySeconds, tick.seq]).sort()).toEqual(ids.map((id) => [id, 30, 0]));
    for (const id of ids) expect((await t.meetings.getMeeting(id))?.linkPendingSince).toBe(last);
    // A renewal late in the hour: the new key has an hour of its own, and no second chain.
    t.clock.advance(LINK_RETRY_SECONDS - 60);
    await pump(t);
    const late = t.clock.now();
    expect(await t.app.rotateBoardLinks(t.a.write)).toEqual({ rotated: 0, pending: 2 });
    expect(t.scheduler.ticks.map((tick) => tick.meetingId).sort()).toEqual(ids);
    for (const id of ids) expect((await t.meetings.getMeeting(id))?.linkPendingSince).toBe(late);
    // The hour runs from the last new key: the chain stops then.
    t.clock.advance(LINK_RETRY_SECONDS - 1);
    await pump(t);
    expect(t.scheduler.ticks.map((tick) => tick.meetingId).sort()).toEqual(ids);
    t.clock.advance(1);
    await pump(t);
    expect(t.scheduler.ticks).toEqual([]);
    // After it, renewing the links begins a new hour, with one tick per board again.
    const again = t.clock.now();
    for (let n = 0; n < 3; n += 1) expect(await t.app.rotateBoardLinks(t.a.write)).toEqual({ rotated: 0, pending: 2 });
    expect(t.scheduler.ticks.map((tick) => tick.meetingId).sort()).toEqual(ids);
    for (const id of ids) expect((await t.meetings.getMeeting(id))?.linkPendingSince).toBe(again);
  });

  it('an account without boards: nothing to do', async () => {
    const t = await teams();
    expect(await t.app.rotateBoardLinks(t.a.write)).toEqual({ rotated: 0, pending: 0 });
  });
});

describe('a member is removed, or leaves', () => {
  it.each([
    ['removed by an owner', (t: Teams) => t.app.removeMember(t.a.write, USER_B)],
    ['leaving', async (t: Teams) => void (await t.app.leave(t.b.write))],
  ])('%s: their sessions and tokens are gone at once, and they belong to no account; the others keep everything', async (_how, go) => {
    const t = await teamWithPages();
    const phone = await signIn(t, USER_B, TOKEN_B, { refreshToken: 'nrt_B' });
    await t.app.storeConnection(t.a.orgId, USER_B, 'slack', 'xoxb-OF-B');
    await t.orgConnections.notionFor(t.a.orgId, USER_B);
    const others = async () => JSON.stringify([
      await t.config.forOrg(t.a.orgId).get(`member:${USER_A}`),
      await t.config.get(`session:${hashKey(t.a.session)}`),
      await t.config.forOrg(t.a.orgId).get(`session:${hashKey(t.a.session)}`),
      await t.orgTokens.get(t.a.orgId, USER_A, 'notion'),
      await t.config.forOrg(t.a.orgId).get(`watch:notion:${PAGE}`),
      await stateOf(t, t.c.orgId, [USER_C, USER_D]),
    ]);
    const before = await others();
    const answer = await go(t);
    if (answer !== undefined) expect(answer).toEqual({ members: [{ id: USER_A, name: 'Ann', role: 'owner', joinedAt: '2026-01-01T00:00:00.000Z' }] });
    for (const session of [t.b, phone]) {
      await expectAppError(t.app.me(session.read), 'unauthorized');
      await expectAppError(t.app.listMyMeetings(session.read), 'unauthorized');
      await expectAppError(t.app.addWatchedPage(session.write, PAGE_3), 'unauthorized');
    }
    expect((await keys(t)).filter((key) => key.includes(hashKey(t.b.session)) || key.includes(hashKey(phone.session)))).toEqual([]);
    expect((await t.config.forOrg(t.a.orgId).list('session:')).map((entry) => entry.value)).toEqual([USER_A]);
    for (const kind of ['notion', 'notion-refresh', 'slack'] as const) expect(await t.orgTokens.get(t.a.orgId, USER_B, kind)).toBeUndefined();
    expect(await t.orgConnections.notionFor(t.a.orgId, USER_B)).toBeUndefined();
    expect(await t.config.get(`user:notion:${USER_B}`)).toBeUndefined();
    expect((await keys(t, t.a.orgId)).filter((key) => key.includes(USER_B))).toEqual([]);
    expect(await others()).toBe(before);
    expect(t.log.entries.at(-1)).toEqual({ level: 'info', message: 'member left the account', data: { orgId: t.a.orgId } });
    // Signing in again is a new account of their own, with nothing of the team's.
    const again = await signIn(t, USER_B, TOKEN_B);
    expect(again.orgId).not.toBe(t.a.orgId);
    expect((await t.app.me(again.read)).account.role).toBe('owner');
    expect([await pagesOf(t, again), await titlesOf(t, again), (await membersOf(t, again)).map((member) => member.id)]).toEqual([[], [], [USER_B]]);
    // And the sessions of before stay over.
    await expectAppError(t.app.me(t.b.read), 'unauthorized');
  });

  it('the pages they read stay the account\'s, need a reader, and are not read; nobody else can take them; after 14 days unread they are released', async () => {
    expect(STALE_CLAIM_SECONDS).toBe(14 * DAY);
    const t = await teamWithPages();
    const created = (await pagesOf(t, t.a))[0]?.createdAt;
    await t.app.removeMember(t.a.write, USER_B);
    expect(await pagesOf(t, t.a)).toEqual([
      { pageId: PAGE_2, notionUrl: `https://www.notion.so/${PAGE_2.replaceAll('-', '')}`, readerId: '', readerName: '', needsReader: true, createdAt: created },
      { pageId: PAGE, notionUrl: `https://www.notion.so/${PAGE.replaceAll('-', '')}`, readerId: USER_A, readerName: 'Ann', needsReader: false, createdAt: created },
    ]);
    expect(await t.config.forOrg(t.a.orgId).get(`watch:notion:${PAGE_2}`)).toBe(JSON.stringify({ userId: '', createdAt: created }));
    expect(await t.config.get(`claim:notion:${PAGE_2}`)).toBeDefined();
    await expectAppError(t.app.addWatchedPage(t.c.write, PAGE_2), 'conflict');
    // Not read by an event, by the sweep or by the ticks of its live meeting, with anybody's connection.
    t.fromNowOn();
    record(t.a.notion, PAGE_2, pageId(903));
    await expect(deliver(t, t.hook, PAGE_2)).rejects.toMatchObject({ name: 'OrgNotConnectedError' });
    await t.app.sweep();
    await pump(t);
    // (Ann's own page and meeting are read as ever: the page in the account's next turn.)
    await t.app.sweep();
    expect(t.calls(t.a.notion)).toEqual({ findMeetingBlocks: 1, fetchTranscript: 1 });
    for (const token of [TOKEN_B, TOKEN_C]) expect(t.calls(t.workspace(token))).toEqual({});
    expect(t.orgTokens.reads.filter((read) => read.userId !== USER_A)).toEqual([]);
    expect(await t.config.forOrg(t.a.orgId).get(`watch-unreadable:notion:${PAGE_2}`)).toBe(t.clock.now());
    t.clock.advance(14 * DAY - 1);
    for (let turn = 0; turn < 2; turn += 1) await t.app.sweep();
    expect(await t.config.get(`claim:notion:${PAGE_2}`)).toBeDefined();
    t.clock.advance(1);
    for (let turn = 0; turn < 2; turn += 1) await t.app.sweep();
    expect(await t.config.get(`claim:notion:${PAGE_2}`)).toBeUndefined();
    expect((await pagesOf(t, await signIn(t, USER_A, TOKEN_A))).map((page) => page.pageId)).toEqual([PAGE]);
    const c = await signIn(t, USER_C, TOKEN_C);
    expect((await t.app.addWatchedPage(c.write, PAGE_2)).pages.map((page) => page.pageId)).toEqual([PAGE_2]);
  });

  it('a page that needs a reader is kept by a handover within the 14 days: read again, and what was noted against it is gone', async () => {
    const t = await teamWithPages();
    await t.app.leave(t.b.write);
    for (let turn = 0; turn < 2; turn += 1) await t.app.sweep();
    expect(await t.config.forOrg(t.a.orgId).get(`watch-unreadable:notion:${PAGE_2}`)).toBe(t.clock.now());
    t.clock.advance(13 * DAY);
    const a = await signIn(t, USER_A, TOKEN_A);
    a.notion.sharePage(PAGE_2);
    const pages = (await t.app.setPageReader(a.write, PAGE_2, USER_A)).pages;
    expect(pages.map((page) => [page.pageId, page.readerId, page.needsReader])).toEqual([[PAGE_2, USER_A, false], [PAGE, USER_A, false]]);
    expect(await t.config.forOrg(t.a.orgId).get(`watch-unreadable:notion:${PAGE_2}`)).toBeUndefined();
    t.clock.advance(2 * DAY);
    await t.app.sweep();
    await t.app.sweep();
    expect(await t.config.get(`claim:notion:${PAGE_2}`)).toBeDefined();
  });

  it('a removal that stopped half-way (the membership is gone, the token and the reader of the page are still there): the page needs a reader and is read with no connection at all, until an owner hands it over (fourth review, N2)', async () => {
    const t = await teamWithPages();
    const [meeting] = (await t.meetings.listMeetings(t.a.orgId, 10)).meetings.filter((found) => found.source.type === 'notion' && found.source.pageId === PAGE_2) as [Meeting];
    // As far as the removal got: what leads Bob to the account, and his row.
    await t.config.deleteIfEquals(`user:notion:${USER_B}`, t.a.orgId);
    await t.config.forOrg(t.a.orgId).delete(`member:${USER_B}`);
    expect(await t.orgTokens.get(t.a.orgId, USER_B, 'notion')).toBe(TOKEN_B);
    expect((await pagesOf(t, t.a)).map(({ pageId: id, readerName, needsReader }) => [id, readerName, needsReader])).toEqual([[PAGE_2, '', true], [PAGE, 'Ann', false]]);
    // Not read by an event, by the tick of its live meeting or by the sweep.
    t.fromNowOn();
    record(t.b.notion, PAGE_2, pageId(903));
    await expect(deliver(t, t.hook, PAGE_2)).rejects.toMatchObject({ name: 'OrgNotConnectedError' });
    t.b.notion.appendTranscript(pageId(902), 'said after Bob was removed', 'Bob');
    t.clock.advance(301);
    await t.app.tick(meeting.id, meeting.tickSeq);
    for (let turn = 0; turn < 2; turn += 1) await t.app.sweep();
    expect(t.calls(t.b.notion)).toEqual({});
    expect(t.orgTokens.reads.filter((read) => read.userId === USER_B)).toEqual([]);
    expect(await t.meetings.listSegments(meeting.id)).toEqual([]);
    // The owner repairs it like any page that needs a reader.
    t.a.notion.sharePage(PAGE_2);
    expect((await t.app.setPageReader(t.a.write, PAGE_2, USER_A)).pages.map(({ readerName, needsReader }) => [readerName, needsReader])).toEqual([['Ann', false], ['Ann', false]]);
  });

  it('an owner removes another owner; nobody removes themself that way (leaving is its own request)', async () => {
    const t = await teams();
    await t.app.setMemberRole(t.a.write, USER_B, 'owner');
    await expectAppError(t.app.removeMember(t.b.write, USER_B), 'invalid');
    expect((await t.app.removeMember(t.b.write, USER_A)).members.map((member) => member.id)).toEqual([USER_B]);
    await expectAppError(t.app.me(t.a.read), 'unauthorized');
  });

  it('the only owner cannot leave while they are the only owner: with other members, or alone (deleting the account is the way then)', async () => {
    const t = await teams();
    const before = await stateOf(t, t.a.orgId, [USER_A, USER_B]);
    expect((await expectAppError(t.app.leave(t.a.write), 'conflict')).message).toBe(LAST_OWNER);
    expect(await stateOf(t, t.a.orgId, [USER_A, USER_B])).toBe(before);
    expect((await t.app.me(t.a.read)).account.role).toBe('owner');
    const e = await signIn(t, USER_E, TOKEN_E);
    expect((await expectAppError(t.app.leave(e.write), 'conflict')).message).toBe(LAST_OWNER);
    expect((await t.app.me(e.read)).account.role).toBe('owner');
    // With a second owner, the first may go; the account goes on.
    await t.app.setMemberRole(t.a.write, USER_B, 'owner');
    await t.app.leave(t.a.write);
    expect(await membersOf(t, t.b)).toEqual([expect.objectContaining({ id: USER_B, role: 'owner' })]);
  });

  it('what leads a person to ANOTHER account is not touched by removing a leftover of them here', async () => {
    const t = await teams();
    // (A leftover: Dee is a member of Cid's account, and a row of hers is in Ann's.)
    await t.config.forOrg(t.a.orgId).set(`member:${USER_D}`, JSON.stringify({ role: 'member', name: 'Dee' }));
    await t.app.removeMember(t.a.write, USER_D);
    expect(await t.config.get(`user:notion:${USER_D}`)).toBe(t.c.orgId);
    expect((await t.app.me(t.d.read)).account.id).toBe(t.c.orgId);
    expect(await t.orgTokens.get(t.c.orgId, USER_D, 'notion')).toBe(TOKEN_D);
  });
});

describe('handing a page over to another reader', () => {
  it('an owner makes a member the reader, if that member\'s OWN connection can read the page: asked now, with nobody else\'s', async () => {
    const t = await teamWithPages();
    const created = (await pagesOf(t, t.a))[1]?.createdAt;
    const claim = await t.config.get(`claim:notion:${PAGE}`);
    t.clock.advance(60);
    t.fromNowOn();
    // Bob cannot see Ann's page: refused, though Ann (who asks) and Cid can.
    const refused = await expectAppError(t.app.setPageReader(t.a.write, PAGE, USER_B), 'conflict');
    expect([refused.message, READER_CANNOT_READ]).toEqual(['this member cannot read the page', 'this member cannot read the page']);
    expect(t.calls(t.b.notion)).toEqual({ canReadPage: 1 });
    expect(t.calls(t.a.notion)).toEqual({});
    expect(t.orgTokens.reads.every((read) => read.userId === USER_B)).toBe(true);
    expect((await pagesOf(t, t.a)).map((page) => page.readerId)).toEqual([USER_B, USER_A]);
    // Once the page is shared with Bob's connection, it works.
    t.b.notion.sharePage(PAGE);
    await t.config.forOrg(t.a.orgId).set(`watch-unreadable:notion:${PAGE}`, t.clock.now());
    t.fromNowOn();
    const handed = await t.app.setPageReader(t.a.write, `https://www.notion.so/Weekly-${PAGE.replaceAll('-', '')}`, USER_B);
    expect(handed.pages).toEqual([
      expect.objectContaining({ pageId: PAGE_2, readerId: USER_B }),
      { pageId: PAGE, notionUrl: `https://www.notion.so/${PAGE.replaceAll('-', '')}`, readerId: USER_B, readerName: 'Bob', needsReader: false, createdAt: created },
    ]);
    expect(t.calls(t.b.notion)).toEqual({ canReadPage: 1 });
    // (The caller's own connection is asked for the titles of the list that is answered, and for nothing else.)
    expect(t.calls(t.a.notion)).toEqual({ pageTitle: 2 });
    // What changed is the account's own entry; the claim, system-wide, is as it was.
    expect(await t.config.forOrg(t.a.orgId).get(`watch:notion:${PAGE}`)).toBe(JSON.stringify({ userId: USER_B, createdAt: created }));
    expect(await t.config.get(`claim:notion:${PAGE}`)).toBe(claim);
    expect(await t.config.forOrg(t.a.orgId).get(`watch-unreadable:notion:${PAGE}`)).toBeUndefined();
    expect(t.log.entries.at(-1)).toEqual({ level: 'info', message: 'reader of a watched page changed', data: { orgId: t.a.orgId } });
  });

  it('refuses a member who has no connection, and is busy when Notion cannot be asked: nothing changes either way', async () => {
    const t = await teamWithPages();
    t.b.notion.sharePage(PAGE);
    const before = await stateOf(t, t.a.orgId, [USER_A, USER_B]);
    t.b.notion.failures.canReadPage = new TypeError('notion is down');
    t.fromNowOn();
    await expectAppError(t.app.setPageReader(t.a.write, PAGE, USER_B), 'busy');
    expect(t.log.entries).toEqual([{ level: 'warn', message: 'asking notion for a page failed', data: { orgId: t.a.orgId, error: 'TypeError' } }]);
    t.b.notion.failures.canReadPage = 'not an error' as never;
    await expectAppError(t.app.setPageReader(t.a.write, PAGE, USER_B), 'busy');
    expect(t.log.entries.at(-1)?.data).toEqual({ orgId: t.a.orgId, error: 'unknown' });
    delete t.b.notion.failures.canReadPage;
    expect(await stateOf(t, t.a.orgId, [USER_A, USER_B])).toBe(before);
    await t.app.disconnectNotion(t.b.write);
    const disconnected = await stateOf(t, t.a.orgId, [USER_A, USER_B]);
    expect((await expectAppError(t.app.setPageReader(t.a.write, PAGE, USER_B), 'conflict')).message).toBe(READER_CANNOT_READ);
    expect(await stateOf(t, t.a.orgId, [USER_A, USER_B])).toBe(disconnected);
  });

  it('a member may take a page over themself, and hand none to anybody else: not their own, not to an owner, not to somebody of another account', async () => {
    const t = await teamWithPages();
    t.a.notion.sharePage(PAGE_2);
    t.b.notion.sharePage(PAGE);
    const before = await stateOf(t, t.a.orgId, [USER_A, USER_B]);
    t.fromNowOn();
    for (const [page, target] of [[PAGE_2, USER_A], [PAGE, USER_A], [PAGE_2, USER_D], [PAGE_2, undefined], [pageId(404), USER_A], [PAGE_2, '']] as const) {
      await expectAppError(t.app.setPageReader(t.b.write, page, target), 'forbidden');
    }
    expect(await stateOf(t, t.a.orgId, [USER_A, USER_B])).toBe(before);
    for (const token of [TOKEN_A, TOKEN_B]) expect(t.calls(t.workspace(token))).toEqual({});
    expect((await t.app.setPageReader(t.b.write, PAGE, USER_B)).pages.map((page) => page.readerId)).toEqual([USER_B, USER_B]);
    // An owner hands a page to themself the same way (their own connection must read it).
    expect((await t.app.setPageReader(t.a.write, PAGE_2, USER_A)).pages.map((page) => page.readerId)).toEqual([USER_A, USER_B]);
  });

  it('is about a page of the caller\'s account only: another account\'s page, an unknown one and no page at all are not_found', async () => {
    const t = await teamWithPages();
    await register(t, t.c, PAGE_3);
    t.a.notion.sharePage(PAGE_3);
    const before = [await stateOf(t, t.a.orgId, [USER_A, USER_B]), await stateOf(t, t.c.orgId, [USER_C, USER_D])];
    t.fromNowOn();
    for (const page of [PAGE_3, pageId(404), 'weekly', '', `claim:notion:${PAGE_3}`]) await expectAppError(t.app.setPageReader(t.a.write, page, USER_A), 'not_found');
    // Cid, owner of the other account, cannot make anybody the reader of Ann's page: not Dee, not himself, not Ann.
    for (const target of [USER_D, USER_C, USER_A]) await expectAppError(t.app.setPageReader(t.c.write, PAGE, target), 'not_found');
    expect([await stateOf(t, t.a.orgId, [USER_A, USER_B]), await stateOf(t, t.c.orgId, [USER_C, USER_D])]).toEqual(before);
    for (const token of [TOKEN_A, TOKEN_B, TOKEN_C, TOKEN_D]) expect(t.calls(t.workspace(token))).toEqual({});
  });

  it('switches the live meeting of the page to the new reader\'s connection from the next read on; who the meeting was created for is not rewritten', async () => {
    const t = await teamWithPages();
    // (A third live board: more than the free plan has at once.)
    await t.app.setAccountPlan(ADMIN, t.a.orgId, { plan: 'team' });
    const [meeting] = (await t.meetings.listMeetings(t.a.orgId, 10)).meetings.filter((found) => found.source.type === 'notion' && found.source.pageId === PAGE) as [Meeting];
    // Bob's connection sees the same page and block (it is shared with him), with what is said there.
    record(t.b.notion, PAGE, BLOCK);
    t.a.notion.appendTranscript(BLOCK, 'said where Ann sees it', 'Ann');
    t.b.notion.appendTranscript(BLOCK, 'said where Bob sees it', 'Bob');
    await t.app.setPageReader(t.a.write, PAGE, USER_B);
    t.clock.advance(301);
    t.fromNowOn();
    await t.app.tick(meeting.id, 0);
    expect((await t.meetings.listSegments(meeting.id)).map((segment) => segment.text)).toEqual(['said where Bob sees it']);
    expect(t.calls(t.a.notion)).toEqual({});
    expect(t.calls(t.b.notion).fetchTranscript).toBe(1);
    expect(t.orgTokens.reads.every((read) => read.orgId === t.a.orgId && read.userId === USER_B)).toBe(true);
    expect((await t.meetings.getMeeting(meeting.id))?.connectionUserId).toBe(USER_A);
    // New meetings of the page are found with Bob's connection, and created for him.
    record(t.b.notion, PAGE, pageId(950));
    record(t.a.notion, PAGE, pageId(951));
    expect(await deliver(t, t.hook, PAGE)).toBe('page_changed');
    expect((await liveOf(t)).filter((live) => live.orgId === t.a.orgId).map((live) => [live.userId, live.blockId])).toEqual([[USER_B, pageId(902)], [USER_B, pageId(950)], [USER_A, BLOCK]]);
    expect(t.calls(t.a.notion)).toEqual({});
  });

  it('keeps the team\'s records going when the first reader leaves: the page is still read, with the reader it was handed to', async () => {
    const t = await teamWithPages();
    // (A third live board: more than the free plan has at once.)
    await t.app.setAccountPlan(ADMIN, t.a.orgId, { plan: 'team' });
    t.b.notion.sharePage(PAGE);
    await t.app.setPageReader(t.a.write, PAGE, USER_B);
    await t.app.setMemberRole(t.a.write, USER_B, 'owner');
    await t.app.leave(t.a.write);
    expect((await pagesOf(t, t.b)).map((page) => [page.pageId, page.readerId, page.needsReader])).toEqual([[PAGE_2, USER_B, false], [PAGE, USER_B, false]]);
    record(t.b.notion, PAGE, pageId(950));
    t.fromNowOn();
    expect(await t.app.sweep()).toHaveLength(1);
    expect(t.calls(t.a.notion)).toEqual({});
    expect((await liveOf(t)).some((live) => live.userId === USER_B && live.blockId === pageId(950))).toBe(true);
  });

  it('a meeting of a page the account no longer watches is read with the connection of who it was created for, as it always was', async () => {
    const t = await teamWithPages();
    const [meeting] = (await t.meetings.listMeetings(t.a.orgId, 10)).meetings.filter((found) => found.source.type === 'notion' && found.source.pageId === PAGE) as [Meeting];
    const tick = async (seq: number, text: string): Promise<string[]> => {
      t.a.notion.appendTranscript(BLOCK, text, 'Ann');
      t.clock.advance(301);
      await t.app.tick(meeting.id, seq);
      return (await t.meetings.listSegments(meeting.id)).map((segment) => segment.text);
    };
    // The entry is gone while the claim is still there (a removal half-way): the same.
    const entry = (await t.config.forOrg(t.a.orgId).get(`watch:notion:${PAGE}`)) as string;
    await t.config.forOrg(t.a.orgId).delete(`watch:notion:${PAGE}`);
    expect(await tick(0, 'one')).toEqual(['one']);
    await t.config.forOrg(t.a.orgId).set(`watch:notion:${PAGE}`, entry);
    await t.app.removeWatchedPage(t.a.write, PAGE);
    expect(await tick(1, 'two')).toEqual(['one', 'two']);
    // Another account watches the page now: its reader is none of this meeting's business.
    await t.app.addWatchedPage(t.c.write, PAGE);
    t.fromNowOn();
    expect(await tick(2, 'three')).toEqual(['one', 'two', 'three']);
    expect(t.calls(t.c.notion)).toEqual({});
    expect(t.orgTokens.reads.every((read) => read.orgId === t.a.orgId && read.userId === USER_A)).toBe(true);
  });

  it('a meeting of a page the account no longer watches is read with no connection at all once the person it was created for is no member, whatever is still stored under their name (third review, M1)', async () => {
    const t = await teamWithPages();
    const [meeting] = (await t.meetings.listMeetings(t.a.orgId, 10)).meetings.filter((found) => found.source.type === 'notion' && found.source.pageId === PAGE_2) as [Meeting];
    expect(meeting.connectionUserId).toBe(USER_B);
    await t.app.removeWatchedPage(t.b.write, PAGE_2);
    await t.app.removeMember(t.a.write, USER_B);
    // (A token that a sign-in which ran into the removal left behind, as it could before.)
    await t.orgTokens.put(t.a.orgId, USER_B, 'notion', TOKEN_B);
    t.b.notion.appendTranscript(pageId(902), 'said after Bob was removed', 'Bob');
    t.clock.advance(301);
    t.fromNowOn();
    await t.app.tick(meeting.id, 0);
    expect(t.calls(t.b.notion)).toEqual({});
    expect(t.orgTokens.reads.filter((read) => read.userId === USER_B)).toEqual([]);
    expect(await t.meetings.listSegments(meeting.id)).toEqual([]);
  });
});

describe('membership widens nobody\'s view', () => {
  it('my meetings are those of the pages I read: an owner gets nothing of a member\'s page, a member nothing of an owner\'s or of a colleague\'s', async () => {
    const t = await teamWithPages();
    const e = await joinAs(t, t.a, USER_E, TOKEN_E, { userName: 'Eve' });
    expect([await titlesOf(t, t.a), await titlesOf(t, t.b), await titlesOf(t, e)]).toEqual([['Notes of Ann'], ['Notes of Bob'], []]);
    for (const [person, foreign] of [[t.a, ['Notes of Bob', PAGE_2]], [t.b, ['Notes of Ann', PAGE]], [e, ['Notes of', PAGE, PAGE_2]]] as const) {
      const said = JSON.stringify(await t.app.listMyMeetings(person.read));
      for (const text of foreign) expect(said).not.toContain(text);
      for (const text of foreign) expect(said).not.toContain(text.replaceAll('-', ''));
    }
    // Making Bob an owner changes nothing of what he is given.
    await t.app.setMemberRole(t.a.write, USER_B, 'owner');
    expect(await titlesOf(t, t.b)).toEqual(['Notes of Bob']);
    // Nor does any other answer of the account name a meeting, or its title.
    for (const person of [t.a, t.b, e]) {
      const said = JSON.stringify([await t.app.listWatchedPages(person.read), await t.app.listMembers(person.read), await t.app.me(person.read)]);
      expect(said).not.toContain('Notes of');
    }
  });

  it('after a handover the meetings of the page are in the new reader\'s list and no longer in the old one\'s', async () => {
    const t = await teamWithPages();
    t.b.notion.sharePage(PAGE);
    await t.app.setPageReader(t.a.write, PAGE, USER_B);
    expect([await titlesOf(t, t.a), (await titlesOf(t, t.b)).sort()]).toEqual([[], ['Notes of Ann', 'Notes of Bob']]);
    t.a.notion.sharePage(PAGE);
    await t.app.setPageReader(t.a.write, PAGE, USER_A);
    expect([await titlesOf(t, t.a), await titlesOf(t, t.b)]).toEqual([['Notes of Ann'], ['Notes of Bob']]);
  });

  it('a meeting of a page that needs a reader is in nobody\'s list; of a page no longer watched, in the list of who it was created for', async () => {
    const t = await teams();
    await store(t, t.a.orgId, USER_B, 1);
    await store(t, t.a.orgId, USER_B, 2);
    await store(t, t.a.orgId, USER_A, 3);
    await store(t, t.a.orgId, USER_A, 4, { source: { type: 'push' } });
    await store(t, t.a.orgId, '', 5);
    await store(t, t.c.orgId, USER_A, 6);
    // Page 1 is watched and needs a reader; page 2 and 3 are not watched (any more).
    await t.config.forOrg(t.a.orgId).set(`watch:notion:${pageId(1)}`, JSON.stringify({ userId: '', createdAt: t.clock.now() }));
    expect([await titlesOf(t, t.a), await titlesOf(t, t.b)]).toEqual([['Meeting 3'], ['Meeting 2']]);
    // Ann takes page 1 over (by hand here): its meeting is hers now.
    await t.config.forOrg(t.a.orgId).set(`watch:notion:${pageId(1)}`, JSON.stringify({ userId: USER_A, createdAt: t.clock.now() }));
    expect([await titlesOf(t, t.a), await titlesOf(t, t.b)]).toEqual([['Meeting 3', 'Meeting 1'], ['Meeting 2']]);
  });

  it('the watched pages are the account\'s to see: every member gets where each page is, who reads it and whether somebody does, and nothing of what is in it', async () => {
    const t = await teamWithPages();
    const expected = [
      { pageId: PAGE_2, notionUrl: `https://www.notion.so/${PAGE_2.replaceAll('-', '')}`, readerId: USER_B, readerName: 'Bob', needsReader: false, createdAt: t.clock.now() },
      { pageId: PAGE, notionUrl: `https://www.notion.so/${PAGE.replaceAll('-', '')}`, readerId: USER_A, readerName: 'Ann', needsReader: false, createdAt: t.clock.now() },
    ];
    expect(await pagesOf(t, t.a)).toEqual(expected);
    expect(await pagesOf(t, t.b)).toEqual(expected);
    for (const page of await pagesOf(t, t.b)) expect(Object.keys(page).sort()).toEqual(['createdAt', 'needsReader', 'notionUrl', 'pageId', 'readerId', 'readerName']);
    // A reader who disconnected Notion: the page needs a reader until they connect again.
    await t.app.disconnectNotion(t.b.write);
    expect((await pagesOf(t, t.a)).map((page) => [page.readerName, page.needsReader])).toEqual([['Bob', true], ['Ann', false]]);
    await signIn(t, USER_B, TOKEN_B, { userName: 'Bob' });
    expect((await pagesOf(t, t.a)).map((page) => page.needsReader)).toEqual([false, false]);
    // A reader who is no member (a leftover), even one with a token: nobody reads the page.
    await t.app.storeConnection(t.a.orgId, 'ghost', 'notion', 'ntn_GHOST');
    await t.config.forOrg(t.a.orgId).set(`watch:notion:${PAGE_2}`, JSON.stringify({ userId: 'ghost', createdAt: t.clock.now() }));
    expect((await pagesOf(t, t.a))[0]).toMatchObject({ readerId: 'ghost', readerName: '', needsReader: true });
  });

  it('asks for each reader\'s connection once, however many pages they read', async () => {
    const t = await teams();
    for (const n of [1, 2, 3]) await register(t, t.a, pageId(n));
    await register(t, t.b, pageId(4));
    t.fromNowOn();
    await t.app.listWatchedPages(t.b.read);
    expect(t.orgTokens.reads.map((read) => read.userId).sort()).toEqual([USER_A, USER_B].sort());
  });

  it('a member removes a page they read, an owner any; a member cannot remove a colleague\'s page', async () => {
    const t = await teamWithPages();
    const before = await stateOf(t, t.a.orgId, [USER_A, USER_B]);
    await expectAppError(t.app.removeWatchedPage(t.b.write, PAGE), 'forbidden');
    expect(await stateOf(t, t.a.orgId, [USER_A, USER_B])).toBe(before);
    // (A page that is not the account's is not_found for a member as for anybody.)
    await expectAppError(t.app.removeWatchedPage(t.b.write, pageId(404)), 'not_found');
    expect((await t.app.removeWatchedPage(t.b.write, PAGE_2)).pages.map((page) => page.pageId)).toEqual([PAGE]);
    await t.app.addWatchedPage(t.b.write, PAGE_2);
    expect((await t.app.removeWatchedPage(t.a.write, PAGE_2)).pages.map((page) => page.pageId)).toEqual([PAGE]);
    expect(await t.config.get(`claim:notion:${PAGE_2}`)).toBeUndefined();
  });
});

describe('deleting an account is scheduled first', () => {
  const PURGE_AT = '2026-01-31T00:00:00.000Z';

  /** Ann's team with pages and live meetings, an invitation outstanding, and its deletion scheduled by Ann. */
  async function scheduled() {
    const t = await teamWithPages();
    const phone = await signIn(t, USER_A, TOKEN_A, { refreshToken: 'nrt_A' });
    const token = await inviteToken(t, t.a);
    const links = t.a.notion.boardLinks.map((link) => link.url);
    const answer = await t.app.deleteAccount(t.a.write);
    return { ...t, phone, token, links, answer };
  }

  it('says when the account will be erased (30 days on) and how many boards that loses', async () => {
    expect(DELETION_GRACE_SECONDS).toBe(30 * DAY);
    const t = await teamWithPages();
    await store(t, t.a.orgId, USER_A, 7);
    expect(await t.app.deletionPreview(t.a.read)).toEqual({ boards: 3, more: false });
    expect(await t.app.deletionPreview(t.c.read)).toEqual({ boards: 0, more: false });
    t.clock.advance(3600);
    expect(await t.app.deleteAccount(t.a.write)).toEqual({ deletion: { scheduledAt: '2026-01-01T01:00:00.000Z', purgeAt: '2026-01-31T01:00:00.000Z' }, boards: 3, more: false });
    expect(await t.config.get(`deletion:org:${t.a.orgId}`)).toBe(JSON.stringify({ scheduledAt: '2026-01-01T01:00:00.000Z', purgeAt: '2026-01-31T01:00:00.000Z' }));
    expect(t.log.entries.at(-1)).toEqual({ level: 'info', message: 'account deletion scheduled', data: { orgId: t.a.orgId } });
  });

  it('counts the boards a page of the list at a time, and no further than 1000', async () => {
    expect([BOARD_COUNT_PAGE, BOARD_COUNT_MAX]).toEqual([100, 1000]);
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    const c = await signIn(w, USER_C, TOKEN_C);
    for (let n = 1; n <= 101; n += 1) await store(w, a.orgId, USER_A, n);
    await store(w, c.orgId, USER_C, 1);
    expect(await w.app.deletionPreview(a.read)).toEqual({ boards: 101, more: false });
    for (let n = 102; n <= 1001; n += 1) await store(w, a.orgId, USER_A, n);
    expect(await w.app.deletionPreview(a.read)).toEqual({ boards: 1000, more: true });
    expect(await w.app.deleteAccount(a.write)).toMatchObject({ boards: 1000, more: true });
  });

  it('at once: every session of the account is over, the tokens of all its members and its invitations are gone; its pages stay claimed, its members stay, its boards stay', async () => {
    const t = await scheduled();
    expect(t.answer).toEqual({ deletion: { scheduledAt: t.clock.now(), purgeAt: PURGE_AT }, boards: 2, more: false });
    for (const session of [t.a, t.phone, t.b]) {
      await expectAppError(t.app.me(session.read), 'unauthorized');
      await expectAppError(t.app.cancelDeletion(session.write), 'unauthorized');
    }
    expect(await t.config.forOrg(t.a.orgId).list('session:')).toEqual([]);
    expect((await keys(t)).filter((key) => key.startsWith('session')).length).toBe(4);
    for (const userId of [USER_A, USER_B]) {
      for (const kind of ['notion', 'notion-refresh'] as const) expect(await t.orgTokens.get(t.a.orgId, userId, kind)).toBeUndefined();
      expect(await t.orgConnections.notionFor(t.a.orgId, userId)).toBeUndefined();
      expect(await t.config.get(`user:notion:${userId}`)).toBe(t.a.orgId);
    }
    expect([(await keys(t)).filter((key) => key.startsWith('invite:')), (await keys(t, t.a.orgId)).filter((key) => key.startsWith('invite:'))]).toEqual([[], []]);
    await expectAppError(t.app.beginJoin(writing(undefined), t.token), 'not_found');
    // Held: nobody takes the pages meanwhile.
    for (const page of [PAGE, PAGE_2]) {
      expect(await t.config.get(`claim:notion:${page}`)).toBeDefined();
      await expectAppError(t.app.addWatchedPage(t.c.write, page), 'conflict');
    }
    expect((await keys(t, t.a.orgId)).filter((key) => key.startsWith('member:') || key.startsWith('watch:'))).toHaveLength(4);
    // The boards open with their links as before.
    for (const url of t.links) {
      const [meetingId, key] = url.split('/').slice(-2) as [string, string];
      expect((await t.app.getSnapshot(meetingId, key)).meeting.id).toBe(meetingId);
    }
    expect((await t.meetings.listMeetings(t.a.orgId, 10)).meetings).toHaveLength(2);
    // The other account is as it was.
    expect((await t.app.me(t.c.read)).notion.connected).toBe(true);
    expect((await t.app.me(t.d.read)).account.id).toBe(t.c.orgId);
  });

  it('at once: nothing is detected for the account any more (not by an event, not by the sweep), and its claims are not counted as stale meanwhile', async () => {
    const t = await scheduled();
    // Also once somebody of the account signed in again (which gives the account a connection again).
    const a = await signIn(t, USER_A, TOKEN_A);
    record(a.notion, PAGE, pageId(950));
    t.fromNowOn();
    expect(await deliver(t, t.hook, PAGE)).toBe('ignore');
    for (let day = 0; day < 20; day += 1) {
      expect(await t.app.sweep()).toEqual([]);
      t.clock.advance(DAY);
    }
    expect(t.calls(a.notion)).toEqual({});
    expect(t.calls(t.b.notion)).toEqual({});
    expect((await keys(t, t.a.orgId)).filter((key) => key.startsWith('watch-unreadable:'))).toEqual([]);
    for (const page of [PAGE, PAGE_2]) expect(await t.config.get(`claim:notion:${page}`)).toBeDefined();
    expect((await liveOf(t)).filter((live) => live.blockId === pageId(950))).toEqual([]);
    // The other account's detection goes on.
    const c = await signIn(t, USER_C, TOKEN_C);
    record(c.notion, PAGE_3, pageId(960));
    await t.app.addWatchedPage(c.write, PAGE_3);
    expect(await deliver(t, t.hook, PAGE_3)).toBe('page_changed');
  });

  it('at once: the AI is stopped for its meetings and nothing of them is read from Notion; cancelling lets both go on', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    await register(w, a);
    record(a.notion);
    const [created] = await w.app.sweep();
    const meetingId = created?.meetingId as string;
    // What was said is stored, and the model failed on it: it is still to be digested.
    w.summarizer.enqueue(new Error('model down'));
    a.notion.appendTranscript(BLOCK, SPEECH, 'Ann');
    w.clock.advance(60);
    await pump(w);
    expect(w.summarizer.inputs).toHaveLength(1);
    await w.app.deleteAccount(a.write);
    const again = await signIn(w, USER_A, TOKEN_A);
    again.notion.appendTranscript(BLOCK, 'said after the deletion was scheduled', 'Ann');
    w.fromNowOn();
    for (let n = 0; n < 3; n += 1) {
      w.clock.advance(120);
      await pump(w);
    }
    expect(w.summarizer.inputs).toHaveLength(1);
    expect(w.calls(again.notion)).toEqual({});
    expect((await w.meetings.listSegments(meetingId)).map((segment) => segment.text)).toEqual([SPEECH]);
    // (The call that failed before the deletion was scheduled is counted; nothing is after it.)
    expect((await w.app.me(again.read)).account.usage.usedSeconds).toBe(60);
    await w.app.cancelDeletion(again.write);
    // Nobody's connection was stored meanwhile (see below): reading goes on when somebody signed in again.
    await signIn(w, USER_A, TOKEN_A);
    w.clock.advance(120);
    await pump(w);
    expect(w.summarizer.inputs.length).toBeGreaterThan(1);
    expect(w.calls(again.notion).fetchTranscript).toBeGreaterThan(0);
    expect((await w.meetings.listSegments(meetingId)).map((segment) => segment.text)).toEqual([SPEECH, 'said after the deletion was scheduled']);
  });

  it('reads nothing with a token that reached the store in the moment the deletion was scheduled (a sign-in that was under way then)', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    await register(w, a);
    record(a.notion);
    await w.app.sweep();
    await w.app.deleteAccount(a.write);
    await w.orgTokens.put(a.orgId, USER_A, 'notion', TOKEN_A);
    a.notion.appendTranscript(BLOCK, SPEECH, 'Ann');
    w.fromNowOn();
    for (let n = 0; n < 3; n += 1) {
      w.clock.advance(120);
      await pump(w);
    }
    expect(w.calls(a.notion)).toEqual({});
    expect(w.summarizer.inputs).toEqual([]);
  });

  it('keeps no token of a sign-in that was storing it in the moment the deletion was scheduled', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    const put = w.orgTokens.put.bind(w.orgTokens);
    let once = true;
    w.orgTokens.put = async (...args) => {
      if (once) {
        once = false;
        await w.app.deleteAccount(a.write);
      }
      return put(...args);
    };
    const again = await signIn(w, USER_A, TOKEN_A, { refreshToken: 'nrt_REFRESH-OF-A' });
    for (const kind of ['notion', 'notion-refresh'] as const) expect(await w.orgTokens.get(a.orgId, USER_A, kind)).toBeUndefined();
    expect((await w.app.me(again.read)).notion).toEqual({ connected: false });
  });

  it('keeps no token of anybody who signs in while it is scheduled: the session is all they get, with or without a refresh token', async () => {
    const t = await scheduled();
    const a = await signIn(t, USER_A, TOKEN_A, { refreshToken: 'nrt_REFRESH-OF-A' });
    const b = await signIn(t, USER_B, TOKEN_B);
    for (const userId of [USER_A, USER_B]) for (const kind of ['notion', 'notion-refresh'] as const) expect(await t.orgTokens.get(t.a.orgId, userId, kind)).toBeUndefined();
    expect((await t.app.me(a.read)).notion).toEqual({ connected: false });
    expect((await t.app.me(b.read)).notion).toEqual({ connected: false });
    // Cancelling stores none either; the next sign-in does, as ever.
    await t.app.cancelDeletion(a.write);
    expect((await t.app.me(a.read)).notion).toEqual({ connected: false });
    const again = await signIn(t, USER_A, TOKEN_A, { refreshToken: 'nrt_REFRESH-OF-A' });
    expect((await t.app.me(again.read)).notion).toEqual({ connected: true });
    expect(await t.orgTokens.get(t.a.orgId, USER_A, 'notion-refresh')).toBe('nrt_REFRESH-OF-A');
  });

  it('whoever signs in meanwhile sees what is scheduled and can do nothing else; an owner can cancel or finish it, a member neither', async () => {
    const t = await scheduled();
    t.clock.advance(DAY);
    const a = await signIn(t, USER_A, TOKEN_A, { userName: 'Ann' });
    const b = await signIn(t, USER_B, TOKEN_B, { userName: 'Bob' });
    expect(a.orgId).toBe(t.a.orgId);
    const deletion = { scheduledAt: '2026-01-01T00:00:00.000Z', purgeAt: PURGE_AT, boards: 2, more: false };
    expect((await t.app.me(a.read)).account).toMatchObject({ id: t.a.orgId, role: 'owner', deletion });
    expect((await t.app.me(b.read)).account).toMatchObject({ id: t.a.orgId, role: 'member', deletion });
    expect('deletion' in (await t.app.me(t.c.read)).account).toBe(false);
    for (const person of [a, b]) {
      const refused = await expectAppError(t.app.listWatchedPages(person.read), 'conflict');
      expect([refused.message, DELETION_SCHEDULED]).toEqual(['the deletion of the account is scheduled', 'the deletion of the account is scheduled']);
    }
    await expectAppError(t.app.cancelDeletion(b.write), 'forbidden');
    await expectAppError(t.app.deleteAccountNow(b.write), 'forbidden');
    expect(await t.config.get(`deletion:org:${t.a.orgId}`)).toBeDefined();
    // Signing out works as ever.
    await t.app.signOut(b.write);
    await expectAppError(t.app.me(b.read), 'unauthorized');
  });

  it('cancelling it: the account is in use again, with everything it had; detection goes on with the connections of who signed in again', async () => {
    const t = await scheduled();
    const during = await signIn(t, USER_A, TOKEN_A);
    await t.app.cancelDeletion(during.write);
    expect(await t.config.get(`deletion:org:${t.a.orgId}`)).toBeUndefined();
    expect(t.log.entries.at(-1)).toEqual({ level: 'info', message: 'account deletion cancelled', data: { orgId: t.a.orgId } });
    expect('deletion' in (await t.app.me(during.read)).account).toBe(false);
    // The owner who cancelled has a session and no connection: theirs is stored when they sign in again.
    expect((await pagesOf(t, during)).map((page) => page.needsReader)).toEqual([true, true]);
    const a = await signIn(t, USER_A, TOKEN_A);
    expect((await pagesOf(t, a)).map((page) => [page.pageId, page.readerId, page.needsReader])).toEqual([[PAGE_2, USER_B, true], [PAGE, USER_A, false]]);
    expect((await membersOf(t, a)).map((member) => [member.id, member.role])).toEqual([[USER_A, 'owner'], [USER_B, 'member']]);
    expect(await titlesOf(t, a)).toEqual(['Notes of Ann']);
    await endLive(t, t.a.orgId);
    record(a.notion, PAGE, pageId(950));
    expect(await deliver(t, t.hook, PAGE)).toBe('page_changed');
    expect((await liveOf(t)).some((live) => live.blockId === pageId(950) && live.userId === USER_A)).toBe(true);
    // The sessions that ended when it was scheduled stay over; Bob signs in again and his page is read again.
    await expectAppError(t.app.me(t.b.read), 'unauthorized');
    await signIn(t, USER_B, TOKEN_B);
    expect((await pagesOf(t, a)).map((page) => page.needsReader)).toEqual([false, false]);
    // Nothing is scheduled any more: there is nothing to cancel or to finish, and the sweep erases nothing.
    for (const call of [() => t.app.cancelDeletion(a.write), () => t.app.deleteAccountNow(a.write)]) {
      const refused = await expectAppError(call(), 'conflict');
      expect([refused.message, NO_DELETION]).toEqual(['no deletion is scheduled', 'no deletion is scheduled']);
    }
    t.clock.advance(31 * DAY);
    await t.app.sweep();
    expect((await signIn(t, USER_A, TOKEN_A)).orgId).toBe(t.a.orgId);
  });

  it('after 30 days the sweep erases it: the claims are released then, and not a second earlier; its meetings are deleted, its people belong to nothing', async () => {
    const t = await scheduled();
    const a = await signIn(t, USER_A, TOKEN_A);
    const other = await signIn(t, USER_E, TOKEN_E);
    t.clock.advance(DAY);
    // (Another account, scheduled a day later: not due with this one.)
    await t.app.deleteAccount(other.write);
    t.clock.advance(29 * DAY - 1);
    await t.app.sweep();
    expect(await t.config.get(`claim:notion:${PAGE}`)).toBeDefined();
    expect(await t.config.get(`deletion:org:${t.a.orgId}`)).toBeDefined();
    expect((await t.meetings.listMeetings(t.a.orgId, 10)).meetings).toHaveLength(2);
    const c = await signIn(t, USER_C, TOKEN_C);
    await expectAppError(t.app.addWatchedPage(c.write, PAGE), 'conflict');
    t.clock.advance(1);
    await t.app.sweep();
    for (const page of [PAGE, PAGE_2]) expect(await t.config.get(`claim:notion:${page}`)).toBeUndefined();
    expect(await keys(t, t.a.orgId)).toEqual([]);
    for (const userId of [USER_A, USER_B]) {
      expect(await t.config.get(`user:notion:${userId}`)).toBeUndefined();
      expect(await t.orgTokens.get(t.a.orgId, userId, 'notion')).toBeUndefined();
    }
    expect(await t.config.get(`deletion:org:${t.a.orgId}`)).toBeUndefined();
    await expectAppError(t.app.me(a.read), 'unauthorized');
    expect((await t.meetings.listMeetings(t.a.orgId, 10)).meetings).toEqual([]);
    await t.app.sweep();
    expect(await t.config.get(`purge:org:${t.a.orgId}`)).toBeUndefined();
    expect((await t.config.list('')).filter((entry) => entry.key.includes(t.a.orgId) || entry.value.includes(t.a.orgId))).toEqual([]);
    // Free for anybody now.
    expect((await t.app.addWatchedPage(c.write, PAGE)).pages.map((page) => page.pageId)).toEqual([PAGE]);
    // The account scheduled a day later is still there, until its own day.
    expect(await t.config.get(`deletion:org:${other.orgId}`)).toBeDefined();
    expect(await t.config.get(`user:notion:${USER_E}`)).toBe(other.orgId);
    t.clock.advance(DAY);
    await t.app.sweep();
    expect(await t.config.get(`user:notion:${USER_E}`)).toBeUndefined();
  });

  it('"delete now" erases it at once, for an owner who signed in again; what it used this month stays with its people', async () => {
    const t = await scheduled();
    const a = await signIn(t, USER_A, TOKEN_A);
    await t.app.deleteAccountNow(a.write);
    expect(t.log.entries.at(-1)).toEqual({ level: 'info', message: 'account deleted', data: { orgId: t.a.orgId } });
    await expectAppError(t.app.me(a.read), 'unauthorized');
    expect(await keys(t, t.a.orgId)).toEqual([]);
    expect((await t.config.list('')).filter((entry) => entry.key.includes(t.a.orgId) || entry.value.includes(t.a.orgId)).map((entry) => entry.key)).toEqual([`purge:org:${t.a.orgId}`]);
    for (const page of [PAGE, PAGE_2]) expect(await t.config.get(`claim:notion:${page}`)).toBeUndefined();
    for (const userId of [USER_A, USER_B]) {
      expect(await t.config.get(`user:notion:${userId}`)).toBeUndefined();
      expect(await t.config.get(`usage-carry:${userId}`)).toBe(JSON.stringify({ period: '2026-01', seconds: 0, meetings: 2 }));
    }
    const fresh = await signIn(t, USER_B, TOKEN_B);
    expect(fresh.orgId).not.toBe(t.a.orgId);
    expect((await t.app.me(fresh.read)).account).toMatchObject({ role: 'owner', usage: { meetingsUsed: 2 } });
  });

  it('erasing an account removes every token kept under it, whoever it is of: also of somebody who is no member (third review, M1)', async () => {
    const t = await scheduled();
    const a = await signIn(t, USER_A, TOKEN_A);
    for (const kind of TOKEN_KINDS) await t.orgTokens.put(t.a.orgId, USER_E, kind, `stray-${kind}`);
    await t.orgTokens.put(t.c.orgId, USER_E, 'notion', 'of-another-account');
    await t.app.deleteAccountNow(a.write);
    expect(await tokensOf(t, t.a.orgId, USER_E)).toEqual(NO_TOKENS);
    expect(await t.orgTokens.get(t.c.orgId, USER_E, 'notion')).toBe('of-another-account');
    expect(await tokensOf(t, t.c.orgId, USER_C)).toEqual([TOKEN_C, undefined, undefined]);
  });

  it('the last pass over an erased account removes a token that was stored under it after it was erased (third review, M1)', async () => {
    const t = await scheduled();
    const a = await signIn(t, USER_A, TOKEN_A);
    await t.app.deleteAccountNow(a.write);
    for (const kind of TOKEN_KINDS) await t.orgTokens.put(t.a.orgId, USER_B, kind, `late-${kind}`);
    await t.app.sweep();
    await t.app.sweep();
    expect(await t.config.get(`purge:org:${t.a.orgId}`)).toBeUndefined();
    expect(await tokensOf(t, t.a.orgId, USER_B)).toEqual(NO_TOKENS);
  });

  it('a failure while one account is erased does not keep the sweep from the others: it is logged with the account and nothing else, and made good by a later sweep (fourth review, N3)', async () => {
    const t = await scheduled();
    await t.app.deleteAccount(t.c.write);
    t.clock.advance(DELETION_GRACE_SECONDS);
    const remove = t.orgTokens.delete.bind(t.orgTokens);
    let down = true;
    t.orgTokens.delete = async (orgId, ...rest) => {
      if (down && orgId === t.a.orgId) throw new Error(`the store is down for ${USER_A}`);
      return remove(orgId, ...rest);
    };
    t.fromNowOn();
    await t.app.sweep();
    expect(t.log.entries.filter((entry) => entry.level === 'error')).toEqual([{ level: 'error', message: 'erasing an account failed', data: { orgId: t.a.orgId } }]);
    expect(await t.config.get(`deletion:org:${t.a.orgId}`)).toBeDefined();
    expect(await t.config.get(`deletion:org:${t.c.orgId}`)).toBeUndefined();
    expect(await t.config.get(`user:notion:${USER_C}`)).toBeUndefined();
    down = false;
    await t.app.sweep();
    expect(await t.config.get(`deletion:org:${t.a.orgId}`)).toBeUndefined();
    expect(await t.config.get(`user:notion:${USER_A}`)).toBeUndefined();
  });

  it('a failure while the meetings of one erased account are removed does not keep the sweep from the others, nor from detecting: logged, and made good by a later sweep (fourth review, N3)', async () => {
    const t = await scheduled();
    await store(t, t.c.orgId, USER_C, 7);
    await deleteForGood(t, t.c);
    await t.app.deleteAccountNow((await signIn(t, USER_A, TOKEN_A)).write);
    const remove = t.meetings.deleteMeeting.bind(t.meetings);
    const [first] = (await t.meetings.listMeetings(t.a.orgId, 1)).meetings as [Meeting];
    let down = true;
    t.meetings.deleteMeeting = async (meetingId, ...rest) => {
      if (down && meetingId === first.id) throw new Error(`the store is down for ${USER_A}`);
      return remove(meetingId, ...rest);
    };
    t.fromNowOn();
    expect(await t.app.sweep()).toEqual([]);
    expect(t.log.entries.filter((entry) => entry.level === 'error')).toEqual([{ level: 'error', message: 'removing what is left of a deleted account failed', data: { orgId: t.a.orgId } }]);
    expect((await t.meetings.listMeetings(t.c.orgId, 10)).meetings).toEqual([]);
    expect((await t.meetings.listMeetings(t.a.orgId, 10)).meetings).toHaveLength(2);
    down = false;
    for (let turn = 0; turn < 2; turn += 1) await t.app.sweep();
    expect((await t.meetings.listMeetings(t.a.orgId, 10)).meetings).toEqual([]);
    expect((await t.config.list('purge:org:')).map((entry) => entry.key)).toEqual([]);
  });

  it('an account whose tokens could not be removed when it was erased is erased all the same; the sweep removes them, as soon as it can (fourth review, N3)', async () => {
    const t = await scheduled();
    const a = await signIn(t, USER_A, TOKEN_A);
    await t.orgTokens.put(t.a.orgId, USER_E, 'notion', 'stray');
    const removeAll = t.orgTokens.deleteAll.bind(t.orgTokens);
    let down = true;
    t.orgTokens.deleteAll = async (orgId) => {
      if (down) throw new Error(`the store is down for ${USER_A}`);
      return removeAll(orgId);
    };
    t.fromNowOn();
    await t.app.deleteAccountNow(a.write);
    expect(t.log.entries.filter((entry) => entry.level === 'error')).toEqual([{ level: 'error', message: 'removing the tokens of an erased account failed', data: { orgId: t.a.orgId } }]);
    expect(t.log.entries.at(-1)).toEqual({ level: 'info', message: 'account deleted', data: { orgId: t.a.orgId } });
    expect((await t.config.list('')).filter((entry) => entry.key.includes(t.a.orgId) || entry.value.includes(t.a.orgId)).map((entry) => entry.key)).toEqual([`purge:org:${t.a.orgId}`]);
    // While it cannot, the sweep goes on trying, and fails for nobody else.
    for (let turn = 0; turn < 3; turn += 1) await t.app.sweep();
    expect(await t.config.get(`purge:org:${t.a.orgId}`)).toBeDefined();
    expect(await t.orgTokens.get(t.a.orgId, USER_E, 'notion')).toBe('stray');
    down = false;
    await t.app.sweep();
    expect(await t.config.get(`purge:org:${t.a.orgId}`)).toBeUndefined();
    expect(await t.orgTokens.get(t.a.orgId, USER_E, 'notion')).toBeUndefined();
  });

  it('an erasure that stopped half-way is not cancelled: the account stays scheduled for deletion, and "delete now" finishes it (fourth review, N4)', async () => {
    const t = await scheduled();
    const a = await signIn(t, USER_A, TOKEN_A);
    justBefore(t, t.a.orgId, 'delete', 'plan', async () => {
      throw new Error('the store is down');
    });
    await expect(t.app.deleteAccountNow(a.write)).rejects.toThrow('the store is down');
    const refused = await expectAppError(t.app.cancelDeletion(a.write), 'conflict');
    expect([refused.message, ERASURE_BEGUN]).toEqual(['the account is being erased', 'the account is being erased']);
    expect((await t.app.me(a.read)).account.deletion).toMatchObject({ purgeAt: PURGE_AT });
    await t.app.deleteAccountNow(a.write);
    await expectAppError(t.app.me(a.read), 'unauthorized');
    expect(await t.config.get(`user:notion:${USER_A}`)).toBeUndefined();
  });

  it('gives up its invitations before anything else when it is erased: nobody joins an account while it is taken apart (fourth review, N6)', async () => {
    const t = await teams();
    const e = await signIn(t, USER_E, TOKEN_E);
    const stale = await inviteToken(t, e);
    const invite = await inviteToken(t, t.a);
    // Right when the erasure of E's empty account begins to take things away: somebody comes with its invitation.
    const remove = t.orgTokens.delete.bind(t.orgTokens);
    let late: string | undefined;
    t.orgTokens.delete = async (orgId, ...rest) => {
      if (late === undefined && orgId === e.orgId) {
        late = 'asked';
        late = await attemptSignIn(t, userIdOf(6), 'ntn_ACCESS-TOKEN-OF-F', { invite: stale }).then(({ redirectUrl }) => redirectUrl, (error: { code: string }) => error.code);
      }
      return remove(orgId, ...rest);
    };
    await signIn(t, USER_E, TOKEN_E, { invite });
    expect(late).toBe('not_found');
    expect(await t.config.get(`user:notion:${userIdOf(6)}`)).toBeUndefined();
    expect(await keys(t, e.orgId)).toEqual([]);
  });

  it('erasing an account leaves alone what leads one of its people elsewhere by then, and the claim another account holds', async () => {
    const t = await scheduled();
    const a = await signIn(t, USER_A, TOKEN_A);
    await t.config.set(`user:notion:${USER_B}`, t.c.orgId);
    await t.config.set(`claim:notion:${PAGE_2}`, JSON.stringify({ orgId: t.c.orgId, userId: USER_C }));
    await t.app.deleteAccountNow(a.write);
    expect(await t.config.get(`user:notion:${USER_B}`)).toBe(t.c.orgId);
    expect(await t.config.get(`claim:notion:${PAGE_2}`)).toBe(JSON.stringify({ orgId: t.c.orgId, userId: USER_C }));
  });
});

/**
 * The authorisation table. Every use case of a signed-in person, against every kind of caller. What a
 * cell says: 'ok', or the code of the refusal.
 */
describe('who may do what', () => {
  type Outcome = 'ok' | 'unauthorized' | 'forbidden' | 'not_found' | 'conflict' | 'invalid';
  interface Row {
    name: string;
    write: boolean;
    /** The call; `t.target` is the invitation of Ann's account that is outstanding. */
    call(t: Fixture, caller: SessionCaller): Promise<unknown>;
    /** Bob, a member of the account. */
    member: Outcome;
    /** Ann, its owner. */
    owner: Outcome;
    /** Cid, the owner of another account, naming what is Ann's. */
    foreignOwner: Outcome;
    /** Dee, a member of another account, naming what is Ann's. */
    foreignMember: Outcome;
    /** While the deletion is scheduled: an owner / a member who signed in again. Default: conflict for both. */
    deletingOwner?: Outcome;
    deletingMember?: Outcome;
  }
  type Fixture = Teams & { inviteId: string };

  /** The two teams; Ann's has PAGE (read by Ann), PAGE_2 (read by Bob) and an invitation. Everybody could read PAGE_3. */
  async function fixture(): Promise<Fixture> {
    const t = await teamWithPages();
    for (const person of [t.a, t.b, t.c, t.d]) person.notion.sharePage(PAGE_3);
    t.b.notion.sharePage(PAGE);
    t.d.notion.sharePage(PAGE);
    const { invite } = await t.app.createInvite(t.a.write);
    return { ...t, inviteId: invite.id };
  }

  const TABLE: Row[] = [
    { name: 'me', write: false, call: (t, caller) => t.app.me(caller), member: 'ok', owner: 'ok', foreignOwner: 'ok', foreignMember: 'ok', deletingOwner: 'ok', deletingMember: 'ok' },
    { name: 'signOut', write: true, call: (t, caller) => t.app.signOut(caller), member: 'ok', owner: 'ok', foreignOwner: 'ok', foreignMember: 'ok', deletingOwner: 'ok', deletingMember: 'ok' },
    { name: 'listWatchedPages', write: false, call: (t, caller) => t.app.listWatchedPages(caller), member: 'ok', owner: 'ok', foreignOwner: 'ok', foreignMember: 'ok' },
    { name: 'addWatchedPage', write: true, call: (t, caller) => t.app.addWatchedPage(caller, PAGE_3), member: 'ok', owner: 'ok', foreignOwner: 'ok', foreignMember: 'ok' },
    { name: 'addWatchedPage (a page of the account)', write: true, call: (t, caller) => t.app.addWatchedPage(caller, PAGE), member: 'ok', owner: 'ok', foreignOwner: 'conflict', foreignMember: 'conflict' },
    { name: 'removeWatchedPage (a page the owner reads)', write: true, call: (t, caller) => t.app.removeWatchedPage(caller, PAGE), member: 'forbidden', owner: 'ok', foreignOwner: 'not_found', foreignMember: 'not_found' },
    { name: 'removeWatchedPage (a page the member reads)', write: true, call: (t, caller) => t.app.removeWatchedPage(caller, PAGE_2), member: 'ok', owner: 'ok', foreignOwner: 'not_found', foreignMember: 'not_found' },
    { name: 'setPageReader (to the member)', write: true, call: (t, caller) => t.app.setPageReader(caller, PAGE, USER_B), member: 'ok', owner: 'ok', foreignOwner: 'not_found', foreignMember: 'forbidden' },
    { name: 'setPageReader (to the owner)', write: true, call: (t, caller) => t.app.setPageReader(caller, PAGE, USER_A), member: 'forbidden', owner: 'ok', foreignOwner: 'not_found', foreignMember: 'forbidden' },
    { name: 'setPageReader (to the caller of another account)', write: true, call: (t, caller) => t.app.setPageReader(caller, PAGE, USER_D), member: 'forbidden', owner: 'not_found', foreignOwner: 'not_found', foreignMember: 'not_found' },
    { name: 'listMyMeetings', write: false, call: (t, caller) => t.app.listMyMeetings(caller), member: 'ok', owner: 'ok', foreignOwner: 'ok', foreignMember: 'ok' },
    { name: 'disconnectNotion', write: true, call: (t, caller) => t.app.disconnectNotion(caller), member: 'ok', owner: 'ok', foreignOwner: 'ok', foreignMember: 'ok' },
    { name: 'listMembers', write: false, call: (t, caller) => t.app.listMembers(caller), member: 'ok', owner: 'ok', foreignOwner: 'ok', foreignMember: 'ok' },
    { name: 'removeMember (the member)', write: true, call: (t, caller) => t.app.removeMember(caller, USER_B), member: 'forbidden', owner: 'ok', foreignOwner: 'not_found', foreignMember: 'forbidden' },
    { name: 'removeMember (the owner)', write: true, call: (t, caller) => t.app.removeMember(caller, USER_A), member: 'forbidden', owner: 'invalid', foreignOwner: 'not_found', foreignMember: 'forbidden' },
    { name: 'setMemberRole (the member an owner)', write: true, call: (t, caller) => t.app.setMemberRole(caller, USER_B, 'owner'), member: 'forbidden', owner: 'ok', foreignOwner: 'not_found', foreignMember: 'forbidden' },
    { name: 'setMemberRole (the owner a member)', write: true, call: (t, caller) => t.app.setMemberRole(caller, USER_A, 'member'), member: 'forbidden', owner: 'conflict', foreignOwner: 'not_found', foreignMember: 'forbidden' },
    { name: 'leave', write: true, call: (t, caller) => t.app.leave(caller), member: 'ok', owner: 'conflict', foreignOwner: 'conflict', foreignMember: 'ok' },
    { name: 'listInvites', write: false, call: (t, caller) => t.app.listInvites(caller), member: 'forbidden', owner: 'ok', foreignOwner: 'ok', foreignMember: 'forbidden' },
    { name: 'createInvite', write: true, call: (t, caller) => t.app.createInvite(caller), member: 'forbidden', owner: 'ok', foreignOwner: 'ok', foreignMember: 'forbidden' },
    { name: 'revokeInvite', write: true, call: (t, caller) => t.app.revokeInvite(caller, t.inviteId), member: 'forbidden', owner: 'ok', foreignOwner: 'not_found', foreignMember: 'forbidden' },
    { name: 'deletionPreview', write: false, call: (t, caller) => t.app.deletionPreview(caller), member: 'forbidden', owner: 'ok', foreignOwner: 'ok', foreignMember: 'forbidden' },
    { name: 'deleteAccount', write: true, call: (t, caller) => t.app.deleteAccount(caller), member: 'forbidden', owner: 'ok', foreignOwner: 'ok', foreignMember: 'forbidden' },
    { name: 'cancelDeletion', write: true, call: (t, caller) => t.app.cancelDeletion(caller), member: 'forbidden', owner: 'conflict', foreignOwner: 'conflict', foreignMember: 'forbidden', deletingOwner: 'ok', deletingMember: 'forbidden' },
    { name: 'rotateBoardLinks', write: true, call: (t, caller) => t.app.rotateBoardLinks(caller), member: 'forbidden', owner: 'ok', foreignOwner: 'ok', foreignMember: 'forbidden' },
    { name: 'deleteAccountNow', write: true, call: (t, caller) => t.app.deleteAccountNow(caller), member: 'forbidden', owner: 'conflict', foreignOwner: 'conflict', foreignMember: 'forbidden', deletingOwner: 'ok', deletingMember: 'forbidden' },
  ];

  it('the table has every use case of a signed-in person', () => {
    const cases = new Set(TABLE.map((row) => row.name.split(' ')[0]));
    expect([...cases].sort()).toEqual([
      'addWatchedPage', 'cancelDeletion', 'createInvite', 'deleteAccount', 'deleteAccountNow', 'deletionPreview', 'disconnectNotion', 'leave', 'listInvites', 'listMembers',
      'listMyMeetings', 'listWatchedPages', 'me', 'removeMember', 'removeWatchedPage', 'revokeInvite', 'rotateBoardLinks', 'setMemberRole', 'setPageReader', 'signOut',
    ]);
  });

  /** What a call came to. */
  async function outcomeOf(call: Promise<unknown>): Promise<{ outcome: Outcome; answer: unknown }> {
    try {
      return { outcome: 'ok', answer: await call };
    } catch (error) {
      return { outcome: (error as { code: Outcome }).code, answer: undefined };
    }
  }

  describe.each(TABLE)('$name', (row) => {
    const caller = (session: string | undefined): SessionCaller => (row.write ? writing(session) : reading(session));

    it(`a member: ${row.member}; the owner: ${row.owner}`, async () => {
      for (const [who, expected] of [['b', row.member], ['a', row.owner]] as const) {
        const t = await fixture();
        const before = await stateOf(t, t.c.orgId, [USER_C, USER_D]);
        expect((await outcomeOf(row.call(t, caller(t[who].session)))).outcome, who).toBe(expected);
        // Whatever it did, it did to its own account.
        expect(await stateOf(t, t.c.orgId, [USER_C, USER_D])).toBe(before);
      }
    });

    it('a member is refused before anything changes', async () => {
      if (row.member === 'ok') return;
      const t = await fixture();
      const before = await stateOf(t, t.a.orgId, [USER_A, USER_B]);
      t.fromNowOn();
      await outcomeOf(row.call(t, caller(t.b.session)));
      expect(await stateOf(t, t.a.orgId, [USER_A, USER_B])).toBe(before);
      for (const token of [TOKEN_A, TOKEN_B]) expect(t.calls(t.workspace(token))).toEqual({});
    });

    it(`the owner of another account: ${row.foreignOwner}; a member of another account: ${row.foreignMember}; neither reaches or learns anything of this one`, async () => {
      for (const [who, expected] of [['c', row.foreignOwner], ['d', row.foreignMember]] as const) {
        const t = await fixture();
        const before = await stateOf(t, t.a.orgId, [USER_A, USER_B]);
        t.fromNowOn();
        const { outcome, answer } = await outcomeOf(row.call(t, caller(t[who].session)));
        expect(outcome, who).toBe(expected);
        expect(await stateOf(t, t.a.orgId, [USER_A, USER_B])).toBe(before);
        const said = JSON.stringify(answer ?? null);
        for (const foreign of [t.a.orgId, USER_A, USER_B, 'Ann', 'Bob', 'Notes of', PAGE_2, PAGE_2.replaceAll('-', ''), t.inviteId]) expect(said, foreign).not.toContain(foreign);
        for (const token of [TOKEN_A, TOKEN_B]) expect(t.calls(t.workspace(token))).toEqual({});
      }
    });

    it(`nobody (no cookie, or one that is no session): ${row.name === 'signOut' ? 'ok' : 'unauthorized'}; a member who was removed, with the session of before: the same; nothing changes`, async () => {
      const expected = row.name === 'signOut' ? 'ok' : 'unauthorized';
      const t = await fixture();
      const removed = await joinAs(t, t.a, USER_E, TOKEN_E);
      await t.app.removeMember(t.a.write, USER_E);
      const before = [await stateOf(t, t.a.orgId, [USER_A, USER_B, USER_E]), await stateOf(t, t.c.orgId, [USER_C, USER_D])];
      t.fromNowOn();
      for (const session of [undefined, '', 'id-1', hashKey(t.a.session), removed.session]) expect((await outcomeOf(row.call(t, caller(session)))).outcome, String(session)).toBe(expected);
      expect([await stateOf(t, t.a.orgId, [USER_A, USER_B, USER_E]), await stateOf(t, t.c.orgId, [USER_C, USER_D])]).toEqual(before);
      for (const token of [TOKEN_A, TOKEN_B, TOKEN_E]) expect(t.calls(t.workspace(token))).toEqual({});
    });

    it(`a request another site makes the browser send: ${row.write ? 'forbidden' : 'not a request that changes anything'}`, async () => {
      if (!row.write) return;
      const t = await fixture();
      const before = await stateOf(t, t.a.orgId, [USER_A, USER_B]);
      for (const session of [t.a.session, t.b.session]) {
        for (const forged of [{ session, origin: SITE, requestedWith: undefined }, { session, origin: 'https://evil.example', requestedWith: 'meetup' }, reading(session)]) {
          expect((await outcomeOf(row.call(t, forged))).outcome).toBe('forbidden');
        }
      }
      expect(await stateOf(t, t.a.orgId, [USER_A, USER_B])).toBe(before);
    });

    it(`while the deletion of the account is scheduled, an owner who signed in again: ${row.deletingOwner ?? 'conflict'}; a member: ${row.deletingMember ?? 'conflict'}`, async () => {
      for (const [userId, token, expected] of [[USER_A, TOKEN_A, row.deletingOwner ?? 'conflict'], [USER_B, TOKEN_B, row.deletingMember ?? 'conflict']] as const) {
        const t = await fixture();
        await t.app.deleteAccount(t.a.write);
        const again = await signIn(t, userId, token);
        const before = await stateOf(t, t.a.orgId, [USER_A, USER_B]);
        t.fromNowOn();
        const { outcome } = await outcomeOf(row.call(t, caller(again.session)));
        expect(outcome, userId).toBe(expected);
        if (outcome !== 'ok') {
          expect(await stateOf(t, t.a.orgId, [USER_A, USER_B])).toBe(before);
          expect(t.calls(again.notion)).toEqual({});
        }
        // The session the deletion ended stays over, whatever it asks for.
        expect((await outcomeOf(row.call(t, caller(t.b.session)))).outcome).toBe(row.name === 'signOut' ? 'ok' : 'unauthorized');
      }
    });

    it('without the public Notion connection: not_found, whoever asks and however', async () => {
      const t = await fixture();
      const off = { ...t, app: createApp({ ...t, notionOAuth: undefined }, t.appConfig) };
      for (const who of [t.a.write, t.b.write, reading(undefined), { session: t.a.session, origin: 'https://evil.example', requestedWith: undefined }]) {
        expect((await outcomeOf(row.call(off, who))).outcome).toBe('not_found');
      }
    });
  });

  it('a sign-in ends on the "connected" page, a join on the account screen', () => {
    expect([CONNECTED, joinUrl('joined')]).toEqual([`${SITE}/connected.html`, `${SITE}/account.html?join=joined`]);
  });
});

describe('the titles of the watched pages (read with the caller\'s own connection, at the time of the list, and kept nowhere)', () => {
  const titlesOf = (pages: Array<{ pageId: string; title?: string }>): Array<[string, string | undefined]> => pages.map((page) => [page.pageId, page.title]);

  afterEach(() => vi.useRealTimers());

  it('shows the title of a page the caller\'s connection reads, and none for a page only its reader can read: membership widens nothing, owners included', async () => {
    const t = await teams();
    t.a.notion.sharePage(PAGE, 'Ann のページ');
    t.b.notion.sharePage(PAGE_2, 'Bob の内緒のページ');
    await t.app.addWatchedPage(t.a.write, PAGE);
    await t.app.addWatchedPage(t.b.write, PAGE_2);
    t.fromNowOn();
    // The owner, whose connection cannot read Bob's page: no title for it.
    expect(titlesOf((await t.app.listWatchedPages(t.a.read)).pages)).toEqual([[PAGE_2, undefined], [PAGE, 'Ann のページ']]);
    // Bob's connection was not used for it, and Ann's was asked about both.
    expect(t.calls(t.b.notion)).toEqual({});
    expect(t.calls(t.a.notion)).toEqual({ pageTitle: 2 });
    // The member, whose connection cannot read Ann's page: the same the other way round.
    t.fromNowOn();
    expect(titlesOf((await t.app.listWatchedPages(t.b.read)).pages)).toEqual([[PAGE_2, 'Bob の内緒のページ'], [PAGE, undefined]]);
    expect(t.calls(t.a.notion)).toEqual({});
  });

  it('shows a title the caller can read even when another member reads the page, and never stores a title', async () => {
    const t = await teams();
    t.a.notion.sharePage(PAGE, 'Shared page');
    t.b.notion.sharePage(PAGE, 'Shared page');
    await t.app.addWatchedPage(t.b.write, PAGE);
    expect(titlesOf((await t.app.listWatchedPages(t.a.read)).pages)).toEqual([[PAGE, 'Shared page']]);
    expect(await stateOf(t, t.a.orgId, [USER_A, USER_B])).not.toContain('Shared page');
  });

  it('shows no title to a caller who has no connection (anymore)', async () => {
    const t = await teams();
    t.a.notion.sharePage(PAGE, 'Gone');
    await t.app.addWatchedPage(t.a.write, PAGE);
    await t.app.disconnectNotion(t.a.write);
    expect(titlesOf((await t.app.listWatchedPages(t.a.read)).pages)).toEqual([[PAGE, undefined]]);
  });

  it('answers with the titles of the list after a page was added, removed or handed over, too', async () => {
    const t = await teams();
    t.a.notion.sharePage(PAGE, 'One');
    t.a.notion.sharePage(PAGE_2, 'Two');
    expect(titlesOf((await t.app.addWatchedPage(t.a.write, PAGE)).pages)).toEqual([[PAGE, 'One']]);
    expect(titlesOf((await t.app.addWatchedPage(t.a.write, PAGE_2)).pages)).toEqual([[PAGE_2, 'Two'], [PAGE, 'One']]);
    t.b.notion.sharePage(PAGE_2);
    expect(titlesOf((await t.app.setPageReader(t.a.write, PAGE_2, USER_B)).pages)).toEqual([[PAGE_2, 'Two'], [PAGE, 'One']]);
    expect(titlesOf((await t.app.removeWatchedPage(t.a.write, PAGE_2)).pages)).toEqual([[PAGE, 'One']]);
  });

  it('a page whose title cannot be read does not fail the list: the others keep theirs', async () => {
    const t = await teams();
    t.a.notion.sharePage(PAGE, 'One');
    t.a.notion.sharePage(PAGE_2, 'Two');
    await t.app.addWatchedPage(t.a.write, PAGE);
    await t.app.addWatchedPage(t.a.write, PAGE_2);
    const original = t.a.notion.pageTitle.bind(t.a.notion);
    t.a.notion.pageTitle = async (id) => (id === PAGE ? Promise.reject(new Error('notion down')) : original(id));
    expect(titlesOf((await t.app.listWatchedPages(t.a.read)).pages)).toEqual([[PAGE_2, 'Two'], [PAGE, undefined]]);
  });

  it('asks for all the titles at once and waits for them no longer than the budget: a Notion that does not answer leaves the list without titles, and the titles that came stay', async () => {
    vi.useFakeTimers();
    const t = await teams();
    t.a.notion.sharePage(PAGE, 'Slow');
    t.a.notion.sharePage(PAGE_2, 'Quick');
    await t.app.addWatchedPage(t.a.write, PAGE);
    await t.app.addWatchedPage(t.a.write, PAGE_2);
    const original = t.a.notion.pageTitle.bind(t.a.notion);
    const started: string[] = [];
    t.a.notion.pageTitle = (id) => {
      started.push(id);
      return id === PAGE ? new Promise<string | undefined>(() => {}) : original(id);
    };
    let listed: Array<[string, string | undefined]> | undefined;
    const pending = t.app.listWatchedPages(t.a.read).then(({ pages }) => (listed = titlesOf(pages)));
    await vi.advanceTimersByTimeAsync(TITLE_BUDGET_MS - 1);
    expect(listed).toBeUndefined();
    // Both were asked before either answered.
    expect(started.sort()).toEqual([PAGE_2, PAGE]);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(listed).toEqual([[PAGE_2, 'Quick'], [PAGE, undefined]]);
  });

  it('does not keep a timer waiting once the titles are in', async () => {
    vi.useFakeTimers();
    const t = await teams();
    t.a.notion.sharePage(PAGE, 'One');
    await t.app.addWatchedPage(t.a.write, PAGE);
    await t.app.listWatchedPages(t.a.read);
    expect(vi.getTimerCount()).toBe(0);
  });
});
