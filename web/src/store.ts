import type { BoardItem, BoardPatch, BoardSnapshot, HumanOp } from '../../src/core/types.js';
import { ApiError, type Api } from './api.js';
import type { OneShotTimers } from './realtime.js';
import { applyPatch, applySnapshot, mergeItem } from './state.js';

export interface Timers extends OneShotTimers {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface ViewState {
  /** Undefined until the first snapshot arrives. */
  board?: BoardSnapshot;
  /** Why there is no board (only set while `board` is undefined). */
  loadError?: 'notfound' | 'error';
  connected: boolean;
  /** Ids of items changed by recent patches (for the brief highlight). */
  fresh: string[];
}

export type SendResult =
  | { status: 'ok'; item?: BoardItem }
  | { status: 'conflict'; current: BoardItem }
  | { status: 'failed' };

export interface RealtimeHandlers {
  onPatch(patch: BoardPatch): void;
  onStatus(connected: boolean): void;
}

export interface StoreDeps {
  api: Api;
  connect(handlers: RealtimeHandlers): { close(): void };
  timers: Timers;
}

export interface Store {
  getState(): ViewState;
  subscribe(listener: () => void): () => void;
  /**
   * Loads the snapshot; realtime + safety poll start once a snapshot has been received.
   * The poll re-fetches the snapshot every 20 s while disconnected and every 60 s while connected.
   */
  start(): void;
  stop(): void;
  refresh(): Promise<void>;
  /** Sends a human op and folds the answer into the board. Never rejects. */
  sendOp(editor: string, op: HumanOp): Promise<SendResult>;
}

/** Safety poll while the socket is down. */
export const POLL_MS = 20000;
/**
 * Slow poll while the socket is up: a patch that got lost on the way (pushes are best
 * effort) must not leave the board stale for good.
 */
export const CONNECTED_POLL_MS = 60000;
export const FRESH_MS = 4000;

export function createStore({ api, connect, timers }: StoreDeps): Store {
  let state: ViewState = { connected: false, fresh: [] };
  const listeners = new Set<() => void>();
  let stopped = false;
  let live: { close(): void } | undefined;
  let poll: unknown;
  let slowPoll: unknown;
  let freshTimer: unknown;

  const set = (change: Partial<ViewState>): void => {
    state = { ...state, ...change };
    listeners.forEach((listener) => listener());
  };

  const onPatch = (patch: BoardPatch): void => {
    const board = state.board as BoardSnapshot;
    const result = applyPatch(board, patch);
    if (result.state === board) return;
    set({ board: result.state, fresh: [...state.fresh, ...patch.items.map((item) => item.id)] });
    timers.clearTimeout(freshTimer);
    freshTimer = timers.setTimeout(() => set({ fresh: [] }), FRESH_MS);
    if (result.gap) void refresh();
  };

  const onStatus = (connected: boolean): void => {
    set({ connected });
    if (connected) void refresh();
  };

  const goLive = (): void => {
    if (live || stopped) return;
    live = connect({ onPatch, onStatus });
    poll = timers.setInterval(() => {
      if (!state.connected) void refresh();
    }, POLL_MS);
    slowPoll = timers.setInterval(() => {
      if (state.connected) void refresh();
    }, CONNECTED_POLL_MS);
  };

  const refresh = async (): Promise<void> => {
    try {
      const snapshot = await api.getSnapshot();
      set({ board: applySnapshot(state.board, snapshot), loadError: undefined });
      goLive();
    } catch (error) {
      if (!state.board) set({ loadError: error instanceof ApiError && error.status === 404 ? 'notfound' : 'error' });
    }
  };

  const merge = (item: BoardItem): void => set({ board: mergeItem(state.board as BoardSnapshot, item) });

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start: () => void refresh(),
    stop() {
      stopped = true;
      live?.close();
      timers.clearInterval(poll);
      timers.clearInterval(slowPoll);
      timers.clearTimeout(freshTimer);
    },
    refresh,
    async sendOp(editor, op) {
      try {
        const outcome = await api.sendOp(editor, op);
        if ('item' in outcome) {
          merge(outcome.item);
          return { status: 'ok', item: outcome.item };
        }
        if (outcome.ok) {
          await refresh();
          return { status: 'ok' };
        }
        if (outcome.current) merge(outcome.current);
        if (outcome.reason === 'noop') return { status: 'ok' };
        if (outcome.reason === 'conflict' && outcome.current) return { status: 'conflict', current: outcome.current };
        return { status: 'failed' };
      } catch {
        return { status: 'failed' };
      }
    },
  };
}
