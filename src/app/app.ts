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
import { currentSegments, diffTranscript, lifecycleDecision, shouldSummarize } from '../core/transcript.js';
import type {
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
  /** Returns the meetings created for the page's live (or just-ended) meeting blocks. */
  detectPage(pageId: string): Promise<CreatedMeeting[]>;
  sweep(): Promise<CreatedMeeting[]>;
  /** Returns the created meeting, or undefined when nothing was created. */
  ensureMeetingForBlock(block: DetectedMeetingBlock): Promise<CreatedMeeting | undefined>;
  createMeetingManually(adminKey: string | undefined, input: { notionPage?: string; title?: string }): Promise<CreatedMeeting>;
  tick(meetingId: string): Promise<void>;
  getSnapshot(meetingId: string, key: string | undefined): Promise<BoardSnapshot>;
  getTranscript(meetingId: string, key: string | undefined): Promise<{ segments: TranscriptSegment[] }>;
  applyOp(meetingId: string, key: string | undefined, editor: string, op: HumanOp): Promise<{ outcome: OpOutcome }>;
  ingestSegments(meetingId: string, key: string | undefined, segments: IngestSegment[]): Promise<{ accepted: number }>;
  endMeeting(meetingId: string, key: string | undefined): Promise<void>;
  connect(meetingId: string, key: string | undefined, connectionId: string): Promise<{ access: 'edit' | 'view' }>;
  disconnect(connectionId: string): Promise<void>;
  setupInfo(adminKey: string | undefined): Promise<{ verificationToken?: string; webhookUrl: string }>;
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
   */
  async function transact<T>(
    meetingId: string,
    step: (meeting: Meeting) => Promise<Step<T>>,
  ): Promise<{ value: T; meeting: Meeting }> {
    for (let attempt = 0; attempt < MAX_COMMIT_ATTEMPTS; attempt += 1) {
      const current = await meetings.getMeeting(meetingId);
      if (!current) throw new AppError('not_found');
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

  async function createMeeting(source: MeetingSource, title: string, sourceKey: string | undefined): Promise<CreatedMeeting | undefined> {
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
    };
    if (!(await meetings.createMeeting(meeting, sourceKey))) return undefined;
    const created = { meetingId, editUrl: boardUrl(meetingId, editKey), viewUrl: boardUrl(meetingId, viewKey) };
    if (source.type === 'notion') {
      try {
        await notion.postBoardLink(source.pageId, source.blockId, created.editUrl);
      } catch (error) {
        // Stryker disable next-line StringLiteral: log text
        log.warn('posting the board link failed', { meetingId, error: String(error) });
      }
    }
    await scheduler.scheduleTick(meetingId, 0);
    return created;
  }

  const sourceKeyOf = (block: DetectedMeetingBlock): string => `notion:${block.blockId}`;

  async function createForBlock(block: DetectedMeetingBlock, title: string): Promise<CreatedMeeting | undefined> {
    return createMeeting({ type: 'notion', pageId: block.pageId, blockId: block.blockId }, title, sourceKeyOf(block));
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

  async function detectPage(pageId: string): Promise<CreatedMeeting[]> {
    return ensureAll(await notion.findMeetingBlocks(pageId));
  }

  /** Stores new/changed source segments (and a changed title). Returns the meeting afterwards. */
  async function recordTranscript(meetingId: string, source: IngestSegment[], title: string): Promise<{ meeting: Meeting; stored: number }> {
    const { value: fresh, meeting } = await transact<TranscriptSegment[]>(meetingId, async (current) => {
      const segments = diffTranscript(await meetings.listSegments(meetingId), source, current.lastSeq);
      const titleChanged = title !== '' && title !== current.title;
      const set: Partial<Meeting> = {};
      for (const segment of segments) {
        set.lastSeq = segment.seq;
        set.lastTranscriptAt = clock.now();
      }
      if (titleChanged) set.title = title;
      if (Object.keys(set).length === 0) return { value: segments };
      return { value: segments, change: { set, items: [], meetingChanged: titleChanged } };
    });
    // The seq range is reserved by the commit above, so concurrent writers never collide.
    await meetings.putSegments(meetingId, fresh);
    return { meeting, stored: fresh.length };
  }

  async function summarize(meeting: Meeting, segments: TranscriptSegment[], pending: TranscriptSegment[], final: boolean): Promise<void> {
    const meetingId = meeting.id;
    const summarized = segments.filter((s) => s.seq <= meeting.summarizedSeq);
    let result;
    try {
      result = await summarizer.summarize({
        meetingTitle: meeting.title,
        summary: meeting.summary,
        items: await meetings.listItems(meetingId),
        contextSegments: summarized.slice(summarized.length - Math.min(summarized.length, config.contextSegments)),
        newSegments: pending,
        final,
      });
    } catch (error) {
      // Stryker disable next-line StringLiteral: log text
      log.error('summarizer failed', { meetingId, error: String(error) });
      return;
    }
    const digestedSeq = Math.max(...pending.map((s) => s.seq));
    await transact(meetingId, async (current) => {
      const now = clock.now();
      const applied = applyAiResult(boardOf(current, await meetings.listItems(meetingId)), result, { now });
      for (const skip of applied.skipped) {
        // Stryker disable next-line StringLiteral: log text
        log.info('AI op skipped', { meetingId, ...skip });
      }
      return {
        value: undefined,
        change: {
          set: {
            summary: applied.state.summary,
            itemCounter: applied.state.itemCounter,
            summarizedSeq: Math.max(current.summarizedSeq, digestedSeq),
            lastSummarizedAt: now,
          },
          items: applied.changed,
          meetingChanged: applied.summaryChanged,
        },
      };
    });
  }

  async function runTick(meetingId: string, forceEnd: boolean): Promise<void> {
    let meeting = await meetings.getMeeting(meetingId);
    if (!meeting || meeting.status === 'ended') return;

    // Stryker disable next-line StringLiteral: equivalent, lifecycleDecision only tests sourceState for 'ended'
    let sourceState: SourceTranscript['state'] = 'in_progress';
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
        ({ meeting } = await recordTranscript(meetingId, source.segments, source.title.slice(0, MAX_TITLE)));
      }
    }

    const now = clock.now();
    const { createdAt, lastTranscriptAt, lastSummarizedAt, summarizedSeq } = meeting;
    const final = forceEnd || lifecycleDecision({ sourceState, now, createdAt, lastTranscriptAt }, config.lifecycle) === 'end';
    const segments = currentSegments(await meetings.listSegments(meetingId));
    const pending = segments.filter((s) => s.seq > summarizedSeq);
    const pendingChars = pending.reduce((sum, s) => sum + s.text.length, 0);
    if (shouldSummarize({ pendingChars, final, now, lastSummarizedAt, createdAt }, config.summarize)) {
      await summarize(meeting, segments, pending, final);
    }

    if (!final) {
      await scheduler.scheduleTick(meetingId, config.pollIntervalSeconds);
      return;
    }
    await transact(meetingId, async (current) => ({
      value: undefined,
      change: current.status === 'ended' ? undefined : { set: { status: 'ended', endedAt: now }, items: [], meetingChanged: true },
    }));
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
      if (action.kind === 'page_changed') await detectPage(action.pageId);
      return action.kind;
    },

    detectPage,

    async sweep() {
      return ensureAll(await notion.listRecentMeetingBlocks(SWEEP_LIMIT));
    },

    ensureMeetingForBlock,

    async createMeetingManually(adminKey, input) {
      requireAdmin(adminKey);
      const title = (input.title ?? '').trim();
      if (input.notionPage === undefined) {
        // A push meeting has no source key, so creation cannot lose a race.
        return (await createMeeting({ type: 'push' }, title, undefined)) as CreatedMeeting;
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

    async tick(meetingId) {
      await runTick(meetingId, false);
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
      await runTick(meetingId, true);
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
  };
}
