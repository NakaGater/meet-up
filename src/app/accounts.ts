/**
 * Accounts: the people who sign in ("Sign in with Notion"), their sessions, the Notion pages their
 * account watches, and what a signed-in person may do. Part of the application layer (`createApp` hands
 * these use cases out as the app's own).
 *
 * The model.
 *  - An ACCOUNT is the tenant (an "org" in code and storage). A person's first sign-in makes one, with
 *    that person as its owner; it has nothing to do with a Notion workspace: several accounts may exist
 *    in one workspace. (Members are stored one by one with a role, so that more than one fits; nothing
 *    invites a second one yet.)
 *  - A person is known by the id Notion names in the token response (`owner.user.id`) and by nothing else.
 *  - A Notion connection (the access token) belongs to ONE user of ONE account. Whatever is read from
 *    Notion for a watched page is read with the connection of the user who registered the page.
 *  - A page is watched by at most ONE account, system-wide (`CLAIM_PREFIX`): the claim is taken atomically.
 *
 * Who is asking. Every use case of a signed-in person takes the `SessionCaller` of the request and
 * nothing that names an account or a user: both come from the session row alone, so there is no id a
 * caller could put another account's in place of. A session counts while its row, the mark of its last
 * use and the membership of its user are all there (`unauthorized` otherwise, the same for every reason).
 * A request that changes something must also prove it was sent by a page of this site: the header
 * `CSRF_HEADER: CSRF_VALUE` AND an `Origin` that is the site's (`forbidden` otherwise, before anything is
 * read). All of it is `not_found` while the public Notion connection is not configured.
 *
 * Nothing secret (a session id, a token) is ever logged or returned, other than the new session id to
 * the one caller that puts it into the browser's cookie.
 */
import { hashKey } from '../core/auth.js';
import { InvalidPageError } from '../core/listing.js';
import { parseNotionPageId } from '../core/notion.js';
import type { ConfigStore } from '../core/ports.js';
import { CONNECTION_PROVIDERS, TOKEN_KINDS } from '../core/ports.js';
import type { PlanId, UsageView } from '../core/plans.js';
import { stripInvisible } from '../core/text.js';
import type { Meeting } from '../core/types.js';
import type { Deps } from './app.js';
import {
  CLAIM_PREFIX,
  CSRF_VALUE,
  MAX_USER_NAME,
  MAX_WATCHED_PAGES,
  MEMBER_PREFIX,
  MY_MEETINGS_PAGE,
  NEW_ORG_PREFIX,
  ORG_PURGE_PREFIX,
  SESSION_IDLE_SECONDS,
  SESSION_PREFIX,
  SESSION_SECONDS,
  SESSION_SEEN_PREFIX,
  STALE_CLAIM_SECONDS,
  USER_PREFIX,
  WATCHERS_PREFIX,
  WATCH_CURSOR_KEY,
  WATCH_PREFIX,
  WATCH_UNREADABLE_PREFIX,
} from './config.js';
import type { AppConfig } from './config.js';
import { AppError } from './errors.js';
import type { Metering } from './metering.js';

/** What a request says of who sent it: the session cookie's value, and the two headers the CSRF defence reads. */
export interface SessionCaller {
  /** Value of the session cookie; undefined when the browser sent none. */
  session: string | undefined;
  /** The `Origin` header. */
  origin: string | undefined;
  /** The `X-Requested-With` header. */
  requestedWith: string | undefined;
}

/** The person Notion says authorised, and the connection it granted them. */
export interface SignIn {
  /** The Notion user id, as a dashed lower-case id. */
  userId: string;
  /** The person's name as Notion sent it ('' when it sent none). */
  userName: string;
  accessToken: string;
  /** Absent when Notion sent none. */
  refreshToken?: string | undefined;
}

/** The one account that watches a page, and the user whose connection the page is read with. */
export interface PageClaim {
  orgId: string;
  userId: string;
}

export interface WatchedPage {
  /** Dashed lower-case id. */
  pageId: string;
  /** The page at Notion. */
  notionUrl: string;
  /** The user of the account who registered the page: it is read with this user's connection. */
  registeredBy: string;
  createdAt: string;
}

export interface MyMeeting {
  id: string;
  title: string;
  state: Meeting['status'];
  createdAt: string;
  /** The page the meeting note is in. */
  pageId: string;
  /** That page at Notion: the board link is in it, next to the meeting note. */
  notionUrl: string;
}

export interface Me {
  /** `usage`: what the account used of its plan in the current month (only the limits the plan has). */
  account: { id: string; plan: PlanId; role: string; usage: UsageView };
  user: { id: string; name: string };
  notion: { connected: boolean };
}

export interface Accounts {
  /**
   * A person signed in (the OAuth callback established who, see `App.completeNotionInstall`): finds the
   * person's account, or makes one with the person as its owner; stores the connection as THAT user's,
   * replacing the one the user had (a refresh token is kept as a token of its own kind, and not beyond
   * the grant it came with); ends the session the browser presented, if any, and begins a new one.
   * `session` is the new session id, for the browser's cookie and for nothing else.
   */
  signIn(person: SignIn, presentedSession: string | undefined): Promise<{ orgId: string; userId: string; session: string }>;
  /** Who is signed in: the account, the user, and whether the user has a Notion connection stored. */
  me(caller: SessionCaller): Promise<Me>;
  /** Ends the session the browser presented, server-side. Idempotent: no session, or one that is over, is fine. */
  signOut(caller: SessionCaller): Promise<void>;
  /** The account's watched pages, sorted by page id. */
  listWatchedPages(caller: SessionCaller): Promise<{ pages: WatchedPage[] }>;
  /**
   * Registers a page (`page` is a page id or a Notion URL) for the caller's account, to be read with the
   * caller's own connection. `invalid` for a value that is not a page; `full` beyond MAX_WATCHED_PAGES;
   * `not_found` when the caller's connection cannot read the page (or the caller has none): nobody claims
   * a page they cannot see; `busy` when Notion could not be asked; `conflict` when another account
   * watches the page (which account is never said). Registering a page the account watches already
   * changes nothing. Returns the account's watched pages afterwards.
   */
  addWatchedPage(caller: SessionCaller, page: unknown): Promise<{ pages: WatchedPage[] }>;
  /**
   * Stops watching a page and frees it for any account. `not_found` for whatever is not one of the
   * account's watched pages: another account's page, an unknown one and a value that is no page id all
   * read the same. Returns the account's watched pages afterwards.
   */
  removeWatchedPage(caller: SessionCaller, page: string): Promise<{ pages: WatchedPage[] }>;
  /**
   * The meetings that were created from pages the caller registered, newest first, a page at a time
   * (`next` is the `cursor` of the page after this one; a page may hold fewer meetings than there are
   * left). The board itself opens with the link in the Notion page (`notionUrl`): the server keeps only
   * the hash of a board's key and hands out no second one. `invalid` for a cursor it did not hand out.
   */
  listMyMeetings(caller: SessionCaller, cursor?: string): Promise<{ meetings: MyMeeting[]; next?: string }>;
  /**
   * Removes the caller's Notion connection (access and refresh token). The pages the caller registered
   * stay registered and claimed, but are no longer read; live meetings from them lose their source and
   * end like any meeting whose source is unreachable. Signing in again connects them again. Idempotent.
   */
  disconnectNotion(caller: SessionCaller): Promise<void>;
  /**
   * Deletes the caller's account: its watched pages (their claims are freed), the connections of its
   * members, its sessions, its members, and queues its meetings for deletion by the sweep
   * (`purgeOrgs`). A step that fails leaves what is left to a second call (after signing in again).
   */
  deleteAccount(caller: SessionCaller): Promise<void>;

  /** Who watches page `pageId`, if any account does. */
  claimOf(pageId: string): Promise<PageClaim | undefined>;
  /** Whether account `orgId` exists (has a member). */
  exists(orgId: string): Promise<boolean>;
  /**
   * Stale claims. The pages of org `orgId` that the sweep found unreadable for the holder of their claim,
   * each with the ISO time since which that has been so without one successful read in between.
   */
  unreadablePages(orgId: string): Promise<Map<string, string>>;
  /** The sweep read page `pageId` of org `orgId`, which was marked unreadable: it is not any more. */
  pageRead(orgId: string, pageId: string): Promise<void>;
  /**
   * The sweep found page `pageId` definitely unreadable for org `orgId` (its user has no connection, or
   * Notion says the page is not there for it); `since` is what `unreadablePages` said of the page. The
   * first time, that is noted. Once it has been so for STALE_CLAIM_SECONDS, the claim is released (only
   * if the org still holds it) and the page taken off the org's list.
   */
  pageUnreadable(orgId: string, pageId: string, since: string | undefined): Promise<void>;
  /** The ids of the pages listed as watched by org `orgId`, sorted. */
  watchedPageIds(orgId: string): Promise<string[]>;
  /** The ids of the deleted accounts whose meetings are still to be deleted. */
  purgeOrgs(): Promise<string[]>;
  /** The meetings of deleted account `orgId` are all gone. */
  purged(orgId: string): Promise<void>;
}

interface Session extends PageClaim {
  role: string;
  name: string;
}

interface WatchEntry {
  pageId: string;
  userId: string;
  createdAt: string;
}

/** A Notion page id (dashed) as the address of the page at Notion. */
export const notionPageUrl = (pageId: string): string => `https://www.notion.so/${pageId.replaceAll('-', '')}`;

/** What refusing to register a page says when another account watches it: nothing of who does. */
export const PAGE_TAKEN = 'this page cannot be registered';

export function createAccounts(
  deps: Pick<Deps, 'config' | 'orgTokens' | 'orgConnections' | 'meetings' | 'clock' | 'ids' | 'log'>,
  config: Pick<AppConfig, 'publicBaseUrl'>,
  enabled: boolean,
  metering: Metering,
): Accounts {
  const { orgTokens, orgConnections, meetings, clock, ids, log } = deps;
  const system = deps.config;
  const spaceOf = (orgId: string): ConfigStore => system.forOrg(orgId);

  /** Ends the session whose id is `sessionId`, wherever it is listed. */
  async function endSession(sessionId: string): Promise<void> {
    const hash = hashKey(sessionId);
    const stored = await system.get(SESSION_PREFIX + hash);
    await system.delete(SESSION_PREFIX + hash);
    await system.delete(SESSION_SEEN_PREFIX + hash);
    if (stored !== undefined) await spaceOf((JSON.parse(stored) as PageClaim).orgId).delete(SESSION_PREFIX + hash);
  }

  /** The session of the caller. `write`: the request changes something, and must come from a page of this site. */
  async function sessionOf(caller: SessionCaller, write: boolean): Promise<Session> {
    if (!enabled) throw new AppError('not_found');
    const sameSite = config.publicBaseUrl !== '' && caller.origin === config.publicBaseUrl;
    if (write && !(caller.requestedWith === CSRF_VALUE && sameSite)) throw new AppError('forbidden');
    const hash = hashKey(String(caller.session));
    const stored = await system.get(SESSION_PREFIX + hash);
    if (stored === undefined || (await system.get(SESSION_SEEN_PREFIX + hash)) === undefined) throw new AppError('unauthorized');
    const { orgId, userId } = JSON.parse(stored) as PageClaim;
    // The user must still be a member of the account: a deleted account's sessions are over, whatever is left of them.
    const member = await spaceOf(orgId).get(MEMBER_PREFIX + userId);
    if (member === undefined) throw new AppError('unauthorized');
    await system.set(SESSION_SEEN_PREFIX + hash, clock.now(), SESSION_IDLE_SECONDS);
    const { role, name } = JSON.parse(member) as { role: string; name: string };
    return { orgId, userId, role, name };
  }

  async function claimOf(pageId: string): Promise<PageClaim | undefined> {
    const stored = await system.get(CLAIM_PREFIX + pageId);
    return stored === undefined ? undefined : (JSON.parse(stored) as PageClaim);
  }

  const memberIds = async (orgId: string): Promise<string[]> => (await spaceOf(orgId).list(MEMBER_PREFIX)).map(({ key }) => key.slice(MEMBER_PREFIX.length));

  async function entriesOf(orgId: string): Promise<WatchEntry[]> {
    const entries = await spaceOf(orgId).list(WATCH_PREFIX);
    return entries.map(({ key, value }) => ({ ...(JSON.parse(value) as Omit<WatchEntry, 'pageId'>), pageId: key.slice(WATCH_PREFIX.length) }));
  }

  const viewOf = (entries: WatchEntry[]): { pages: WatchedPage[] } => ({
    pages: entries.map(({ pageId, userId, createdAt }) => ({ pageId, notionUrl: notionPageUrl(pageId), registeredBy: userId, createdAt })),
  });

  /** Frees page `pageId` if org `orgId` holds its claim, and takes it off the org's list. */
  async function unwatch(orgId: string, pageId: string): Promise<void> {
    // The claim first: a page is never held by an account that does not list it.
    // Only the holder removes it, and only the claim it read: the delete is conditional on exactly that
    // value, so a claim another account took in between (this one having been released meanwhile) stays.
    const stored = await system.get(CLAIM_PREFIX + pageId);
    if (stored !== undefined && (JSON.parse(stored) as PageClaim).orgId === orgId) await system.deleteIfEquals(CLAIM_PREFIX + pageId, stored);
    const space = spaceOf(orgId);
    await space.delete(WATCH_PREFIX + pageId);
    await space.delete(WATCH_UNREADABLE_PREFIX + pageId);
  }

  /** Removes every token of a user of an org, and what is remembered of the user's connections. */
  async function removeTokens(orgId: string, userId: string): Promise<void> {
    for (const kind of TOKEN_KINDS) await orgTokens.delete(orgId, userId, kind);
    for (const provider of CONNECTION_PROVIDERS) orgConnections.forget(orgId, userId, provider);
  }

  return {
    claimOf,

    async exists(orgId) {
      return (await memberIds(orgId)).length > 0;
    },

    async unreadablePages(orgId) {
      const marks = await spaceOf(orgId).list(WATCH_UNREADABLE_PREFIX);
      return new Map(marks.map(({ key, value }) => [key.slice(WATCH_UNREADABLE_PREFIX.length), value]));
    },

    async pageRead(orgId, pageId) {
      await spaceOf(orgId).delete(WATCH_UNREADABLE_PREFIX + pageId);
    },

    async pageUnreadable(orgId, pageId, since) {
      const now = clock.now();
      if (since === undefined) {
        await spaceOf(orgId).set(WATCH_UNREADABLE_PREFIX + pageId, now);
        return;
      }
      // (A time that cannot be read is never long ago: nothing is released on its account.)
      if (!(Date.parse(now) - Date.parse(since) >= STALE_CLAIM_SECONDS * 1000)) return;
      await unwatch(orgId, pageId);
      // Stryker disable next-line StringLiteral: log text
      log.info('stale claim released: the page was unreadable for its account for too long', { orgId });
    },

    async watchedPageIds(orgId) {
      return (await entriesOf(orgId)).map((entry) => entry.pageId);
    },

    async purgeOrgs() {
      return (await system.list(ORG_PURGE_PREFIX)).map(({ key }) => key.slice(ORG_PURGE_PREFIX.length));
    },

    async purged(orgId) {
      await system.delete(ORG_PURGE_PREFIX + orgId);
    },

    async signIn(person, presentedSession) {
      const { userId } = person;
      // The person's account: the one the person is mapped to; a new one at the first sign-in (taken
      // atomically: two first sign-ins of one person at once end up in the same account).
      const fresh = NEW_ORG_PREFIX + ids.randomId();
      const created = await system.setIfAbsent(USER_PREFIX + userId, fresh);
      const orgId = created ? fresh : ((await system.get(USER_PREFIX + userId)) as string);
      const space = spaceOf(orgId);
      const known = await space.get(MEMBER_PREFIX + userId);
      // Whoever makes the account owns it. The name is the one Notion shows now.
      const role = known === undefined ? 'owner' : (JSON.parse(known) as { role: string }).role;
      const name = stripInvisible(person.userName).trim().slice(0, MAX_USER_NAME);
      await space.set(MEMBER_PREFIX + userId, JSON.stringify({ role, name }));
      await orgTokens.put(orgId, userId, 'notion', person.accessToken);
      if (person.refreshToken === undefined) await orgTokens.delete(orgId, userId, 'notion-refresh');
      else await orgTokens.put(orgId, userId, 'notion-refresh', person.refreshToken);
      orgConnections.forget(orgId, userId, 'notion');
      // Deleting an account does not reset the month: what the person's deleted account used counts here.
      await metering.carryIn(orgId, userId);
      // Rotation: a session id from before the sign-in is worth nothing after it, and the new one is made
      // here, never taken from the browser (no fixation).
      if (presentedSession !== undefined) await endSession(presentedSession);
      const session = ids.randomId() + ids.randomId();
      const hash = hashKey(session);
      await space.set(SESSION_PREFIX + hash, userId, SESSION_SECONDS);
      await system.set(SESSION_SEEN_PREFIX + hash, clock.now(), SESSION_IDLE_SECONDS);
      await system.set(SESSION_PREFIX + hash, JSON.stringify({ orgId, userId }), SESSION_SECONDS);
      // Stryker disable next-line StringLiteral: log text
      log.info('signed in', { orgId, created });
      return { orgId, userId, session };
    },

    async me(caller) {
      const { orgId, userId, role, name } = await sessionOf(caller, false);
      const connected = (await orgTokens.get(orgId, userId, 'notion')) !== undefined;
      const { plan, usage } = await metering.usageOf(orgId);
      return { account: { id: orgId, plan, role, usage }, user: { id: userId, name }, notion: { connected } };
    },

    async signOut(caller) {
      try {
        await sessionOf(caller, true);
      } catch (error) {
        // No session (any more) is what signing out is for; everything else is refused as everywhere.
        if (!(error instanceof AppError && error.code === 'unauthorized')) throw error;
      }
      if (caller.session !== undefined) await endSession(caller.session);
    },

    async listWatchedPages(caller) {
      const { orgId } = await sessionOf(caller, false);
      return viewOf(await entriesOf(orgId));
    },

    async addWatchedPage(caller, page) {
      const { orgId, userId } = await sessionOf(caller, true);
      const pageId = typeof page === 'string' ? parseNotionPageId(page) : undefined;
      if (pageId === undefined) throw new AppError('invalid');
      const before = await entriesOf(orgId);
      const listed = before.some((entry) => entry.pageId === pageId);
      const mine = async (): Promise<boolean> => (await claimOf(pageId))?.orgId === orgId;
      if (listed) {
        if (await mine()) return viewOf(before);
      } else if (before.length >= MAX_WATCHED_PAGES) throw new AppError('full');
      // With the caller's OWN connection, and before anything is stored: a page the caller cannot see is
      // not there, whoever watches it.
      let readable: boolean | undefined;
      try {
        readable = await (await orgConnections.notionFor(orgId, userId))?.canReadPage(pageId);
      } catch (error) {
        // Stryker disable next-line StringLiteral: log text
        log.warn('asking notion for a page failed', { orgId, error: error instanceof Error ? error.name : 'unknown' });
        throw new AppError('busy');
      }
      if (readable !== true) throw new AppError('not_found');
      const space = spaceOf(orgId);
      // The page was just read: whatever was noted of it before (it may have been registered before) is over.
      await space.delete(WATCH_UNREADABLE_PREFIX + pageId);
      await space.set(WATCH_PREFIX + pageId, JSON.stringify({ userId, createdAt: clock.now() }));
      // The claim: the first account takes it, atomically; everybody else is refused, and told nothing more.
      if (!(await system.setIfAbsent(CLAIM_PREFIX + pageId, JSON.stringify({ orgId, userId }))) && !(await mine())) {
        await space.delete(WATCH_PREFIX + pageId);
        throw new AppError('conflict', PAGE_TAKEN);
      }
      // Two pages registered at the same moment may both have passed the check above: the cap holds all the same.
      if ((await entriesOf(orgId)).length > MAX_WATCHED_PAGES) {
        await unwatch(orgId, pageId);
        throw new AppError('full');
      }
      // From now on the sweep gives the account its turns.
      await system.set(WATCHERS_PREFIX + orgId, clock.now());
      return viewOf(await entriesOf(orgId));
    },

    async removeWatchedPage(caller, page) {
      const { orgId } = await sessionOf(caller, true);
      const pageId = parseNotionPageId(page);
      if (!(await entriesOf(orgId)).some((entry) => entry.pageId === pageId)) throw new AppError('not_found');
      await unwatch(orgId, pageId as string);
      return viewOf(await entriesOf(orgId));
    },

    async listMyMeetings(caller, cursor) {
      const { orgId, userId } = await sessionOf(caller, false);
      let page;
      try {
        page = await meetings.listMeetings(orgId, MY_MEETINGS_PAGE, cursor);
      } catch (error) {
        if (error instanceof InvalidPageError) throw new AppError('invalid');
        throw error;
      }
      const mine: MyMeeting[] = [];
      for (const { id, title, status, createdAt, source, connectionUserId } of page.meetings) {
        if (connectionUserId !== userId || source.type !== 'notion') continue;
        mine.push({ id, title, state: status, createdAt, pageId: source.pageId, notionUrl: notionPageUrl(source.pageId) });
      }
      return page.next === undefined ? { meetings: mine } : { meetings: mine, next: page.next };
    },

    async disconnectNotion(caller) {
      const { orgId, userId } = await sessionOf(caller, true);
      await orgTokens.delete(orgId, userId, 'notion');
      await orgTokens.delete(orgId, userId, 'notion-refresh');
      orgConnections.forget(orgId, userId, 'notion');
      // Stryker disable next-line StringLiteral: log text
      log.info('notion disconnected', { orgId });
    },

    async deleteAccount(caller) {
      const { orgId } = await sessionOf(caller, true);
      const space = spaceOf(orgId);
      const members = await memberIds(orgId);
      // 0. What the account used this month stays with its people (a new account does not start the month afresh).
      await metering.carryOut(orgId, members);
      // 1. The pages: from here on nothing is detected for the account, and its pages are free.
      for (const { pageId } of await entriesOf(orgId)) await unwatch(orgId, pageId);
      await system.delete(WATCHERS_PREFIX + orgId);
      await space.delete(WATCH_CURSOR_KEY);
      // 2. The connections of its members. 3. Its meetings: the sweep deletes them, a few per run.
      for (const member of members) await removeTokens(orgId, member);
      await system.set(ORG_PURGE_PREFIX + orgId, clock.now());
      // 4. Its sessions. 5. Its members, and last what leads a person to it: until then signing in again
      // finds this account, and the deletion can be asked for again.
      for (const { key } of await space.list(SESSION_PREFIX)) {
        const hash = key.slice(SESSION_PREFIX.length);
        await system.delete(SESSION_PREFIX + hash);
        await system.delete(SESSION_SEEN_PREFIX + hash);
        await space.delete(key);
      }
      await metering.forget(orgId);
      for (const member of members) {
        await space.delete(MEMBER_PREFIX + member);
        await system.delete(USER_PREFIX + member);
      }
      // Stryker disable next-line StringLiteral: log text
      log.info('account deleted', { orgId });
    },
  };
}
