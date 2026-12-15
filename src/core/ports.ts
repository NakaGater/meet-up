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
  scheduleTick(meetingId: string, delaySeconds: number): Promise<void>;
}

/** Notion (or any other) workspace access. */
export interface NotionGateway {
  /** Most recently edited meeting-notes blocks visible to the integration (for the periodic sweep). */
  listRecentMeetingBlocks(limit: number): Promise<DetectedMeetingBlock[]>;
  /** Finds meeting-notes blocks directly inside a page. */
  findMeetingBlocks(pageId: string): Promise<DetectedMeetingBlock[]>;
  /** Reads the current transcript of a meeting-notes block. */
  fetchTranscript(blockId: string): Promise<SourceTranscript>;
  /** Posts the live board link into the Notion page so participants can open it. */
  postBoardLink(pageId: string, blockId: string, url: string): Promise<void>;
}

export interface SummarizerInput {
  meetingTitle: string;
  summary: string;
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
}

export interface Logger {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}
