/**
 * Application layer: every use case of the system, depending only on ports.
 */
import { accessFor, hashKey, safeEqual } from '../core/auth.js';
import { applyAiResult, applyHumanOp } from '../core/board.js';
import type { BoardState } from '../core/board.js';
import { parseNotionPageId, parseWebhook, verifySignature } from '../core/notion.js';
import type {
  Broadcaster,
  Clock,
  ConfigStore,
  Connection,
  ConnectionRepository,
  IdGenerator,
  Logger,
  MeetingRepository,
  NotionGateway,
  Summarizer,
  TickScheduler,
} from '../core/ports.js';
import {
  chainRecovery,
  currentSegments,
  diffTranscript,
  lifecycleDecision,
  shouldSummarize,
  summarizeRetryDue,
  takeBatch,
  tickClaim,
} from '../core/transcript.js';
import type { LifecycleArgs } from '../core/transcript.js';
import type {
  AiResult,
  ApplyOutcome,
  BoardEvent,
  BoardItem,
  BoardSnapshot,
  DetectedMeetingBlock,
  HumanOp,
  Meeting,
  MeetingSource,
  ServerMessage,
  SourceTranscript,
  TranscriptSegment,
} from '../core/types.js';
import { toEvent, toPatch, toSnapshot } from '../core/wire.js';
import {
  DELETED_SOURCE_PREFIX,
  EVENTS_PAGE_SIZE,
  HANDSHAKE_ARMED_KEY,
  HANDSHAKE_WINDOW_SECONDS,
  ID_FORMAT,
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
  SWEEP_LIMIT,
  TRANSCRIPT_MAX_PAGE_SIZE,
  TRANSCRIPT_PAGE_CHARS,
  TRANSCRIPT_PAGE_SIZE,
  VERIFICATION_TOKEN_KEY,
  WEBHOOK_REPLAY_SECONDS,
  WEBHOOK_SEEN_PREFIX,
} from './config.js';
import type { AppConfig } from './config.js';
import { AppError } from './errors.js';
import { displayName, parseClientMessage, RelayLimiter } from './ws.js';
import type { ParsedFrame } from './ws.js';

export interface Deps {
  meetings: MeetingRepository;
  connections: ConnectionRepository;
  broadcaster: Broadcaster;
  scheduler: TickScheduler;
  notion: NotionGateway;
  summarizer: Summarizer;
  config: ConfigStore;
  clock: Clock;
  ids: IdGenerator;
  log: Logger;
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

export interface App {
  /**
   * Notion webhook (SEC-5). A handshake (`verification_token`) is accepted only while the window
   * opened by `armWebhook` is open: it replaces the stored token and closes the window; otherwise
   * `unauthorized`. Every other body must carry a valid signature of the stored token
   * (`unauthorized` otherwise). Events that are older than 48 h (or carry no usable timestamp), and
   * events whose id was already seen within 48 h, are ignored. Throws `invalid` for a body that is not JSON.
   */
  handleWebhook(rawBody: string, signatureHeader: string | undefined): Promise<WebhookResult>;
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
  /** Replay events with revision > `after`, oldest first, at most EVENTS_PAGE_SIZE; `more` when further ones exist. */
  getEvents(meetingId: string, key: string | undefined, after: number): Promise<{ events: BoardEvent[]; more: boolean }>;
  applyOp(meetingId: string, key: string | undefined, editor: string, op: HumanOp): Promise<{ outcome: OpOutcome }>;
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
   * once, every connection of the meeting is closed and the Notion callout is rewritten (best
   * effort). The new link is returned this once.
   */
  rotateKeys(meetingId: string, credential: string | undefined): Promise<{ url: string }>;
  /**
   * Erasure (SEC-2), with the meeting key or the admin key: everything stored for the meeting is
   * deleted, its connections are closed and the Notion callout is removed (best effort). For a
   * Notion meeting a tombstone (`deleted-source:<sourceKey>`, no content) keeps detection from
   * creating a new board for the same block while it could still be picked up
   * (`recentlyEndedWindowSeconds + maxDurationSeconds`); `createMeetingManually` with the page overrides it.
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
  disconnect(connectionId: string): Promise<void>;
  setupInfo(adminKey: string | undefined): Promise<{ verificationToken?: string; webhookUrl: string }>;
  /**
   * Opens the window (HANDSHAKE_WINDOW_SECONDS) in which the next Notion handshake is accepted
   * and replaces the stored verification token. Do this right before (re-)verifying the
   * subscription in Notion.
   */
  armWebhook(adminKey: string | undefined): Promise<{ armedUntil: string }>;
  /** A new revocable push token (SEC-4). `token` is shown this once; only its hash is stored. */
  createPushToken(adminKey: string | undefined, label: string): Promise<{ id: string; token: string }>;
  listPushTokens(adminKey: string | undefined): Promise<{ tokens: PushTokenInfo[] }>;
  /** Idempotent. */
  deletePushToken(adminKey: string | undefined, id: string): Promise<void>;
}

/** What one optimistic write wants to store. */
interface Change {
  set: Partial<Meeting>;
  items: BoardItem[];
  /** Whether client-visible meeting-level fields change. */
  meetingChanged: boolean;
  /** Who caused it (stored with the replay event): 'AI' or the editor's display name. */
  by: string;
}

/** Author of everything that no human did (see `displayName`: no human can carry this name). */
const AI = 'AI';

interface PushTokenRecord {
  hash: string;
  label: string;
  createdAt: string;
}

interface PushUsage {
  /** UTC day (`YYYY-MM-DD`) that `count` belongs to. */
  day: string;
  count: number;
  lastUsedAt: string;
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
  const { meetings, connections, broadcaster, scheduler, notion, summarizer, clock, ids, log } = deps;
  if (config.adminKey !== '' && config.adminKey.length < MIN_ADMIN_KEY_LENGTH) {
    // Stryker disable next-line StringLiteral: prose
    throw new Error(`the admin key must have at least ${MIN_ADMIN_KEY_LENGTH} characters`);
  }

  const boardUrl = (meetingId: string, key: string): string => `${config.publicBaseUrl}/#/m/${meetingId}/${key}`;
  const nowMs = (): number => Date.parse(clock.now());
  const presenceLimiter = new RelayLimiter(PRESENCE_MIN_INTERVAL_MS, PRESENCE_TRACKED_CONNECTIONS);

  const aiPausedOf = (meeting: Meeting): BoardSnapshot['meeting']['aiPaused'] =>
    meeting.llmCalls >= config.maxLlmCallsPerMeeting ? 'budget' : '';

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
   * Optimistic read-modify-write of a meeting: `step` sees the fresh meeting and
   * says what to store; on a lost race it is replayed on the newer state.
   * Only for client-visible changes it bumps `revision`, stores a replay event and
   * broadcasts a patch to the meeting's (authenticated) connections.
   * Resolves undefined when the meeting does not exist.
   */
  async function tryTransact<T>(
    meetingId: string,
    step: (meeting: Meeting) => Promise<Step<T>>,
  ): Promise<{ value: T; meeting: Meeting } | undefined> {
    for (let attempt = 0; attempt < MAX_COMMIT_ATTEMPTS; attempt += 1) {
      const current = await meetings.getMeeting(meetingId);
      if (!current) return undefined;
      const { value, change } = await step(current);
      if (!change) return { value, meeting: current };
      const now = clock.now();
      const merged: Meeting = { ...current, ...change.set, writeCount: current.writeCount + 1, updatedAt: now };
      const aiPaused = aiPausedOf(merged);
      // Running out of LLM budget is something the clients must learn about.
      const meetingChanged = change.meetingChanged || aiPaused !== aiPausedOf(current);
      const visible = meetingChanged || change.items.length > 0;
      const next: Meeting = { ...merged, revision: current.revision + (visible ? 1 : 0) };
      const patch = toPatch(next, change.items, meetingChanged, aiPaused);
      const event = visible ? toEvent(patch, change.by, now) : undefined;
      if (await meetings.commit(next, current.writeCount, change.items, event)) {
        if (visible) await deliver(await connections.listConnections(meetingId), patch);
        return { value, meeting: next };
      }
    }
    throw new AppError('busy');
  }

  /** `tryTransact` for callers that need the meeting to exist. */
  async function transact<T>(
    meetingId: string,
    step: (meeting: Meeting) => Promise<Step<T>>,
  ): Promise<{ value: T; meeting: Meeting }> {
    const done = await tryTransact(meetingId, step);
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
    const raw = ID_FORMAT.test(id) ? await deps.config.get(PUSH_TOKEN_PREFIX + id) : undefined;
    if (raw === undefined) return undefined;
    return safeEqual(hashKey(credential), (JSON.parse(raw) as PushTokenRecord).hash) ? id : undefined;
  }

  async function pushUsage(id: string): Promise<PushUsage | undefined> {
    const raw = await deps.config.get(PUSH_USAGE_PREFIX + id);
    return raw === undefined ? undefined : (JSON.parse(raw) as PushUsage);
  }

  /**
   * Counts one meeting against the token's quota for the current UTC day (`rate_limited` when used up).
   * Decision: the counter lives in its own entry, never in the token's, so that a use racing with
   * the token's deletion cannot write the revoked token back. Read-then-write: two simultaneous
   * uses may count as one, which a quota against abuse tolerates.
   */
  async function usePushToken(id: string): Promise<void> {
    const now = clock.now();
    const day = now.slice(0, 10);
    const usage = await pushUsage(id);
    const used = usage?.day === day ? usage.count : 0;
    if (used >= MAX_MEETINGS_PER_TOKEN_PER_DAY) throw new AppError('rate_limited');
    const next: PushUsage = { day, count: used + 1, lastUsedAt: now };
    await deps.config.set(PUSH_USAGE_PREFIX + id, JSON.stringify(next));
  }

  /** `linkParentId`: where the board link goes in Notion (see `NotionGateway.postBoardLink`). */
  async function createMeeting(
    source: MeetingSource,
    title: string,
    sourceKey: string | undefined,
    linkParentId: string,
  ): Promise<CreatedMeeting | undefined> {
    const meetingId = ids.randomId();
    const key = ids.randomId();
    const now = clock.now();
    const meeting: Meeting = {
      id: meetingId,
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
    };
    if (!(await meetings.createMeeting(meeting, sourceKey))) return undefined;
    const created: CreatedMeeting = { meetingId, url: boardUrl(meetingId, key) };
    if (source.type === 'notion') {
      try {
        const posted = await notion.postBoardLink(linkParentId, source.blockId, created.url);
        // Remembered so that the callout can be rewritten on rotation and removed on deletion.
        const calloutBlockIds = posted.slice(0, MAX_CALLOUT_BLOCKS);
        await transact(meetingId, async () => ({ value: undefined, change: quietly({ calloutBlockIds }) }));
      } catch (error) {
        // Stryker disable next-line StringLiteral: log text
        log.warn('posting the board link failed', { meetingId, error: errorName(error) });
      }
    }
    // The start of the meeting's one tick chain.
    await scheduler.scheduleTick(meetingId, 0, meeting.tickSeq);
    return created;
  }

  const notionSourceKey = (blockId: string): string => `notion:${blockId}`;
  const sourceKeyOf = (block: DetectedMeetingBlock): string => notionSourceKey(block.blockId);

  async function createForBlock(block: DetectedMeetingBlock, title: string): Promise<CreatedMeeting | undefined> {
    const { pageId, blockId } = block;
    // A full-page meeting note is its own page: the link goes into it. Otherwise next to
    // the block, falling back to the top level of the page when the parent is unknown.
    const linkParentId = blockId === pageId ? blockId : block.parentId || pageId;
    return createMeeting({ type: 'notion', pageId, blockId }, title, sourceKeyOf(block), linkParentId);
  }

  function isWorthTracking(block: DetectedMeetingBlock): boolean {
    if (block.state === 'in_progress') return true;
    const endedForMs = Date.parse(clock.now()) - Date.parse(block.lastActivityAt);
    return block.state === 'ended' && endedForMs <= config.recentlyEndedWindowSeconds * 1000;
  }

  async function ensureMeetingForBlock(block: DetectedMeetingBlock): Promise<CreatedMeeting | undefined> {
    if (!isWorthTracking(block)) return undefined;
    const sourceKey = sourceKeyOf(block);
    if ((await meetings.findMeetingIdBySource(sourceKey)) !== undefined) return undefined;
    // The board of this block was deleted: detection leaves it alone (only an admin brings it back).
    if ((await deps.config.get(DELETED_SOURCE_PREFIX + sourceKey)) !== undefined) return undefined;
    return createForBlock(block, block.title);
  }

  async function ensureAll(blocks: DetectedMeetingBlock[]): Promise<CreatedMeeting[]> {
    const created: CreatedMeeting[] = [];
    for (const block of blocks) {
      const meeting = await ensureMeetingForBlock(block);
      if (meeting) created.push(meeting);
    }
    return created;
  }

  async function detectPage(pageId: string, blockIds?: string[]): Promise<CreatedMeeting[]> {
    return ensureAll(await notion.findMeetingBlocks(pageId, blockIds));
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
   */
  async function recordTranscript(
    meetingId: string,
    source: IngestSegment[],
    title: string,
    sourceState?: SourceTranscript['state'],
  ): Promise<{ meeting: Meeting; stored: number; refused: number }> {
    const { value, meeting } = await transact(meetingId, async (current) => {
      const now = clock.now();
      const existing = await meetings.listSegments(meetingId);
      const fresh = diffTranscript(existing, source, current.lastSeq);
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
    });
    // The seq range is reserved by the commit above, so concurrent writers never collide.
    await meetings.putSegments(meetingId, value.segments);
    // Stryker disable next-line StringLiteral: log text
    if (value.filled) log.warn('transcript cap reached, further transcript is not stored', { meetingId });
    return { meeting, stored: value.segments.length, refused: value.refused };
  }

  /** The tail of the already summarized transcript that the summarizer gets as context. */
  const contextOf = (summarized: TranscriptSegment[]): TranscriptSegment[] =>
    summarized.slice(summarized.length - Math.min(summarized.length, config.contextSegments));

  /** An AI result that changes nothing. */
  // Stryker disable next-line ObjectLiteral: equivalent, applyAiResult reads a missing `ops` as no ops
  const NO_OPS: AiResult = { ops: [] };

  function logSkipped(meetingId: string, skipped: Array<{ index: number; reason: string }>): void {
    for (const skip of skipped) {
      // Stryker disable next-line StringLiteral: log text
      log.info('AI op skipped', { meetingId, index: skip.index, reason: skip.reason });
    }
  }

  const hasBudget = (meeting: Meeting): boolean => meeting.llmCalls < config.maxLlmCallsPerMeeting;

  /**
   * One summarizer call for `batch` (the oldest pending segments), folded into the board.
   * Returns the meeting afterwards, or undefined when the batch was not digested.
   *
   * A failed call is counted (`summarizeFailures`, `lastSummarizeAttemptAt`) so that the
   * caller backs off; after `maxSummarizeFailures` consecutive failures the batch is
   * skipped for good, so that one indigestible stretch of transcript cannot freeze the board.
   *
   * Decision: when the batch has meanwhile been digested by someone else (two ticks
   * overlapping despite the lease), this call's outcome is discarded, so the same
   * transcript is never applied to the board twice.
   *
   * Every call, whatever its outcome, counts against the meeting's LLM budget (`llmCalls`).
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
      log.error('summarizer failed', { meetingId, error: errorName(error) });
      const { value: skipped } = await transact<boolean>(meetingId, async (current) => {
        const llmCalls = current.llmCalls + 1;
        if (current.summarizedSeq >= toSeq) return { value: false, change: quietly({ llmCalls }) };
        const failures = current.summarizeFailures + 1;
        const skip = failures >= config.maxSummarizeFailures;
        const set: Partial<Meeting> = { llmCalls, summarizeFailures: skip ? 0 : failures, lastSummarizeAttemptAt: clock.now() };
        if (skip) set.summarizedSeq = toSeq;
        return { value: skip, change: quietly(set) };
      });
      // Stryker disable next-line StringLiteral: log text
      if (skipped) log.error('transcript skipped after repeated summarizer failures', { meetingId, fromSeq, toSeq });
      return undefined;
    }
    const { meeting: after } = await transact(meetingId, async (current) => {
      const llmCalls = current.llmCalls + 1;
      if (current.summarizedSeq >= toSeq) return { value: undefined, change: quietly({ llmCalls }) };
      const now = clock.now();
      const applied = applyAiResult(boardOf(current, await meetings.listItems(meetingId)), result, { now });
      logSkipped(meetingId, applied.skipped);
      return {
        value: undefined,
        change: {
          set: {
            summary: applied.state.summary,
            nextUp: applied.state.nextUp,
            itemCounter: applied.state.itemCounter,
            llmCalls,
            summarizedSeq: toSeq,
            lastSummarizedAt: now,
            summarizeFailures: 0,
          },
          items: applied.changed,
          meetingChanged: applied.summaryChanged || applied.nextUpChanged,
          by: AI,
        },
      };
    });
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
      log.error('closing summarizer call failed', { meetingId: meeting.id, error: errorName(error) });
      return NO_OPS;
    }
  }

  /**
   * Takes the lease for tick `seq`. Returns the meeting afterwards, or undefined when
   * the message must be dropped (duplicate/stale, unknown or ended meeting).
   */
  async function claimTick(meetingId: string, seq: number): Promise<Meeting | undefined> {
    const claimed = await tryTransact<boolean | undefined>(meetingId, async (current) => {
      const now = clock.now();
      const { tickSeq, tickClaimedAt } = current;
      const claim = tickClaim({ seq, tickSeq, tickClaimedAt, now }, config.tickLeaseSeconds);
      if (current.status === 'ended' || claim === 'drop') return UNCHANGED;
      return { value: true, change: quietly({ tickSeq: seq + 1, tickClaimedAt: now }) };
    });
    return claimed?.value ? claimed.meeting : undefined;
  }

  /** The work of one claimed tick. Returns whether the meeting needs another tick. */
  async function runTick(claimed: Meeting): Promise<boolean> {
    let meeting = claimed;
    const meetingId = meeting.id;

    // Stryker disable next-line StringLiteral: equivalent, lifecycleDecision only tests sourceState for 'ended' and 'in_progress'
    let sourceState: LifecycleArgs['sourceState'] = 'unknown';
    let stored = 0;
    if (meeting.source.type === 'notion') {
      let source: SourceTranscript | undefined;
      try {
        source = await notion.fetchTranscript(meeting.source.blockId);
      } catch (error) {
        // Carry on with what is stored, so that a permanently unreadable source still times out.
        // Stryker disable next-line StringLiteral: log text
        log.warn('fetching the transcript failed', { meetingId, error: errorName(error) });
      }
      if (source) {
        sourceState = source.state;
        // Whatever the source sends, a stored segment is never larger than a pushed one may be.
        const bounded = source.segments.map(({ sourceId, speaker, text }) => ({
          sourceId,
          speaker: speaker.slice(0, MAX_SPEAKER),
          text: text.slice(0, MAX_SEGMENT_TEXT),
        }));
        ({ meeting, stored } = await recordTranscript(meetingId, bounded, source.title.slice(0, MAX_TITLE), sourceState));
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
      if (!due || !hasBudget(meeting)) break;
      const batch = takeBatch(pending, config.maxCharsPerSummarize);
      const after = await summarizeBatch(meeting, segments, batch, final && batch.length === pending.length);
      // A failure never blocks the end of the meeting; what is left stays unsummarized.
      if (!after) break;
      meeting = after;
    }

    if (!final) return true;
    // Nothing was left to digest on this final pass: the model still gets one call to close the board.
    const closingCalls = digested && hasBudget(meeting) ? 1 : 0;
    const closing = closingCalls > 0 ? await closingResult(meeting, segments) : NO_OPS;
    await transact(meetingId, async (current) => {
      if (current.status === 'ended') return UNCHANGED;
      // The closing changes and the end reach the clients as one patch.
      const applied = applyAiResult(boardOf(current, await meetings.listItems(meetingId)), closing, { now });
      logSkipped(meetingId, applied.skipped);
      const { summary, nextUp, itemCounter } = applied.state;
      const llmCalls = current.llmCalls + closingCalls;
      return {
        value: undefined,
        change: {
          set: { summary, nextUp, itemCounter, llmCalls, status: 'ended', endedAt: now },
          items: applied.changed,
          meetingChanged: true,
          by: AI,
        },
      };
    });
    return false;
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
      log.warn('tick chain silent, sending its tick again', { meetingId, seq });
      await scheduler.scheduleTick(meetingId, 0, seq);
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
    async handleWebhook(rawBody, signatureHeader) {
      let body: unknown;
      try {
        body = JSON.parse(rawBody);
      } catch {
        throw new AppError('invalid');
      }
      const action = parseWebhook(body);
      const now = nowMs();
      if (action.kind === 'verification') {
        // SEC-5: no trust on first use. A handshake counts only inside the window an admin opened.
        const armedUntil = await deps.config.get(HANDSHAKE_ARMED_KEY);
        if (!(Date.parse(String(armedUntil)) > now)) {
          // Stryker disable next-line StringLiteral: log text
          log.warn('webhook handshake outside the armed window refused');
          throw new AppError('unauthorized');
        }
        await deps.config.delete(HANDSHAKE_ARMED_KEY);
        await deps.config.set(VERIFICATION_TOKEN_KEY, action.token);
        // Stryker disable next-line StringLiteral: log text
        log.info('webhook verification token stored');
        return action.kind;
      }
      const token = await deps.config.get(VERIFICATION_TOKEN_KEY);
      if (token === undefined || !verifySignature(rawBody, signatureHeader, token)) throw new AppError('unauthorized');
      // Stryker disable next-line ConditionalExpression: equivalent, any other action has no timestamp and is therefore ignored by the age check below
      if (action.kind !== 'page_changed') return action.kind;
      // Replay protection: old events and events seen before are acknowledged and ignored.
      const ageSeconds = (now - Date.parse(action.timestamp)) / 1000;
      if (!(ageSeconds <= WEBHOOK_REPLAY_SECONDS)) return 'ignore';
      const seenKey = WEBHOOK_SEEN_PREFIX + action.eventId;
      if (!(await deps.config.setIfAbsent(seenKey, clock.now(), WEBHOOK_REPLAY_SECONDS))) return 'ignore';
      try {
        await detectPage(action.pageId, action.blockIds);
      } catch (error) {
        // Not processed: Notion's retry of this event must not be taken for a replay.
        await deps.config.delete(seenKey);
        throw error;
      }
      return action.kind;
    },

    detectPage,

    async sweep() {
      // Repairs first: they must not depend on Notion being reachable.
      await recoverChains();
      return ensureAll(await notion.listRecentMeetingBlocks(SWEEP_LIMIT));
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
        return (await createMeeting({ type: 'push' }, title, undefined, '')) as CreatedMeeting;
      }
      const pageId = parseNotionPageId(input.notionPage);
      if (pageId === undefined) throw new AppError('invalid');
      const blocks = await notion.findMeetingBlocks(pageId);
      if (blocks.length === 0) throw new AppError('not_found');
      // Only what detection itself would pick up: in progress or ended recently, and without a board yet.
      const eligible: DetectedMeetingBlock[] = [];
      for (const block of blocks) {
        if (isWorthTracking(block) && (await meetings.findMeetingIdBySource(sourceKeyOf(block))) === undefined) eligible.push(block);
      }
      const block = eligible.find((b) => b.state === 'in_progress') ?? eligible[0];
      const created = block && (await createForBlock(block, title || block.title));
      // The key of an existing board is not recoverable (only its hash is stored): rotate it instead.
      if (!created) throw new AppError('conflict');
      // The admin wants a board for this block (again): detection may track it like any other from now on.
      // (A meeting was created, so there is a block.)
      await deps.config.delete(DELETED_SOURCE_PREFIX + sourceKeyOf(block as DetectedMeetingBlock));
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
        log.error('tick failed', { meetingId, seq, error: errorName(error) });
      }
      if (again) await scheduler.scheduleTick(meetingId, config.pollIntervalSeconds, claimed.tickSeq);
    },

    async getSnapshot(meetingId, key) {
      const meeting = await authorize(meetingId, key);
      return toSnapshot(meeting, await meetings.listItems(meetingId), aiPausedOf(meeting));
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
      const events = await meetings.listEvents(meetingId, after, EVENTS_PAGE_SIZE + 1);
      return { events: events.slice(0, EVENTS_PAGE_SIZE), more: events.length > EVENTS_PAGE_SIZE };
    },

    async applyOp(meetingId, key, editor, op) {
      await authorize(meetingId, key);
      const by = displayName(editor);
      const { value: outcome } = await transact<OpOutcome>(meetingId, async (current) => {
        const board = boardOf(current, await meetings.listItems(meetingId));
        const applied = applyHumanOp(board, op, { now: clock.now(), editor: by });
        const { summary, summaryLocked, itemCounter } = applied.state;
        const meetingChanged = applied.summaryChanged;
        if (!meetingChanged && applied.changed.length === 0) return { value: applied.outcome };
        return {
          value: applied.outcome,
          // The board stores a nameless editor as 'anonymous'; the replay event says the same.
          change: { set: { summary, summaryLocked, itemCounter }, items: applied.changed, meetingChanged, by: by || 'anonymous' },
        };
      });
      return { outcome };
    },

    async ingestSegments(meetingId, key, segments) {
      const meeting = await authorize(meetingId, key);
      if (!Array.isArray(segments)) throw new AppError('invalid');
      if (segments.length > MAX_SEGMENTS_PER_INGEST) throw new AppError('too_large');
      if (!segments.every(isIngestSegment)) throw new AppError('invalid');
      if (meeting.source.type !== 'push') throw new AppError('invalid', 'not a push-source meeting');
      if (meeting.status === 'ended') throw new AppError('conflict', 'meeting ended');
      const { stored, refused } = await recordTranscript(meetingId, segments, '');
      if (refused > 0) throw new AppError('full', 'transcript limit reached');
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
      const key = ids.randomId();
      const { meeting } = await transact(meetingId, async () => ({ value: undefined, change: quietly({ editKeyHash: hashKey(key) }) }));
      const url = boardUrl(meetingId, key);
      // Everyone connected got in with the old key: they have to come back with the new one.
      await drop(await connections.listConnections(meetingId));
      if (meeting.calloutBlockIds.length > 0) {
        try {
          await notion.updateBoardLink(meeting.calloutBlockIds, url);
        } catch (error) {
          // Stryker disable next-line StringLiteral: log text
          log.warn('rewriting the board link failed', { meetingId, error: errorName(error) });
        }
      }
      // Stryker disable next-line StringLiteral: log text
      log.info('meeting key rotated', { meetingId });
      return { url };
    },

    async deleteMeeting(meetingId, credential) {
      const meeting = await authorizeOwner(meetingId, credential);
      if (!meeting) return;
      const connected = await connections.listConnections(meetingId);
      if (meeting.source.type === 'notion') {
        // A block that is still recording (or ended a moment ago) would be detected again and get a
        // new board. The tombstone outlives the longest time the block can stay worth tracking; it
        // is written first, so that no detection can slip in between. It holds no meeting content.
        const ttlSeconds = config.recentlyEndedWindowSeconds + config.lifecycle.maxDurationSeconds;
        await deps.config.set(DELETED_SOURCE_PREFIX + notionSourceKey(meeting.source.blockId), clock.now(), ttlSeconds);
      }
      await meetings.deleteMeeting(meetingId);
      await drop(connected);
      if (meeting.calloutBlockIds.length > 0) {
        try {
          await notion.removeBoardLink(meeting.calloutBlockIds);
        } catch (error) {
          // Stryker disable next-line StringLiteral: log text
          log.warn('removing the board link failed', { meetingId, error: errorName(error) });
        }
      }
      // Stryker disable next-line StringLiteral: log text
      log.info('meeting deleted', { meetingId });
    },

    async wsMessage(connectionId, raw) {
      const message = parseClientMessage(raw);
      // SEC-6: oversized frames cost nothing beyond this check.
      if (message.type === 'too_large') return;
      // Rate limit before any I/O: a flood of presence costs neither a read nor a fan-out.
      if (message.type === 'presence' && !presenceLimiter.allow(connectionId, nowMs())) return;
      const connection = await connections.getConnection(connectionId);
      if (!connection) return authenticate(connectionId, message);
      // From an authenticated connection only presence means anything; the rest is dropped. That
      // includes the keepalive `ping`: receiving it is all it is for, it is neither answered nor relayed.
      if (message.type === 'presence' && config.presenceEnabled) {
        await relay(connection, { cursor: message.cursor, selection: message.selection });
      }
    },

    async disconnect(connectionId) {
      const connection = await connections.removeConnection(connectionId);
      if (connection && config.presenceEnabled) await relay(connection, { cursor: null, selection: '', gone: true });
    },

    async setupInfo(adminKey) {
      requireAdmin(adminKey);
      const verificationToken = await deps.config.get(VERIFICATION_TOKEN_KEY);
      const webhookUrl = `${config.apiBaseUrl || config.publicBaseUrl}/webhooks/notion`;
      return verificationToken === undefined ? { webhookUrl } : { verificationToken, webhookUrl };
    },

    async armWebhook(adminKey) {
      requireAdmin(adminKey);
      const armedUntil = new Date(nowMs() + HANDSHAKE_WINDOW_SECONDS * 1000).toISOString();
      await deps.config.set(HANDSHAKE_ARMED_KEY, armedUntil, HANDSHAKE_WINDOW_SECONDS);
      // Stryker disable next-line StringLiteral: log text
      log.info('webhook handshake armed', { armedUntil });
      return { armedUntil };
    },

    async createPushToken(adminKey, label) {
      requireAdmin(adminKey);
      if ((await deps.config.list(PUSH_TOKEN_PREFIX)).length >= MAX_PUSH_TOKENS) throw new AppError('full', 'too many push tokens');
      const id = ids.randomId();
      const token = `${id}.${ids.randomId()}`;
      const record: PushTokenRecord = { hash: hashKey(token), label: label.trim().slice(0, MAX_TOKEN_LABEL), createdAt: clock.now() };
      await deps.config.set(PUSH_TOKEN_PREFIX + id, JSON.stringify(record));
      // Stryker disable next-line StringLiteral: log text
      log.info('push token created', { id });
      return { id, token };
    },

    async listPushTokens(adminKey) {
      requireAdmin(adminKey);
      const tokens: PushTokenInfo[] = [];
      for (const { key, value } of await deps.config.list(PUSH_TOKEN_PREFIX)) {
        const id = key.slice(PUSH_TOKEN_PREFIX.length);
        const { label, createdAt } = JSON.parse(value) as PushTokenRecord;
        tokens.push({ id, label, createdAt, lastUsedAt: (await pushUsage(id))?.lastUsedAt ?? '' });
      }
      return { tokens: tokens.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)) };
    },

    async deletePushToken(adminKey, id) {
      requireAdmin(adminKey);
      if (!ID_FORMAT.test(id)) return;
      await deps.config.delete(PUSH_TOKEN_PREFIX + id);
      await deps.config.delete(PUSH_USAGE_PREFIX + id);
      // Stryker disable next-line StringLiteral: log text
      log.info('push token deleted', { id });
    },
  };
}
