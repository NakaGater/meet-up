/**
 * Application layer: every use case of the system, depending only on ports.
 *
 * Second audit (docs/security.html, 第2回監査), the parts that live here:
 *  - N2 writers. Every write to a meeting is an optimistic commit (`tryTransact`). There are two kinds of
 *    writer. Everything done on behalf of a key holder (`'human'`: ops, ingest, end, clearing the
 *    history) gets 5 attempts and is rate limited per meeting: at most `maxOpsPerSecond` such
 *    commits per 1-second window (`Meeting.opWindowStart` / `opWindowCount`, written in the very commit
 *    they count, so the limit cannot be raced), beyond that `rate_limited` (429, `Retry-After`). It also
 *    respects the AI apply lease: while `Meeting.aiLockUntil` lies in the future it waits (up to
 *    LEASE_WAIT_MS) and then gives up with `busy` (503, `Retry-After`).
 *    The system itself (`'ai'`: the tick, the board link stored at detection, and the rotation of the
 *    key, which is how access is revoked and must always get through) is not rate limited,
 *    ignores the lease and retries a lost commit up to `3 * maxOpsPerSecond + 5` times, pausing at most
 *    `250 / (maxOpsPerSecond + 5)` ms (jittered) in between. Each lost attempt costs the key holders one
 *    of their rate-limited commits, and at most three windows touch a span of 2 s: as long as one attempt
 *    (read, write, pause) takes under about 30 ms, they cannot make the tick lose them all. Should it
 *    lose anyway, nothing breaks: the tick fails, its successor tries again, calls stay counted.
 *    The tick takes the lease right before it stores an AI result or the end of the meeting, so that
 *    this one expensive commit (it re-reads the board and applies the result) runs uncontended, and
 *    clears it in that very commit; a lease left behind by a crashed tick expires after AI_LOCK_MS.
 *  - N2 budget. An LLM call is counted BEFORE it is made (`reserveCall`); a reservation that cannot be
 *    stored means no call. Nothing after the call touches the counter, so a lost commit can neither hide a
 *    call nor count one twice. (A crash between reservation and call counts a call that was not made: the
 *    budget errs on the side of the owner's money.)
 *  - N6 history. A commit that only moves a card or toggles a stamp stores no replay event; nor does any
 *    commit once `maxEventsPerMeeting` events are stored, or whose event would exceed MAX_EVENT_BYTES (which
 *    marks the history as truncated for good, until it is cleared).
 */
import { accessFor, hashKey, safeEqual } from '../core/auth.js';
import { applyAiResult, applyHumanOp } from '../core/board.js';
import type { BoardState } from '../core/board.js';
import { stripInvisible } from '../core/text.js';
import { parseNotionPageId, parseWebhook, verifySignature } from '../core/notion.js';
import { resultsBlocks } from '../core/results.js';
import { OAuthExchangeError, oauthErrorCode } from '../core/oauth.js';
import { DEFAULT_ORG_ID, isOrgId, OrgNotConnectedError } from '../core/org.js';
import { legacySlackSourceKey, parseSlackEvent, slackSourceKey, verifySlackSignature } from '../core/slack.js';
import type {
  Broadcaster,
  Clock,
  ConfigStore,
  SystemConfigStore,
  Connection,
  ConnectionRepository,
  IdGenerator,
  Logger,
  MeetingRepository,
  NotionGateway,
  NotionGrant,
  NotionOAuthClient,
  OrgConnections,
  OrgTokenStore,
  ConnectionProvider,
  SlackGateway,
  Summarizer,
  TickScheduler,
} from '../core/ports.js';
import { CONNECTION_PROVIDERS } from '../core/ports.js';
import {
  chainRecovery,
  currentSegments,
  diffTranscript,
  lifecycleDecision,
  shouldSummarize,
  summarizeRetryDue,
  takeBatch,
  tickClaim,
  takeContext,
} from '../core/transcript.js';
import type { LifecycleArgs } from '../core/transcript.js';
import type {
  AiResult,
  ApplyOutcome,
  BoardEvent,
  BoardItem,
  BoardSnapshot,
  DetectedHuddle,
  DetectedMeetingBlock,
  HumanOp,
  Meeting,
  MeetingSource,
  ServerMessage,
  SourceTranscript,
  TranscriptSegment,
} from '../core/types.js';
import { toEvent, toPatch, toSnapshot } from '../core/wire.js';
import type { ViewFlags } from '../core/wire.js';
import type { BoardPatch } from '../core/types.js';
import {
  AI_LOCK_MS,
  DELETED_SOURCE_PREFIX,
  EVENTS_PAGE_BYTES,
  EVENTS_PAGE_SIZE,
  EVENTS_READ_CHUNK,
  LEASE_POLL_MS,
  LEASE_WAIT_MS,
  MAX_EVENT_BYTES,
  OP_WINDOW_MS,
  PUSH_COUNT_PREFIX,
  PUSH_COUNT_TTL_SECONDS,
  WEBHOOK_FUTURE_SECONDS,
  HANDSHAKE_WINDOW_SECONDS,
  WEBHOOK_KEYS,
  ID_FORMAT,
  LINK_CONFIRM_SECONDS,
  LINK_RETRY_SECONDS,
  RESULTS_RESYNC_SECONDS,
  RESULTS_RETRY_SECONDS,
  MAX_CALLOUT_BLOCKS,
  MAX_COMMIT_ATTEMPTS,
  MAX_FINAL_SUMMARIZE_CALLS,
  MAX_MEETINGS_PER_TOKEN_PER_DAY,
  MAX_PUSH_TOKENS,
  MAX_SEGMENTS_PER_INGEST,
  MAX_SEGMENT_TEXT,
  MAX_SOURCE_ID,
  MAX_SPEAKER,
  MAX_TITLE,
  MAX_TOKEN_LABEL,
  MAX_UNAUTHENTICATED_MESSAGES,
  MIN_ADMIN_KEY_LENGTH,
  PRESENCE_MIN_INTERVAL_MS,
  PRESENCE_TRACKED_CONNECTIONS,
  PUSH_TOKEN_PREFIX,
  PUSH_USAGE_PREFIX,
  ROTATE_MIN_INTERVAL_SECONDS,
  SLACK_DELETED_SECONDS,
  SLACK_HUDDLE_TITLE,
  SLACK_SEEN_PREFIX,
  SLACK_SEEN_SECONDS,
  SWEEP_LIMIT,
  TRANSCRIPT_MAX_PAGE_SIZE,
  TRANSCRIPT_PAGE_CHARS,
  TRANSCRIPT_PAGE_SIZE,
  SWEEP_PURGES,
  WS_FRAME_BUDGET,
  WS_FRAME_WINDOW_MS,
  WS_MALFORMED_WEIGHT,
  WEBHOOK_REPLAY_SECONDS,
  WEBHOOK_SEEN_PREFIX,
  CONNECTED_PATH,
  CONNECT_FAILED_PATH,
  MAX_WATCHED_PAGES,
  NEW_ORG_PREFIX,
  NOTION_OAUTH_CALLBACK_PATH,
  NOTION_ORG_PREFIX,
  OAUTH_STATE_PREFIX,
  OAUTH_STATE_SECONDS,
  OAUTH_USED_PREFIX,
  ORG_WORKSPACE_KEY,
  SWEEP_ORG_CURSOR_KEY,
  SWEEP_WATCH_ORGS,
  SWEEP_WATCH_READS,
  SWEEP_WATCH_READS_PER_ORG,
  WATCHERS_PREFIX,
  WATCH_CURSOR_KEY,
  WATCH_PREFIX,
} from './config.js';
import type { AppConfig, WebhookSubscription } from './config.js';
import { AppError } from './errors.js';
import { displayName, parseClientMessage, RelayLimiter } from './ws.js';
import type { ParsedFrame } from './ws.js';

export interface Deps {
  meetings: MeetingRepository;
  connections: ConnectionRepository;
  broadcaster: Broadcaster;
  scheduler: TickScheduler;
  /** The Notion and Slack workspaces, per org: every call for a meeting goes to its org's, and to no other. */
  orgConnections: OrgConnections;
  /** Where the access tokens of the orgs' connections are kept (see `App.storeConnection`). */
  orgTokens: OrgTokenStore;
  /**
   * The deployment's public Notion connection (see `App.startNotionInstall`). Absent = customers cannot
   * connect a workspace: the install routes do not exist.
   */
  notionOAuth?: NotionOAuthClient;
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

export type IngestSegment = SourceTranscript['segments'][number];
export type OpOutcome = ApplyOutcome | { ok: true; summary: true };
export type WebhookResult = 'verification' | 'page_changed' | 'ignore';
/** What the Slack events route answers: the challenge of a URL verification, or what became of the event. */
export type SlackEventResult = { challenge: string } | { result: 'huddle' | 'ignore' };

/** What Notion sent the browser back with (the query of the callback), and the state cookie the browser presented. */
export interface NotionInstallCallback {
  state?: string | undefined;
  cookieState?: string | undefined;
  code?: string | undefined;
  /** Set by Notion instead of `code` when the user did not authorise (e.g. `access_denied`). */
  error?: string | undefined;
}

export interface App {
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
   *    receives the events of every workspace that installed it. The event names its workspace
   *    (`workspace_id`): a workspace an org connected (`completeNotionInstall`) makes it that org's (its
   *    page is read with that org's connection and its meetings are created in that org); any other
   *    workspace, none, or the deployment's own (`AppConfig.notionWorkspaceId`) makes it nobody's, ignored
   *    before anything is stored or sent anywhere. This URL does not exist (`not_found`) while the public
   *    connection is not configured.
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
   * Stores the access token of an org's connection to Notion or Slack, replacing the one it had; from
   * then on what is done for the org's meetings is done with it (in this container at once, in the others
   * within the time a connection is remembered). NOT a route: there is no credential to check here, so
   * whoever calls it (the OAuth callback of a later stage) must have established that the token was
   * issued to this org. Throws `invalid` for a value that is not an org id, an unknown provider or a
   * token that is not 1..MAX_CONNECTION_TOKEN_LENGTH printable ASCII characters without a space, and
   * `forbidden` for the default org (its tokens are the deployment's own secrets and are not kept here).
   * The token is never logged.
   */
  storeConnection(orgId: string, provider: string, token: string): Promise<void>;
  /** Removes an org's connection (idempotent). Same rules, and as little a route, as `storeConnection`. */
  removeConnection(orgId: string, provider: string): Promise<void>;

  /**
   * Begins the install of the public Notion connection (`GET /oauth/notion/start`): makes a random
   * `state`, remembers its hash as issued for OAUTH_STATE_SECONDS, and returns Notion's authorize URL
   * carrying it. The caller hands `state` to the browser as a cookie and to nobody else. `not_found`
   * while the public connection is not configured.
   */
  startNotionInstall(): Promise<{ url: string; state: string }>;
  /**
   * Completes it (`GET /oauth/notion/callback`). `not_found` while the public connection is not
   * configured. Otherwise it never throws for what the browser brought: it returns the page of the site
   * to send the browser to, and `orgId` only when a workspace was connected. The steps, each refusing
   * (one log line with the reason, nothing else changed) before the next is taken:
   *  1. `state` must be the one in the browser's cookie (compared in constant time), must have been
   *     issued here less than OAUTH_STATE_SECONDS ago, and must not have been used: it is marked as used
   *     atomically, whatever follows. So a callback forged for another browser, a replayed one and a late
   *     one are all refused before Notion is called.
   *  2. Notion must have sent a code (not an error), and must exchange it for a token and a workspace.
   *  3. The workspace must not be the deployment's own (`AppConfig.notionWorkspaceId`).
   *  4. The org of the workspace: the one it is mapped to, else a new org (a random id that begins with
   *     NEW_ORG_PREFIX) that it is mapped to from now on. The access token replaces the org's connection;
   *     a refresh token, when Notion sent one, is stored as a token of its own kind (`notion-refresh`).
   * Whoever can authorise the connection for a workspace therefore replaces that workspace's
   * connection: there is no org administration before sign-in exists (stage 4).
   * No token, code or state is ever logged or put into the returned URL.
   */
  completeNotionInstall(callback: NotionInstallCallback): Promise<{ orgId?: string; redirectUrl: string }>;
  /**
   * Ends an org's Notion connection: its workspace maps to no org any more (events of the workspace are
   * nobody's), its watched pages and its tokens are removed. Its meetings stay; a live one can no longer
   * read its source and ends like any meeting whose source is unreachable. Idempotent. NOT a route (see
   * `storeConnection`); `invalid` / `forbidden` as there. A workspace that is connected again afterwards
   * becomes a NEW org.
   */
  disconnectNotion(orgId: string): Promise<void>;
  /**
   * The watched pages of an org: the Notion pages the sweep reads for it (an OAuth connection cannot ask
   * Notion for the workspace's recent meeting notes). `page` is a page id or a Notion URL. NOT routes
   * (there is no sign-in yet to authorise them with). `invalid` for a value that is not an org id or not
   * a page, `forbidden` for the default org, `not_found` (adding) for an org without a Notion workspace,
   * `full` beyond MAX_WATCHED_PAGES. Adding a watched page again and removing one that is not watched
   * change nothing. Each returns the org's watched pages afterwards (dashed lower-case ids, sorted).
   */
  addWatchedPage(orgId: string, page: string): Promise<{ pages: string[] }>;
  removeWatchedPage(orgId: string, page: string): Promise<{ pages: string[] }>;
  listWatchedPages(orgId: string): Promise<{ pages: string[] }>;
}

/** The state of one webhook subscription's set-up (see `App.setupInfo`). `connection`: that of the public connection's subscription, only where it is configured. */
export interface WebhookSetup {
  webhookPathConfigured: boolean;
  verificationTokenStored: boolean;
  verificationToken?: string;
}

/** Longest access token of a connection (AWS KMS encrypts at most 4096 bytes directly; a token is far shorter). */
export const MAX_CONNECTION_TOKEN_LENGTH = 2048;
/** Printable ASCII without the space: one character is one byte, and nothing a header could be split with. */
const CONNECTION_TOKEN = /^[\x21-\x7e]+$/;
/** Whether `value` may be stored as a token (see `App.storeConnection`). */
function isConnectionToken(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_CONNECTION_TOKEN_LENGTH && CONNECTION_TOKEN.test(value);
}

/** What one optimistic write wants to store. */
interface Change {
  set: Partial<Meeting>;
  items: BoardItem[];
  /** Whether client-visible meeting-level fields change. */
  meetingChanged: boolean;
  /** Who caused it (stored with the replay event): 'AI' or the editor's display name. */
  by: string;
  /** Ids of items to delete for real (purged tombstones). */
  removed?: string[];
  /** False for a change that is not part of the replay (layout, stamps, clearing the history). Default true. */
  replay?: boolean;
  /** True for a key holder's change (third audit, R3: the replay event says `actor: 'human'`). Default: the system's. */
  human?: boolean;
}

/** Who writes: the tick (`'ai'`) or anything done on behalf of a person. See the file header (N2). */
type Writer = 'human' | 'ai';

/** Ops that change neither content nor structure: they are broadcast, but not part of the replay (N6). */
const LAYOUT_OPS: readonly string[] = ['move', 'unpin', 'react'];

/** Author of everything that no human did (see `displayName`: no human can carry this name). */
const AI = 'AI';

interface PushTokenRecord {
  hash: string;
  label: string;
  createdAt: string;
}

/** Only the kind of failure is logged: messages may quote keys, tokens or meeting content. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

interface Step<T> {
  value: T;
  /** Absent = nothing to store. */
  change?: Change;
}

function boardOf(meeting: Meeting, items: BoardItem[]): BoardState {
  return {
    items,
    itemCounter: meeting.itemCounter,
    summary: meeting.summary,
    summaryLocked: meeting.summaryLocked,
    nextUp: meeting.nextUp,
  };
}

function isShortString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max;
}

function isIngestSegment(value: unknown): value is IngestSegment {
  const { sourceId, speaker, text } = (value ?? {}) as Record<string, unknown>;
  return (
    isShortString(sourceId, MAX_SOURCE_ID) &&
    sourceId !== '' &&
    isShortString(speaker, MAX_SPEAKER) &&
    isShortString(text, MAX_SEGMENT_TEXT)
  );
}

export function createApp(deps: Deps, config: AppConfig): App {
  const { meetings, connections, broadcaster, scheduler, orgConnections, orgTokens, summarizer, clock, ids, log } = deps;
  /** The tick's commit attempts and the longest pause between two of them (see the file header, N2). */
  const aiAttempts = 3 * config.maxOpsPerSecond + 5;
  const aiBackoffMs = 250 / (config.maxOpsPerSecond + 5);
  if (config.adminKey !== '' && config.adminKey.length < MIN_ADMIN_KEY_LENGTH) {
    // Stryker disable next-line StringLiteral: prose
    throw new Error(`the admin key must have at least ${MIN_ADMIN_KEY_LENGTH} characters`);
  }

  /** What a log line says of a meeting: its id and its org, nothing of its content. */
  const ref = (meeting: Pick<Meeting, 'id' | 'orgId'>): { meetingId: string; orgId: string } => ({ meetingId: meeting.id, orgId: meeting.orgId });
  /**
   * What is kept per customer (push tokens and their counters, deliveries seen, marks of deleted sources)
   * is kept in the org's own key space; `deps.config` itself is for what belongs to the deployment.
   * Until organisations sign in, there is one: the admin key, the push tokens and the configured Slack
   * workspace all act for `DEFAULT_ORG_ID`.
   */
  const orgConfig = (orgId: string): ConfigStore => deps.config.forOrg(orgId);
  const defaultOrgConfig = orgConfig(DEFAULT_ORG_ID);
  /**
   * The workspace of ONE org: whatever is read from or written to Notion or Slack for a meeting goes
   * through its org's connection. An org without one fails the call (`OrgNotConnectedError`), exactly as
   * a call without a token fails; every caller already copes with a source that cannot be reached.
   */
  /** The provider of a connection that may be stored or removed for `orgId` (see `App.storeConnection`). */
  function connectionOf(orgId: string, provider: string): ConnectionProvider {
    const known = CONNECTION_PROVIDERS.find((name) => name === provider);
    if (!isOrgId(orgId) || known === undefined) throw new AppError('invalid');
    if (orgId === DEFAULT_ORG_ID) throw new AppError('forbidden');
    return known;
  }
  async function notionOf(orgId: string): Promise<NotionGateway> {
    const gateway = await orgConnections.notionFor(orgId);
    if (gateway === undefined) throw new OrgNotConnectedError();
    return gateway;
  }
  async function slackOf(orgId: string): Promise<SlackGateway> {
    const gateway = await orgConnections.slackFor(orgId);
    if (gateway === undefined) throw new OrgNotConnectedError();
    return gateway;
  }

  /** The public Notion connection (undefined = off), and where Notion sends the browser back to. */
  const oauth = deps.notionOAuth;
  const redirectUri = (config.apiBaseUrl || config.publicBaseUrl) + NOTION_OAUTH_CALLBACK_PATH;

  const boardUrl = (meetingId: string, key: string): string => `${config.publicBaseUrl}/#/m/${meetingId}/${key}`;
  const nowMs = (): number => Date.parse(clock.now());
  const presenceLimiter = new RelayLimiter(PRESENCE_MIN_INTERVAL_MS, PRESENCE_TRACKED_CONNECTIONS);

  const aiPausedOf = (meeting: Meeting): BoardSnapshot['meeting']['aiPaused'] =>
    meeting.llmCalls >= config.maxLlmCallsPerMeeting ? 'budget' : '';
  const isTruncated = (meeting: Meeting): boolean => meeting.eventCount >= config.maxEventsPerMeeting;
  const flagsOf = (meeting: Meeting): ViewFlags => ({ aiPaused: aiPausedOf(meeting), historyTruncated: isTruncated(meeting) });
  /** Whether a tick holds the board right now (an unset or unreadable lease never does). */
  const leaseActive = (meeting: Meeting): boolean => Date.parse(meeting.aiLockUntil) > nowMs();
  /** Seconds since ISO time `iso` (NaN, which is neither smaller nor larger than anything, for '' and whatever is not a time). */
  const secondsSince = (iso: string): number => (nowMs() - Date.parse(iso)) / 1000;
  /** Fourth audit, S3: whether a write of the link at the source may still be under way (nobody else writes it then). */
  const linkBusy = (meeting: Meeting): boolean => secondsSince(meeting.rotatedAt) < ROTATE_MIN_INTERVAL_SECONDS;
  /**
   * Whether an ENDED meeting still has ticks, to settle its link (a live one always has them): only for a
   * link that was posted (people hold it) and for LINK_RETRY_SECONDS since it became owed (never, when
   * nothing is owed: see `secondsSince`).
   */
  const linkOwed = (meeting: Meeting): boolean =>
    meeting.calloutBlockIds.length > 0 && secondsSince(meeting.linkPendingSince) < LINK_RETRY_SECONDS;

  /**
   * Results at the source (results.ts). `writesResults`: whether the meeting is one whose results are
   * written into its page at all (a Notion meeting whose page is known, and the switch is on).
   * `resultsOwed`: whether the tick still has them to write: they became owed less than
   * RESULTS_RETRY_SECONDS ago (never, when nothing is owed: see `secondsSince`), and the switch is on.
   */
  const writesResults = (meeting: Meeting): boolean =>
    config.notionResultsEnabled && meeting.source.type === 'notion' && meeting.source.pageId !== '';
  const resultsOwed = (meeting: Meeting): boolean =>
    config.notionResultsEnabled && secondsSince(meeting.resultsPendingSince) < RESULTS_RETRY_SECONDS;

  /** Sends to each connection; one that is gone is forgotten, a failing send is logged and skipped. */
  async function deliver(targets: Connection[], message: ServerMessage): Promise<void> {
    await Promise.all(
      targets.map(async ({ connectionId }) => {
        try {
          if (!(await broadcaster.send(connectionId, message))) await connections.removeConnection(connectionId);
        } catch (error) {
          // Stryker disable next-line StringLiteral: log text
          log.warn('send failed', { connectionId, error: errorName(error) });
        }
      }),
    );
  }

  /** Force-closes a connection; a failure is logged and otherwise ignored. */
  async function close(connectionId: string): Promise<void> {
    try {
      await broadcaster.close(connectionId);
    } catch (error) {
      // Stryker disable next-line StringLiteral: log text
      log.warn('closing a connection failed', { connectionId, error: errorName(error) });
    }
  }

  /** Forgets and closes the given connections. */
  async function drop(targets: Connection[]): Promise<void> {
    for (const { connectionId } of targets) {
      await connections.removeConnection(connectionId);
      await close(connectionId);
    }
  }

  /**
   * What a commit of `change` on top of `current` stores and tells the clients. A client-visible
   * change bumps `revision`; whether it also stores a replay event is decided here (N6).
   */
  function prepare(current: Meeting, change: Change, now: string): { next: Meeting; patch: BoardPatch; event?: BoardEvent; visible: boolean } {
    const merged: Meeting = { ...current, ...change.set, writeCount: current.writeCount + 1, updatedAt: now };
    const removed = change.removed ?? [];
    // Running out of LLM budget is something the clients must learn about.
    const pausedChanged = aiPausedOf(merged) !== aiPausedOf(current);
    const visible = change.meetingChanged || pausedChanged || change.items.length > 0 || removed.length > 0;
    const build = (eventCount: number): { next: Meeting; patch: BoardPatch } => {
      const next: Meeting = { ...merged, eventCount, revision: current.revision + (visible ? 1 : 0) };
      // So is a history that stops (or starts again) being complete.
      const meetingChanged = change.meetingChanged || pausedChanged || isTruncated(next) !== isTruncated(current);
      return { next, patch: toPatch(next, change.items, meetingChanged, flagsOf(next), removed) };
    };
    if (!visible || change.replay === false || isTruncated(merged)) return { ...build(merged.eventCount), visible };
    const recorded = build(merged.eventCount + 1);
    const event: BoardEvent = { ...toEvent(recorded.patch, change.by, now), actor: change.human ? 'human' : 'ai' };
    if (Buffer.byteLength(JSON.stringify(event)) <= MAX_EVENT_BYTES) return { ...recorded, event, visible };
    // Stryker disable next-line StringLiteral: log text
    log.warn('replay event too large, history truncated', { ...ref(current), revision: recorded.next.revision });
    return { ...build(config.maxEventsPerMeeting), visible };
  }

  /**
   * The rate limit of key holders' writes (N2): the window fields after one more write at `now`.
   * Throws `rate_limited` when the meeting's current 1-second window is used up.
   */
  function countWrite(current: Meeting, now: string): Pick<Meeting, 'opWindowStart' | 'opWindowCount'> {
    // An unset (or unreadable) window start is never current.
    const open = Date.parse(now) - Date.parse(current.opWindowStart) < OP_WINDOW_MS;
    const count = open ? current.opWindowCount : 0;
    if (count >= config.maxOpsPerSecond) throw new AppError('rate_limited');
    return { opWindowStart: open ? current.opWindowStart : now, opWindowCount: count + 1 };
  }

  /**
   * Optimistic read-modify-write of a meeting: `step` sees the fresh meeting and
   * says what to store; on a lost race it is replayed on the newer state.
   * Only for client-visible changes it bumps `revision`, stores a replay event (see `prepare`) and
   * broadcasts a patch to the meeting's (authenticated) connections.
   * Resolves undefined when the meeting does not exist. `writer`: see the file header (N2).
   */
  async function tryTransact<T>(
    meetingId: string,
    step: (meeting: Meeting) => Promise<Step<T>>,
    writer: Writer,
  ): Promise<{ value: T; meeting: Meeting } | undefined> {
    // (Whoever is not the AI is treated as a person: limited and made to wait.)
    const ai = writer === 'ai';
    const attempts = ai ? aiAttempts : MAX_COMMIT_ATTEMPTS;
    let waitedMs = 0;
    let attempt = 0;
    while (attempt < attempts) {
      const current = await meetings.getMeeting(meetingId);
      if (!current) return undefined;
      if (!ai && leaseActive(current)) {
        // The AI is about to store its result: stand back for a moment instead of racing it.
        if (waitedMs >= LEASE_WAIT_MS) break;
        await deps.sleep(LEASE_POLL_MS);
        waitedMs += LEASE_POLL_MS;
        continue;
      }
      const { value, change: wanted } = await step(current);
      if (!wanted) return { value, meeting: current };
      const now = clock.now();
      const change = ai ? wanted : { ...wanted, set: { ...wanted.set, ...countWrite(current, now) } };
      const { next, patch, event, visible } = prepare(current, change, now);
      if (await meetings.commit(next, current.writeCount, change.items, event, change.removed)) {
        if (visible) await deliver(await connections.listConnections(meetingId), patch);
        return { value, meeting: next };
      }
      attempt += 1;
      if (ai) await deps.sleep(Math.ceil(aiBackoffMs * (0.5 + deps.random() / 2)));
    }
    throw new AppError('busy');
  }

  /** `tryTransact` for callers that need the meeting to exist. */
  async function transact<T>(
    meetingId: string,
    step: (meeting: Meeting) => Promise<Step<T>>,
    // Stryker disable next-line StringLiteral: equivalent, every writer but 'ai' is treated as a person
    writer: Writer = 'human',
  ): Promise<{ value: T; meeting: Meeting }> {
    const done = await tryTransact(meetingId, step, writer);
    if (!done) throw new AppError('not_found');
    return done;
  }

  /** A step that stores nothing and has nothing to say (reads as "no" where a boolean is expected). */
  // Stryker disable next-line ObjectLiteral: equivalent, an absent `value` is undefined just the same
  const UNCHANGED: Step<undefined> = { value: undefined };

  /** A bookkeeping-only change (nothing a client sees). */
  const quietly = (set: Partial<Meeting>): Change => ({ set, items: [], meetingChanged: false, by: AI });

  /** The stored meeting; ids that we never hand out are not even looked up. */
  async function findMeeting(meetingId: string): Promise<Meeting | undefined> {
    return ID_FORMAT.test(meetingId) ? meetings.getMeeting(meetingId) : undefined;
  }

  /** Unknown meeting and wrong key are indistinguishable on purpose. */
  async function authorize(meetingId: string, key: string | undefined): Promise<Meeting> {
    const meeting = await findMeeting(meetingId);
    if (!meeting || accessFor(meeting, key) === 'none') throw new AppError('not_found');
    return meeting;
  }

  function isAdmin(credential: string | undefined): boolean {
    return config.adminKey !== '' && credential !== undefined && safeEqual(credential, config.adminKey);
  }

  function requireAdmin(adminKey: string | undefined): void {
    if (!isAdmin(adminKey)) throw new AppError('unauthorized');
  }

  /**
   * For revocation / erasure: the meeting when `credential` is its key or the admin key. For the
   * admin an unknown meeting is undefined; for anyone else it is `not_found`, like a wrong key.
   */
  async function authorizeOwner(meetingId: string, credential: string | undefined): Promise<Meeting | undefined> {
    const meeting = await findMeeting(meetingId);
    const allowed = isAdmin(credential) || (meeting !== undefined && accessFor(meeting, credential) === 'edit');
    if (!allowed) throw new AppError('not_found');
    return meeting;
  }

  /** Id of the push token that `credential` is, if it is one. A token reads `<id>.<secret>`. */
  async function pushTokenId(credential: string | undefined): Promise<string | undefined> {
    if (credential === undefined) return undefined;
    const id = credential.split('.')[0] as string;
    const raw = ID_FORMAT.test(id) ? await defaultOrgConfig.get(PUSH_TOKEN_PREFIX + id) : undefined;
    if (raw === undefined) return undefined;
    return safeEqual(hashKey(credential), (JSON.parse(raw) as PushTokenRecord).hash) ? id : undefined;
  }

  /**
   * Counts one meeting against the token's quota for the current UTC day (`rate_limited` when used up).
   * Second audit, N10b: count-then-check on an atomic counter (`pushcount:<id>:<day>`, which expires by
   * itself), so simultaneous uses cannot slip under the quota. Decision: counter and last-use time
   * live in their own entries, never in the token's, so that a use racing with the token's deletion
   * cannot write the revoked token back.
   */
  async function usePushToken(id: string): Promise<void> {
    const now = clock.now();
    const count = await defaultOrgConfig.increment(`${PUSH_COUNT_PREFIX}${id}:${now.slice(0, 10)}`, PUSH_COUNT_TTL_SECONDS);
    if (count > MAX_MEETINGS_PER_TOKEN_PER_DAY) throw new AppError('rate_limited');
    await defaultOrgConfig.set(PUSH_USAGE_PREFIX + id, now);
  }

  /**
   * When a push token was last used, from its `pushuse:` entry ('' = never). Before the second audit
   * the entry was a JSON record `{day, count, lastUsedAt}`; such an entry is still understood.
   */
  function lastUseOf(entry: string | undefined): string {
    if (entry === undefined) return '';
    return entry.startsWith('{') ? String((JSON.parse(entry) as { lastUsedAt?: unknown }).lastUsedAt) : entry;
  }

  /**
   * `postLink` posts the board link where the participants of the source will find it, and returns what
   * it posted it as (kept for rewriting / removing it later). Absent for a meeting without a source.
   */
  async function createMeeting(
    orgId: string,
    source: MeetingSource,
    title: string,
    sourceKey: string | undefined,
    postLink?: (url: string) => Promise<string[]>,
  ): Promise<CreatedMeeting | undefined> {
    const meetingId = ids.randomId();
    const key = ids.randomId();
    const now = clock.now();
    const meeting: Meeting = {
      id: meetingId,
      orgId,
      title: title.slice(0, MAX_TITLE),
      status: 'live',
      source,
      editKeyHash: hashKey(key),
      summary: '',
      summaryLocked: false,
      nextUp: '',
      llmCalls: 0,
      calloutBlockIds: [],
      revision: 0,
      writeCount: 0,
      summarizedSeq: 0,
      lastSeq: 0,
      itemCounter: 0,
      createdAt: now,
      updatedAt: now,
      lastTranscriptAt: now,
      lastSummarizedAt: '',
      endedAt: '',
      tickSeq: 0,
      tickClaimedAt: '',
      endRequested: false,
      summarizeFailures: 0,
      lastSummarizeAttemptAt: '',
      sourceEndedAt: '',
      aiLockUntil: '',
      opWindowStart: '',
      opWindowCount: 0,
      eventCount: 0,
      historyClearedAt: '',
      // Fourth audit, S4: nobody is handed the link of a huddle's board but the huddle thread. Until it
      // is posted there it is owed, and the tick posts it should this call not get that far.
      linkPendingSince: source.type === 'slack' ? now : '',
      // This call is the first writer of the link (see `confirmLink`).
      rotatedAt: postLink ? now : '',
      transcriptFileId: '',
      threadSearchedTs: '',
      resultBlockIds: [],
      resultsPendingSince: '',
    };
    if (!(await meetings.createMeeting(meeting, sourceKey))) return undefined;
    const created: CreatedMeeting = { meetingId, url: boardUrl(meetingId, key) };
    // The start of the meeting's one tick chain. S4: before the link is posted, so that the chain runs
    // whatever becomes of that call (and of this function while it waits for it).
    await scheduler.scheduleTick(meetingId, 0, meeting.tickSeq);
    if (postLink) {
      try {
        // Remembered so that the link can be rewritten on rotation and removed on deletion.
        // (Posting the first link is no rotation: once it is done, the key can be rotated at once.)
        await confirmLink(meetingId, now, meeting.editKeyHash, await postLink(created.url), { rotatedAt: '' });
      } catch (error) {
        // Stryker disable next-line StringLiteral: log text
        log.warn('posting the board link failed', { ...ref(meeting), error: errorName(error) });
      }
    }
    return created;
  }

  /**
   * Fourth audit, S3 / S4: the one way a written link becomes the meeting's. `stamp` is the
   * `Meeting.rotatedAt` the writer stored before it wrote, `keyHash` the key hash the meeting had then.
   * The write counts only if nobody else began to write since (`rotatedAt` is still the stamp), the key
   * was not replaced meanwhile, and the writer is within LINK_CONFIRM_SECONDS of its stamp, i.e. certainly
   * alone (see ROTATE_MIN_INTERVAL_SECONDS): then `calloutBlockIds`, `set` and "nothing is owed" are
   * stored, and it resolves true. Otherwise the link stays (or becomes) owed and the tick settles it;
   * what was posted is still remembered, so that it is rewritten later and not posted a second time.
   */
  async function confirmLink(meetingId: string, stamp: string, keyHash: string, calloutBlockIds: string[], set: Partial<Meeting> = {}): Promise<boolean> {
    const done = await tryTransact<boolean>(
      meetingId,
      async (current) => {
        const mine = current.rotatedAt === stamp && current.editKeyHash === keyHash && secondsSince(stamp) < LINK_CONFIRM_SECONDS;
        if (mine) return { value: true, change: quietly({ ...set, calloutBlockIds, linkPendingSince: '' }) };
        return { value: false, change: quietly({ calloutBlockIds, linkPendingSince: current.linkPendingSince || clock.now() }) };
      },
      'ai',
    );
    return done?.value === true;
  }

  /**
   * Writes `url` where the meeting's link is at its source: rewrites what was posted, or (a huddle
   * whose link was never posted) posts it. Returns what it is posted as. Not for a meeting without a source.
   */
  async function writeLink(meeting: Meeting, url: string): Promise<string[]> {
    const { source, calloutBlockIds } = meeting;
    if (source.type !== 'slack') {
      await (await notionOf(meeting.orgId)).updateBoardLink(calloutBlockIds, url, config.notionEmbedEnabled);
      return calloutBlockIds;
    }
    const [replyTs] = calloutBlockIds;
    const slack = await slackOf(meeting.orgId);
    if (replyTs === undefined) return [await slack.postBoardLink(source, url)];
    await slack.updateBoardLink(source.channelId, replyTs, url);
    return calloutBlockIds;
  }

  /**
   * The tick's part of S3 / S4: settles an owed link, unless another write of it may still be under way.
   * It becomes the writer (`rotatedAt`), writes a link with a NEW key to the source (only the hash of the
   * current key is stored: its link cannot be written again) and then, in `confirmLink`, makes that key
   * the meeting's; everyone connected has to come back with it. A write that fails changes nothing: the
   * current key stays valid and the next tick after ROTATE_MIN_INTERVAL_SECONDS tries again.
   */
  async function settleLink(meetingId: string): Promise<void> {
    const stamp = clock.now();
    const { value: claimed, meeting: current } = await transact<true | undefined>(
      meetingId,
      async (fresh) => (fresh.linkPendingSince !== '' && !linkBusy(fresh) ? { value: true, change: quietly({ rotatedAt: stamp }) } : UNCHANGED),
      'ai',
    );
    if (!claimed) return;
    const key = ids.randomId();
    let posted: string[];
    try {
      posted = await writeLink(current, boardUrl(meetingId, key));
    } catch (error) {
      // Stryker disable next-line StringLiteral: log text
      log.warn('settling the board link failed', { ...ref(current), error: errorName(error) });
      return;
    }
    if (!(await confirmLink(meetingId, stamp, current.editKeyHash, posted, { editKeyHash: hashKey(key) }))) return;
    await drop(await connections.listConnections(meetingId));
    // Stryker disable next-line StringLiteral: log text
    log.info('board link settled with a new key', ref(current));
  }

  /**
   * Writes the results section of an ended meeting into its Notion page, in place of the one written
   * before, if it is owed. A failure changes nothing and fails nothing: it is logged (no content), the
   * section stays owed and a later tick tries again. What was written is remembered whatever happened
   * meanwhile (the next write deletes exactly these blocks); the section stops being owed only when the
   * board is still the one that was written, so a change made during the write is written by the next tick.
   */
  async function settleResults(meetingId: string): Promise<void> {
    const meeting = await meetings.getMeeting(meetingId);
    if (!meeting || meeting.source.type !== 'notion' || !resultsOwed(meeting)) return;
    const blocks = resultsBlocks(meeting, await meetings.listItems(meetingId));
    let resultBlockIds: string[];
    try {
      resultBlockIds = await (await notionOf(meeting.orgId)).writeResults(meeting.source.pageId, meeting.resultBlockIds, blocks);
    } catch (error) {
      // Stryker disable next-line StringLiteral: log text
      log.warn('writing the results to the page failed', { ...ref(meeting), error: errorName(error) });
      return;
    }
    await tryTransact(
      meetingId,
      async (current) => ({
        value: undefined,
        change: quietly({ resultBlockIds, resultsPendingSince: current.revision === meeting.revision ? '' : current.resultsPendingSince }),
      }),
      'ai',
    );
  }

  /**
   * The key a Notion block is bound to its board by. The default org's is `notion:<block>`, as before
   * there were orgs. Every other org's names the org and begins differently (`org:<org>:notion:<block>`):
   * the same block id in two orgs is two keys, no org can bind (or find a board by) a key of another, and
   * no key of the default org can read as one of these.
   */
  const notionSourceKey = (orgId: string, blockId: string): string =>
    orgId === DEFAULT_ORG_ID ? `notion:${blockId}` : `org:${orgId}:notion:${blockId}`;
  /** The source key a meeting was bound to when it was detected (push meetings have none). */
  function boundSourceKey({ orgId, source }: Pick<Meeting, 'orgId' | 'source'>): string | undefined {
    if (source.type === 'notion') return notionSourceKey(orgId, source.blockId);
    return source.type === 'slack' ? slackSourceKey(source) : undefined;
  }

  async function createForBlock(orgId: string, block: DetectedMeetingBlock, title: string): Promise<CreatedMeeting | undefined> {
    const { pageId, blockId } = block;
    // A full-page meeting note is its own page: the link goes into it. Otherwise next to
    // the block, falling back to the top level of the page when the parent is unknown.
    const linkParentId = blockId === pageId ? blockId : block.parentId || pageId;
    return createMeeting(orgId, { type: 'notion', pageId, blockId }, title, notionSourceKey(orgId, blockId), async (url) =>
      (await (await notionOf(orgId)).postBoardLink(linkParentId, blockId, url, config.notionEmbedEnabled)).slice(0, MAX_CALLOUT_BLOCKS),
    );
  }

  function isWorthTracking(block: Pick<DetectedMeetingBlock, 'state' | 'lastActivityAt'>): boolean {
    if (block.state === 'in_progress') return true;
    const endedForMs = Date.parse(clock.now()) - Date.parse(block.lastActivityAt);
    return block.state === 'ended' && endedForMs <= config.recentlyEndedWindowSeconds * 1000;
  }

  /**
   * The meeting of a source detected for org `orgId` (`create` makes it), unless it has, or had, one or is
   * not worth one. `sourceKeys` are the keys the source may be known by: the one a new board is bound to,
   * and any older form of it under which a board or a deletion mark may still be stored.
   */
  async function ensureMeeting(
    orgId: string,
    found: Pick<DetectedMeetingBlock, 'state' | 'lastActivityAt'>,
    sourceKeys: string[],
    create: () => Promise<CreatedMeeting | undefined>,
  ): Promise<CreatedMeeting | undefined> {
    if (!isWorthTracking(found)) return undefined;
    for (const sourceKey of sourceKeys) {
      // (For the key a new board is bound to, this only saves a write: createMeeting refuses a bound source.)
      if ((await meetings.findMeetingIdBySource(sourceKey)) !== undefined) return undefined;
      // The board of this block / huddle was deleted: detection leaves it alone (only an admin brings a block's back).
      if ((await orgConfig(orgId).get(DELETED_SOURCE_PREFIX + sourceKey)) !== undefined) return undefined;
    }
    return create();
  }

  /** Whether one more board of org `orgId` may go live (see `AppConfig.maxLiveMeetingsPerOrg`): only that org's boards count. */
  async function hasRoomForOrg(orgId: string): Promise<boolean> {
    let live = 0;
    for (const meetingId of await meetings.listLiveMeetingIds()) {
      if ((await meetings.getMeeting(meetingId))?.orgId === orgId) live += 1;
    }
    return live < config.maxLiveMeetingsPerOrg;
  }

  /** The meeting of a Notion block detected for org `orgId`. */
  async function ensureBlock(orgId: string, block: DetectedMeetingBlock): Promise<CreatedMeeting | undefined> {
    return ensureMeeting(orgId, block, [notionSourceKey(orgId, block.blockId)], async () => {
      // The default org is the deployment's own: it has no cap, as before there were orgs.
      if (orgId !== DEFAULT_ORG_ID && !(await hasRoomForOrg(orgId))) {
        // Nothing is sent to Notion. A later event or sweep gets the meeting its board once there is room.
        // Stryker disable next-line StringLiteral: log text
        log.warn('too many live boards of the org: this meeting gets none for now', { orgId });
        return undefined;
      }
      return createForBlock(orgId, block, block.title);
    });
  }

  async function ensureMeetingForBlock(block: DetectedMeetingBlock): Promise<CreatedMeeting | undefined> {
    return ensureBlock(DEFAULT_ORG_ID, block);
  }

  /** Fourth audit, S7: whether one more huddle of the channel may get a board (see `AppConfig.maxLiveHuddles`). */
  async function hasRoomForHuddle(channelId: string): Promise<boolean> {
    let total = 0;
    let inChannel = 0;
    for (const meetingId of await meetings.listLiveMeetingIds()) {
      const source = (await meetings.getMeeting(meetingId))?.source;
      if (source?.type !== 'slack') continue;
      total += 1;
      if (source.channelId === channelId) inChannel += 1;
    }
    return total < config.maxLiveHuddles && inChannel < config.maxLiveHuddlesPerChannel;
  }

  async function ensureMeetingForHuddle(huddle: DetectedHuddle): Promise<CreatedMeeting | undefined> {
    const { teamId, channelId, messageTs } = huddle;
    // The boards and deletion marks of the configured workspace's huddles were stored without the workspace
    // in their key before it became part of it: a huddle that has one of those is left alone all the same.
    // (Only this workspace's events get here. Once others do, the old key must be asked for it alone: a
    // channel and timestamp of another workspace would otherwise be taken for its huddle.)
    return ensureMeeting(DEFAULT_ORG_ID, huddle, [slackSourceKey(huddle), legacySlackSourceKey(huddle)], async () => {
      if (!(await hasRoomForHuddle(channelId))) {
        // Nothing is sent to Slack. A later event of the huddle (every edit of its message is one) gets it its board once there is room.
        // Stryker disable next-line StringLiteral: log text
        log.warn('too many live huddle boards: this huddle gets none for now', { channelId });
        return undefined;
      }
      // The link goes into the huddle thread, as a reply (its timestamp is what is remembered of it).
      return createMeeting(DEFAULT_ORG_ID, { type: 'slack', teamId, channelId, messageTs }, huddle.title || SLACK_HUDDLE_TITLE, slackSourceKey(huddle), async (url) => [
        await (await slackOf(DEFAULT_ORG_ID)).postBoardLink(huddle, url),
      ]);
    });
  }

  /**
   * What the meeting's source has for it now. Speakers of a Slack transcript are display names people
   * chose for themselves: they go through `displayName`, so that nobody speaks as "AI" (N7, R3).
   */
  async function fetchSource(meeting: Meeting, source: Exclude<MeetingSource, { type: 'push' }>): Promise<SourceTranscript> {
    if (source.type === 'notion') return (await notionOf(meeting.orgId)).fetchTranscript(source.blockId);
    const { transcriptFileId, threadSearchedTs: searchedTs } = meeting;
    const huddle = await (await slackOf(meeting.orgId)).fetchHuddle(source, { transcriptFileId, searchedTs });
    // Fourth audit, S1: the first transcript file Slack names for the huddle is the one, for good. It is
    // stored before any of its lines; lines of any other file are not this huddle's transcript.
    let pinned = transcriptFileId;
    if (huddle.transcriptFileId !== transcriptFileId || huddle.searchedTs !== searchedTs) {
      const { meeting: after } = await transact(
        meeting.id,
        async (current) => ({
          value: undefined,
          change: quietly({ transcriptFileId: current.transcriptFileId || huddle.transcriptFileId, threadSearchedTs: huddle.searchedTs }),
        }),
        'ai',
      );
      pinned = after.transcriptFileId;
    }
    const segments = huddle.transcriptFileId === pinned ? huddle.segments : [];
    return { state: huddle.state, title: huddle.title, segments: segments.map((segment) => ({ ...segment, speaker: displayName(segment.speaker) })) };
  }

  async function ensureAll(orgId: string, blocks: DetectedMeetingBlock[]): Promise<CreatedMeeting[]> {
    const created: CreatedMeeting[] = [];
    for (const block of blocks) {
      const meeting = await ensureBlock(orgId, block);
      if (meeting) created.push(meeting);
    }
    return created;
  }

  /** The meetings created for the meeting blocks of a page of org `orgId`, read with that org's connection. */
  async function detectPageOf(orgId: string, pageId: string, blockIds?: string[]): Promise<CreatedMeeting[]> {
    return ensureAll(orgId, await (await notionOf(orgId)).findMeetingBlocks(pageId, blockIds));
  }

  async function detectPage(pageId: string, blockIds?: string[]): Promise<CreatedMeeting[]> {
    return detectPageOf(DEFAULT_ORG_ID, pageId, blockIds);
  }

  /**
   * Whose an event of the public connection's subscription about workspace `workspaceId` ('' = it names
   * none) is: the org that connected the workspace, or nobody's (see `App.handleWebhook`).
   */
  async function orgOfWorkspace(workspaceId: string): Promise<string | undefined> {
    // The deployment's own workspace is the default org's, whose events come through its own subscription.
    if (workspaceId === '' || workspaceId === config.notionWorkspaceId) return undefined;
    return deps.config.get(NOTION_ORG_PREFIX + workspaceId);
  }

  /** The webhook subscription whose secret URL ends in `pathToken`, if any (compared by hash, in constant time). */
  async function subscriptionOf(pathToken: string): Promise<WebhookSubscription | undefined> {
    const hash = hashKey(pathToken);
    for (const subscription of webhookSubscriptions()) {
      const stored = await deps.config.get(WEBHOOK_KEYS[subscription].pathHash);
      if (stored !== undefined && safeEqual(hash, stored)) return subscription;
    }
    return undefined;
  }

  /** The subscriptions this deployment has: the public connection's only while that connection is configured. */
  const webhookSubscriptions = (): WebhookSubscription[] => (oauth === undefined ? ['integration'] : ['integration', 'connection']);

  /** A NEW secret URL for the subscription, and the window for its one handshake (see `App.armWebhook`). */
  async function arm(subscription: WebhookSubscription): Promise<{ webhookUrl: string; armedUntil: string }> {
    const keys = WEBHOOK_KEYS[subscription];
    const pathToken = ids.randomId();
    const armedUntil = new Date(nowMs() + HANDSHAKE_WINDOW_SECONDS * 1000).toISOString();
    // The new path first: from here on the old URL is dead, whatever else fails.
    await deps.config.set(keys.pathHash, hashKey(pathToken));
    await deps.config.delete(keys.token);
    await deps.config.set(keys.armed, armedUntil, HANDSHAKE_WINDOW_SECONDS);
    // The path token is a secret: it is returned once, and never logged.
    // Stryker disable next-line StringLiteral: log text
    log.info('webhook url renewed, handshake armed', subscription === 'integration' ? { armedUntil } : { armedUntil, subscription });
    return { webhookUrl: `${config.apiBaseUrl || config.publicBaseUrl}/webhooks/notion/${pathToken}`, armedUntil };
  }

  /** What an admin needs to finish the set-up of a subscription (see `App.setupInfo`). */
  async function subscriptionInfo(subscription: WebhookSubscription): Promise<WebhookSetup> {
    const keys = WEBHOOK_KEYS[subscription];
    const verificationToken = await deps.config.get(keys.token);
    const webhookPathConfigured = (await deps.config.get(keys.pathHash)) !== undefined;
    const info = { webhookPathConfigured, verificationTokenStored: verificationToken !== undefined };
    return verificationToken === undefined ? info : { ...info, verificationToken };
  }

  /** The key space of an org whose Notion workspace may be managed (see `App.storeConnection` for what is refused). */
  function notionSpaceOf(orgId: string): ConfigStore {
    connectionOf(orgId, 'notion');
    return orgConfig(orgId);
  }

  /** The page a caller named (an id or a Notion URL), as a dashed lower-case id. */
  function watchedPageId(page: string): string {
    const pageId = typeof page === 'string' ? parseNotionPageId(page) : undefined;
    if (pageId === undefined) throw new AppError('invalid');
    return pageId;
  }

  async function watchedPages(orgId: string): Promise<string[]> {
    const entries = await orgConfig(orgId).list(WATCH_PREFIX);
    return entries.slice(0, MAX_WATCHED_PAGES).map(({ key }) => key.slice(WATCH_PREFIX.length));
  }

  /** Where a round-robin goes on: the number stored by the turn before (0 for the first). */
  const cursorOf = (stored: string | undefined): number => Number(stored ?? 0);

  /**
   * One org's turn in the sweep: reads up to `budget` of its watched pages, starting where its last turn
   * stopped, and creates the meetings found. Returns how many pages it read. A page that cannot be read
   * ends the turn (it is logged and counted, so the next turn starts after it): an org whose connection
   * is dead costs one request per turn, and one unreadable page does not keep the others from being read.
   */
  async function sweepOrg(orgId: string, budget: number, created: CreatedMeeting[]): Promise<number> {
    const pages = await watchedPages(orgId);
    const count = Math.min(budget, pages.length);
    if (count === 0) return 0;
    const space = orgConfig(orgId);
    const from = cursorOf(await space.get(WATCH_CURSOR_KEY));
    let read = 0;
    try {
      const notion = await notionOf(orgId);
      while (read < count) {
        const pageId = pages[(from + read) % pages.length] as string;
        read += 1;
        created.push(...(await ensureAll(orgId, await notion.findMeetingBlocks(pageId))));
      }
    } catch (error) {
      // Stryker disable next-line StringLiteral: log text
      log.warn('reading a watched page failed', { orgId, error: errorName(error) });
    }
    await space.set(WATCH_CURSOR_KEY, String((from + read) % pages.length));
    return read;
  }

  /**
   * The sweep for the orgs that connected a workspace through OAuth: Notion refuses such a connection the
   * workspace-wide query the default org's sweep uses, so their watched pages are read one by one, within
   * a budget per sweep (see config.ts): SWEEP_WATCH_READS pages in all and SWEEP_WATCH_READS_PER_ORG per
   * org, the orgs taking turns from where the last sweep stopped. So no org can use up the sweep: with
   * more orgs than one sweep serves, each is served every few sweeps instead.
   */
  async function sweepWatchedPages(): Promise<CreatedMeeting[]> {
    const created: CreatedMeeting[] = [];
    const orgs = (await deps.config.list(WATCHERS_PREFIX)).map(({ key }) => key.slice(WATCHERS_PREFIX.length));
    const turns = Math.min(orgs.length, SWEEP_WATCH_ORGS);
    if (turns === 0) return created;
    const first = cursorOf(await deps.config.get(SWEEP_ORG_CURSOR_KEY));
    let reads = 0;
    let turn = 0;
    while (turn < turns && reads < SWEEP_WATCH_READS) {
      const orgId = orgs[(first + turn) % orgs.length] as string;
      reads += await sweepOrg(orgId, Math.min(SWEEP_WATCH_READS_PER_ORG, SWEEP_WATCH_READS - reads), created);
      turn += 1;
    }
    await deps.config.set(SWEEP_ORG_CURSOR_KEY, String((first + turn) % orgs.length));
    return created;
  }

  /**
   * Stores new/changed source segments (and a changed title), and keeps track of since
   * when the source has been reporting the meeting as ended. Returns the meeting afterwards,
   * how many segments were stored and how many were refused.
   *
   * SEC-1: a meeting is full once it holds `maxSegmentsPerMeeting` segment rows or
   * `maxTranscriptChars` characters of transcript; segments are stored in order while it is
   * not full (so the character cap can be exceeded by one segment). The moment it becomes
   * full is logged, exactly once per meeting.
   *
   * Second audit, N3: the segments are written after the commit, without a condition. Should the
   * meeting have been deleted in between, they would outlive it (until their TTL): so the meeting is
   * read again afterwards, and when it is gone the deletion is repeated (it is idempotent) and the
   * caller gets `not_found`.
   *
   * Third audit, R2: reading the whole transcript takes long for a long meeting, and a commit attempt that
   * spends that time between reading the meeting and writing it loses against every op that lands in
   * between: a paced stream of ops could make the tick lose all its attempts. So the transcript is read
   * once and read again only when `lastSeq` moved, i.e. when someone else stored transcript meanwhile
   * (every stored segment raises it); an attempt repeated because of an op costs one read of the meeting
   * record and the write, nothing more.
   * R4: speaker and text are stored without invisible / control characters (`stripInvisible`), whatever
   * the path they came in by (Notion, the extension's push, the dev endpoints all end here).
   *
   * Fourth audit, S2: with `speakerCounts` false a segment is stored again only when its TEXT changed
   * (see `diffTranscript`): the speakers of a Slack transcript are names looked up at read time.
   */
  async function recordTranscript(
    meetingId: string,
    source: IngestSegment[],
    title: string,
    writer: Writer,
    sourceState?: SourceTranscript['state'],
    speakerCounts = true,
  ): Promise<{ meeting: Meeting; stored: number; refused: number }> {
    // R4: what nobody can see never reaches the store, the page or the prompt (a line feed is kept in the text).
    const cleaned = source.map(({ sourceId, speaker, text }) => ({ sourceId, speaker: stripInvisible(speaker), text: stripInvisible(text, true) }));
    // R2: the stored transcript as of `lastSeq` (see the doc comment).
    let read: { lastSeq: number; segments: TranscriptSegment[] } | undefined;
    const { value, meeting } = await transact(meetingId, async (current) => {
      const now = clock.now();
      if (read?.lastSeq !== current.lastSeq) read = { lastSeq: current.lastSeq, segments: await meetings.listSegments(meetingId) };
      const existing = read.segments;
      const fresh = diffTranscript(existing, cleaned, current.lastSeq, speakerCounts);
      let chars = existing.reduce((sum, segment) => sum + segment.text.length, 0);
      const isFull = (stored: number): boolean => stored >= config.maxSegmentsPerMeeting || chars >= config.maxTranscriptChars;
      const wasFull = isFull(existing.length);
      const segments: TranscriptSegment[] = [];
      for (const segment of fresh) {
        if (isFull(existing.length + segments.length)) break;
        segments.push(segment);
        chars += segment.text.length;
      }
      const result = { segments, refused: fresh.length - segments.length, filled: !wasFull && isFull(existing.length + segments.length) };
      const titleChanged = title !== '' && title !== current.title;
      // Decision: a source that records again after it ended leaves the draining phase.
      // (Pushed segments come without a source state; push meetings never drain.)
      const sourceEndedAt = sourceState === 'ended' ? current.sourceEndedAt || now : '';
      const set: Partial<Meeting> = {};
      for (const segment of segments) {
        set.lastSeq = segment.seq;
        set.lastTranscriptAt = now;
      }
      if (titleChanged) set.title = title;
      if (sourceEndedAt !== current.sourceEndedAt) set.sourceEndedAt = sourceEndedAt;
      if (Object.keys(set).length === 0) return { value: result };
      return { value: result, change: { set, items: [], meetingChanged: titleChanged, by: AI } };
    }, writer);
    // The seq range is reserved by the commit above, so concurrent writers never collide.
    await meetings.putSegments(meetingId, value.segments);
    if (!(await meetings.getMeeting(meetingId))) {
      await meetings.deleteMeeting(meetingId, config.deleteRowsPerCall);
      throw new AppError('not_found');
    }
    // Stryker disable next-line StringLiteral: log text
    if (value.filled) log.warn('transcript cap reached, further transcript is not stored', ref(meeting));
    return { meeting, stored: value.segments.length, refused: value.refused };
  }

  /** The tail of the already summarized transcript that the summarizer gets as context. */
  const contextOf = (summarized: TranscriptSegment[]): TranscriptSegment[] => takeContext(summarized, config.contextChars);

  /** An AI result that changes nothing. */
  // Stryker disable next-line ObjectLiteral: equivalent, applyAiResult reads a missing `ops` as no ops
  const NO_OPS: AiResult = { ops: [] };

  function logSkipped(meeting: Meeting, skipped: Array<{ index: number; reason: string }>): void {
    for (const skip of skipped) {
      // Stryker disable next-line StringLiteral: log text
      log.info('AI op skipped', { ...ref(meeting), index: skip.index, reason: skip.reason });
    }
  }

  const hasBudget = (meeting: Meeting): boolean => meeting.llmCalls < config.maxLlmCallsPerMeeting;

  /**
   * Counts one LLM call against the meeting's budget BEFORE it is made (second audit, N2). Returns the
   * meeting afterwards, or undefined when no call may be made: the budget is used up, or `wanted`
   * says the call has become pointless. Rejects (`busy`) when the reservation could not be stored.
   */
  async function reserveCall(meetingId: string, wanted: (current: Meeting) => boolean): Promise<Meeting | undefined> {
    const { value, meeting } = await transact<true | undefined>(
      meetingId,
      async (current) => (hasBudget(current) && wanted(current) ? { value: true, change: quietly({ llmCalls: current.llmCalls + 1 }) } : UNCHANGED),
      'ai',
    );
    return value ? meeting : undefined;
  }

  /** Takes the AI apply lease (N2): from now on, and for AI_LOCK_MS at most, people's writes wait. */
  async function takeLease(meetingId: string): Promise<void> {
    const aiLockUntil = (): string => new Date(nowMs() + AI_LOCK_MS).toISOString();
    await transact(meetingId, async () => ({ value: undefined, change: quietly({ aiLockUntil: aiLockUntil() }) }), 'ai');
  }

  /**
   * One summarizer call for `batch` (the oldest pending segments), folded into the board.
   * Returns the meeting afterwards, or undefined when the batch was not digested.
   *
   * A failed call is counted (`summarizeFailures`, `lastSummarizeAttemptAt`) so that the
   * caller backs off; after `maxSummarizeFailures` consecutive failures the batch is
   * skipped for good, so that one indigestible stretch of transcript cannot freeze the board.
   *
   * Decision: when the batch has meanwhile been digested by someone else (two ticks
   * overlapping despite the lease), no call is made; when that happens during the call, its
   * outcome is discarded, so the same transcript is never applied to the board twice.
   *
   * Every call, whatever its outcome, counts against the meeting's LLM budget (`llmCalls`): it is
   * reserved before the call (`reserveCall`). The result is stored under the AI apply lease.
   */
  async function summarizeBatch(
    meeting: Meeting,
    segments: TranscriptSegment[],
    batch: TranscriptSegment[],
    final: boolean,
  ): Promise<Meeting | undefined> {
    const meetingId = meeting.id;
    const fromSeq = Math.min(...batch.map((s) => s.seq));
    const toSeq = Math.max(...batch.map((s) => s.seq));
    if (!(await reserveCall(meetingId, (current) => current.summarizedSeq < toSeq))) return undefined;
    let result: AiResult;
    try {
      result = await summarizer.summarize({
        meetingTitle: meeting.title,
        summary: meeting.summary,
        nextUp: meeting.nextUp,
        items: await meetings.listItems(meetingId),
        contextSegments: contextOf(segments.filter((s) => s.seq <= meeting.summarizedSeq)),
        newSegments: batch,
        final,
      });
    } catch (error) {
      // Stryker disable next-line StringLiteral: log text
      log.error('summarizer failed', { ...ref(meeting), error: errorName(error) });
      const { value: skipped } = await transact<boolean | undefined>(
        meetingId,
        async (current) => {
          if (current.summarizedSeq >= toSeq) return UNCHANGED;
          const failures = current.summarizeFailures + 1;
          const skip = failures >= config.maxSummarizeFailures;
          const set: Partial<Meeting> = { summarizeFailures: skip ? 0 : failures, lastSummarizeAttemptAt: clock.now() };
          if (skip) set.summarizedSeq = toSeq;
          return { value: skip, change: quietly(set) };
        },
        'ai',
      );
      // Stryker disable next-line StringLiteral: log text
      if (skipped) log.error('transcript skipped after repeated summarizer failures', { ...ref(meeting), fromSeq, toSeq });
      return undefined;
    }
    await takeLease(meetingId);
    const { meeting: after } = await transact(
      meetingId,
      async (current) => {
        if (current.summarizedSeq >= toSeq) return { value: undefined, change: quietly({ aiLockUntil: '' }) };
        const now = clock.now();
        const applied = applyAiResult(boardOf(current, await meetings.listItems(meetingId)), result, { now });
        logSkipped(meeting, applied.skipped);
        return {
          value: undefined,
          change: {
            set: {
              summary: applied.state.summary,
              nextUp: applied.state.nextUp,
              itemCounter: applied.state.itemCounter,
              summarizedSeq: toSeq,
              lastSummarizedAt: now,
              summarizeFailures: 0,
              aiLockUntil: '',
            },
            items: applied.changed,
            removed: applied.purged,
            meetingChanged: applied.summaryChanged || applied.nextUpChanged,
            by: AI,
          },
        };
      },
      'ai',
    );
    return after;
  }

  /**
   * The closing call of a final pass that has no transcript left to digest: the model
   * sees the board once more with `final: true` (and no new transcript), so that it can
   * close the topics and write the final summary. A failure only costs these last
   * touches: it is logged and the meeting ends with the board as it is.
   */
  async function closingResult(meeting: Meeting, segments: TranscriptSegment[]): Promise<AiResult> {
    try {
      return await summarizer.summarize({
        meetingTitle: meeting.title,
        summary: meeting.summary,
        nextUp: meeting.nextUp,
        items: await meetings.listItems(meeting.id),
        contextSegments: contextOf(segments),
        newSegments: [],
        final: true,
      });
    } catch (error) {
      // Stryker disable next-line StringLiteral: log text
      log.error('closing summarizer call failed', { ...ref(meeting), error: errorName(error) });
      return NO_OPS;
    }
  }

  /**
   * Takes the lease for tick `seq`. Returns the meeting afterwards, or undefined when
   * the message must be dropped (duplicate/stale, unknown or ended meeting).
   */
  async function claimTick(meetingId: string, seq: number): Promise<Meeting | undefined> {
    const claimed = await tryTransact<boolean | undefined>(
      meetingId,
      async (current) => {
        const now = clock.now();
        const { tickSeq, tickClaimedAt } = current;
        const claim = tickClaim({ seq, tickSeq, tickClaimedAt, now }, config.tickLeaseSeconds);
        // (S3: an ended meeting has ticks only for as long as it owes its link or its results.)
        if ((current.status === 'ended' && !linkOwed(current) && !resultsOwed(current)) || claim === 'drop') return UNCHANGED;
        return { value: true, change: quietly({ tickSeq: seq + 1, tickClaimedAt: now }) };
      },
      'ai',
    );
    return claimed?.value ? claimed.meeting : undefined;
  }

  /** What a tick does for an ended meeting: the results it owes its page. Returns whether another tick is needed. */
  async function settleEnded(meetingId: string): Promise<boolean> {
    await settleResults(meetingId);
    const after = await meetings.getMeeting(meetingId);
    return after !== undefined && (linkOwed(after) || resultsOwed(after));
  }

  /** The work of one claimed tick. Returns whether the meeting needs another tick. */
  async function runTick(claimed: Meeting): Promise<boolean> {
    let meeting = claimed;
    const meetingId = meeting.id;

    // Fourth audit, S3 / S4: first the link, if one is owed. After the end of the meeting it is all a tick is for.
    await settleLink(meetingId);
    if (meeting.status === 'ended') return settleEnded(meetingId);

    // Stryker disable next-line StringLiteral: equivalent, lifecycleDecision only tests sourceState for 'ended' and 'in_progress'
    let sourceState: LifecycleArgs['sourceState'] = 'unknown';
    let stored = 0;
    if (meeting.source.type !== 'push') {
      let source: SourceTranscript | undefined;
      try {
        source = await fetchSource(meeting, meeting.source);
      } catch (error) {
        // Carry on with what is stored, so that a permanently unreadable source still times out.
        // Stryker disable next-line StringLiteral: log text
        log.warn('fetching the transcript failed', { ...ref(meeting), error: errorName(error) });
      }
      if (source) {
        sourceState = source.state;
        // Whatever the source sends, a stored segment is never larger than a pushed one may be.
        const bounded = source.segments.map(({ sourceId, speaker, text }) => ({
          sourceId,
          speaker: speaker.slice(0, MAX_SPEAKER),
          text: text.slice(0, MAX_SEGMENT_TEXT),
        }));
        // S2: only the text of a Slack line says whether it changed.
        const speakerCounts = meeting.source.type !== 'slack';
        ({ meeting, stored } = await recordTranscript(meetingId, bounded, source.title.slice(0, MAX_TITLE), 'ai', sourceState, speakerCounts));
      }
    }

    const now = clock.now();
    const { createdAt, lastTranscriptAt, lastSummarizedAt, sourceEndedAt } = meeting;
    const segments = currentSegments(await meetings.listSegments(meetingId));
    const hasTranscript = segments.length > 0;
    const foundNewSegments = stored > 0;
    const decision = lifecycleDecision(
      { sourceState, now, createdAt, lastTranscriptAt, sourceEndedAt, hasTranscript, foundNewSegments },
      config.lifecycle,
    );
    const final = meeting.endRequested || decision === 'end';
    // Whether the whole transcript is on the board already (decided before this tick digests more).
    const digested = hasTranscript && segments.every((s) => s.seq <= meeting.summarizedSeq);

    // One batch per tick keeps a tick short; the final pass drains what is left (within limits).
    const maxCalls = final ? MAX_FINAL_SUMMARIZE_CALLS : 1;
    for (let call = 0; call < maxCalls; call += 1) {
      const pending = segments.filter((s) => s.seq > meeting.summarizedSeq);
      const pendingChars = pending.reduce((sum, s) => sum + s.text.length, 0);
      const { summarizeFailures: failures, lastSummarizeAttemptAt: lastAttemptAt } = meeting;
      const due =
        shouldSummarize({ pendingChars, final, now, lastSummarizedAt, createdAt }, config.summarize) &&
        // The final pass is the last chance: it does not wait for the backoff.
        (final || summarizeRetryDue({ failures, lastAttemptAt, now }, config.summarize));
      // SEC-1: once the meeting's LLM budget is used up the AI stops; everything else keeps working.
      // S4: nor is the model called for a board nobody can open yet (its link was never posted).
      const unposted = meeting.linkPendingSince !== '' && meeting.calloutBlockIds.length === 0;
      if (!due || !hasBudget(meeting) || unposted) break;
      const batch = takeBatch(pending, config.maxCharsPerSummarize);
      const after = await summarizeBatch(meeting, segments, batch, final && batch.length === pending.length);
      // A failure never blocks the end of the meeting; what is left stays unsummarized.
      if (!after) break;
      meeting = after;
    }

    if (!final) return true;
    // Nothing was left to digest on this final pass: the model still gets one call to close the board
    // (reserved like every call; none for a meeting that ended meanwhile or has no budget left).
    const reserved = digested ? await reserveCall(meetingId, (current) => current.status !== 'ended') : undefined;
    const closing = reserved ? await closingResult(reserved, segments) : NO_OPS;
    await takeLease(meetingId);
    await transact(
      meetingId,
      async (current) => {
        if (current.status === 'ended') return { value: undefined, change: quietly({ aiLockUntil: '' }) };
        // The closing changes and the end reach the clients as one patch.
        const applied = applyAiResult(boardOf(current, await meetings.listItems(meetingId)), closing, { now });
        logSkipped(meeting, applied.skipped);
        const { summary, nextUp, itemCounter } = applied.state;
        return {
          value: undefined,
          change: {
            // The results are owed to the page from the very commit that ends the meeting.
            set: { summary, nextUp, itemCounter, status: 'ended', endedAt: now, aiLockUntil: '', resultsPendingSince: writesResults(current) ? now : '' },
            items: applied.changed,
            removed: applied.purged,
            meetingChanged: true,
            by: AI,
          },
        };
      },
      'ai',
    );
    // (S3: the chain goes on while the ended meeting still owes a link that people hold, or its results.)
    return settleEnded(meetingId);
  }

  /** Sends the tick message again for every live meeting whose chain went silent. */
  async function recoverChains(): Promise<void> {
    const staleSeconds = config.pollIntervalSeconds + config.chainStaleSeconds;
    for (const meetingId of await meetings.listLiveMeetingIds()) {
      const meeting = await meetings.getMeeting(meetingId);
      if (meeting?.status !== 'live') continue;
      const { tickSeq, tickClaimedAt, createdAt } = meeting;
      const seq = chainRecovery({ tickSeq, tickClaimedAt, createdAt, now: clock.now() }, staleSeconds);
      if (seq === undefined) continue;
      // Stryker disable next-line StringLiteral: log text
      log.warn('tick chain silent, sending its tick again', { ...ref(meeting), seq });
      await scheduler.scheduleTick(meetingId, 0, seq);
    }
  }

  /**
   * Third audit: carries on with deletions that were cut short (the meeting itself is long gone, see
   * `MeetingRepository.deleteMeeting`), a bounded piece of at most SWEEP_PURGES meetings per run.
   */
  async function resumeDeletions(): Promise<void> {
    for (const { meetingId, orgId } of (await meetings.listPendingDeletions()).slice(0, SWEEP_PURGES)) {
      const done = await meetings.deleteMeeting(meetingId, config.deleteRowsPerCall);
      // Stryker disable next-line StringLiteral: log text
      log.info('interrupted deletion continued', { meetingId, orgId, done });
    }
  }

  /** WebSocket: a frame from a connection that is not registered. */
  async function authenticate(connectionId: string, message: ParsedFrame): Promise<void> {
    // Counted first, so that a connection that never authenticates is cut off whatever it sends.
    const count = await connections.countUnauthenticated(connectionId);
    if (count > MAX_UNAUTHENTICATED_MESSAGES || message.type !== 'auth') return close(connectionId);
    const { meetingId, key, name } = message;
    const allowed = async (): Promise<boolean> => {
      const meeting = await meetings.getMeeting(meetingId);
      return meeting !== undefined && accessFor(meeting, key) === 'edit';
    };
    const target: Connection[] = [{ connectionId, meetingId, peer: ids.randomId(), name }];
    const fail = async (reason: 'invalid' | 'full'): Promise<void> => {
      await deliver(target, { type: 'auth_failed', reason });
      await close(connectionId);
    };
    // Unknown meeting and wrong key are indistinguishable.
    if (!(await allowed())) return fail('invalid');
    if ((await connections.listConnections(meetingId)).length >= config.maxConnectionsPerMeeting) return fail('full');
    await connections.addConnection(target[0] as Connection);
    // The key may have been rotated, or the meeting deleted, while we registered: such a
    // connection would have escaped the rotation's sweep of the meeting's connections.
    if (!(await allowed())) {
      await connections.removeConnection(connectionId);
      return fail('invalid');
    }
    await deliver(target, { type: 'auth_ok', peer: (target[0] as Connection).peer });
  }

  /** Relays presence of `from` to the other connections of its meeting. */
  async function relay(from: Connection, presence: { cursor: { x: number; y: number } | null; selection: string; gone?: true }): Promise<void> {
    const others = (await connections.listConnections(from.meetingId)).filter((c) => c.connectionId !== from.connectionId);
    await deliver(others, { type: 'presence', peer: from.peer, name: from.name, ...presence });
  }

  return {
    async handleWebhook(pathToken, rawBody, signatureHeader) {
      // N4: the path is the first secret. Whoever does not know it learns nothing, not even that this is a webhook.
      const subscription = await subscriptionOf(pathToken);
      if (subscription === undefined) throw new AppError('not_found');
      const keys = WEBHOOK_KEYS[subscription];
      let body: unknown;
      try {
        body = JSON.parse(rawBody);
      } catch {
        throw new AppError('invalid');
      }
      const action = parseWebhook(body);
      const now = nowMs();
      if (action.kind === 'verification') {
        // SEC-5: no trust on first use. A handshake counts only inside the window an admin opened,
        // and only once: the first one takes the (empty) slot, atomically; a second one is refused.
        const armedUntil = await deps.config.get(keys.armed);
        if (!(Date.parse(String(armedUntil)) > now) || !(await deps.config.setIfAbsent(keys.token, action.token))) {
          // Stryker disable next-line StringLiteral: log text
          log.warn('webhook handshake refused: not armed, or already verified');
          throw new AppError('unauthorized');
        }
        await deps.config.delete(keys.armed);
        // Stryker disable next-line StringLiteral: log text
        log.info('webhook verification token stored');
        return action.kind;
      }
      const token = await deps.config.get(keys.token);
      if (token === undefined || !verifySignature(rawBody, signatureHeader, token)) throw new AppError('unauthorized');
      // Stryker disable next-line ConditionalExpression: equivalent, any other action has no timestamp and is therefore ignored by the age check below
      // Stryker disable next-line ConditionalExpression: the replacement `false` is equivalent (an ignored action has no timestamp, so its age is NaN and it is ignored below); the replacement `true` is killed by the webhook tests, but Stryker cannot disable one replacement only
      if (action.kind !== 'page_changed') return action.kind;
      // Replay protection: old events and events seen before are acknowledged and ignored.
      // N10a: nor is an event from the future accepted, which would otherwise stay replayable for as long as it is "young".
      const ageSeconds = (now - Date.parse(action.timestamp)) / 1000;
      if (!(ageSeconds <= WEBHOOK_REPLAY_SECONDS && ageSeconds >= -WEBHOOK_FUTURE_SECONDS)) return 'ignore';
      // Whose event: nobody's is ignored here, before anything is stored for it or sent to Notion.
      const orgId = subscription === 'integration' ? DEFAULT_ORG_ID : await orgOfWorkspace(action.workspaceId);
      if (orgId === undefined) {
        // Stryker disable next-line StringLiteral: log text
        log.info('webhook event of a workspace that is not connected ignored');
        return 'ignore';
      }
      const seenKey = WEBHOOK_SEEN_PREFIX + action.eventId;
      if (!(await deps.config.setIfAbsent(seenKey, clock.now(), WEBHOOK_REPLAY_SECONDS))) return 'ignore';
      try {
        await detectPageOf(orgId, action.pageId, action.blockIds);
      } catch (error) {
        // Not processed: Notion's retry of this event must not be taken for a replay.
        await deps.config.delete(seenKey);
        throw error;
      }
      return action.kind;
    },

    async handleSlackEvent(rawBody, timestampHeader, signatureHeader) {
      const { slackSigningSecret, slackTeamId, slackAppId } = config;
      // Off unless configured completely: without the signing secret, or without the workspace and the app
      // whose events count (there is no "any workspace"), this is not an endpoint.
      if (slackSigningSecret === '' || slackTeamId === '' || slackAppId === '') throw new AppError('not_found');
      // Whoever cannot sign causes no work: nothing is parsed, read, stored or sent before this holds.
      if (!verifySlackSignature(rawBody, timestampHeader, signatureHeader, slackSigningSecret, nowMs())) throw new AppError('unauthorized');
      let body: unknown;
      try {
        body = JSON.parse(rawBody);
      } catch {
        throw new AppError('invalid');
      }
      const action = parseSlackEvent(body);
      if (action.kind === 'challenge') return { challenge: action.challenge };
      if (action.kind === 'ignore') return { result: 'ignore' };
      const { huddle } = action;
      // Our app in somebody else's workspace, or another app that knows the secret: not ours to act on.
      if (huddle.teamId !== slackTeamId || action.appId !== slackAppId) {
        // Stryker disable next-line StringLiteral: log text
        log.warn('slack event of another workspace or app ignored');
        return { result: 'ignore' };
      }
      // Slack delivers an event again when the answer took too long: one delivery is acted on once.
      const seenKey = SLACK_SEEN_PREFIX + action.eventId;
      if (!(await defaultOrgConfig.setIfAbsent(seenKey, clock.now(), SLACK_SEEN_SECONDS))) return { result: 'ignore' };
      try {
        await ensureMeetingForHuddle(huddle);
      } catch (error) {
        // Not processed: Slack's retry of this delivery must not be taken for a duplicate.
        await defaultOrgConfig.delete(seenKey);
        throw error;
      }
      return { result: 'huddle' };
    },

    detectPage,

    async sweep() {
      // Repairs first: they must not depend on Notion being reachable.
      await recoverChains();
      await resumeDeletions();
      // The orgs' watched pages before the default org's query: a failure there (it fails the sweep, as
      // before) must not keep the orgs from being served, and a failure of an org never fails the sweep.
      const watched = await sweepWatchedPages();
      return [...watched, ...(await ensureAll(DEFAULT_ORG_ID, await (await notionOf(DEFAULT_ORG_ID)).listRecentMeetingBlocks(SWEEP_LIMIT)))];
    },

    ensureMeetingForBlock,

    async createMeetingManually(credential, input) {
      const title = (input.title ?? '').trim();
      if (!isAdmin(credential)) {
        // SEC-4: a push token creates push meetings, and nothing else.
        const tokenId = await pushTokenId(credential);
        if (tokenId === undefined) throw new AppError('unauthorized');
        if (input.notionPage !== undefined) throw new AppError('forbidden');
        await usePushToken(tokenId);
      }
      if (input.notionPage === undefined) {
        // A push meeting has no source key, so creation cannot lose a race.
        return (await createMeeting(DEFAULT_ORG_ID, { type: 'push' }, title, undefined)) as CreatedMeeting;
      }
      const pageId = parseNotionPageId(input.notionPage);
      if (pageId === undefined) throw new AppError('invalid');
      const blocks = await (await notionOf(DEFAULT_ORG_ID)).findMeetingBlocks(pageId);
      if (blocks.length === 0) throw new AppError('not_found');
      // Only what detection itself would pick up: in progress or ended recently, and without a board yet.
      const eligible: DetectedMeetingBlock[] = [];
      for (const block of blocks) {
        if (isWorthTracking(block) && (await meetings.findMeetingIdBySource(notionSourceKey(DEFAULT_ORG_ID, block.blockId))) === undefined) eligible.push(block);
      }
      const block = eligible.find((b) => b.state === 'in_progress') ?? eligible[0];
      const created = block && (await createForBlock(DEFAULT_ORG_ID, block, title || block.title));
      // The key of an existing board is not recoverable (only its hash is stored): rotate it instead.
      if (!created) throw new AppError('conflict');
      // The admin wants a board for this block (again): detection may track it like any other from now on.
      // (A meeting was created, so there is a block.)
      await defaultOrgConfig.delete(DELETED_SOURCE_PREFIX + notionSourceKey(DEFAULT_ORG_ID, (block as DetectedMeetingBlock).blockId));
      return created;
    },

    async tick(meetingId, seq) {
      const claimed = await claimTick(meetingId, seq);
      if (!claimed) return;
      let again = true;
      try {
        again = await runTick(claimed);
      } catch (error) {
        // Never let a failing tick break the chain: the successor tries again.
        // Stryker disable next-line StringLiteral: log text
        log.error('tick failed', { ...ref(claimed), seq, error: errorName(error) });
      }
      if (again) await scheduler.scheduleTick(meetingId, config.pollIntervalSeconds, claimed.tickSeq);
    },

    async getSnapshot(meetingId, key) {
      const meeting = await authorize(meetingId, key);
      return toSnapshot(meeting, await meetings.listItems(meetingId), flagsOf(meeting));
    },

    async getTranscript(meetingId, key, after = 0, limit = TRANSCRIPT_PAGE_SIZE) {
      await authorize(meetingId, key);
      const size = Math.min(limit, TRANSCRIPT_MAX_PAGE_SIZE);
      const rest = currentSegments(await meetings.listSegments(meetingId)).filter((segment) => segment.seq > after);
      const segments: TranscriptSegment[] = [];
      let chars = 0;
      for (const segment of rest) {
        if (segments.length >= size || chars >= TRANSCRIPT_PAGE_CHARS) break;
        segments.push(segment);
        chars += segment.text.length;
      }
      return { segments, more: segments.length < rest.length };
    },

    async getEvents(meetingId, key, after) {
      await authorize(meetingId, key);
      // N1: read in small chunks, so that neither the answer nor what is held in memory for it grows
      // beyond EVENTS_PAGE_BYTES plus one chunk (an event is at most MAX_EVENT_BYTES).
      const events: BoardEvent[] = [];
      let bytes = 0;
      let cursor = after;
      for (;;) {
        const chunk = await meetings.listEvents(meetingId, cursor, EVENTS_READ_CHUNK);
        for (const event of chunk) {
          const size = Buffer.byteLength(JSON.stringify(event));
          if (events.length >= EVENTS_PAGE_SIZE || (events.length > 0 && bytes + size > EVENTS_PAGE_BYTES)) return { events, more: true };
          events.push(event);
          bytes += size;
          cursor = event.revision;
        }
        if (chunk.length < EVENTS_READ_CHUNK) return { events, more: false };
      }
    },

    async applyOp(meetingId, key, editor, op) {
      await authorize(meetingId, key);
      const by = displayName(editor);
      /** The time this op made the results owed ('' = it did not): set by the attempt that is stored. */
      let resync: string | undefined;
      const { value: outcome, meeting } = await transact<OpOutcome>(meetingId, async (current) => {
        resync = '';
        const board = boardOf(current, await meetings.listItems(meetingId));
        const applied = applyHumanOp(board, op, { now: clock.now(), editor: by });
        const { summary, summaryLocked, itemCounter } = applied.state;
        const meetingChanged = applied.summaryChanged;
        // A refused op can still have purged old tombstones to make room (N1): that is stored, too.
        if (!meetingChanged && applied.changed.length === 0 && applied.purged.length === 0) return { value: applied.outcome };
        const replay = !LAYOUT_OPS.includes(op.op) || applied.purged.length > 0;
        // A change of an ended board is owed to the results on its page (where a card lies and who stamped it is not).
        const owes = replay && current.status === 'ended' && writesResults(current) && !resultsOwed(current);
        resync = owes ? clock.now() : '';
        return {
          value: applied.outcome,
          change: {
            set: { summary, summaryLocked, itemCounter, ...(owes ? { resultsPendingSince: resync } : {}) },
            items: applied.changed,
            removed: applied.purged,
            meetingChanged,
            // N6: where a card lies and who stamped it is not history (a purge is: replays must forget the item).
            replay,
            // The board stores a nameless editor as 'anonymous'; the replay event says the same.
            by: by || 'anonymous',
            human: true,
          },
        };
      });
      // An ended meeting has no tick chain: one is started for the owed results. Not at once: the changes
      // of the next moments go into the same write. (`tickSeq` makes it a duplicate of a tick that is pending.)
      if (resync) await scheduler.scheduleTick(meetingId, RESULTS_RESYNC_SECONDS, meeting.tickSeq);
      return { outcome };
    },

    async clearHistory(meetingId, key) {
      const meeting = await authorize(meetingId, key);
      const historyClearedAt = clock.now();
      // First the counter (which also tells the clients), then the rows: an event stored in between is
      // deleted with them and merely leaves the counter one too high.
      await transact(meetingId, async () => ({
        value: undefined,
        change: { set: { eventCount: 0, historyClearedAt }, items: [], meetingChanged: true, replay: false, by: AI },
      }));
      await meetings.deleteEvents(meetingId);
      // Stryker disable next-line StringLiteral: log text
      log.info('meeting history cleared', ref(meeting));
      return { historyClearedAt };
    },

    async ingestSegments(meetingId, key, segments) {
      const meeting = await authorize(meetingId, key);
      if (!Array.isArray(segments)) throw new AppError('invalid');
      if (segments.length > MAX_SEGMENTS_PER_INGEST) throw new AppError('too_large');
      if (!segments.every(isIngestSegment)) throw new AppError('invalid');
      if (meeting.source.type !== 'push') throw new AppError(
        'invalid',
        // Stryker disable next-line StringLiteral: user-facing prose; clients act on the error code
        'not a push-source meeting',
      );
      if (meeting.status === 'ended') throw new AppError(
        'conflict',
        // Stryker disable next-line StringLiteral: user-facing prose; clients act on the error code
        'meeting ended',
      );
      const { stored, refused } = await recordTranscript(
        meetingId,
        segments,
        '',
        // Stryker disable next-line StringLiteral: equivalent, every writer but 'ai' is treated as a person
        'human',
      );
      if (refused > 0) throw new AppError(
        'full',
        // Stryker disable next-line StringLiteral: user-facing prose; clients act on the error code
        'transcript limit reached',
      );
      return { accepted: stored };
    },

    async endMeeting(meetingId, key) {
      await authorize(meetingId, key);
      const { meeting } = await transact(meetingId, async (current) => ({
        value: undefined,
        change: current.status === 'ended' || current.endRequested ? undefined : quietly({ endRequested: true }),
      }));
      // Wake the chain now. `tickSeq` makes this message a duplicate of the pending tick:
      // whichever arrives first does the final pass, the other one is dropped.
      if (meeting.status !== 'ended') await scheduler.scheduleTick(meetingId, 0, meeting.tickSeq);
    },

    async rotateKeys(meetingId, credential) {
      if (!(await authorizeOwner(meetingId, credential))) throw new AppError('not_found');
      const admin = isAdmin(credential);
      const key = ids.randomId();
      const editKeyHash = hashKey(key);
      // Revoking a key must not depend on the good will of whoever holds it: like the system's own writes,
      // the rotation is neither rate limited per second nor held up by the lease, and it out-retries a stream of ops.
      // S3: `stamp` is set when this rotation is the one writer of the link at the source ('' = another
      // write of it may still be under way: the admin's key is rotated all the same, a key holder has to wait).
      const { value: stamp, meeting } = await transact<string>(
        meetingId,
        async (current) => {
          const busy = linkBusy(current);
          if (busy && !admin) throw new AppError('rate_limited');
          const now = clock.now();
          const rotatedAt = busy ? current.rotatedAt : now;
          // The posted link is dead from this commit on: it is owed until it is rewritten.
          const linkPendingSince = current.calloutBlockIds.length > 0 ? now : current.linkPendingSince;
          return { value: busy ? '' : now, change: quietly({ editKeyHash, rotatedAt, linkPendingSince }) };
        },
        'ai',
      );
      const url = boardUrl(meetingId, key);
      // Everyone connected got in with the old key: they have to come back with the new one.
      await drop(await connections.listConnections(meetingId));
      if (meeting.linkPendingSince !== '') {
        // An ended meeting has no tick chain: one is started for the owed link, before the link is
        // written, so that it is settled whatever becomes of this call. (It stops at once when nothing is owed.)
        if (meeting.status === 'ended') await scheduler.scheduleTick(meetingId, ROTATE_MIN_INTERVAL_SECONDS, meeting.tickSeq);
        try {
          if (stamp !== '') await confirmLink(meetingId, stamp, editKeyHash, await writeLink(meeting, url));
        } catch (error) {
          // Stryker disable next-line StringLiteral: log text
          log.warn('rewriting the board link failed', { ...ref(meeting), error: errorName(error) });
        }
      }
      // Stryker disable next-line StringLiteral: log text
      log.info('meeting key rotated', ref(meeting));
      return { url };
    },

    async deleteMeeting(meetingId, credential) {
      const meeting = await authorizeOwner(meetingId, credential);
      if (!meeting) return;
      const connected = await connections.listConnections(meetingId);
      const { source, calloutBlockIds } = meeting;
      const sourceKey = boundSourceKey(meeting);
      if (sourceKey !== undefined) {
        // A block or huddle that is still running (or ended a moment ago) would be detected again and get a
        // new board. The tombstone outlives the longest time it can stay worth tracking; it
        // is written first, so that no detection can slip in between. It holds no meeting content.
        // (S6: a huddle has no longest duration, its memory lasts SLACK_DELETED_SECONDS.)
        const ttlSeconds = source.type === 'slack' ? SLACK_DELETED_SECONDS : config.recentlyEndedWindowSeconds + config.lifecycle.maxDurationSeconds;
        await orgConfig(meeting.orgId).set(DELETED_SOURCE_PREFIX + sourceKey, clock.now(), ttlSeconds);
      }
      // Third audit: the record goes first (nobody gets at the meeting any more); what one call cannot
      // remove in time is left to the sweep.
      await meetings.deleteMeeting(meetingId, config.deleteRowsPerCall);
      await drop(connected);
      if (calloutBlockIds.length > 0) {
        try {
          if (source.type === 'slack') await (await slackOf(meeting.orgId)).removeBoardLink(source.channelId, calloutBlockIds[0] as string);
          else await (await notionOf(meeting.orgId)).removeBoardLink(calloutBlockIds);
        } catch (error) {
          // Stryker disable next-line StringLiteral: log text
          log.warn('removing the board link failed', { ...ref(meeting), error: errorName(error) });
        }
      }
      // Stryker disable next-line StringLiteral: log text
      log.info('meeting deleted', ref(meeting));
    },

    async wsMessage(connectionId, raw) {
      const message = parseClientMessage(raw);
      // SEC-6 / N9: an oversized frame costs nothing beyond this check, and the connection.
      if (message.type === 'too_large') return close(connectionId);
      // Third audit, R1: every frame is counted against its connection, in the one write that also
      // fetches the connection (no further read). Over budget, the connection is closed: `$disconnect`
      // then forgets it. A connection that is not registered has its own, smaller allowance (`authenticate`).
      const now = nowMs();
      const weight = message.type === 'malformed' ? WS_MALFORMED_WEIGHT : 1;
      const counted = await connections.countFrame(connectionId, now - (now % WS_FRAME_WINDOW_MS), weight);
      if (!counted) return authenticate(connectionId, message);
      if (counted.frames > WS_FRAME_BUDGET) {
        // Stryker disable next-line StringLiteral: log text
        log.warn('frame budget exceeded, closing the connection', { connectionId });
        return close(connectionId);
      }
      // From an authenticated connection only presence means anything; the rest is dropped. That
      // includes the keepalive `ping`: receiving it is all it is for, it is neither answered nor relayed.
      // Presence is relayed at most once per PRESENCE_MIN_INTERVAL_MS (no fan-out for what comes faster).
      if (message.type === 'presence' && config.presenceEnabled && presenceLimiter.allow(connectionId, now)) {
        await relay(counted.connection, { cursor: message.cursor, selection: message.selection });
      }
    },

    async wsViolation(connectionId) {
      await close(connectionId);
    },

    async disconnect(connectionId) {
      const connection = await connections.removeConnection(connectionId);
      if (connection && config.presenceEnabled) await relay(connection, { cursor: null, selection: '', gone: true });
    },

    async setupInfo(adminKey) {
      requireAdmin(adminKey);
      const info = await subscriptionInfo('integration');
      // The public connection's subscription is shown only where there is one: elsewhere the answer is what it always was.
      return oauth === undefined ? info : { ...info, connection: await subscriptionInfo('connection') };
    },

    async armWebhook(adminKey) {
      requireAdmin(adminKey);
      return arm('integration');
    },

    async armConnectionWebhook(adminKey) {
      requireAdmin(adminKey);
      if (oauth === undefined) throw new AppError('not_found');
      return arm('connection');
    },

    async createPushToken(adminKey, label) {
      requireAdmin(adminKey);
      if ((await defaultOrgConfig.list(PUSH_TOKEN_PREFIX)).length >= MAX_PUSH_TOKENS) throw new AppError(
        'full',
        // Stryker disable next-line StringLiteral: user-facing prose; clients act on the error code
        'too many push tokens',
      );
      const id = ids.randomId();
      const token = `${id}.${ids.randomId()}`;
      const record: PushTokenRecord = { hash: hashKey(token), label: label.trim().slice(0, MAX_TOKEN_LABEL), createdAt: clock.now() };
      await defaultOrgConfig.set(PUSH_TOKEN_PREFIX + id, JSON.stringify(record));
      // Stryker disable next-line StringLiteral: log text
      log.info('push token created', { id });
      return { id, token };
    },

    async listPushTokens(adminKey) {
      requireAdmin(adminKey);
      const tokens: PushTokenInfo[] = [];
      for (const { key, value } of await defaultOrgConfig.list(PUSH_TOKEN_PREFIX)) {
        const id = key.slice(PUSH_TOKEN_PREFIX.length);
        const { label, createdAt } = JSON.parse(value) as PushTokenRecord;
        tokens.push({ id, label, createdAt, lastUsedAt: lastUseOf(await defaultOrgConfig.get(PUSH_USAGE_PREFIX + id)) });
      }
      return { tokens: tokens.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)) };
    },

    async deletePushToken(adminKey, id) {
      requireAdmin(adminKey);
      if (!ID_FORMAT.test(id)) return;
      await defaultOrgConfig.delete(PUSH_TOKEN_PREFIX + id);
      await defaultOrgConfig.delete(PUSH_USAGE_PREFIX + id);
      // Stryker disable next-line StringLiteral: log text
      log.info('push token deleted', { id });
    },

    async storeConnection(orgId, provider, token) {
      const connection = connectionOf(orgId, provider);
      if (!isConnectionToken(token)) throw new AppError('invalid');
      await orgTokens.put(orgId, connection, token);
      orgConnections.forget(orgId, connection);
      // Stryker disable next-line StringLiteral: log text
      log.info('connection stored', { orgId, provider: connection });
    },

    async removeConnection(orgId, provider) {
      const connection = connectionOf(orgId, provider);
      await orgTokens.delete(orgId, connection);
      orgConnections.forget(orgId, connection);
      // Stryker disable next-line StringLiteral: log text
      log.info('connection removed', { orgId, provider: connection });
    },

    async startNotionInstall() {
      if (oauth === undefined) throw new AppError('not_found');
      const state = ids.randomId();
      // Only the hash is kept: whoever reads the store cannot complete an install that somebody began.
      await deps.config.set(OAUTH_STATE_PREFIX + hashKey(state), clock.now(), OAUTH_STATE_SECONDS);
      return { url: oauth.authorizeUrl(redirectUri, state), state };
    },

    async completeNotionInstall(callback) {
      if (oauth === undefined) throw new AppError('not_found');
      /** `reason` (and at most a status and an error code) is all that is said of a refusal: nothing the browser brought. */
      const refused = (reason: string, data: Record<string, unknown> = {}): { redirectUrl: string } => {
        // Stryker disable next-line StringLiteral: log text
        log.warn('notion install refused', { reason, ...data });
        return { redirectUrl: config.publicBaseUrl + CONNECT_FAILED_PATH };
      };
      const { state, cookieState, code } = callback;
      // The browser that comes back must be the one that began: only it holds the cookie with this state.
      if (state === undefined || cookieState === undefined || !safeEqual(state, cookieState)) return refused('state');
      const stateHash = hashKey(state);
      if ((await deps.config.get(OAUTH_STATE_PREFIX + stateHash)) === undefined) return refused('unknown_state');
      // Single use: the first callback with this state takes it, atomically; it is spent whatever follows.
      if (!(await deps.config.setIfAbsent(OAUTH_USED_PREFIX + stateHash, clock.now(), OAUTH_STATE_SECONDS))) return refused('replayed');
      if (callback.error !== undefined) return refused('denied', { code: oauthErrorCode(callback.error) });
      if (!code) return refused('no_code');
      let grant: NotionGrant;
      try {
        grant = await oauth.exchangeCode(code, redirectUri);
      } catch (error) {
        const failure = error instanceof OAuthExchangeError ? { status: error.status, code: error.code } : {};
        return refused('exchange', { error: errorName(error), ...failure });
      }
      const workspaceId = typeof grant.workspaceId === 'string' ? parseNotionPageId(grant.workspaceId) : undefined;
      if (workspaceId === undefined || !isConnectionToken(grant.accessToken)) return refused('grant');
      // The deployment's own workspace is the default org's: it is not made another org's as well.
      if (workspaceId === config.notionWorkspaceId) return refused('own_workspace');
      // The org of the workspace: the one it is mapped to; a new one for a workspace seen for the first
      // time (taken atomically: two installs of one new workspace at once end up in the same org).
      const mapKey = NOTION_ORG_PREFIX + workspaceId;
      const fresh = NEW_ORG_PREFIX + ids.randomId();
      const created = await deps.config.setIfAbsent(mapKey, fresh);
      const orgId = created ? fresh : ((await deps.config.get(mapKey)) as string);
      await orgTokens.put(orgId, 'notion', grant.accessToken);
      // A refresh token is kept as a token of its own kind; one that came with an earlier grant is not kept beyond it.
      if (isConnectionToken(grant.refreshToken)) await orgTokens.put(orgId, 'notion-refresh', grant.refreshToken);
      else await orgTokens.delete(orgId, 'notion-refresh');
      orgConnections.forget(orgId, 'notion');
      await orgConfig(orgId).set(ORG_WORKSPACE_KEY, workspaceId);
      // Stryker disable next-line StringLiteral: log text
      log.info('notion workspace connected', { orgId, created });
      return { orgId, redirectUrl: config.publicBaseUrl + CONNECTED_PATH };
    },

    async disconnectNotion(orgId) {
      const space = notionSpaceOf(orgId);
      // The mapping first: from here on the workspace's events are nobody's.
      const workspaceId = await space.get(ORG_WORKSPACE_KEY);
      // Stryker disable next-line ConditionalExpression: equivalent, no org is mapped under the key of "no workspace", so nothing is deleted for it either way
      if (workspaceId !== undefined) {
        const mapKey = NOTION_ORG_PREFIX + workspaceId;
        // (Only its own mapping: a workspace that meanwhile belongs to another org stays that org's.)
        if ((await deps.config.get(mapKey)) === orgId) await deps.config.delete(mapKey);
      }
      await space.delete(ORG_WORKSPACE_KEY);
      await deps.config.delete(WATCHERS_PREFIX + orgId);
      for (const { key } of await space.list(WATCH_PREFIX)) await space.delete(key);
      await orgTokens.delete(orgId, 'notion');
      await orgTokens.delete(orgId, 'notion-refresh');
      orgConnections.forget(orgId, 'notion');
      // Stryker disable next-line StringLiteral: log text
      log.info('notion workspace disconnected', { orgId });
    },

    async addWatchedPage(orgId, page) {
      const space = notionSpaceOf(orgId);
      const pageId = watchedPageId(page);
      if ((await space.get(ORG_WORKSPACE_KEY)) === undefined) throw new AppError('not_found');
      const pages = await watchedPages(orgId);
      if (!pages.includes(pageId)) {
        if (pages.length >= MAX_WATCHED_PAGES) throw new AppError('full');
        // One entry per page: two pages added at the same moment are both kept.
        await space.set(WATCH_PREFIX + pageId, clock.now());
      }
      // From now on the sweep gives the org its turns.
      await deps.config.set(WATCHERS_PREFIX + orgId, clock.now());
      return { pages: await watchedPages(orgId) };
    },

    async removeWatchedPage(orgId, page) {
      await notionSpaceOf(orgId).delete(WATCH_PREFIX + watchedPageId(page));
      return { pages: await watchedPages(orgId) };
    },

    async listWatchedPages(orgId) {
      notionSpaceOf(orgId);
      return { pages: await watchedPages(orgId) };
    },
  };
}
