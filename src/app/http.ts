/**
 * The HTTP API as one transport-independent router (API Gateway and the local
 * dev server both adapt to it).
 */
import { validateHumanOp } from '../core/board.js';
import type { App, IngestSegment } from './app.js';
import { OAUTH_COOKIE, SESSION_COOKIE, cookieValue, sessionCookie, stateCookie } from '../core/oauth.js';
import type { SessionCaller } from './accounts.js';
import {
  CSRF_HEADER,
  MAX_BODY_BYTES,
  MAX_SEQ,
  MAX_TOKEN_LABEL,
  NOTION_OAUTH_CALLBACK_PATH,
  NOTION_OAUTH_START_PATH,
  OAUTH_STATE_SECONDS,
  PLANS_GO_PATH,
  RETRY_AFTER_SECONDS,
  SESSION_SECONDS,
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
  /** The `Set-Cookie` values of the answer, one header each (a transport must not fold them into one). Absent = none. */
  cookies?: string[];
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
  /** Cookies this answer sets or removes. */
  cookies?: string[];
}

/**
 * Sends the browser on to `location` with `cookies`. The address the browser leaves may carry a code and
 * a state: it is not passed on as a referrer.
 */
const redirect = (location: string, cookies: string[]): Reply => ({
  status: 302,
  headers: { location, 'referrer-policy': 'no-referrer' },
  cookies,
});

const NO_CONTENT: Reply = { status: 204 };
/** The answer that also takes the session cookie out of the browser: the session is over. */
const SIGNED_OUT: Reply = { status: 204, cookies: [sessionCookie('', 0)] };

/**
 * Who a request of a signed-in person says it is from (see accounts.ts): the session cookie, and the two
 * headers of the CSRF defence. Nothing else of the request names an account or a user.
 */
const callerOf = (request: HttpRequest): SessionCaller => ({
  session: cookieValue(request.headers.cookie, SESSION_COOKIE),
  origin: request.headers.origin,
  requestedWith: request.headers[CSRF_HEADER],
});

/**
 * The page a request to register one names. A body that names none reads as no page, which the use case
 * refuses AFTER it has looked at the caller: whoever is not signed in learns nothing from the body they sent.
 */
const pageIn = (body: string): unknown => fieldIn(body, 'page');

/** Field `name` of a JSON body; undefined for a body that has none or is no JSON object (the use case refuses it, after the caller). */
function fieldIn(body: string, name: string): unknown {
  let value: unknown;
  try {
    value = jsonObject(body)[name];
  } catch {
    // Names nothing.
  }
  return value;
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
    'POST',
    // The payment provider's events: no secret in the path, every request is signed over its body as it was sent (and refused unless it is).
    '/webhooks/stripe',
    async (app, _id, _key, request) => {
      await app.handleBillingWebhook(request.body, request.headers['stripe-signature']);
      return ok({ ok: true });
    },
  ],
  [
    'GET',
    // "Sign in with Notion" begins here: on to Notion, with the state in a cookie of this browser.
    NOTION_OAUTH_START_PATH,
    async (app) => {
      const { url, state } = await app.startNotionInstall();
      return redirect(url, [stateCookie(state, OAUTH_STATE_SECONDS)]);
    },
  ],
  [
    'GET',
    // ... and ends here, where Notion sends the browser back to. Whatever became of it, the cookie has done its work.
    NOTION_OAUTH_CALLBACK_PATH,
    async (app, _id, _key, request) => {
      const { state, code, error } = request.query;
      const cookieState = cookieValue(request.headers.cookie, OAUTH_COOKIE);
      const cookieSession = cookieValue(request.headers.cookie, SESSION_COOKIE);
      const { redirectUrl, session } = await app.completeNotionInstall({ state, cookieState, cookieSession, code, error });
      // A person who signed in gets the cookie of the NEW session (the one the browser held is over, server-side).
      const signedIn = session === undefined ? [] : [sessionCookie(session, SESSION_SECONDS)];
      return redirect(redirectUrl, [stateCookie('', 0), ...signedIn]);
    },
  ],
  // What a signed-in person does (accounts.ts). The session cookie says who; no path or body names an account.
  ['GET', '/api/me', async (app, _id, _key, request) => ok(await app.me(callerOf(request)))],
  [
    'POST',
    '/api/session/sign-out',
    async (app, _id, _key, request) => {
      await app.signOut(callerOf(request));
      return SIGNED_OUT;
    },
  ],
  ['GET', '/api/watched-pages', async (app, _id, _key, request) => ok(await app.listWatchedPages(callerOf(request)))],
  [
    'POST',
    '/api/watched-pages',
    async (app, _id, _key, request) => ok(await app.addWatchedPage(callerOf(request), pageIn(request.body))),
  ],
  ['DELETE', '/api/watched-pages/:id', async (app, id, _key, request) => ok(await app.removeWatchedPage(callerOf(request), id))],
  [
    'PUT',
    // Handover: another member becomes the page's reader.
    '/api/watched-pages/:id/reader',
    async (app, id, _key, request) => ok(await app.setPageReader(callerOf(request), id, fieldIn(request.body, 'userId'))),
  ],
  [
    'POST',
    // An owner renews the links of all boards of the account, a few per request.
    '/api/account/rotate-links',
    async (app, _id, _key, request) => ok(await app.rotateBoardLinks(callerOf(request), fieldIn(request.body, 'cursor'))),
  ],
  ['GET', '/api/my/meetings', async (app, _id, _key, request) => ok(await app.listMyMeetings(callerOf(request), request.query.cursor))],
  [
    'DELETE',
    '/api/connections/notion',
    async (app, _id, _key, request) => {
      await app.disconnectNotion(callerOf(request));
      return NO_CONTENT;
    },
  ],
  [
    'PUT',
    // "Tell me when paid plans begin": the person's own e-mail address, and optionally the plan they ask about.
    '/api/account/plan-interest',
    async (app, _id, _key, request) => ok(await app.setPlanInterest(callerOf(request), { email: fieldIn(request.body, 'email'), plan: fieldIn(request.body, 'plan') })),
  ],
  [
    'DELETE',
    '/api/account/plan-interest',
    async (app, _id, _key, request) => {
      await app.removePlanInterest(callerOf(request));
      return NO_CONTENT;
    },
  ],
  // Paid subscriptions (owners): the answer names the page of the payment provider to go to.
  ['POST', '/api/account/checkout', async (app, _id, _key, request) => ok(await app.startCheckout(callerOf(request), fieldIn(request.body, 'plan'), fieldIn(request.body, 'language')))],
  ['POST', '/api/account/billing-portal', async (app, _id, _key, request) => ok(await app.openBillingPortal(callerOf(request), fieldIn(request.body, 'language')))],
  [
    'GET',
    // 「プランを見る」, from a board, a Notion page or the account screen: counted, then on to a fixed page of this site.
    PLANS_GO_PATH,
    async (app, _id, _key, request) => ({ status: 302, headers: { location: await app.openPlans(request.query.from, request.query.lang), 'referrer-policy': 'no-referrer' } }),
  ],
  // Members and invitations (owners invite; a person joins by signing in with the link's token bound to the sign-in).
  ['GET', '/api/members', async (app, _id, _key, request) => ok(await app.listMembers(callerOf(request)))],
  [
    'POST',
    '/api/members/leave',
    async (app, _id, _key, request) => {
      await app.leave(callerOf(request));
      return SIGNED_OUT;
    },
  ],
  ['DELETE', '/api/members/:id', async (app, id, _key, request) => ok(await app.removeMember(callerOf(request), id))],
  [
    'PUT',
    '/api/members/:id/role',
    async (app, id, _key, request) => ok(await app.setMemberRole(callerOf(request), id, fieldIn(request.body, 'role'))),
  ],
  ['GET', '/api/invites', async (app, _id, _key, request) => ok(await app.listInvites(callerOf(request)))],
  ['POST', '/api/invites', async (app, _id, _key, request) => ({ status: 201, data: await app.createInvite(callerOf(request)) })],
  ['DELETE', '/api/invites/:id', async (app, id, _key, request) => ok(await app.revokeInvite(callerOf(request), id))],
  [
    'POST',
    // An invited person begins to sign in: the answer names where to go at Notion, and the state is this browser's cookie.
    '/api/join',
    async (app, _id, _key, request) => {
      const { url, state } = await app.beginJoin(callerOf(request), fieldIn(request.body, 'invite'));
      return { status: 200, data: { url }, cookies: [stateCookie(state, OAUTH_STATE_SECONDS)] };
    },
  ],
  // Deleting the account: scheduled first (every session ends, this one too), then cancelled or finished by an owner who signed in again.
  ['GET', '/api/account/deletion', async (app, _id, _key, request) => ok(await app.deletionPreview(callerOf(request)))],
  [
    'DELETE',
    '/api/account',
    async (app, _id, _key, request) => ({ ...ok(await app.deleteAccount(callerOf(request))), cookies: [sessionCookie('', 0)] }),
  ],
  [
    'POST',
    '/api/account/deletion/cancel',
    async (app, _id, _key, request) => {
      await app.cancelDeletion(callerOf(request));
      return NO_CONTENT;
    },
  ],
  [
    'POST',
    '/api/account/deletion/now',
    async (app, _id, _key, request) => {
      await app.deleteAccountNow(callerOf(request));
      return SIGNED_OUT;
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
  // The way from a limit to the plans, as the operator reads it: who asked to be told, and the month's counts.
  ['GET', '/api/admin/plan-interest', async (app, _id, key, request) => ok(await app.listPlanInterest(key, request.query.cursor))],
  ['GET', '/api/admin/funnel', async (app, _id, key, request) => ok(await app.funnel(key, request.query.month))],
  [
    'PUT',
    // Usage metering: the one way an account's plan changes.
    '/api/admin/accounts/:id/plan',
    async (app, id, key, request) => {
      const { plan, extraHours } = jsonObject(request.body);
      return ok(await app.setAccountPlan(key, id, { plan, extraHours }));
    },
  ],
  [
    'DELETE',
    // An operator frees a watched page from the account that holds it.
    '/api/admin/page-claims/:id',
    async (app, id, key) => {
      await app.releasePageClaim(key, id);
      return NO_CONTENT;
    },
  ],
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
  const response = { status: reply.status, headers, body: reply.data === undefined ? '' : JSON.stringify(reply.data) };
  return reply.cookies === undefined ? response : { ...response, cookies: reply.cookies };
}
