/**
 * Ports (hexagonal architecture). The application layer (src/app) depends only on
 * these interfaces; adapters in src/adapters (AWS / Notion / Claude) and
 * src/local (in-memory) implement them.
 */
import type { Language } from './language.js';
import type { BillingEvent, PaidPlan, Subscription } from './billing.js';
import type {
  AiResult,
  BoardItem,
  BoardEvent,
  BoardPatch,
  ServerMessage,
  DetectedMeetingBlock,
  Meeting,
  MeetingSource,
  SourceTranscript,
  TranscriptSegment,
} from './types.js';
import type { NoteBlock } from './results.js';

export interface Clock {
  /** Current time as ISO-8601 string. */
  now(): string;
}

export interface IdGenerator {
  /** URL-safe random id (>= 128 bits of entropy) for meeting ids and keys. */
  randomId(): string;
}

export interface MeetingRepository {
  getMeeting(id: string): Promise<Meeting | undefined>;
  /** Creates the meeting. Returns false (and writes nothing) if `sourceKey` is already bound to a meeting. */
  createMeeting(meeting: Meeting, sourceKey: string | undefined): Promise<boolean>;
  /** Meeting id bound to a source key (e.g. `notion:<blockId>`), if any. */
  findMeetingIdBySource(sourceKey: string): Promise<string | undefined>;
  /**
   * Atomically stores the meeting record and the given changed items
   * (whole-board optimistic lock). Succeeds only if the stored
   * `Meeting.writeCount` equals `expectedWriteCount`; otherwise writes nothing
   * and returns false. Callers pass `meeting.writeCount = expectedWriteCount + 1`.
   * At most 90 items per commit (stored and removed together). When `event` is given it is stored in
   * the same transaction for replay. `removedItemIds` (second audit, N1) are deleted for real in the same
   * transaction (purged tombstones); an id that is not stored is ignored.
   * A meeting's org never changes: a commit whose `meeting.orgId` is not the stored one writes nothing and
   * returns false, like a stale one.
   */
  commit(meeting: Meeting, expectedWriteCount: number, items: BoardItem[], event?: BoardEvent, removedItemIds?: string[]): Promise<boolean>;
  /** Replay events with revision > afterRevision, ascending, at most `limit`. */
  listEvents(meetingId: string, afterRevision: number, limit: number): Promise<BoardEvent[]>;
  /** Deletes every stored replay event of the meeting and nothing else (second audit, N6). Idempotent. */
  deleteEvents(meetingId: string): Promise<void>;
  /**
   * Hard-deletes everything stored for the meeting (meta, items, segments, events,
   * connections, source binding, live-index row). Idempotent.
   *
   * Third audit: safe to interrupt. The meeting record goes FIRST (from then on `getMeeting` is
   * undefined and every commit fails) and, in the same step, the meeting is noted as pending deletion
   * (`listPendingDeletions`); then the remaining rows are deleted, at most about `maxRows` of them per
   * call (absent = all), and the note is removed once nothing is left. Resolves true when the meeting
   * is gone completely, false when rows are left for a later call.
   */
  deleteMeeting(meetingId: string, maxRows?: number): Promise<boolean>;
  /**
   * The meetings whose deletion began but has not finished (third audit), each with the org it belonged
   * to; the sweep finishes them.
   */
  listPendingDeletions(): Promise<PendingDeletion[]>;

  /**
   * Ids of the meetings whose stored status is 'live' (in no particular order): a meeting
   * is listed from `createMeeting` until the `commit` that stores it as 'ended'.
   */
  listLiveMeetingIds(): Promise<string[]>;

  /**
   * One page of the meetings of ONE org, newest first (by `createdAt`): at most `limit` (1..100) of them.
   * `next` is present when there are more, and is what to pass as `cursor` for the page after this one.
   * Never returns a meeting of another org, whatever the cursor: a cursor only ever says where in the
   * org's own list to go on. A meeting is listed from `createMeeting` until `deleteMeeting` begins.
   * Rejects for a value that is not an org id, a limit outside the range and a cursor it did not hand out.
   */
  listMeetings(orgId: string, limit: number, cursor?: string): Promise<MeetingPage>;

  listItems(meetingId: string): Promise<BoardItem[]>;

  listSegments(meetingId: string): Promise<TranscriptSegment[]>;
  putSegments(meetingId: string, segments: TranscriptSegment[]): Promise<void>;
}

/** A meeting whose deletion has not finished: all that is left to know of it. */
export interface PendingDeletion {
  meetingId: string;
  orgId: string;
}

export interface MeetingPage {
  meetings: Meeting[];
  next?: string;
}

/** A registered (authenticated) WebSocket connection. */
export interface Connection {
  connectionId: string;
  meetingId: string;
  /** Opaque id shown to other participants instead of the raw connection id. */
  peer: string;
  /** Display name given at auth (validated, max 40 chars). */
  name: string;
}

export interface ConnectionRepository {
  /** Registers an authenticated connection. */
  addConnection(connection: Connection): Promise<void>;
  getConnection(connectionId: string): Promise<Connection | undefined>;
  /** Removes it and returns what was stored (undefined when unknown). */
  removeConnection(connectionId: string): Promise<Connection | undefined>;
  listConnections(meetingId: string): Promise<Connection[]>;
  /**
   * Counts a message from a not-yet-authenticated connection and returns the new count
   * (used to drop connections that never authenticate; entries expire on their own).
   */
  countUnauthenticated(connectionId: string): Promise<number>;
  /**
   * Third audit, R1: counts `weight` frames against a REGISTERED connection, atomically and in one round
   * trip, and returns the connection with the frames counted so far in the window that started at
   * `windowStartMs` (epoch ms; a connection whose stored window is another one starts again at `weight`).
   * Undefined, and nothing stored, for a connection that is not registered.
   */
  countFrame(connectionId: string, windowStartMs: number, weight: number): Promise<{ connection: Connection; frames: number } | undefined>;
}

/** Pushes messages to connected browsers. */
export interface Broadcaster {
  /** Returns false when the connection is gone (caller should remove it). */
  send(connectionId: string, message: ServerMessage): Promise<boolean>;
  /** Force-closes a connection (no-op when already gone). */
  close(connectionId: string): Promise<void>;
}

/** Schedules the next poll tick for a meeting (SQS delay queue in AWS). */
export interface TickScheduler {
  /**
   * `seq` is the `Meeting.tickSeq` the tick is meant for; it is handed back to
   * `app.tick(meetingId, seq)`. Delivery is at-least-once: duplicates are fine.
   */
  scheduleTick(meetingId: string, delaySeconds: number, seq: number): Promise<void>;
}

/** Notion (or any other) workspace access. */
export interface NotionGateway {
  /** Most recently edited meeting-notes blocks visible to the integration (for the periodic sweep). */
  listRecentMeetingBlocks(limit: number): Promise<DetectedMeetingBlock[]>;
  /**
   * Finds the meeting-notes blocks of a page: its top-level children, the page
   * itself (a full-page meeting note IS the page) and the hinted blocks
   * (`blockIds`, e.g. from a webhook; may be nested anywhere in the page).
   * Each block is reported once.
   * When the workspace says, definitely, that the page is not there for this connection (the token is
   * not valid, the page is not shared with it, there is no such page), it rejects with an error whose
   * `status` is 401, 403 or 404 (see `isDefinitelyUnreadable`); any other failure may pass by itself.
   */
  findMeetingBlocks(pageId: string, blockIds?: string[]): Promise<DetectedMeetingBlock[]>;
  /** Reads the current transcript of a meeting-notes block. */
  fetchTranscript(blockId: string): Promise<SourceTranscript>;
  /**
   * Posts the live board link next to the meeting block so participants can open the
   * board: appended to the children of `parentId`, right after block `blockId`. When
   * `parentId === blockId` (full-page meeting note) it is appended to the page itself.
   * With `embed`, an embed block showing the board inside the page follows the link.
   * `language`: that of the words before the link (Japanese when not said).
   * Rejects when `parentId` is ''. Returns the ids of the blocks it created.
   */
  postBoardLink(parentId: string, blockId: string, url: string, embed?: boolean, language?: Language): Promise<string[]>;
  /**
   * Rewrites a previously posted callout to carry a new link (after key rotation), in place: with `embed`
   * a posted embed block is rewritten too, without it a posted embed block is removed. No block is added.
   */
  updateBoardLink(calloutBlockIds: string[], url: string, embed?: boolean, language?: Language): Promise<void>;
  /** Removes a previously posted callout (after meeting deletion). Missing blocks are ignored. */
  removeBoardLink(calloutBlockIds: string[]): Promise<void>;
  /**
   * Writes the results section of a meeting (results.ts) to the end of page `pageId`, in place of the one
   * written before: deletes exactly the blocks `previousBlockIds` (the ids an earlier call returned;
   * blocks that are gone are ignored) and no other block of the page, then appends `blocks` in one
   * request. Returns the ids of the blocks it created, in order. Rejects, before any request, for more
   * than MAX_NOTE_BLOCKS blocks; rejects without having appended anything when a block cannot be deleted.
   */
  writeResults(pageId: string, previousBlockIds: string[], blocks: NoteBlock[]): Promise<string[]>;
  /**
   * Whether this connection can read page `pageId` (the person it belongs to shared the page with it).
   * False when Notion says the page is not there for it; rejects when Notion cannot be asked (and, before
   * any request, when `pageId` is not a Notion id).
   */
  canReadPage(pageId: string): Promise<boolean>;
  /**
   * The title of page `pageId` as this connection sees it (the same request as `canReadPage`); undefined
   * when it cannot read the page or the page has none. Rejects as `canReadPage` does.
   */
  pageTitle(pageId: string): Promise<string | undefined>;
}

/** A huddle thread: the channel and the timestamp of the huddle thread message. */
export interface SlackHuddleRef {
  channelId: string;
  messageTs: string;
}

/** How far the search of a huddle thread for the huddle's transcript file has come (fourth audit, S1 / S5). */
export interface SlackThreadProgress {
  /** The transcript file, once Slack named it ('' = not found yet). Once known it is the only file ever read. */
  transcriptFileId: string;
  /** Timestamp of the last thread reply searched so far ('' = none): the next search carries on after it. */
  searchedTs: string;
}

/** What one read of a huddle returns: its transcript, and how far the search for the transcript file has come. */
export interface SlackHuddleTranscript extends SourceTranscript, SlackThreadProgress {}

/** Slack workspace access (Web API with the bot token). Every method rejects when an id is not a Slack id / timestamp. */
export interface SlackGateway {
  /**
   * Reads the huddle thread: whether the huddle still runs, its name, and the transcript Slack has for it
   * so far (none while Slack offers none, e.g. without AI huddle notes). Speakers are display names.
   * `progress` is what the previous read of this huddle returned (absent = the first read): the transcript
   * is read from `progress.transcriptFileId` when that is set, and from no other file.
   * Rejects when the thread cannot be read or is not a huddle thread.
   */
  fetchHuddle(huddle: SlackHuddleRef, progress?: SlackThreadProgress): Promise<SlackHuddleTranscript>;
  /*
   * The three calls about the board link make ONE attempt with a short deadline and never wait out a rate
   * limit (fourth audit, S3 / S4): they run in the http function too, and a link that could not be
   * written is settled later by the tick.
   */
  /** Posts the board link as a reply in the huddle thread. Returns the timestamp of the reply. */
  postBoardLink(huddle: SlackHuddleRef, url: string): Promise<string>;
  /** Rewrites a previously posted reply to carry a new link (after key rotation). A reply that is gone is ignored. */
  updateBoardLink(channelId: string, replyTs: string, url: string): Promise<void>;
  /** Removes a previously posted reply (after meeting deletion). A reply that is gone is ignored. */
  removeBoardLink(channelId: string, replyTs: string): Promise<void>;
}

export interface SummarizerInput {
  meetingTitle: string;
  summary: string;
  /** Current "next to decide" suggestion ('' when none). */
  nextUp: string;
  /** Non-deleted items plus tombstones (so the model knows what not to re-add). */
  items: BoardItem[];
  /** Short tail of already-summarized transcript, for context. */
  contextSegments: TranscriptSegment[];
  /** New or changed transcript segments to digest. */
  newSegments: TranscriptSegment[];
  /** True on the final pass after the meeting ended. */
  final: boolean;
}

export interface Summarizer {
  summarize(input: SummarizerInput): Promise<AiResult>;
}

/** Small key/value config store (webhook verification token etc.). */
export interface ConfigStore {
  get(key: string): Promise<string | undefined>;
  /** Sets the value only if absent. Returns true if written. With `ttlSeconds` the entry expires by itself. */
  setIfAbsent(key: string, value: string, ttlSeconds?: number): Promise<boolean>;
  /** Sets or replaces the value. With `ttlSeconds` the entry expires by itself. */
  set(key: string, value: string, ttlSeconds?: number): Promise<void>;
  /** Keys starting with `prefix` and their values (small sets only, e.g. push tokens). */
  list(prefix: string): Promise<Array<{ key: string; value: string }>>;
  /** Removes the value (no-op when absent). */
  delete(key: string): Promise<void>;
  /**
   * Atomic counter (second audit, N10b): adds one to the counter `key` and returns the new count (1 for a
   * counter that does not exist or has expired). The expiry is set when the counter is created and never
   * moved. Counters and values live in the same key space but are different things: `get` / `list` do not
   * see a counter.
   */
  increment(key: string, ttlSeconds: number): Promise<number>;
  /** The count of counter `key`: 0 for one that does not exist or has expired. Changes nothing. */
  counter(key: string): Promise<number>;
  /**
   * Exactly-once metering. Moves counter `part` from `from` to `to` and adds `to - from` to counter
   * `total`, both in ONE atomic step, and resolves true; when `part` is not at `from` (0 = it does not
   * exist) nothing is changed and it resolves false. So whoever repeats a step that was done already
   * changes nothing, and concurrent steps on different parts of one total are all counted (no lost
   * update). Requires whole numbers with `0 <= from < to` (rejects otherwise, before anything is written).
   * The expiry of each counter is set when it is created and never moved.
   */
  advance(part: string, from: number, to: number, total: string, ttlSeconds: number): Promise<boolean>;
  /**
   * Removes the value only if what is stored equals `expected`, atomically. Resolves whether it removed
   * it: false, and nothing changed, for another value, for no value, for one that expired and for a counter.
   */
  deleteIfEquals(key: string, expected: string): Promise<boolean>;
  /**
   * Stores `value` in place of `expected`, atomically: only if what is stored equals `expected`. Resolves
   * whether it did: false, and nothing changed, for another value, for no value, for one that expired and
   * for a counter. So what was removed meanwhile is never brought back. The expiry of the entry stays.
   */
  replace(key: string, expected: string, value: string): Promise<boolean>;
  /** Every key starting with `prefix` that holds a value or a counter now (one that expired holds nothing), sorted. */
  keys(prefix: string): Promise<string[]>;
}

/**
 * The store as the application is given it: the system-wide key space (what belongs to the deployment,
 * not to a customer), and through `forOrg` the key space of each org.
 *
 * Key spaces are apart by construction, not by naming: whatever key or prefix is used in one org's, it
 * cannot read, list, replace, count or delete an entry of another org's or a system-wide one, and the
 * other way round. One exception, for the data stored before there were orgs: the key space of
 * `DEFAULT_ORG_ID` IS the system-wide one (its entries were written there, and are still found there).
 */
export interface SystemConfigStore extends ConfigStore {
  /** The key space of one org. Throws `InvalidOrgIdError` for a value that is not an org id. */
  forOrg(orgId: string): ConfigStore;
}

/** Whose workspace a connection is to. */
export const CONNECTION_PROVIDERS = ['notion', 'slack'] as const;
export type ConnectionProvider = (typeof CONNECTION_PROVIDERS)[number];

/**
 * What a row of the token store may hold: the access token of a connection, or the refresh token Notion
 * hands out next to an access token (`notion-refresh`). A refresh token is a token of its own, in a row
 * of its own, bound to its own kind: it is never read as an access token, and no gateway is made from it.
 * `plan-interest` is the one row that is no token: the e-mail address a person left to be told when paid
 * plans begin (app/interest.ts). It is personal data, and is kept exactly like a token for that reason:
 * ciphertext only, bound to its org and user, gone with the person and with the account.
 */
export const TOKEN_KINDS = [...CONNECTION_PROVIDERS, 'notion-refresh', 'plan-interest'] as const;
export type TokenKind = (typeof TOKEN_KINDS)[number];

/**
 * The access tokens of the connections. A connection belongs to ONE user of ONE org (account): there is
 * one token per org, user and kind, kept so that nothing but exactly that org and user can get it back:
 * an adapter stores ciphertext only, bound to the org, the user and the kind it was stored for. The
 * tokens of `DEFAULT_ORG_ID` are not kept here (they are the deployment's secrets).
 * Every method throws `InvalidOrgIdError` / `InvalidUserIdError` for a value that is not such an id.
 */
export interface OrgTokenStore {
  /** Stores the token, replacing the one stored before. */
  put(orgId: string, userId: string, provider: TokenKind, token: string): Promise<void>;
  /**
   * The stored token; undefined when the user has none for the provider. Rejects (and returns nothing)
   * when what is stored was not stored for exactly this org, user and provider, or cannot be read.
   */
  get(orgId: string, userId: string, provider: TokenKind): Promise<string | undefined>;
  /** Removes the token (no-op when absent). */
  delete(orgId: string, userId: string, provider: TokenKind): Promise<void>;
  /** Removes every token kept for the org, whoever of (the org is erased): none is left under its name. */
  deleteAll(orgId: string): Promise<void>;
}

/**
 * The workspaces as the users of the orgs are connected to them: for each org and user, the gateway that
 * acts with THAT user's access token, and with no other. A user who has no connection to a provider gets
 * undefined: never the gateway of another user of the org, of another org, or the default org's.
 * `DEFAULT_ORG_ID` is the deployment itself: its gateways are the deployment's own, whatever user is named.
 * Throws `InvalidOrgIdError` / `InvalidUserIdError` for a value that is not such an id (any other org).
 *
 * A gateway may be remembered for a while (`CONNECTION_CACHE_SECONDS` in the adapter): a connection that
 * is removed or replaced elsewhere stops being used within that time; `forget` ends it here at once.
 */
export interface OrgConnections {
  notionFor(orgId: string, userId: string): Promise<NotionGateway | undefined>;
  slackFor(orgId: string, userId: string): Promise<SlackGateway | undefined>;
  /** Drops what is remembered of the user's connection to the provider: the next use reads it afresh. */
  forget(orgId: string, userId: string, provider: ConnectionProvider): void;
}

/** What Notion grants when a person authorises the public connection. Every field is as Notion sent it. */
export interface NotionGrant {
  accessToken: string;
  /** Absent when Notion sent none. */
  refreshToken?: string;
  /** The workspace the token is for (`workspace_id`). */
  workspaceId: string;
  /** The person who authorised (`owner.user.id`): who signs in. */
  userId: string;
  /** That person's name as Notion shows it (`owner.user.name`); absent when Notion sent none. */
  userName?: string;
}

/**
 * The public (OAuth) connection of the deployment at Notion: the one integration every customer
 * authorises. It knows the client id and the client secret; nothing else does.
 */
export interface NotionOAuthClient {
  /** The page at Notion on which a user authorises the connection; Notion sends the browser back to `redirectUri` with `state`. */
  authorizeUrl(redirectUri: string, state: string): string;
  /**
   * Exchanges an authorization code for the grant. `redirectUri` is the one the code was issued for.
   * Rejects with `OAuthExchangeError` (core/oauth.ts) when Notion refuses, does not answer in time or
   * answers without a token, a workspace or the person who authorised: its fields are a status and a
   * short code, never a secret.
   */
  exchangeCode(code: string, redirectUri: string): Promise<NotionGrant>;
}

/* ---------- Meeting source providers (docs/architecture.html, ADR-23) ---------- */

/** What the app needs to know of something a provider found, to decide whether it gets a board. */
export interface Detection {
  /** Only what runs ('in_progress') or ended a moment ago ('ended') is worth a board. */
  state: 'not_started' | 'in_progress' | 'ended';
  /** ISO time of the last activity ('' when unknown). */
  lastActivityAt: string;
}

/**
 * What differs between meeting sources without being an operation, declared once per provider. The flows
 * of the application ask this record (and whether a provider has its optional parts) and never the name
 * of a provider.
 */
export interface SourceCapabilities {
  /**
   * Whether the speaker of a transcript line is what the source stored for the line (a changed speaker is
   * a changed line). False: it is a display name looked up at read time, which people choose for
   * themselves: it is no part of a line's identity (only a changed text stores the line again).
   */
  stableSpeakers: boolean;
  /**
   * Whether nobody is handed the board link but the source: it is then owed from the creation of the
   * meeting until it is posted there, and the provider can post it later. False: whoever asked for the
   * detection is handed the link as well; it is posted once, at creation.
   */
  linkOnlyAtSource: boolean;
}

/** The config-store keys under which what is watched of one kind of resource is kept (config.ts, WATCH_KEYS). */
export interface WatchKeys {
  /** In the account's key space: `<watch><resource id>` = `{ userId, createdAt }`. */
  watch: string;
  /** System-wide: `<claim><resource id>` = `{ orgId, userId }`, the ONE account that watches the resource. */
  claim: string;
  /**
   * In the account's key space: `<claimed><resource id>` = when the account set out to take the claim.
   * Written before the claim and removed after it, so that every claim an account holds is found in
   * the account itself, also one whose place on the list was never written.
   */
  claimed: string;
  /** System-wide: `<watchers><org id>`, the accounts the sweep goes through. */
  watchers: string;
  /** In the account's key space: where the account's turn in the sweep goes on. */
  cursor: string;
  /** System-wide: which account's turn the sweep goes on with. */
  sweepCursor: string;
  /** In the account's key space: `<unreadable><resource id>` = since when the resource cannot be read. */
  unreadable: string;
}

/**
 * A kind of resource of a source that an account can register to be watched for meetings (a Notion page).
 * `S`: the meeting source that names such a resource. `D`: what is found in one.
 */
export interface WatchedResourceKind<S extends MeetingSource = MeetingSource, D extends Detection = Detection> {
  keys: WatchKeys;
  /** The id of the resource a person named (an id, a URL); undefined for what names none. */
  parse(reference: string): string | undefined;
  /** The resource at the source, for a person to open. */
  url(resourceId: string): string;
  /**
   * Whether the connection of user `userId` of org `orgId` can read the resource, asked now. False for a
   * user without a connection, too; rejects when the source could not be asked.
   */
  canRead(orgId: string, userId: string, resourceId: string): Promise<boolean>;
  /**
   * The title of the resource as the connection of user `userId` of org `orgId` sees it; undefined for a
   * user without a connection, a resource that connection cannot read, or one without a title.
   */
  titleOf(orgId: string, userId: string, resourceId: string): Promise<string | undefined>;
  /** Whether a failed read says, definitely, that the resource is not there for the connection it was read with. */
  isGone(error: unknown): boolean;
  /** Whether a meeting source names a resource of this kind. */
  covers(source: MeetingSource): source is S;
  /** The resource a meeting source is in. */
  idOf(source: S): string;
  /** What is found in the resource now, read with the connection of user `userId` of org `orgId`. `hints`: ids named by an event. */
  find(orgId: string, userId: string, resourceId: string, hints?: string[]): Promise<D[]>;
}

/** A meeting whose source is of type `S`. */
export type SourcedMeeting<S extends MeetingSource> = Meeting & { source: S };

/**
 * A meeting source: everything the application does with one kind of source (Notion meeting notes, Slack
 * huddles), behind one interface. `S`: its `MeetingSource`. `D`: what its detection finds.
 * The registry (src/app/sources) maps `MeetingSource.type` to its provider; a push meeting has none.
 */
export interface MeetingSourceProvider<S extends MeetingSource = MeetingSource, D extends Detection = Detection> {
  type: S['type'];
  capabilities: SourceCapabilities;
  /** How long detection leaves a source alone after its board was deleted (the lifetime of the deletion mark). */
  deletedMarkSeconds: number;

  /* Detection: from something found to a meeting. */
  /** The source of the meeting to create for what was found. */
  sourceOf(found: D): S;
  /** Its title ('' when it has none). */
  titleOf(found: D): string;
  /** The key a board is bound to its source by. */
  sourceKey(orgId: string, source: S): string;
  /** Every key the source may be known by: `sourceKey` first, then older forms under which a board or a deletion mark may still be stored. */
  sourceKeys(orgId: string, source: S): string[];
  /** Whether one more board of this source may go live for the org. When not, it says so in the log. */
  hasRoom(orgId: string, source: S): Promise<boolean>;
  /** Posts the board link where the participants will find it, with the connection of user `userId` of org `orgId`. Returns what it posted it as. */
  postLink(orgId: string, userId: string, found: D, url: string): Promise<string[]>;
  /** What the deployment's own workspace has now, for a source that can be asked (the sweep asks). */
  poll?(): Promise<D[]>;
  /** The kind of resource accounts watch, for a source that has one. */
  resources?: WatchedResourceKind<S, D>;

  /* A meeting of this source. */
  /** What the source has for the meeting now. */
  fetchTranscript(meeting: SourcedMeeting<S>): Promise<SourceTranscript>;
  /** Writes `url` where the meeting's link is at the source: rewrites what was posted (or posts it, `linkOnlyAtSource`). Returns what it is posted as. */
  writeLink(meeting: SourcedMeeting<S>, url: string): Promise<string[]>;
  /** Removes the posted link. Only for a meeting whose link was posted. */
  removeLink(meeting: SourcedMeeting<S>): Promise<void>;
  /** Results written back to the source, for a source that takes them. */
  results?: {
    /** The operator's switch. */
    enabled: boolean;
    /** Whether the meeting has a place for its results. */
    placeOf(meeting: SourcedMeeting<S>): boolean;
    /** Writes the results in place of what was written before (`Meeting.resultBlockIds`). Returns what it wrote them as. */
    write(meeting: SourcedMeeting<S>, blocks: NoteBlock[]): Promise<string[]>;
  };
}

/** The providers by the source type they are for. */
export interface SourceRegistry {
  register<S extends MeetingSource, D extends Detection>(provider: MeetingSourceProvider<S, D>): void;
  /** The provider of a source; undefined for a source that has none (a push meeting). */
  find(source: MeetingSource): MeetingSourceProvider | undefined;
  /** The provider of a source that is known to have one. */
  of(source: MeetingSource): MeetingSourceProvider;
  all(): MeetingSourceProvider[];
}

/* ---------- Identity providers (sign-in) ---------- */

/** A person as an identity provider vouches for them, and the connection it granted with the sign-in. */
export interface VerifiedPerson {
  /** The person's id at the provider, normalised. */
  subject: string;
  /** The person's name as the provider shows it ('' when it sent none). */
  name: string;
  accessToken: string;
  /** Absent when the provider sent none. */
  refreshToken?: string | undefined;
}

/** Why an identity provider did not vouch: a short reason, and what else may be logged of it (never a secret). */
export interface IdentityRefusal {
  refused: string;
  data: Record<string, unknown>;
}

/** Who signs people in: the authorize URL to send the browser to, and what its callback proves. */
export interface IdentityProvider {
  /** The page at the provider on which a person authorises; the provider sends the browser back to `redirectUri` with `state`. */
  authorizeUrl(redirectUri: string, state: string): string;
  /** Exchanges the callback's code for the person it proves. Never rejects for what the provider answered. */
  verify(code: string, redirectUri: string): Promise<VerifiedPerson | IdentityRefusal>;
}

/**
 * The payment provider (Stripe; src/adapters/stripe-http.ts), as the application asks it. Provider
 * independent: ids are the provider's and opaque here, a plan is one of ours (which price stands for it is
 * the adapter's business), and so is the event of a webhook request (`BillingEvent`).
 * Every method that calls the provider rejects with a `BillingError` (a status and a short code, nothing
 * else) when the provider did not do what was asked.
 */
export interface BillingGateway {
  /** Makes a customer for account `accountId` (which the customer is labelled with) and resolves with its id. Asked twice, it makes two: the caller keeps one. */
  createCustomer(accountId: string): Promise<string>;
  /**
   * Begins the purchase of a subscription to `plan` for the customer, on a payment page of the provider:
   * resolves with the address of that page, shown in `language`. The provider sends the browser back to `successUrl` or `cancelUrl`.
   */
  createCheckout(input: { customerId: string; accountId: string; plan: PaidPlan; language: Language; successUrl: string; cancelUrl: string }): Promise<string>;
  /** The address of the provider's page on which the customer manages the subscription, the card and the invoices, shown in `language`; it leads back to `returnUrl`. */
  createPortal(input: { customerId: string; language: Language; returnUrl: string }): Promise<string>;
  /** The subscription as it is NOW; undefined when the provider knows none with this id. */
  subscription(id: string): Promise<Subscription | undefined>;
  /** Ends the subscription at once; resolves with what it is afterwards. */
  cancelSubscription(id: string): Promise<Subscription>;
  /** Deletes the customer and what the provider holds of it (its subscriptions end with it). A customer that is gone already is fine. */
  deleteCustomer(id: string): Promise<void>;
  /** The same provider, with ONE deadline for everything asked of what this returns: `ms` from now, all its requests together. After it, every request fails at once. */
  within(ms: number): BillingGateway;
  /** Whether a webhook request (its body as it was sent, and its signature header) was signed by the provider, not long before or after `nowMs`. */
  verify(rawBody: string, signatureHeader: string | undefined, nowMs: number): boolean;
  /** What the body of a VERIFIED webhook request says that is acted on; undefined when it is nothing of the kind. Never throws. */
  eventOf(rawBody: string): BillingEvent | undefined;
}

export interface Logger {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}
