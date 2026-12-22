/**
 * Application layer: every use case of the system, depending only on ports. This file is its composition
 * root and its interface (`App`); the use cases live next to it:
 *  - meetings/   the kernel (how a meeting is read, authorised and written) and the flows built on it:
 *                creation and detection, transcript, tick, links, results, board, sweep, manual creation;
 *  - sources/    the meeting source providers (Notion, Slack) and the registry the flows ask;
 *  - accounts/   the people who sign in: sessions, members and invitations, watched resources, deletion;
 *  - identity/   who signs people in (Notion);
 *  - signin.ts, admin.ts, push-tokens.ts, realtime.ts, metering.ts.
 */
import type { PlanId } from '../core/plans.js';
import type {
  BillingGateway,
  Broadcaster,
  Clock,
  SystemConfigStore,
  ConnectionRepository,
  IdGenerator,
  Logger,
  MeetingRepository,
  NotionOAuthClient,
  OrgConnections,
  OrgTokenStore,
  Summarizer,
  TickScheduler,
} from '../core/ports.js';
import type { BoardEvent, BoardSnapshot, DetectedMeetingBlock, HumanOp, TranscriptSegment } from '../core/types.js';
import { createAccounts } from './accounts.js';
import type { Accounts, SessionCaller } from './accounts.js';
import { createAdmin } from './admin.js';
import { createBilling, createSubscriptions } from './billing.js';
import type { Billing } from './billing.js';
import { createFunnel } from './funnel.js';
import { createInterest } from './interest.js';
import type { Interest } from './interest.js';
import type { AppConfig } from './config.js';
import { notionIdentity } from './identity/notion.js';
import { createBoards } from './meetings/board.js';
import type { OpOutcome } from './meetings/board.js';
import { createCreation } from './meetings/creation.js';
import { createKernel } from './meetings/kernel.js';
import { createLinks } from './meetings/links.js';
import { createManual } from './meetings/manual.js';
import { createResults } from './meetings/results.js';
import { createSweep } from './meetings/sweep.js';
import { createTicks } from './meetings/tick.js';
import { createTranscripts } from './meetings/transcript.js';
import type { IngestSegment } from './meetings/transcript.js';
import { createUsage } from './meetings/usage.js';
import { createMetering } from './metering.js';
import { createPushTokens } from './push-tokens.js';
import { createRealtime } from './realtime.js';
import { createSignIn } from './signin.js';
import { createSourceRegistry, registerSources } from './sources/index.js';
import { notionPages } from './sources/notion-pages.js';

export { JOINED } from './signin.js';
export { MAX_CONNECTION_TOKEN_LENGTH } from './tokens.js';
export type { IngestSegment, OpOutcome };

export interface Deps {
  meetings: MeetingRepository;
  connections: ConnectionRepository;
  broadcaster: Broadcaster;
  scheduler: TickScheduler;
  /** The Notion and Slack workspaces, per org and user: every call for a meeting goes through the connection of its org's user, and no other. */
  orgConnections: OrgConnections;
  /** Where the access tokens of the orgs' connections are kept (see `App.storeConnection`). */
  orgTokens: OrgTokenStore;
  /**
   * The deployment's public Notion connection (see `App.startNotionInstall`). Absent = nobody can sign
   * in: neither the sign-in routes nor the routes of a signed-in person exist.
   */
  notionOAuth?: NotionOAuthClient;
  /** The payment provider (billing.ts). Absent = billing is off: nothing is sold, and nothing of it is shown. */
  billing?: BillingGateway;
  summarizer: Summarizer;
  config: SystemConfigStore;
  clock: Clock;
  ids: IdGenerator;
  log: Logger;
  /** Resolves after `ms` milliseconds (the pauses between a tick's commit attempts, and the wait for the AI lease). */
  sleep(ms: number): Promise<void>;
  /** A number in [0, 1) (jitter of those pauses). */
  random(): number;
}

export interface CreatedMeeting {
  meetingId: string;
  /** The single board link (`<publicBaseUrl>/#/m/<id>/<key>`): whoever has it can read and edit. Shown once. */
  url: string;
}

export interface PushTokenInfo {
  id: string;
  label: string;
  createdAt: string;
  /** '' when never used. */
  lastUsedAt: string;
}

export type WebhookResult = 'verification' | 'page_changed' | 'ignore';
/** What the Slack events route answers: the challenge of a URL verification, or what became of the event. */
export type SlackEventResult = { challenge: string } | { result: 'huddle' | 'ignore' };

/** What Notion sent the browser back with (the query of the callback), and the cookies the browser presented. */
export interface NotionInstallCallback {
  state?: string | undefined;
  cookieState?: string | undefined;
  /** The session cookie the browser holds from before, if any: that session ends when the sign-in succeeds. */
  cookieSession?: string | undefined;
  code?: string | undefined;
  /** Set by Notion instead of `code` when the user did not authorise (e.g. `access_denied`). */
  error?: string | undefined;
}

/** The use cases of a signed-in person (accounts.ts); the rest of `Accounts` is the app's own business. */
export type AccountRoutes = Pick<
  Accounts,
  | 'me'
  | 'signOut'
  | 'listWatchedPages'
  | 'addWatchedPage'
  | 'removeWatchedPage'
  | 'setPageReader'
  | 'listMyMeetings'
  | 'disconnectNotion'
  | 'listMembers'
  | 'removeMember'
  | 'setMemberRole'
  | 'leave'
  | 'listInvites'
  | 'createInvite'
  | 'revokeInvite'
  | 'deletionPreview'
  | 'deleteAccount'
  | 'cancelDeletion'
  | 'deleteAccountNow'
>;

/**
 * The way from a usage limit to the plans (interest.ts, funnel.ts): asking to be told when paid plans
 * begin and taking that back (a signed-in person), the operator's list of who asked and the month's
 * funnel (admin key), and where 「プランを見る」 leads (anybody; counted).
 */
export type InterestRoutes = Interest;

/** Paid subscriptions (billing.ts): the way to the provider's payment page and portal, and the provider's webhook. */
export type BillingRoutes = Billing;

export interface App extends AccountRoutes, InterestRoutes, BillingRoutes {
  /**
   * Notion webhook (SEC-5; second audit N4, N10a). `pathToken` is the last segment of the URL the
   * request came to: unless it is the secret token of the current webhook URL (see `armWebhook`;
   * compared by hash, in constant time) the answer is `not_found`, before anything else is looked at.
   * A handshake (`verification_token`) is accepted only while the window opened by `armWebhook` is
   * open and no verification token is stored yet: it stores the token and closes the window;
   * otherwise `unauthorized`. Every other body must carry a valid signature of the stored token
   * (`unauthorized` otherwise). Events that are older than 48 h, dated more than 10 minutes ahead
   * (or carry no usable timestamp), and events whose id was already seen within 48 h, are ignored.
   * Throws `invalid` for a body that is not JSON.
   *
   * Whose event it is. Notion signs the events of each subscription with that subscription's own token, so
   * there are (at most) two secret URLs, each with its own token and handshake (`WEBHOOK_KEYS`):
   *  - the URL made by `armWebhook`, for the subscription of the deployment's own integration: every
   *    event that arrives there is the default org's, as it always was;
   *  - the URL made by `armConnectionWebhook`, for the ONE subscription of the public connection, which
   *    receives the events of everything anybody gave that connection. Whose an event is depends on the
   *    PAGE it is about, and on nothing else it says: the account that watches the page (the holder of
   *    its claim, see accounts.ts) gets it: the page is read with the connection of the user who
   *    registered it, and its meetings are created in that account. An event about any other page is
   *    nobody's, ignored before anything is stored or sent anywhere (no request to Notion is made for
   *    it). This URL does not exist (`not_found`) while the public connection is not configured.
   */
  handleWebhook(pathToken: string, rawBody: string, signatureHeader: string | undefined): Promise<WebhookResult>;
  /**
   * Slack Events API. `not_found` while Slack is off (it is on only when the signing secret, the workspace
   * and the app are all configured), before anything is looked at. Otherwise the request must be signed with the signing secret over the raw body and be at
   * most 5 minutes old (`unauthorized` otherwise): nothing is parsed, stored or sent before that holds.
   * A URL verification is answered with its challenge. A huddle thread message (new or edited) of the
   * configured workspace and app gets its meeting, like a Notion meeting block: once per huddle, only
   * while it runs or shortly after it ended, never again after its board was deleted; the board link is
   * posted into the huddle thread. Everything else, events of another workspace or app, and a delivery
   * that was seen before (Slack retries) are acknowledged and ignored. Throws `invalid` for a signed
   * body that is not JSON.
   */
  handleSlackEvent(rawBody: string, timestampHeader: string | undefined, signatureHeader: string | undefined): Promise<SlackEventResult>;
  /**
   * Returns the meetings created for the page's live (or just-ended) meeting blocks.
   * `blockIds` are hints (from a webhook) to blocks that may be nested inside the page.
   */
  detectPage(pageId: string, blockIds?: string[]): Promise<CreatedMeeting[]>;
  /**
   * The periodic safety net. First repairs tick chains: a live meeting whose chain has
   * been silent for `chainStaleSeconds` longer than its poll interval gets its tick
   * message again (see `chainRecovery`; harmless for a chain that is alive after all).
   * Then looks for meetings the webhook missed and returns the ones it created.
   */
  sweep(): Promise<CreatedMeeting[]>;
  /** Returns the created meeting, or undefined when nothing was created. */
  ensureMeetingForBlock(block: DetectedMeetingBlock): Promise<CreatedMeeting | undefined>;
  /**
   * `credential` is the admin key (a Notion page or a push meeting) or a push token (push meeting
   * only: `forbidden` with `notionPage`; `rate_limited` beyond the token's daily quota); anything
   * else is `unauthorized`. A Notion page must hold an unbound meeting block that is in progress or
   * ended recently (`not_found` when the page has no meeting block, `conflict` otherwise).
   */
  createMeetingManually(credential: string | undefined, input: { notionPage?: string; title?: string }): Promise<CreatedMeeting>;
  /**
   * One poll tick of a meeting's tick chain. `seq` is the number the message was
   * scheduled with; only the tick the meeting expects next is acted on (see
   * `tickClaim`), duplicates and stale messages are dropped silently.
   *
   * Once claimed, the tick always hands over to its successor (unless the meeting
   * ended): an unexpected failure of the tick's work is logged, not thrown. It rejects
   * only when it could not be claimed (`busy`) or the successor could not be scheduled;
   * the queue then redelivers the message, which is accepted again once the lease
   * (`tickLeaseSeconds`) ran out.
   */
  tick(meetingId: string, seq: number): Promise<void>;
  getSnapshot(meetingId: string, key: string | undefined): Promise<BoardSnapshot>;
  /**
   * One page of the transcript as it reads now (the latest version of every segment), ordered by
   * `seq`: the segments with `seq > after` (default 0: from the start), at most `limit` of them
   * (default TRANSCRIPT_PAGE_SIZE, never more than TRANSCRIPT_MAX_PAGE_SIZE) and cut after
   * TRANSCRIPT_PAGE_CHARS characters of text. `more` when further segments exist: ask again with
   * `after` = the `seq` of the last segment received.
   */
  getTranscript(
    meetingId: string,
    key: string | undefined,
    after?: number,
    limit?: number,
  ): Promise<{ segments: TranscriptSegment[]; more: boolean }>;
  /**
   * Replay events with revision > `after`, oldest first: at most EVENTS_PAGE_SIZE, and the page ends
   * before its events exceed EVENTS_PAGE_BYTES of JSON (it always holds at least one event when there
   * is one). `more` when further ones exist: ask again with `after` = the revision of the last event.
   */
  getEvents(meetingId: string, key: string | undefined, after: number): Promise<{ events: BoardEvent[]; more: boolean }>;
  /**
   * `rate_limited` beyond `maxOpsPerSecond` committed ops of the meeting per second; `busy` when the AI
   * holds the board for longer than a writer waits (second audit, N2). An op refused as 'full' may
   * still purge old tombstones (N1): that purge is stored and broadcast like any other change.
   */
  applyOp(meetingId: string, key: string | undefined, editor: string, op: HumanOp): Promise<{ outcome: OpOutcome }>;
  /**
   * 履歴を消去 (second audit, N6), with the meeting key: deletes every stored replay event. The board
   * stays as it is; the snapshot's `historyClearedAt` says since when the history is known.
   */
  clearHistory(meetingId: string, key: string | undefined): Promise<{ historyClearedAt: string }>;
  /** `full` when the meeting's transcript cap is reached and not everything could be stored. */
  ingestSegments(meetingId: string, key: string | undefined, segments: IngestSegment[]): Promise<{ accepted: number }>;
  /**
   * Asks for the meeting to end. Only records the request and wakes the tick chain:
   * the final summarization and the end itself happen on the next tick, which may
   * take as long as it needs. Idempotent; a no-op for an ended meeting.
   */
  endMeeting(meetingId: string, key: string | undefined): Promise<void>;
  /**
   * Revocation (SEC-2), with the meeting key or the admin key: a new key replaces the old one at
   * once, every connection of the meeting is closed and the link at the source (the Notion callout, the
   * reply in the huddle thread) is rewritten. The new link is returned this once.
   *
   * Fourth audit, S3. A key holder can rotate once per ROTATE_MIN_INTERVAL_SECONDS and meeting
   * (`rate_limited` otherwise, before anything is sent anywhere); the admin always can. The link at the
   * source is written once, without waiting out a rate limit. When that write fails, cannot be made
   * (another write of the link may still be under way) or is not finished in time, the link stays OWED
   * (`Meeting.linkPendingSince`) and the tick settles it: it writes a link with yet another new key to
   * the source and only then makes that key the meeting's. So the source never keeps a dead link for
   * good, and nobody keeps a board to himself by rotating while the source cannot be written: the link
   * returned here stops working at that moment, the one at the source is the valid one.
   */
  rotateKeys(meetingId: string, credential: string | undefined): Promise<{ url: string }>;
  /**
   * An owner renews the links of ALL boards of the account (after somebody who knew them left, say):
   * each board gets a new key AT ONCE, whatever becomes of its link (the old links open nothing from then
   * on, whoever is connected is dropped), and the new link is written into its Notion page with the
   * connection of whoever reads that page now: `rotated`. A board whose link cannot be written now (its
   * page has no reader, Notion failed, another write of the link is under way) is counted as `pending`:
   * its link is owed, and its ticks write it as soon as it can be written (as after `rotateKeys`).
   * ROTATE_LINKS_PAGE boards per call, newest first; `next` (when there are more) is the `cursor` of the
   * call that goes on. Owners only, and only from a page of this site.
   */
  rotateBoardLinks(caller: SessionCaller, cursor?: unknown): Promise<{ rotated: number; pending: number; next?: string }>;
  /**
   * Erasure (SEC-2), with the meeting key or the admin key: everything stored for the meeting is
   * deleted, its connections are closed and the Notion callout is removed (best effort). For a
   * Notion meeting a tombstone (`deleted-source:<sourceKey>`, no content) keeps detection from
   * creating a new board for the same block while it could still be picked up
   * (`recentlyEndedWindowSeconds + maxDurationSeconds`); `createMeetingManually` with the page overrides it.
   * The tombstone of a Slack huddle lasts SLACK_DELETED_SECONDS (fourth audit, S6: a huddle can run on
   * for longer than any meeting, and each edit of its message would otherwise bring the board back).
   * Idempotent for the admin (an unknown meeting is fine); `not_found` for anyone else.
   */
  deleteMeeting(meetingId: string, credential: string | undefined): Promise<void>;
  /**
   * One WebSocket frame from a client (protocol v2). Never rejects because of what the client
   * sent: malformed frames are dropped, connections that do not authenticate are closed.
   * A `ping` (keepalive, sent by the client every 4 minutes) from an authenticated connection is
   * a no-op: nothing is answered, nothing is relayed. Before authentication it is a frame like
   * any other that is not `auth`.
   */
  wsMessage(connectionId: string, raw: string): Promise<void>;
  /**
   * The transport received a frame it does not hand on (binary, or larger than a client ever sends):
   * the connection is closed, whether or not it had authenticated (second audit, N9).
   */
  wsViolation(connectionId: string): Promise<void>;
  disconnect(connectionId: string): Promise<void>;
  /**
   * What an admin needs to finish the Notion webhook setup: whether a webhook URL exists (its secret
   * path is shown only once, by `armWebhook`, and never again), and the verification token Notion
   * sent in the handshake, for pasting into Notion.
   */
  setupInfo(adminKey: string | undefined): Promise<WebhookSetup & { connection?: WebhookSetup }>;
  /**
   * Creates a NEW webhook URL with a secret random path (N4; only its hash is stored, the previous URL
   * stops working at once), forgets the stored verification token and opens the window
   * (HANDSHAKE_WINDOW_SECONDS) in which the one Notion handshake at that URL is accepted. Do this
   * right before creating / re-verifying the subscription in Notion, and enter the returned URL there.
   */
  armWebhook(adminKey: string | undefined): Promise<{ webhookUrl: string; armedUntil: string }>;
  /**
   * The same for the webhook subscription of the public Notion connection: its own secret URL, token and
   * handshake window, apart from those of `armWebhook` (arming one leaves the other as it is).
   * `not_found` while the public connection is not configured.
   */
  armConnectionWebhook(adminKey: string | undefined): Promise<{ webhookUrl: string; armedUntil: string }>;
  /** A new revocable push token (SEC-4). `token` is shown this once; only its hash is stored. */
  createPushToken(adminKey: string | undefined, label: string): Promise<{ id: string; token: string }>;
  listPushTokens(adminKey: string | undefined): Promise<{ tokens: PushTokenInfo[] }>;
  /** Idempotent. */
  deletePushToken(adminKey: string | undefined, id: string): Promise<void>;
  /**
   * An operator releases the claim on a watched page by force (a page that an account holds and nobody
   * there will let go of: the person who registered it left, the account is abandoned): the claim is
   * removed and the page taken off the holder's list, so another account can register it. Meetings
   * already made stay as they are. The log names the account, never the page or a person.
   * `unauthorized` without the admin key; `invalid` for what names no page; `not_found` when nobody holds it.
   */
  releasePageClaim(adminKey: string | undefined, page: unknown): Promise<void>;
  /**
   * Usage metering: an operator sets the plan of account `orgId` (one of PLAN_IDS) and, optionally, the
   * hours of AI time the account may use per month on top of the plan's (`extraHours`, a whole number
   * 0..MAX_EXTRA_HOURS; absent = 0, i.e. an allowance set before is removed). This is the only way a plan
   * changes: nothing a signed-in person sends does. It takes effect with the next summarizer call of each
   * of the account's meetings. `unauthorized` without the admin key; `invalid` for a value that is not an
   * org id, an unknown plan or an allowance out of range; `forbidden` for the default org (it has no
   * plan and is not metered); `not_found` for an account that does not exist.
   */
  setAccountPlan(adminKey: string | undefined, orgId: string, input: { plan?: unknown; extraHours?: unknown }): Promise<{ account: { id: string; plan: PlanId; extraHours: number } }>;

  /**
   * Stores the access token of the connection of a user of an org to Notion or Slack, replacing the one
   * the user had; from then on what is done for the meetings read with that user's connection is done
   * with it (in this container at once, in the others within the time a connection is remembered). NOT a
   * route: there is no credential to check here, so whoever calls it must have established that the token
   * was issued to this user (the sign-in does, see accounts.ts). Throws `invalid` for a value that is not
   * an org id or a user id, an unknown provider or a token that is not 1..MAX_CONNECTION_TOKEN_LENGTH
   * printable ASCII characters without a space, and `forbidden` for the default org (its tokens are the
   * deployment's own secrets and are not kept here). The token is never logged.
   */
  storeConnection(orgId: string, userId: string, provider: string, token: string): Promise<void>;
  /** Removes a user's connection (idempotent). Same rules, and as little a route, as `storeConnection`. */
  removeConnection(orgId: string, userId: string, provider: string): Promise<void>;

  /**
   * Begins "Sign in with Notion" (`GET /oauth/notion/start`): makes a random `state`, remembers its hash
   * as issued for OAUTH_STATE_SECONDS, and returns Notion's authorize URL carrying it. The caller hands
   * `state` to the browser as a cookie and to nobody else. `not_found` while the public connection is
   * not configured.
   */
  startNotionInstall(): Promise<{ url: string; state: string }>;
  /**
   * Begins the sign-in of somebody who was invited to an account (`POST /api/join`): like
   * `startNotionInstall`, with the invitation bound to the `state` on the server (the hash of its token is
   * stored with the state; the browser carries nothing of it through the flow, and nothing it brings back
   * is asked which invitation it was). Not a navigation but a request of a page of this site
   * (`forbidden` otherwise: no other site can send somebody into an account), for an invite token
   * (`invalid`) that is valid now (`not_found`).
   */
  beginJoin(caller: SessionCaller, invite: unknown): Promise<{ url: string; state: string }>;
  /**
   * Completes it (`GET /oauth/notion/callback`). `not_found` while the public connection is not
   * configured. Otherwise it never throws for what the browser brought: it returns the page of the site
   * to send the browser to, and `orgId`, `userId` and `session` only when a person signed in. The steps,
   * each refusing (one log line with the reason, nothing else changed) before the next is taken:
   *  1. `state` must be the one in the browser's cookie (compared in constant time), must have been
   *     issued here less than OAUTH_STATE_SECONDS ago, and must not have been used: it is marked as used
   *     atomically, whatever follows. So a callback forged for another browser, a replayed one and a late
   *     one are all refused before Notion is called.
   *  2. Notion must have sent a code (not an error), and must exchange it for a token, a workspace and
   *     the person who authorised (`owner.user.id`).
   *  3. The workspace must not be the deployment's own (`AppConfig.notionWorkspaceId`): its meetings are
   *     the default org's already.
   *  4. The person is signed in (`Accounts.signIn`): their account is found or made, the token becomes
   *     THEIR connection (nobody else's is touched, whoever else uses the same workspace), the session
   *     the browser held ends and a new one begins. `session` is its id, for the browser's cookie.
   *     A sign-in that began with an invitation (`beginJoin`: the state says so, nothing else does) joins
   *     that account instead, or signs nobody in; either way it ends on the account screen, which is told
   *     the outcome (`joined`, or the `JoinRefusal`) and nothing else.
   * No token, code, state or session id is ever logged or put into the returned URL.
   */
  completeNotionInstall(callback: NotionInstallCallback): Promise<{ orgId?: string; userId?: string; session?: string; redirectUrl: string }>;
}

/** The state of one webhook subscription's set-up (see `App.setupInfo`). `connection`: that of the public connection's subscription, only where it is configured. */
export interface WebhookSetup {
  webhookPathConfigured: boolean;
  verificationTokenStored: boolean;
  verificationToken?: string;
}

export function createApp(deps: Deps, config: AppConfig): App {
  const k = createKernel(deps, config);
  /** The public Notion connection (undefined = off: nobody can sign in). */
  const oauth = deps.notionOAuth;
  const publicConnection = oauth !== undefined;
  const metering = createMetering(deps, config);
  const subscriptions = createSubscriptions(deps, metering);
  const accounts = createAccounts(deps, config, publicConnection, metering, notionPages(deps.orgConnections), subscriptions);

  const sources = createSourceRegistry();
  const funnel = createFunnel(deps);
  const usage = createUsage(k, metering, funnel);
  const links = createLinks(k, sources, accounts);
  const results = createResults(k, sources);
  const transcripts = createTranscripts(k, sources);
  const creation = createCreation(k, usage, links);
  const pushTokens = createPushTokens(k);
  const { notion, slack } = registerSources(sources, { k, creation, accounts, metering, publicConnection });

  return {
    ...notion.routes,
    ...slack.routes,
    ...createSweep(k, sources, accounts, creation, metering, subscriptions),
    ...createManual(k, pushTokens, creation, notion.provider, notion.pages),
    ...createTicks(k, sources, { usage, links, results, transcripts, metering, accounts }),
    ...createBoards(k, sources, results, subscriptions.enabled),
    ...transcripts.routes,
    ...links.routes,
    ...createRealtime(k),
    ...pushTokens.routes,
    ...createAdmin(k, metering, accounts),
    ...createSignIn(k, oauth && notionIdentity(oauth, config), accounts),
    ...createInterest(deps, config, accounts, funnel, k.requireAdmin),
    ...createBilling(deps, config, accounts, subscriptions),

    me: accounts.me,
    signOut: accounts.signOut,
    listWatchedPages: accounts.listWatchedPages,
    addWatchedPage: accounts.addWatchedPage,
    removeWatchedPage: accounts.removeWatchedPage,
    setPageReader: accounts.setPageReader,
    listMyMeetings: accounts.listMyMeetings,
    disconnectNotion: accounts.disconnectNotion,
    listMembers: accounts.listMembers,
    removeMember: accounts.removeMember,
    setMemberRole: accounts.setMemberRole,
    leave: accounts.leave,
    listInvites: accounts.listInvites,
    createInvite: accounts.createInvite,
    revokeInvite: accounts.revokeInvite,
    deletionPreview: accounts.deletionPreview,
    deleteAccount: accounts.deleteAccount,
    cancelDeletion: accounts.cancelDeletion,
    deleteAccountNow: accounts.deleteAccountNow,
  };
}
