/**
 * Organisations, second stage, through the app's public surface: whatever is read from or written to
 * Notion or Slack for a meeting goes through the connection of the meeting's org, and through no other.
 *
 * The fixture is three workspaces of each kind that look the same from outside (the same block id, the
 * same huddle, the same callout id exist in each): those of org `acme`, of org `beta` and of the default
 * org. So a call that went to the wrong one would succeed there, and show.
 */
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startEngine, type TestEngine } from '../adapters/dynalite.test.helper.js';
import { FakeKms } from '../adapters/kms.test.helper.js';
import { KmsOrgTokenStore } from '../adapters/org-tokens.js';
import { hashKey } from '../core/auth.js';
import { meeting as fixtureMeeting } from '../core/fixture.test.helper.js';
import type { SlackHuddleRef } from '../core/ports.js';
import type { Meeting, MeetingSource } from '../core/types.js';
import { createMemoryWorld, memoryOrgConnections } from '../local/memory.js';
import type { FakeNotion } from '../local/memory.js';
import type { SlackSimulator } from '../local/slack-sim.js';
import { createApp, MAX_CONNECTION_TOKEN_LENGTH } from './app.js';
import { defaultConfig } from './config.js';
import type { AppConfig } from './config.js';
import { AppError } from './errors.js';

/** The user of an org whose connection is meant, where a test is not about users. */
const U = 'user-1';

const ADMIN = 'admin-secret-0123456789-0123456789';
const KEY = 'the-edit-key';
const PAGE = 'page-1';
const BLOCK = 'blk';
const TOKENS = {
  acme: { notion: 'ntn_ACME-notion-token-1111', slack: 'xoxb-ACME-slack-token-2222' },
  beta: { notion: 'ntn_BETA-notion-token-3333', slack: 'xoxb-BETA-slack-token-4444' },
} as const;
const ORGS = ['acme', 'beta', 'default'] as const;
type Org = (typeof ORGS)[number];
const NOTION_METHODS = ['listRecentMeetingBlocks', 'findMeetingBlocks', 'fetchTranscript', 'postBoardLink', 'updateBoardLink', 'removeBoardLink'] as const;

async function setup(overrides: Partial<AppConfig> = {}) {
  const world = createMemoryWorld();
  const config = defaultConfig({
    publicBaseUrl: 'https://board.example',
    adminKey: ADMIN,
    summarize: { ...defaultConfig().summarize, minChars: 1, maxWaitSeconds: 0 },
    ...overrides,
  });
  const app = createApp(world, config);
  for (const org of ['acme', 'beta'] as const) {
    await app.storeConnection(org, U, 'notion', TOKENS[org].notion);
    await app.storeConnection(org, U, 'slack', TOKENS[org].slack);
  }
  const notion: Record<Org, FakeNotion> = {
    acme: world.workspaces.notion(TOKENS.acme.notion),
    beta: world.workspaces.notion(TOKENS.beta.notion),
    default: world.notion,
  };
  const slack: Record<Org, SlackSimulator> = {
    acme: world.workspaces.slack(TOKENS.acme.slack),
    beta: world.workspaces.slack(TOKENS.beta.slack),
    default: world.slackSim,
  };
  // Every Notion workspace has the block and a callout of the same ids; every call to each is counted.
  const notionCalls = {} as Record<Org, Record<(typeof NOTION_METHODS)[number], number>>;
  for (const org of ORGS) {
    notion[org].addMeetingBlock({ pageId: PAGE, blockId: BLOCK, title: `${org} sync` });
    notion[org].appendTranscript(BLOCK, `${org}-notion-line`, 'Ann');
    await notion[org].postBoardLink(PAGE, BLOCK, `https://old.example/${org}`);
    const counts = (notionCalls[org] = Object.fromEntries(NOTION_METHODS.map((method) => [method, 0])) as (typeof notionCalls)[Org]);
    for (const method of NOTION_METHODS) {
      const original = (notion[org][method] as (...args: unknown[]) => unknown).bind(notion[org]);
      (notion[org] as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
        counts[method] += 1;
        return original(...args);
      };
    }
  }
  // Every Slack workspace has the same huddle (same channel, same timestamp), with a line of its own.
  const refs = ORGS.map((org) => {
    const ref = slack[org].startHuddle();
    slack[org].say(ref, `${org}-slack-line`, 'Bob');
    return ref;
  });
  const [huddle] = refs as [SlackHuddleRef, SlackHuddleRef, SlackHuddleRef];
  for (const ref of refs) expect(ref).toEqual(huddle);
  return { ...world, appConfig: config, app, nw: notion, sw: slack, notionCalls, huddle };
}
type World = Awaited<ReturnType<typeof setup>>;

/** A live meeting of `orgId`, stored directly (no route creates one for another org yet). */
async function storeMeeting(w: World, orgId: string, source: MeetingSource, over: Partial<Meeting> = {}): Promise<Meeting> {
  const now = w.clock.now();
  const meeting: Meeting = {
    ...fixtureMeeting,
    id: `${orgId}-${source.type}`,
    orgId,
    // Read and written with the connection of this user of the org (the default org's is the deployment's own).
    connectionUserId: U,
    title: '',
    status: 'live',
    source,
    editKeyHash: hashKey(KEY),
    summary: '',
    nextUp: '',
    calloutBlockIds: [],
    revision: 0,
    writeCount: 0,
    summarizedSeq: 0,
    lastSeq: 0,
    itemCounter: 0,
    llmCalls: 0,
    summaryLocked: false,
    createdAt: now,
    updatedAt: now,
    lastTranscriptAt: now,
    lastSummarizedAt: '',
    endedAt: '',
    ...over,
  };
  expect(await w.meetings.createMeeting(meeting, undefined)).toBe(true);
  return meeting;
}
const notionSource: MeetingSource = { type: 'notion', pageId: PAGE, blockId: BLOCK };
const slackSource = (w: World): MeetingSource => ({ type: 'slack', teamId: 'T0ANY', ...w.huddle });

const texts = async (w: World, meetingId: string): Promise<string[]> => (await w.meetings.listSegments(meetingId)).map((segment) => segment.text);
/** The tokens the requests to a Slack workspace were made with (the simulator answers only its own). */
const bearers = (sim: SlackSimulator): string[] => [...new Set(sim.requests.map((request) => request.headers.Authorization ?? ''))];
const warnings = (w: World): Array<Record<string, unknown>> => w.log.entries.filter((entry) => entry.level === 'warn').map((entry) => ({ message: entry.message, ...entry.data }));
const totalCalls = (w: World, org: Org): number => Object.values(w.notionCalls[org]).reduce((sum, n) => sum + n, 0);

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

describe("a meeting's transcript is read through the connection of its org", () => {
  it("Notion: each org's meeting gets the lines of its own workspace, read with its own gateway, once", async () => {
    const w = await setup();
    const acme = await storeMeeting(w, 'acme', notionSource);
    await w.app.tick(acme.id, 0);
    expect(await texts(w, acme.id)).toEqual(['acme-notion-line']);
    expect(w.notionCalls.acme).toMatchObject({ fetchTranscript: 1 });
    expect(totalCalls(w, 'acme')).toBe(1);
    expect(totalCalls(w, 'beta')).toBe(0);
    expect(totalCalls(w, 'default')).toBe(0);

    const beta = await storeMeeting(w, 'beta', notionSource);
    const own = await storeMeeting(w, 'default', notionSource);
    await w.app.tick(beta.id, 0);
    await w.app.tick(own.id, 0);
    expect(await texts(w, beta.id)).toEqual(['beta-notion-line']);
    expect(await texts(w, own.id)).toEqual(['default-notion-line']);
    expect(await texts(w, acme.id)).toEqual(['acme-notion-line']);
    for (const org of ORGS) expect(totalCalls(w, org), org).toBe(1);
  });

  it("Slack: each org's meeting gets the lines of its own workspace, asked for with its own token only", async () => {
    const w = await setup();
    const acme = await storeMeeting(w, 'acme', slackSource(w));
    await w.app.tick(acme.id, 0);
    expect(await texts(w, acme.id)).toEqual(['acme-slack-line']);
    expect(bearers(w.sw.acme)).toEqual([`Bearer ${TOKENS.acme.slack}`]);
    expect(w.sw.beta.requests).toEqual([]);
    expect(w.sw.default.requests).toEqual([]);

    const beta = await storeMeeting(w, 'beta', slackSource(w));
    const own = await storeMeeting(w, 'default', slackSource(w));
    const before = w.sw.acme.requests.length;
    await w.app.tick(beta.id, 0);
    await w.app.tick(own.id, 0);
    expect(await texts(w, beta.id)).toEqual(['beta-slack-line']);
    expect(await texts(w, own.id)).toEqual(['default-slack-line']);
    expect(bearers(w.sw.beta)).toEqual([`Bearer ${TOKENS.beta.slack}`]);
    expect(bearers(w.sw.default)).toEqual([`Bearer ${w.slackSim.botToken}`]);
    expect(w.sw.acme.requests).toHaveLength(before);
  });
});

describe("a meeting's board link is written through the connection of its org", () => {
  it('Notion: a rotation rewrites the callout in the workspace of the org, and leaves the same callout of the others alone', async () => {
    const w = await setup();
    const acme = await storeMeeting(w, 'acme', notionSource, { calloutBlockIds: ['callout-1'] });
    const { url } = await w.app.rotateKeys(acme.id, ADMIN);
    expect(w.nw.acme.boardLinks.map((link) => link.url)).toEqual([url]);
    expect(w.nw.beta.boardLinks.map((link) => link.url)).toEqual(['https://old.example/beta']);
    expect(w.nw.default.boardLinks.map((link) => link.url)).toEqual(['https://old.example/default']);
    expect(w.notionCalls.acme).toMatchObject({ updateBoardLink: 1 });
    expect(totalCalls(w, 'acme')).toBe(1);
    expect(totalCalls(w, 'beta') + totalCalls(w, 'default')).toBe(0);
    expect(warnings(w)).toEqual([]);
  });

  it('Slack: a rotation rewrites the reply in the workspace of the org, with its token, and no other reply', async () => {
    const w = await setup();
    const replyTs = {} as Record<Org, string>;
    for (const org of ORGS) {
      const gateway = org === 'default' ? w.slack : w.workspaces.slackGateway(TOKENS[org].slack);
      replyTs[org] = await gateway.postBoardLink(w.huddle, `https://old.example/${org}`);
    }
    expect(new Set(Object.values(replyTs)).size).toBe(1);
    const sent = Object.fromEntries(ORGS.map((org) => [org, w.sw[org].requests.length]));
    const beta = await storeMeeting(w, 'beta', slackSource(w), { calloutBlockIds: [replyTs.beta] });
    const { url } = await w.app.rotateKeys(beta.id, ADMIN);
    expect(w.sw.beta.replies.map((reply) => reply.text)).toEqual([expect.stringContaining(url)]);
    expect(w.sw.acme.replies.map((reply) => reply.text)).toEqual([expect.stringContaining('https://old.example/acme')]);
    expect(w.sw.default.replies.map((reply) => reply.text)).toEqual([expect.stringContaining('https://old.example/default')]);
    expect(w.sw.beta.requests.slice(sent.beta).map((request) => [request.method, request.headers.Authorization])).toEqual([['chat.update', `Bearer ${TOKENS.beta.slack}`]]);
    expect(w.sw.acme.requests).toHaveLength(sent.acme as number);
    expect(w.sw.default.requests).toHaveLength(sent.default as number);
    expect(warnings(w)).toEqual([]);
  });

  it('Slack: a link that is owed and was never posted is posted into the huddle of the org, by the tick', async () => {
    const w = await setup();
    const acme = await storeMeeting(w, 'acme', slackSource(w), { linkPendingSince: w.clock.now() });
    await w.app.tick(acme.id, 0);
    expect(w.sw.acme.replies).toHaveLength(1);
    expect(w.sw.acme.replies[0]?.text).toContain(`https://board.example/#/m/${acme.id}/`);
    expect((await w.meetings.getMeeting(acme.id))?.calloutBlockIds).toEqual([w.sw.acme.replies[0]?.ts]);
    expect(bearers(w.sw.acme)).toEqual([`Bearer ${TOKENS.acme.slack}`]);
    expect(w.sw.beta.replies).toEqual([]);
    expect(w.sw.default.replies).toEqual([]);
    expect(w.sw.beta.requests).toEqual([]);
    expect(w.sw.default.requests).toEqual([]);
  });

  it('Notion: deleting the meeting removes the callout from the workspace of the org only', async () => {
    const w = await setup();
    const beta = await storeMeeting(w, 'beta', notionSource, { calloutBlockIds: ['callout-1'] });
    await w.app.deleteMeeting(beta.id, ADMIN);
    expect(w.nw.beta.boardLinks).toEqual([]);
    expect(w.nw.acme.boardLinks).toHaveLength(1);
    expect(w.nw.default.boardLinks).toHaveLength(1);
    expect(w.notionCalls.beta).toMatchObject({ removeBoardLink: 1 });
    expect(totalCalls(w, 'beta')).toBe(1);
    expect(totalCalls(w, 'acme') + totalCalls(w, 'default')).toBe(0);
    expect(warnings(w)).toEqual([]);
  });

  it('Slack: deleting the meeting removes the reply from the workspace of the org only', async () => {
    const w = await setup();
    const replyTs = await w.workspaces.slackGateway(TOKENS.acme.slack).postBoardLink(w.huddle, 'https://old.example/acme');
    await w.workspaces.slackGateway(TOKENS.beta.slack).postBoardLink(w.huddle, 'https://old.example/beta');
    await w.slack.postBoardLink(w.huddle, 'https://old.example/default');
    const acme = await storeMeeting(w, 'acme', slackSource(w), { calloutBlockIds: [replyTs] });
    await w.app.deleteMeeting(acme.id, ADMIN);
    expect(w.sw.acme.replies).toEqual([]);
    expect(w.sw.beta.replies).toHaveLength(1);
    expect(w.sw.default.replies).toHaveLength(1);
    expect(w.sw.acme.requests.at(-1)).toMatchObject({ method: 'chat.delete', headers: { Authorization: `Bearer ${TOKENS.acme.slack}` } });
    expect(warnings(w)).toEqual([]);
  });
});

describe('detection still acts for the default org, with the connection of the default org', () => {
  it('finds a block that is in the default workspace, and none that is only in the workspace of another org', async () => {
    const w = await setup();
    w.nw.acme.addMeetingBlock({ pageId: 'acme-page', blockId: 'acme-only' });
    expect(await w.app.detectPage('acme-page')).toEqual([]);
    expect(await w.app.sweep()).toHaveLength(1);
    await expectAppError(w.app.createMeetingManually(ADMIN, { notionPage: 'acme-page' }), 'invalid');
    const [id] = await w.meetings.listLiveMeetingIds();
    expect(await w.meetings.getMeeting(id as string)).toMatchObject({ orgId: 'default', source: { blockId: BLOCK } });
    // The link went into the default workspace; nothing was asked of the others.
    expect(w.nw.default.boardLinks).toHaveLength(2);
    expect(w.notionCalls.default).toEqual({ listRecentMeetingBlocks: 1, findMeetingBlocks: 1, fetchTranscript: 0, postBoardLink: 1, updateBoardLink: 0, removeBoardLink: 0 });
    expect(totalCalls(w, 'acme') + totalCalls(w, 'beta')).toBe(0);
  });
});

describe('an org without a connection borrows none', () => {
  it('Notion: its meeting reads nothing, rewrites nothing and removes nothing anywhere; each failure is a warning that names the kind only', async () => {
    const w = await setup();
    const m = await storeMeeting(w, 'gamma', notionSource, { calloutBlockIds: ['callout-1'] });
    await w.app.tick(m.id, 0);
    expect(await texts(w, m.id)).toEqual([]);
    expect(w.summarizer.inputs).toEqual([]);
    const { url } = await w.app.rotateKeys(m.id, ADMIN);
    expect(url).toContain(`/#/m/${m.id}/`);
    // The key was rotated all the same; the link is owed.
    expect((await w.meetings.getMeeting(m.id))?.linkPendingSince).not.toBe('');
    await w.app.deleteMeeting(m.id, ADMIN);
    expect(await w.meetings.getMeeting(m.id)).toBeUndefined();
    for (const org of ORGS) {
      expect(totalCalls(w, org), org).toBe(0);
      expect(w.nw[org].boardLinks.map((link) => link.url)).toEqual([`https://old.example/${org}`]);
    }
    expect(warnings(w)).toEqual([
      { message: 'fetching the transcript failed', meetingId: m.id, orgId: 'gamma', error: 'OrgNotConnectedError' },
      { message: 'rewriting the board link failed', meetingId: m.id, orgId: 'gamma', error: 'OrgNotConnectedError' },
      { message: 'removing the board link failed', meetingId: m.id, orgId: 'gamma', error: 'OrgNotConnectedError' },
    ]);
  });

  it('Slack: its meeting sends no request to any workspace, whether it reads, posts, rewrites or removes', async () => {
    const w = await setup();
    const owed = await storeMeeting(w, 'gamma', slackSource(w), { id: 'gamma-owed', linkPendingSince: w.clock.now() });
    const posted = await storeMeeting(w, 'gamma', slackSource(w), { id: 'gamma-posted', calloutBlockIds: ['1767225600.000009'] });
    await w.app.tick(owed.id, 0);
    await w.app.tick(posted.id, 0);
    await w.app.rotateKeys(posted.id, ADMIN);
    await w.app.deleteMeeting(posted.id, ADMIN);
    expect(await texts(w, owed.id)).toEqual([]);
    for (const org of ORGS) {
      expect(w.sw[org].requests, org).toEqual([]);
      expect(w.sw[org].replies, org).toEqual([]);
    }
    expect(warnings(w).map(({ message, error }) => [message, error])).toEqual([
      ['settling the board link failed', 'OrgNotConnectedError'],
      ['fetching the transcript failed', 'OrgNotConnectedError'],
      ['fetching the transcript failed', 'OrgNotConnectedError'],
      ['rewriting the board link failed', 'OrgNotConnectedError'],
      ['removing the board link failed', 'OrgNotConnectedError'],
    ]);
  });

  it('an org connected to one provider only uses neither its other connection nor that of anybody else for the other', async () => {
    const w = await setup();
    await w.app.removeConnection('acme', U, 'slack');
    await w.app.removeConnection('beta', U, 'notion');
    const acme = await storeMeeting(w, 'acme', slackSource(w));
    const beta = await storeMeeting(w, 'beta', notionSource);
    await w.app.tick(acme.id, 0);
    await w.app.tick(beta.id, 0);
    expect(await texts(w, acme.id)).toEqual([]);
    expect(await texts(w, beta.id)).toEqual([]);
    for (const org of ORGS) {
      expect(w.sw[org].requests, org).toEqual([]);
      expect(totalCalls(w, org), org).toBe(0);
    }
    expect(warnings(w).map(({ orgId, error }) => [orgId, error])).toEqual([
      ['acme', 'OrgNotConnectedError'],
      ['beta', 'OrgNotConnectedError'],
    ]);
  });

});

describe('storing and removing a connection', () => {
  it('a stored connection is used from the next call on, a replaced one at once, a removed one not at all', async () => {
    const w = await setup();
    const m = await storeMeeting(w, 'gamma', notionSource);
    await w.app.tick(m.id, 0);
    expect(await texts(w, m.id)).toEqual([]);

    await w.app.storeConnection('gamma', U, 'notion', 'ntn_GAMMA-first');
    const first = w.workspaces.notion('ntn_GAMMA-first');
    first.addMeetingBlock({ pageId: PAGE, blockId: BLOCK });
    first.appendTranscript(BLOCK, 'gamma-first-line', 'Ann');
    await w.app.tick(m.id, 1);
    expect(await texts(w, m.id)).toEqual(['gamma-first-line']);

    // Replaced within the time the first one is remembered: the app forgets it in this container.
    await w.app.storeConnection('gamma', U, 'notion', 'ntn_GAMMA-second');
    const second = w.workspaces.notion('ntn_GAMMA-second');
    second.addMeetingBlock({ pageId: PAGE, blockId: BLOCK });
    second.appendTranscript(BLOCK, 'gamma-second-line', 'Ann');
    first.appendTranscript(BLOCK, 'gamma-first-again', 'Ann');
    await w.app.tick(m.id, 2);
    expect(await texts(w, m.id)).toEqual(['gamma-first-line', 'gamma-second-line']);

    await w.app.removeConnection('gamma', U, 'notion');
    second.appendTranscript(BLOCK, 'gamma-second-again', 'Ann');
    await w.app.tick(m.id, 3);
    expect(await texts(w, m.id)).toEqual(['gamma-first-line', 'gamma-second-line']);
    expect(warnings(w).at(-1)).toMatchObject({ orgId: 'gamma', error: 'OrgNotConnectedError' });
    // Removing it again, or one that never was, is fine.
    await w.app.removeConnection('gamma', U, 'notion');
    await w.app.removeConnection('delta', U, 'slack');
  });

  it('in another container, a removed connection goes on being used for at most five minutes', async () => {
    const w = await setup();
    const m = await storeMeeting(w, 'acme', notionSource);
    // The other container has its own memory of connections, and the same stores.
    const other = createApp({ ...w, orgConnections: memoryOrgConnections(w, { notion: w.notion, slack: w.slack }) }, w.appConfig);
    await other.tick(m.id, 0);
    await w.app.removeConnection('acme', U, 'notion');
    w.clock.advance(299 - w.appConfig.pollIntervalSeconds);
    w.nw.acme.appendTranscript(BLOCK, 'acme-late-line', 'Ann');
    const before = (await w.meetings.getMeeting(m.id)) as Meeting;
    await other.tick(m.id, before.tickSeq);
    expect(await texts(w, m.id)).toEqual(['acme-notion-line', 'acme-late-line']);
    w.clock.advance(300);
    w.nw.acme.appendTranscript(BLOCK, 'acme-too-late', 'Ann');
    const later = (await w.meetings.getMeeting(m.id)) as Meeting;
    await other.tick(m.id, later.tickSeq);
    expect(await texts(w, m.id)).toEqual(['acme-notion-line', 'acme-late-line']);
    expect(w.notionCalls.acme.fetchTranscript).toBe(2);
    expect(warnings(w).at(-1)).toMatchObject({ message: 'fetching the transcript failed', orgId: 'acme', error: 'OrgNotConnectedError' });
  });

  it('logs that a connection was stored or removed, for which org and provider, and never the token', async () => {
    const w = await setup();
    await w.app.removeConnection('beta', U, 'slack');
    const lines = w.log.entries.filter((entry) => entry.message.startsWith('connection'));
    expect(lines.map((entry) => ({ level: entry.level, ...entry.data }))).toEqual([
      { level: 'info', orgId: 'acme', provider: 'notion' },
      { level: 'info', orgId: 'acme', provider: 'slack' },
      { level: 'info', orgId: 'beta', provider: 'notion' },
      { level: 'info', orgId: 'beta', provider: 'slack' },
      { level: 'info', orgId: 'beta', provider: 'slack' },
    ]);
  });

  it.each([
    ['an org id with a separator', 'ac#me', 'notion'],
    ['an empty org id', '', 'notion'],
    ['an org id that is too long', 'x'.repeat(65), 'slack'],
    ['an unknown provider', 'acme', 'github'],
    ['a provider in another case', 'acme', 'Notion'],
    ['no provider', 'acme', ''],
  ])('refuses %s as invalid, and stores, removes and forgets nothing', async (_what, org, provider) => {
    const w = await setup();
    const reads = w.orgTokens.reads.length;
    const put = vi.spyOn(w.orgTokens, 'put');
    const remove = vi.spyOn(w.orgTokens, 'delete');
    const forget = vi.spyOn(w.orgConnections, 'forget');
    await expectAppError(w.app.storeConnection(org, U, provider, 'ntn_fine-token'), 'invalid');
    await expectAppError(w.app.removeConnection(org, U, provider), 'invalid');
    expect(put).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(forget).not.toHaveBeenCalled();
    expect(w.orgTokens.reads).toHaveLength(reads);
  });

  it('refuses the default org: its tokens are the secrets of the deployment, and nothing is kept for it here', async () => {
    const w = await setup();
    const put = vi.spyOn(w.orgTokens, 'put');
    const remove = vi.spyOn(w.orgTokens, 'delete');
    await expectAppError(w.app.storeConnection('default', U, 'notion', 'ntn_planted'), 'forbidden');
    await expectAppError(w.app.removeConnection('default', U, 'slack'), 'forbidden');
    // An invalid provider for the default org is still invalid first.
    await expectAppError(w.app.storeConnection('default', U, 'github', 'ntn_planted'), 'invalid');
    expect(put).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it.each([
    ['empty', ''],
    ['one character too long', 'x'.repeat(MAX_CONNECTION_TOKEN_LENGTH + 1)],
    ['with a space', 'ntn_a b'],
    ['with a leading space', ' ntn_ab'],
    ['with a trailing newline', 'ntn_ab\n'],
    ['with a line break inside', 'ntn_a\r\nX-Injected: 1'],
    ['with a tab', 'ntn_a\tb'],
    ['with a control character', 'ntn_a\u0000b'],
    ['with DEL', 'ntn_a\u007fb'],
    ['with a character outside ASCII', 'ntn_é'],
    ['not a string', 42 as unknown as string],
    ['an array of one token', ['ntn_ab'] as unknown as string],
  ])('refuses a token that is %s, and stores nothing', async (_what, token) => {
    const w = await setup();
    const put = vi.spyOn(w.orgTokens, 'put');
    await expectAppError(w.app.storeConnection('gamma', U, 'notion', token), 'invalid');
    expect(put).not.toHaveBeenCalled();
    expect(await w.orgTokens.get('gamma', U, 'notion')).toBeUndefined();
  });

  it('takes a token of every printable ASCII character, up to the longest length', async () => {
    const w = await setup();
    expect(MAX_CONNECTION_TOKEN_LENGTH).toBe(2048);
    const all = Array.from({ length: 0x7e - 0x21 + 1 }, (_, i) => String.fromCharCode(0x21 + i)).join('');
    await w.app.storeConnection('gamma', U, 'notion', all);
    expect(await w.orgTokens.get('gamma', U, 'notion')).toBe(all);
    const longest = 'x'.repeat(MAX_CONNECTION_TOKEN_LENGTH);
    await w.app.storeConnection('gamma', U, 'slack', longest);
    expect(await w.orgTokens.get('gamma', U, 'slack')).toBe(longest);
  });

  it('forgets nothing and logs nothing when the store refuses, and passes the failure on', async () => {
    const w = await setup();
    const lines = w.log.entries.length;
    const forget = vi.spyOn(w.orgConnections, 'forget');
    vi.spyOn(w.orgTokens, 'put').mockRejectedValue(new Error('store down'));
    vi.spyOn(w.orgTokens, 'delete').mockRejectedValue(new Error('store down'));
    await expect(w.app.storeConnection('gamma', U, 'notion', 'ntn_fine-token')).rejects.toThrow('store down');
    await expect(w.app.removeConnection('gamma', U, 'notion')).rejects.toThrow('store down');
    expect(forget).not.toHaveBeenCalled();
    expect(w.log.entries).toHaveLength(lines);
  });
});

describe('no log line ever holds a token or a ciphertext', () => {
  let engine: TestEngine;
  beforeAll(async () => {
    engine = await startEngine();
  });
  afterAll(async () => {
    await engine.close();
  });

  it('through storing, using, failing to read, replacing and removing connections kept encrypted in the table', async () => {
    const { doc, table } = await engine.newTable();
    const base = createMemoryWorld();
    const kms = new FakeKms('key-1');
    const orgTokens = new KmsOrgTokenStore(doc, table, kms.client, 'key-1', base.clock);
    const world = { ...base, orgTokens, orgConnections: memoryOrgConnections({ ...base, orgTokens }, { notion: base.notion, slack: base.slack }) };
    const app = createApp(world, defaultConfig({ publicBaseUrl: 'https://board.example', adminKey: ADMIN }));
    const w = { ...world, app, appConfig: defaultConfig() } as unknown as World;
    const secrets: string[] = [TOKENS.acme.notion, TOKENS.acme.slack, TOKENS.beta.notion];
    const ciphertexts: Uint8Array[] = [];
    const remember = async (org: string, provider: string): Promise<Record<string, unknown>> => {
      const row = (await doc.send(new GetCommand({ TableName: table, Key: { pk: `TOK#${org}`, sk: `${provider}#${U}` }, ConsistentRead: true }))).Item as Record<string, unknown>;
      ciphertexts.push(row.ct as Uint8Array);
      return row;
    };

    await app.storeConnection('acme', U, 'notion', TOKENS.acme.notion);
    await app.storeConnection('acme', U, 'slack', TOKENS.acme.slack);
    await app.storeConnection('beta', U, 'notion', TOKENS.beta.notion);
    const acmeRow = await remember('acme', 'notion');
    await remember('acme', 'slack');
    await remember('beta', 'notion');

    // Used: acme's meeting is read with acme's token, out of the table and through KMS.
    const workspace = world.workspaces.notion(TOKENS.acme.notion);
    workspace.addMeetingBlock({ pageId: PAGE, blockId: BLOCK });
    workspace.appendTranscript(BLOCK, 'acme-notion-line', 'Ann');
    const acme = await storeMeeting(w, 'acme', notionSource, { calloutBlockIds: ['callout-9'] });
    await app.tick(acme.id, 0);
    expect(await texts(w, acme.id)).toEqual(['acme-notion-line']);

    // Fails closed: acme's ciphertext copied into gamma's row gives gamma no connection, and no token.
    await doc.send(new PutCommand({ TableName: table, Item: { ...acmeRow, pk: 'TOK#gamma' } }));
    const gamma = await storeMeeting(w, 'gamma', notionSource, { calloutBlockIds: ['callout-9'] });
    await app.tick(gamma.id, 0);
    await app.rotateKeys(gamma.id, ADMIN);
    await app.deleteMeeting(gamma.id, ADMIN);
    expect(await texts(w, gamma.id)).toEqual([]);
    expect(base.log.entries.filter((entry) => entry.data?.orgId === 'gamma' && entry.level === 'warn').map((entry) => entry.data?.error)).toEqual([
      'ConnectionUnreadableError',
      'ConnectionUnreadableError',
      'ConnectionUnreadableError',
    ]);

    // KMS itself fails, with a message that quotes what it was given.
    const denied = new Error(`cannot decrypt ${Buffer.from(acmeRow.ct as Uint8Array).toString('base64')} for ${TOKENS.beta.notion}`);
    denied.name = 'AccessDeniedException';
    kms.failure = denied;
    const beta = await storeMeeting(w, 'beta', notionSource);
    await app.tick(beta.id, 0);
    await expect(app.storeConnection('beta', U, 'slack', 'xoxb-BETA-never-stored')).rejects.toBe(denied);
    kms.failure = undefined;

    await app.storeConnection('acme', U, 'notion', 'ntn_ACME-replacement-5555');
    secrets.push('ntn_ACME-replacement-5555', 'xoxb-BETA-never-stored');
    await remember('acme', 'notion');
    await app.removeConnection('acme', U, 'slack');
    await app.deleteMeeting(acme.id, ADMIN);
    await app.sweep();

    const logged = JSON.stringify(base.log.entries);
    expect(base.log.entries.length).toBeGreaterThanOrEqual(12);
    for (const secret of secrets) {
      expect(logged).not.toContain(secret);
      expect(logged).not.toContain(secret.slice(4, 16));
      expect(logged).not.toContain(Buffer.from(secret).toString('base64'));
    }
    expect(ciphertexts).toHaveLength(4);
    for (const ciphertext of ciphertexts) {
      const bytes = Buffer.from(ciphertext);
      for (const encoding of ['base64', 'base64url', 'hex', 'latin1'] as const) expect(logged).not.toContain(bytes.toString(encoding));
      // Not even a part of one.
      expect(logged).not.toContain(bytes.subarray(-24).toString('base64'));
      expect(logged).not.toContain(bytes.subarray(-24).toString('hex'));
      expect(logged).not.toContain(JSON.stringify([...bytes.subarray(-8)]).slice(1, -1));
    }
    expect(logged).not.toMatch(/ntn_|xoxb-|"ct"|CiphertextBlob|Plaintext/);
  });

  it('through the same with the memory store: two orgs, every kind of call, every failure of an org without a connection', async () => {
    const w = await setup();
    const acme = await storeMeeting(w, 'acme', notionSource, { calloutBlockIds: ['callout-1'] });
    const huddle = await storeMeeting(w, 'beta', slackSource(w), { linkPendingSince: w.clock.now() });
    const gamma = await storeMeeting(w, 'gamma', notionSource, { calloutBlockIds: ['callout-1'] });
    for (const m of [acme, huddle, gamma]) {
      await w.app.tick(m.id, 0);
      await w.app.rotateKeys(m.id, ADMIN);
      await w.app.deleteMeeting(m.id, ADMIN);
    }
    await w.app.removeConnection('acme', U, 'notion');
    const logged = JSON.stringify(w.log.entries);
    expect(w.log.entries.length).toBeGreaterThan(12);
    for (const token of [...Object.values(TOKENS.acme), ...Object.values(TOKENS.beta), w.slackSim.botToken]) expect(logged).not.toContain(token);
    expect(logged).not.toMatch(/ntn_|xoxb-|ACME|BETA/);
  });
});
