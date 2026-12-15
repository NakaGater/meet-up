/**
 * The HTTP API as one transport-independent router (API Gateway and the local
 * dev server both adapt to it).
 */
import { validateHumanOp } from '../core/board.js';
import type { App, IngestSegment } from './app.js';
import { MAX_BODY_BYTES } from './config.js';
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

export const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-allow-headers': 'authorization,content-type',
  'access-control-max-age': '86400',
};

const JSON_HEADERS: Record<string, string> = {
  ...CORS_HEADERS,
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};

interface Reply {
  status: number;
  data: unknown;
}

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

/** `id` is the `:id` path segment (only meaningful for patterns that have one). */
type Handler = (app: App, id: string, key: string | undefined, request: HttpRequest) => Promise<Reply>;

const ROUTES: Array<[method: string, pattern: string, handler: Handler]> = [
  [
    'POST',
    '/webhooks/notion',
    async (app, _id, _key, request) =>
      ok({ ok: true, result: await app.handleWebhook(request.body, request.headers['x-notion-signature']) }),
  ],
  ['GET', '/api/meetings/:id', async (app, id, key) => ok(await app.getSnapshot(id, key))],
  ['GET', '/api/meetings/:id/transcript', async (app, id, key) => ok(await app.getTranscript(id, key))],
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
      return { status: reason === 'conflict' ? 409 : reason === 'invalid' ? 400 : 200, data: result };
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
  ['GET', '/api/admin/setup', async (app, _id, key) => ok(await app.setupInfo(key))],
  [
    'POST',
    '/api/admin/webhook-reset',
    async (app, _id, key) => {
      await app.resetWebhook(key);
      return ok({ ok: true });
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
  if (request.method === 'OPTIONS') return { status: 204, headers: CORS_HEADERS, body: '' };
  let reply: Reply;
  try {
    reply = await dispatch(app, request);
  } catch (error) {
    if (error instanceof AppError) {
      reply = { status: STATUS_BY_CODE[error.code], data: { error: error.code, message: error.message } };
    } else {
      onError?.(error);
      reply = { status: 500, data: { error: 'internal' } };
    }
  }
  return { status: reply.status, headers: JSON_HEADERS, body: JSON.stringify(reply.data) };
}
