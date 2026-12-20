/**
 * The fixture of the account tests: people who sign in with Notion, each with a connection of their own.
 *
 * Every access token opens a simulated Notion of its own, which holds exactly what that person's
 * connection can see. Two people who share a page each see it in theirs, under the same ids: a read or
 * write made with the wrong person's token would succeed there, and show in the count of calls every one
 * of them keeps (`calls`) and in the tokens the store was asked for (`orgTokens.reads`).
 */
import { createHmac } from 'node:crypto';
import { expect } from 'vitest';
import { OAuthExchangeError } from '../core/oauth.js';
import type { Clock, ConfigStore, NotionGateway, NotionGrant, NotionOAuthClient } from '../core/ports.js';
import { createMemoryWorld, memoryOrgConnections } from '../local/memory.js';
import type { FakeNotion } from '../local/memory.js';
import type { SessionCaller } from './accounts.js';
import { createApp } from './app.js';
import type { Deps } from './app.js';
import { defaultConfig } from './config.js';
import type { AppConfig } from './config.js';
import { AppError } from './errors.js';

export const ADMIN = 'admin-secret-0123456789-0123456789';
export const SITE = 'https://board.example';
export const CONNECTED = `${SITE}/connected.html`;
export const FAILED = `${SITE}/connect-failed.html`;
export const WEBHOOK_TOKEN = 'secret_webhook_token';
export const CONNECTION_TOKEN = 'secret_token_of_the_connection';
/** One workspace for everybody unless a test says otherwise: accounts have nothing to do with workspaces. */
export const WS = 'aaaaaaaa-0000-4000-8000-00000000000a';
export const WS_OTHER = 'bbbbbbbb-0000-4000-8000-00000000000b';
export const WS_OWN = 'dddddddd-0000-4000-8000-00000000000d';
export const USER_A = 'a1a1a1a1-0000-4000-8000-0000000000a1';
export const USER_B = 'b2b2b2b2-0000-4000-8000-0000000000b2';
export const PAGE = '11111111-2222-4333-8444-555555555555';
export const BLOCK = '99999999-2222-4333-8444-555555555555';
export const TOKEN_A = 'ntn_ACCESS-TOKEN-OF-A-do-not-leak';
export const TOKEN_B = 'ntn_ACCESS-TOKEN-OF-B-do-not-leak';
export const NOTION_METHODS = ['listRecentMeetingBlocks', 'findMeetingBlocks', 'fetchTranscript', 'postBoardLink', 'updateBoardLink', 'removeBoardLink', 'writeResults', 'canReadPage', 'pageTitle'] as const;

export const pageId = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const userIdOf = (n: number): string => `eeeeeeee-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Notion's side of the public connection: every code it would exchange, and what was asked of it. */
export class FakeOAuth implements NotionOAuthClient {
  readonly grants = new Map<string, NotionGrant | Error>();
  readonly exchanges: Array<{ code: string; redirectUri: string }> = [];

  authorizeUrl(redirectUri: string, state: string): string {
    return `https://notion.example/authorize?redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}`;
  }

  async exchangeCode(code: string, redirectUri: string): Promise<NotionGrant> {
    this.exchanges.push({ code, redirectUri });
    const grant = this.grants.get(code) ?? new OAuthExchangeError(400, 'invalid_grant');
    if (grant instanceof Error) throw grant;
    return grant;
  }
}

/** The stores a world can be given in place of the in-memory ones (the real adapters on a test engine). */
export type Stores = Pick<Deps, 'meetings' | 'connections' | 'config' | 'orgTokens'>;

export function setup(overrides: Partial<AppConfig> = {}, options: { oauth?: boolean; stores?: (clock: Clock) => Stores; /** The app takes payments, through the simulated Stripe (`stripe`). */ billing?: boolean } = {}) {
  const memory = createMemoryWorld();
  const stores = options.stores?.(memory.clock);
  // (The connections are made from the tokens: with other stores they read those.)
  // (Typed as the memory world: what only a fake has, like `orgTokens.reads`, is not there with other stores.)
  const world: typeof memory = stores === undefined ? memory : { ...memory, ...(stores as unknown as typeof memory), orgConnections: memoryOrgConnections({ ...memory, ...stores }, memory) };
  const oauth = new FakeOAuth();
  const config = defaultConfig({ publicBaseUrl: SITE, adminKey: ADMIN, ...overrides });
  const app = createApp({ ...world, ...(options.oauth === false ? {} : { notionOAuth: oauth }), ...(options.billing === true ? { billing: world.stripeGateway } : {}) }, config);
  const counts = new Map<NotionGateway, Record<string, number>>();
  /** Counts every call to the workspace from now on (once per workspace). */
  const watch = (notion: FakeNotion): FakeNotion => {
    if (counts.has(notion)) return notion;
    const count: Record<string, number> = {};
    counts.set(notion, count);
    for (const method of NOTION_METHODS) {
      const original = (notion[method] as (...args: unknown[]) => unknown).bind(notion);
      (notion as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
        count[method] = (count[method] ?? 0) + 1;
        return original(...args);
      };
    }
    return notion;
  };
  watch(world.notion);
  /** What the connection with `token` can see, with its calls counted. */
  const workspace = (token: string): FakeNotion => watch(world.workspaces.notion(token));
  /** The calls made to a workspace so far, by method. */
  const calls = (notion: FakeNotion): Record<string, number> => ({ ...counts.get(notion) });
  /** Forgets the calls counted and the tokens read so far: what follows is counted from zero. */
  const fromNowOn = (): void => {
    for (const count of counts.values()) for (const method of Object.keys(count)) delete count[method];
    world.orgTokens.reads.length = 0;
    world.log.entries.length = 0;
  };
  return { ...world, app, oauth, appConfig: config, workspace, calls, fromNowOn };
}
export type World = ReturnType<typeof setup>;

export async function failure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the promise to reject');
}
export async function expectAppError(promise: Promise<unknown>, code: string): Promise<AppError> {
  const error = await failure(promise);
  expect(error).toBeInstanceOf(AppError);
  expect(error).toMatchObject({ code });
  return error as AppError;
}

/** A request that only reads: a browser's navigation or `fetch` GET carries the cookie and nothing else. */
export const reading = (session: string | undefined): SessionCaller => ({ session, origin: undefined, requestedWith: undefined });
/** A request that changes something, as a page of the site sends it. */
export const writing = (session: string | undefined): SessionCaller => ({ session, origin: SITE, requestedWith: 'meetup' });

/** A person who signed in. */
export interface Person {
  orgId: string;
  userId: string;
  token: string;
  /** The session id in the browser's cookie. */
  session: string;
  /** What this person's connection can see. */
  notion: FakeNotion;
  read: SessionCaller;
  write: SessionCaller;
}

let codes = 0;
/** Where a sign-in that began with an invitation ends: the account screen, told the outcome. */
export const joinUrl = (result: string): string => `${SITE}/account.html?join=${result}`;
/**
 * A person goes through "Sign in with Notion" in a browser: start, consent at Notion, back with the code.
 * With `invite` (the token of an invite link) the browser began on the join page instead. Resolves with
 * what the callback answered.
 */
export async function attemptSignIn(
  w: World,
  userId: string,
  token: string,
  more: Partial<NotionGrant> & { cookieSession?: string; invite?: string } = {},
): Promise<{ orgId?: string; userId?: string; session?: string; redirectUrl: string }> {
  const { cookieSession, invite, ...grant } = more;
  const { state } = invite === undefined ? await w.app.startNotionInstall() : await w.app.beginJoin(writing(undefined), invite);
  const code = `code-${(codes += 1)}`;
  w.oauth.grants.set(code, { accessToken: token, workspaceId: WS, userId, ...grant });
  return w.app.completeNotionInstall({ state, cookieState: state, cookieSession, code });
}
/** A person signs in (or, with `invite`, joins the account they were invited to). */
export async function signIn(
  w: World,
  userId: string,
  token: string,
  more: Partial<NotionGrant> & { cookieSession?: string; invite?: string } = {},
): Promise<Person> {
  const done = await attemptSignIn(w, userId, token, more);
  expect(done.redirectUrl).toBe(more.invite === undefined ? CONNECTED : joinUrl('joined'));
  const session = done.session as string;
  return { orgId: done.orgId as string, userId: done.userId as string, token, session, notion: w.workspace(token), read: reading(session), write: writing(session) };
}
/** An owner makes an invite link; resolves with its token (what follows `#join=`). */
export async function inviteToken(w: World, owner: Person): Promise<string> {
  const { url } = await w.app.createInvite(owner.write);
  const prefix = `${SITE}/account.html#join=`;
  expect(url.startsWith(prefix)).toBe(true);
  return url.slice(prefix.length);
}
/** `owner` invites, and the person with `userId` joins: a member of the owner's account. */
export async function joinAs(w: World, owner: Person, userId: string, token: string, more: Partial<NotionGrant> = {}): Promise<Person> {
  return signIn(w, userId, token, { ...more, invite: await inviteToken(w, owner) });
}
/** The account is deleted for good, the way an owner does it: scheduled, signed in again, "delete now". */
export async function deleteForGood(w: World, owner: Person): Promise<void> {
  await w.app.deleteAccount(owner.write);
  const again = await signIn(w, owner.userId, owner.token);
  await w.app.deleteAccountNow(again.write);
}
/** The two people most tests are about: A and B, each with an account, a connection and a session of their own. */
export async function twoPeople(w: World): Promise<{ a: Person; b: Person }> {
  return { a: await signIn(w, USER_A, TOKEN_A), b: await signIn(w, USER_B, TOKEN_B) };
}
/** The person shares the page with their connection and registers it. */
export async function register(w: World, person: Person, page = PAGE): Promise<void> {
  person.notion.sharePage(page);
  await w.app.addWatchedPage(person.write, page);
}

/**
 * Forces an interleaving: `action` runs once, right before the first call of `method` with a key that
 * starts with `prefix`, on the key space of account `orgId` (undefined = the system-wide one).
 */
export function justBefore(w: World, orgId: string | undefined, method: 'get' | 'set' | 'setIfAbsent' | 'replace' | 'list' | 'delete', prefix: string, action: () => Promise<unknown>): void {
  let pending = true;
  const hook = <S extends ConfigStore>(space: S): S => {
    const original = (space[method] as (key: string, ...rest: unknown[]) => Promise<unknown>).bind(space);
    (space as unknown as Record<string, unknown>)[method] = async (key: string, ...rest: unknown[]) => {
      if (pending && key.startsWith(prefix)) {
        pending = false;
        await action();
      }
      return original(key, ...rest);
    };
    return space;
  };
  if (orgId === undefined) {
    hook(w.config);
    return;
  }
  const forOrg = w.config.forOrg.bind(w.config);
  w.config.forOrg = (id: string) => (id === orgId ? hook(forOrg(id)) : forOrg(id));
}

/** The other way round: `action` runs once, right after the account's key space answered the first listing of `prefix` (what was listed is a snapshot from before it). */
export function justAfterListing(w: World, orgId: string, prefix: string, action: () => Promise<unknown>): void {
  let pending = true;
  const forOrg = w.config.forOrg.bind(w.config);
  w.config.forOrg = (id: string) => {
    const space = forOrg(id);
    if (id !== orgId) return space;
    const list = space.list.bind(space);
    space.list = async (asked: string) => {
      const found = await list(asked);
      if (pending && asked === prefix) {
        pending = false;
        await action();
      }
      return found;
    };
    return space;
  };
}

/** The live meetings of account `orgId` are over, as far as the store goes: they stand in the way of no further one (the plan's cap on live boards). */
export async function endLive(w: World, orgId: string): Promise<void> {
  for (const meetingId of await w.meetings.listLiveMeetingIds()) {
    const meeting = await w.meetings.getMeeting(meetingId);
    if (meeting?.orgId === orgId) await w.meetings.commit({ ...meeting, status: 'ended', writeCount: meeting.writeCount + 1 }, meeting.writeCount, []);
  }
}

export const warnings = (w: World): Array<Record<string, unknown>> => w.log.entries.filter((entry) => entry.level === 'warn').map((entry) => ({ ...entry.data }));
export const refusals = (w: World): Array<Record<string, unknown>> => warnings(w).filter((entry) => 'reason' in entry);
export const keys = async (w: World, orgId?: string): Promise<string[]> => (await (orgId ? w.config.forOrg(orgId) : w.config).list('')).map((entry) => entry.key);

/** A webhook subscription as Notion knows it: the secret last segment of its URL, and the token it signs with. */
export interface Hook {
  path: string;
  secret: string;
}
export async function shakeHands(w: World, webhookUrl: string, secret: string): Promise<Hook> {
  const path = webhookUrl.slice(webhookUrl.lastIndexOf('/') + 1);
  expect(await w.app.handleWebhook(path, JSON.stringify({ verification_token: secret }), undefined)).toBe('verification');
  return { path, secret };
}
/** An admin arms the webhook of the deployment's own integration and Notion shakes hands: from now on its signed events are accepted. */
export const webhook = async (w: World): Promise<Hook> => shakeHands(w, (await w.app.armWebhook(ADMIN)).webhookUrl, WEBHOOK_TOKEN);
/** The same for the ONE subscription of the public connection, which has a URL and a token of its own. */
export const connectionWebhook = async (w: World): Promise<Hook> => shakeHands(w, (await w.app.armConnectionWebhook(ADMIN)).webhookUrl, CONNECTION_TOKEN);

let events = 0;
/** Notion's event, signed by the subscription `hook`: page `page` changed (in workspace `workspaceId`, when the event names one). */
export function deliver(w: Pick<World, 'app' | 'clock'>, hook: Hook, page = PAGE, workspaceId: string | undefined = WS, eventId = `aaaaaaaa-0000-4000-8000-${String((events += 1)).padStart(12, '0')}`) {
  const body = JSON.stringify({
    id: eventId,
    timestamp: w.clock.now(),
    type: 'page.content_updated',
    entity: { id: page, type: 'page' },
    data: {},
    ...(workspaceId === undefined ? {} : { workspace_id: workspaceId }),
  });
  return w.app.handleWebhook(hook.path, body, `sha256=${createHmac('sha256', hook.secret).update(body).digest('hex')}`);
}

/** The same recording meeting block, on the same page, as a connection sees it. */
export function record(notion: FakeNotion, page = PAGE, block = BLOCK, title = 'Weekly sync'): void {
  notion.addMeetingBlock({ pageId: page, blockId: block, title });
}

/** The live Notion meetings: whose they are, and whose connection they are read with. */
export const liveOf = async (w: World): Promise<Array<{ orgId: string; userId: string; blockId: string }>> => {
  const found = [];
  for (const id of await w.meetings.listLiveMeetingIds()) {
    const meeting = await w.meetings.getMeeting(id);
    if (meeting?.source.type === 'notion') found.push({ orgId: meeting.orgId, userId: meeting.connectionUserId, blockId: meeting.source.blockId });
  }
  return found.sort((a, b) => `${a.orgId}${a.blockId}`.localeCompare(`${b.orgId}${b.blockId}`));
};
