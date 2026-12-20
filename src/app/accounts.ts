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
import type { PlanId, UsageView } from '../core/plans.js';
import type { Role } from '../core/authz.js';
import type { AccountAction } from '../core/authz.js';
import type { VerifiedPerson, WatchedResourceKind } from '../core/ports.js';
import type { Meeting } from '../core/types.js';
import { createLifecycle } from './accounts/lifecycle.js';
import { createMembers } from './accounts/members.js';
import { createSessions } from './accounts/sessions.js';
import { createAccountStore } from './accounts/store.js';
import { createWatching } from './accounts/watching.js';
import type { BillingView } from '../core/billing.js';
import type { Deps } from './app.js';
import type { Subscriptions } from './billing.js';
import type { AppConfig } from './config.js';
import type { PlanInterest } from './interest.js';
import type { Metering } from './metering.js';

export { notionPageUrl } from './sources/notion-pages.js';
export { ERASURE_BEGUN } from './accounts/lifecycle.js';
export { LAST_OWNER } from './accounts/members.js';
export { DELETION_SCHEDULED, NO_DELETION } from './accounts/sessions.js';
export { PAGE_TAKEN, READER_CANNOT_READ } from './accounts/watching.js';
export type { Role };

/** What a request says of who sent it: the session cookie's value, and the two headers the CSRF defence reads. */
export interface SessionCaller {
  /** Value of the session cookie; undefined when the browser sent none. */
  session: string | undefined;
  /** The `Origin` header. */
  origin: string | undefined;
  /** The `X-Requested-With` header. */
  requestedWith: string | undefined;
}

/** The one account that watches a page, and the user whose connection the page is read with ('' = it needs a reader). */
export interface PageClaim {
  orgId: string;
  userId: string;
}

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
  /**
   * The page's title, when the CALLER's own connection reads the page (asked at Notion now, never stored).
   * Absent for a page it cannot read, whoever else can, and when Notion does not answer in time.
   */
  title?: string;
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
  /** Present when the person asked to be told when paid plans begin: their address, masked (interest.ts). */
  planInterest?: PlanInterest;
  /**
   * Present while the deployment takes payments: what the account's subscription is like (nothing while it
   * never had one). No id of a customer or a subscription is ever part of it.
   */
  billing?: BillingView;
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
 * `account` (the person has an account that is not empty), `plan` (the person's own, empty account has a paid
 * plan or added hours, which joining would erase) or `full` (the account has MAX_MEMBERS members).
 */
export type JoinRefusal = 'invite' | 'account' | 'plan' | 'full';

/**
 * Why a sign-in ended on the failure page: `signups` (the person would make a new account, and the day's
 * limit of new accounts is reached: `AppConfig.maxSignupsPerDay`) or `membership` (the person was taken
 * out of the account in the moment of signing in).
 */
export type SignInFailure = 'signups' | 'membership';

export interface Accounts {
  /**
   * A person signed in (the OAuth callback established who, see `App.completeNotionInstall`): finds the
   * person's account, or makes one with the person as its owner (only whoever MAKES an account is made
   * its owner: a membership that is not there is never written by a sign-in, which then `failed`, like
   * the first sign-in of a person beyond the day's limit of new accounts); stores the connection as THAT
   * user's (not while the deletion of the account is scheduled: then the session is all there is),
   * replacing the one the user had (a refresh token is kept as a token of its own kind, and not beyond
   * the grant it came with); ends the session the browser presented, if any, and begins a new one.
   * `session` is the new session id, for the browser's cookie and for nothing else.
   *
   * With `invite` (the SHA-256 of an invite token, as it was bound to the sign-in when it began) the
   * person JOINS the account the invitation is of, as a `member`, and nothing else happens if they cannot
   * (`refused`: nobody is signed in, nothing is stored). The invitation is spent by exactly one person
   * (atomically). Somebody who is a member of that account already is simply signed in (the invitation
   * stays). Somebody who has another account joins only if that account is empty (no other member, no
   * watched page, no meeting, on the plain free plan): it is erased, and what it used this month counts in the account joined.
   * Nothing of one account is ever moved into another.
   */
  signIn(person: VerifiedPerson, presentedSession: string | undefined, invite?: string): Promise<{ orgId: string; userId: string; session: string } | { refused: JoinRefusal } | { failed: SignInFailure }>;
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
   * Owner only. Schedules the deletion of the account, DELETION_GRACE_SECONDS from now. First its paid
   * subscription, if it has one, is ended at the payment provider (`busy`, and nothing scheduled, when that
   * cannot be done now); cancelling the deletion does not bring it back. At once: nothing
   * is detected for the account and its AI is stopped, the tokens of all its members and its invitations
   * are deleted, and every session ends (members sign in again to see what is scheduled, owners to
   * cancel or finish it). Its pages stay claimed (nobody takes them meanwhile) and its boards stay where
   * they are. Says when it will be erased and how many boards that loses.
   */
  deleteAccount(caller: SessionCaller): Promise<{ deletion: Deletion } & BoardCount>;
  /**
   * Owner only, while the deletion is scheduled (`conflict` otherwise): it is not any more. `conflict` with
   * ERASURE_BEGUN for an account whose erasure began and did not finish (`deleteAccountNow` finishes it).
   */
  cancelDeletion(caller: SessionCaller): Promise<void>;
  /** Owner only, while the deletion is scheduled (`conflict` otherwise): the account is erased now (see `purgeOrgs`). */
  deleteAccountNow(caller: SessionCaller): Promise<void>;

  /**
   * Who a watched page is read for: the account that holds its claim and the page's reader ('' = it needs
   * one: it has none, or one who is no member of the account). Undefined for a page nobody watches, and for a page of an account whose deletion is scheduled
   * (nothing is detected for it).
   */
  claimOf(pageId: string): Promise<PageClaim | undefined>;
  /**
   * The user whose connection a meeting of an account is read and written with NOW ('' = nobody's): the
   * reader of the watched resource `resourceId` it is from while the account lists that, otherwise the user
   * it was created for; nobody while the account's deletion is scheduled, and nobody in place of somebody
   * who is no member of the account (any more).
   */
  readerOf(meeting: Pick<Meeting, 'orgId' | 'connectionUserId'>, resourceId: string): Promise<string>;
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
  /**
   * Releases the claims org `orgId` holds on pages it does not list (a registration that died half-way),
   * once CLAIM_SETTLE_SECONDS passed since it set out to take them.
   */
  releaseUnlistedClaims(orgId: string): Promise<void>;
  /**
   * The account and the person a request that changes something is from, when the person may do `action`
   * in an account that is in use (as every use case here establishes it: `unauthorized`, `forbidden`, `conflict`).
   */
  permitted(caller: SessionCaller, action: AccountAction): Promise<{ orgId: string; userId: string }>;
  /**
   * Releases the claim on the page a person named (an id, an address), whoever holds it, and takes the
   * page off the holder's list. `invalid` for what names no page, `not_found` when nobody holds it.
   */
  releaseClaim(page: unknown): Promise<void>;
  /** The ids of the pages listed as watched by org `orgId`, sorted. */
  watchedPageIds(orgId: string): Promise<string[]>;
  /**
   * Erases the accounts whose scheduled deletion is due (their pages are freed, their members, sessions,
   * tokens, invitations and plan removed, what they used this month carried to their people), and returns
   * the ids of the erased accounts whose meetings are still to be deleted. An account that cannot be erased
   * now is logged and left to the next sweep: it keeps no other waiting.
   */
  purgeOrgs(): Promise<string[]>;
  /** The meetings of deleted account `orgId` are all gone: so is, from now, everything else in its key space. */
  purged(orgId: string): Promise<void>;
}

/**
 * The accounts' use cases, composed (src/app/accounts): the stored rows, the sessions, the members and
 * invitations, the watched resources of kind `kind`, and the account's life from sign-in to deletion.
 * `enabled`: whether anybody can sign in (`not_found` for everything of a signed-in person otherwise).
 */
export function createAccounts(
  deps: Pick<Deps, 'config' | 'orgTokens' | 'orgConnections' | 'meetings' | 'clock' | 'ids' | 'log'>,
  config: Pick<AppConfig, 'publicBaseUrl' | 'maxSignupsPerDay'>,
  enabled: boolean,
  metering: Metering,
  kind: WatchedResourceKind,
  subscriptions: Pick<Subscriptions, 'view' | 'end' | 'forget'>,
): Accounts {
  const store = createAccountStore(deps, kind.keys);
  const sessions = createSessions(deps, config, enabled, store);
  const members = createMembers(deps, config, store, sessions);
  return {
    permitted: async (caller, action) => sessions.permit(await sessions.activeSession(caller, true), action),
    ...members.routes,
    ...createWatching(deps, kind, store, sessions),
    ...createLifecycle(deps, config, kind.keys, metering, store, sessions, members, subscriptions),
  };
}
