/**
 * Domain model (SSOT: docs/design.html "データモデル").
 * Pure data types only. No I/O, no AWS, no Notion SDK types here.
 */

/** Kinds of structured items shown on the board. */
export type ItemKind = 'topic' | 'decision' | 'open_question' | 'action_item';

/**
 * Status vocabulary per kind:
 *  - topic:         'pending' (not yet discussed) | 'active' (being discussed) | 'done'
 *  - decision:      'decided'
 *  - open_question: 'open' | 'resolved'
 *  - action_item:   'todo' | 'done'
 */
export type ItemStatus = 'pending' | 'active' | 'done' | 'decided' | 'open' | 'resolved' | 'todo';

/** Fields a human or the AI may change on an item. */
export type EditableField = 'text' | 'detail' | 'status' | 'owner' | 'due' | 'topicId';

export interface BoardItem {
  id: string;
  kind: ItemKind;
  /** One-line headline. */
  text: string;
  /** Optional supporting detail / nuance. Empty string when absent. */
  detail: string;
  status: ItemStatus;
  /** Action item owner (free text). Empty string when absent. */
  owner: string;
  /** Action item due (free text, e.g. "来週金曜"). Empty string when absent. */
  due: string;
  /** Parent topic id, or '' when not attached to a topic. */
  topicId: string;
  /** Who created the item. */
  origin: 'ai' | 'human';
  /**
   * Fields a human has edited. The AI must never overwrite these
   * (human corrections are authoritative) until a human unlocks them.
   */
  lockedFields: EditableField[];
  /** Tombstone. Deleted items stay stored so the AI does not resurrect them. */
  deleted: boolean;
  /** Monotonic per-item version, starts at 1, +1 on every stored change. */
  version: number;
  /** ISO-8601 timestamp of the last change. */
  updatedAt: string;
  /** Display name of the last human editor, or 'AI'. */
  updatedBy: string;
  /** Stable ordering key within the board (creation order). */
  order: number;
}

export type MeetingStatus = 'live' | 'ended';

export interface Meeting {
  id: string;
  title: string;
  status: MeetingStatus;
  /** Where the transcript comes from. */
  source: MeetingSource;
  /** SHA-256 hex of the edit key (capability token granting read+write). */
  editKeyHash: string;
  /** SHA-256 hex of the view key (capability token granting read only). */
  viewKeyHash: string;
  /** Overall running summary of the meeting ("いまどうなっているか"). */
  summary: string;
  /** True once a human edited the summary; AI then stops overwriting it. */
  summaryLocked: boolean;
  /** Board revision: +1 on every change visible to clients. */
  revision: number;
  /** Storage-level optimistic lock: +1 on EVERY commit (visible or bookkeeping). */
  writeCount: number;
  /** Highest transcript segment sequence already summarized. */
  summarizedSeq: number;
  /** Highest transcript segment sequence stored. */
  lastSeq: number;
  /** Counter used to assign BoardItem.order and ids. */
  itemCounter: number;
  createdAt: string;
  updatedAt: string;
  /** ISO time of the last transcript change (for idle detection). */
  lastTranscriptAt: string;
  /** ISO time of the last summarization run ('' if never). */
  lastSummarizedAt: string;
  endedAt: string;
  /**
   * Sequence number the next poll tick must carry. Exactly one tick message per
   * value is acted on (claiming it commits `tickSeq + 1`), which collapses
   * duplicate deliveries and keeps a single tick chain per meeting. Starts at 0.
   */
  tickSeq: number;
  /** ISO time the latest tick was claimed ('' before the first); start of that tick's lease. */
  tickClaimedAt: string;
  /** True once an editor asked to end the meeting; the next tick runs the final pass. */
  endRequested: boolean;
  /** Consecutive failed summarizer calls for the oldest pending batch (0 after a success or a skip). */
  summarizeFailures: number;
  /** ISO time of the last failed summarizer call ('' if none); start of the retry backoff. */
  lastSummarizeAttemptAt: string;
  /**
   * ISO time since which the transcript source has been reporting 'ended' ('' while it
   * records, and for push meetings). Start of the draining phase for late transcripts.
   */
  sourceEndedAt: string;
}

export type MeetingSource =
  | { type: 'notion'; pageId: string; blockId: string }
  | { type: 'push' };

/** One unit of transcript. `sourceId` is stable in the source (e.g. Notion block id). */
export interface TranscriptSegment {
  /** Monotonic sequence in our store; re-assigned when the source text changes. */
  seq: number;
  sourceId: string;
  speaker: string;
  text: string;
}

/** What a transcript source returns for one fetch. */
export interface SourceTranscript {
  /** 'in_progress' while recording (or not started yet), 'ended' once the source says the meeting is over. */
  state: 'in_progress' | 'ended';
  title: string;
  segments: Array<{ sourceId: string; speaker: string; text: string }>;
}

/** A meeting-notes block found in a Notion page. */
export interface DetectedMeetingBlock {
  /** Page the block lives in ('' if unknown). Equals `blockId` for a full-page meeting note. */
  pageId: string;
  blockId: string;
  /** Direct parent of the block: `parent.page_id` or `parent.block_id` ('' if unknown). */
  parentId: string;
  title: string;
  /**
   * Mapped from Notion `meeting_notes.status`:
   *  transcription_not_started -> 'not_started'
   *  transcription_in_progress | transcription_paused -> 'in_progress'
   *  summary_in_progress | notes_ready | transcription_failed -> 'ended'
   *  missing/unknown -> 'not_started'
   */
  state: 'not_started' | 'in_progress' | 'ended';
  /** Block id whose children hold the transcript ('' if unknown yet). */
  transcriptBlockId: string;
  /** ISO time of last activity: recording.end_time, else block last_edited_time, else ''. */
  lastActivityAt: string;
}

/* ---------- Operations ---------- */

/** Operation proposed by the AI summarizer. `ref` lets later ops refer to an item added in the same batch. */
export type AiOp =
  | {
      op: 'add';
      ref?: string;
      kind: ItemKind;
      text: string;
      detail?: string;
      status?: ItemStatus;
      owner?: string;
      due?: string;
      /** Existing item id or a `ref` of an earlier add in the same batch. */
      topicId?: string;
    }
  | { op: 'update'; id: string; fields: Partial<Record<EditableField, string>> }
  | { op: 'remove'; id: string };

export interface AiResult {
  /** New overall summary, or undefined to keep the current one. */
  summary?: string;
  ops: AiOp[];
}

/** Operation requested by a human via the web page. */
export type HumanOp =
  | {
      op: 'add';
      kind: ItemKind;
      text: string;
      detail?: string;
      status?: ItemStatus;
      owner?: string;
      due?: string;
      topicId?: string;
    }
  | {
      op: 'update';
      id: string;
      /** Version the editor saw; mismatch => conflict. */
      baseVersion: number;
      fields: Partial<Record<EditableField, string>>;
    }
  | { op: 'delete'; id: string; baseVersion: number }
  | { op: 'restore'; id: string; baseVersion: number }
  /** Give fields back to the AI. */
  | { op: 'unlock'; id: string; baseVersion: number; fields: EditableField[] }
  | { op: 'set_summary'; summary: string }
  | { op: 'unlock_summary' };

/** Result of applying one op to in-memory state. */
export type ApplyOutcome =
  | { ok: true; item: BoardItem }
  | { ok: false; reason: 'not_found' | 'conflict' | 'invalid' | 'locked' | 'duplicate' | 'noop'; current?: BoardItem };

/* ---------- Wire protocol (server -> browser) ---------- */

export interface BoardSnapshot {
  meeting: {
    id: string;
    title: string;
    status: MeetingStatus;
    summary: string;
    summaryLocked: boolean;
    revision: number;
    createdAt: string;
    endedAt: string;
  };
  items: BoardItem[];
  /** 'edit' or 'view' depending on the key presented. */
  access: 'edit' | 'view';
}

/** Pushed over WebSocket whenever the board changes. */
export interface BoardPatch {
  type: 'patch';
  meetingId: string;
  /** Revision after this patch. Clients re-fetch a snapshot if they detect a gap. */
  revision: number;
  /** Changed items (full objects, including tombstones). */
  items: BoardItem[];
  /** Present when meeting-level fields changed. */
  meeting?: Partial<BoardSnapshot['meeting']>;
}
