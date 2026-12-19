/**
 * The account API as the screen uses it. Every request is to this site (same origin, with the session
 * cookie the browser holds); one that changes something carries the header only a page of this site sends.
 * Answers are checked for their shape: whatever does not fit is "no usable answer" (status 0).
 */
import type { Me, Usage } from './account.js';

export interface WatchedPage {
  pageId: string;
  notionUrl: string;
  createdAt: string;
}

export interface MyMeeting {
  id: string;
  title: string;
  state: string;
  createdAt: string;
  notionUrl: string;
}

/** `status` 0: no usable answer (no connection, or an answer that is not what the endpoint promises). */
export type Result<T> = { ok: true; data: T } | { ok: false; status: number; code?: string | undefined };

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; credentials: 'same-origin'; body?: string },
) => Promise<{ status: number; json(): Promise<unknown> }>;

export interface AccountClient {
  me(): Promise<Result<Me>>;
  watchedPages(): Promise<Result<WatchedPage[]>>;
  addPage(page: string): Promise<Result<WatchedPage[]>>;
  removePage(pageId: string): Promise<Result<WatchedPage[]>>;
  meetings(cursor?: string): Promise<Result<{ meetings: MyMeeting[]; next?: string }>>;
  signOut(): Promise<Result<null>>;
  disconnectNotion(): Promise<Result<null>>;
  deleteAccount(): Promise<Result<null>>;
}

/** The header (name and value) of a request that changes something: the server's CSRF defence reads it. */
export const CSRF_HEADER = 'X-Requested-With';
export const CSRF_VALUE = 'meetup';

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null;
const isString = (value: unknown): value is string => typeof value === 'string';
const NO_ANSWER: Result<never> = { ok: false, status: 0 };

const isCount = (value: unknown): value is number => Number.isFinite(value) && (value as number) >= 0;

/** The usage of the month, when it is what the endpoint promises; an optional limit that is not a count is left out. */
function parseUsage(value: unknown): Usage | undefined {
  if (!isObject(value) || !isCount(value.usedSeconds) || !isString(value.periodEnd)) return undefined;
  const usage: Usage = { usedSeconds: value.usedSeconds, periodEnd: value.periodEnd };
  if (isCount(value.limitSeconds)) usage.limitSeconds = value.limitSeconds;
  if (isCount(value.meetingsUsed)) usage.meetingsUsed = value.meetingsUsed;
  if (isCount(value.meetingsLimit)) usage.meetingsLimit = value.meetingsLimit;
  return usage;
}

function parseMe(body: unknown): Me | undefined {
  if (!isObject(body) || !isObject(body.user) || !isObject(body.account) || !isObject(body.notion)) return undefined;
  const { user, account, notion } = body;
  if (!isString(user.name) || !isString(account.plan) || typeof notion.connected !== 'boolean') return undefined;
  const me: Me = { name: user.name, plan: account.plan, notionConnected: notion.connected };
  // (Usage that cannot be read does not take the rest of the screen with it.)
  const usage = parseUsage(account.usage);
  return usage === undefined ? me : { ...me, usage };
}

function listOf<T>(value: unknown, keep: (entry: Json) => T | undefined): T[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const kept = value.map((entry) => (isObject(entry) ? keep(entry) : undefined));
  return kept.every((entry) => entry !== undefined) ? (kept as T[]) : undefined;
}

const parsePage = (entry: Json): WatchedPage | undefined =>
  isString(entry.pageId) && isString(entry.notionUrl) && isString(entry.createdAt)
    ? { pageId: entry.pageId, notionUrl: entry.notionUrl, createdAt: entry.createdAt }
    : undefined;

const parseMeeting = (entry: Json): MyMeeting | undefined =>
  isString(entry.id) && isString(entry.title) && isString(entry.state) && isString(entry.createdAt) && isString(entry.notionUrl)
    ? { id: entry.id, title: entry.title, state: entry.state, createdAt: entry.createdAt, notionUrl: entry.notionUrl }
    : undefined;

export function createAccountClient(fetchFn: FetchLike): AccountClient {
  /** One request; `accepted` is the status that means success. Resolves with the parsed body (null for no content). */
  async function call(method: string, path: string, accepted: number, payload?: unknown): Promise<Result<unknown>> {
    const write = method !== 'GET';
    const headers: Record<string, string> = {
      ...(write ? { [CSRF_HEADER]: CSRF_VALUE } : {}),
      ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }),
    };
    try {
      const response = await fetchFn(path, {
        method,
        headers,
        credentials: 'same-origin',
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      });
      if (response.status !== accepted) {
        const body = await response.json().catch(() => undefined);
        const code = isObject(body) && isString(body.error) ? body.error : undefined;
        return { ok: false, status: response.status, code };
      }
      return { ok: true, data: accepted === 204 ? null : await response.json() };
    } catch {
      return NO_ANSWER;
    }
  }
  const pages = async (method: string, path: string, payload?: unknown): Promise<Result<WatchedPage[]>> => {
    const result = await call(method, path, 200, payload);
    if (!result.ok) return result;
    const list = isObject(result.data) ? listOf(result.data.pages, parsePage) : undefined;
    return list === undefined ? NO_ANSWER : { ok: true, data: list };
  };
  const nothing = async (method: string, path: string): Promise<Result<null>> => {
    const result = await call(method, path, 204);
    return result.ok ? { ok: true, data: null } : result;
  };
  return {
    async me() {
      const result = await call('GET', '/api/me', 200);
      if (!result.ok) return result;
      const me = parseMe(result.data);
      return me === undefined ? NO_ANSWER : { ok: true, data: me };
    },
    watchedPages: () => pages('GET', '/api/watched-pages'),
    addPage: (page) => pages('POST', '/api/watched-pages', { page }),
    removePage: (pageId) => pages('DELETE', `/api/watched-pages/${encodeURIComponent(pageId)}`),
    async meetings(cursor) {
      const result = await call('GET', `/api/my/meetings${cursor === undefined ? '' : `?cursor=${encodeURIComponent(cursor)}`}`, 200);
      if (!result.ok) return result;
      const list = isObject(result.data) ? listOf(result.data.meetings, parseMeeting) : undefined;
      if (list === undefined) return NO_ANSWER;
      const next = (result.data as Json).next;
      return { ok: true, data: { meetings: list, ...(isString(next) ? { next } : {}) } };
    },
    signOut: () => nothing('POST', '/api/session/sign-out'),
    disconnectNotion: () => nothing('DELETE', '/api/connections/notion'),
    deleteAccount: () => nothing('DELETE', '/api/account'),
  };
}
