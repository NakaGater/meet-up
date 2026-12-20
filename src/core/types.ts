import type { StopReason, UsageWarning } from './plans.js';
/**
 * Domain model (documented in docs/spec.html).
 * Pure data types only. No I/O, no AWS, no Notion SDK types here.
 */

/**
 * Kinds of cards on the board (v2 — discussion map; see docs/ux.html).
 *  topic          議題 (agenda item; top level)
 *  issue          論点 (the question on the table; child of a topic or top level)
 *  option         選択肢 (a position on an issue; child of an issue)
 *  pro / con      賛成の根拠 / 懸念・反対 (argument; child of an option, or directly of an issue)
 *  fact           前提・事実
 *  risk           懸念・リスク
 *  open_question  未決事項
 *  action_item    アクション
 *  parking        パーキングロット (tangent to revisit)
 *  note           付箋 (free sticky; humans only — the AI never creates notes)
 *  link           relation between two cards (not a card itself; uses from/to/linkType)
 * Decisions are NOT a kind: a decision is the state of an issue (status + chosen + rationale).
 */
export type ItemKind =
  | 'topic' | 'issue' | 'option' | 'pro' | 'con' | 'fact' | 'risk'
  | 'open_question' | 'action_item' | 'parking' | 'note' | 'link';

/**
 * Status vocabulary per kind:
 *  - topic:         'pending' | 'active' | 'done'                     (default 'pending'; AI default 'active')
 *  - issue:         'diverging' (発散中) | 'converging' (収束中) | 'tentative' (仮決定: AI or human proposed,
 *                   awaiting confirmation) | 'decided' (確定: confirmed by a human) | 'deferred' (持ち越し)
 *                                                                     (default 'diverging')
 *  - option:        'open' | 'rejected' (不採用) | 'withdrawn' (撤回)  (default 'open'; "chosen" is derived
 *                   from the parent issue's `chosen`)
 *  - open_question: 'open' | 'resolved'                               (default 'open')
 *  - action_item:   'todo' | 'done'                                   (default 'todo')
 *  - every other kind: '' (no status)
 */
export type ItemStatus =
  | '' | 'pending' | 'active' | 'done'
  | 'diverging' | 'converging' | 'tentative' | 'decided' | 'deferred'
  | 'open' | 'rejected' | 'withdrawn' | 'resolved' | 'todo';

/** Relation types for kind 'link'. Mutual exclusion is NOT a link: it is `optionMode: 'xor'` on the issue. */
export type LinkType = 'opposes' | 'supports' | 'blocks' | 'leads' | 'answers';

/** Fields a human or the AI may change on an item through `update` (string-valued on the wire). */
export type EditableField =
  | 'text' | 'detail' | 'status' | 'owner' | 'due' | 'parentId'
  | 'optionMode' | 'axis' | 'chosen' | 'rationale' | 'rejectedReason' | 'speaker' | 'plannedMinutes';

export type Stamp = 'like' | 'question' | 'warn';

export interface BoardItem {
  id: string;
  kind: ItemKind;
  /** One-line headline (for an issue: the question). Empty for links. */
  text: string;
  /** Optional supporting detail / nuance. '' when absent. */
  detail: string;
  status: ItemStatus;
  /** Owner / resolver (action_item, open_question). '' when absent. */
  owner: string;
  /** Due (free text). '' when absent. */
  due: string;
  /** Parent card id per the kind rules in ItemKind, or ''. */
  parentId: string;

  /** issue: 'xor' = options are mutually exclusive (排反・どれか1つ), 'any' = can be combined (両立可). '' otherwise. */
  optionMode: 'xor' | 'any' | '';
  /** issue: short label of what the disagreement is about (対立軸, e.g. "商機 vs 品質"). '' when none. */
  axis: string;
  /** issue: ids of the chosen option(s) when tentative/decided ([] when none or when decided without options). */
  chosen: string[];
  /** issue: why it was decided that way ('' when none). For a decision without options, `detail` holds the decision text. */
  rationale: string;
  /** option: why it was rejected / withdrawn ('' when none). */
  rejectedReason: string;
  /** Who voiced it, only when the transcript says so ('' = unknown). Never guessed. */
  speaker: string;
  /** topic: time-box in minutes (0 = none). */
  plannedMinutes: number;

  /** link: source and target card ids, and relation type ('' for non-links). */
  from: string;
  to: string;
  linkType: LinkType | '';

  /** Transcript segments (TranscriptSegment.sourceId) this was derived from; max 5; [] for human-made. */
  evidence: string[];
  /** AI confidence. Human-made or human-confirmed items are 'high'. 'low' items show 要確認. */
  confidence: 'high' | 'low';
  /** Display name of the human who confirmed it ('' if unconfirmed). */
  confirmedBy: string;
  /**
   * issue: evidence ids of tentative decisions a human rejected ("まだ"). The AI may not
   * re-propose a tentative decision whose evidence is entirely contained in this list. Max 20.
   */
  rejectedEvidence: string[];
  /** issue: AI's suggestion to reconsider a human-confirmed decision ('' when none). Never changes the decision itself. */
  reconsider: string;
  /** issue: how many times discussion returned to this issue after moving on (堂々巡り signal). */
  revisits: number;

  /** topic: accumulated seconds in 'active' (server-maintained), and ISO start of the current active stretch ('' if not active). */
  activeSeconds: number;
  activeSince: string;

  /** Canvas position pinned by a human (excluded from auto-layout), or null = auto-layout. The AI never writes it. */
  pos: { x: number; y: number } | null;
  /** Stamps: display names per stamp (max 20 names each). Does not bump `version`. */
  reactions: Partial<Record<Stamp, string[]>>;

  origin: 'ai' | 'human';
  /** Fields a human has edited; the AI must never overwrite these until a human unlocks them. */
  lockedFields: EditableField[];
  /** Tombstone. Deleted items stay stored so the AI does not resurrect them. */
  deleted: boolean;
  /** Edit-concurrency token: starts at 1, +1 on every content change. NOT bumped by move/unpin/react. */
  version: number;
  createdAt: string;
  updatedAt: string;
  /** Display name of the last human editor, or 'AI'. */
  updatedBy: string;
  /** Stable ordering key within the board (creation order). */
  order: number;
}

export type MeetingStatus = 'live' | 'ended';

export interface Meeting {
  id: string;
  /**
   * The organisation the meeting belongs to (see org.ts). Set when the meeting is created and never
   * changed: the repositories refuse a commit that carries another one.
   */
  orgId: string;
  /**
   * The user of the org whose connection the meeting's source is read and written with ('' = none: the
   * default org's meetings use the deployment's own connection, a push meeting has no source). Set when
   * the meeting is created and never changed; no other user's connection is ever used in its place.
   */
  connectionUserId: string;
  title: string;
  status: MeetingStatus;
  /** Where the transcript comes from. */
  source: MeetingSource;
  /** SHA-256 hex of the meeting key (the single capability token: whoever has the link can read and edit). */
  editKeyHash: string;
  /** Overall running summary of the meeting ("いまどうなっているか"). */
  summary: string;
  /** True once a human edited the summary; AI then stops overwriting it. */
  summaryLocked: boolean;
  /** AI suggestion for what to settle next (次に決めるべきこと). '' when none. */
  nextUp: string;
  /** Number of summarizer (LLM) calls made for this meeting; capped by config (SEC-1). */
  llmCalls: number;
  /**
   * What we posted the board link as, for rewriting it on key rotation and removing it on deletion:
   * the Notion block ids of the callout, or (Slack huddle) the timestamp of our reply in the huddle thread.
   */
  calloutBlockIds: string[];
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
  /**
   * AI apply lease (second audit, N2): ISO time until which the tick that is about to store an AI result
   * (or the end of the meeting) has the board to itself ('' = no lease). Writers on behalf of people wait
   * for it; it is cleared by the tick's commit and harmless once expired.
   */
  aiLockUntil: string;
  /** Per-meeting op rate limit (N2): ISO start of the current 1-second window ('' before the first op) ... */
  opWindowStart: string;
  /** ... and the human ops committed in that window. */
  opWindowCount: number;
  /** Replay events stored since the meeting began or its history was last cleared (N6); capped by config. */
  eventCount: number;
  /** ISO time the replay history was last cleared by a key holder ('' = never) (N6). */
  historyClearedAt: string;
  /**
   * Fourth audit, S3 / S4: ISO time since which the board link at the source (the reply in the huddle
   * thread, the Notion callout) is owed: it was never posted, or it does not carry the current key
   * ('' = nothing is owed). The tick settles it (see `App.rotateKeys`).
   */
  linkPendingSince: string;
  /**
   * Fourth audit, S3: ISO time the latest writer of the link at the source began ('' = never): the
   * creation of the meeting, a rotation of its key, or the tick settling an owed link. For
   * ROTATE_MIN_INTERVAL_SECONDS from then on nobody else writes the link (two writes cannot land out of
   * order) and key holders cannot rotate again.
   */
  rotatedAt: string;
  /**
   * Fourth audit, S1 (Slack huddles): the huddle's transcript file, once Slack named it ('' = not yet, and
   * for every other source). Never changed afterwards: the transcript is read from this file and no other.
   */
  transcriptFileId: string;
  /** Fourth audit, S5 (Slack huddles): timestamp of the last reply of the huddle thread searched for that file so far ('' = none). */
  threadSearchedTs: string;
  /**
   * Results written back to the source page (a Notion meeting; results.ts): the ids of the blocks WE
   * created there for the results section, in order ([] = none). The next write deletes exactly these
   * and no other block of the page.
   */
  resultBlockIds: string[];
  /**
   * ISO time since which the results section at the source is owed: the meeting ended, or its board was
   * changed after the end, and the section does not say so yet ('' = nothing is owed). The tick settles it.
   */
  resultsPendingSince: string;
  /**
   * Usage metering (core/plans.ts; only meetings of metered accounts, i.e. of every org but the default one).
   * `planOrdinal`: which of its account's meetings of the month it was created in this meeting is (1 = the
   * first; 0 = not counted: the default org's, or not counted yet).
   * `usage`: the metered seconds of the meeting, per usage period (`YYYY-MM`) they were counted in.
   * `meteredAt`: ISO time up to which the meeting's time is counted ('' = nothing was counted yet).
   * `usageLimited`: the AI is stopped for this meeting because a limit of its account's plan (or the
   * operator's cap) is reached; people go on editing, the transcript goes on being stored.
   * `usageStop`: which limit that is ('' while none is; also for a meeting that was stopped before the
   * cause was recorded). `usageWarning`: what is said shortly before a limit ('' = nothing).
   */
  planOrdinal: number;
  usage: Record<string, number>;
  meteredAt: string;
  usageLimited: boolean;
  usageStop: StopReason;
  usageWarning: UsageWarning;
}

export type MeetingSource =
  | { type: 'notion'; pageId: string; blockId: string }
  /** A Slack huddle: the huddle thread message `messageTs` in channel `channelId` of workspace `teamId`. */
  | { type: 'slack'; teamId: string; channelId: string; messageTs: string }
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

/** A Slack huddle, as its huddle thread message describes it (src/core/slack.ts). */
export interface DetectedHuddle {
  teamId: string;
  channelId: string;
  /** Timestamp of the huddle thread message: with the channel, the identity of the huddle. */
  messageTs: string;
  /** The name the huddle was given ('' when none). */
  title: string;
  state: 'in_progress' | 'ended';
  /** ISO time the huddle ended ('' while it runs, or when unknown). */
  lastActivityAt: string;
}

/* ---------- Operations ---------- */

/** String-valued field changes. `chosen` is a comma-separated id list; `plannedMinutes` a decimal integer. */
export type FieldChanges = Partial<Record<EditableField, string>>;

/**
 * Operation proposed by the AI summarizer. `ref` lets later ops in the same batch refer to an
 * item added earlier (usable wherever an item id is expected: parentId, from, to, chosen, update/remove id).
 * `evidence` holds TranscriptSegment.sourceId values (the adapter maps the model's short indices to them).
 */
export type AiOp =
  | {
      op: 'add';
      ref?: string;
      kind: ItemKind; // never 'note'
      text?: string;
      detail?: string;
      status?: ItemStatus;
      owner?: string;
      due?: string;
      parentId?: string;
      optionMode?: 'xor' | 'any';
      axis?: string;
      speaker?: string;
      plannedMinutes?: number;
      from?: string;
      to?: string;
      linkType?: LinkType;
      evidence?: string[];
      confidence?: 'high' | 'low';
    }
  | {
      op: 'update';
      id: string;
      fields: FieldChanges;
      /** Appended to the item's evidence (deduplicated, newest kept, max 5). */
      evidence?: string[];
      confidence?: 'high' | 'low';
      /** issue only: the discussion came back to this issue (increments `revisits`). */
      revisited?: boolean;
      /** issue only: suggestion to reconsider a confirmed decision ('' clears it). */
      reconsider?: string;
    }
  | { op: 'remove'; id: string };

export interface AiResult {
  /** New overall summary, or undefined to keep the current one. */
  summary?: string;
  /** New "next to decide" suggestion, or undefined to keep ('' clears). */
  nextUp?: string;
  ops: AiOp[];
}

/** Operation requested by a human via the web page. */
export type HumanOp =
  | {
      op: 'add';
      kind: ItemKind;
      text?: string;
      detail?: string;
      status?: ItemStatus;
      owner?: string;
      due?: string;
      parentId?: string;
      optionMode?: 'xor' | 'any';
      axis?: string;
      speaker?: string;
      plannedMinutes?: number;
      from?: string;
      to?: string;
      linkType?: LinkType;
      pos?: { x: number; y: number };
    }
  | { op: 'update'; id: string; /** Version the editor saw; mismatch => conflict. */ baseVersion: number; fields: FieldChanges }
  | { op: 'delete'; id: string; baseVersion: number }
  | { op: 'restore'; id: string; baseVersion: number }
  /** Give fields back to the AI. */
  | { op: 'unlock'; id: string; baseVersion: number; fields: EditableField[] }
  /**
   * Confirm: a 'tentative' issue becomes 'decided' (status, chosen, rationale locked, confirmedBy set);
   * any other low-confidence item becomes confidence 'high' with confirmedBy set.
   */
  | { op: 'confirm'; id: string; baseVersion: number }
  /**
   * Reject: a 'tentative' issue goes back to 'converging' (chosen cleared, its evidence remembered in
   * rejectedEvidence); any other low-confidence AI item is tombstoned.
   */
  | { op: 'reject'; id: string; baseVersion: number }
  /** Dismiss the AI's reconsider suggestion on an issue. */
  | { op: 'dismiss_reconsider'; id: string; baseVersion: number }
  /** Pin a canvas position (last writer wins; no version bump). */
  | { op: 'move'; id: string; pos: { x: number; y: number } }
  /** Back to auto-layout (no version bump). */
  | { op: 'unpin'; id: string }
  /** Toggle a stamp for the editor (no version bump). */
  | { op: 'react'; id: string; stamp: Stamp; on: boolean }
  | { op: 'set_summary'; summary: string }
  | { op: 'unlock_summary' };

/** Result of applying one op to in-memory state. */
export type ApplyOutcome =
  | { ok: true; item: BoardItem }
  /** 'full' (second audit, N1): the board has no room (live-item cap or byte budget). */
  | { ok: false; reason: 'not_found' | 'conflict' | 'invalid' | 'locked' | 'duplicate' | 'noop' | 'full'; current?: BoardItem };

/* ---------- Wire protocol (server -> browser) ---------- */

export interface BoardSnapshot {
  meeting: {
    id: string;
    title: string;
    status: MeetingStatus;
    summary: string;
    summaryLocked: boolean;
    nextUp: string;
    /**
     * '' normally; 'budget' when the per-meeting LLM call budget is exhausted and the AI stopped updating;
     * 'plan' when it stopped because the account reached the usage limit of its plan for the month.
     */
    aiPaused: '' | 'budget' | 'plan';
    /**
     * With `aiPaused: 'plan'`, which limit stopped the AI: the account's meetings of the month, the time of
     * this one meeting, the account's time of the month, or the operator's pool of the free plan (`system`).
     * Absent or '' = not said (the notice then reads as for the account's month).
     */
    stopCause?: StopReason;
    /** What the account is told shortly before a limit of the month (absent or '' = nothing). */
    usageWarning?: UsageWarning;
    revision: number;
    createdAt: string;
    endedAt: string;
    /**
     * Second audit, N6 (always sent by the server; optional in the type so that older fixtures keep compiling).
     * True once the replay log reached its cap: later changes are on the board but not in `GET events`.
     */
    historyTruncated?: boolean;
    /** ISO time a key holder last cleared the replay history ('' = never): `GET events` holds nothing older. */
    historyClearedAt?: string;
  };
  items: BoardItem[];
  /** Present (true) while the deployment takes payments: a notice of a usage limit then says that paid plans can be bought, not that they are being prepared. */
  paidPlans?: true;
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
  /**
   * Second audit, N1: ids of items that were purged for real with this change (old tombstones and what
   * hung under them). Clients drop them from their board. Absent when nothing was purged.
   */
  removed?: string[];
}

/**
 * One stored board change, for replay (議論の流れ). Folding events 1..n over an empty board yields the board at revision n
 * as far as replay is concerned. Second audit, N6: commits that only move a card or toggle a stamp store no
 * event (so revisions of consecutive events may have gaps, and `pos` / `reactions` in a replayed board are
 * those of the item's last stored event), nothing is stored beyond the per-meeting cap
 * (`historyTruncated`), and a key holder may clear the log (`historyClearedAt`): after that the events
 * describe only what changed since.
 */
export interface BoardEvent {
  revision: number;
  /** ISO time of the commit. */
  at: string;
  /** Who caused it: 'AI' or a human display name. */
  by: string;
  /**
   * Third audit, R3: whether the system ('ai') or a key holder ('human') made the commit. Set by the server
   * from who committed, never from a name: this, not `by`, is what tells the AI from a person. (Always
   * sent for events stored since the third audit; optional so that older events and fixtures stay valid.)
   */
  actor?: 'ai' | 'human';
  /** Changed items (full objects, including tombstones). */
  items: BoardItem[];
  /** Meeting-level fields that changed in this commit. */
  meeting?: Partial<BoardSnapshot['meeting']>;
  /** Ids of items purged for real in this commit (N1): a replay drops them. Absent when none. */
  removed?: string[];
}

/** Ephemeral presence relayed between participants (never stored). */
export interface PresenceMessage {
  type: 'presence';
  /** Opaque per-connection id assigned by the server (not the raw connection id). */
  peer: string;
  name: string;
  /** Canvas coordinates of the pointer, or null when not on the canvas / left. */
  cursor: { x: number; y: number } | null;
  /** Id of the card the participant has selected or is editing ('' none). */
  selection: string;
  /** True when the peer disconnected. */
  gone?: boolean;
}

/** Client -> server WebSocket messages. */
export type ClientMessage =
  /** Must be the first message on a connection; nothing is delivered before it succeeds. */
  | { type: 'auth'; meetingId: string; key: string; name: string }
  | { type: 'presence'; cursor: { x: number; y: number } | null; selection: string }
  /**
   * Keepalive: the client sends one every 4 minutes so that the connection survives the gateway's
   * 10-minute idle timeout. Never answered and never relayed.
   */
  | { type: 'ping' };

/** Server -> client WebSocket messages. */
export type ServerMessage = BoardPatch | PresenceMessage | { type: 'auth_ok'; peer: string } | { type: 'auth_failed'; reason: 'invalid' | 'full' };
