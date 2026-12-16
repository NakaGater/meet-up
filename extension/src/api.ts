import { apiOrigin, boardLink, isNotionUrl, pageSettings, type Settings } from './config.js';
import type { Segment } from './extract.js';

/**
 * What the content script asks the background service worker to send. `token` is the
 * meeting key and belongs to the two per-meeting calls only; creating a meeting is
 * authorised by the push token, which never leaves the background.
 */
export interface ApiRequest {
  path: string;
  token?: string;
  body: unknown;
}

export interface ApiResponse {
  /** HTTP status, 0 when the request was refused or could not be sent. */
  status: number;
  body: unknown;
  error: string;
}

export type Send = (request: ApiRequest) => Promise<ApiResponse>;

/** Who sent a runtime message (`chrome.runtime.MessageSender`, as far as it is used). */
export interface Sender {
  id?: string;
  /** URL of the frame the message came from. */
  url?: string;
  /** The tab that frame is in (absent for extension pages). */
  tab?: { url?: string };
}

/** The other thing the content script may ask for: the non-secret settings (`PageSettings` in the body). */
export const SETTINGS_REQUEST = { type: 'settings' } as const;

export type Relay = (message: unknown, sender: Sender | undefined) => Promise<ApiResponse>;

export interface Meeting {
  meetingId: string;
  /** The board link (the single capability link of the meeting); '' when the server's answer is not a link to the configured board. */
  url: string;
  /** The meeting key, i.e. the last segment of the link. */
  key: string;
}

export interface Api {
  createMeeting(title: string): Promise<Meeting>;
  pushSegments(meeting: Meeting, segments: Segment[]): Promise<void>;
  endMeeting(meeting: Meeting): Promise<void>;
}

export const NOT_CONFIGURED = 'not configured: set the board URL and a push token in the extension options';
export const FOREIGN_SENDER = 'refused: the message does not come from this extension on a Notion page';
export const FORBIDDEN_REQUEST = 'refused: not one of the calls this extension makes';
export const UNSAFE_BASE = 'refused: the board URL must be https (or http on localhost)';

/** The one call the push token authorises. */
const CREATE_PATH = '/api/meetings';
/** The two per-meeting calls; the meeting id is the only variable part of a path. */
const MEETING_PATH = /^\/api\/meetings\/[A-Za-z0-9_-]{1,64}\/(segments|end)$/;
/** Shape of a meeting key (URL-safe random text). */
const MEETING_KEY = /^[A-Za-z0-9_-]{1,200}$/;

/**
 * The bearer credential for an allow-listed request, or undefined when the request is not
 * one of the three calls this extension makes. The push token is only ever attached to
 * "create meeting"; the per-meeting calls must bring a well-formed meeting key.
 */
export function bearerFor(request: { path?: unknown; token?: unknown }, pushToken: string): string | undefined {
  if (request.path === CREATE_PATH) return pushToken;
  if (typeof request.path !== 'string' || !MEETING_PATH.test(request.path)) return undefined;
  return typeof request.token === 'string' && MEETING_KEY.test(request.token) ? request.token : undefined;
}

/**
 * The URL of `path` on the configured board origin, or undefined when the base is not an
 * acceptable origin or the result would leave it (`//host/...`, absolute URLs, ...).
 */
export function apiUrl(apiBase: string, path: string): URL | undefined {
  const origin = apiOrigin(apiBase);
  if (origin === '') return undefined;
  const url = new URL(path, origin);
  return url.origin === origin ? url : undefined;
}

const refused = (error: string): ApiResponse => ({ status: 0, body: null, error });

/**
 * Runs in the background service worker (host permission => no CORS / page-CSP limits; the
 * push token never enters the page). It is deliberately not a general-purpose fetch proxy:
 *  - only messages from this extension's own content script on a Notion page are served
 *    (`sender.id === ownId`, and the sending frame and its tab are https pages of Notion; third audit, X1);
 *  - besides the API calls it answers one question, `SETTINGS_REQUEST`, with the settings a page may
 *    know (selectors and the board origin, never the token);
 *  - only the three API calls are relayed (exact path / validated meeting id);
 *  - the URL is built on the configured origin and must stay on it.
 */
export function createRelay(
  fetchFn: typeof fetch,
  loadSettings: () => Promise<Settings>,
  ownId: string,
): Relay {
  return async (message, sender) => {
    try {
      const fromNotion = sender?.id === ownId && isNotionUrl(sender.url) && (sender.tab?.url === undefined || isNotionUrl(sender.tab.url));
      if (!fromNotion) return refused(FOREIGN_SENDER);
      const settings = await loadSettings();
      const request = Object(message) as { type?: unknown; path?: unknown; token?: unknown; body?: unknown };
      if (request.type === SETTINGS_REQUEST.type) return { status: 200, body: pageSettings(settings), error: '' };
      const { apiBase, pushToken } = settings;
      if (apiBase === '' || pushToken === '') return refused(NOT_CONFIGURED);
      const bearer = bearerFor(request, pushToken);
      if (bearer === undefined) return refused(FORBIDDEN_REQUEST);
      const url = apiUrl(apiBase, request.path as string);
      if (url === undefined) return refused(UNSAFE_BASE);
      const response = await fetchFn(url.href, {
        method: 'POST',
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        body: JSON.stringify(request.body),
      });
      return { status: response.status, body: await response.json().catch(() => null), error: '' };
    } catch (error) {
      return refused(String(error));
    }
  };
}

/**
 * Typed client for the push-ingestion API. Every method rejects unless the backend confirmed the call.
 * `boardOrigin` is the configured board origin: a meeting's `url` is only kept when it is a link to it
 * (third audit, X2); the meeting key is taken from the answer either way.
 */
export function createApi(send: Send, boardOrigin: string): Api {
  const call = async (what: string, expected: number, request: ApiRequest): Promise<unknown> => {
    const response = await send(request);
    if (response.status !== expected) throw new Error(`${what} failed: ${response.error || `HTTP ${response.status}`}`);
    return response.body;
  };
  return {
    async createMeeting(title) {
      const { meetingId, url } = Object(await call('create meeting', 201, { path: CREATE_PATH, body: { title } })) as Record<
        string,
        unknown
      >;
      if (typeof meetingId !== 'string' || typeof url !== 'string') throw new Error('create meeting failed: unexpected response');
      return { meetingId, url: boardLink(url, boardOrigin), key: url.slice(url.lastIndexOf('/') + 1) };
    },
    async pushSegments(meeting, segments) {
      await call('push segments', 200, {
        path: `/api/meetings/${meeting.meetingId}/segments`,
        token: meeting.key,
        body: { segments },
      });
    },
    async endMeeting(meeting) {
      await call('end meeting', 200, { path: `/api/meetings/${meeting.meetingId}/end`, token: meeting.key, body: {} });
    },
  };
}
