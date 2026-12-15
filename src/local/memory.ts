/**
 * In-memory implementations of every port in src/core/ports.ts.
 * Used by unit tests, the local dev server and the offline E2E environment.
 */
import type {
  BoardLinks,
  Broadcaster,
  Clock,
  ConfigStore,
  ConnectionRepository,
  IdGenerator,
  Logger,
  MeetingRepository,
  NotionGateway,
  Summarizer,
  SummarizerInput,
  TickScheduler,
} from '../core/ports.js';
import type {
  AiResult,
  BoardItem,
  BoardPatch,
  DetectedMeetingBlock,
  Meeting,
  SourceTranscript,
  TranscriptSegment,
} from '../core/types.js';

/** Same limit as a DynamoDB transaction leaves us (see ports.ts `commit`). */
export const MAX_ITEMS_PER_COMMIT = 90;

function sortedValues<T>(map: Map<unknown, T> | undefined, key: (value: T) => number): T[] {
  return [...(map?.values() ?? [])].sort((a, b) => key(a) - key(b)).map((v) => structuredClone(v));
}

function childMap<K, V>(parent: Map<string, Map<K, V>>, id: string): Map<K, V> {
  let child = parent.get(id);
  if (!child) {
    child = new Map();
    parent.set(id, child);
  }
  return child;
}

export class MemoryMeetingRepository implements MeetingRepository {
  private readonly meetings = new Map<string, Meeting>();
  private readonly sources = new Map<string, string>();
  private readonly items = new Map<string, Map<string, BoardItem>>();
  private readonly segments = new Map<string, Map<number, TranscriptSegment>>();

  async getMeeting(id: string): Promise<Meeting | undefined> {
    return structuredClone(this.meetings.get(id));
  }

  async createMeeting(meeting: Meeting, sourceKey: string | undefined): Promise<boolean> {
    if (this.meetings.has(meeting.id)) throw new Error(`meeting ${meeting.id} already exists`);
    if (sourceKey !== undefined) {
      if (this.sources.has(sourceKey)) return false;
      this.sources.set(sourceKey, meeting.id);
    }
    this.meetings.set(meeting.id, structuredClone(meeting));
    return true;
  }

  async findMeetingIdBySource(sourceKey: string): Promise<string | undefined> {
    return this.sources.get(sourceKey);
  }

  async commit(meeting: Meeting, expectedWriteCount: number, items: BoardItem[]): Promise<boolean> {
    if (items.length > MAX_ITEMS_PER_COMMIT) {
      throw new Error(`at most ${MAX_ITEMS_PER_COMMIT} items per commit`);
    }
    if (this.meetings.get(meeting.id)?.writeCount !== expectedWriteCount) return false;
    this.meetings.set(meeting.id, structuredClone(meeting));
    const stored = childMap(this.items, meeting.id);
    for (const item of items) stored.set(item.id, structuredClone(item));
    return true;
  }

  async listLiveMeetingIds(): Promise<string[]> {
    return [...this.meetings.values()].filter((meeting) => meeting.status === 'live').map((meeting) => meeting.id);
  }

  async listItems(meetingId: string): Promise<BoardItem[]> {
    return sortedValues(this.items.get(meetingId), (item) => item.order);
  }

  async listSegments(meetingId: string): Promise<TranscriptSegment[]> {
    return sortedValues(this.segments.get(meetingId), (segment) => segment.seq);
  }

  async putSegments(meetingId: string, segments: TranscriptSegment[]): Promise<void> {
    const stored = childMap(this.segments, meetingId);
    for (const segment of segments) stored.set(segment.seq, structuredClone(segment));
  }
}

export class MemoryConnectionRepository implements ConnectionRepository {
  private readonly meetingByConnection = new Map<string, string>();

  async addConnection(meetingId: string, connectionId: string): Promise<void> {
    this.meetingByConnection.set(connectionId, meetingId);
  }

  async removeConnection(connectionId: string): Promise<void> {
    this.meetingByConnection.delete(connectionId);
  }

  async listConnections(meetingId: string): Promise<string[]> {
    return [...this.meetingByConnection].filter(([, m]) => m === meetingId).map(([c]) => c);
  }
}

/** Records every delivered patch. Connections listed in `gone` report as closed. */
export class RecordingBroadcaster implements Broadcaster {
  readonly sent: Array<{ connectionId: string; message: BoardPatch }> = [];
  readonly gone = new Set<string>();
  /** When set, every `send` rejects with this error. */
  failWith: Error | undefined;

  async send(connectionId: string, message: BoardPatch): Promise<boolean> {
    if (this.failWith) throw this.failWith;
    if (this.gone.has(connectionId)) return false;
    this.sent.push({ connectionId, message: structuredClone(message) });
    return true;
  }

  messagesFor(connectionId: string): BoardPatch[] {
    return this.sent.filter((s) => s.connectionId === connectionId).map((s) => s.message);
  }
}

export interface ScheduledTick {
  meetingId: string;
  delaySeconds: number;
  /** Hand it back to `app.tick(meetingId, seq)`. */
  seq: number;
}

/** Records scheduled ticks; `drain()` hands them to whoever plays the queue. */
export class RecordingScheduler implements TickScheduler {
  ticks: ScheduledTick[] = [];
  /** When set, every `scheduleTick` rejects with this error. */
  failWith: Error | undefined;

  async scheduleTick(meetingId: string, delaySeconds: number, seq: number): Promise<void> {
    if (this.failWith) throw this.failWith;
    this.ticks.push({ meetingId, delaySeconds, seq });
  }

  /** Returns the pending ticks and empties the queue. */
  drain(): ScheduledTick[] {
    const pending = this.ticks;
    this.ticks = [];
    return pending;
  }
}

export type NotionMethod = keyof NotionGateway;

interface FakeBlock {
  block: DetectedMeetingBlock;
  segments: SourceTranscript['segments'];
  nextSegment: number;
}

/** Scriptable Notion workspace: pages holding meeting-notes blocks with live transcripts. */
export class FakeNotion implements NotionGateway {
  private readonly blocks = new Map<string, FakeBlock>();
  /** Posted board links. `pageId` is the page of the meeting block, `parentId` where the link was appended. */
  readonly boardLinks: Array<{ pageId: string; parentId: string; blockId: string } & BoardLinks> = [];
  /** Set an error per method to make it reject until the entry is deleted. */
  readonly failures: Partial<Record<NotionMethod, Error>> = {};

  /**
   * Adds (or replaces) a meeting-notes block. Defaults: in progress, no title, no activity
   * time, placed at the top level of its page (`parentId = pageId`). Give another
   * `parentId` for a block nested deeper in the page, and `blockId === pageId` for a
   * full-page meeting note.
   */
  addMeetingBlock(block: Pick<DetectedMeetingBlock, 'pageId' | 'blockId'> & Partial<DetectedMeetingBlock>): void {
    this.blocks.set(block.blockId, {
      block: {
        parentId: block.pageId,
        title: '',
        state: 'in_progress',
        transcriptBlockId: `${block.blockId}-transcript`,
        lastActivityAt: '',
        ...block,
      },
      segments: [],
      nextSegment: 1,
    });
  }

  /** Changes block fields (state, title, lastActivityAt, ...). */
  updateBlock(blockId: string, change: Partial<DetectedMeetingBlock>): void {
    Object.assign(this.mustGet(blockId).block, change);
  }

  /** Appends a transcript line and returns its source id. */
  appendTranscript(blockId: string, text: string, speaker = ''): string {
    const entry = this.mustGet(blockId);
    const sourceId = `${blockId}-s${entry.nextSegment++}`;
    entry.segments.push({ sourceId, speaker, text });
    return sourceId;
  }

  /** Rewrites an existing transcript line (Notion refines text while recording). */
  editTranscript(blockId: string, sourceId: string, text: string): void {
    const segment = this.mustGet(blockId).segments.find((s) => s.sourceId === sourceId);
    if (!segment) throw new Error(`unknown transcript segment ${sourceId}`);
    segment.text = text;
  }

  async listRecentMeetingBlocks(limit: number): Promise<DetectedMeetingBlock[]> {
    this.failIfScripted('listRecentMeetingBlocks');
    return [...this.blocks.values()]
      .map((entry) => ({ ...entry.block }))
      .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))
      .slice(0, limit);
  }

  /**
   * Like Notion: the top-level blocks of the page, the page itself when it is a
   * full-page meeting note, and nested blocks of the page only when hinted.
   */
  async findMeetingBlocks(pageId: string, blockIds?: string[]): Promise<DetectedMeetingBlock[]> {
    this.failIfScripted('findMeetingBlocks');
    return [...this.blocks.values()]
      .map((entry) => entry.block)
      .filter((b) => b.pageId === pageId && (b.parentId === pageId || b.blockId === pageId || blockIds?.includes(b.blockId)))
      .map((b) => ({ ...b }));
  }

  async fetchTranscript(blockId: string): Promise<SourceTranscript> {
    this.failIfScripted('fetchTranscript');
    const { block, segments } = this.mustGet(blockId);
    return {
      state: block.state === 'ended' ? 'ended' : 'in_progress',
      title: block.title,
      segments: segments.map((s) => ({ ...s })),
    };
  }

  async postBoardLink(parentId: string, blockId: string, links: BoardLinks): Promise<void> {
    this.failIfScripted('postBoardLink');
    if (parentId === '') throw new Error('cannot post a board link without a parent');
    this.boardLinks.push({ pageId: this.blocks.get(blockId)?.block.pageId ?? '', parentId, blockId, ...links });
  }

  private mustGet(blockId: string): FakeBlock {
    const entry = this.blocks.get(blockId);
    if (!entry) throw new Error(`unknown meeting block ${blockId}`);
    return entry;
  }

  private failIfScripted(method: NotionMethod): void {
    const error = this.failures[method];
    if (error) throw error;
  }
}

export type ScriptedStep = AiResult | Error | ((input: SummarizerInput) => AiResult | Promise<AiResult>);

/**
 * Summarizer that plays back queued steps (a result, an error to throw, or a
 * function of the input). Once the queue is empty it answers with `fallback`.
 */
export class ScriptedSummarizer implements Summarizer {
  readonly inputs: SummarizerInput[] = [];
  private readonly queue: ScriptedStep[] = [];
  fallback: ScriptedStep = { ops: [] };

  enqueue(...steps: ScriptedStep[]): this {
    this.queue.push(...steps);
    return this;
  }

  async summarize(input: SummarizerInput): Promise<AiResult> {
    this.inputs.push(structuredClone(input));
    const step = this.queue.shift() ?? this.fallback;
    if (step instanceof Error) throw step;
    return structuredClone(typeof step === 'function' ? await step(input) : step);
  }
}

export class MemoryConfigStore implements ConfigStore {
  private readonly values = new Map<string, string>();

  async get(key: string): Promise<string | undefined> {
    return this.values.get(key);
  }

  async setIfAbsent(key: string, value: string): Promise<boolean> {
    if (this.values.has(key)) return false;
    this.values.set(key, value);
    return true;
  }

  async delete(key: string): Promise<void> {
    this.values.delete(key);
  }
}

/** Clock that only moves when told to. */
export class FixedClock implements Clock {
  private ms: number;

  constructor(iso = '2026-01-01T00:00:00.000Z') {
    this.ms = Date.parse(iso);
  }

  now(): string {
    return new Date(this.ms).toISOString();
  }

  advance(seconds: number): void {
    this.ms += seconds * 1000;
  }
}

/** Deterministic ids: `id-1`, `id-2`, ... */
export class SequentialIds implements IdGenerator {
  private count = 0;

  constructor(private readonly prefix = 'id-') {}

  randomId(): string {
    this.count += 1;
    return `${this.prefix}${this.count}`;
  }
}

export interface LogEntry {
  level: 'info' | 'warn' | 'error';
  message: string;
  data?: Record<string, unknown>;
}

export class RecordingLogger implements Logger {
  readonly entries: LogEntry[] = [];

  info(message: string, data?: Record<string, unknown>): void {
    this.entries.push({ level: 'info', message, data });
  }

  warn(message: string, data?: Record<string, unknown>): void {
    this.entries.push({ level: 'warn', message, data });
  }

  error(message: string, data?: Record<string, unknown>): void {
    this.entries.push({ level: 'error', message, data });
  }
}

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };

/** One fresh instance of every in-memory port; structurally a `Deps` for `createApp`. */
export function createMemoryWorld() {
  return {
    meetings: new MemoryMeetingRepository(),
    connections: new MemoryConnectionRepository(),
    broadcaster: new RecordingBroadcaster(),
    scheduler: new RecordingScheduler(),
    notion: new FakeNotion(),
    summarizer: new ScriptedSummarizer(),
    config: new MemoryConfigStore(),
    clock: new FixedClock(),
    ids: new SequentialIds(),
    log: new RecordingLogger(),
  };
}

export type MemoryWorld = ReturnType<typeof createMemoryWorld>;
