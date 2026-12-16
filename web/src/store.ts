/**
 * The store: one meeting's client state plus everything that talks to the server.
 *  - snapshot on start, on every (re)connect, on a revision gap, and on a safety poll (60 s while
 *    connected, 15 s while not): pushes are best effort, so a lost patch never leaves the board stale;
 *  - realtime: auth handshake, patches, presence in both directions (see `setCursor`);
 *  - `execute(op)`: sends a human op, folds the answer in, records undo history, surfaces conflicts;
 *  - events (timeline / replay) and transcript are loaded on demand, page by page; a later load only fetches what is new.
 * All methods are safe to call at any time and never reject.
 */
import type { BoardItem, BoardPatch, BoardSnapshot, HumanOp, PresenceMessage } from '../../src/core/types.js';
import { canRedo, canUndo, createHistory, entryFor, nextRedo, nextUndo, record, settleRedo, settleUndo } from './map/history.js';
import { ApiError, type Api } from './api.js';
import type { OneShotTimers, Realtime, RealtimeHandlers } from './realtime.js';
import { initialState, isReplay, lastEventRevision, lastSeq, patchEffect, reduce, type Action, type AppState, type Notice, type PanelName } from './state.js';

export interface Timers extends OneShotTimers {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export type ExecResult =
  | { status: 'ok'; item?: BoardItem }
  /** Someone else changed the item first; `current` is their version (already merged into the board). */
  | { status: 'conflict'; current: BoardItem }
  /** The server refused the op (not found, invalid, locked, duplicate). */
  | { status: 'rejected'; reason: string }
  /** Replaying the past: nothing was sent. */
  | { status: 'readonly' }
  /** Network or server failure. */
  | { status: 'failed' };

export interface StoreDeps {
  api: Api;
  connect(handlers: RealtimeHandlers, name: () => string): Realtime;
  timers: Timers;
  /** Local clock in ms. */
  now(): number;
  name: string;
  dismissed: string[];
  /** Persists a dismissed nudge and returns the full list. */
  onDismiss(nudgeId: string): string[];
}

export interface Store {
  getState(): AppState;
  subscribe(listener: () => void): () => void;
  start(): void;
  stop(): void;
  refresh(): Promise<void>;
  execute(op: HumanOp): Promise<ExecResult>;
  undo(): Promise<void>;
  redo(): Promise<void>;
  select(ids: string[]): void;
  startEdit(id: string): void;
  stopEdit(): void;
  setPanel(panel: PanelName): void;
  /** Opens `panel`, or closes it when it is already open. */
  togglePanel(panel: Exclude<PanelName, ''>): void;
  /** Selects the card and opens the transcript, which highlights the card's evidence. */
  showEvidence(id: string): void;
  pinFocus(id: string): void;
  /** This user's pointer in canvas coordinates (null = not on the canvas). Sent with the selection, at most once a second and only when something changed. */
  setCursor(cursor: { x: number; y: number } | null): void;
  /** Loads the events not known yet; from then on they are kept up to date as the board changes. */
  loadEvents(): Promise<void>;
  loadTranscript(): Promise<void>;
  /** Shows the board as of `revision` (read-only); null returns to the live board. */
  replayTo(revision: number | null): void;
  dismissNudge(nudgeId: string): void;
  notify(text: string, tone?: Notice['tone'], undo?: boolean): void;
  closeNotice(id: number): void;
  /** Changes the display name; the socket re-authenticates under it. */
  setName(name: string): void;
  endMeeting(): Promise<boolean>;
  /** Resolves with the new link's hash route, or undefined when it failed. */
  rotateKeys(): Promise<string | undefined>;
  deleteMeeting(): Promise<boolean>;
  /** Deletes the stored replay history (the board stays); true when it worked. */
  clearHistory(): Promise<boolean>;
}

export const POLL_MS = 60000;
export const DISCONNECTED_POLL_MS = 15000;
export const PRESENCE_MIN_INTERVAL_MS = 1000;
/** A presence message is sent at least this often, so the others know we are still here. */
export const HEARTBEAT_MS = 60000;
/** A participant not heard from for this long is dropped (a lost "gone" message). */
export const PEER_TTL_MS = 150000;
export const HOUSEKEEPING_MS = 30000;
export const NOTICE_MS = 5000;
export const ALERT_MS = 10000;
/** Pages fetched per `loadEvents` call at most. */
export const MAX_EVENT_PAGES = 50;
/** Transcript pages fetched per `loadTranscript` call at most (each call continues where the last one stopped). */
export const MAX_TRANSCRIPT_PAGES = 50;

export const TEXT = {
  readonly: '過去の時点を表示中です。ライブに戻ると編集できます',
  conflict: '他の参加者が先に更新しました。最新の内容を確認して、もう一度操作してください',
  failed: '保存できませんでした。通信状況を確認して、もう一度お試しください',
  not_found: 'この項目は見つかりません。削除された可能性があります',
  rejected: 'この操作は受け付けられませんでした',
  board_full: 'ボードが上限に達しました。不要なカードを削除してから、もう一度お試しください',
  busy: '操作が集中しています。少し待ってから、もう一度お試しください',
  duplicate: '同じ内容がすでにあります',
  undone: '元に戻しました',
  redone: 'やり直しました',
  full: '参加者が上限に達したため、自動更新なしで表示しています（1 分ごとに更新されます）',
} as const;

/** The server stayed rate limited (429) or busy (503) through every attempt. */
const BUSY = [429, 503];

/** The message for a refusal the user can do something about (anything else reads 「受け付けられませんでした」). */
const REFUSAL = new Map<string, string>([
  ['not_found', TEXT.not_found],
  ['duplicate', TEXT.duplicate],
  ['full', TEXT.board_full],
]);

/** Statuses that mean "this link no longer opens a meeting". */
const GONE = [401, 403, 404];

export function createStore(deps: StoreDeps): Store {
  const { api, timers, now } = deps;
  let state = initialState(deps.name, deps.dismissed);
  const listeners = new Set<() => void>();
  let stopped = false;
  let live: Realtime | undefined;
  const handles = new Set<unknown>();
  let history = createHistory();
  let noticeId = 0;
  let eventsWanted = false;
  let eventsLoading: Promise<void> | undefined;
  let transcriptLoading: Promise<void> | undefined;
  let cursor: { x: number; y: number } | null = null;
  let lastSent: string | undefined;
  let lastSentAt = -Infinity;
  let presenceTimer: unknown;

  const dispatch = (action: Action): void => {
    const next = reduce(state, action);
    if (next === state) return;
    state = next;
    listeners.forEach((listener) => listener());
  };

  const notify: Store['notify'] = (text, tone = 'info', undo = false) => {
    const id = ++noticeId;
    dispatch({ type: 'notify', notice: { id, tone, text, undo } });
    timers.setTimeout(() => dispatch({ type: 'close_notice', id }), tone === 'alert' ? ALERT_MS : NOTICE_MS);
  };

  /* ---------- presence ---------- */

  const sendPresence = (force: boolean): void => {
    const message = { type: 'presence' as const, cursor, selection: state.selection[0] ?? '' };
    const wire = JSON.stringify(message);
    if (!force && wire === lastSent) return;
    if (!live?.send(message)) return;
    lastSent = wire;
    lastSentAt = now();
  };
  let forceNext: boolean | undefined;
  /** Sends now when a second has passed since the last message, otherwise once it has (latest values win). */
  const queuePresence = (force: boolean): void => {
    forceNext ||= force;
    if (presenceTimer !== undefined) return;
    const flush = (): void => {
      presenceTimer = undefined;
      const forced = forceNext === true;
      forceNext = undefined;
      sendPresence(forced);
    };
    const wait = lastSentAt + PRESENCE_MIN_INTERVAL_MS - now();
    if (wait <= 0) flush();
    else presenceTimer = timers.setTimeout(flush, wait);
  };

  const onPresence = (message: PresenceMessage): void => {
    const known = state.peers.some((peer) => peer.peer === message.peer);
    dispatch({ type: 'presence', message, at: now() });
    // A newcomer has not heard of us yet: introduce ourselves (once, through the throttle).
    if (!known && !message.gone) queuePresence(true);
  };

  /* ---------- board ---------- */

  const refresh = async (): Promise<void> => {
    try {
      const snapshot = await api.getSnapshot();
      if (stopped) return;
      dispatch({ type: 'snapshot', snapshot });
      goLive();
      followEvents();
    } catch (error) {
      if (stopped) return;
      if (error instanceof ApiError && GONE.includes(error.status)) {
        dispatch({ type: 'phase', phase: 'notfound' });
        shutDown();
      } else if (!state.board) dispatch({ type: 'phase', phase: 'error' });
    }
  };

  const onPatch = (patch: BoardPatch): void => {
    // The socket only exists once the first snapshot is in.
    const effect = patchEffect(state.board as BoardSnapshot, patch);
    dispatch({ type: 'patch', patch });
    if (effect === 'gap') void refresh();
    followEvents();
  };

  const onStatus = (connected: boolean): void => {
    dispatch({ type: 'connected', connected });
    if (!connected) return;
    queuePresence(true);
    void refresh();
  };

  const onAuthFailed = (reason: 'invalid' | 'full'): void => {
    if (reason === 'full') {
      dispatch({ type: 'realtime_full' });
      notify(TEXT.full);
    } else {
      dispatch({ type: 'phase', phase: 'notfound' });
      shutDown();
    }
  };

  const goLive = (): void => {
    if (live) return;
    live = deps.connect({ onPatch, onPresence, onStatus, onAuthFailed }, () => state.name);
    const every = (ms: number, run: () => void): unknown => handles.add(timers.setInterval(run, ms));
    every(POLL_MS, () => {
      if (state.connected) void refresh();
    });
    every(DISCONNECTED_POLL_MS, () => {
      if (!state.connected) void refresh();
    });
    every(HOUSEKEEPING_MS, () => {
      dispatch({ type: 'expire_peers', before: now() - PEER_TTL_MS });
      if (now() - lastSentAt >= HEARTBEAT_MS) queuePresence(true);
    });
  };

  const shutDown = (): void => {
    stopped = true;
    live?.close();
    handles.forEach((handle) => timers.clearInterval(handle));
    timers.clearTimeout(presenceTimer);
  };

  /* ---------- events & transcript ---------- */

  const fetchEvents = async (): Promise<void> => {
    if (state.eventsStatus === 'idle') dispatch({ type: 'events_status', status: 'loading' });
    // What is read now is complete up to the revision the board had when reading began.
    const through = state.board?.meeting.revision ?? 0;
    try {
      for (let page = 0; page < MAX_EVENT_PAGES; page++) {
        const { events, more } = await api.getEvents(lastEventRevision(state));
        const last = events.length === 0 || !more;
        dispatch({ type: 'events', events, ...(last ? { through } : {}) });
        if (last) break;
      }
    } catch {
      if (state.eventsStatus === 'loading') dispatch({ type: 'events_status', status: 'error' });
    }
  };
  const loadEvents = (): Promise<void> => {
    eventsWanted = true;
    eventsLoading ??= (async () => {
      const before = state.board?.meeting.revision ?? 0;
      await fetchEvents();
      eventsLoading = undefined;
      // A revision that arrived while this was under way may have brought an event the fetch missed.
      if ((state.board?.meeting.revision ?? 0) > before) followEvents();
    })();
    return eventsLoading;
  };
  /** Once the timeline is in use, new revisions pull their events. */
  const followEvents = (): void => {
    // Revisions have gaps (moves and stamps store no event): only a revision beyond what a fetch already covered can bring one.
    if (eventsWanted && state.board && state.board.meeting.revision > Math.max(lastEventRevision(state), state.eventsThrough)) void loadEvents();
  };

  const fetchTranscript = async (): Promise<void> => {
    if (state.transcriptStatus === 'idle') dispatch({ type: 'transcript_status', status: 'loading' });
    try {
      for (let page = 0; page < MAX_TRANSCRIPT_PAGES; page++) {
        const { segments, more } = await api.getTranscript(lastSeq(state));
        dispatch({ type: 'transcript', segments });
        if (!more || segments.length === 0) break;
      }
    } catch {
      if (state.transcriptStatus === 'loading') dispatch({ type: 'transcript_status', status: 'error' });
    }
  };

  /* ---------- ops ---------- */

  const itemById = (id: string): BoardItem | undefined => state.board?.items.find((item) => item.id === id);
  const syncHistory = (): void => dispatch({ type: 'history', canUndo: canUndo(history), canRedo: canRedo(history) });

  const send = async (op: HumanOp, undoable: boolean): Promise<ExecResult> => {
    if (isReplay(state)) {
      notify(TEXT.readonly);
      return { status: 'readonly' };
    }
    const before = 'id' in op ? itemById(op.id) : undefined;
    try {
      const outcome = await api.sendOp(state.name, op);
      if ('item' in outcome) {
        dispatch({ type: 'item', item: outcome.item });
        const entry = undoable ? entryFor(op, before, outcome.item) : undefined;
        if (entry) {
          history = record(history, entry.redo, entry.undo);
          syncHistory();
        }
        return { status: 'ok', item: outcome.item };
      }
      if (outcome.ok) {
        await refresh();
        return { status: 'ok' };
      }
      if (outcome.current) dispatch({ type: 'item', item: outcome.current });
      if (outcome.reason === 'noop') return { status: 'ok' };
      if (outcome.reason === 'conflict' && outcome.current) {
        notify(TEXT.conflict, 'alert');
        return { status: 'conflict', current: outcome.current };
      }
      notify(REFUSAL.get(outcome.reason) ?? TEXT.rejected, 'alert');
      return { status: 'rejected', reason: outcome.reason };
    } catch (error) {
      notify(error instanceof ApiError && BUSY.includes(error.status) ? TEXT.busy : TEXT.failed, 'alert');
      return { status: 'failed' };
    }
  };

  const versionOf = (id: string): number | undefined => itemById(id)?.version;
  /** An entry whose card is gone (no op) or whose op fails is dropped. */
  const step = async (op: HumanOp | undefined, settle: (ok: boolean) => void, done: string): Promise<void> => {
    const ok = op !== undefined && (await send(op, false)).status === 'ok';
    settle(ok);
    syncHistory();
    if (ok) notify(done);
  };

  const attempt = async (call: () => Promise<unknown>): Promise<boolean> => {
    try {
      await call();
      return true;
    } catch (error) {
      notify(error instanceof ApiError && BUSY.includes(error.status) ? TEXT.busy : TEXT.failed, 'alert');
      return false;
    }
  };

  const select = (ids: string[]): void => {
    dispatch({ type: 'select', ids });
    queuePresence(false);
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start: () => void refresh(),
    stop: shutDown,
    refresh,
    execute: (op) => send(op, true),
    undo: () => step(nextUndo(history, versionOf), (ok) => (history = settleUndo(history, ok)), TEXT.undone),
    redo: () => step(nextRedo(history, versionOf), (ok) => (history = settleRedo(history, ok)), TEXT.redone),
    select,
    startEdit: (id) => dispatch({ type: 'edit', id }),
    stopEdit: () => dispatch({ type: 'edit', id: '' }),
    setPanel: (panel) => dispatch({ type: 'panel', panel }),
    togglePanel: (panel) => dispatch({ type: 'panel', panel: state.panel === panel ? '' : panel }),
    showEvidence(id) {
      select([id]);
      dispatch({ type: 'panel', panel: 'transcript' });
    },
    pinFocus: (id) => dispatch({ type: 'pin', id }),
    setCursor(next) {
      cursor = next;
      queuePresence(false);
    },
    loadEvents,
    loadTranscript() {
      transcriptLoading ??= fetchTranscript().finally(() => {
        transcriptLoading = undefined;
      });
      return transcriptLoading;
    },
    replayTo: (revision) => dispatch({ type: 'replay', revision }),
    dismissNudge: (nudgeId) => dispatch({ type: 'dismissed', ids: deps.onDismiss(nudgeId) }),
    notify,
    closeNotice: (id) => dispatch({ type: 'close_notice', id }),
    setName(name) {
      dispatch({ type: 'name', name });
      live?.reconnect();
    },
    endMeeting: () => attempt(() => api.endMeeting()),
    async rotateKeys() {
      let hash: string | undefined;
      await attempt(async () => {
        hash = await api.rotateKeys();
      });
      return hash;
    },
    async clearHistory() {
      let clearedAt: string | undefined;
      await attempt(async () => {
        clearedAt = await api.clearHistory();
      });
      if (clearedAt === undefined) return false;
      dispatch({ type: 'meeting', meeting: { historyClearedAt: clearedAt } });
      return true;
    },
    async deleteMeeting() {
      const ok = await attempt(() => api.deleteMeeting());
      if (ok) {
        dispatch({ type: 'phase', phase: 'deleted' });
        shutDown();
      }
      return ok;
    },
  };
}
