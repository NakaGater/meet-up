/**
 * In-memory implementations of every port in src/core/ports.ts.
 * Used by unit tests, the local dev server and the offline E2E environment.
 */
import type { Language } from '../core/language.js';
import type {
  Broadcaster,
  Clock,
  ConfigStore,
  Connection,
  ConnectionRepository,
  IdGenerator,
  Logger,
  MeetingPage,
  MeetingRepository,
  NotionGateway,
  OrgTokenStore,
  TokenKind,
  PendingDeletion,
  SlackGateway,
  Summarizer,
  SummarizerInput,
  SystemConfigStore,
  TickScheduler,
} from '../core/ports.js';
import { MAX_SEQ, keyPart, seqPart } from '../core/keys.js';
import { cursorPosition, listPosition, pageLimit } from '../core/listing.js';
import { DEFAULT_ORG_ID, orgId as checkedOrgId, userId as checkedUserId } from '../core/org.js';
import { CachedOrgConnections } from '../adapters/org-connections.js';
import { HttpStripeGateway } from '../adapters/stripe-http.js';
import { HttpSlackGateway } from '../adapters/slack-http.js';
import { StripeSimulator } from './stripe-sim.js';
import { SlackSimulator } from './slack-sim.js';
import { checkAdvance } from '../core/plans.js';
import type { NoteBlock } from '../core/results.js';
import type {
  AiResult,
  BoardEvent,
  BoardItem,
  DetectedMeetingBlock,
  Meeting,
  ServerMessage,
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

/**
 * Like the real table (core/keys.ts): whatever becomes part of a key there is held to the same rule here,
 * so that no test passes on a fake with a key the table would refuse.
 */
const meetingKey = (id: string): string => keyPart('meeting id', id);
const connectionKey = (id: string): string => keyPart('connection id', id);
const configKey = (key: string): string => keyPart('config key', key);

export class MemoryConnectionRepository implements ConnectionRepository {
  private readonly connections = new Map<string, Connection>();
  private readonly unauthenticated = new Map<string, number>();
  private readonly frames = new Map<string, { windowStartMs: number; frames: number }>();
  /** How many calls the repository has served so far (every port method is one; the cost of a store round trip). */
  operations = 0;

  async addConnection(connection: Connection): Promise<void> {
    this.operations += 1;
    connectionKey(connection.connectionId);
    meetingKey(connection.meetingId);
    this.connections.set(connection.connectionId, structuredClone(connection));
    // Registering again replaces the stored connection, and with it the frames counted for it.
    this.frames.delete(connection.connectionId);
  }

  async getConnection(connectionId: string): Promise<Connection | undefined> {
    this.operations += 1;
    return structuredClone(this.connections.get(connectionKey(connectionId)));
  }

  async removeConnection(connectionId: string): Promise<Connection | undefined> {
    this.operations += 1;
    const stored = this.connections.get(connectionKey(connectionId));
    this.connections.delete(connectionId);
    return stored;
  }

  async listConnections(meetingId: string): Promise<Connection[]> {
    this.operations += 1;
    meetingKey(meetingId);
    return [...this.connections.values()].filter((c) => c.meetingId === meetingId).map((c) => structuredClone(c));
  }

  async countUnauthenticated(connectionId: string): Promise<number> {
    this.operations += 1;
    const count = (this.unauthenticated.get(connectionKey(connectionId)) ?? 0) + 1;
    this.unauthenticated.set(connectionId, count);
    return count;
  }

  async countFrame(connectionId: string, windowStartMs: number, weight: number): Promise<{ connection: Connection; frames: number } | undefined> {
    this.operations += 1;
    const connection = this.connections.get(connectionKey(connectionId));
    if (!connection) return undefined;
    const counted = this.frames.get(connectionId);
    const frames = (counted?.windowStartMs === windowStartMs ? counted.frames : 0) + weight;
    this.frames.set(connectionId, { windowStartMs, frames });
    return { connection: structuredClone(connection), frames };
  }

  /** Forgets every connection of the meeting (part of `MeetingRepository.deleteMeeting`). */
  removeMeeting(meetingId: string): void {
    for (const connection of [...this.connections.values()]) {
      if (connection.meetingId === meetingId) this.connections.delete(connection.connectionId);
    }
  }
}

/**
 * Give it the connection repository of the same world, so that `deleteMeeting` also forgets the
 * meeting's connections (in production both live in one table).
 */
export class MemoryMeetingRepository implements MeetingRepository {
  private readonly meetings = new Map<string, Meeting>();
  private readonly sources = new Map<string, string>();
  private readonly items = new Map<string, Map<string, BoardItem>>();
  private readonly segments = new Map<string, Map<number, TranscriptSegment>>();
  private readonly events = new Map<string, Map<number, BoardEvent>>();
  /** Meeting id -> the org the meeting belonged to. */
  private readonly pending = new Map<string, string>();
  /** The index of live meetings: from `createMeeting` until the commit that stores the meeting as ended. */
  private readonly live = new Set<string>();

  constructor(private readonly connections?: MemoryConnectionRepository) {}

  async getMeeting(id: string): Promise<Meeting | undefined> {
    return structuredClone(this.meetings.get(meetingKey(id)));
  }

  async createMeeting(meeting: Meeting, sourceKey: string | undefined): Promise<boolean> {
    // Like the real table, where all of these become part of a key.
    meetingKey(meeting.id);
    checkedOrgId(meeting.orgId);
    listPosition(meeting);
    if (sourceKey !== undefined) keyPart('source key', sourceKey);
    if (this.meetings.has(meeting.id)) return false;
    if (sourceKey !== undefined) {
      if (this.sources.has(sourceKey)) return false;
      this.sources.set(sourceKey, meeting.id);
    }
    this.meetings.set(meeting.id, structuredClone(meeting));
    this.live.add(meeting.id);
    return true;
  }

  async findMeetingIdBySource(sourceKey: string): Promise<string | undefined> {
    return this.sources.get(keyPart('source key', sourceKey));
  }

  async commit(meeting: Meeting, expectedWriteCount: number, items: BoardItem[], event?: BoardEvent, removedItemIds: string[] = []): Promise<boolean> {
    if (items.length + removedItemIds.length > MAX_ITEMS_PER_COMMIT) {
      throw new Error(`at most ${MAX_ITEMS_PER_COMMIT} items per commit`);
    }
    for (const id of [...items.map((item) => item.id), ...removedItemIds]) keyPart('item id', id);
    if (event) seqPart('revision', event.revision);
    const stored = this.meetings.get(meetingKey(meeting.id));
    if (stored?.writeCount !== expectedWriteCount || stored.orgId !== meeting.orgId) return false;
    this.meetings.set(meeting.id, structuredClone(meeting));
    if (meeting.status === 'ended') this.live.delete(meeting.id);
    const storedItems = childMap(this.items, meeting.id);
    for (const item of items) storedItems.set(item.id, structuredClone(item));
    for (const id of removedItemIds) storedItems.delete(id);
    if (event) childMap(this.events, meeting.id).set(event.revision, structuredClone(event));
    return true;
  }

  async deleteEvents(meetingId: string): Promise<void> {
    this.events.delete(meetingKey(meetingId));
  }

  async listEvents(meetingId: string, afterRevision: number, limit: number): Promise<BoardEvent[]> {
    const stored = this.events.get(meetingKey(meetingId));
    // ("After the last possible revision" is a valid question with an empty answer.)
    if (afterRevision !== MAX_SEQ) seqPart('revision', afterRevision + 1);
    return sortedValues(stored, (event) => event.revision)
      .filter((event) => event.revision > afterRevision)
      .slice(0, limit);
  }

  /**
   * Like the real table: the meeting record goes first and the deletion is noted as pending; then the
   * source binding, the connections and at most `maxRows` of the meeting's other rows (items, then
   * events, then segments) are deleted; the note goes when nothing is left.
   */
  async deleteMeeting(meetingId: string, maxRows = Infinity): Promise<boolean> {
    this.pending.set(meetingId, this.meetings.get(meetingKey(meetingId))?.orgId ?? this.pending.get(meetingId) ?? DEFAULT_ORG_ID);
    this.meetings.delete(meetingId);
    this.live.delete(meetingId);
    for (const [sourceKey, id] of [...this.sources]) {
      if (id === meetingId) this.sources.delete(sourceKey);
    }
    this.connections?.removeMeeting(meetingId);
    let room = maxRows;
    for (const rows of [this.items, this.events, this.segments]) {
      const stored: Map<unknown, unknown> = rows.get(meetingId) ?? new Map();
      const doomed = [...stored.keys()].slice(0, room);
      for (const key of doomed) stored.delete(key);
      room -= doomed.length;
      if (stored.size > 0) return false;
    }
    this.pending.delete(meetingId);
    return true;
  }

  async listPendingDeletions(): Promise<PendingDeletion[]> {
    return [...this.pending].map(([meetingId, orgId]) => ({ meetingId, orgId }));
  }

  async listLiveMeetingIds(): Promise<string[]> {
    return [...this.live];
  }

  async listMeetings(orgId: string, limit: number, cursor?: string): Promise<MeetingPage> {
    checkedOrgId(orgId);
    const size = pageLimit(limit);
    const before = cursor === undefined ? undefined : cursorPosition(cursor);
    const byPosition = new Map([...this.meetings.values()].filter((meeting) => meeting.orgId === orgId).map((meeting) => [listPosition(meeting), meeting]));
    const rest = [...byPosition.keys()]
      .filter((position) => before === undefined || position < before)
      .sort()
      .reverse();
    const page = rest.slice(0, size);
    const meetings = page.map((position) => structuredClone(byPosition.get(position) as Meeting));
    return rest.length > size ? { meetings, next: page[size - 1] as string } : { meetings };
  }

  async listItems(meetingId: string): Promise<BoardItem[]> {
    return sortedValues(this.items.get(meetingKey(meetingId)), (item) => item.order);
  }

  async listSegments(meetingId: string): Promise<TranscriptSegment[]> {
    return sortedValues(this.segments.get(meetingKey(meetingId)), (segment) => segment.seq);
  }

  async putSegments(meetingId: string, segments: TranscriptSegment[]): Promise<void> {
    for (const segment of segments) seqPart('segment sequence', segment.seq);
    const stored = childMap(this.segments, meetingKey(meetingId));
    for (const segment of segments) stored.set(segment.seq, structuredClone(segment));
  }
}

/**
 * Records every delivered message and every forced close. Connections listed in `gone` report as
 * closed; a closed connection is gone from then on.
 */
export class RecordingBroadcaster implements Broadcaster {
  readonly sent: Array<{ connectionId: string; message: ServerMessage }> = [];
  readonly closed: string[] = [];
  readonly gone = new Set<string>();
  /** When set, every `send` and `close` rejects with this error. */
  failWith: Error | undefined;

  async send(connectionId: string, message: ServerMessage): Promise<boolean> {
    if (this.failWith) throw this.failWith;
    if (this.gone.has(connectionId)) return false;
    this.sent.push({ connectionId, message: structuredClone(message) });
    return true;
  }

  async close(connectionId: string): Promise<void> {
    if (this.failWith) throw this.failWith;
    if (this.gone.has(connectionId)) return;
    this.gone.add(connectionId);
    this.closed.push(connectionId);
  }

  messagesFor(connectionId: string): ServerMessage[] {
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

export interface PostedBoardLink {
  /** Page of the meeting block. */
  pageId: string;
  /** Where the callout was appended. */
  parentId: string;
  blockId: string;
  /** The link the callout carries now. */
  url: string;
  /** Ids of the callout's blocks, as returned by `postBoardLink`: the callout and, when the board is embedded, the embed block. */
  calloutBlockIds: string[];
  /** Present (true) while an embed block showing the board follows the callout. */
  embed?: true;
}

/** A block of a page that `writeResults` wrote (`ours`) or that somebody else put there. */
export interface PageBlock {
  id: string;
  block: NoteBlock;
  ours: boolean;
}

/** One recorded write to the workspace. */
export type NotionCall =
  /** `embed` is present (true) only on a call that asked for the embedded board, `language` only on one in English. */
  | { method: 'postBoardLink'; parentId: string; blockId: string; url: string; embed?: true; language?: 'en' }
  | { method: 'updateBoardLink'; calloutBlockIds: string[]; url: string; embed?: true; language?: 'en' }
  | { method: 'removeBoardLink'; calloutBlockIds: string[] }
  | { method: 'writeResults'; pageId: string; previousBlockIds: string[]; blocks: NoteBlock[] };

const inEnglish = (language: Language | undefined): { language?: 'en' } => (language === 'en' ? { language } : {});

/** Scriptable Notion workspace: pages holding meeting-notes blocks with live transcripts. */
export class FakeNotion implements NotionGateway {
  private readonly blocks = new Map<string, FakeBlock>();
  private calloutCount = 0;
  private pageBlockCount = 0;
  private readonly pages = new Map<string, PageBlock[]>();
  /** The board-link callouts currently in the workspace. */
  boardLinks: PostedBoardLink[] = [];
  /** Every write (`postBoardLink`, `updateBoardLink`, `removeBoardLink`, `writeResults`) that went through, in order. */
  readonly calls: NotionCall[] = [];
  /** Set an error per method to make it reject until the entry is deleted. */
  readonly failures: Partial<Record<NotionMethod, Error>> = {};
  /** The pages the connection was given without a meeting note in them (see `sharePage`). */
  private readonly shared = new Set<string>();
  private readonly titles = new Map<string, string | undefined>();

  /** The person the connection belongs to shares page `pageId` (titled `title`, if given) with it: from now on the connection can read it. */
  sharePage(pageId: string, title?: string): void {
    this.shared.add(pageId);
    this.titles.set(pageId, title);
  }

  /** Like Notion: the title of a page that was shared with the connection under one. */
  async pageTitle(pageId: string): Promise<string | undefined> {
    this.failIfScripted('pageTitle');
    return this.reads(pageId) ? this.titles.get(pageId) : undefined;
  }

  /** Like Notion: a page the connection was given (`sharePage`), or one a meeting note was put in here. */
  async canReadPage(pageId: string): Promise<boolean> {
    this.failIfScripted('canReadPage');
    return this.reads(pageId);
  }

  private reads(pageId: string): boolean {
    return this.shared.has(pageId) || [...this.blocks.values()].some((entry) => entry.block.pageId === pageId);
  }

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

  async postBoardLink(parentId: string, blockId: string, url: string, embed = false, language?: Language): Promise<string[]> {
    this.failIfScripted('postBoardLink');
    if (parentId === '') throw new Error('cannot post a board link without a parent');
    this.calloutCount += 1;
    const calloutBlockIds = [`callout-${this.calloutCount}`, ...(embed ? [`embed-${this.calloutCount}`] : [])];
    const asked = embed ? { embed } : {};
    this.calls.push({ method: 'postBoardLink', parentId, blockId, url, ...asked, ...inEnglish(language) });
    this.boardLinks.push({ pageId: this.blocks.get(blockId)?.block.pageId ?? '', parentId, blockId, url, calloutBlockIds, ...asked });
    return [...calloutBlockIds];
  }

  /**
   * Rewrites the callouts whose first block is among the given ids; unknown ids are ignored. Like the
   * real gateway it adds no block: an embed block stays only where there is one and `embed` is asked for.
   */
  async updateBoardLink(calloutBlockIds: string[], url: string, embed = false, language?: Language): Promise<void> {
    this.failIfScripted('updateBoardLink');
    this.calls.push({ method: 'updateBoardLink', calloutBlockIds: [...calloutBlockIds], url, ...(embed ? { embed } : {}), ...inEnglish(language) });
    for (const link of this.boardLinks) {
      if (!calloutBlockIds.includes(link.calloutBlockIds[0] as string)) continue;
      link.url = url;
      if (!embed) delete link.embed;
    }
  }

  async removeBoardLink(calloutBlockIds: string[]): Promise<void> {
    this.failIfScripted('removeBoardLink');
    this.calls.push({ method: 'removeBoardLink', calloutBlockIds: [...calloutBlockIds] });
    this.boardLinks = this.boardLinks.filter((link) => !calloutBlockIds.includes(link.calloutBlockIds[0] as string));
  }

  /** Puts a block that is not ours at the end of a page (what a person wrote there); returns its id. */
  addPageBlock(pageId: string, text: string): string {
    return this.append(pageId, [{ type: 'paragraph', text }], false)[0] as string;
  }

  /** The blocks at the end of a page, in order: what `writeResults` wrote and what `addPageBlock` put there. */
  pageBlocks(pageId: string): PageBlock[] {
    return (this.pages.get(pageId) ?? []).map((entry) => ({ ...entry }));
  }

  /** `pageBlocks` of every page that ever held a block, by page id. */
  allPages(): Record<string, PageBlock[]> {
    return Object.fromEntries([...this.pages.keys()].map((pageId) => [pageId, this.pageBlocks(pageId)]));
  }

  /** Like the real gateway: exactly the named blocks go (wherever they are; unknown ids are ignored), then the new ones are appended. */
  async writeResults(pageId: string, previousBlockIds: string[], blocks: NoteBlock[]): Promise<string[]> {
    this.failIfScripted('writeResults');
    if (pageId === '') throw new Error('cannot write results without a page');
    this.calls.push({ method: 'writeResults', pageId, previousBlockIds: [...previousBlockIds], blocks: blocks.map((block) => ({ ...block })) });
    for (const [page, entries] of this.pages) {
      this.pages.set(page, entries.filter((entry) => !previousBlockIds.includes(entry.id)));
    }
    return this.append(pageId, blocks, true);
  }

  private append(pageId: string, blocks: NoteBlock[], ours: boolean): string[] {
    const added = blocks.map((block): PageBlock => ({ id: `page-block-${(this.pageBlockCount += 1)}`, block: { ...block }, ours }));
    this.pages.set(pageId, [...(this.pages.get(pageId) ?? []), ...added]);
    return added.map((entry) => entry.id);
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

const wallClock: Clock = { now: () => new Date().toISOString() };

/**
 * Entries with a TTL expire by `clock` (default: the wall clock) and are then as good as absent. Values and
 * counters share one key space, like the rows of the table: a key holds one or the other.
 */
type ConfigEntries = Map<string, { value: string | undefined; count: number; expiresAtMs: number }>;

class MemoryKeySpace implements ConfigStore {
  constructor(
    protected readonly clock: Clock,
    private readonly entries: ConfigEntries = new Map(),
  ) {}

  private live(key: string): { value: string | undefined; count: number; expiresAtMs: number } | undefined {
    const entry = this.entries.get(configKey(key));
    if (entry && entry.expiresAtMs <= Date.parse(this.clock.now())) this.entries.delete(key);
    return this.entries.get(key);
  }

  async get(key: string): Promise<string | undefined> {
    return this.live(key)?.value;
  }

  async setIfAbsent(key: string, value: string, ttlSeconds?: number): Promise<boolean> {
    if (this.live(key) !== undefined) return false;
    await this.set(key, value, ttlSeconds);
    return true;
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    const expiresAtMs = Date.parse(this.clock.now()) + (ttlSeconds ?? Infinity) * 1000;
    this.entries.set(configKey(key), { value, count: 0, expiresAtMs });
  }

  async list(prefix: string): Promise<Array<{ key: string; value: string }>> {
    keyPart('config key prefix', prefix);
    return [...this.entries.keys()]
      .filter((key) => key.startsWith(prefix))
      .sort()
      .flatMap((key) => {
        const value = this.live(key)?.value;
        return value === undefined ? [] : [{ key, value }];
      });
  }

  async delete(key: string): Promise<void> {
    this.entries.delete(configKey(key));
  }

  async increment(key: string, ttlSeconds: number): Promise<number> {
    const current = this.live(key);
    const next = current
      ? { ...current, count: current.count + 1 }
      : { value: undefined, count: 1, expiresAtMs: Date.parse(this.clock.now()) + ttlSeconds * 1000 };
    this.entries.set(key, next);
    return next.count;
  }

  async counter(key: string): Promise<number> {
    return this.live(key)?.count ?? 0;
  }

  async advance(part: string, from: number, to: number, total: string, ttlSeconds: number): Promise<boolean> {
    checkAdvance(from, to);
    configKey(total);
    // (Checked and written without a pause in between: one step, like the transaction of the table.)
    if ((this.live(part)?.count ?? 0) !== from) return false;
    const expiresAtMs = Date.parse(this.clock.now()) + ttlSeconds * 1000;
    for (const [key, add] of [[part, to - from], [total, to - from]] as const) {
      const current = this.live(key) ?? { value: undefined, count: 0, expiresAtMs };
      this.entries.set(key, { ...current, count: current.count + add });
    }
    return true;
  }

  async deleteIfEquals(key: string, expected: string): Promise<boolean> {
    if (this.live(key)?.value !== expected) return false;
    this.entries.delete(key);
    return true;
  }

  async replace(key: string, expected: string, value: string): Promise<boolean> {
    const current = this.live(key);
    if (current?.value !== expected) return false;
    this.entries.set(key, { ...current, value });
    return true;
  }

  async keys(prefix: string): Promise<string[]> {
    keyPart('config key prefix', prefix);
    return [...this.entries.keys()]
      .filter((key) => key.startsWith(prefix) && this.live(key) !== undefined)
      .sort();
  }
}

/**
 * The system-wide key space and, through `forOrg`, one key space per org, each with entries of its own.
 * Like the real table: the default org's key space is the system-wide one.
 */
export class MemoryConfigStore extends MemoryKeySpace implements SystemConfigStore {
  private readonly orgs = new Map<string, ConfigEntries>();

  constructor(clock: Clock = wallClock) {
    super(clock);
  }

  forOrg(orgId: string): ConfigStore {
    if (checkedOrgId(orgId) === DEFAULT_ORG_ID) return this;
    return new MemoryKeySpace(this.clock, childMap(this.orgs, orgId));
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

  advanceMs(ms: number): void {
    this.ms += ms;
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

/** The tokens of the orgs' connections, kept as they are (there is nothing to protect them from in a test). */
export class MemoryOrgTokenStore implements OrgTokenStore {
  private readonly tokens = new Map<string, string>();
  /** Every `get`, in order: what was read, and when a cached connection was read again. */
  readonly reads: Array<{ orgId: string; userId: string; provider: TokenKind }> = [];

  private static key(orgId: string, userId: string, provider: TokenKind): string {
    return `${checkedOrgId(orgId)}#${checkedUserId(userId)}#${provider}`;
  }

  async put(orgId: string, userId: string, provider: TokenKind, token: string): Promise<void> {
    this.tokens.set(MemoryOrgTokenStore.key(orgId, userId, provider), token);
  }

  async get(orgId: string, userId: string, provider: TokenKind): Promise<string | undefined> {
    const key = MemoryOrgTokenStore.key(orgId, userId, provider);
    this.reads.push({ orgId, userId, provider });
    return this.tokens.get(key);
  }

  async delete(orgId: string, userId: string, provider: TokenKind): Promise<void> {
    this.tokens.delete(MemoryOrgTokenStore.key(orgId, userId, provider));
  }

  async deleteAll(orgId: string): Promise<void> {
    const prefix = `${checkedOrgId(orgId)}#`;
    for (const key of [...this.tokens.keys()]) if (key.startsWith(prefix)) this.tokens.delete(key);
  }
}

/**
 * The workspaces behind the access tokens: every token opens its own simulated Notion workspace and its
 * own simulated Slack workspace (which, like Slack, refuses every other token), made on first use.
 */
export class MemoryWorkspaces {
  private readonly notions = new Map<string, FakeNotion>();
  private readonly slacks = new Map<string, SlackSimulator>();

  constructor(
    private readonly nowMs: () => number,
    private readonly sleep: (ms: number) => Promise<void>,
  ) {}

  /** The Notion workspace `token` gives access to (it is its own gateway). */
  notion(token: string): FakeNotion {
    let workspace = this.notions.get(token);
    if (workspace === undefined) this.notions.set(token, (workspace = new FakeNotion()));
    return workspace;
  }

  /** Makes `token` open `workspace` (a workspace that exists already, e.g. one that got a new token). */
  attachNotion(token: string, workspace: FakeNotion): void {
    this.notions.set(token, workspace);
  }

  /** The Slack workspace whose bot token is `token`. */
  slack(token: string): SlackSimulator {
    let workspace = this.slacks.get(token);
    if (workspace === undefined) this.slacks.set(token, (workspace = new SlackSimulator(this.nowMs, undefined, token)));
    return workspace;
  }

  /** A real Slack gateway that talks to that workspace with `token`. */
  slackGateway(token: string): SlackGateway {
    return new HttpSlackGateway({ token, fetch: this.slack(token).fetch, sleep: this.sleep });
  }
}

/**
 * The orgs' connections of a memory world: the real `CachedOrgConnections` over the world's token store
 * and simulated workspaces, with `defaults` as the gateways of the default org.
 */
export function memoryOrgConnections(
  world: { orgTokens: OrgTokenStore; workspaces: MemoryWorkspaces; clock: Clock },
  defaults: { notion: NotionGateway; slack: SlackGateway },
): CachedOrgConnections {
  const { orgTokens, workspaces, clock } = world;
  return new CachedOrgConnections({
    tokens: orgTokens,
    defaults,
    create: { notion: (token) => workspaces.notion(token), slack: (token) => workspaces.slackGateway(token) },
    clock,
  });
}

/** One fresh instance of every in-memory port; structurally a `Deps` for `createApp`. */
export function createMemoryWorld() {
  const connections = new MemoryConnectionRepository();
  const clock = new FixedClock();
  /** Every pause the app asked for, in ms. */
  const sleeps: number[] = [];
  /** Sleeping takes no real time: it moves the clock. */
  const sleep = async (ms: number): Promise<void> => {
    sleeps.push(ms);
    clock.advanceMs(ms);
  };
  /** The simulated Slack workspace; `slack` is the real gateway talking to it. */
  const slackSim = new SlackSimulator(() => Date.parse(clock.now()));
  /** The workspaces of the default org: `notion` and `slack` (the real gateway talking to `slackSim`). */
  const notion = new FakeNotion();
  const slack: SlackGateway = new HttpSlackGateway({ token: slackSim.botToken, fetch: slackSim.fetch, sleep });
  const orgTokens = new MemoryOrgTokenStore();
  /** The workspaces of every other org, by the token stored for it. */
  const workspaces = new MemoryWorkspaces(() => Date.parse(clock.now()), sleep);
  /** The simulated Stripe; `stripeGateway` is the real gateway talking to it (an app has billing only when it is given that as `billing`). */
  const stripe = new StripeSimulator(() => Date.parse(clock.now()));
  const stripeGateway = new HttpStripeGateway({ secretKey: stripe.secretKey, webhookSecret: stripe.webhookSecret, prices: stripe.prices, fetch: stripe.fetch });
  return {
    stripe,
    stripeGateway,
    sleeps,
    sleep,
    slackSim,
    slack,
    orgTokens,
    workspaces,
    orgConnections: memoryOrgConnections({ orgTokens, workspaces, clock }, { notion, slack }),
    /** No jitter: always the longest pause. */
    random: (): number => 0.999,
    meetings: new MemoryMeetingRepository(connections),
    connections,
    broadcaster: new RecordingBroadcaster(),
    scheduler: new RecordingScheduler(),
    notion,
    summarizer: new ScriptedSummarizer(),
    config: new MemoryConfigStore(clock),
    clock,
    ids: new SequentialIds(),
    log: new RecordingLogger(),
  };
}

export type MemoryWorld = ReturnType<typeof createMemoryWorld>;
