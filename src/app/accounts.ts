/**
 * Accounts: the people who sign in ("Sign in with Notion"), their sessions, the Notion pages their
 * account watches, and what a signed-in person may do. Part of the application layer (`createApp` hands
 * these use cases out as the app's own).
 *
 * The model.
 *  - An ACCOUNT is the tenant (an "org" in code and storage): a unit of billing and administration. A
 *    person's first sign-in makes one, with that person as its owner; it has nothing to do with a Notion
 *    workspace. An account has MEMBERS, each an `owner` or a `member`; a person belongs to exactly ONE
 *    account (`USER_PREFIX`), and joins another only through an invitation of one of its owners.
 *  - A person is known by the id Notion names in the token response (`owner.user.id`) and by nothing else.
 *  - A Notion connection (the access token) belongs to ONE user of ONE account.
 *  - A page is watched by at most ONE account, system-wide (`CLAIM_PREFIX`): the claim is taken atomically.
 *    The page has a READER: the member whose connection it is read with (who registered it, until it is
 *    handed over). The reader is kept in the account's own list (`WATCH_PREFIX`), never in the claim: a
 *    handover writes nothing system-wide. A page whose reader left, was removed or has no connection
 *    NEEDS A READER: it stays claimed, is not read, and is released by the stale-claim clock like any
 *    page nobody can read.
 *  - Membership is NOT a permission to see. Who may open a board is decided by who can open the Notion
 *    page that holds its link; so a person is shown the meetings of the pages THEY read and of no other
 *    (owners too), and of a colleague's page only that it is watched, and by whom.
 *
 * Who is asking. Every use case of a signed-in person takes the `SessionCaller` of the request and
 * nothing that names an account or a user: both come from the session row alone, so there is no id a
 * caller could put another account's in place of. A session counts while its row, the mark of its last
 * use and the membership of its user are all there, and while its account is the one the user belongs
 * to (`unauthorized` otherwise, the same for every reason). A request that changes something must also
 * prove it was sent by a page of this site: the header `CSRF_HEADER: CSRF_VALUE` AND an `Origin` that is
 * the site's (`forbidden` otherwise, before anything is read). While the deletion of the account is
 * scheduled, everything but `me`, signing out and (for an owner) cancelling or finishing the deletion
 * is `conflict`. What only an owner may do is `forbidden` for a member. All of it is `not_found` while
 * the public Notion connection is not configured.
 *
 * Nothing secret (a session id, a token, an invite token) is ever logged or returned, other than the new
 * session id to the one caller that puts it into the browser's cookie, and the invite link to the owner
 * who made it, once.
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
  ACCOUNT_PATH,
  BOARD_COUNT_MAX,
  BOARD_COUNT_PAGE,
  CLAIM_PREFIX,
  CSRF_VALUE,
  DELETION_GRACE_SECONDS,
  INVITE_FRAGMENT,
  INVITE_PREFIX,
  INVITE_SECONDS,
  MAX_INVITES,
  MAX_MEMBERS,
  MAX_USER_NAME,
  MAX_WATCHED_PAGES,
  MEMBER_PREFIX,
  MY_MEETINGS_PAGE,
  NEW_ORG_PREFIX,
  ORG_DELETION_PREFIX,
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

/** The one account that watches a page, and the user whose connection the page is read with ('' = it needs a reader). */
export interface PageClaim {
  orgId: string;
  userId: string;
}

export type Role = 'owner' | 'member';

export interface WatchedPage {
  /** Dashed lower-case id. */
  pageId: string;
  /** The page at Notion. */
  notionUrl: string;
  /** The member whose connection the page is read with ('' when it has none), and that member's name. */
  readerId: string;
  readerName: string;
  /** The page is not read: its reader left the account, was removed, or has no Notion connection. */
  needsReader: boolean;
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

/** A deletion that is scheduled: when it was asked for, and when the account is erased. */
export interface Deletion {
  scheduledAt: string;
  purgeAt: string;
}

/** How many boards the account holds (what its deletion loses). `more`: there are more than were counted. */
export interface BoardCount {
  boards: number;
  more: boolean;
}

export interface Me {
  /**
   * `usage`: what the account used of its plan in the current month (only the limits the plan has).
   * `deletion`: present while the account's deletion is scheduled.
   */
  account: { id: string; plan: PlanId; role: Role; usage: UsageView; deletion?: Deletion & BoardCount };
  user: { id: string; name: string };
  notion: { connected: boolean };
}

export interface Member {
  id: string;
  name: string;
  role: Role;
  /** '' for a member from before this was recorded. */
  joinedAt: string;
}

/** An invitation that is outstanding. Its link is not part of it: only whoever made it saw that, once. */
export interface Invite {
  id: string;
  createdAt: string;
  expiresAt: string;
}

/**
 * Why a sign-in that began with an invitation made nobody a member: `invite` (the link is not valid: used,
 * revoked, expired, never issued, or of an account that is being deleted: which one is never said),
 * `account` (the person has an account that is not empty) or `full` (the account has MAX_MEMBERS members).
 */
export type JoinRefusal = 'invite' | 'account' | 'full';

export interface Accounts {
  /**
   * A person signed in (the OAuth callback established who, see `App.completeNotionInstall`): finds the
   * person's account, or makes one with the person as its owner; stores the connection as THAT user's,
   * replacing the one the user had (a refresh token is kept as a token of its own kind, and not beyond
   * the grant it came with); ends the session the browser presented, if any, and begins a new one.
   * `session` is the new session id, for the browser's cookie and for nothing else.
   *
   * With `invite` (the SHA-256 of an invite token, as it was bound to the sign-in when it began) the
   * person JOINS the account the invitation is of, as a `member`, and nothing else happens if they cannot
   * (`refused`: nobody is signed in, nothing is stored). The invitation is spent by exactly one person
   * (atomically). Somebody who is a member of that account already is simply signed in (the invitation
   * stays). Somebody who has another account joins only if that account is empty (no other member, no
   * watched page, no meeting): it is erased, and what it used this month counts in the account joined.
   * Nothing of one account is ever moved into another.
   */
  signIn(person: SignIn, presentedSession: string | undefined, invite?: string): Promise<{ orgId: string; userId: string; session: string } | { refused: JoinRefusal }>;
  /**
   * The first step of joining (no session: whoever holds the link; the app asks only while the public
   * connection is configured). The request must come from a page of
   * this site (`forbidden`); `invite` must be an invite token (`invalid`) that is valid now (`not_found`).
   * Resolves with the hash to bind to the sign-in.
   */
  inviteHash(caller: SessionCaller, invite: unknown): Promise<string>;
  /** Who is signed in: the account, the user, and whether the user has a Notion connection stored. */
  me(caller: SessionCaller): Promise<Me>;
  /** Ends the session the browser presented, server-side. Idempotent: no session, or one that is over, is fine. */
  signOut(caller: SessionCaller): Promise<void>;
  /** The account's watched pages, sorted by page id: every member sees which pages are watched, and who reads each. */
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
   * read the same. A member removes only a page they read themselves (`forbidden` otherwise); an owner
   * any. Returns the account's watched pages afterwards.
   */
  removeWatchedPage(caller: SessionCaller, page: string): Promise<{ pages: WatchedPage[] }>;
  /**
   * Handover: makes member `userId` the reader of a watched page. An owner may name any member; a member
   * only themself (`forbidden` otherwise). `not_found` for a page the account does not watch and for
   * whoever is not a member of the caller's account (another account's member reads like nobody).
   * The page must be readable with the TARGET's own connection, asked now (`conflict` with
   * READER_CANNOT_READ otherwise; `busy` when Notion could not be asked): the caller's connection is never
   * used, and nobody is made to read what Notion does not show them. From then on the page, and the live
   * meetings from it, are read and written with the new reader's connection, and its meetings are in the
   * new reader's list and no longer in the old one's. Returns the account's watched pages afterwards.
   */
  setPageReader(caller: SessionCaller, page: string, userId: unknown): Promise<{ pages: WatchedPage[] }>;
  /**
   * The meetings from the pages the CALLER reads, newest first, a page at a time (`next` is the `cursor`
   * of the page after this one; a page may hold fewer meetings than there are left). Nothing of a meeting
   * from a page another member reads is returned to anybody, owners included. The board itself opens with
   * the link in the Notion page (`notionUrl`): the server keeps only the hash of a board's key and hands
   * out no second one. `invalid` for a cursor it did not hand out.
   */
  listMyMeetings(caller: SessionCaller, cursor?: string): Promise<{ meetings: MyMeeting[]; next?: string }>;
  /**
   * Removes the caller's Notion connection (access and refresh token). The pages the caller reads stay
   * registered and claimed, but need a reader: they are not read, and live meetings from them lose their
   * source and end like any meeting whose source is unreachable. Signing in again, or a handover, has
   * them read again. Idempotent.
   */
  disconnectNotion(caller: SessionCaller): Promise<void>;
  /** The members of the caller's account, sorted by id. */
  listMembers(caller: SessionCaller): Promise<{ members: Member[] }>;
  /**
   * Owner only. Removes another member (`invalid` for the caller: that is `leave`; `not_found` for
   * whoever is not a member of the caller's account): their sessions and tokens are deleted at once, the
   * pages they read stay claimed and need a reader. Returns the members afterwards.
   */
  removeMember(caller: SessionCaller, userId: string): Promise<{ members: Member[] }>;
  /**
   * Owner only. Makes a member an `owner` or a `member` (`invalid` for another role, `not_found` for
   * whoever is not a member of the caller's account). An account always has an owner: `conflict` with
   * LAST_OWNER for the change that would leave it without one. Returns the members afterwards.
   */
  setMemberRole(caller: SessionCaller, userId: string, role: unknown): Promise<{ members: Member[] }>;
  /**
   * The caller leaves the account: as if removed. `conflict` with LAST_OWNER for the only owner (who
   * makes somebody else an owner first, or deletes the account).
   */
  leave(caller: SessionCaller): Promise<void>;
  /** Owner only. The invitations that are outstanding, oldest first. */
  listInvites(caller: SessionCaller): Promise<{ invites: Invite[] }>;
  /**
   * Owner only. Makes an invitation: a link that lets ONE person join within INVITE_SECONDS. `url` is
   * returned this once and stored nowhere (the server keeps the hash of its token). `full` with
   * MAX_INVITES outstanding. No e-mail is sent, and no address stored.
   */
  createInvite(caller: SessionCaller): Promise<{ invite: Invite; url: string }>;
  /** Owner only. Revokes an invitation (`not_found` for whatever is not one of the account's). Returns those left. */
  revokeInvite(caller: SessionCaller, id: string): Promise<{ invites: Invite[] }>;
  /** Owner only. How many boards deleting the account would lose. */
  deletionPreview(caller: SessionCaller): Promise<BoardCount>;
  /**
   * Owner only. Schedules the deletion of the account, DELETION_GRACE_SECONDS from now. At once: nothing
   * is detected for the account and its AI is stopped, the tokens of all its members and its invitations
   * are deleted, and every session ends (members sign in again to see what is scheduled, owners to
   * cancel or finish it). Its pages stay claimed (nobody takes them meanwhile) and its boards stay where
   * they are. Says when it will be erased and how many boards that loses.
   */
  deleteAccount(caller: SessionCaller): Promise<{ deletion: Deletion } & BoardCount>;
  /** Owner only, while the deletion is scheduled (`conflict` otherwise): it is not any more. */
  cancelDeletion(caller: SessionCaller): Promise<void>;
  /** Owner only, while the deletion is scheduled (`conflict` otherwise): the account is erased now (see `purgeOrgs`). */
  deleteAccountNow(caller: SessionCaller): Promise<void>;

  /**
   * Who a watched page is read for: the account that holds its claim and the page's reader ('' = it needs
   * one). Undefined for a page nobody watches, and for a page of an account whose deletion is scheduled
   * (nothing is detected for it).
   */
  claimOf(pageId: string): Promise<PageClaim | undefined>;
  /**
   * The user whose connection a meeting of an account is read and written with NOW ('' = nobody's): the
   * reader of the page it is from while the account lists that page, otherwise the user it was created
   * for; nobody while the account's deletion is scheduled.
   */
  readerOf(meeting: Pick<Meeting, 'orgId' | 'connectionUserId' | 'source'>): Promise<string>;
  /** Whether the deletion of account `orgId` is scheduled: nothing is detected for it, and its AI is stopped. */
  suspended(orgId: string): Promise<boolean>;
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
   * The sweep found page `pageId` definitely unreadable for org `orgId` (its reader has no connection, or
   * Notion says the page is not there for it); `since` is what `unreadablePages` said of the page. The
   * first time, that is noted. Once it has been so for STALE_CLAIM_SECONDS, the claim is released (only
   * if the org still holds it) and the page taken off the org's list.
   */
  pageUnreadable(orgId: string, pageId: string, since: string | undefined): Promise<void>;
  /** The ids of the pages listed as watched by org `orgId`, sorted. */
  watchedPageIds(orgId: string): Promise<string[]>;
  /**
   * Erases the accounts whose scheduled deletion is due (their pages are freed, their members, sessions,
   * tokens, invitations and plan removed, what they used this month carried to their people), and returns
   * the ids of the erased accounts whose meetings are still to be deleted.
   */
  purgeOrgs(): Promise<string[]>;
  /** The meetings of deleted account `orgId` are all gone. */
  purged(orgId: string): Promise<void>;
}

interface Session extends PageClaim {
  role: Role;
  name: string;
  deletion: Deletion | undefined;
}

interface MemberRow {
  role: Role;
  name: string;
  joinedAt?: string;
}

interface WatchEntry {
  pageId: string;
  /** The reader ('' = none). */
  userId: string;
  createdAt: string;
}

/** A Notion page id (dashed) as the address of the page at Notion. */
export const notionPageUrl = (pageId: string): string => `https://www.notion.so/${pageId.replaceAll('-', '')}`;

/** What refusing to register a page says when another account watches it: nothing of who does. */
export const PAGE_TAKEN = 'this page cannot be registered';
/** What refusing a handover says when the member's own connection cannot read the page. */
export const READER_CANNOT_READ = 'this member cannot read the page';
/** What refusing says when the account would be left without an owner. */
export const LAST_OWNER = 'the account needs an owner';
/** What every other use case says while the deletion of the account is scheduled. */
export const DELETION_SCHEDULED = 'the deletion of the account is scheduled';
/** What cancelling or finishing a deletion says when none is scheduled. */
export const NO_DELETION = 'no deletion is scheduled';

/** No reader, nobody's connection. */
const NOBODY = '';
/** An invite token as this server makes them (`IdGenerator.randomId`: URL-safe text). */
const INVITE_TOKEN = /^[A-Za-z0-9_-]{1,128}$/;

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

  /** Ends the sessions of account `orgId`: all of them, or those of user `userId`. */
  async function endSessions(orgId: string, userId?: string): Promise<void> {
    const space = spaceOf(orgId);
    for (const { key, value } of await space.list(SESSION_PREFIX)) {
      if (userId !== undefined && value !== userId) continue;
      const hash = key.slice(SESSION_PREFIX.length);
      await system.delete(SESSION_PREFIX + hash);
      await system.delete(SESSION_SEEN_PREFIX + hash);
      await space.delete(key);
    }
  }

  /** The scheduled deletion of account `orgId`, if one is. */
  async function deletionOf(orgId: string): Promise<Deletion | undefined> {
    const stored = await system.get(ORG_DELETION_PREFIX + orgId);
    return stored === undefined ? undefined : (JSON.parse(stored) as Deletion);
  }

  /** Refuses a request that changes something unless a page of this site sent it. */
  function requireSameSite(caller: SessionCaller): void {
    const sameSite = config.publicBaseUrl !== '' && caller.origin === config.publicBaseUrl;
    if (!(caller.requestedWith === CSRF_VALUE && sameSite)) throw new AppError('forbidden');
  }

  /** The session of the caller. `write`: the request changes something, and must come from a page of this site. */
  async function sessionOf(caller: SessionCaller, write: boolean): Promise<Session> {
    if (!enabled) throw new AppError('not_found');
    if (write) requireSameSite(caller);
    const hash = hashKey(String(caller.session));
    const stored = await system.get(SESSION_PREFIX + hash);
    if (stored === undefined || (await system.get(SESSION_SEEN_PREFIX + hash)) === undefined) throw new AppError('unauthorized');
    const { orgId, userId } = JSON.parse(stored) as PageClaim;
    // The user must still be a member of the account, and the account the ONE the person belongs to: the
    // sessions of a removed member, of a deleted account and of somebody who went elsewhere are over,
    // whatever is left of them.
    const member = await spaceOf(orgId).get(MEMBER_PREFIX + userId);
    if (member === undefined || (await system.get(USER_PREFIX + userId)) !== orgId) throw new AppError('unauthorized');
    await system.set(SESSION_SEEN_PREFIX + hash, clock.now(), SESSION_IDLE_SECONDS);
    const { role, name } = JSON.parse(member) as MemberRow;
    return { orgId, userId, role, name, deletion: await deletionOf(orgId) };
  }

  /** The session of a caller whose account is in use: `conflict` while its deletion is scheduled. `owner`: `forbidden` for a member. */
  async function activeSession(caller: SessionCaller, write: boolean, owner = false): Promise<Session> {
    const session = await sessionOf(caller, write);
    if (session.deletion !== undefined) throw new AppError('conflict', DELETION_SCHEDULED);
    if (owner && session.role !== 'owner') throw new AppError('forbidden');
    return session;
  }

  /** The session of an owner whose account's deletion is scheduled (the two things left to do then). */
  async function deletingSession(caller: SessionCaller): Promise<Session> {
    const session = await sessionOf(caller, true);
    if (session.role !== 'owner') throw new AppError('forbidden');
    if (session.deletion === undefined) throw new AppError('conflict', NO_DELETION);
    return session;
  }

  /** The claim as it is stored: the account that holds the page. (Who reads it is the account's own business: `entriesOf`.) */
  async function storedClaim(pageId: string): Promise<PageClaim | undefined> {
    const stored = await system.get(CLAIM_PREFIX + pageId);
    return stored === undefined ? undefined : (JSON.parse(stored) as PageClaim);
  }

  async function membersOf(orgId: string): Promise<Member[]> {
    return (await spaceOf(orgId).list(MEMBER_PREFIX)).map(({ key, value }) => {
      const { role, name, joinedAt = '' } = JSON.parse(value) as MemberRow;
      return { id: key.slice(MEMBER_PREFIX.length), name, role, joinedAt };
    });
  }
  const memberIds = async (orgId: string): Promise<string[]> => (await membersOf(orgId)).map(({ id }) => id);
  const putMember = (orgId: string, { id, role, name, joinedAt }: Member): Promise<void> => spaceOf(orgId).set(MEMBER_PREFIX + id, JSON.stringify({ role, name, joinedAt }));

  async function entriesOf(orgId: string): Promise<WatchEntry[]> {
    const entries = await spaceOf(orgId).list(WATCH_PREFIX);
    return entries.map(({ key, value }) => ({ ...(JSON.parse(value) as Omit<WatchEntry, 'pageId'>), pageId: key.slice(WATCH_PREFIX.length) }));
  }
  const putEntry = (orgId: string, { pageId, userId, createdAt }: WatchEntry): Promise<void> =>
    spaceOf(orgId).set(WATCH_PREFIX + pageId, JSON.stringify({ userId, createdAt }));

  /** The pages as every member of the account sees them: where, who reads, and whether somebody does. Nothing of what is in them. */
  async function viewOf(orgId: string): Promise<{ pages: WatchedPage[] }> {
    const members = new Map((await membersOf(orgId)).map((member) => [member.id, member.name]));
    /** Whether a reader can read: a member with a connection (asked once per reader). */
    const reads = new Map<string, boolean>();
    const pages: WatchedPage[] = [];
    for (const { pageId, userId, createdAt } of await entriesOf(orgId)) {
      if (!reads.has(userId)) reads.set(userId, members.has(userId) && (await orgTokens.get(orgId, userId, 'notion')) !== undefined);
      pages.push({ pageId, notionUrl: notionPageUrl(pageId), readerId: userId, readerName: members.get(userId) ?? '', needsReader: reads.get(userId) !== true, createdAt });
    }
    return { pages };
  }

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

  /** Whether `userId`'s own connection can read the page, asked now. `busy` when Notion could not be asked. */
  async function canRead(orgId: string, userId: string, pageId: string): Promise<boolean> {
    try {
      return (await (await orgConnections.notionFor(orgId, userId))?.canReadPage(pageId)) === true;
    } catch (error) {
      // Stryker disable next-line StringLiteral: log text
      log.warn('asking notion for a page failed', { orgId, error: error instanceof Error ? error.name : 'unknown' });
      throw new AppError('busy');
    }
  }

  /** The account's invitations that are outstanding (one that ran out is not, whether or not its row is gone yet), oldest first. */
  async function invitesOf(orgId: string): Promise<Array<Invite & { hash: string }>> {
    const now = Date.parse(clock.now());
    return (await spaceOf(orgId).list(INVITE_PREFIX))
      .map(({ key, value }) => ({ ...(JSON.parse(value) as Omit<Invite, 'id'> & { hash: string }), id: key.slice(INVITE_PREFIX.length) }))
      .filter(({ expiresAt }) => now < Date.parse(expiresAt))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  const inviteView = async (orgId: string): Promise<{ invites: Invite[] }> => ({
    invites: (await invitesOf(orgId)).map(({ id, createdAt, expiresAt }) => ({ id, createdAt, expiresAt })),
  });

  /** Removes every invitation of the account. */
  async function dropInvites(orgId: string): Promise<void> {
    const space = spaceOf(orgId);
    for (const { key, value } of await space.list(INVITE_PREFIX)) {
      await system.delete(INVITE_PREFIX + (JSON.parse(value) as { hash: string }).hash);
      await space.delete(key);
    }
  }

  /** The invitation with token hash `hash` as it is stored, when it can be used now. */
  async function usableInvite(hash: string): Promise<{ stored: string; orgId: string; id: string } | undefined> {
    const stored = await system.get(INVITE_PREFIX + hash);
    if (stored === undefined) return undefined;
    const { orgId, id, expiresAt } = JSON.parse(stored) as { orgId: string; id: string; expiresAt: string };
    // (Nobody joins an account that is being deleted.)
    if (!(Date.parse(clock.now()) < Date.parse(expiresAt)) || (await deletionOf(orgId)) !== undefined) return undefined;
    return { stored, orgId, id };
  }

  async function countBoards(orgId: string): Promise<BoardCount> {
    let boards = 0;
    let cursor: string | undefined;
    do {
      const page = await meetings.listMeetings(orgId, BOARD_COUNT_PAGE, cursor);
      boards += page.meetings.length;
      cursor = page.next;
    } while (cursor !== undefined && boards < BOARD_COUNT_MAX);
    return { boards, more: cursor !== undefined };
  }

  /**
   * Erases account `orgId` for good. In an order that can be taken up again where it stopped: what marks
   * the deletion as scheduled goes last, so the sweep comes back to an account it did not finish.
   */
  async function erase(orgId: string): Promise<void> {
    const space = spaceOf(orgId);
    const members = await memberIds(orgId);
    // 0. What the account used this month stays with its people (a new account does not start the month afresh).
    await metering.carryOut(orgId, members);
    // 1. The pages: they are free from here on.
    for (const { pageId } of await entriesOf(orgId)) await unwatch(orgId, pageId);
    await system.delete(WATCHERS_PREFIX + orgId);
    await space.delete(WATCH_CURSOR_KEY);
    // 2. The connections of its members. 3. Its meetings: the sweep deletes them, a few per run.
    for (const member of members) await removeTokens(orgId, member);
    await system.set(ORG_PURGE_PREFIX + orgId, clock.now());
    // 4. Its sessions and invitations. 5. Its members, and what leads each of them to it (only while it does).
    await endSessions(orgId);
    await dropInvites(orgId);
    await metering.forget(orgId);
    for (const member of members) {
      await space.delete(MEMBER_PREFIX + member);
      await system.deleteIfEquals(USER_PREFIX + member, orgId);
    }
    await system.delete(ORG_DELETION_PREFIX + orgId);
    // Stryker disable next-line StringLiteral: log text
    log.info('account deleted', { orgId });
  }

  /**
   * Takes user `userId` out of account `orgId`. What leads the person to the account goes first: from
   * that moment none of their sessions counts, whatever else is still there.
   */
  async function detach(orgId: string, userId: string): Promise<void> {
    await system.deleteIfEquals(USER_PREFIX + userId, orgId);
    await spaceOf(orgId).delete(MEMBER_PREFIX + userId);
    await removeTokens(orgId, userId);
    await endSessions(orgId, userId);
    // The pages they read stay the account's, and need a reader (nothing of the person stays in the list).
    for (const entry of await entriesOf(orgId)) if (entry.userId === userId) await putEntry(orgId, { ...entry, userId: NOBODY });
    // Stryker disable next-line StringLiteral: log text
    log.info('member left the account', { orgId });
  }

  /**
   * Makes `member` a plain member (whoever leaves or is removed steps down first), unless the account would be left without an owner: it is written, looked
   * at, and taken back if no owner is left (so of two owners who step down at the same moment at least
   * one stays).
   */
  async function demote(orgId: string, member: Member): Promise<void> {
    await putMember(orgId, { ...member, role: 'member' });
    if ((await membersOf(orgId)).some(({ role }) => role === 'owner')) return;
    await putMember(orgId, member);
    throw new AppError('conflict', LAST_OWNER);
  }

  /** The member of account `orgId` with id `userId`: `not_found` for anybody else, whoever and wherever they are. */
  async function memberOf(orgId: string, userId: unknown): Promise<Member> {
    const member = (await membersOf(orgId)).find(({ id }) => id === userId);
    if (member === undefined) throw new AppError('not_found');
    return member;
  }

  /** The account a person signs in to without an invitation: theirs, or a new one. */
  async function accountOf(userId: string): Promise<{ orgId: string; created: boolean }> {
    // A new one at the first sign-in (taken atomically: two first sign-ins of one person at once end up in the same account).
    const fresh = NEW_ORG_PREFIX + ids.randomId();
    if (await system.setIfAbsent(USER_PREFIX + userId, fresh)) return { orgId: fresh, created: true };
    const orgId = (await system.get(USER_PREFIX + userId)) as string;
    const members = await memberIds(orgId);
    // What leads to an account of OTHER people of which the person is no member (a removal that did not
    // finish) leads nowhere: nobody becomes a member, let alone an owner, by signing in.
    if (members.length === 0 || members.includes(userId)) return { orgId, created: false };
    await system.set(USER_PREFIX + userId, fresh);
    return { orgId: fresh, created: true };
  }

  /** Whether account `orgId` holds nothing but its one member `userId`. */
  async function isEmpty(orgId: string, userId: string): Promise<boolean> {
    const members = await memberIds(orgId);
    if (members.some((id) => id !== userId)) return false;
    if ((await entriesOf(orgId)).length > 0) return false;
    return (await meetings.listMeetings(orgId, 1)).meetings.length === 0;
  }

  /** A person joins with an invitation (see `Accounts.signIn`). Resolves with the account joined. */
  async function join(userId: string, name: string, hash: string): Promise<{ orgId: string } | { refused: JoinRefusal }> {
    const invite = await usableInvite(hash);
    if (invite === undefined) return { refused: 'invite' };
    const { orgId } = invite;
    const current = await system.get(USER_PREFIX + userId);
    const members = await memberIds(orgId);
    // A member already: signed in, and the invitation is somebody else's to use.
    if (current === orgId && members.includes(userId)) return { orgId };
    const former = current === orgId ? undefined : current;
    if (former !== undefined && !(await isEmpty(former, userId))) return { refused: 'account' };
    if (members.length >= MAX_MEMBERS) return { refused: 'full' };
    // Single use: whoever removes the invitation has it, atomically; anybody else finds none.
    if (!(await system.deleteIfEquals(INVITE_PREFIX + hash, invite.stored))) return { refused: 'invite' };
    const space = spaceOf(orgId);
    await space.delete(INVITE_PREFIX + invite.id);
    await space.set(MEMBER_PREFIX + userId, JSON.stringify({ role: 'member', name, joinedAt: clock.now() }));
    // Two invitations used at the same moment may both have passed the check above: the cap holds all the same.
    if ((await memberIds(orgId)).length > MAX_MEMBERS) {
      await space.delete(MEMBER_PREFIX + userId);
      return { refused: 'full' };
    }
    // From here on the person belongs to the account joined, and to no other: the sessions of the empty
    // one are over with this write, and what is left of it is erased (what it used goes with the person).
    await system.set(USER_PREFIX + userId, orgId);
    if (former !== undefined) await erase(former);
    // Stryker disable next-line StringLiteral: log text
    log.info('member joined the account', { orgId });
    return { orgId };
  }

  return {
    async claimOf(pageId) {
      const claim = await storedClaim(pageId);
      if (claim === undefined || (await deletionOf(claim.orgId)) !== undefined) return undefined;
      const entry = await spaceOf(claim.orgId).get(WATCH_PREFIX + pageId);
      // (A page is never held by an account that does not list it: a claim without its entry is being made or removed.)
      return entry === undefined ? undefined : { orgId: claim.orgId, userId: (JSON.parse(entry) as WatchEntry).userId };
    },

    async readerOf({ orgId, connectionUserId, source }) {
      if ((await deletionOf(orgId)) !== undefined) return NOBODY;
      // Stryker disable next-line ConditionalExpression: equivalent, a source that is no Notion page names no page, and the account lists no entry for none
      const entry = source.type === 'notion' ? await spaceOf(orgId).get(WATCH_PREFIX + source.pageId) : undefined;
      return entry === undefined ? connectionUserId : (JSON.parse(entry) as WatchEntry).userId;
    },

    async suspended(orgId) {
      return (await deletionOf(orgId)) !== undefined;
    },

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
      const now = Date.parse(clock.now());
      for (const { key, value } of await system.list(ORG_DELETION_PREFIX)) {
        if (now >= Date.parse((JSON.parse(value) as Deletion).purgeAt)) await erase(key.slice(ORG_DELETION_PREFIX.length));
      }
      return (await system.list(ORG_PURGE_PREFIX)).map(({ key }) => key.slice(ORG_PURGE_PREFIX.length));
    },

    async purged(orgId) {
      await system.delete(ORG_PURGE_PREFIX + orgId);
    },

    async inviteHash(caller, invite) {
      requireSameSite(caller);
      if (typeof invite !== 'string' || !INVITE_TOKEN.test(invite)) throw new AppError('invalid');
      const hash = hashKey(invite);
      if ((await usableInvite(hash)) === undefined) throw new AppError('not_found');
      return hash;
    },

    async signIn(person, presentedSession, invite) {
      const { userId } = person;
      // The name is the one Notion shows now.
      const name = stripInvisible(person.userName).trim().slice(0, MAX_USER_NAME);
      let account: { orgId: string; created?: boolean };
      if (invite === undefined) account = await accountOf(userId);
      else {
        const joined = await join(userId, name, invite);
        if ('refused' in joined) return joined;
        account = joined;
      }
      const { orgId, created = false } = account;
      const space = spaceOf(orgId);
      const known = await space.get(MEMBER_PREFIX + userId);
      // Whoever makes the account owns it (nobody else gets here without a membership: `accountOf`, `join`).
      const row: Pick<MemberRow, 'role' | 'joinedAt'> = known === undefined ? { role: 'owner' } : (JSON.parse(known) as MemberRow);
      const { role, joinedAt = clock.now() } = row;
      await space.set(MEMBER_PREFIX + userId, JSON.stringify({ role, name, joinedAt }));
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
      const { orgId, userId, role, name, deletion } = await sessionOf(caller, false);
      const connected = (await orgTokens.get(orgId, userId, 'notion')) !== undefined;
      const { plan, usage } = await metering.usageOf(orgId);
      const account = { id: orgId, plan, role, usage };
      return {
        account: deletion === undefined ? account : { ...account, deletion: { ...deletion, ...(await countBoards(orgId)) } },
        user: { id: userId, name },
        notion: { connected },
      };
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
      const { orgId } = await activeSession(caller, false);
      return viewOf(orgId);
    },

    async addWatchedPage(caller, page) {
      const { orgId, userId } = await activeSession(caller, true);
      const pageId = typeof page === 'string' ? parseNotionPageId(page) : undefined;
      if (pageId === undefined) throw new AppError('invalid');
      const before = await entriesOf(orgId);
      const listed = before.some((entry) => entry.pageId === pageId);
      const mine = async (): Promise<boolean> => (await storedClaim(pageId))?.orgId === orgId;
      if (listed) {
        if (await mine()) return viewOf(orgId);
      } else if (before.length >= MAX_WATCHED_PAGES) throw new AppError('full');
      // With the caller's OWN connection, and before anything is stored: a page the caller cannot see is
      // not there, whoever watches it.
      if (!(await canRead(orgId, userId, pageId))) throw new AppError('not_found');
      const space = spaceOf(orgId);
      // The page was just read: whatever was noted of it before (it may have been registered before) is over.
      await space.delete(WATCH_UNREADABLE_PREFIX + pageId);
      await putEntry(orgId, { pageId, userId, createdAt: clock.now() });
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
      return viewOf(orgId);
    },

    async removeWatchedPage(caller, page) {
      const { orgId, userId, role } = await activeSession(caller, true);
      const pageId = parseNotionPageId(page);
      const entry = (await entriesOf(orgId)).find((candidate) => candidate.pageId === pageId);
      if (entry === undefined) throw new AppError('not_found');
      if (role !== 'owner' && entry.userId !== userId) throw new AppError('forbidden');
      await unwatch(orgId, entry.pageId);
      return viewOf(orgId);
    },

    async setPageReader(caller, page, target) {
      const { orgId, userId, role } = await activeSession(caller, true);
      if (role !== 'owner' && target !== userId) throw new AppError('forbidden');
      const pageId = parseNotionPageId(page);
      const entry = (await entriesOf(orgId)).find((candidate) => candidate.pageId === pageId);
      if (entry === undefined) throw new AppError('not_found');
      const reader = await memberOf(orgId, target);
      // With the TARGET's own connection: nobody is given a page to read that Notion does not show them.
      if (!(await canRead(orgId, reader.id, entry.pageId))) throw new AppError('conflict', READER_CANNOT_READ);
      await putEntry(orgId, { ...entry, userId: reader.id });
      // The page was just read by its reader: whatever was noted against it is over.
      await spaceOf(orgId).delete(WATCH_UNREADABLE_PREFIX + entry.pageId);
      // Stryker disable next-line StringLiteral: log text
      log.info('reader of a watched page changed', { orgId });
      return viewOf(orgId);
    },

    async listMyMeetings(caller, cursor) {
      const { orgId, userId } = await activeSession(caller, false);
      let page;
      try {
        page = await meetings.listMeetings(orgId, MY_MEETINGS_PAGE, cursor);
      } catch (error) {
        if (error instanceof InvalidPageError) throw new AppError('invalid');
        throw error;
      }
      // Whose a meeting is: the reader's of the page it is from, while the account watches that page;
      // of a page it no longer watches, the user's it was created for.
      const readers = new Map((await entriesOf(orgId)).map((entry) => [entry.pageId, entry.userId]));
      const mine: MyMeeting[] = [];
      for (const { id, title, status, createdAt, source, connectionUserId } of page.meetings) {
        if (source.type !== 'notion' || (readers.get(source.pageId) ?? connectionUserId) !== userId) continue;
        mine.push({ id, title, state: status, createdAt, pageId: source.pageId, notionUrl: notionPageUrl(source.pageId) });
      }
      return page.next === undefined ? { meetings: mine } : { meetings: mine, next: page.next };
    },

    async disconnectNotion(caller) {
      const { orgId, userId } = await activeSession(caller, true);
      await orgTokens.delete(orgId, userId, 'notion');
      await orgTokens.delete(orgId, userId, 'notion-refresh');
      orgConnections.forget(orgId, userId, 'notion');
      // Stryker disable next-line StringLiteral: log text
      log.info('notion disconnected', { orgId });
    },

    async listMembers(caller) {
      const { orgId } = await activeSession(caller, false);
      return { members: await membersOf(orgId) };
    },

    async removeMember(caller, target) {
      const { orgId, userId } = await activeSession(caller, true, true);
      if (target === userId) throw new AppError('invalid');
      const member = await memberOf(orgId, target);
      await demote(orgId, member);
      await detach(orgId, member.id);
      return { members: await membersOf(orgId) };
    },

    async setMemberRole(caller, target, role) {
      const { orgId } = await activeSession(caller, true, true);
      if (role !== 'owner' && role !== 'member') throw new AppError('invalid');
      const member = await memberOf(orgId, target);
      if (role === 'owner') await putMember(orgId, { ...member, role });
      else await demote(orgId, member);
      return { members: await membersOf(orgId) };
    },

    async leave(caller) {
      const { orgId, userId } = await activeSession(caller, true);
      const member = await memberOf(orgId, userId);
      await demote(orgId, member);
      await detach(orgId, userId);
    },

    async listInvites(caller) {
      const { orgId } = await activeSession(caller, false, true);
      return inviteView(orgId);
    },

    async createInvite(caller) {
      const { orgId } = await activeSession(caller, true, true);
      if ((await invitesOf(orgId)).length >= MAX_INVITES) throw new AppError('full');
      // The token is the link's secret: only its hash is kept, so whoever reads the store cannot join.
      const token = ids.randomId();
      const hash = hashKey(token);
      const id = ids.randomId();
      const createdAt = clock.now();
      const expiresAt = new Date(Date.parse(createdAt) + INVITE_SECONDS * 1000).toISOString();
      await spaceOf(orgId).set(INVITE_PREFIX + id, JSON.stringify({ hash, createdAt, expiresAt }), INVITE_SECONDS);
      await system.set(INVITE_PREFIX + hash, JSON.stringify({ orgId, id, expiresAt }), INVITE_SECONDS);
      // Stryker disable next-line StringLiteral: log text
      log.info('invitation made', { orgId });
      return { invite: { id, createdAt, expiresAt }, url: config.publicBaseUrl + ACCOUNT_PATH + INVITE_FRAGMENT + token };
    },

    async revokeInvite(caller, id) {
      const { orgId } = await activeSession(caller, true, true);
      const invite = (await invitesOf(orgId)).find((candidate) => candidate.id === id);
      if (invite === undefined) throw new AppError('not_found');
      await system.delete(INVITE_PREFIX + invite.hash);
      await spaceOf(orgId).delete(INVITE_PREFIX + invite.id);
      return inviteView(orgId);
    },

    async deletionPreview(caller) {
      const { orgId } = await activeSession(caller, false, true);
      return countBoards(orgId);
    },

    async deleteAccount(caller) {
      const { orgId } = await activeSession(caller, true, true);
      const count = await countBoards(orgId);
      const scheduledAt = clock.now();
      const deletion = { scheduledAt, purgeAt: new Date(Date.parse(scheduledAt) + DELETION_GRACE_SECONDS * 1000).toISOString() };
      // First what stops everything: from this write on nothing is detected for the account, nothing of it
      // is read from Notion and its AI is not called. Its pages stay claimed.
      await system.set(ORG_DELETION_PREFIX + orgId, JSON.stringify(deletion));
      for (const member of await memberIds(orgId)) await removeTokens(orgId, member);
      await dropInvites(orgId);
      await endSessions(orgId);
      // Stryker disable next-line StringLiteral: log text
      log.info('account deletion scheduled', { orgId });
      return { deletion, ...count };
    },

    async cancelDeletion(caller) {
      const { orgId } = await deletingSession(caller);
      await system.delete(ORG_DELETION_PREFIX + orgId);
      // Stryker disable next-line StringLiteral: log text
      log.info('account deletion cancelled', { orgId });
    },

    async deleteAccountNow(caller) {
      const { orgId } = await deletingSession(caller);
      await erase(orgId);
    },
  };
}
