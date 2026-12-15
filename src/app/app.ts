/**
 * Application layer: every use case of the system, depending only on ports.
 */
import { accessFor, hashKey } from '../core/auth.js';
import { applyAiResult, applyHumanOp } from '../core/board.js';
import type { BoardState } from '../core/board.js';
import { parseNotionPageId, parseWebhook, verifySignature } from '../core/notion.js';
import type {
  Broadcaster,
  Clock,
  ConfigStore,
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
  BoardItem,
  BoardPatch,
  BoardSnapshot,
  DetectedMeetingBlock,
  HumanOp,
  Meeting,
  MeetingSource,
  SourceTranscript,
  TranscriptSegment,
} from '../core/types.js';
import { toPatch, toSnapshot } from '../core/wire.js';
import {
  MAX_COMMIT_ATTEMPTS,
  MAX_FINAL_SUMMARIZE_CALLS,
  MAX_SEGMENTS_PER_INGEST,
  MAX_SEGMENT_TEXT,
  MAX_SOURCE_ID,
  MAX_SPEAKER,
  MAX_TITLE,
  SWEEP_LIMIT,
  VERIFICATION_TOKEN_KEY,
} from './config.js';
import type { AppConfig } from './config.js';
import { AppError } from './errors.js';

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
  editUrl: string;
  viewUrl: string;
}

export type IngestSegment = SourceTranscript['segments'][number];
export type OpOutcome = ApplyOutcome | { ok: true; summary: true };
export type WebhookResult = 'verification' | 'page_changed' | 'ignore';

export interface App {
  /** Throws `invalid` (not JSON) or `unauthorized` (no stored token / bad signature). */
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
  createMeetingManually(adminKey: string | undefined, input: { notionPage?: string; title?: string }): Promise<CreatedMeeting>;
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
  getTranscript(meetingId: string, key: string | undefined): Promise<{ segments: TranscriptSegment[] }>;
  applyOp(meetingId: string, key: string | undefined, editor: string, op: HumanOp): Promise<{ outcome: OpOutcome }>;
  ingestSegments(meetingId: string, key: string | undefined, segments: IngestSegment[]): Promise<{ accepted: number }>;
  /**
   * Asks for the meeting to end. Only records the request and wakes the tick chain:
   * the final summarization and the end itself happen on the next tick, which may
   * take as long as it needs. Idempotent; a no-op for an ended meeting.
   */
  endMeeting(meetingId: string, key: string | undefined): Promise<void>;
  connect(meetingId: string, key: string | undefined, connectionId: string): Promise<{ access: 'edit' | 'view' }>;
  disconnect(connectionId: string): Promise<void>;
  setupInfo(adminKey: string | undefined): Promise<{ verificationToken?: string; webhookUrl: string }>;
  /**
   * Forgets the stored webhook verification token, so that the next Notion handshake
   * is accepted again (token rotation). Until that handshake arrives every webhook
   * event is rejected, and the first handshake to arrive wins: do this right before
   * re-verifying the subscription in Notion.
   */
  resetWebhook(adminKey: string | undefined): Promise<void>;
}

/** What one optimistic write wants to store. */
interface Change {
  set: Partial<Meeting>;
  items: BoardItem[];
  /** Whether client-visible meeting-level fields change. */
  meetingChanged: boolean;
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

  const boardUrl = (meetingId: string, key: string): string => `${config.publicBaseUrl}/#/m/${meetingId}/${key}`;

  async function broadcast(patch: BoardPatch): Promise<void> {
    const connectionIds = await connections.listConnections(patch.meetingId);
    await Promise.all(
      connectionIds.map(async (connectionId) => {
        try {
          if (!(await broadcaster.send(connectionId, patch))) await connections.removeConnection(connectionId);
        } catch (error) {
          // Stryker disable next-line StringLiteral: log text
          log.warn('broadcast failed', { connectionId, error: String(error) });
        }
      }),
    );
  }

  /**
   * Optimistic read-modify-write of a meeting: `step` sees the fresh meeting and
   * says what to store; on a lost race it is replayed on the newer state.
   * Bumps `revision` and broadcasts a patch only for client-visible changes.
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
      const visible = change.meetingChanged || change.items.length > 0;
      const next: Meeting = {
        ...current,
        ...change.set,
        revision: current.revision + (visible ? 1 : 0),
        writeCount: current.writeCount + 1,
        updatedAt: clock.now(),
      };
      if (await meetings.commit(next, current.writeCount, change.items)) {
        if (visible) await broadcast(toPatch(next, change.items, change.meetingChanged));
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
  const quietly = (set: Partial<Meeting>): Change => ({ set, items: [], meetingChanged: false });

  /** Unknown meeting and wrong key are indistinguishable on purpose. */
  async function authorize(meetingId: string, key: string | undefined): Promise<{ meeting: Meeting; access: 'edit' | 'view' }> {
    const meeting = await meetings.getMeeting(meetingId);
    if (!meeting) throw new AppError('not_found');
    const access = accessFor(meeting, key);
    if (access === 'none') throw new AppError('not_found');
    return { meeting, access };
  }

  async function authorizeEdit(meetingId: string, key: string | undefined): Promise<Meeting> {
    const { meeting, access } = await authorize(meetingId, key);
    if (access !== 'edit') throw new AppError('forbidden');
    return meeting;
  }

  function requireAdmin(adminKey: string | undefined): void {
    const ok = config.adminKey !== '' && adminKey !== undefined && hashKey(adminKey) === hashKey(config.adminKey);
    if (!ok) throw new AppError('unauthorized');
  }

  /** `linkParentId`: where the board link goes in Notion (see `NotionGateway.postBoardLink`). */
  async function createMeeting(
    source: MeetingSource,
    title: string,
    sourceKey: string | undefined,
    linkParentId: string,
  ): Promise<CreatedMeeting | undefined> {
    const meetingId = ids.randomId();
    const editKey = ids.randomId();
    const viewKey = ids.randomId();
    const now = clock.now();
    const meeting: Meeting = {
      id: meetingId,
      title: title.slice(0, MAX_TITLE),
      status: 'live',
      source,
      editKeyHash: hashKey(editKey),
      viewKeyHash: hashKey(viewKey),
      summary: '',
      summaryLocked: false,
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
    const created = { meetingId, editUrl: boardUrl(meetingId, editKey), viewUrl: boardUrl(meetingId, viewKey) };
    if (source.type === 'notion') {
      try {
        await notion.postBoardLink(linkParentId, source.blockId, { editUrl: created.editUrl, viewUrl: created.viewUrl });
      } catch (error) {
        // Stryker disable next-line StringLiteral: log text
        log.warn('posting the board link failed', { meetingId, error: String(error) });
      }
    }
    // The start of the meeting's one tick chain.
    await scheduler.scheduleTick(meetingId, 0, meeting.tickSeq);
    return created;
  }

  const sourceKeyOf = (block: DetectedMeetingBlock): string => `notion:${block.blockId}`;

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
    if ((await meetings.findMeetingIdBySource(sourceKeyOf(block))) !== undefined) return undefined;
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
   * when the source has been reporting the meeting as ended. Returns the meeting afterwards.
   */
  async function recordTranscript(
    meetingId: string,
    source: IngestSegment[],
    title: string,
    sourceState?: SourceTranscript['state'],
  ): Promise<{ meeting: Meeting; stored: number }> {
    const { value: fresh, meeting } = await transact<TranscriptSegment[]>(meetingId, async (current) => {
      const now = clock.now();
      const segments = diffTranscript(await meetings.listSegments(meetingId), source, current.lastSeq);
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
      if (Object.keys(set).length === 0) return { value: segments };
      return { value: segments, change: { set, items: [], meetingChanged: titleChanged } };
    });
    // The seq range is reserved by the commit above, so concurrent writers never collide.
    await meetings.putSegments(meetingId, fresh);
    return { meeting, stored: fresh.length };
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
      log.info('AI op skipped', { meetingId, ...skip });
    }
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
   * overlapping despite the lease), this call's outcome is discarded, so the same
   * transcript is never applied to the board twice.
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
        items: await meetings.listItems(meetingId),
        contextSegments: contextOf(segments.filter((s) => s.seq <= meeting.summarizedSeq)),
        newSegments: batch,
        final,
      });
    } catch (error) {
      // Stryker disable next-line StringLiteral: log text
      log.error('summarizer failed', { meetingId, error: String(error) });
      const { value: skipped } = await transact<boolean | undefined>(meetingId, async (current) => {
        if (current.summarizedSeq >= toSeq) return UNCHANGED;
        const failures = current.summarizeFailures + 1;
        const skip = failures >= config.maxSummarizeFailures;
        const set: Partial<Meeting> = { summarizeFailures: skip ? 0 : failures, lastSummarizeAttemptAt: clock.now() };
        if (skip) set.summarizedSeq = toSeq;
        return { value: skip, change: quietly(set) };
      });
      // Stryker disable next-line StringLiteral: log text
      if (skipped) log.error('transcript skipped after repeated summarizer failures', { meetingId, fromSeq, toSeq });
      return undefined;
    }
    const { meeting: after } = await transact(meetingId, async (current) => {
      if (current.summarizedSeq >= toSeq) return UNCHANGED;
      const now = clock.now();
      const applied = applyAiResult(boardOf(current, await meetings.listItems(meetingId)), result, { now });
      logSkipped(meetingId, applied.skipped);
      return {
        value: undefined,
        change: {
          set: {
            summary: applied.state.summary,
            itemCounter: applied.state.itemCounter,
            summarizedSeq: toSeq,
            lastSummarizedAt: now,
            summarizeFailures: 0,
          },
          items: applied.changed,
          meetingChanged: applied.summaryChanged,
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
        items: await meetings.listItems(meeting.id),
        contextSegments: contextOf(segments),
        newSegments: [],
        final: true,
      });
    } catch (error) {
      // Stryker disable next-line StringLiteral: log text
      log.error('closing summarizer call failed', { meetingId: meeting.id, error: String(error) });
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
        log.warn('fetching the transcript failed', { meetingId, error: String(error) });
      }
      if (source) {
        sourceState = source.state;
        ({ meeting, stored } = await recordTranscript(meetingId, source.segments, source.title.slice(0, MAX_TITLE), sourceState));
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
      if (!due) break;
      const batch = takeBatch(pending, config.maxCharsPerSummarize);
      const after = await summarizeBatch(meeting, segments, batch, final && batch.length === pending.length);
      // A failure never blocks the end of the meeting; what is left stays unsummarized.
      if (!after) break;
      meeting = after;
    }

    if (!final) return true;
    // Nothing was left to digest on this final pass: the model still gets one call to close the board.
    const closing = digested ? await closingResult(meeting, segments) : NO_OPS;
    await transact(meetingId, async (current) => {
      if (current.status === 'ended') return UNCHANGED;
      // The closing changes and the end reach the clients as one patch.
      const applied = applyAiResult(boardOf(current, await meetings.listItems(meetingId)), closing, { now });
      logSkipped(meetingId, applied.skipped);
      const { summary, itemCounter } = applied.state;
      return {
        value: undefined,
        change: { set: { summary, itemCounter, status: 'ended', endedAt: now }, items: applied.changed, meetingChanged: true },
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

  return {
    async handleWebhook(rawBody, signatureHeader) {
      let body: unknown;
      try {
        body = JSON.parse(rawBody);
      } catch {
        throw new AppError('invalid');
      }
      const action = parseWebhook(body);
      if (action.kind === 'verification') {
        // Trust on first use: later handshakes never replace the stored token.
        const stored = await deps.config.setIfAbsent(VERIFICATION_TOKEN_KEY, action.token);
        // Stryker disable next-line StringLiteral: log text
        log.info('webhook verification token received', { stored });
        return action.kind;
      }
      const token = await deps.config.get(VERIFICATION_TOKEN_KEY);
      if (token === undefined || !verifySignature(rawBody, signatureHeader, token)) throw new AppError('unauthorized');
      if (action.kind === 'page_changed') await detectPage(action.pageId, action.blockIds);
      return action.kind;
    },

    detectPage,

    async sweep() {
      // Repairs first: they must not depend on Notion being reachable.
      await recoverChains();
      return ensureAll(await notion.listRecentMeetingBlocks(SWEEP_LIMIT));
    },

    ensureMeetingForBlock,

    async createMeetingManually(adminKey, input) {
      requireAdmin(adminKey);
      const title = (input.title ?? '').trim();
      if (input.notionPage === undefined) {
        // A push meeting has no source key, so creation cannot lose a race.
        return (await createMeeting({ type: 'push' }, title, undefined, '')) as CreatedMeeting;
      }
      const pageId = parseNotionPageId(input.notionPage);
      if (pageId === undefined) throw new AppError('invalid');
      const blocks = await notion.findMeetingBlocks(pageId);
      if (blocks.length === 0) throw new AppError('not_found');
      const unbound: DetectedMeetingBlock[] = [];
      for (const block of blocks) {
        if ((await meetings.findMeetingIdBySource(sourceKeyOf(block))) === undefined) unbound.push(block);
      }
      const block = unbound.find((b) => b.state === 'in_progress') ?? unbound[0];
      const created = block && (await createForBlock(block, title || block.title));
      // Keys of an existing board are not recoverable (only hashes are stored).
      if (!created) throw new AppError('conflict');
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
        log.error('tick failed', { meetingId, seq, error: String(error) });
      }
      if (again) await scheduler.scheduleTick(meetingId, config.pollIntervalSeconds, claimed.tickSeq);
    },

    async getSnapshot(meetingId, key) {
      const { meeting, access } = await authorize(meetingId, key);
      return toSnapshot(meeting, await meetings.listItems(meetingId), access);
    },

    async getTranscript(meetingId, key) {
      await authorize(meetingId, key);
      return { segments: currentSegments(await meetings.listSegments(meetingId)) };
    },

    async applyOp(meetingId, key, editor, op) {
      await authorizeEdit(meetingId, key);
      const { value: outcome } = await transact<OpOutcome>(meetingId, async (current) => {
        const board = boardOf(current, await meetings.listItems(meetingId));
        const applied = applyHumanOp(board, op, { now: clock.now(), editor });
        const { summary, summaryLocked, itemCounter } = applied.state;
        const meetingChanged = summary !== current.summary || summaryLocked !== current.summaryLocked;
        if (!meetingChanged && applied.changed.length === 0) return { value: applied.outcome };
        return {
          value: applied.outcome,
          change: { set: { summary, summaryLocked, itemCounter }, items: applied.changed, meetingChanged },
        };
      });
      return { outcome };
    },

    async ingestSegments(meetingId, key, segments) {
      const meeting = await authorizeEdit(meetingId, key);
      if (!Array.isArray(segments)) throw new AppError('invalid');
      if (segments.length > MAX_SEGMENTS_PER_INGEST) throw new AppError('too_large');
      if (!segments.every(isIngestSegment)) throw new AppError('invalid');
      if (meeting.source.type !== 'push') throw new AppError('invalid', 'not a push-source meeting');
      if (meeting.status === 'ended') throw new AppError('conflict', 'meeting ended');
      const { stored } = await recordTranscript(meetingId, segments, '');
      return { accepted: stored };
    },

    async endMeeting(meetingId, key) {
      await authorizeEdit(meetingId, key);
      const { meeting } = await transact(meetingId, async (current) => ({
        value: undefined,
        change: current.status === 'ended' || current.endRequested ? undefined : quietly({ endRequested: true }),
      }));
      // Wake the chain now. `tickSeq` makes this message a duplicate of the pending tick:
      // whichever arrives first does the final pass, the other one is dropped.
      if (meeting.status !== 'ended') await scheduler.scheduleTick(meetingId, 0, meeting.tickSeq);
    },

    async connect(meetingId, key, connectionId) {
      const { access } = await authorize(meetingId, key);
      await connections.addConnection(meetingId, connectionId);
      return { access };
    },

    async disconnect(connectionId) {
      await connections.removeConnection(connectionId);
    },

    async setupInfo(adminKey) {
      requireAdmin(adminKey);
      const verificationToken = await deps.config.get(VERIFICATION_TOKEN_KEY);
      const webhookUrl = `${config.apiBaseUrl || config.publicBaseUrl}/webhooks/notion`;
      return verificationToken === undefined ? { webhookUrl } : { verificationToken, webhookUrl };
    },

    async resetWebhook(adminKey) {
      requireAdmin(adminKey);
      await deps.config.delete(VERIFICATION_TOKEN_KEY);
      // Stryker disable next-line StringLiteral: log text
      log.info('webhook verification token deleted');
    },
  };
}
