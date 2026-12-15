import type { ApplyOutcome, BoardSnapshot, HumanOp, TranscriptSegment } from '../../src/core/types.js';

/** What the ops endpoint answers: an item outcome, or the summary acknowledgement. */
export type OpOutcome = ApplyOutcome | { ok: true; summary: true };

export class ApiError extends Error {
  constructor(readonly status: number) {
    super();
  }
}

export interface FetchResponse {
  status: number;
  json(): Promise<unknown>;
}
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<FetchResponse>;

export interface Api {
  getSnapshot(): Promise<BoardSnapshot>;
  getTranscript(): Promise<TranscriptSegment[]>;
  /** Resolves with the outcome for both 200 and 409 (conflict); rejects otherwise. */
  sendOp(editor: string, op: HumanOp): Promise<OpOutcome>;
  /** Asks the server to end the meeting (edit key only); it ends shortly after, on its next poll. */
  endMeeting(): Promise<void>;
}

export function createApi(fetchFn: FetchLike, baseUrl: string, meetingId: string, key: string): Api {
  const base = `${baseUrl}/api/meetings/${encodeURIComponent(meetingId)}`;
  const call = async (method: string, path: string, accepted: number[], payload?: unknown): Promise<unknown> => {
    const res = await fetchFn(base + path, {
      method,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!accepted.includes(res.status)) throw new ApiError(res.status);
    return res.json();
  };
  return {
    getSnapshot: async () => (await call('GET', '', [200])) as BoardSnapshot,
    getTranscript: async () => ((await call('GET', '/transcript', [200])) as { segments: TranscriptSegment[] }).segments,
    sendOp: async (editor, op) =>
      ((await call('POST', '/ops', [200, 409], { editor, op })) as { outcome: OpOutcome }).outcome,
    endMeeting: async () => {
      await call('POST', '/end', [200]);
    },
  };
}
