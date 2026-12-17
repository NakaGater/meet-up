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
import { REFRESH_MIN_MS, refreshBackoffMs } from './backoff.js';
import type { Frame } from './frame.js';
import { createPresenceStore, type PresenceStore } from './presence.js';
import type { OneShotTimers, Realtime, RealtimeHandlers } from './realtime.js';
import { createReorder, REORDER_MS } from './reorder.js';
import { initialState, isReplay, lastEventRevision, lastSeq, reduce, type Action, type AppState, type Notice, type PanelName } from './state.js';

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
  /** Runs a callback once at the next animation frame (or soon after when frames are paused). Default: at once, no batching. */
  frame?: Frame;
  /** A random number in [0, 1) for backoff jitter. */
  random?: () => number;
}

export interface Store {
  getState(): AppState;
  subscribe(listener: () => void): () => void;
  /** The other participants: their own store, so presence never re-renders the board. */
  presence: PresenceStore;
  start(): void;
  stop(): void;
  /** Re-reads the board now (user-initiated: not spaced, but never more than one request at a time); resolves when a request that started after the call has finished. */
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
/** While the transcript is open, new lines are fetched on their own: at least this long between two requests (a manual one counts too). */
export const TRANSCRIPT_MIN_MS = 10000;
/** ... and at least this often, for stretches in which people talk but the board does not change. */
export const TRANSCRIPT_POLL_MS = 30000;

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
  unlive: 'リアルタイム接続できないため、自動更新なしで表示しています（1 分ごとに更新されます）',
} as const;

/** The server stayed rate limited (429) or busy (503) through every attempt. */
const BUSY = [429, 503];

/** The message for a refusal the user can do something about (anything else reads 「受け付けられませんでした」). */
const REFUSAL = new Map<string, string>([
  ['not_found', TEXT.not_found],
  ['duplicate', TEXT.duplicate],
  ['full', TEXT.board_full],
]);

/** Statuses that mean "this link no longer opens a meeting". 401/403 do not: a proxy or firewall can answer them for a moment. */
const GONE = [404, 410];
/** The key is refused, perhaps only for now. */
const REFUSED = [401, 403];
/** Refusals retried (with backoff) before the user is offered a manual retry. */
export const ACCESS_ATTEMPTS = 5;
/** A WebSocket handshake refused as invalid is answered with a fresh snapshot request and reconnect this often at most. */
export const AUTH_RECONNECTS = 3;
/** Quiet this long and the next gap starts the backoff from the beginning. */
export const GAP_QUIET_MS = 60000;
/** Messages collected within one frame at most; more means the frame lost some and the board is re-read. */
export const MAX_BATCH = 200;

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

  const commit = (actions: Action[]): void => {
    const next = actions.reduce(reduce, state);
    if (next === state) return;
    const before = state;
    state = next;
    followTranscript(before);
    listeners.forEach((listener) => listener());
  };
  const dispatch = (action: Action): void => commit([action]);
  const frame: Frame = deps.frame ?? ((run) => run());
  const random = deps.random ?? Math.random;
  const presence = createPresenceStore();
  const reorder = createReorder();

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

  /* ---------- incoming messages: one commit per frame ---------- */

  let incomingPatches: BoardPatch[] = [];
  let batchOverflow = false;
  /** The latest presence message of each peer in this frame. */
  const incomingPresence = new Map<string, PresenceMessage>();
  let flushScheduled = false;
  let gapTimer: unknown;

  const flushIncoming = (): void => {
    flushScheduled = false;
    if (stopped) return;
    const messages = [...incomingPresence.values()];
    incomingPresence.clear();
    // The socket (and so this flush) only exists once the first snapshot is in.
    const { id, revision: start } = (state.board as BoardSnapshot).meeting;
    let revision = start;
    let lost = batchOverflow;
    batchOverflow = false;
    const ready: BoardPatch[] = [];
    // Each patch is put in its place at once, so a long in-order run never fills the window.
    for (const patch of incomingPatches.splice(0)) {
      lost = !reorder.add(patch, id, revision) || lost;
      const next = reorder.drain(revision);
      ready.push(...next);
      revision += next.length;
    }
    commit(ready.map((patch) => ({ type: 'patch', patch })));
    watchGap(ready.length > 0);
    if (lost) askAfterGap();
    followEvents();
    // A newcomer has not heard of us yet: introduce ourselves (once, through the throttle).
    if (presence.apply(messages, now()).length > 0) queuePresence(true);
  };
  const enqueue = (): void => {
    if (flushScheduled) return;
    flushScheduled = true;
    frame(flushIncoming);
  };
  const askAfterGap = (): void => void request(false, true);
  /** A patch that is ahead of the board waits for the missing ones; when they do not come within the window, the board is re-read. */
  const watchGap = (progressed: boolean): void => {
    if (reorder.size === 0 || (gapTimer !== undefined && !progressed)) return;
    timers.clearTimeout(gapTimer);
    gapTimer = timers.setTimeout(() => {
      gapTimer = undefined;
      // The gap may have been filled meanwhile.
      if (reorder.size > 0) askAfterGap();
    }, REORDER_MS);
  };

  const onPresence = (message: PresenceMessage): void => {
    // Latest message of a peer wins; the presence store tracks at most MAX_PEERS of them.
    incomingPresence.set(message.peer, message);
    enqueue();
  };

  /* ---------- board ---------- */

  let inflight: Promise<void> | undefined;
  /** A snapshot request is wanted; `urgent`: at once, otherwise when the spacing allows. */
  // Stryker disable next-line BooleanLiteral: equivalent — every request() sets it before pump() reads it, and the only other reader (a gap) needs the socket, which exists only after the first request has reset it.
  let pending = false;
  // Stryker disable next-line BooleanLiteral: equivalent — the first request is always the urgent one of start(); every other caller needs the socket or a finished request, by which time pump() has reset it.
  let urgent = false;
  let waiters: Array<() => void> = [];
  let pumpTimer: unknown;
  let lastStart = 0;
  /** No background request before this time (a failure, a `Retry-After`, a gap's backoff). */
  let notBefore = -Infinity;
  let failures = 0;
  let accessFailures = 0;
  let gapStreak = 0;
  let lastGapAt = 0;
  let reconnectWanted = false;
  let authRejections = 0;

  const fetchSnapshot = async (): Promise<void> => {
    try {
      const snapshot = await api.getSnapshot();
      if (stopped) return;
      failures = 0;
      accessFailures = 0;
      commit([{ type: 'snapshot', snapshot }]);
      // Patches held back that continue from the board now (a snapshot older than the board changes nothing) follow at once.
      const ready = reorder.drain((state.board as BoardSnapshot).meeting.revision);
      reorder.clear();
      commit(ready.map((patch): Action => ({ type: 'patch', patch })));
      goLive();
      followEvents();
      if (reconnectWanted) {
        reconnectWanted = false;
        (live as Realtime).retry();
      }
    } catch (error) {
      if (stopped) return;
      const status = error instanceof ApiError ? error.status : 0;
      if (GONE.includes(status)) {
        dispatch({ type: 'phase', phase: 'notfound' });
        shutDown();
        return;
      }
      failures++;
      notBefore = now() + Math.max((error instanceof ApiError && error.retryAfterMs) || 0, refreshBackoffMs(failures - 1, random));
      if (REFUSED.includes(status)) refused();
      else {
        dispatch({ type: 'access', access: 'ok' });
        if (!state.board) dispatch({ type: 'phase', phase: 'error' });
      }
    }
  };
  /** The key was refused: try again a few times (spaced), then hand the decision to the user. */
  const refused = (): void => {
    accessFailures++;
    if (accessFailures >= ACCESS_ATTEMPTS) {
      dispatch({ type: 'access', access: 'denied' });
    } else {
      dispatch({ type: 'access', access: 'retrying' });
      void request(false);
    }
  };

  /** Starts the wanted request when none is running and the spacing allows; otherwise waits for the right moment. */
  const pump = (): void => {
    if (stopped || inflight || !pending) return;
    if (!urgent) {
      const wait = Math.max(lastStart + REFRESH_MIN_MS, notBefore) - now();
      if (wait > 0) {
        pumpTimer ??= timers.setTimeout(() => {
          pumpTimer = undefined;
          pump();
        }, wait);
        return;
      }
    }
    timers.clearTimeout(pumpTimer);
    pumpTimer = undefined;
    const done = waiters;
    waiters = [];
    pending = false;
    urgent = false;
    lastStart = now();
    inflight = fetchSnapshot().finally(() => {
      inflight = undefined;
      done.forEach((resolve) => resolve());
      pump();
    });
  };
  /**
   * The one way to read the snapshot. At most one request runs; whatever is asked meanwhile becomes a single
   * follow-up. `immediately` (the user acts) starts at once; otherwise (poll, reconnect, gap) REFRESH_MIN_MS is kept between
   * starts and failures are waited out; a `gap` (a missing patch never came) additionally backs off exponentially
   * with jitter: 1 s, 2 s, 4 s … 30 s between starts while gaps keep coming, so a hostile stream cannot drive
   * more than 6 requests in a minute (and 2 a minute in the long run).
   */
  const request = (immediately: boolean, gap = false): Promise<void> => {
    if (gap) {
      if (!pending) {
        if (now() - lastGapAt > GAP_QUIET_MS) gapStreak = 0;
        notBefore = Math.max(notBefore, lastStart + refreshBackoffMs(gapStreak++, random));
      }
      lastGapAt = now();
    }
    urgent ||= immediately;
    pending = true;
    const answered = new Promise<void>((resolve) => waiters.push(resolve));
    pump();
    return answered;
  };
  const refresh = (): Promise<void> => {
    // The user asked again: whatever backoff the failures so far built up starts over.
    failures = 0;
    if (state.access === 'denied') {
      accessFailures = 0;
      dispatch({ type: 'access', access: 'retrying' });
    }
    return request(true);
  };

  const onPatch = (patch: BoardPatch): void => {
    // The socket only exists once the first snapshot is in.
    if (incomingPatches.length < MAX_BATCH) incomingPatches.push(patch);
    else batchOverflow = true;
    enqueue();
  };

  const onStatus = (connected: boolean): void => {
    dispatch({ type: 'connected', connected });
    // Whoever we knew may have left while we were away; they announce themselves again.
    presence.clear();
    if (!connected) return;
    authRejections = 0;
    queuePresence(true);
    void request(false);
  };

  const onAuthFailed = (reason: 'invalid' | 'full'): void => {
    if (reason === 'full') {
      dispatch({ type: 'realtime_full' });
      notify(TEXT.full);
    } else if (++authRejections > AUTH_RECONNECTS) {
      // The link works over HTTP but the live connection is refused again and again: carry on with polling.
      dispatch({ type: 'realtime_full' });
      notify(TEXT.unlive);
    } else {
      // The handshake may have been refused by something in between: ask over HTTP whether the link still works
      // (404/410 end the session there), and reconnect once it does.
      reconnectWanted = true;
      dispatch({ type: 'access', access: 'retrying' });
      void request(false);
    }
  };

  const goLive = (): void => {
    if (live) return;
    live = deps.connect({ onPatch, onPresence, onStatus, onAuthFailed }, () => state.name);
    const every = (ms: number, run: () => void): unknown => handles.add(timers.setInterval(run, ms));
    every(POLL_MS, () => {
      // Stryker disable next-line ConditionalExpression: equivalent — while disconnected the 15 s poll fires at the same moments (60 s is a multiple) and both ask for the same single request.
      if (state.connected) void request(false);
    });
    every(DISCONNECTED_POLL_MS, () => {
      if (!state.connected) void request(false);
    });
    every(HOUSEKEEPING_MS, () => {
      presence.expire(now() - PEER_TTL_MS);
      if (now() - lastSentAt >= HEARTBEAT_MS) queuePresence(true);
    });
  };

  const shutDown = (): void => {
    stopped = true;
    live?.close();
    handles.forEach((handle) => timers.clearInterval(handle));
    timers.clearTimeout(presenceTimer);
    timers.clearTimeout(gapTimer);
    timers.clearTimeout(pumpTimer);
    stopFollowing();
    // Whoever waits for a snapshot is released: there will be none.
    waiters.forEach((resolve) => resolve());
    waiters = [];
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

  /** True when every page was read. */
  const fetchTranscript = async (): Promise<boolean> => {
    if (state.transcriptStatus === 'idle') dispatch({ type: 'transcript_status', status: 'loading' });
    try {
      for (let page = 0; page < MAX_TRANSCRIPT_PAGES; page++) {
        const { segments, more } = await api.getTranscript(lastSeq(state));
        dispatch({ type: 'transcript', segments });
        if (!more || segments.length === 0) break;
      }
      return true;
    } catch {
      if (state.transcriptStatus === 'loading') dispatch({ type: 'transcript_status', status: 'error' });
      return false;
    }
  };

  /* Automatic transcript reading: while the live meeting's transcript is open, a new board revision (the server
     patches the board after it has processed what was said) and a slow poll fetch the lines since the last one.
     One request at a time, TRANSCRIPT_MIN_MS between starts, failures silent and backed off. */
  // Stryker disable next-line BooleanLiteral: equivalent — every path that starts a request (or reads this flag) sets it first.
  let transcriptWanted = false;
  let transcriptTimer: unknown;
  let transcriptPoll: unknown;
  let transcriptNotBefore = -Infinity;
  let transcriptFailures = 0;
  const following = (s: AppState): boolean => !stopped && s.panel === 'transcript' && s.replayAt === null && s.board?.meeting.status === 'live';
  /** Starts the wanted request when the spacing allows, otherwise at the right moment. */
  const pumpTranscript = (): void => {
    if (!transcriptWanted) return;
    const wait = transcriptNotBefore - now();
    if (wait > 0) {
      transcriptTimer ??= timers.setTimeout(() => {
        transcriptTimer = undefined;
        pumpTranscript();
      }, wait);
      return;
    }
    void loadTranscript();
  };
  const wantTranscript = (): void => {
    transcriptWanted = true;
    pumpTranscript();
  };
  const armTranscriptPoll = (): void => {
    timers.clearTimeout(transcriptPoll);
    transcriptPoll = timers.setTimeout(wantTranscript, TRANSCRIPT_POLL_MS);
  };
  const stopFollowing = (): void => {
    transcriptWanted = false;
    timers.clearTimeout(transcriptTimer);
    transcriptTimer = undefined;
    timers.clearTimeout(transcriptPoll);
  };
  /** Called after every state change. */
  const followTranscript = (before: AppState): void => {
    const was = following(before);
    if (following(state)) {
      if (!was) armTranscriptPoll();
      else if ((state.board as BoardSnapshot).meeting.revision > (before.board as BoardSnapshot).meeting.revision) wantTranscript();
      return;
    }
    const shown = !stopped && state.panel === 'transcript' && state.replayAt === null;
    // The meeting just ended while its transcript is on show: what was said last is fetched once (no poll follows).
    if (was && shown) wantTranscript();
    else if (!shown) stopFollowing();
  };
  const loadTranscript = (): Promise<void> => {
    transcriptLoading ??= (async () => {
      const started = now();
      transcriptWanted = false;
      timers.clearTimeout(transcriptPoll);
      const ok = await fetchTranscript();
      transcriptFailures = ok ? 0 : transcriptFailures + 1;
      transcriptNotBefore = started + Math.max(TRANSCRIPT_MIN_MS, ok ? 0 : refreshBackoffMs(transcriptFailures - 1, random));
      transcriptLoading = undefined;
      if (following(state)) armTranscriptPoll();
      pumpTranscript();
    })();
    return transcriptLoading;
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
    presence,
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
    loadTranscript,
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
