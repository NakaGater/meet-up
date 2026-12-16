/**
 * One WebSocket per meeting, kept open with exponential backoff. The socket is opened WITHOUT credentials;
 * the first message is `auth`, and nothing counts as connected until the server answers `auth_ok`.
 * While authenticated it sends `ping` every 4 minutes (keepalive; the server ignores the content).
 * Everything received is untrusted: only well-formed messages for this meeting are passed on.
 */
import type { BoardPatch, ClientMessage, PresenceMessage } from '../../src/core/types.js';

export interface SocketLike {
  addEventListener(type: 'open' | 'message' | 'close', listener: (event: { data?: unknown }) => void): void;
  send(data: string): void;
  close(): void;
}
export type SocketCtor = new (url: string) => SocketLike;

export interface OneShotTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface Credentials {
  meetingId: string;
  key: string;
  name: string;
}

export interface RealtimeHandlers {
  onPatch(patch: BoardPatch): void;
  onPresence(message: PresenceMessage): void;
  /** true once authenticated (on every reconnect), false when the connection drops. */
  onStatus(connected: boolean): void;
  /** The server refused the credentials or the meeting is full; no further attempts are made. */
  onAuthFailed(reason: 'invalid' | 'full'): void;
}

export interface RealtimeOptions extends RealtimeHandlers {
  url: string;
  WebSocket: SocketCtor;
  timers: OneShotTimers;
  /** Read on every (re)connect, so a changed display name is used from the next connection on. */
  credentials(): Credentials;
}

export interface Realtime {
  /** Sends a presence update; false when not authenticated (nothing is sent). */
  send(message: Extract<ClientMessage, { type: 'presence' }>): boolean;
  /** Drops the connection and opens a fresh one right away (e.g. after the display name changed). */
  reconnect(): void;
  /** Opens a fresh connection after the server refused the handshake (the caller has checked that the link still works). Not after `close()`. */
  retry(): void;
  close(): void;
}

export const RECONNECT_MIN_MS = 1000;
export const RECONNECT_MAX_MS = 15000;
/** An authenticated socket says `ping` this often, so the server's idle timeout (10 min) never closes it. */
export const PING_MS = 240000;
/** Largest coordinate the protocol allows. */
export const MAX_COORDINATE = 100000;

type Json = Record<string, unknown>;

function parse(data: unknown): Json {
  try {
    return (JSON.parse(String(data)) ?? {}) as Json;
  } catch {
    // Not JSON: ignored like any other malformed message.
    return {};
  }
}

function isCoordinate(value: unknown): boolean {
  return typeof value === 'number' && Math.abs(value) <= MAX_COORDINATE;
}

function isCursor(value: unknown): boolean {
  if (value === null) return true;
  const point = (value ?? {}) as Json;
  return isCoordinate(point.x) && isCoordinate(point.y);
}

function isPresence(message: Json): boolean {
  return typeof message.peer === 'string' && typeof message.name === 'string' && typeof message.selection === 'string' && isCursor(message.cursor);
}

/** Seconds until the next attempt: 1 s, 2 s, 4 s … capped at 15 s. */
export function backoffMs(attempt: number): number {
  return Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** attempt);
}

export function connectRealtime(options: RealtimeOptions): Realtime {
  let attempt = 0;
  let closed = false;
  let ended = false;
  let timer: unknown;
  let socket: SocketLike;
  let authed: boolean;
  let pinger: unknown;

  const keepAlive = (current: SocketLike): void => {
    pinger = options.timers.setTimeout(() => {
      current.send(JSON.stringify({ type: 'ping' } satisfies ClientMessage));
      keepAlive(current);
    }, PING_MS);
  };

  const open = (): void => {
    // One ping schedule, for the current socket only: a replaced socket never pings.
    options.timers.clearTimeout(pinger);
    const current = new options.WebSocket(options.url);
    const { meetingId, key, name } = options.credentials();
    socket = current;
    authed = false;
    current.addEventListener('open', () => current.send(JSON.stringify({ type: 'auth', meetingId, key, name } satisfies ClientMessage)));
    current.addEventListener('message', (event) => {
      if (current !== socket) return;
      const message = parse(event.data);
      if (message.type === 'auth_failed') {
        closed = true;
        current.close();
        options.onAuthFailed(message.reason === 'full' ? 'full' : 'invalid');
      } else if (message.type === 'auth_ok') {
        attempt = 0;
        authed = true;
        options.timers.clearTimeout(pinger);
        keepAlive(current);
        options.onStatus(true);
      } else if (!authed) {
        // Nothing is trusted before the handshake succeeds.
      } else if (message.type === 'patch' && message.meetingId === meetingId && typeof message.revision === 'number' && Array.isArray(message.items)) {
        options.onPatch(message as unknown as BoardPatch);
      } else if (message.type === 'presence' && isPresence(message)) {
        options.onPresence(message as unknown as PresenceMessage);
      }
    });
    current.addEventListener('close', () => {
      if (closed || current !== socket) return;
      authed = false;
      options.onStatus(false);
      timer = options.timers.setTimeout(open, backoffMs(attempt));
      attempt += 1;
    });
  };
  open();

  return {
    send(message) {
      if (!authed) return false;
      socket.send(JSON.stringify(message));
      return true;
    },
    reconnect() {
      if (closed) return;
      options.timers.clearTimeout(timer);
      const old = socket;
      if (authed) options.onStatus(false);
      open();
      old.close();
    },
    retry() {
      if (ended || authed) return;
      closed = false;
      options.timers.clearTimeout(timer);
      const old = socket;
      open();
      old.close();
    },
    close() {
      closed = true;
      ended = true;
      authed = false;
      options.timers.clearTimeout(timer);
      options.timers.clearTimeout(pinger);
      socket.close();
    },
  };
}
