/** HTTP client for one meeting. The key travels only in the Authorization header. */
import type { ApplyOutcome, BoardEvent, BoardSnapshot, HumanOp, TranscriptSegment } from '../../src/core/types.js';
import { parseRoute } from './route.js';

/** What the ops endpoint answers: an item outcome, or the summary acknowledgement. */
export type OpOutcome = ApplyOutcome | { ok: true; summary: true };

/** `status` is the HTTP status; 0 = the answer was not what the endpoint promises. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    /** The server's `Retry-After` in ms (429/503), bounded to MAX_RETRY_AFTER_MS. */
    readonly retryAfterMs?: number,
  ) {
    super();
  }
}

export interface FetchResponse {
  status: number;
  json(): Promise<unknown>;
  /** Only `Retry-After` is read. */
  headers?: { get(name: string): string | null };
}
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<FetchResponse>;

export interface EventsPage {
  events: BoardEvent[];
  more: boolean;
}

export interface TranscriptPage {
  segments: TranscriptSegment[];
  more: boolean;
}

export interface Api {
  getSnapshot(): Promise<BoardSnapshot>;
  /** One page of the transcript after segment number `afterSeq` (0 = from the start). */
  getTranscript(afterSeq: number): Promise<TranscriptPage>;
  getEvents(afterRevision: number): Promise<EventsPage>;
  /** Resolves with the outcome for both 200 and 409 (conflict); rejects otherwise. */
  sendOp(editor: string, op: HumanOp): Promise<OpOutcome>;
  /** Asks the server to end the meeting; it ends shortly after, on its next poll. */
  endMeeting(): Promise<void>;
  /** Invalidates the current link; resolves with the hash route of the new one. */
  rotateKeys(): Promise<string>;
  /** Erases the meeting for good. */
  deleteMeeting(): Promise<void>;
  /** Deletes the stored replay history (the board stays); resolves with the time it was cleared. */
  clearHistory(): Promise<string>;
}

/** A write the server answered with 429 `rate_limited` or 503 `busy` is tried again, at most this often in all. Reads are never retried here: the store's refresh schedule decides when to ask again. */
export const MAX_ATTEMPTS = 3;
/** Longest pause between two attempts of a write (a hostile header must not stall the page). */
export const MAX_RETRY_SECONDS = 5;
/** Longest `Retry-After` handed to the store for a read (it paces the background refresh with it). */
export const MAX_RETRY_AFTER_MS = 60000;
/** The pause before a retry is its base times a random factor between 1 and 1 + this. */
export const JITTER = 0.25;
const RETRYABLE = [429, 503];

/** The `Retry-After` of an answer in ms (whole seconds only), bounded; undefined when absent or not a number. */
function retryAfterMs(res: FetchResponse): number | undefined {
  const raw = res.headers?.get('retry-after') ?? '';
  return /^[0-9]{1,6}$/.test(raw) ? Math.min(Number(raw) * 1000, MAX_RETRY_AFTER_MS) : undefined;
}

/**
 * Milliseconds to wait before attempt number `attempt + 1`: the server's `Retry-After` when it gave one,
 * otherwise 1 s doubling per attempt; spread by a random factor so clients do not retry in lockstep; never
 * more than MAX_RETRY_SECONDS.
 */
function pauseMs(attempt: number, asked: number | undefined, random: () => number): number {
  const base = asked ?? 1000 * 2 ** (attempt - 1);
  return Math.min(base * (1 + JITTER * random()), MAX_RETRY_SECONDS * 1000);
}

/** A pause of `ms` on the given timers (what the api waits with between two attempts). */
export function sleepOn(timers: { setTimeout(fn: () => void, ms: number): unknown }): (ms: number) => Promise<void> {
  return (ms) => new Promise((resolve) => void timers.setTimeout(resolve, ms));
}

type Shape = Record<string, unknown>;

/** The answer as an object that has an array under `list`; anything else is a protocol error. */
function shaped(body: unknown, list: string): Shape {
  const value = (body ?? {}) as Shape;
  if (!Array.isArray(value[list])) throw new ApiError(0);
  return value;
}

export function createApi(fetchFn: FetchLike, baseUrl: string, meetingId: string, key: string, sleep: (ms: number) => Promise<void>, random: () => number = Math.random): Api {
  const base = `${baseUrl}/api/meetings/${encodeURIComponent(meetingId)}`;
  /** `retry`: a write the user asked for is tried again when the server is busy; a read fails at once. */
  const send = async (method: string, path: string, accepted: number[], payload?: unknown, retry = true): Promise<FetchResponse> => {
    for (let attempt = 1; ; attempt++) {
      const res = await fetchFn(base + path, {
        method,
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (accepted.includes(res.status)) return res;
      const asked = retryAfterMs(res);
      if (!retry || !RETRYABLE.includes(res.status) || attempt >= MAX_ATTEMPTS) throw new ApiError(res.status, asked);
      await sleep(pauseMs(attempt, asked, random));
    }
  };
  const call = async (method: string, path: string, accepted: number[], payload?: unknown, retry = true): Promise<unknown> =>
    (await send(method, path, accepted, payload, retry)).json();
  return {
    async getSnapshot() {
      const body = shaped(await call('GET', '', [200], undefined, false), 'items');
      if (typeof body.meeting !== 'object' || body.meeting === null) throw new ApiError(0);
      return body as unknown as BoardSnapshot;
    },
    async getTranscript(afterSeq) {
      const body = shaped(await call('GET', `/transcript?after=${afterSeq}`, [200], undefined, false), 'segments');
      return { segments: body.segments as TranscriptSegment[], more: body.more === true };
    },
    async getEvents(afterRevision) {
      const body = shaped(await call('GET', `/events?after=${afterRevision}`, [200], undefined, false), 'events');
      return { events: body.events as BoardEvent[], more: body.more === true };
    },
    async sendOp(editor, op) {
      const { outcome } = (await call('POST', '/ops', [200, 409], { editor, op })) as Shape;
      if (typeof outcome !== 'object' || outcome === null) throw new ApiError(0);
      return outcome as OpOutcome;
    },
    async endMeeting() {
      await send('POST', '/end', [200]);
    },
    async rotateKeys() {
      const { url } = (await call('POST', '/rotate-keys', [200])) as Shape;
      // Only the route part of the answer is used, and only when it names this meeting: the page never
      // navigates to an address the server (or anything in between) made up.
      const hash = String(url).slice(String(url).indexOf('#'));
      const route = parseRoute(hash);
      if (route?.meetingId !== meetingId) throw new ApiError(0);
      return hash;
    },
    async deleteMeeting() {
      await send('DELETE', '', [204]);
    },
    async clearHistory() {
      const { historyClearedAt } = ((await call('DELETE', '/events', [200])) ?? {}) as Shape;
      if (typeof historyClearedAt !== 'string') throw new ApiError(0);
      return historyClearedAt;
    },
  };
}
