/**
 * Organisations, third stage, through the app's public surface: a customer connects a Notion workspace
 * through the public (OAuth) connection, and from then on what Notion reports of that workspace is that
 * customer's org's, and nobody else's.
 *
 * The fixture is workspaces that look the same from outside (the same page and the same block exist in
 * each): the default org's, and one per token an install stored. A read or write that went to the wrong
 * one would succeed there, and show in the count of calls every workspace keeps.
 */
import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { hashKey } from '../core/auth.js';
import { OAuthExchangeError } from '../core/oauth.js';
import { DEFAULT_ORG_ID, isOrgId, OrgNotConnectedError } from '../core/org.js';
import type { NotionGateway, NotionGrant, NotionOAuthClient } from '../core/ports.js';
import { createMemoryWorld } from '../local/memory.js';
import type { FakeNotion } from '../local/memory.js';
import { createApp, MAX_CONNECTION_TOKEN_LENGTH } from './app.js';
import {
  defaultConfig,
  MAX_WATCHED_PAGES,
  NEW_ORG_PREFIX,
  OAUTH_STATE_SECONDS,
  SWEEP_WATCH_ORGS,
  SWEEP_WATCH_READS,
  SWEEP_WATCH_READS_PER_ORG,
} from './config.js';
import type { AppConfig } from './config.js';
import { AppError } from './errors.js';

const ADMIN = 'admin-secret-0123456789-0123456789';
const SITE = 'https://board.example';
const CONNECTED = `${SITE}/connected.html`;
const FAILED = `${SITE}/connect-failed.html`;
const WEBHOOK_TOKEN = 'secret_webhook_token';
const CONNECTION_TOKEN = 'secret_token_of_the_connection';
const WS_A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const WS_B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const WS_OWN = 'dddddddd-0000-4000-8000-00000000000d';
const WS_UNKNOWN = 'eeeeeeee-0000-4000-8000-00000000000e';
const PAGE = '11111111-2222-4333-8444-555555555555';
const BLOCK = '99999999-2222-4333-8444-555555555555';
const TOKEN_A = 'ntn_ACCESS-TOKEN-OF-A-do-not-leak';
const TOKEN_B = 'ntn_ACCESS-TOKEN-OF-B-do-not-leak';
const NOTION_METHODS = ['listRecentMeetingBlocks', 'findMeetingBlocks', 'fetchTranscript', 'postBoardLink', 'updateBoardLink', 'removeBoardLink', 'writeResults'] as const;

const pageId = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Notion's side of the public connection: every code it would exchange, and what was asked of it. */
class FakeOAuth implements NotionOAuthClient {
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

function setup(overrides: Partial<AppConfig> = {}, options: { oauth?: boolean } = {}) {
  const world = createMemoryWorld();
  const oauth = new FakeOAuth();
  const config = defaultConfig({ publicBaseUrl: SITE, adminKey: ADMIN, ...overrides });
  const app = createApp({ ...world, ...(options.oauth === false ? {} : { notionOAuth: oauth }) }, config);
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
  /** The workspace `token` opens, with its calls counted. */
  const workspace = (token: string): FakeNotion => watch(world.workspaces.notion(token));
  /** The calls made to a workspace so far, by method. */
  const calls = (notion: FakeNotion): Record<string, number> => ({ ...counts.get(notion) });
  return { ...world, app, oauth, appConfig: config, workspace, calls };
}
type World = ReturnType<typeof setup>;

async function failure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the promise to reject');
}
async function expectAppError(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await failure(promise);
  expect(error).toBeInstanceOf(AppError);
  expect(error).toMatchObject({ code });
}

let codes = 0;
/** A browser goes through the install for `workspaceId`: start, consent at Notion, back with the code. */
async function install(w: World, workspaceId: string, accessToken: string, more: Partial<NotionGrant> = {}): Promise<string> {
  const { state } = await w.app.startNotionInstall();
  const code = `code-${(codes += 1)}`;
  w.oauth.grants.set(code, { accessToken, workspaceId, ...more });
  const done = await w.app.completeNotionInstall({ state, cookieState: state, code });
  expect(done.redirectUrl).toBe(CONNECTED);
  return done.orgId as string;
}

const warnings = (w: World): Array<Record<string, unknown>> => w.log.entries.filter((entry) => entry.level === 'warn').map((entry) => ({ ...entry.data }));
const refusals = (w: World): Array<Record<string, unknown>> => warnings(w).filter((entry) => 'reason' in entry);
const keys = async (w: World, orgId?: string): Promise<string[]> => (await (orgId ? w.config.forOrg(orgId) : w.config).list('')).map((entry) => entry.key);

/** A webhook subscription as Notion knows it: the secret last segment of its URL, and the token it signs with. */
interface Hook {
  path: string;
  secret: string;
}
async function shakeHands(w: World, webhookUrl: string, secret: string): Promise<Hook> {
  const path = webhookUrl.slice(webhookUrl.lastIndexOf('/') + 1);
  expect(await w.app.handleWebhook(path, JSON.stringify({ verification_token: secret }), undefined)).toBe('verification');
  return { path, secret };
}
/** An admin arms the webhook of the deployment's own integration and Notion shakes hands: from now on its signed events are accepted. */
const webhook = async (w: World): Promise<Hook> => shakeHands(w, (await w.app.armWebhook(ADMIN)).webhookUrl, WEBHOOK_TOKEN);
/** The same for the ONE subscription of the public connection, which has a URL and a token of its own. */
const connectionWebhook = async (w: World): Promise<Hook> => shakeHands(w, (await w.app.armConnectionWebhook(ADMIN)).webhookUrl, CONNECTION_TOKEN);

let events = 0;
/** Notion's event, signed by the subscription `hook`: page `page` of workspace `workspaceId` (undefined: the event names none) changed. */
function deliver(w: Pick<World, 'app' | 'clock'>, hook: Hook, workspaceId: string | undefined, page = PAGE, eventId = `aaaaaaaa-0000-4000-8000-${String((events += 1)).padStart(12, '0')}`) {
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

/** The same recording meeting block, on the same page, in a workspace. */
function record(notion: FakeNotion, page = PAGE, block = BLOCK, title = 'Weekly sync'): void {
  notion.addMeetingBlock({ pageId: page, blockId: block, title });
}

const liveOf = async (w: World): Promise<Array<{ orgId: string; blockId: string }>> => {
  const found = [];
  for (const id of await w.meetings.listLiveMeetingIds()) {
    const meeting = await w.meetings.getMeeting(id);
    if (meeting?.source.type === 'notion') found.push({ orgId: meeting.orgId, blockId: meeting.source.blockId });
  }
  return found.sort((a, b) => `${a.orgId}${a.blockId}`.localeCompare(`${b.orgId}${b.blockId}`));
};

describe('the public Notion connection is off unless it is configured', () => {
  it('answers not_found to both steps of the install, and stores nothing', async () => {
    const w = setup({}, { oauth: false });
    await expectAppError(w.app.startNotionInstall(), 'not_found');
    await expectAppError(w.app.completeNotionInstall({ state: 's', cookieState: 's', code: 'c' }), 'not_found');
    expect(await keys(w)).toEqual([]);
    expect(w.log.entries).toEqual([]);
  });
});

describe('starting the install', () => {
  it("returns Notion's authorize URL for the site's callback and a fresh state, and remembers only the hash of that state, for ten minutes", async () => {
    const w = setup();
    const first = await w.app.startNotionInstall();
    expect(first).toEqual({ state: 'id-1', url: `https://notion.example/authorize?redirect_uri=${encodeURIComponent(`${SITE}/oauth/notion/callback`)}&state=id-1` });
    expect(await w.config.list('')).toEqual([{ key: `oauth:notion:state:${hashKey('id-1')}`, value: w.clock.now() }]);
    expect(OAUTH_STATE_SECONDS).toBe(600);
    w.clock.advance(599);
    expect(await keys(w)).toHaveLength(1);
    w.clock.advance(1);
    expect(await keys(w)).toEqual([]);
    // Every start is an install of its own.
    expect((await w.app.startNotionInstall()).state).toBe('id-2');
    expect(w.oauth.exchanges).toEqual([]);
  });

  it('sends Notion back to the API when that is served from another address than the site', async () => {
    const w = setup({ apiBaseUrl: 'https://api.board.example' });
    expect((await w.app.startNotionInstall()).url).toContain(encodeURIComponent('https://api.board.example/oauth/notion/callback'));
    w.oauth.grants.set('c', { accessToken: TOKEN_A, workspaceId: WS_A });
    const { state } = await w.app.startNotionInstall();
    // The code is exchanged with the same redirect URI; the browser ends up on the site.
    expect((await w.app.completeNotionInstall({ state, cookieState: state, code: 'c' })).redirectUrl).toBe(CONNECTED);
    expect(w.oauth.exchanges).toEqual([{ code: 'c', redirectUri: 'https://api.board.example/oauth/notion/callback' }]);
  });
});

describe('completing the install: the state', () => {
  /** A started install whose code Notion would exchange for A's workspace. */
  async function started(w: World): Promise<{ state: string; code: string }> {
    const { state } = await w.app.startNotionInstall();
    w.oauth.grants.set('good-code', { accessToken: TOKEN_A, workspaceId: WS_A });
    return { state, code: 'good-code' };
  }
  /** Nothing came of it: Notion was not asked, no org, no mapping, no token. */
  async function expectNothingConnected(w: World, exchanges = 0): Promise<void> {
    expect(w.oauth.exchanges).toHaveLength(exchanges);
    expect((await keys(w)).filter((key) => key.startsWith('orgmap:'))).toEqual([]);
    expect(w.orgTokens.reads).toEqual([]);
    expect(w.log.entries.filter((entry) => entry.level === 'info')).toEqual([]);
  }

  it('connects the workspace for the browser that began: same state in the query and in its cookie', async () => {
    const w = setup();
    const { state, code } = await started(w);
    expect(await w.app.completeNotionInstall({ state, cookieState: state, code })).toEqual({ orgId: `${NEW_ORG_PREFIX}id-2`, redirectUrl: CONNECTED });
    expect(w.oauth.exchanges).toEqual([{ code, redirectUri: `${SITE}/oauth/notion/callback` }]);
    expect(refusals(w)).toEqual([]);
  });

  it.each([
    ['no state in the query', (state: string) => ({ cookieState: state })],
    ['no cookie (another browser, or a forged link opened by a victim)', (state: string) => ({ state })],
    ['an empty cookie', (state: string) => ({ state, cookieState: '' })],
    ['a state that is not the one in the cookie', (state: string) => ({ state: `${state}x`, cookieState: state })],
    ['a cookie that is not the state', (state: string) => ({ state, cookieState: `${state}x` })],
    ['a state that only starts like the cookie', (state: string) => ({ state: state.slice(0, -1), cookieState: state })],
  ])('refuses %s, before Notion is asked', async (_name, callback) => {
    const w = setup();
    const { state, code } = await started(w);
    expect(await w.app.completeNotionInstall({ ...callback(state), code })).toEqual({ redirectUrl: FAILED });
    expect(refusals(w)).toEqual([{ reason: 'state' }]);
    await expectNothingConnected(w);
    // The state was not spent by the forgery: the browser that began can still finish.
    expect((await w.app.completeNotionInstall({ state, cookieState: state, code })).redirectUrl).toBe(CONNECTED);
  });

  it("refuses the state of an install another browser began: each browser's cookie holds its own", async () => {
    const w = setup();
    const attacker = await w.app.startNotionInstall();
    const victim = await w.app.startNotionInstall();
    w.oauth.grants.set('attackers-code', { accessToken: TOKEN_A, workspaceId: WS_A });
    // The attacker's callback, opened in the victim's browser (which presents the victim's cookie).
    expect(await w.app.completeNotionInstall({ state: attacker.state, cookieState: victim.state, code: 'attackers-code' })).toEqual({ redirectUrl: FAILED });
    expect(refusals(w)).toEqual([{ reason: 'state' }]);
    await expectNothingConnected(w);
  });

  it('refuses a state that was never issued here, even when query and cookie agree', async () => {
    const w = setup();
    await started(w);
    expect(await w.app.completeNotionInstall({ state: 'made-up', cookieState: 'made-up', code: 'good-code' })).toEqual({ redirectUrl: FAILED });
    expect(refusals(w)).toEqual([{ reason: 'unknown_state' }]);
    await expectNothingConnected(w);
    // Nothing is remembered of a state that was never issued.
    expect((await keys(w)).filter((key) => key.includes(hashKey('made-up')))).toEqual([]);
  });

  it('accepts the state one second before the ten minutes are over, and refuses it at ten minutes', async () => {
    const early = setup();
    const a = await started(early);
    early.clock.advance(OAUTH_STATE_SECONDS - 1);
    expect((await early.app.completeNotionInstall({ state: a.state, cookieState: a.state, code: a.code })).redirectUrl).toBe(CONNECTED);

    const late = setup();
    const b = await started(late);
    late.clock.advance(OAUTH_STATE_SECONDS);
    expect(await late.app.completeNotionInstall({ state: b.state, cookieState: b.state, code: b.code })).toEqual({ redirectUrl: FAILED });
    expect(refusals(late)).toEqual([{ reason: 'unknown_state' }]);
    await expectNothingConnected(late);
  });

  it('accepts a state once: the same callback again is refused, and Notion is not asked again', async () => {
    const w = setup();
    const { state, code } = await started(w);
    expect((await w.app.completeNotionInstall({ state, cookieState: state, code })).redirectUrl).toBe(CONNECTED);
    w.oauth.grants.set('second-code', { accessToken: TOKEN_B, workspaceId: WS_B });
    expect(await w.app.completeNotionInstall({ state, cookieState: state, code: 'second-code' })).toEqual({ redirectUrl: FAILED });
    expect(await w.app.completeNotionInstall({ state, cookieState: state, code })).toEqual({ redirectUrl: FAILED });
    expect(refusals(w)).toEqual([{ reason: 'replayed' }, { reason: 'replayed' }]);
    expect(w.oauth.exchanges).toHaveLength(1);
    expect((await keys(w)).filter((key) => key.startsWith('orgmap:'))).toEqual([`orgmap:notion:${WS_A}`]);
    // What marks the state as used is its hash, kept for as long as the state could still be presented.
    expect(await w.config.get(`oauth:notion:used:${hashKey(state)}`)).toBe(w.clock.now());
    w.clock.advance(OAUTH_STATE_SECONDS);
    expect(await w.config.get(`oauth:notion:used:${hashKey(state)}`)).toBeUndefined();
  });

  it('spends the state whatever follows: an install that failed at Notion cannot be retried with it', async () => {
    const w = setup();
    const { state } = await started(w);
    expect(await w.app.completeNotionInstall({ state, cookieState: state, code: 'wrong-code' })).toEqual({ redirectUrl: FAILED });
    expect(await w.app.completeNotionInstall({ state, cookieState: state, code: 'good-code' })).toEqual({ redirectUrl: FAILED });
    expect(refusals(w).map((entry) => entry.reason)).toEqual(['exchange', 'replayed']);
    await expectNothingConnected(w, 1);
  });

  it('lets two callbacks that arrive at the same moment through once', async () => {
    const w = setup();
    const { state, code } = await started(w);
    const done = await Promise.all([1, 2, 3].map(() => w.app.completeNotionInstall({ state, cookieState: state, code })));
    expect(done.map((result) => result.redirectUrl).sort()).toEqual([FAILED, FAILED, CONNECTED]);
    expect(w.oauth.exchanges).toHaveLength(1);
  });
});

describe('completing the install: what Notion sent back', () => {
  async function begun(w: World): Promise<{ state: string; cookieState: string }> {
    const { state } = await w.app.startNotionInstall();
    return { state, cookieState: state };
  }
  async function expectNoOrg(w: World): Promise<void> {
    expect((await keys(w)).filter((key) => key.startsWith('orgmap:'))).toEqual([]);
    expect(w.orgTokens.reads).toEqual([]);
    expect(w.log.entries.filter((entry) => entry.level === 'info')).toEqual([]);
  }

  it('refuses when the user did not authorise, saying which OAuth error Notion named and nothing else of it', async () => {
    const w = setup();
    expect(await w.app.completeNotionInstall({ ...(await begun(w)), error: 'access_denied' })).toEqual({ redirectUrl: FAILED });
    // An error is an error even next to a code; text that is no error code is not repeated.
    expect(await w.app.completeNotionInstall({ ...(await begun(w)), error: 'Something <b>else</b> secret', code: 'good' })).toEqual({ redirectUrl: FAILED });
    expect(await w.app.completeNotionInstall({ ...(await begun(w)), error: '' })).toEqual({ redirectUrl: FAILED });
    expect(refusals(w)).toEqual([
      { reason: 'denied', code: 'access_denied' },
      { reason: 'denied', code: 'unknown' },
      { reason: 'denied', code: 'unknown' },
    ]);
    expect(w.oauth.exchanges).toEqual([]);
    await expectNoOrg(w);
  });

  it('refuses a callback without a code', async () => {
    const w = setup();
    expect(await w.app.completeNotionInstall(await begun(w))).toEqual({ redirectUrl: FAILED });
    expect(await w.app.completeNotionInstall({ ...(await begun(w)), code: '' })).toEqual({ redirectUrl: FAILED });
    expect(refusals(w)).toEqual([{ reason: 'no_code' }, { reason: 'no_code' }]);
    expect(w.oauth.exchanges).toEqual([]);
    await expectNoOrg(w);
  });

  it('refuses when Notion does not exchange the code, with the status and the error code and nothing else', async () => {
    const w = setup();
    w.oauth.grants.set('refused', new OAuthExchangeError(401, 'invalid_client'));
    w.oauth.grants.set('silent', new OAuthExchangeError(0, 'network'));
    w.oauth.grants.set('broken', Object.assign(new TypeError(`boom ${TOKEN_A}`), { status: 599, code: `leaked-${TOKEN_A}` }));
    for (const code of ['refused', 'silent', 'broken', 'never-issued']) {
      expect(await w.app.completeNotionInstall({ ...(await begun(w)), code })).toEqual({ redirectUrl: FAILED });
    }
    expect(refusals(w)).toEqual([
      { reason: 'exchange', error: 'OAuthExchangeError', status: 401, code: 'invalid_client' },
      { reason: 'exchange', error: 'OAuthExchangeError', status: 0, code: 'network' },
      // Whatever else was thrown: its kind, and nothing it carries.
      { reason: 'exchange', error: 'TypeError' },
      { reason: 'exchange', error: 'OAuthExchangeError', status: 400, code: 'invalid_grant' },
    ]);
    expect(w.oauth.exchanges).toHaveLength(4);
    await expectNoOrg(w);
  });

  it.each([
    ['a workspace id that is not a Notion id', { accessToken: TOKEN_A, workspaceId: 'acme' }],
    ['no workspace id', { accessToken: TOKEN_A, workspaceId: undefined as unknown as string }],
    ['a workspace id that is not text', { accessToken: TOKEN_A, workspaceId: 7 as unknown as string }],
    ['an empty token', { accessToken: '', workspaceId: WS_A }],
    ['a token with a space in it', { accessToken: 'ntn_a b', workspaceId: WS_A }],
    ['a token with a line break in it', { accessToken: 'ntn_a\nx-injected: 1', workspaceId: WS_A }],
    ['a token that is not ASCII', { accessToken: 'ntn_ト', workspaceId: WS_A }],
    ['a token of more than 2,048 characters', { accessToken: 'n'.repeat(MAX_CONNECTION_TOKEN_LENGTH + 1), workspaceId: WS_A }],
    ['a token that is not text', { accessToken: { token: TOKEN_A } as unknown as string, workspaceId: WS_A }],
  ])('refuses a grant with %s, and makes no org for it', async (_name, grant) => {
    const w = setup();
    w.oauth.grants.set('code', grant);
    expect(await w.app.completeNotionInstall({ ...(await begun(w)), code: 'code' })).toEqual({ redirectUrl: FAILED });
    expect(refusals(w)).toEqual([{ reason: 'grant' }]);
    await expectNoOrg(w);
  });

  it('accepts a token of exactly 2,048 characters', async () => {
    const w = setup();
    const token = 'n'.repeat(MAX_CONNECTION_TOKEN_LENGTH);
    const orgId = await install(w, WS_A, token);
    expect(await w.orgTokens.get(orgId, 'notion')).toBe(token);
  });

  it("refuses the deployment's own workspace: it is the default org's, and becomes no other org's", async () => {
    const w = setup({ notionWorkspaceId: WS_OWN });
    w.oauth.grants.set('code', { accessToken: TOKEN_A, workspaceId: WS_OWN.replaceAll('-', '').toUpperCase() });
    expect(await w.app.completeNotionInstall({ ...(await begun(w)), code: 'code' })).toEqual({ redirectUrl: FAILED });
    expect(refusals(w)).toEqual([{ reason: 'own_workspace' }]);
    await expectNoOrg(w);
    // Any other workspace is connected as usual.
    expect(isOrgId(await install(w, WS_A, TOKEN_A))).toBe(true);
  });

  it('puts no token, code, state or cookie into a log line or a redirect, whether it connects or refuses', async () => {
    const w = setup();
    const REFRESH = 'nrt_REFRESH-TOKEN-do-not-leak';
    const secrets = [TOKEN_A, TOKEN_B, REFRESH, 'the-code-do-not-leak', 'another-code-do-not-leak'];
    const redirects: string[] = [];
    const run = async (callback: (state: string) => Parameters<World['app']['completeNotionInstall']>[0]): Promise<void> => {
      const { state } = await w.app.startNotionInstall();
      secrets.push(state, hashKey(state));
      redirects.push((await w.app.completeNotionInstall(callback(state))).redirectUrl);
    };
    w.oauth.grants.set('the-code-do-not-leak', { accessToken: TOKEN_A, workspaceId: WS_A, refreshToken: REFRESH });
    w.oauth.grants.set('another-code-do-not-leak', { accessToken: 'bad token', workspaceId: WS_B });
    await run((state) => ({ state, cookieState: state, code: 'the-code-do-not-leak' }));
    await run((state) => ({ state, cookieState: state, code: 'the-code-do-not-leak' }));
    await run((state) => ({ state, cookieState: state, code: 'another-code-do-not-leak' }));
    await run((state) => ({ state, cookieState: 'forged-cookie-do-not-leak', code: 'the-code-do-not-leak' }));
    await run((state) => ({ state, cookieState: state, error: 'the-code-do-not-leak' }));
    secrets.push('forged-cookie-do-not-leak', 'bad token');
    expect(redirects).toEqual([CONNECTED, CONNECTED, FAILED, FAILED, FAILED]);
    const said = JSON.stringify(w.log.entries) + redirects.join(' ');
    for (const secret of secrets) expect(said, secret).not.toContain(secret);
    expect(w.log.entries.map((entry) => entry.data)).toEqual([
      { orgId: expect.stringMatching(/^org_/), created: true },
      { orgId: expect.stringMatching(/^org_/), created: false },
      { reason: 'grant' },
      { reason: 'state' },
      { reason: 'denied', code: 'unknown' },
    ]);
  });
});

describe('the org of a workspace', () => {
  it('makes a new org with a random id for a workspace seen for the first time, and connects it with the token', async () => {
    const w = setup();
    const orgId = await install(w, WS_A, TOKEN_A);
    // state id-1, org id-2: a prefix and a random id, so never `default`.
    expect(orgId).toBe('org_id-2');
    expect(NEW_ORG_PREFIX).toBe('org_');
    expect(isOrgId(orgId)).toBe(true);
    expect(orgId).not.toBe(DEFAULT_ORG_ID);
    expect(await w.config.get(`orgmap:notion:${WS_A}`)).toBe(orgId);
    expect(await w.config.forOrg(orgId).list('')).toEqual([{ key: 'notion.workspaceId', value: WS_A }]);
    expect(await w.orgTokens.get(orgId, 'notion')).toBe(TOKEN_A);
    expect(await w.orgTokens.get(orgId, 'notion-refresh')).toBeUndefined();
    expect(await w.orgTokens.get(orgId, 'slack')).toBeUndefined();
    expect(await w.orgConnections.notionFor(orgId)).toBe(w.workspaces.notion(TOKEN_A));
    expect(w.log.entries).toEqual([{ level: 'info', message: 'notion workspace connected', data: { orgId, created: true } }]);
  });

  it('knows the workspace again however its id is spelled', async () => {
    const w = setup();
    const orgId = await install(w, WS_A, TOKEN_A);
    expect(await install(w, WS_A.replaceAll('-', '').toUpperCase(), TOKEN_A)).toBe(orgId);
    expect((await keys(w)).filter((key) => key.startsWith('orgmap:'))).toEqual([`orgmap:notion:${WS_A}`]);
  });

  it('replaces the connection of the same org when the workspace is installed again, at once', async () => {
    const w = setup();
    const orgId = await install(w, WS_A, TOKEN_A);
    // The connection is in use (remembered for five minutes) when the second install arrives.
    expect(await w.orgConnections.notionFor(orgId)).toBe(w.workspaces.notion(TOKEN_A));
    expect(await install(w, WS_A, 'ntn_SECOND-TOKEN-OF-A')).toBe(orgId);
    expect(await w.orgTokens.get(orgId, 'notion')).toBe('ntn_SECOND-TOKEN-OF-A');
    expect(await w.orgConnections.notionFor(orgId)).toBe(w.workspaces.notion('ntn_SECOND-TOKEN-OF-A'));
    expect(await w.config.forOrg(orgId).get('notion.workspaceId')).toBe(WS_A);
    expect(w.log.entries.map((entry) => entry.data)).toEqual([
      { orgId, created: true },
      { orgId, created: false },
    ]);
  });

  it('gives two workspaces two orgs, each with its own token and nothing of the other', async () => {
    const w = setup();
    const a = await install(w, WS_A, TOKEN_A);
    const b = await install(w, WS_B, TOKEN_B);
    expect(a).not.toBe(b);
    expect(await w.orgTokens.get(a, 'notion')).toBe(TOKEN_A);
    expect(await w.orgTokens.get(b, 'notion')).toBe(TOKEN_B);
    expect(await w.config.get(`orgmap:notion:${WS_A}`)).toBe(a);
    expect(await w.config.get(`orgmap:notion:${WS_B}`)).toBe(b);
    expect(await w.config.forOrg(a).get('notion.workspaceId')).toBe(WS_A);
    expect(await w.config.forOrg(b).get('notion.workspaceId')).toBe(WS_B);
  });

  it('keeps a refresh token as a token of its own kind, and not beyond the grant it came with', async () => {
    const w = setup();
    const orgId = await install(w, WS_A, TOKEN_A, { refreshToken: 'nrt_FIRST' });
    expect(await w.orgTokens.get(orgId, 'notion-refresh')).toBe('nrt_FIRST');
    expect(await w.orgTokens.get(orgId, 'notion')).toBe(TOKEN_A);
    await install(w, WS_A, TOKEN_A, { refreshToken: 'nrt_SECOND' });
    expect(await w.orgTokens.get(orgId, 'notion-refresh')).toBe('nrt_SECOND');
    // A grant without one, or with one that cannot be stored, leaves none behind: the old one belongs to a replaced grant.
    await install(w, WS_A, TOKEN_A);
    expect(await w.orgTokens.get(orgId, 'notion-refresh')).toBeUndefined();
    await install(w, WS_A, TOKEN_A, { refreshToken: 'nrt_THIRD' });
    await install(w, WS_A, TOKEN_A, { refreshToken: 'nrt with a space' });
    expect(await w.orgTokens.get(orgId, 'notion-refresh')).toBeUndefined();
    expect(await w.orgTokens.get(orgId, 'notion')).toBe(TOKEN_A);
  });

  it("never takes another provider's workspace of the same id for the Notion workspace", async () => {
    const w = setup();
    const path = await connectionWebhook(w);
    // Some other provider's mapping, under the very id of A's Notion workspace.
    await w.config.set(`orgmap:slack:${WS_A}`, 'slack-org');
    await w.config.set(`orgmap:${WS_A}`, 'no-provider-org');
    expect(await deliver(w, path, WS_A)).toBe('ignore');
    const orgId = await install(w, WS_A, TOKEN_A);
    expect(orgId).toBe('org_id-3');
    expect(await w.orgTokens.get('slack-org', 'notion')).toBeUndefined();
    record(w.workspace(TOKEN_A));
    expect(await deliver(w, path, WS_A)).toBe('page_changed');
    expect(await liveOf(w)).toEqual([{ orgId, blockId: BLOCK }]);
  });
});

describe('webhook events are handled for the org of their workspace', () => {
  /** A and B connected, the webhook armed, and the same recording block on the same page in every workspace. */
  async function connected(overrides: Partial<AppConfig> = {}, options: { oauth?: boolean } = {}) {
    const w = setup(overrides);
    const a = await install(w, WS_A, TOKEN_A);
    const b = await install(w, WS_B, TOKEN_B);
    // Two subscriptions: `path` is the public connection's, `own` that of the deployment's own integration.
    const path = await connectionWebhook(w);
    const own = await webhook(w);
    const notion = { a: w.workspace(TOKEN_A), b: w.workspace(TOKEN_B), own: w.notion };
    for (const workspace of Object.values(notion)) record(workspace);
    w.log.entries.length = 0;
    // The same stores, seen by a function that was (or was not) given the public connection.
    const app = options.oauth === false ? createApp({ ...w, notionOAuth: undefined }, w.appConfig) : w.app;
    return { ...w, app, a, b, path, own, nw: notion };
  }
  type Connected = Awaited<ReturnType<typeof connected>>;
  const untouched = (w: Connected, ...workspaces: Array<keyof Connected['nw']>): void => {
    for (const name of workspaces) expect(w.calls(w.nw[name]), name).toEqual({});
  };

  it("reads the page with the event's org's connection and creates the meeting in that org, with the link in its workspace", async () => {
    const w = await connected();
    expect(await deliver(w, w.path, WS_A)).toBe('page_changed');
    expect(w.calls(w.nw.a)).toEqual({ findMeetingBlocks: 1, postBoardLink: 1 });
    untouched(w, 'b', 'own');
    expect(await liveOf(w)).toEqual([{ orgId: w.a, blockId: BLOCK }]);
    const [meetingId] = await w.meetings.listLiveMeetingIds();
    expect(w.nw.a.boardLinks).toMatchObject([{ pageId: PAGE, blockId: BLOCK, url: expect.stringContaining(`${SITE}/#/m/${meetingId}/`) }]);
    expect((await w.meetings.listMeetings(w.a, 10)).meetings.map((meeting) => meeting.id)).toEqual([meetingId]);
    expect((await w.meetings.listMeetings(w.b, 10)).meetings).toEqual([]);
    expect((await w.meetings.listMeetings(DEFAULT_ORG_ID, 10)).meetings).toEqual([]);
  });

  it("never uses A's connection for an event of B, nor the default org's for either", async () => {
    const w = await connected();
    expect(await deliver(w, w.path, WS_B)).toBe('page_changed');
    expect(w.calls(w.nw.b)).toEqual({ findMeetingBlocks: 1, postBoardLink: 1 });
    untouched(w, 'a', 'own');
    expect(await liveOf(w)).toEqual([{ orgId: w.b, blockId: BLOCK }]);
    expect(w.nw.a.boardLinks).toEqual([]);
  });

  it('gives the same block id in two workspaces a board in each org: neither binds, finds or blocks the other', async () => {
    const w = await connected();
    expect(await deliver(w, w.path, WS_A)).toBe('page_changed');
    expect(await deliver(w, w.path, WS_B)).toBe('page_changed');
    expect(await deliver(w, w.own, WS_OWN)).toBe('page_changed');
    expect(await liveOf(w)).toEqual([{ orgId: DEFAULT_ORG_ID, blockId: BLOCK }, { orgId: w.a, blockId: BLOCK }, { orgId: w.b, blockId: BLOCK }].sort((x, y) => `${x.orgId}`.localeCompare(`${y.orgId}`)));
    // The keys the three boards are bound by: the default org's as before there were orgs, the others' name their org.
    const bound = async (key: string) => (await w.meetings.getMeeting((await w.meetings.findMeetingIdBySource(key)) as string))?.orgId;
    expect(await bound(`notion:${BLOCK}`)).toBe(DEFAULT_ORG_ID);
    expect(await bound(`org:${w.a}:notion:${BLOCK}`)).toBe(w.a);
    expect(await bound(`org:${w.b}:notion:${BLOCK}`)).toBe(w.b);
    // Each block has its board: a second event creates nothing anywhere.
    for (const workspace of [WS_A, WS_B]) expect(await deliver(w, w.path, workspace)).toBe('page_changed');
    expect(await deliver(w, w.own, WS_OWN)).toBe('page_changed');
    expect(await w.meetings.listLiveMeetingIds()).toHaveLength(3);
    for (const name of ['a', 'b', 'own'] as const) expect(w.calls(w.nw[name]), name).toEqual({ findMeetingBlocks: 2, postBoardLink: 1 });
  });

  it("leaves one org's deleted board deleted without keeping the other org's block from getting its board", async () => {
    const w = await connected();
    await deliver(w, w.path, WS_A);
    const [meetingId] = await w.meetings.listLiveMeetingIds();
    await w.app.deleteMeeting(meetingId as string, ADMIN);
    expect(await keys(w, w.a)).toContain(`deleted-source:org:${w.a}:notion:${BLOCK}`);
    expect(await deliver(w, w.path, WS_A)).toBe('page_changed');
    expect(await liveOf(w)).toEqual([]);
    expect(await deliver(w, w.path, WS_B)).toBe('page_changed');
    expect(await liveOf(w)).toEqual([{ orgId: w.b, blockId: BLOCK }]);
  });

  it('ignores an event of a workspace nobody connected: no call to any Notion workspace, nothing stored, one log line without the workspace', async () => {
    const w = await connected();
    const before = await keys(w);
    expect(await deliver(w, w.path, WS_UNKNOWN)).toBe('ignore');
    // Nor is an event that names no workspace, or one that is not an id, anybody's.
    expect(await deliver(w, w.path, undefined)).toBe('ignore');
    expect(await deliver(w, w.path, 'local-workspace')).toBe('ignore');
    untouched(w, 'a', 'b', 'own');
    expect(await keys(w)).toEqual(before);
    expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
    expect(w.scheduler.drain()).toEqual([]);
    expect(w.log.entries).toHaveLength(3);
    expect(JSON.stringify(w.log.entries)).not.toContain(WS_UNKNOWN);
    expect(w.log.entries.every((entry) => entry.level === 'info' && entry.data === undefined)).toBe(true);
    // Not even were an org stored under the key of "no workspace".
    for (const guarded of [await connected(), await connected({ notionWorkspaceId: WS_OWN })]) {
      await guarded.config.set('orgmap:notion:', guarded.a);
      expect(await deliver(guarded, guarded.path, undefined)).toBe('ignore');
      untouched(guarded, 'a', 'b', 'own');
    }
  });

  it("takes every event at the URL of the deployment's own integration for the default org's, whatever workspace it names: as before there were orgs", async () => {
    const w = await connected();
    let page = 0;
    // No workspace, the own one, an unknown one, and even one an org connected: the URL (and the token it is signed with) decides.
    for (const workspace of [undefined, WS_OWN, WS_UNKNOWN, 'local-workspace', WS_A]) {
      const pageOfIt = pageId((page += 1));
      w.nw.own.addMeetingBlock({ pageId: pageOfIt, blockId: pageId(100 + page) });
      expect(await deliver(w, w.own, workspace, pageOfIt)).toBe('page_changed');
    }
    expect((await liveOf(w)).map((meeting) => meeting.orgId)).toEqual(Array.from({ length: 5 }, () => DEFAULT_ORG_ID));
    expect(w.calls(w.nw.own)).toEqual({ findMeetingBlocks: 5, postBoardLink: 5 });
    untouched(w, 'a', 'b');
    expect(w.log.entries.filter((entry) => entry.level !== 'info')).toEqual([]);
  });

  it("ignores an event about the deployment's own workspace at the connection's URL, even if a mapping for it existed: it never gets a second board", async () => {
    const w = await connected({ notionWorkspaceId: WS_OWN });
    // No install makes such a mapping (see 'refuses the deployment's own workspace'): a row left by other means.
    await w.config.set(`orgmap:notion:${WS_OWN}`, w.a);
    expect(await deliver(w, w.path, WS_OWN)).toBe('ignore');
    untouched(w, 'a', 'b', 'own');
    expect(await liveOf(w)).toEqual([]);
    // Without the guard the mapping would count, like any other.
    const unguarded = await connected();
    await unguarded.config.set(`orgmap:notion:${WS_OWN}`, unguarded.a);
    expect(await deliver(unguarded, unguarded.path, WS_OWN)).toBe('page_changed');
    expect(await liveOf(unguarded)).toEqual([{ orgId: unguarded.a, blockId: BLOCK }]);
  });

  it('each subscription has its own URL and its own token: neither is good at the other', async () => {
    const w = await connected();
    expect(w.path.path).not.toBe(w.own.path);
    // Signed with the token of the other subscription.
    await expectAppError(deliver(w, { path: w.path.path, secret: w.own.secret }, WS_A), 'unauthorized');
    await expectAppError(deliver(w, { path: w.own.path, secret: w.path.secret }, WS_OWN), 'unauthorized');
    await expectAppError(deliver(w, { path: 'no-such-path', secret: w.path.secret }, WS_A), 'not_found');
    untouched(w, 'a', 'b', 'own');
    expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
    // What an admin sees of the two: each its own token.
    expect(await w.app.setupInfo(ADMIN)).toEqual({
      webhookPathConfigured: true,
      verificationTokenStored: true,
      verificationToken: WEBHOOK_TOKEN,
      connection: { webhookPathConfigured: true, verificationTokenStored: true, verificationToken: CONNECTION_TOKEN },
    });
  });

  it('arming one subscription leaves the other as it is', async () => {
    const w = await connected();
    // A new URL for the connection: the old one is dead, its token forgotten, the handshake open; the integration's still works.
    const { webhookUrl, armedUntil } = await w.app.armConnectionWebhook(ADMIN);
    expect(webhookUrl).toMatch(new RegExp(`^${SITE}/webhooks/notion/[^/]+$`));
    expect(armedUntil).toBe(new Date(Date.parse(w.clock.now()) + 600_000).toISOString());
    await expectAppError(deliver(w, w.path, WS_A), 'not_found');
    expect(await deliver(w, w.own, WS_OWN)).toBe('page_changed');
    expect((await w.app.setupInfo(ADMIN)).connection).toEqual({ webhookPathConfigured: true, verificationTokenStored: false });
    // Before the handshake nothing signed is accepted at the new URL; one handshake is, within the window.
    const renewed = { path: webhookUrl.slice(webhookUrl.lastIndexOf('/') + 1), secret: 'secret_second_token_of_the_connection' };
    await expectAppError(deliver(w, renewed, WS_A), 'unauthorized');
    expect(await w.app.handleWebhook(renewed.path, JSON.stringify({ verification_token: renewed.secret }), undefined)).toBe('verification');
    await expectAppError(w.app.handleWebhook(renewed.path, JSON.stringify({ verification_token: 'secret_of_an_attacker' }), undefined), 'unauthorized');
    expect(await deliver(w, renewed, WS_A)).toBe('page_changed');
    // And the other way round: a new URL for the integration does not touch the connection's.
    await w.app.armWebhook(ADMIN);
    await expectAppError(deliver(w, w.own, WS_OWN), 'not_found');
    expect(await deliver(w, renewed, WS_B)).toBe('page_changed');
    expect(await w.app.setupInfo(ADMIN)).toEqual({
      webhookPathConfigured: true,
      verificationTokenStored: false,
      connection: { webhookPathConfigured: true, verificationTokenStored: true, verificationToken: renewed.secret },
    });
  });

  it('refuses a handshake at the connection URL outside its window, and logs no path, token or URL when arming', async () => {
    const w = setup();
    const { webhookUrl } = await w.app.armConnectionWebhook(ADMIN);
    const path = webhookUrl.slice(webhookUrl.lastIndexOf('/') + 1);
    expect(w.log.entries).toEqual([{ level: 'info', message: 'webhook url renewed, handshake armed', data: { armedUntil: expect.any(String), subscription: 'connection' } }]);
    expect(JSON.stringify(w.log.entries)).not.toContain(path);
    expect(await keys(w)).toEqual(['notion.connection.handshakeArmedUntil', 'notion.connection.webhookPathHash']);
    expect(await w.config.get('notion.connection.webhookPathHash')).toBe(hashKey(path));
    w.clock.advance(600);
    await expectAppError(w.app.handleWebhook(path, JSON.stringify({ verification_token: CONNECTION_TOKEN }), undefined), 'unauthorized');
    expect(await w.config.get('notion.connection.verificationToken')).toBeUndefined();
    // The integration's subscription is told apart in the log by having no name, as before.
    await w.app.armWebhook(ADMIN);
    expect(w.log.entries.at(-1)).toEqual({ level: 'info', message: 'webhook url renewed, handshake armed', data: { armedUntil: expect.any(String) } });
  });

  it('only an admin arms the connection webhook, and only where the public connection is configured', async () => {
    const w = setup();
    await expectAppError(w.app.armConnectionWebhook(undefined), 'unauthorized');
    await expectAppError(w.app.armConnectionWebhook('wrong'), 'unauthorized');
    expect(await keys(w)).toEqual([]);
    const off = setup({}, { oauth: false });
    await expectAppError(off.app.armConnectionWebhook(ADMIN), 'not_found');
    await expectAppError(off.app.armConnectionWebhook('wrong'), 'unauthorized');
    expect(await keys(off)).toEqual([]);
    // Without the public connection the admin sees what was always shown, and nothing of a connection.
    expect(await off.app.setupInfo(ADMIN)).toEqual({ webhookPathConfigured: false, verificationTokenStored: false });
    expect(await w.app.setupInfo(ADMIN)).toEqual({ webhookPathConfigured: false, verificationTokenStored: false, connection: { webhookPathConfigured: false, verificationTokenStored: false } });
  });

  it("without the public connection its webhook URL does not exist, even one that was armed before; the integration's works as ever", async () => {
    const w = await connected({}, { oauth: false });
    await expectAppError(deliver(w, w.path, WS_A), 'not_found');
    await expectAppError(w.app.handleWebhook(w.path.path, JSON.stringify({ verification_token: 'secret_x' }), undefined), 'not_found');
    untouched(w, 'a', 'b', 'own');
    expect(await deliver(w, w.own, undefined)).toBe('page_changed');
    expect(await liveOf(w)).toEqual([{ orgId: DEFAULT_ORG_ID, blockId: BLOCK }]);
    expect(w.calls(w.nw.own)).toEqual({ findMeetingBlocks: 1, postBoardLink: 1 });
  });

  it('acts on a delivery of an org once, and on a retry of one that failed', async () => {
    const w = await connected();
    const eventId = 'aaaaaaaa-0000-4000-8000-0000000000ff';
    w.nw.a.failures.findMeetingBlocks = new Error('Notion is down');
    expect(await failure(deliver(w, w.path, WS_A, PAGE, eventId))).toEqual(new Error('Notion is down'));
    delete w.nw.a.failures.findMeetingBlocks;
    expect(await deliver(w, w.path, WS_A, PAGE, eventId)).toBe('page_changed');
    expect(await deliver(w, w.path, WS_A, PAGE, eventId)).toBe('ignore');
    expect(w.calls(w.nw.a)).toEqual({ findMeetingBlocks: 2, postBoardLink: 1 });
    untouched(w, 'b', 'own');
  });

  it('fails an event of an org whose token is gone, without borrowing any connection', async () => {
    const w = await connected();
    await w.app.removeConnection(w.a, 'notion');
    expect(await failure(deliver(w, w.path, WS_A))).toBeInstanceOf(OrgNotConnectedError);
    untouched(w, 'a', 'b', 'own');
    expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
  });
});

describe('watched pages', () => {
  it('adds, lists and removes pages of a connected org, as dashed lower-case ids, whatever way the page was named', async () => {
    const w = setup();
    const orgId = await install(w, WS_A, TOKEN_A);
    expect(await w.app.listWatchedPages(orgId)).toEqual({ pages: [] });
    expect(await w.app.addWatchedPage(orgId, pageId(2))).toEqual({ pages: [pageId(2)] });
    expect(await w.app.addWatchedPage(orgId, `https://www.notion.so/acme/Weekly-${pageId(1).replaceAll('-', '')}?pvs=4`)).toEqual({ pages: [pageId(1), pageId(2)] });
    // Again, spelled differently: still one entry.
    expect(await w.app.addWatchedPage(orgId, pageId(2).replaceAll('-', '').toUpperCase())).toEqual({ pages: [pageId(1), pageId(2)] });
    expect(await w.app.listWatchedPages(orgId)).toEqual({ pages: [pageId(1), pageId(2)] });
    expect(await w.app.removeWatchedPage(orgId, pageId(1).toUpperCase())).toEqual({ pages: [pageId(2)] });
    // Removing what is not watched changes nothing.
    expect(await w.app.removeWatchedPage(orgId, pageId(9))).toEqual({ pages: [pageId(2)] });
    expect(await w.app.listWatchedPages(orgId)).toEqual({ pages: [pageId(2)] });
    expect(await keys(w, orgId)).toEqual(['notion.workspaceId', `watch:notion:${pageId(2)}`]);
    expect(await w.config.get(`watchers:notion:${orgId}`)).toBe(w.clock.now());
  });

  it('keeps the pages of each org to that org', async () => {
    const w = setup();
    const a = await install(w, WS_A, TOKEN_A);
    const b = await install(w, WS_B, TOKEN_B);
    await w.app.addWatchedPage(a, pageId(1));
    await w.app.addWatchedPage(b, pageId(2));
    expect(await w.app.listWatchedPages(a)).toEqual({ pages: [pageId(1)] });
    expect(await w.app.listWatchedPages(b)).toEqual({ pages: [pageId(2)] });
    await w.app.removeWatchedPage(a, pageId(2));
    expect(await w.app.listWatchedPages(b)).toEqual({ pages: [pageId(2)] });
  });

  it.each(['', 'weekly', 'page-1', `${pageId(1)}x`, pageId(1).slice(1), '../../watch', 7, null, undefined, { id: pageId(1) }, [pageId(1)]])(
    'refuses %j as a page, and stores nothing',
    async (page) => {
      const w = setup();
      const orgId = await install(w, WS_A, TOKEN_A);
      const before = await keys(w);
      await expectAppError(w.app.addWatchedPage(orgId, page as string), 'invalid');
      await expectAppError(w.app.removeWatchedPage(orgId, page as string), 'invalid');
      expect(await keys(w, orgId)).toEqual(['notion.workspaceId']);
      expect(await keys(w)).toEqual(before);
    },
  );

  it('refuses a value that is not an org id, and the default org, for every operation', async () => {
    const w = setup();
    for (const orgId of ['', 'a#b', 'a/b', 'x'.repeat(65), 7 as unknown as string]) {
      await expectAppError(w.app.addWatchedPage(orgId, pageId(1)), 'invalid');
      await expectAppError(w.app.removeWatchedPage(orgId, pageId(1)), 'invalid');
      await expectAppError(w.app.listWatchedPages(orgId), 'invalid');
      await expectAppError(w.app.disconnectNotion(orgId), 'invalid');
    }
    await expectAppError(w.app.addWatchedPage(DEFAULT_ORG_ID, pageId(1)), 'forbidden');
    await expectAppError(w.app.removeWatchedPage(DEFAULT_ORG_ID, pageId(1)), 'forbidden');
    await expectAppError(w.app.listWatchedPages(DEFAULT_ORG_ID), 'forbidden');
    await expectAppError(w.app.disconnectNotion(DEFAULT_ORG_ID), 'forbidden');
    expect(await keys(w)).toEqual([]);
  });

  it('adds no page for an org that has no Notion workspace', async () => {
    const w = setup();
    await expectAppError(w.app.addWatchedPage('acme', pageId(1)), 'not_found');
    // ... not even one that was given a token by other means.
    await w.app.storeConnection('acme', 'notion', TOKEN_A);
    await expectAppError(w.app.addWatchedPage('acme', pageId(1)), 'not_found');
    expect(await keys(w, 'acme')).toEqual([]);
    expect(await keys(w)).toEqual([]);
    expect(await w.app.listWatchedPages('acme')).toEqual({ pages: [] });
    // What is wrong with the page is said before whether there is a workspace.
    await expectAppError(w.app.addWatchedPage('acme', 'nope'), 'invalid');
  });

  it('holds at most 20 pages per org', async () => {
    const w = setup();
    const a = await install(w, WS_A, TOKEN_A);
    const b = await install(w, WS_B, TOKEN_B);
    expect(MAX_WATCHED_PAGES).toBe(20);
    for (let n = 1; n <= 20; n += 1) await w.app.addWatchedPage(a, pageId(n));
    await expectAppError(w.app.addWatchedPage(a, pageId(21)), 'full');
    expect((await w.app.listWatchedPages(a)).pages).toEqual(Array.from({ length: 20 }, (_, i) => pageId(i + 1)));
    // A page that is watched already is no 21st page; another org has its own 20; a removed page makes room.
    expect((await w.app.addWatchedPage(a, pageId(7))).pages).toHaveLength(20);
    expect(await w.app.addWatchedPage(b, pageId(21))).toEqual({ pages: [pageId(21)] });
    await w.app.removeWatchedPage(a, pageId(1));
    expect((await w.app.addWatchedPage(a, pageId(21))).pages).toEqual(Array.from({ length: 20 }, (_, i) => pageId(i + 2)));
  });

  it('never shows or sweeps more than 20, even if more were stored', async () => {
    const w = setup();
    const a = await install(w, WS_A, TOKEN_A);
    for (let n = 1; n <= 19; n += 1) await w.app.addWatchedPage(a, pageId(n));
    // Two adds that both saw 19.
    await w.config.forOrg(a).set(`watch:notion:${pageId(20)}`, 'x');
    await w.config.forOrg(a).set(`watch:notion:${pageId(21)}`, 'x');
    expect((await w.app.listWatchedPages(a)).pages).toEqual(Array.from({ length: 20 }, (_, i) => pageId(i + 1)));
  });
});

describe('the sweep reads the watched pages of connected orgs, within a budget', () => {
  /** Orgs `1..count`, each connected (workspace and token of its own) and watching `pages(n)` pages that each hold a recording block. */
  async function orgs(count: number, pages: (n: number) => number, overrides: Partial<AppConfig> = {}) {
    const w = setup({ maxLiveMeetingsPerOrg: 1000, ...overrides });
    const list: Array<{ orgId: string; notion: FakeNotion; pages: string[] }> = [];
    for (let n = 1; n <= count; n += 1) {
      const token = `ntn_ORG-${n}`;
      const orgId = await install(w, `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`, token);
      const notion = w.workspace(token);
      const watched = Array.from({ length: pages(n) }, (_, i) => pageId(n * 100 + i + 1));
      for (const page of watched) {
        await w.app.addWatchedPage(orgId, page);
        record(notion, page, page.replace(/^0/, 'b'));
      }
      list.push({ orgId, notion, pages: watched });
    }
    // The sweep serves the orgs in the order of their ids.
    list.sort((x, y) => x.orgId.localeCompare(y.orgId));
    w.log.entries.length = 0;
    w.scheduler.drain();
    /** The pages one sweep read, per org (in the fixture's order), and how many meetings it created. */
    const sweep = async (): Promise<{ read: string[][]; created: number }> => {
      const spies = list.map((org) => vi.spyOn(org.notion, 'findMeetingBlocks'));
      const created = await w.app.sweep();
      const read = spies.map((spy) => spy.mock.calls.map(([page]) => page as string));
      for (const spy of spies) spy.mockRestore();
      return { read, created: created.length };
    };
    return { ...w, list, sweep };
  }
  const counts = (read: string[][]): number[] => read.map((pages) => pages.length);

  it('has the documented budget', () => {
    expect({ SWEEP_WATCH_READS, SWEEP_WATCH_READS_PER_ORG, SWEEP_WATCH_ORGS }).toEqual({ SWEEP_WATCH_READS: 16, SWEEP_WATCH_READS_PER_ORG: 4, SWEEP_WATCH_ORGS: 16 });
  });

  it("reads an org's watched pages with that org's connection and creates the meetings in that org; the workspace-wide query is the default org's alone", async () => {
    const w = await orgs(2, () => 2);
    record(w.notion, PAGE, BLOCK);
    const { read, created } = await w.sweep();
    expect(read).toEqual(w.list.map((org) => org.pages));
    expect(created).toBe(5);
    for (const org of w.list) {
      expect(w.calls(org.notion)).toEqual({ findMeetingBlocks: 2, postBoardLink: 2 });
      expect((await w.meetings.listMeetings(org.orgId, 10)).meetings.map((meeting) => (meeting.source as { pageId: string }).pageId).sort()).toEqual(org.pages);
    }
    // The default org: the query, as before; no page of it is read one by one.
    expect(w.calls(w.notion)).toEqual({ listRecentMeetingBlocks: 1, postBoardLink: 1 });
    expect((await w.meetings.listMeetings(DEFAULT_ORG_ID, 10)).meetings).toHaveLength(1);
    // Every block has its board: the next sweep creates nothing.
    expect((await w.sweep()).created).toBe(0);
  });

  it('reads at most 4 pages of one org per sweep, and goes on where it stopped, round and round', async () => {
    const w = await orgs(1, () => 6);
    const { pages } = w.list[0] as (typeof w.list)[number];
    expect((await w.sweep()).read).toEqual([pages.slice(0, 4)]);
    expect((await w.sweep()).read).toEqual([[pages[4], pages[5], pages[0], pages[1]]]);
    expect((await w.sweep()).read).toEqual([pages.slice(2, 6)]);
    expect((await w.sweep()).read).toEqual([pages.slice(0, 4)]);
  });

  it('reads each page of an org with fewer than 4 once per sweep, not twice', async () => {
    const w = await orgs(3, (n) => n);
    const expected = w.list.map((org) => org.pages);
    expect((await w.sweep()).read).toEqual(expected);
    expect((await w.sweep()).read).toEqual(expected);
    // Exactly as many as the budget of one org: all four, once.
    const four = await orgs(1, () => 4);
    expect(counts((await four.sweep()).read)).toEqual([4]);
    expect(counts((await four.sweep()).read)).toEqual([4]);
  });

  it('reads at most 16 pages per sweep in all, and starts the next sweep with the org after the last one served', async () => {
    const w = await orgs(6, () => 20);
    expect(counts((await w.sweep()).read)).toEqual([4, 4, 4, 4, 0, 0]);
    expect(counts((await w.sweep()).read)).toEqual([4, 4, 0, 0, 4, 4]);
    expect(counts((await w.sweep()).read)).toEqual([0, 0, 4, 4, 4, 4]);
    expect(counts((await w.sweep()).read)).toEqual([4, 4, 4, 4, 0, 0]);
  });

  it('gives an org the rest of the budget when less than its share is left', async () => {
    const w = await orgs(6, (n) => (n === 6 ? 20 : 3));
    // The fixture's order is by org id: find where the org with 20 pages stands, and what precedes it.
    const big = w.list.findIndex((org) => org.pages.length === 20);
    const first = counts((await w.sweep()).read);
    expect(first.reduce((sum, n) => sum + n, 0)).toBe(big === 5 ? 16 : 16);
    expect(first[big]).toBe(big === 5 ? 1 : 4);
  });

  it('never reads more pages in one sweep than the budget, also when the shares do not add up to it', async () => {
    // Five orgs take 3 each (15); one page is left of the 16 for the sixth.
    const w = await orgs(6, () => 3);
    expect(counts((await w.sweep()).read)).toEqual([3, 3, 3, 3, 3, 1]);
  });

  it('remembers where it stopped under the documented keys', async () => {
    const w = await orgs(2, () => 6);
    await w.sweep();
    expect(await w.config.get('sweep.notion.orgCursor')).toBe('0');
    for (const org of w.list) expect(await w.config.forOrg(org.orgId).get('notion.watchCursor')).toBe('4');
  });

  it('serves every org equally often, however many pages the others watch', async () => {
    const w = await orgs(5, (n) => (n === 1 ? 20 : 1));
    const total = [0, 0, 0, 0, 0];
    for (let run = 0; run < 10; run += 1) {
      const read = counts((await w.sweep()).read);
      read.forEach((n, i) => (total[i] = (total[i] as number) + n));
      // 8 pages are wanted per sweep, 16 are allowed: nobody waits.
      expect(read.reduce((sum, n) => sum + n, 0)).toBe(8);
    }
    expect(total.sort((x, y) => x - y)).toEqual([10, 10, 10, 10, 40]);
  });

  it('serves 17 orgs in turn when one sweep cannot serve them all', async () => {
    const w = await orgs(17, () => 1);
    const first = counts((await w.sweep()).read);
    expect(first).toEqual([...Array.from({ length: 16 }, () => 1), 0]);
    const second = counts((await w.sweep()).read);
    expect(second).toEqual([...Array.from({ length: 15 }, () => 1), 0, 1]);
  });

  it('gives at most 16 orgs a turn per sweep, even when they have nothing to read', async () => {
    const w = await orgs(17, () => 1);
    // All but the last org stopped watching their page (they stay on the sweep's list).
    for (const org of w.list.slice(0, 16)) await w.app.removeWatchedPage(org.orgId, org.pages[0] as string);
    expect(counts((await w.sweep()).read)).toEqual(Array.from({ length: 17 }, () => 0));
    expect(counts((await w.sweep()).read)).toEqual([...Array.from({ length: 16 }, () => 0), 1]);
  });

  it('ends the turn of an org at a page that cannot be read, logs it without the page, and serves the others; the next turn starts after that page', async () => {
    const w = await orgs(2, () => 3);
    const [bad, good] = w.list as [(typeof w.list)[number], (typeof w.list)[number]];
    const original = bad.notion.findMeetingBlocks.bind(bad.notion);
    bad.notion.findMeetingBlocks = async (page, hints) => {
      if (page === bad.pages[1]) throw Object.assign(new Error(`cannot read ${page}`), { name: 'NotionHttpError' });
      return original(page, hints);
    };
    const first = await w.sweep();
    expect(first.read).toEqual([[bad.pages[0], bad.pages[1]], good.pages]);
    expect(first.created).toBe(4);
    expect(w.log.entries.filter((entry) => entry.level !== 'info')).toEqual([{ level: 'warn', message: 'reading a watched page failed', data: { orgId: bad.orgId, error: 'NotionHttpError' } }]);
    // The page after the unreadable one is not held up by it.
    const second = await w.sweep();
    expect(second.read).toEqual([[bad.pages[2], bad.pages[0], bad.pages[1]], good.pages]);
    expect(second.created).toBe(1);
  });

  it('spends none of the budget on an org whose connection is gone, and nothing of another connection', async () => {
    const w = await orgs(5, () => 4);
    const [gone, ...rest] = w.list as [(typeof w.list)[number], ...typeof w.list];
    await w.app.removeConnection(gone.orgId, 'notion');
    expect(counts((await w.sweep()).read)).toEqual([0, 4, 4, 4, 4]);
    expect(w.log.entries.filter((entry) => entry.level === 'warn')).toEqual([{ level: 'warn', message: 'reading a watched page failed', data: { orgId: gone.orgId, error: 'OrgNotConnectedError' } }]);
    expect(w.calls(gone.notion)).toEqual({});
    expect(w.calls(w.notion)).toEqual({ listRecentMeetingBlocks: 1 });
    for (const org of rest) expect((await w.meetings.listMeetings(org.orgId, 10)).meetings).toHaveLength(4);
  });

  it("serves the orgs before the default org's query, whose failure fails the sweep as it always did", async () => {
    const w = await orgs(2, () => 1);
    w.notion.failures.listRecentMeetingBlocks = new Error('permission_denied');
    expect(await failure(w.app.sweep())).toEqual(new Error('permission_denied'));
    for (const org of w.list) expect((await w.meetings.listMeetings(org.orgId, 10)).meetings).toHaveLength(1);
  });

  it('does nothing for orgs when no org watches a page: the sweep is the one of a deployment without orgs', async () => {
    const w = setup();
    const a = await install(w, WS_A, TOKEN_A);
    record(w.workspace(TOKEN_A));
    record(w.notion);
    const before = await keys(w);
    expect(await w.app.sweep()).toHaveLength(1);
    expect(w.calls(w.workspace(TOKEN_A))).toEqual({});
    expect(w.calls(w.notion)).toEqual({ listRecentMeetingBlocks: 1, postBoardLink: 1 });
    expect(await keys(w)).toEqual(before);
    expect(await keys(w, a)).toEqual(['notion.workspaceId']);
  });

  it('leaves an org that watches nothing any more alone', async () => {
    const w = await orgs(1, () => 1);
    const [org] = w.list as [(typeof w.list)[number]];
    await w.app.removeWatchedPage(org.orgId, org.pages[0] as string);
    expect(counts((await w.sweep()).read)).toEqual([0]);
    expect(await keys(w, org.orgId)).toEqual(['notion.workspaceId']);
    expect(w.calls(org.notion)).toEqual({});
  });

  it('sweeps an org whose list shrank below where its last turn stopped', async () => {
    const w = await orgs(1, () => 6);
    const [org] = w.list as [(typeof w.list)[number]];
    await w.sweep();
    for (const page of org.pages.slice(1)) await w.app.removeWatchedPage(org.orgId, page);
    expect((await w.sweep()).read).toEqual([[org.pages[0]]]);
  });

  it('carries on among the orgs after some of them left the list', async () => {
    const w = await orgs(6, () => 20);
    await w.sweep();
    await w.sweep();
    for (const org of w.list.slice(1)) await w.app.disconnectNotion(org.orgId);
    expect(counts((await w.sweep()).read)).toEqual([4, 0, 0, 0, 0, 0]);
  });
});

describe('the cap on live boards is per org', () => {
  async function capped(cap: number) {
    const w = setup({ maxLiveMeetingsPerOrg: cap });
    const a = await install(w, WS_A, TOKEN_A);
    const b = await install(w, WS_B, TOKEN_B);
    const path = await connectionWebhook(w);
    w.log.entries.length = 0;
    let n = 0;
    /** One more recording page in the workspace, and Notion's event for it. */
    const meet = async (notion: FakeNotion, workspaceId: string | undefined): Promise<string> => {
      const page = pageId((n += 1));
      record(notion, page, page.replace(/^0/, 'b'));
      await deliver(w, path, workspaceId, page);
      return page;
    };
    return { ...w, a, b, path, meet, na: w.workspace(TOKEN_A), nb: w.workspace(TOKEN_B) };
  }

  it('counts no board whose meeting is gone, though it is still listed as live', async () => {
    const w = await capped(2);
    await w.meet(w.na, WS_A);
    const live = w.meetings.listLiveMeetingIds.bind(w.meetings);
    vi.spyOn(w.meetings, 'listLiveMeetingIds').mockImplementation(async () => [...(await live()), 'gone-meeting']);
    await w.meet(w.na, WS_A);
    expect((await w.meetings.listMeetings(w.a, 10)).meetings).toHaveLength(2);
  });

  it('gives an org at its cap no further board, without a call to Notion for it, while another org still gets its boards', async () => {
    const w = await capped(2);
    await w.meet(w.na, WS_A);
    await w.meet(w.na, WS_A);
    expect(w.calls(w.na)).toEqual({ findMeetingBlocks: 2, postBoardLink: 2 });
    const refused = await w.meet(w.na, WS_A);
    // The page was read (that is how the block was found), nothing was written, no meeting made, no tick queued.
    expect(w.calls(w.na)).toEqual({ findMeetingBlocks: 3, postBoardLink: 2 });
    expect((await w.meetings.listMeetings(w.a, 10)).meetings).toHaveLength(2);
    expect(w.log.entries.filter((entry) => entry.level === 'warn')).toEqual([
      { level: 'warn', message: 'too many live boards of the org: this meeting gets none for now', data: { orgId: w.a } },
    ]);
    // A at its cap does not keep B from its boards.
    await w.meet(w.nb, WS_B);
    await w.meet(w.nb, WS_B);
    expect((await w.meetings.listMeetings(w.b, 10)).meetings).toHaveLength(2);
    await w.meet(w.nb, WS_B);
    expect((await w.meetings.listMeetings(w.b, 10)).meetings).toHaveLength(2);

    // Once one of A's boards ended, the meeting that was refused gets its board with the next event.
    const [first] = (await w.meetings.listMeetings(w.a, 10)).meetings;
    await w.meetings.commit({ ...(first as NonNullable<typeof first>), status: 'ended', writeCount: (first?.writeCount as number) + 1 }, first?.writeCount as number, []);
    expect(await deliver(w, w.path, WS_A, refused)).toBe('page_changed');
    expect((await w.meetings.listMeetings(w.a, 10)).meetings).toHaveLength(3);
  });

  it("counts only the org's own live boards: B's do not use up A's cap", async () => {
    const w = await capped(1);
    await w.meet(w.nb, WS_B);
    await w.meet(w.na, WS_A);
    expect(await liveOf(w)).toHaveLength(2);
    expect(w.log.entries.filter((entry) => entry.level === 'warn')).toEqual([]);
  });

  it('does not cap the default org', async () => {
    const w = setup({ maxLiveMeetingsPerOrg: 1 });
    const path = await webhook(w);
    for (const n of [1, 2, 3]) {
      record(w.notion, pageId(n), pageId(n).replace(/^0/, 'b'));
      await deliver(w, path, WS_OWN, pageId(n));
    }
    expect((await w.meetings.listMeetings(DEFAULT_ORG_ID, 10)).meetings).toHaveLength(3);
    expect(w.log.entries.filter((entry) => entry.level === 'warn')).toEqual([]);
  });

  it('holds for boards the sweep would make as well', async () => {
    const w = await capped(1);
    for (const n of [1, 2]) {
      record(w.na, pageId(n), pageId(n).replace(/^0/, 'b'));
      await w.app.addWatchedPage(w.a, pageId(n));
    }
    expect(await w.app.sweep()).toHaveLength(1);
    expect((await w.meetings.listMeetings(w.a, 10)).meetings).toHaveLength(1);
    expect(w.calls(w.na)).toEqual({ findMeetingBlocks: 2, postBoardLink: 1 });
  });
});

describe('disconnecting a workspace', () => {
  async function connected() {
    const w = setup();
    const a = await install(w, WS_A, TOKEN_A, { refreshToken: 'nrt_A' });
    const b = await install(w, WS_B, TOKEN_B, { refreshToken: 'nrt_B' });
    await w.app.addWatchedPage(a, pageId(1));
    await w.app.addWatchedPage(a, pageId(2));
    await w.app.addWatchedPage(b, pageId(3));
    const path = await connectionWebhook(w);
    const na = w.workspace(TOKEN_A);
    const nb = w.workspace(TOKEN_B);
    record(na);
    record(nb);
    return { ...w, a, b, path, na, nb };
  }

  it("removes the mapping, the watched pages and both tokens of the org, and nothing of another org's", async () => {
    const w = await connected();
    // The connection is in use when it is ended.
    expect(await w.orgConnections.notionFor(w.a)).toBe(w.na);
    w.log.entries.length = 0;
    await w.app.disconnectNotion(w.a);
    expect(await w.config.get(`orgmap:notion:${WS_A}`)).toBeUndefined();
    expect(await w.config.get(`watchers:notion:${w.a}`)).toBeUndefined();
    expect(await keys(w, w.a)).toEqual([]);
    expect(await w.orgTokens.get(w.a, 'notion')).toBeUndefined();
    expect(await w.orgTokens.get(w.a, 'notion-refresh')).toBeUndefined();
    expect(await w.orgConnections.notionFor(w.a)).toBeUndefined();
    expect(w.log.entries).toEqual([{ level: 'info', message: 'notion workspace disconnected', data: { orgId: w.a } }]);
    // B is as it was.
    expect(await w.config.get(`orgmap:notion:${WS_B}`)).toBe(w.b);
    expect(await w.config.get(`watchers:notion:${w.b}`)).toBeDefined();
    expect(await w.app.listWatchedPages(w.b)).toEqual({ pages: [pageId(3)] });
    expect(await w.orgTokens.get(w.b, 'notion')).toBe(TOKEN_B);
    expect(await w.orgTokens.get(w.b, 'notion-refresh')).toBe('nrt_B');
    expect(await w.orgConnections.notionFor(w.b)).toBe(w.nb);
    // Again: nothing to do, nothing wrong.
    await w.app.disconnectNotion(w.a);
    await w.app.disconnectNotion('never-connected');
    expect(await w.config.get(`orgmap:notion:${WS_B}`)).toBe(w.b);
  });

  it("makes the workspace's events nobody's, and the sweep pass it by: no call to its Notion any more", async () => {
    const w = await connected();
    await w.app.disconnectNotion(w.a);
    expect(await deliver(w, w.path, WS_A)).toBe('ignore');
    await w.app.sweep();
    expect(w.calls(w.na)).toEqual({});
    expect(await w.meetings.listLiveMeetingIds()).toHaveLength(0);
    // B is still served: its event, and its watched page in the sweep.
    expect(await deliver(w, w.path, WS_B)).toBe('page_changed');
    expect(w.calls(w.nb)).toEqual({ findMeetingBlocks: 2, postBoardLink: 1 });
  });

  it("leaves the org's live meeting without its source: the tick logs it, borrows no connection, and the meeting ends like any whose source is unreachable", async () => {
    const w = await connected();
    await deliver(w, w.path, WS_A);
    const [meetingId] = (await w.meetings.listLiveMeetingIds()) as [string];
    w.na.appendTranscript(BLOCK, 'A line nobody may read any more', 'Ann');
    await w.app.disconnectNotion(w.a);
    const before = w.calls(w.na);
    w.log.entries.length = 0;
    await w.app.tick(meetingId, 0);
    expect(w.log.entries.filter((entry) => entry.level === 'warn')).toEqual([
      { level: 'warn', message: 'fetching the transcript failed', data: { meetingId, orgId: w.a, error: 'OrgNotConnectedError' } },
    ]);
    expect(w.calls(w.na)).toEqual(before);
    expect(w.calls(w.nb)).toEqual({});
    expect(w.calls(w.notion)).toEqual({});
    expect(await w.meetings.listSegments(meetingId)).toEqual([]);
    expect((await w.meetings.getMeeting(meetingId))?.status).toBe('live');
    // Nothing arrives any more: the meeting times out.
    w.clock.advance(w.appConfig.lifecycle.maxDurationSeconds + 1);
    await w.app.tick(meetingId, 1);
    expect((await w.meetings.getMeeting(meetingId))?.status).toBe('ended');
    expect(w.calls(w.na)).toEqual(before);
  });

  it('makes the workspace a NEW org when it is connected again', async () => {
    const w = await connected();
    await w.app.disconnectNotion(w.a);
    const again = await install(w, WS_A, 'ntn_A-AGAIN');
    expect(again).not.toBe(w.a);
    expect(isOrgId(again)).toBe(true);
    expect(await w.config.get(`orgmap:notion:${WS_A}`)).toBe(again);
    expect(await w.orgTokens.get(w.a, 'notion')).toBeUndefined();
    expect(await w.app.listWatchedPages(again)).toEqual({ pages: [] });
  });

  it('never removes the mapping of a workspace that is another org\'s by now', async () => {
    const w = await connected();
    // B's record names A's workspace (it cannot, through any use case: this is what a half-finished repair might leave).
    await w.config.forOrg(w.b).set('notion.workspaceId', WS_A);
    await w.app.disconnectNotion(w.b);
    expect(await w.config.get(`orgmap:notion:${WS_A}`)).toBe(w.a);
    expect(await deliver(w, w.path, WS_A)).toBe('page_changed');
    expect(await liveOf(w)).toEqual([{ orgId: w.a, blockId: BLOCK }]);
  });
});
