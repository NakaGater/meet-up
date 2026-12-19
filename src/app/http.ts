/**
 * The HTTP API as one transport-independent router (API Gateway and the local
 * dev server both adapt to it).
 */
import { validateHumanOp } from '../core/board.js';
import type { App, IngestSegment } from './app.js';
import { OAUTH_COOKIE, cookieValue, stateCookie } from '../core/oauth.js';
import {
  MAX_BODY_BYTES,
  MAX_SEQ,
  MAX_TOKEN_LABEL,
  NOTION_OAUTH_CALLBACK_PATH,
  NOTION_OAUTH_START_PATH,
  OAUTH_STATE_SECONDS,
  RETRY_AFTER_SECONDS,
  TRANSCRIPT_MAX_PAGE_SIZE,
} from './config.js';
import { AppError, STATUS_BY_CODE } from './errors.js';

export interface HttpRequest {
  method: string;
  path: string;
  query: Record<string, string | undefined>;
  /** Header names lower-cased. */
  headers: Record<string, string | undefined>;
  body: string;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** SEC-6: everything is served from one origin, so no response carries a CORS header. */
const JSON_HEADERS: Record<string, string> = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

interface Reply {
  status: number;
  /** Absent = empty body. */
  data?: unknown;
  /** Headers of this answer, in addition to those every answer carries. */
  headers?: Record<string, string>;
}

/**
 * Sends the browser on to `location` and sets (or, with `maxAgeSeconds` 0, removes) the state cookie of
 * the Notion install. The address the browser leaves may carry a code and a state: it is not passed on as
 * a referrer.
 */
const redirect = (location: string, state: string, maxAgeSeconds: number): Reply => ({
  status: 302,
  headers: { location, 'set-cookie': stateCookie(state, maxAgeSeconds), 'referrer-policy': 'no-referrer' },
});

const NO_CONTENT: Reply = { status: 204 };

const BEARER = /^Bearer\s+(\S+)$/i;

/** Bearer token of the Authorization header (a missing header reads as 'undefined': no token). */
function bearerKey(header: string | undefined): string | undefined {
  return BEARER.exec(String(header))?.[1];
}

function jsonObject(body: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new AppError('invalid', 'body is not JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new AppError('invalid', 'body is not a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function optionalString(value: unknown): string | undefined {
  if (value !== undefined && typeof value !== 'string') throw new AppError('invalid');
  return value;
}

const ok = (data: unknown): Reply => ({ status: 200, data });

const REVISION = /^\d{1,15}$/;

/**
 * The `after` query parameter of the events and transcript routes: a revision / seq, 0..MAX_SEQ
 * (absent = 0, from the start). Second audit, N10c: anything else is `invalid`, so that no number a
 * store cannot represent as a sort key ever reaches it.
 */
function afterRevision(raw: string | undefined): number {
  if (raw === undefined) return 0;
  const after = Number(raw);
  if (!REVISION.test(raw) || after > MAX_SEQ) throw new AppError('invalid', 'invalid after');
  return after;
}

/** The `limit` query parameter of the transcript route: 1..TRANSCRIPT_MAX_PAGE_SIZE (absent = the default page size). */
function pageLimit(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const limit = Number(raw);
  if (!REVISION.test(raw) || limit < 1 || limit > TRANSCRIPT_MAX_PAGE_SIZE) throw new AppError('invalid', 'invalid limit');
  return limit;
}

/** `id` is the `:id` path segment (only meaningful for patterns that have one). */
type Handler = (app: App, id: string, key: string | undefined, request: HttpRequest) => Promise<Reply>;

const ROUTES: Array<[method: string, pattern: string, handler: Handler]> = [
  [
    'POST',
    // N4: the last segment is the secret of the webhook URL. A request to any other path is a plain 404.
    '/webhooks/notion/:token',
    async (app, token, _key, request) =>
      ok({ ok: true, result: await app.handleWebhook(token, request.body, request.headers['x-notion-signature']) }),
  ],
  [
    'POST',
    // Slack Events API: no secret in the path, every request is signed (and refused unless it is).
    '/webhooks/slack/events',
    async (app, _id, _key, request) => {
      const answer = await app.handleSlackEvent(request.body, request.headers['x-slack-request-timestamp'], request.headers['x-slack-signature']);
      return ok('challenge' in answer ? answer : { ok: true, ...answer });
    },
  ],
  [
    'GET',
    // The install of the public Notion connection begins here: on to Notion, with the state in a cookie of this browser.
    NOTION_OAUTH_START_PATH,
    async (app) => {
      const { url, state } = await app.startNotionInstall();
      return redirect(url, state, OAUTH_STATE_SECONDS);
    },
  ],
  [
    'GET',
    // ... and ends here, where Notion sends the browser back to. Whatever became of it, the cookie has done its work.
    NOTION_OAUTH_CALLBACK_PATH,
    async (app, _id, _key, request) => {
      const { state, code, error } = request.query;
      const cookieState = cookieValue(request.headers.cookie, OAUTH_COOKIE);
      const { redirectUrl } = await app.completeNotionInstall({ state, cookieState, code, error });
      return redirect(redirectUrl, '', 0);
    },
  ],
  ['GET', '/api/meetings/:id', async (app, id, key) => ok(await app.getSnapshot(id, key))],
  [
    'GET',
    '/api/meetings/:id/transcript',
    async (app, id, key, request) =>
      ok(await app.getTranscript(id, key, afterRevision(request.query.after), pageLimit(request.query.limit))),
  ],
  [
    'GET',
    '/api/meetings/:id/events',
    async (app, id, key, request) => ok(await app.getEvents(id, key, afterRevision(request.query.after))),
  ],
  [
    'POST',
    '/api/meetings/:id/ops',
    async (app, id, key, request) => {
      const body = jsonObject(request.body);
      const op = validateHumanOp(body.op);
      const editor = optionalString(body.editor);
      if (!op) throw new AppError('invalid', 'invalid op');
      const result = await app.applyOp(id, key, editor ?? '', op);
      const { reason } = result.outcome as { reason?: string };
      // A refused op is a normal answer with its outcome: 409 when the board's state is the reason, 400 when the op is.
      return { status: reason === 'conflict' || reason === 'full' ? 409 : reason === 'invalid' ? 400 : 200, data: result };
    },
  ],
  [
    'POST',
    '/api/meetings/:id/segments',
    async (app, id, key, request) =>
      ok(await app.ingestSegments(id, key, jsonObject(request.body).segments as IngestSegment[])),
  ],
  [
    'POST',
    '/api/meetings/:id/end',
    async (app, id, key) => {
      await app.endMeeting(id, key);
      return ok({ ok: true });
    },
  ],
  [
    'POST',
    '/api/meetings',
    async (app, _id, key, request) => {
      const body = jsonObject(request.body);
      const input = { notionPage: optionalString(body.notionPage), title: optionalString(body.title) };
      return { status: 201, data: await app.createMeetingManually(key, input) };
    },
  ],
  ['POST', '/api/meetings/:id/rotate-keys', async (app, id, key) => ok(await app.rotateKeys(id, key))],
  [
    'DELETE',
    '/api/meetings/:id',
    async (app, id, key) => {
      await app.deleteMeeting(id, key);
      return NO_CONTENT;
    },
  ],
  ['DELETE', '/api/meetings/:id/events', async (app, id, key) => ok(await app.clearHistory(id, key))],
  ['GET', '/api/admin/setup', async (app, _id, key) => ok(await app.setupInfo(key))],
  ['POST', '/api/admin/webhook-arm', async (app, _id, key) => ok(await app.armWebhook(key))],
  ['POST', '/api/admin/connection-webhook-arm', async (app, _id, key) => ok(await app.armConnectionWebhook(key))],
  [
    'POST',
    '/api/admin/push-tokens',
    async (app, _id, key, request) => {
      const { label } = jsonObject(request.body);
      if (typeof label !== 'string' || label.length > MAX_TOKEN_LABEL) throw new AppError('invalid', 'invalid label');
      return { status: 201, data: await app.createPushToken(key, label) };
    },
  ],
  ['GET', '/api/admin/push-tokens', async (app, _id, key) => ok(await app.listPushTokens(key))],
  [
    'DELETE',
    '/api/admin/push-tokens/:id',
    async (app, id, key) => {
      await app.deletePushToken(key, id);
      return NO_CONTENT;
    },
  ],
];

/** Values of the `:name` segments when `path` matches `pattern`. */
function matchPath(pattern: string, path: string): string[] | undefined {
  const wanted = pattern.split('/');
  const actual = path.split('/');
  if (wanted.length !== actual.length) return undefined;
  const params: string[] = [];
  for (const [index, segment] of wanted.entries()) {
    const value = actual[index] as string;
    if (segment.startsWith(':')) params.push(value);
    else if (segment !== value) return undefined;
  }
  return params;
}

async function dispatch(app: App, request: HttpRequest): Promise<Reply> {
  if (Buffer.byteLength(request.body) > MAX_BODY_BYTES) throw new AppError('too_large');
  for (const [method, pattern, handler] of ROUTES) {
    const params = method === request.method ? matchPath(pattern, request.path) : undefined;
    if (params) return handler(app, params[0] as string, bearerKey(request.headers.authorization), request);
  }
  throw new AppError('not_found');
}

/**
 * Routes one HTTP request to its use case. Never throws: expected failures map
 * to their status code, anything else to 500 (`onError` receives the cause).
 */
export async function route(app: App, request: HttpRequest, onError?: (error: unknown) => void): Promise<HttpResponse> {
  // No CORS (SEC-6): a preflight is answered, but allows nothing.
  if (request.method === 'OPTIONS') return { status: 204, headers: {}, body: '' };
  let reply: Reply;
  let headers = JSON_HEADERS;
  try {
    reply = await dispatch(app, request);
    headers = { ...JSON_HEADERS, ...reply.headers };
  } catch (error) {
    if (error instanceof AppError) {
      reply = { status: STATUS_BY_CODE[error.code], data: { error: error.code, message: error.message } };
      // N2: both pass by themselves; the client is told when to come back.
      if (error.code === 'rate_limited' || error.code === 'busy') headers = { ...JSON_HEADERS, 'retry-after': String(RETRY_AFTER_SECONDS) };
    } else {
      onError?.(error);
      reply = { status: 500, data: { error: 'internal' } };
    }
  }
  return { status: reply.status, headers, body: reply.data === undefined ? '' : JSON.stringify(reply.data) };
}
