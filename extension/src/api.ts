import type { Segment } from './extract.js';

/** What the content script asks the background service worker to send. No token = use the admin key. */
export interface ApiRequest {
  path: string;
  token?: string;
  body: unknown;
}

export interface ApiResponse {
  /** HTTP status, 0 when the request could not be sent. */
  status: number;
  body: unknown;
  error: string;
}

export type Send = (request: ApiRequest) => Promise<ApiResponse>;

export interface Meeting {
  meetingId: string;
  editUrl: string;
  viewUrl: string;
  editKey: string;
}

export interface Api {
  createMeeting(title: string): Promise<Meeting>;
  pushSegments(meeting: Meeting, segments: Segment[]): Promise<void>;
  endMeeting(meeting: Meeting): Promise<void>;
}

export const NOT_CONFIGURED = 'not configured: set the API base URL and admin key in the extension options';

/**
 * Runs in the background service worker (host permission => no CORS / page-CSP limits; the admin key
 * never enters the page). Only ever talks to the configured API base.
 */
export function createRelay(
  fetchFn: typeof fetch,
  loadSettings: () => Promise<{ apiBase: string; adminKey: string }>,
): Send {
  return async (request) => {
    try {
      const { apiBase, adminKey } = await loadSettings();
      if (apiBase === '' || adminKey === '') return { status: 0, body: null, error: NOT_CONFIGURED };
      const response = await fetchFn(`${apiBase}${request.path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${request.token ?? adminKey}`, 'content-type': 'application/json' },
        body: JSON.stringify(request.body),
      });
      return { status: response.status, body: await response.json().catch(() => null), error: '' };
    } catch (error) {
      return { status: 0, body: null, error: String(error) };
    }
  };
}

/** Typed client for the push-ingestion API. Every method rejects unless the backend confirmed the call. */
export function createApi(send: Send): Api {
  const call = async (what: string, expected: number, request: ApiRequest): Promise<unknown> => {
    const response = await send(request);
    if (response.status !== expected) throw new Error(`${what} failed: ${response.error || `HTTP ${response.status}`}`);
    return response.body;
  };
  return {
    async createMeeting(title) {
      const { meetingId, editUrl, viewUrl } = Object(
        await call('create meeting', 201, { path: '/api/meetings', body: { title } }),
      ) as Record<string, unknown>;
      if (typeof meetingId !== 'string' || typeof editUrl !== 'string' || typeof viewUrl !== 'string') {
        throw new Error('create meeting failed: unexpected response');
      }
      return { meetingId, editUrl, viewUrl, editKey: editUrl.slice(editUrl.lastIndexOf('/') + 1) };
    },
    async pushSegments(meeting, segments) {
      await call('push segments', 200, {
        path: `/api/meetings/${meeting.meetingId}/segments`,
        token: meeting.editKey,
        body: { segments },
      });
    },
    async endMeeting(meeting) {
      await call('end meeting', 200, { path: `/api/meetings/${meeting.meetingId}/end`, token: meeting.editKey, body: {} });
    },
  };
}
