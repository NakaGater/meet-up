/**
 * The account API as the screen uses it. Every request is to this site (same origin, with the session
 * cookie the browser holds); one that changes something carries the header only a page of this site sends.
 * Answers are checked for their shape: whatever does not fit is "no usable answer" (status 0).
 */
import type { Lang } from '../i18n/lang.js';
import { isSubscriptionStatus } from '../../../src/core/billing.js';
import type { Billing, BoardCount, Me, PlanInterest, Role, Usage } from './account.js';

export interface WatchedPage {
  pageId: string;
  notionUrl: string;
  createdAt: string;
  /** The member whose Notion connection the page is read with ('' when it has none), and that member's name. */
  readerId: string;
  readerName: string;
  /** The page is not read: its reader left, or has no Notion connection. */
  needsReader: boolean;
  /** The page's title at Notion, when the signed-in person's own connection reads it (untrusted text). */
  title?: string;
}

export interface Member {
  id: string;
  name: string;
  role: Role;
  joinedAt: string;
}

/** An invitation that is outstanding (its link is shown once, when it is made, and not again). */
export interface Invite {
  id: string;
  createdAt: string;
  expiresAt: string;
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
  /** Schedules the deletion: when the account will be erased, and how many boards that loses. */
  deleteAccount(): Promise<Result<BoardCount & { purgeAt: string }>>;
  setReader(pageId: string, userId: string): Promise<Result<WatchedPage[]>>;
  members(): Promise<Result<Member[]>>;
  setRole(userId: string, role: Role): Promise<Result<Member[]>>;
  removeMember(userId: string): Promise<Result<Member[]>>;
  leave(): Promise<Result<null>>;
  invites(): Promise<Result<Invite[]>>;
  /** `url` is the invite link: the answer is the only place it ever is. */
  createInvite(): Promise<Result<{ invite: Invite; url: string }>>;
  revokeInvite(id: string): Promise<Result<Invite[]>>;
  /** Begins the sign-in of an invited person; the answer is where to go at Notion. */
  beginJoin(invite: string): Promise<Result<string>>;
  deletionPreview(): Promise<Result<BoardCount>>;
  /** Renews the links of all boards of the account (as many requests as it takes): how many got a new link, how many were left as they are. */
  rotateLinks(): Promise<Result<{ rotated: number; pending: number }>>;
  cancelDeletion(): Promise<Result<null>>;
  deleteNow(): Promise<Result<null>>;
  /** Asks to be told when paid plans begin (`plan` '' = none named): the answer is what is stored, with the address masked. */
  setPlanInterest(email: string, plan: string): Promise<Result<PlanInterest>>;
  removePlanInterest(): Promise<Result<null>>;
  /** Begins the purchase of a paid plan; the answer is the payment page to go to, asked for in `language`. */
  checkout(plan: string, language?: Lang): Promise<Result<string>>;
  /** The answer is the payment service's screen for the account's subscription, asked for in `language`. */
  billingPortal(language?: Lang): Promise<Result<string>>;
}

/** The header (name and value) of a request that changes something: the server's CSRF defence reads it. */
export const CSRF_HEADER = 'X-Requested-With';
export const CSRF_VALUE = 'meetup';

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null;
const isString = (value: unknown): value is string => typeof value === 'string';
const NO_ANSWER: Result<never> = { ok: false, status: 0 };
/** Where an answer says to go. */
const urlOf = (body: Json): string | undefined => (isString(body.url) ? body.url : undefined);

const isCount = (value: unknown): value is number => Number.isFinite(value) && (value as number) >= 0;

const WARNINGS = ['one_left', 'last_one', 'hours'] as const;

/** The address a person left for the plan announcement (masked by the server), when it is what the endpoint promises. */
function parseInterest(value: unknown): PlanInterest | undefined {
  if (!isObject(value) || !isString(value.email) || !isString(value.registeredAt)) return undefined;
  return { email: value.email, registeredAt: value.registeredAt, ...(isString(value.plan) ? { plan: value.plan } : {}) };
}

/** The state of the account's subscription; one that is not what the endpoint promises reads as none. */
function parseBilling(value: Record<string, unknown>): Billing {
  const { status, currentPeriodEnd, cancelAtPeriodEnd } = value;
  return isSubscriptionStatus(status) && isString(currentPeriodEnd) && typeof cancelAtPeriodEnd === 'boolean' ? { status, currentPeriodEnd, cancelAtPeriodEnd } : {};
}

/** The usage of the month, when it is what the endpoint promises; an optional limit that is not a count is left out. */
function parseUsage(value: unknown): Usage | undefined {
  if (!isObject(value) || !isCount(value.usedSeconds) || !isString(value.periodEnd)) return undefined;
  const usage: Usage = { usedSeconds: value.usedSeconds, periodEnd: value.periodEnd };
  if (isCount(value.limitSeconds)) usage.limitSeconds = value.limitSeconds;
  if (isCount(value.meetingsUsed)) usage.meetingsUsed = value.meetingsUsed;
  if (isCount(value.meetingsLimit)) usage.meetingsLimit = value.meetingsLimit;
  const warning = WARNINGS.find((known) => known === value.warning);
  if (warning !== undefined) usage.warning = warning;
  return usage;
}

/** How many boards an account holds, when it is what the endpoint promises. */
function parseCount(value: unknown): BoardCount | undefined {
  return isObject(value) && isCount(value.boards) && typeof value.more === 'boolean' ? { boards: value.boards, more: value.more } : undefined;
}

/** Whoever is not plainly an owner is shown what a member is shown (the server decides what they may do). */
const parseRole = (value: unknown): Role => (value === 'owner' ? 'owner' : 'member');

function parseMe(body: unknown): Me | undefined {
  if (!isObject(body) || !isObject(body.user) || !isObject(body.account) || !isObject(body.notion)) return undefined;
  const { user, account, notion } = body;
  if (!isString(user.id) || !isString(user.name) || !isString(account.plan) || typeof notion.connected !== 'boolean') return undefined;
  const me: Me = { id: user.id, name: user.name, plan: account.plan, role: parseRole(account.role), notionConnected: notion.connected };
  // (Usage that cannot be read does not take the rest of the screen with it.)
  const usage = parseUsage(account.usage);
  if (usage !== undefined) me.usage = usage;
  if (account.deletion !== undefined) {
    // A deletion that is scheduled must be shown: one that cannot be read is no usable answer.
    const count = parseCount(account.deletion);
    if (count === undefined || !isString((account.deletion as Json).purgeAt)) return undefined;
    me.deletion = { ...count, purgeAt: (account.deletion as Json).purgeAt as string };
  }
  // (An address that cannot be read is not shown; the rest of the screen is.)
  const planInterest = parseInterest(body.planInterest);
  if (planInterest !== undefined) me.planInterest = planInterest;
  // (Said at all, payments are taken.)
  if (isObject(body.billing)) me.billing = parseBilling(body.billing);
  return me;
}

function listOf<T>(value: unknown, keep: (entry: Json) => T | undefined): T[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const kept = value.map((entry) => (isObject(entry) ? keep(entry) : undefined));
  return kept.every((entry) => entry !== undefined) ? (kept as T[]) : undefined;
}

const parsePage = (entry: Json): WatchedPage | undefined =>
  isString(entry.pageId) && isString(entry.notionUrl) && isString(entry.createdAt) && isString(entry.readerId) && isString(entry.readerName) && typeof entry.needsReader === 'boolean'
    ? { pageId: entry.pageId, notionUrl: entry.notionUrl, createdAt: entry.createdAt, readerId: entry.readerId, readerName: entry.readerName, needsReader: entry.needsReader, ...(isString(entry.title) ? { title: entry.title } : {}) }
    : undefined;

const parseMember = (entry: Json): Member | undefined =>
  isString(entry.id) && isString(entry.name) && isString(entry.joinedAt) ? { id: entry.id, name: entry.name, role: parseRole(entry.role), joinedAt: entry.joinedAt } : undefined;

const parseInvite = (entry: Json): Invite | undefined =>
  isString(entry.id) && isString(entry.createdAt) && isString(entry.expiresAt) ? { id: entry.id, createdAt: entry.createdAt, expiresAt: entry.expiresAt } : undefined;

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
  /** A request whose answer is read by `parse` (undefined: it is not what the endpoint promises). */
  async function read<T>(method: string, path: string, parse: (body: Json) => T | undefined, payload?: unknown, accepted = 200): Promise<Result<T>> {
    const result = await call(method, path, accepted, payload);
    if (!result.ok) return result;
    const data = isObject(result.data) ? parse(result.data) : undefined;
    return data === undefined ? NO_ANSWER : { ok: true, data };
  }
  const pages = (method: string, path: string, payload?: unknown): Promise<Result<WatchedPage[]>> => read(method, path, (body) => listOf(body.pages, parsePage), payload);
  const members = (method: string, path: string, payload?: unknown): Promise<Result<Member[]>> => read(method, path, (body) => listOf(body.members, parseMember), payload);
  const invites = (method: string, path: string): Promise<Result<Invite[]>> => read(method, path, (body) => listOf(body.invites, parseInvite));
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
    deleteAccount: () =>
      read('DELETE', '/api/account', (body) => {
        const count = parseCount(body);
        return count !== undefined && isObject(body.deletion) && isString(body.deletion.purgeAt) ? { ...count, purgeAt: body.deletion.purgeAt } : undefined;
      }),
    setReader: (pageId, userId) => pages('PUT', `/api/watched-pages/${encodeURIComponent(pageId)}/reader`, { userId }),
    members: () => members('GET', '/api/members'),
    setRole: (userId, role) => members('PUT', `/api/members/${encodeURIComponent(userId)}/role`, { role }),
    removeMember: (userId) => members('DELETE', `/api/members/${encodeURIComponent(userId)}`),
    leave: () => nothing('POST', '/api/members/leave'),
    invites: () => invites('GET', '/api/invites'),
    createInvite: () =>
      read(
        'POST',
        '/api/invites',
        (body) => {
          const invite = isObject(body.invite) ? parseInvite(body.invite) : undefined;
          return invite !== undefined && isString(body.url) ? { invite, url: body.url } : undefined;
        },
        undefined,
        201,
      ),
    revokeInvite: (id) => invites('DELETE', `/api/invites/${encodeURIComponent(id)}`),
    beginJoin: (invite) => read('POST', '/api/join', urlOf, { invite }),
    deletionPreview: () => read('GET', '/api/account/deletion', parseCount),
    async rotateLinks() {
      const done = { rotated: 0, pending: 0 };
      let cursor: string | undefined;
      do {
        const result = await read('POST', '/api/account/rotate-links', (body) => (isCount(body.rotated) && isCount(body.pending) ? { rotated: body.rotated, pending: body.pending, next: body.next } : undefined), cursor && { cursor });
        if (!result.ok) return result;
        done.rotated += result.data.rotated;
        done.pending += result.data.pending;
        cursor = isString(result.data.next) ? result.data.next : undefined;
      } while (cursor !== undefined);
      return { ok: true, data: done };
    },
    cancelDeletion: () => nothing('POST', '/api/account/deletion/cancel'),
    deleteNow: () => nothing('POST', '/api/account/deletion/now'),
    setPlanInterest: (email, plan) => read('PUT', '/api/account/plan-interest', (body) => parseInterest(body.interest), plan === '' ? { email } : { email, plan }),
    removePlanInterest: () => nothing('DELETE', '/api/account/plan-interest'),
    checkout: (plan, language) => read('POST', '/api/account/checkout', urlOf, { plan, language }),
    billingPortal: (language) => read('POST', '/api/account/billing-portal', urlOf, language && { language }),
  };
}
