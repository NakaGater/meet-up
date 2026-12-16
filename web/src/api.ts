/** HTTP client for one meeting. The key travels only in the Authorization header. */
import type { ApplyOutcome, BoardEvent, BoardSnapshot, HumanOp, TranscriptSegment } from '../../src/core/types.js';
import { parseRoute } from './route.js';

/** What the ops endpoint answers: an item outcome, or the summary acknowledgement. */
export type OpOutcome = ApplyOutcome | { ok: true; summary: true };

/** `status` is the HTTP status; 0 = the answer was not what the endpoint promises. */
export class ApiError extends Error {
  constructor(readonly status: number) {
    super();
  }
}

export interface FetchResponse {
  status: number;
  json(): Promise<unknown>;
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
}

type Shape = Record<string, unknown>;

/** The answer as an object that has an array under `list`; anything else is a protocol error. */
function shaped(body: unknown, list: string): Shape {
  const value = (body ?? {}) as Shape;
  if (!Array.isArray(value[list])) throw new ApiError(0);
  return value;
}

export function createApi(fetchFn: FetchLike, baseUrl: string, meetingId: string, key: string): Api {
  const base = `${baseUrl}/api/meetings/${encodeURIComponent(meetingId)}`;
  const send = async (method: string, path: string, accepted: number[], payload?: unknown): Promise<FetchResponse> => {
    const res = await fetchFn(base + path, {
      method,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!accepted.includes(res.status)) throw new ApiError(res.status);
    return res;
  };
  const call = async (method: string, path: string, accepted: number[], payload?: unknown): Promise<unknown> =>
    (await send(method, path, accepted, payload)).json();
  return {
    async getSnapshot() {
      const body = shaped(await call('GET', '', [200]), 'items');
      if (typeof body.meeting !== 'object' || body.meeting === null) throw new ApiError(0);
      return body as unknown as BoardSnapshot;
    },
    async getTranscript(afterSeq) {
      const body = shaped(await call('GET', `/transcript?after=${afterSeq}`, [200]), 'segments');
      return { segments: body.segments as TranscriptSegment[], more: body.more === true };
    },
    async getEvents(afterRevision) {
      const body = shaped(await call('GET', `/events?after=${afterRevision}`, [200]), 'events');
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
  };
}
