/**
 * Ports (hexagonal architecture). The application layer (src/app) depends only on
 * these interfaces; adapters in src/adapters (AWS / Notion / Claude) and
 * src/local (in-memory) implement them.
 */
import type {
  AiResult,
  BoardItem,
  BoardPatch,
  DetectedMeetingBlock,
  Meeting,
  SourceTranscript,
  TranscriptSegment,
} from './types.js';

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
   * At most 90 items per commit.
   */
  commit(meeting: Meeting, expectedWriteCount: number, items: BoardItem[]): Promise<boolean>;

  /**
   * Ids of the meetings whose stored status is 'live' (in no particular order): a meeting
   * is listed from `createMeeting` until the `commit` that stores it as 'ended'.
   */
  listLiveMeetingIds(): Promise<string[]>;

  listItems(meetingId: string): Promise<BoardItem[]>;

  listSegments(meetingId: string): Promise<TranscriptSegment[]>;
  putSegments(meetingId: string, segments: TranscriptSegment[]): Promise<void>;
}

export interface ConnectionRepository {
  addConnection(meetingId: string, connectionId: string): Promise<void>;
  removeConnection(connectionId: string): Promise<void>;
  listConnections(meetingId: string): Promise<string[]>;
}

/** Pushes messages to connected browsers. */
export interface Broadcaster {
  /** Returns false when the connection is gone (caller should remove it). */
  send(connectionId: string, message: BoardPatch): Promise<boolean>;
}

/** Schedules the next poll tick for a meeting (SQS delay queue in AWS). */
export interface TickScheduler {
  /**
   * `seq` is the `Meeting.tickSeq` the tick is meant for; it is handed back to
   * `app.tick(meetingId, seq)`. Delivery is at-least-once: duplicates are fine.
   */
  scheduleTick(meetingId: string, delaySeconds: number, seq: number): Promise<void>;
}

/** The two capability links of a board. */
export interface BoardLinks {
  /** Read + write (for the participants). */
  editUrl: string;
  /** Read only. */
  viewUrl: string;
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
   */
  findMeetingBlocks(pageId: string, blockIds?: string[]): Promise<DetectedMeetingBlock[]>;
  /** Reads the current transcript of a meeting-notes block. */
  fetchTranscript(blockId: string): Promise<SourceTranscript>;
  /**
   * Posts the live board links (the edit link for participants and the view-only link)
   * next to the meeting block so participants can open the board: appended to the children of `parentId`, right after block `blockId`. When
   * `parentId === blockId` (full-page meeting note) it is appended to the page itself.
   * Rejects when `parentId` is ''.
   */
  postBoardLink(parentId: string, blockId: string, links: BoardLinks): Promise<void>;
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
  /** Sets the value only if absent. Returns true if written. */
  setIfAbsent(key: string, value: string): Promise<boolean>;
  /** Removes the value (no-op when absent). */
  delete(key: string): Promise<void>;
}

export interface Logger {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}
