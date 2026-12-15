import type { BoardPatch } from '../../src/core/types.js';

export interface SocketLike {
  addEventListener(type: 'open' | 'message' | 'close', listener: (event: { data?: unknown }) => void): void;
  close(): void;
}
export type SocketCtor = new (url: string) => SocketLike;

export interface OneShotTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface RealtimeOptions {
  url: string;
  WebSocket: SocketCtor;
  timers: OneShotTimers;
  onPatch(patch: BoardPatch): void;
  /** true on every (re)connect, false when the connection drops. */
  onStatus(connected: boolean): void;
}

export const RECONNECT_MIN_MS = 1000;
export const RECONNECT_MAX_MS = 15000;

function parsePatch(data: unknown): BoardPatch | undefined {
  try {
    const value = JSON.parse(String(data)) as BoardPatch;
    if (value.type === 'patch') return value;
  } catch {
    // Not JSON (or JSON `null`): not a patch.
  }
  return undefined;
}

/** Keeps one WebSocket open, reconnecting with exponential backoff (1s, 2s, 4s .. 15s) until closed. */
export function connectRealtime(options: RealtimeOptions): { close(): void } {
  let attempt = 0;
  let closed = false;
  let timer: unknown;
  let socket: SocketLike;

  const open = (): void => {
    socket = new options.WebSocket(options.url);
    socket.addEventListener('open', () => {
      attempt = 0;
      options.onStatus(true);
    });
    socket.addEventListener('message', (event) => {
      const patch = parsePatch(event.data);
      if (patch) options.onPatch(patch);
    });
    socket.addEventListener('close', () => {
      if (closed) return;
      options.onStatus(false);
      timer = options.timers.setTimeout(open, Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** attempt));
      attempt += 1;
    });
  };
  open();

  return {
    close() {
      closed = true;
      options.timers.clearTimeout(timer);
      socket.close();
    },
  };
}
