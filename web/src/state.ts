/**
 * Client state as a pure reducer. The store (store.ts) owns one `AppState`, feeds it server data and UI
 * intents, and components read it. Rules:
 *  - snapshot: replaces the live board unless it is older than what we have;
 *  - patch: ignored when stale (revision <= local) or for another meeting; otherwise merged item by item
 *    (an older item version never replaces a newer one). `patchEffect` tells the store whether revisions
 *    were skipped (gap → re-fetch the snapshot);
 *  - `removed` ids (items purged for real by the server) leave the board, in patches and in replays;
 *  - events: kept sorted and unique by revision, for the timeline and replay. Revisions may have gaps (moves and
 *    stamps store no event), so "events known up to" is tracked separately (`eventsThrough`); a change of the
 *    meeting's `historyClearedAt` empties them (the server deleted them);
 *  - replay cursor: `replayAt` null = live; a revision = the board folded from the events up to it
 *    (read-only). `shownBoard` is what every view renders.
 */
import { ID_PATTERN } from '../../src/core/board.js';
import { foldEvents } from '../../src/core/replay.js';
import type { BoardEvent, BoardItem, BoardPatch, BoardSnapshot, PresenceMessage, TranscriptSegment } from '../../src/core/types.js';

export type PanelName = 'inbox' | 'transcript' | 'catchup' | '';
export type Phase = 'loading' | 'ready' | 'notfound' | 'error' | 'deleted';
export type LoadStatus = 'idle' | 'loading' | 'ready' | 'error';

/** Another participant, as last heard over the socket. */
export interface Peer {
  peer: string;
  name: string;
  cursor: { x: number; y: number } | null;
  selection: string;
  /** Local clock (ms) of the last message. */
  seenAt: number;
}

export interface Notice {
  id: number;
  /** 'info' is announced politely (role=status); 'alert' interrupts (role=alert: conflicts, failures). */
  tone: 'info' | 'alert';
  text: string;
  /** Offer 「元に戻す」 next to the message. */
  undo: boolean;
}

export interface AppState {
  phase: Phase;
  /** The live board; undefined until the first snapshot. */
  board: BoardSnapshot | undefined;
  connected: boolean;
  /** 'full' when the meeting has too many connections: the page works without live updates. */
  realtime: 'on' | 'full';
  events: BoardEvent[];
  /** Board revision the loaded events are complete up to (0 = unknown); the last event's revision may be lower. */
  eventsThrough: number;
  eventsStatus: LoadStatus;
  replayAt: number | null;
  transcript: TranscriptSegment[];
  transcriptStatus: LoadStatus;
  /** Selected card ids (first = primary). */
  selection: string[];
  /** Card whose inline editor is open ('' none). */
  editing: string;
  panel: PanelName;
  /** Issue pinned in the focus view ('' = follow the discussion). */
  focusPin: string;
  peers: Peer[];
  /** Nudge ids this user dismissed. */
  dismissed: string[];
  notices: Notice[];
  canUndo: boolean;
  canRedo: boolean;
  /** This user's display name. */
  name: string;
}

export type Action =
  | { type: 'snapshot'; snapshot: BoardSnapshot }
  | { type: 'patch'; patch: BoardPatch }
  | { type: 'item'; item: BoardItem }
  | { type: 'phase'; phase: Phase }
  | { type: 'connected'; connected: boolean }
  | { type: 'realtime_full' }
  | { type: 'events'; events: BoardEvent[]; through?: number }
  | { type: 'meeting'; meeting: Partial<BoardSnapshot['meeting']> }
  | { type: 'events_status'; status: LoadStatus }
  | { type: 'transcript'; segments: TranscriptSegment[] }
  | { type: 'transcript_status'; status: LoadStatus }
  | { type: 'replay'; revision: number | null }
  | { type: 'select'; ids: string[] }
  | { type: 'edit'; id: string }
  | { type: 'panel'; panel: PanelName }
  | { type: 'pin'; id: string }
  | { type: 'presence'; message: PresenceMessage; at: number }
  | { type: 'expire_peers'; before: number }
  | { type: 'dismissed'; ids: string[] }
  | { type: 'notify'; notice: Notice }
  | { type: 'close_notice'; id: number }
  | { type: 'history'; canUndo: boolean; canRedo: boolean }
  | { type: 'name'; name: string };

/** Notices shown at once (oldest dropped). */
export const MAX_NOTICES = 3;
/** Participants tracked at once (the server caps connections per meeting at 50). */
export const MAX_PEERS = 50;
/** Longest participant name shown (code points); the server's own limit is the same. */
export const MAX_PEER_NAME = 100;

export function initialState(name: string, dismissed: string[]): AppState {
  return {
    phase: 'loading',
    board: undefined,
    connected: false,
    realtime: 'on',
    events: [],
    eventsThrough: 0,
    eventsStatus: 'idle',
    replayAt: null,
    transcript: [],
    transcriptStatus: 'idle',
    selection: [],
    editing: '',
    panel: '',
    focusPin: '',
    peers: [],
    dismissed,
    notices: [],
    canUndo: false,
    canRedo: false,
    name,
  };
}

/** Upserts one item by id; an older version never replaces a newer one. */
export function mergeItem(board: BoardSnapshot, item: BoardItem): BoardSnapshot {
  const existing = board.items.find((candidate) => candidate.id === item.id);
  if (!existing) return { ...board, items: [...board.items, item] };
  if (item.version < existing.version) return board;
  return { ...board, items: board.items.map((candidate) => (candidate === existing ? item : candidate)) };
}

/** 'stale' = nothing to do, 'apply' = the next revision, 'gap' = apply it but revisions were skipped. */
export function patchEffect(board: BoardSnapshot, patch: BoardPatch): 'stale' | 'apply' | 'gap' {
  const local = board.meeting.revision;
  if (patch.meetingId !== board.meeting.id || patch.revision <= local) return 'stale';
  return patch.revision === local + 1 ? 'apply' : 'gap';
}

function applyPatch(board: BoardSnapshot, patch: BoardPatch): BoardSnapshot {
  if (patchEffect(board, patch) === 'stale') return board;
  const merged = dropRemoved(patch.items.reduce(mergeItem, board), patch.removed);
  return { ...merged, meeting: { ...board.meeting, ...patch.meeting, revision: patch.revision } };
}

/** The board without the items the server purged (`removed` comes off the wire: only strings count). */
function dropRemoved(board: BoardSnapshot, removed: unknown): BoardSnapshot {
  if (!Array.isArray(removed)) return board;
  // Anything in the list that is not a string simply never equals an id.
  const gone = new Set<unknown>(removed);
  return { ...board, items: board.items.filter((item) => !gone.has(item.id)) };
}

/** A new `historyClearedAt` means the server deleted the history: whatever was loaded (or shown by a replay) is obsolete. */
function followHistory(before: AppState, after: AppState): AppState {
  if (!before.board || (before.board.meeting.historyClearedAt ?? '') === ((after.board as BoardSnapshot).meeting.historyClearedAt ?? '')) return after;
  return { ...after, events: [], eventsThrough: 0, eventsStatus: 'idle', replayAt: null };
}

function mergeEvents(known: BoardEvent[], incoming: BoardEvent[]): BoardEvent[] {
  const byRevision = new Map(known.map((event) => [event.revision, event]));
  for (const event of incoming) byRevision.set(event.revision, event);
  return [...byRevision.values()].sort((a, b) => a.revision - b.revision);
}

function applyPresence(peers: Peer[], message: PresenceMessage, at: number): Peer[] {
  const others = peers.filter((peer) => peer.peer !== message.peer);
  if (message.gone) return others;
  const { peer, cursor } = message;
  // Everything here comes from another client: the name is bounded, the selection must look like a card id.
  const name = [...message.name].slice(0, MAX_PEER_NAME).join('');
  const selection = ID_PATTERN.test(message.selection) ? message.selection : '';
  return [...others, { peer, name, cursor, selection, seenAt: at }].slice(-MAX_PEERS);
}

function withBoard(state: AppState, change: (board: BoardSnapshot) => BoardSnapshot): AppState {
  if (!state.board) return state;
  const board = change(state.board);
  return board === state.board ? state : { ...state, board };
}

export function reduce(state: AppState, action: Action): AppState {
  switch (action.type) {
    case 'snapshot': {
      const stale = state.board !== undefined && action.snapshot.meeting.revision < state.board.meeting.revision;
      return followHistory(state, { ...state, phase: 'ready', board: stale ? state.board : action.snapshot });
    }
    case 'patch':
      return followHistory(state, withBoard(state, (board) => applyPatch(board, action.patch)));
    case 'meeting':
      return followHistory(state, withBoard(state, (board) => ({ ...board, meeting: { ...board.meeting, ...action.meeting } })));
    case 'item':
      return withBoard(state, (board) => mergeItem(board, action.item));
    case 'phase':
      return { ...state, phase: action.phase };
    case 'connected':
      // Whoever we knew may have left while we were away; they announce themselves again.
      return { ...state, connected: action.connected, peers: [] };
    case 'realtime_full':
      return { ...state, connected: false, realtime: 'full' };
    case 'events':
      return { ...state, events: mergeEvents(state.events, action.events), eventsThrough: Math.max(state.eventsThrough, action.through ?? 0), eventsStatus: 'ready' };
    case 'events_status':
      return { ...state, eventsStatus: action.status };
    case 'transcript':
      // Pages arrive in order; anything at or before what we hold is a repeat.
      return { ...state, transcript: [...state.transcript, ...action.segments.filter((segment) => segment.seq > lastSeq(state))], transcriptStatus: 'ready' };
    case 'transcript_status':
      return { ...state, transcriptStatus: action.status };
    case 'replay':
      // The past is read-only: an open editor is closed when leaving the present.
      return { ...state, replayAt: action.revision, editing: action.revision === null ? state.editing : '' };
    case 'select':
      return { ...state, selection: [...new Set(action.ids)] };
    case 'edit':
      return { ...state, editing: state.replayAt === null ? action.id : '' };
    case 'panel':
      return { ...state, panel: action.panel };
    case 'pin':
      return { ...state, focusPin: action.id };
    case 'presence':
      return { ...state, peers: applyPresence(state.peers, action.message, action.at) };
    case 'expire_peers':
      return { ...state, peers: state.peers.filter((peer) => peer.seenAt >= action.before) };
    case 'dismissed':
      return { ...state, dismissed: action.ids };
    case 'notify':
      return { ...state, notices: [...state.notices, action.notice].slice(-MAX_NOTICES) };
    case 'close_notice':
      return { ...state, notices: state.notices.filter((notice) => notice.id !== action.id) };
    case 'history':
      return { ...state, canUndo: action.canUndo, canRedo: action.canRedo };
    case 'name':
      return { ...state, name: action.name };
  }
}

export function isReplay(state: AppState): boolean {
  return state.replayAt !== null;
}

/** Number of the last transcript segment held (0 when none). */
export function lastSeq(state: AppState): number {
  return state.transcript.at(-1)?.seq ?? 0;
}

/** Highest event revision known (0 when none). */
export function lastEventRevision(state: AppState): number {
  return state.events.at(-1)?.revision ?? 0;
}

/** The event the replay cursor rests on (the last one at or before it), if any. */
export function replayEvent(state: AppState): BoardEvent | undefined {
  const cursor = state.replayAt ?? -1;
  return state.events.findLast((event) => event.revision <= cursor);
}

let memo: { board: BoardSnapshot; events: BoardEvent[]; at: number; shown: BoardSnapshot } | undefined;

/**
 * The board every view renders: the live one, or — while replaying — the one folded from the events up to
 * the cursor (meeting fields the events never carried keep their live value). Stable for unchanged input.
 */
export function shownBoard(state: AppState): BoardSnapshot | undefined {
  const { board, events, replayAt } = state;
  if (!board || replayAt === null) return board;
  if (memo?.board !== board || memo.events !== events || memo.at !== replayAt) {
    const folded = foldEvents(events, replayAt);
    memo = { board, events, at: replayAt, shown: { meeting: { ...board.meeting, ...folded.meeting }, items: folded.items } };
  }
  return memo.shown;
}
