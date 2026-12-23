import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { hashKey } from '../core/auth.js';
import { foldEvents } from '../core/replay.js';
import type { AiResult, BoardItem, BoardPatch, Meeting } from '../core/types.js';
import { createMemoryWorld, MemoryMeetingRepository } from '../local/memory.js';
import { createApp } from './app.js';
import type { CreatedMeeting } from './app.js';
import { defaultConfig, MAX_SEGMENTS_PER_INGEST, MAX_SEGMENT_TEXT, MAX_SOURCE_ID, MAX_SPEAKER, MAX_TITLE } from './config.js';
import type { AppConfig } from './config.js';
import { AppError } from './errors.js';

const T0 = '2026-01-01T00:00:00.000Z';
const ADMIN = 'admin-secret-0123456789-0123456789';
const PAGE = '11111111-2222-4333-8444-555555555555';
const TOKEN = 'secret_token_1';

function setup(overrides: Partial<AppConfig> = {}) {
  const world = createMemoryWorld();
  const config = defaultConfig({ publicBaseUrl: 'https://board.example', adminKey: ADMIN, ...overrides });
  return { ...world, app: createApp(world, config) };
}
type World = ReturnType<typeof setup>;

interface Handle {
  id: string;
  key: string;
}

function handle(created: CreatedMeeting | undefined): Handle {
  if (!created) throw new Error('expected a meeting to be created');
  const keyOf = (url: string): string => url.slice(url.lastIndexOf('/') + 1);
  return { id: created.meetingId, key: keyOf(created.url) };
}

/** A live meeting detected from a Notion page; the initial tick is taken off the queue. */
async function notionMeeting(w: World, title = 'Weekly sync'): Promise<Handle> {
  w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk', title });
  const [created] = await w.app.detectPage(PAGE);
  w.scheduler.drain();
  return handle(created);
}

async function pushMeeting(w: World): Promise<Handle> {
  const created = await w.app.createMeetingManually(ADMIN, { title: 'Standup' });
  w.scheduler.drain();
  return handle(created);
}

/** Delivers the tick message the meeting is waiting for (the head of its tick chain). */
async function tick(w: World, id: string): Promise<void> {
  const meeting = await w.meetings.getMeeting(id);
  await w.app.tick(id, meeting?.tickSeq ?? 0);
}

/** Ends the meeting the way an editor does: the request, then the tick it wakes. */
async function endNow(w: World, m: Handle): Promise<void> {
  await w.app.endMeeting(m.id, m.key);
  await tick(w, m.id);
  w.scheduler.drain();
}

/** Nothing is stored for the meeting any more, in any repository. */
async function expectErased(w: World, id: string, sourceKey?: string): Promise<void> {
  expect(await w.meetings.getMeeting(id)).toBeUndefined();
  expect(await w.meetings.listItems(id)).toEqual([]);
  expect(await w.meetings.listSegments(id)).toEqual([]);
  expect(await w.meetings.listEvents(id, 0, 10)).toEqual([]);
  expect(await w.meetings.listLiveMeetingIds()).not.toContain(id);
  expect(await w.connections.listConnections(id)).toEqual([]);
  if (sourceKey !== undefined) expect(await w.meetings.findMeetingIdBySource(sourceKey)).toBeUndefined();
}

/** ISO time `seconds` after the start of the test clock. */
const at = (seconds: number): string => new Date(Date.parse(T0) + seconds * 1000).toISOString();
const lifecycle = (over: Partial<AppConfig['lifecycle']>): AppConfig['lifecycle'] => ({ ...defaultConfig().lifecycle, ...over });
/** Summarize only on the final pass (or on a lot of text): keeps lifecycle tests free of interim summaries. */
const PATIENT = { minChars: 400, maxWaitSeconds: 100_000 };

async function stored(w: World, id: string): Promise<Meeting> {
  const meeting = await w.meetings.getMeeting(id);
  if (!meeting) throw new Error(`meeting ${id} is not stored`);
  return meeting;
}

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

/**
 * Runs `action` right before a commit reaches the store (a concurrent writer winning the race):
 * before the next one, or before the one after `skip` further commits.
 */
function beforeNextCommit(w: World, action: () => Promise<unknown>, skip = 0): void {
  const commit = w.meetings.commit.bind(w.meetings);
  let seen = 0;
  w.meetings.commit = async (...args) => {
    seen += 1;
    if (seen === skip + 1) await action();
    return commit(...args);
  };
}

/**
 * Lets `skip` commits through, then makes the next `times` commits lose the optimistic-lock race.
 * Returns a counter of commit attempts.
 */
function loseCommits(w: World, times: number, skip = 0): { attempts: number } {
  const commit = w.meetings.commit.bind(w.meetings);
  const counter = { attempts: 0 };
  w.meetings.commit = async (...args) => {
    counter.attempts += 1;
    const lost = counter.attempts > skip && counter.attempts <= skip + times;
    return lost ? false : commit(...args);
  };
  return counter;
}

function sign(body: string, token = TOKEN): string {
  return `sha256=${createHmac('sha256', token).update(body).digest('hex')}`;
}

const EVENT_ID = 'aaaaaaaa-0000-4000-8000-000000000001';

function pageEvent(type = 'page.content_updated', pageId = PAGE, data: unknown = {}, more: Record<string, unknown> = {}): string {
  return JSON.stringify({ id: EVENT_ID, timestamp: T0, type, entity: { id: pageId, type: 'page' }, data, ...more });
}

/** The secret last path segment of the webhook URL in tests that do not care how it came about. */
const PATH_TOKEN = 'webhook-path-token';

/** A request to the webhook URL of `handshake`. */
const hook = (w: World, body: string, signature: string | undefined) => w.app.handleWebhook(PATH_TOKEN, body, signature);

/**
 * The state after an admin armed the webhook (URL ending in PATH_TOKEN, window open, no token), then
 * Notion's handshake. Written to the store directly, so that the ids of the test stay what they were.
 */
async function handshake(w: World, token = TOKEN): Promise<void> {
  await w.config.set('notion.webhookPathHash', hashKey(PATH_TOKEN));
  await w.config.delete('notion.verificationToken');
  await w.config.set('notion.handshakeArmedUntil', new Date(Date.parse(w.clock.now()) + 600_000).toISOString(), 600);
  await hook(w, JSON.stringify({ verification_token: token }), undefined);
}

/** An admin arms the webhook for real; returns the secret path token of the new URL. */
async function arm(w: World): Promise<string> {
  const { webhookUrl } = await w.app.armWebhook(ADMIN);
  return webhookUrl.slice(webhookUrl.lastIndexOf('/') + 1);
}

/** Opens and authenticates a WebSocket connection; its `auth_ok` reply is taken off the record. */
async function connect(w: World, m: Handle, connectionId: string, name = connectionId): Promise<string> {
  await w.app.wsMessage(connectionId, JSON.stringify({ type: 'auth', meetingId: m.id, key: m.key, name }));
  const reply = w.broadcaster.sent.pop();
  if (reply?.connectionId !== connectionId || reply.message.type !== 'auth_ok') throw new Error('expected auth_ok');
  return reply.message.peer;
}

const patchesFor = (w: World, connectionId: string): BoardPatch[] =>
  w.broadcaster.messagesFor(connectionId).filter((message) => message.type === 'patch');

const addDecision = (text: string): AiResult => ({ ops: [{ op: 'add', kind: 'fact', text }] });
const chars = (n: number): string => 'あ'.repeat(n);

const HOURS = 3600;
const NESTED = 'bbbbbbbb-0000-4000-8000-000000000002';

describe('Notion webhook: handshake', () => {
  const hello = (token: string): string => JSON.stringify({ verification_token: token });

  it('refuses a handshake that no admin armed, and stores nothing', async () => {
    const w = setup();
    await w.config.set('notion.webhookPathHash', hashKey(PATH_TOKEN));
    await expectAppError(hook(w, hello(TOKEN), undefined), 'unauthorized');
    expect(await w.config.get('notion.verificationToken')).toBeUndefined();
    expect(w.log.entries).toMatchObject([{ level: 'warn' }]);
    // Not even the refusal quotes the token.
    expect(JSON.stringify(w.log.entries)).not.toContain(TOKEN);
  });

  it('requires the admin key to arm', async () => {
    const w = setup();
    await expectAppError(w.app.armWebhook('nope'), 'unauthorized');
    await expectAppError(w.app.armWebhook(undefined), 'unauthorized');
    expect(await w.config.get('notion.webhookPathHash')).toBeUndefined();
    expect(await w.config.get('notion.handshakeArmedUntil')).toBeUndefined();
  });

  it('opens a ten-minute window when armed', async () => {
    const w = setup();
    expect(await w.app.armWebhook(ADMIN)).toMatchObject({ armedUntil: at(600) });
    expect(w.log.entries).toEqual([{ level: 'info', message: expect.any(String), data: { armedUntil: at(600) } }]);
  });

  it('accepts the handshake inside the window and stores its token', async () => {
    const w = setup();
    const path = await arm(w);
    w.clock.advance(599);
    expect(await w.app.handleWebhook(path, hello(TOKEN), undefined)).toBe('verification');
    expect(await w.config.get('notion.verificationToken')).toBe(TOKEN);
    expect(JSON.stringify(w.log.entries)).not.toContain(TOKEN);
    expect(w.log.entries.map((entry) => entry.level)).toEqual(['info', 'info']);
  });

  it('closes the window with the first handshake: a second one is forged', async () => {
    const w = setup();
    await handshake(w);
    await expectAppError(hook(w, hello('secret_attacker'), undefined), 'unauthorized');
    expect(await w.config.get('notion.verificationToken')).toBe(TOKEN);
    expect(await w.config.get('notion.handshakeArmedUntil')).toBeUndefined();
  });

  it('accepts one handshake per arming, even while the window is still open (second audit, N4)', async () => {
    const w = setup();
    await handshake(w);
    // A window that is (still, or again) open does not help: a verification token is stored.
    await w.config.set('notion.handshakeArmedUntil', at(600));
    await expectAppError(hook(w, hello('secret_attacker'), undefined), 'unauthorized');
    expect(await w.config.get('notion.verificationToken')).toBe(TOKEN);
    expect(w.log.entries.at(-1)).toMatchObject({ level: 'warn' });
    expect(JSON.stringify(w.log.entries)).not.toContain('secret_attacker');
  });

  it('refuses a handshake once the window has passed', async () => {
    const w = setup();
    const path = await arm(w);
    w.clock.advance(600);
    await expectAppError(w.app.handleWebhook(path, hello(TOKEN), undefined), 'unauthorized');
    expect(await w.config.get('notion.verificationToken')).toBeUndefined();
  });

  it('judges the window by its own time, even when the store has not expired the entry yet', async () => {
    const w = setup();
    await w.config.set('notion.webhookPathHash', hashKey(PATH_TOKEN));
    // A store whose TTL is lazy still holds the entry at the moment the window ends.
    await w.config.set('notion.handshakeArmedUntil', at(600));
    w.clock.advance(600);
    await expectAppError(hook(w, hello(TOKEN), undefined), 'unauthorized');
    await w.config.set('notion.handshakeArmedUntil', 'garbage');
    await expectAppError(hook(w, hello(TOKEN), undefined), 'unauthorized');
    expect(await w.config.get('notion.verificationToken')).toBeUndefined();
    await w.config.set('notion.handshakeArmedUntil', at(601));
    expect(await hook(w, hello(TOKEN), undefined)).toBe('verification');
  });

  it('lets the window expire in the store by itself', async () => {
    const w = setup();
    await w.app.armWebhook(ADMIN);
    w.clock.advance(599);
    expect(await w.config.get('notion.handshakeArmedUntil')).toBe(at(600));
    w.clock.advance(1);
    expect(await w.config.get('notion.handshakeArmedUntil')).toBeUndefined();
  });

  it('replaces the stored token when armed again (rotation)', async () => {
    const w = setup();
    await handshake(w);
    await handshake(w, 'secret_token_2');
    expect(await w.config.get('notion.verificationToken')).toBe('secret_token_2');
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    const body = pageEvent();
    await expectAppError(hook(w, body, sign(body, TOKEN)), 'unauthorized');
    expect(await hook(w, body, sign(body, 'secret_token_2'))).toBe('page_changed');
  });

  it('ignores an absurdly long token even inside the window', async () => {
    const w = setup();
    const path = await arm(w);
    const body = hello('x'.repeat(513));
    await expectAppError(w.app.handleWebhook(path, body, undefined), 'unauthorized');
    expect(await w.config.get('notion.verificationToken')).toBeUndefined();
    expect(await w.config.get('notion.handshakeArmedUntil')).toBe(at(600));
  });
});

describe('Notion webhook: secret path (second audit, N4)', () => {
  const hello = (token: string): string => JSON.stringify({ verification_token: token });

  it('makes a webhook URL with a fresh random path when armed, and stores only its hash', async () => {
    const w = setup();
    const { webhookUrl, armedUntil } = await w.app.armWebhook(ADMIN);
    const path = webhookUrl.slice(webhookUrl.lastIndexOf('/') + 1);
    expect(path).not.toBe('');
    expect(webhookUrl).toBe(`https://board.example/webhooks/notion/${path}`);
    expect(armedUntil).toBe(at(600));
    expect(await w.config.get('notion.webhookPathHash')).toBe(hashKey(path));
    // Neither the store nor the log holds the path itself.
    expect((await w.config.list('')).map((entry) => entry.value)).not.toContain(path);
    expect(JSON.stringify(w.log.entries)).not.toContain(path);
  });

  it('builds the URL on the API base URL when there is one', async () => {
    const w = setup({ apiBaseUrl: 'https://api.example' });
    expect((await w.app.armWebhook(ADMIN)).webhookUrl).toMatch(/^https:\/\/api\.example\/webhooks\/notion\/[^/]+$/);
  });

  it('answers not_found at any other path, before it looks at anything: handshake, signed event or garbage', async () => {
    const w = setup();
    await handshake(w);
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    const body = pageEvent();
    for (const path of ['', 'x', 'webhook-path-toke', 'webhook-path-token2', 'WEBHOOK-PATH-TOKEN', hashKey(PATH_TOKEN)]) {
      await expectAppError(w.app.handleWebhook(path, body, sign(body)), 'not_found');
      await expectAppError(w.app.handleWebhook(path, hello('secret_attacker'), undefined), 'not_found');
      await expectAppError(w.app.handleWebhook(path, '{oops', undefined), 'not_found');
    }
    expect(w.scheduler.ticks).toEqual([]);
    expect(await w.config.get('notion.verificationToken')).toBe(TOKEN);
    // The genuine event was not taken for seen.
    expect(await hook(w, body, sign(body))).toBe('page_changed');
  });

  it('answers not_found everywhere while no webhook URL was ever made', async () => {
    const w = setup();
    await w.config.set('notion.handshakeArmedUntil', at(600));
    for (const path of ['', 'notion', 'undefined']) {
      await expectAppError(w.app.handleWebhook(path, hello(TOKEN), undefined), 'not_found');
    }
    expect(await w.config.get('notion.verificationToken')).toBeUndefined();
  });

  it('refuses the handshake of someone who found the armed window but not the path', async () => {
    const w = setup();
    const path = await arm(w);
    await expectAppError(w.app.handleWebhook('guess', hello('secret_attacker'), undefined), 'not_found');
    expect(await w.config.get('notion.verificationToken')).toBeUndefined();
    expect(await w.app.handleWebhook(path, hello(TOKEN), undefined)).toBe('verification');
  });

  it('kills the old URL and forgets the old verification token when armed again', async () => {
    const w = setup();
    const first = await arm(w);
    await w.app.handleWebhook(first, hello(TOKEN), undefined);
    const body = pageEvent();
    expect(await w.app.handleWebhook(first, body, sign(body))).toBe('page_changed');

    const second = await arm(w);
    expect(second).not.toBe(first);
    expect(await w.config.get('notion.verificationToken')).toBeUndefined();
    const next = pageEvent('page.content_updated', PAGE, {}, { id: 'aaaaaaaa-0000-4000-8000-000000000002' });
    await expectAppError(w.app.handleWebhook(first, next, sign(next)), 'not_found');
    await expectAppError(w.app.handleWebhook(first, hello('secret_attacker'), undefined), 'not_found');
    // At the new URL nothing is trusted until Notion shook hands there.
    await expectAppError(w.app.handleWebhook(second, next, sign(next)), 'unauthorized');
    expect(await w.app.handleWebhook(second, hello('secret_token_2'), undefined)).toBe('verification');
    await expectAppError(w.app.handleWebhook(second, next, sign(next)), 'unauthorized');
    expect(await w.app.handleWebhook(second, next, sign(next, 'secret_token_2'))).toBe('page_changed');
  });

  it('needs path AND signature for an event', async () => {
    const w = setup();
    await handshake(w);
    const body = pageEvent();
    await expectAppError(hook(w, body, undefined), 'unauthorized');
    await expectAppError(w.app.handleWebhook('guess', body, sign(body)), 'not_found');
    expect(await hook(w, body, sign(body))).toBe('page_changed');
  });

  it('reports the setup state to an admin without ever repeating the URL', async () => {
    const w = setup();
    await expectAppError(w.app.setupInfo('nope'), 'unauthorized');
    expect(await w.app.setupInfo(ADMIN)).toEqual({ webhookPathConfigured: false, verificationTokenStored: false });
    const path = await arm(w);
    expect(await w.app.setupInfo(ADMIN)).toEqual({ webhookPathConfigured: true, verificationTokenStored: false });
    await w.app.handleWebhook(path, hello(TOKEN), undefined);
    const info = await w.app.setupInfo(ADMIN);
    expect(info).toEqual({ webhookPathConfigured: true, verificationTokenStored: true, verificationToken: TOKEN });
    expect(JSON.stringify(info)).not.toContain(path);
  });
});

describe('Notion webhook: events', () => {
  it('creates a meeting for a signed page change', async () => {
    const w = setup();
    await handshake(w);
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    const body = pageEvent();
    expect(await hook(w, body, sign(body))).toBe('page_changed');
    const id = await w.meetings.findMeetingIdBySource('notion:blk');
    expect(id).toEqual(expect.any(String));
    expect(w.scheduler.ticks).toEqual([{ meetingId: id, delaySeconds: 0, seq: 0 }]);
  });

  it('finds a meeting block nested deep in the page through the blocks the event names', async () => {
    const w = setup();
    await handshake(w);
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: NESTED, parentId: 'column-1' });
    const unhinted = pageEvent();
    await hook(w, unhinted, sign(unhinted));
    expect(await w.meetings.findMeetingIdBySource(`notion:${NESTED}`)).toBeUndefined();

    const hints = { updated_blocks: [{ id: NESTED.replaceAll('-', '').toUpperCase(), type: 'block' }] };
    const body = pageEvent('page.content_updated', PAGE, hints, { id: 'aaaaaaaa-0000-4000-8000-000000000009' });
    await hook(w, body, sign(body));
    expect(await w.meetings.findMeetingIdBySource(`notion:${NESTED}`)).toEqual(expect.any(String));
  });

  it('rejects events before any handshake happened', async () => {
    const w = setup();
    await w.config.set('notion.webhookPathHash', hashKey(PATH_TOKEN));
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    const body = pageEvent();
    await expectAppError(hook(w, body, sign(body)), 'unauthorized');
    await expectAppError(hook(w, body, sign(body, '')), 'unauthorized');
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('rejects events with a wrong or missing signature', async () => {
    const w = setup();
    await handshake(w);
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    const body = pageEvent();
    await expectAppError(hook(w, body, sign(body, 'secret_other')), 'unauthorized');
    await expectAppError(hook(w, body, undefined), 'unauthorized');
    await expectAppError(hook(w, JSON.stringify({ type: 'comment.created' }), 'sha256=00'), 'unauthorized');
    expect(await w.meetings.findMeetingIdBySource('notion:blk')).toBeUndefined();
  });

  it('checks the signature before anything else: an unsigned replay or stale event is not even acknowledged', async () => {
    const w = setup();
    await handshake(w);
    const stale = pageEvent('page.content_updated', PAGE, {}, { timestamp: '2020-01-01T00:00:00.000Z' });
    await expectAppError(hook(w, stale, 'sha256=00'), 'unauthorized');
    // ...and a rejected event leaves no trace that could make the genuine one look like a replay.
    const body = pageEvent();
    await expectAppError(hook(w, body, 'sha256=00'), 'unauthorized');
    expect(await hook(w, body, sign(body))).toBe('page_changed');
  });

  it('acknowledges signed events it does not care about', async () => {
    const w = setup();
    await handshake(w);
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    w.notion.failures.findMeetingBlocks = new Error('must not be called');
    const body = JSON.stringify({ type: 'comment.created', entity: { id: PAGE, type: 'page' } });
    expect(await hook(w, body, sign(body))).toBe('ignore');
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('acts on a replayed event only once', async () => {
    const w = setup();
    await handshake(w);
    const body = pageEvent();
    expect(await hook(w, body, sign(body))).toBe('page_changed');
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    expect(await hook(w, body, sign(body))).toBe('ignore');
    expect(w.scheduler.ticks).toEqual([]);
    // The same id written differently is the same event.
    const shouted = pageEvent('page.content_updated', PAGE, {}, { id: EVENT_ID.toUpperCase() });
    expect(await hook(w, shouted, sign(shouted))).toBe('ignore');
  });

  it('remembers an event id for 48 hours', async () => {
    const w = setup();
    await handshake(w);
    const body = pageEvent();
    await hook(w, body, sign(body));
    w.clock.advance(48 * HOURS - 1);
    expect(await w.config.get(`whk:${EVENT_ID}`)).toBe(T0);
    w.clock.advance(1);
    expect(await w.config.get(`whk:${EVENT_ID}`)).toBeUndefined();
  });

  it('ignores an event older than 48 hours, and one without a usable timestamp', async () => {
    const w = setup();
    await handshake(w);
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    w.clock.advance(48 * HOURS + 1);
    const old = pageEvent();
    expect(await hook(w, old, sign(old))).toBe('ignore');
    for (const timestamp of [undefined, '', 'yesterday', 5]) {
      const body = pageEvent('page.content_updated', PAGE, {}, { timestamp });
      expect(await hook(w, body, sign(body))).toBe('ignore');
    }
    expect(w.scheduler.ticks).toEqual([]);
    // Ignored events are not remembered either.
    expect(await w.config.get(`whk:${EVENT_ID}`)).toBeUndefined();
  });

  it('still accepts an event that is exactly 48 hours old', async () => {
    const w = setup();
    await handshake(w);
    w.clock.advance(48 * HOURS);
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    const body = pageEvent();
    expect(await hook(w, body, sign(body))).toBe('page_changed');
    expect(w.scheduler.ticks).toHaveLength(1);
  });

  it('ignores events whose ids are not UUIDs', async () => {
    const w = setup();
    await handshake(w);
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    w.notion.failures.findMeetingBlocks = new Error('must not be called');
    for (const body of [pageEvent('page.content_updated', '../../etc'), pageEvent('page.content_updated', PAGE, {}, { id: 'whk:x' })]) {
      expect(await hook(w, body, sign(body))).toBe('ignore');
    }
  });

  it('lets Notion retry an event whose processing failed', async () => {
    const w = setup();
    await handshake(w);
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    w.notion.failures.findMeetingBlocks = new Error('notion 500');
    const body = pageEvent();
    expect(await failure(hook(w, body, sign(body)))).toBe(w.notion.failures.findMeetingBlocks);
    delete w.notion.failures.findMeetingBlocks;
    expect(await hook(w, body, sign(body))).toBe('page_changed');
    expect(w.scheduler.ticks).toHaveLength(1);
  });

  it('rejects a body that is not JSON', async () => {
    const w = setup();
    await handshake(w);
    await expectAppError(hook(w, '{oops', sign('{oops')), 'invalid');
  });
});

describe('meeting detection', () => {
  it('creates a live meeting with fresh keys for a recording block', async () => {
    const w = setup();
    w.clock.advance(60);
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk', title: 'Weekly sync' });

    const created = await w.app.detectPage(PAGE);

    const { id, key } = handle(created[0]);
    expect(created).toEqual([{ meetingId: id, url: `https://board.example/#/m/${id}/${key}` }]);
    expect(new Set([id, key]).size).toBe(2);
    const now = '2026-01-01T00:01:00.000Z';
    expect(await stored(w, id)).toEqual({
      id,
      orgId: 'default',
      // The default org's meetings are read with the deployment's own connection: no user's.
      connectionUserId: '',
      title: 'Weekly sync',
      status: 'live',
      source: { type: 'notion', pageId: PAGE, blockId: 'blk' },
      editKeyHash: hashKey(key),
      summary: '',
      summaryLocked: false,
      nextUp: '',
      llmCalls: 0,
      calloutBlockIds: ['callout-1'],
      revision: 0,
      // Remembering the posted callout is bookkeeping: one write, nothing a client sees.
      writeCount: 1,
      summarizedSeq: 0,
      lastSeq: 0,
      itemCounter: 0,
      createdAt: now,
      updatedAt: now,
      lastTranscriptAt: now,
      lastSummarizedAt: '',
      endedAt: '',
      tickSeq: 0,
      tickClaimedAt: '',
      endRequested: false,
      summarizeFailures: 0,
      lastSummarizeAttemptAt: '',
      sourceEndedAt: '',
      aiLockUntil: '',
      opWindowStart: '',
      opWindowCount: 0,
      eventCount: 0,
      historyClearedAt: '',
      // Fourth audit: the callout is posted (no link is owed), the key was never rotated; no huddle, no transcript file.
      linkPendingSince: '',
      rotatedAt: '',
      transcriptFileId: '',
      threadSearchedTs: '',
      resultBlockIds: [],
      resultsPendingSince: '',
      // Usage metering: a meeting of the default org is not counted, not metered and not limited.
      planOrdinal: 0,
      usage: {},
      meteredAt: '',
      usageLimited: false,
      usageStop: '',
      usageWarning: '',
    });
  });

  it('posts the single board link into the Notion page and schedules the first tick immediately', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    const { id, key } = handle((await w.app.detectPage(PAGE))[0]);
    expect(w.notion.boardLinks).toEqual([
      { pageId: PAGE, parentId: PAGE, blockId: 'blk', url: `https://board.example/#/m/${id}/${key}`, calloutBlockIds: ['callout-1'] },
    ]);
    expect(await w.meetings.listEvents(id, 0, 10)).toEqual([]);
    expect(w.scheduler.ticks).toEqual([{ meetingId: id, delaySeconds: 0, seq: 0 }]);
  });

  it('creates the meeting only once however often the page is seen', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    const first = handle((await w.app.detectPage(PAGE))[0]);
    expect(await w.app.detectPage(PAGE)).toEqual([]);
    expect(await w.app.sweep()).toEqual([]);
    expect(w.notion.boardLinks).toHaveLength(1);
    expect(w.scheduler.ticks).toHaveLength(1);
    expect(await w.meetings.listLiveMeetingIds()).toEqual([first.id]);
    // A block that comes later is a meeting of its own.
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'later' });
    const later = handle((await w.app.detectPage(PAGE))[0]);
    expect(later.id).not.toBe(first.id);
    expect(later.key).not.toBe(first.key);
  });

  it('does nothing when a concurrent detection wins the creation race', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    await w.app.detectPage(PAGE);
    // Both detections looked the source up before either had created the meeting.
    w.meetings.findMeetingIdBySource = async () => undefined;
    expect(await w.app.detectPage(PAGE)).toEqual([]);
    expect(w.notion.boardLinks).toHaveLength(1);
    expect(w.scheduler.ticks).toHaveLength(1);
  });

  it('creates one meeting per recording block of the page', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'morning' });
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'idle', state: 'not_started' });
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'evening' });
    const created = await w.app.detectPage(PAGE);
    expect(created).toHaveLength(2);
    expect(await w.meetings.findMeetingIdBySource('notion:morning')).toBe(created[0]?.meetingId);
    expect(await w.meetings.findMeetingIdBySource('notion:evening')).toBe(created[1]?.meetingId);
    expect(await w.meetings.findMeetingIdBySource('notion:idle')).toBeUndefined();
    expect(w.notion.boardLinks.map((l) => l.blockId)).toEqual(['morning', 'evening']);
  });

  it('ignores blocks whose recording has not started', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk', state: 'not_started', lastActivityAt: T0 });
    expect(await w.app.detectPage(PAGE)).toEqual([]);
    expect(await w.meetings.findMeetingIdBySource('notion:blk')).toBeUndefined();
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('picks up a meeting that ended within the recently-ended window', async () => {
    const w = setup({ recentlyEndedWindowSeconds: 600 });
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk', state: 'ended', lastActivityAt: T0 });
    w.clock.advance(600);
    expect(await w.app.detectPage(PAGE)).toHaveLength(1);
  });

  it('ignores a meeting that ended before the recently-ended window', async () => {
    const w = setup({ recentlyEndedWindowSeconds: 600 });
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk', state: 'ended', lastActivityAt: T0 });
    w.clock.advance(601);
    expect(await w.app.detectPage(PAGE)).toEqual([]);
  });

  it('ignores an ended meeting with unknown end time', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk', state: 'ended' });
    expect(await w.app.detectPage(PAGE)).toEqual([]);
  });

  it('finds a nested block when told where to look, and posts the link next to it', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'nested', parentId: 'column-1' });
    expect(await w.app.detectPage(PAGE)).toEqual([]);
    const created = await w.app.detectPage(PAGE, ['other', 'nested']);
    expect(created).toHaveLength(1);
    expect(await stored(w, handle(created[0]).id)).toMatchObject({ source: { type: 'notion', pageId: PAGE, blockId: 'nested' } });
    expect(w.notion.boardLinks).toMatchObject([{ pageId: PAGE, parentId: 'column-1', blockId: 'nested' }]);
  });

  it('posts the link into a full-page meeting note itself', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: PAGE, parentId: 'folder-page' });
    expect(await w.app.detectPage(PAGE)).toHaveLength(1);
    expect(w.notion.boardLinks).toMatchObject([{ parentId: PAGE, blockId: PAGE }]);
  });

  it('posts the link at the top of the page when the parent of the block is unknown', async () => {
    const w = setup();
    const block = { pageId: PAGE, blockId: 'blk', parentId: '', title: '', state: 'in_progress' as const, transcriptBlockId: '', lastActivityAt: '' };
    await w.app.ensureMeetingForBlock(block);
    expect(w.notion.boardLinks).toMatchObject([{ parentId: PAGE, blockId: 'blk' }]);
  });

  it('creates the meeting without a link when neither parent nor page of the block is known', async () => {
    const w = setup();
    const block = { pageId: '', blockId: 'blk', parentId: '', title: '', state: 'in_progress' as const, transcriptBlockId: '', lastActivityAt: '' };
    const { id } = handle(await w.app.ensureMeetingForBlock(block));
    expect(w.notion.boardLinks).toEqual([]);
    expect(w.log.entries).toMatchObject([{ level: 'warn', data: { meetingId: id, orgId: 'default' } }]);
    expect(w.scheduler.ticks).toEqual([{ meetingId: id, delaySeconds: 0, seq: 0 }]);
  });

  it('still creates the meeting and schedules ticks when posting the link fails', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    w.notion.failures.postBoardLink = new Error('notion 500');
    const created = await w.app.detectPage(PAGE);
    expect(created).toHaveLength(1);
    const { id } = handle(created[0]);
    expect((await stored(w, id)).status).toBe('live');
    expect(w.scheduler.ticks).toEqual([{ meetingId: id, delaySeconds: 0, seq: 0 }]);
    expect(w.log.entries).toMatchObject([{ level: 'warn', data: { meetingId: id, orgId: 'default', error: 'Error' } }]);
  });

  it('logs nothing when everything works', async () => {
    const w = setup();
    await notionMeeting(w);
    expect(w.log.entries).toEqual([]);
  });

  it('remembers at most ten callout blocks', async () => {
    const w = setup();
    w.notion.postBoardLink = async () => Array.from({ length: 12 }, (_, n) => `block-${n}`);
    const m = await notionMeeting(w);
    expect((await stored(w, m.id)).calloutBlockIds).toEqual(Array.from({ length: 10 }, (_, n) => `block-${n}`));
  });

  it('logs only that something failed when what was thrown is not an error', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    w.notion.postBoardLink = async () => {
      throw 'a string with a secret';
    };
    const { id } = handle((await w.app.detectPage(PAGE))[0]);
    expect(w.log.entries).toEqual([{ level: 'warn', message: expect.any(String), data: { meetingId: id, orgId: 'default', error: 'unknown' } }]);
  });

  it('caps the stored title', async () => {
    const w = setup();
    const { id } = await notionMeeting(w, 'x'.repeat(MAX_TITLE + 50));
    expect((await stored(w, id)).title).toBe('x'.repeat(MAX_TITLE));
  });

  it('ensures a meeting for a single block and reports what it created', async () => {
    const w = setup();
    const block = { pageId: PAGE, blockId: 'blk', parentId: PAGE, title: 'T', state: 'in_progress' as const, transcriptBlockId: '', lastActivityAt: '' };
    const created = await w.app.ensureMeetingForBlock(block);
    const { id, key } = handle(created);
    expect(created).toEqual({ meetingId: id, url: `https://board.example/#/m/${id}/${key}` });
    expect(await w.app.ensureMeetingForBlock(block)).toBeUndefined();
  });

  it('sweeps the 20 most recent blocks', async () => {
    const w = setup();
    for (let n = 0; n < 22; n += 1) {
      const lastActivityAt = `2026-01-01T00:00:${String(n).padStart(2, '0')}.000Z`;
      w.notion.addMeetingBlock({ pageId: `page-${n}`, blockId: `blk-${n}`, lastActivityAt });
    }
    const created = await w.app.sweep();
    expect(created).toHaveLength(20);
    expect(await w.meetings.findMeetingIdBySource('notion:blk-21')).toBeDefined();
    expect(await w.meetings.findMeetingIdBySource('notion:blk-1')).toBeUndefined();
    expect(w.scheduler.ticks).toHaveLength(20);
  });
});

describe('manual meeting creation', () => {
  it('requires the admin key or a push token', async () => {
    const w = setup();
    await expectAppError(w.app.createMeetingManually('wrong', {}), 'unauthorized');
    await expectAppError(w.app.createMeetingManually(undefined, {}), 'unauthorized');
    await expectAppError(w.app.createMeetingManually('', {}), 'unauthorized');
    await expectAppError(w.app.createMeetingManually(ADMIN.slice(0, -1), {}), 'unauthorized');
    await expectAppError(w.app.createMeetingManually(`${ADMIN}x`, {}), 'unauthorized');
    expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
  });

  it('is disabled when no admin key is configured', async () => {
    const w = setup({ adminKey: '' });
    await expectAppError(w.app.createMeetingManually('', {}), 'unauthorized');
    await expectAppError(w.app.setupInfo(''), 'unauthorized');
  });

  it('refuses to start with an admin key that is too short to be a secret', () => {
    const world = createMemoryWorld();
    expect(() => createApp(world, defaultConfig({ adminKey: 'x'.repeat(31) }))).toThrow(/admin key/);
    expect(() => createApp(world, defaultConfig({ adminKey: 'x'.repeat(32) }))).not.toThrow();
  });

  it('creates a push-source meeting when no Notion page is given', async () => {
    const w = setup();
    const created = await w.app.createMeetingManually(ADMIN, { title: '  Standup  ' });
    const { id, key } = handle(created);
    expect(created).toEqual({ meetingId: id, url: `https://board.example/#/m/${id}/${key}` });
    expect(await stored(w, id)).toMatchObject({ title: 'Standup', source: { type: 'push' }, status: 'live', calloutBlockIds: [], writeCount: 0 });
    expect(w.scheduler.ticks).toEqual([{ meetingId: id, delaySeconds: 0, seq: 0 }]);
    expect(w.notion.calls).toEqual([]);
  });

  it('creates an untitled push-source meeting', async () => {
    const w = setup();
    const created = await w.app.createMeetingManually(ADMIN, {});
    expect((await stored(w, created.meetingId)).title).toBe('');
  });

  it('binds a recording Notion page given as URL', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk', title: 'Planning' });
    const url = `https://www.notion.so/acme/Planning-${PAGE.replaceAll('-', '')}`;
    const created = await w.app.createMeetingManually(ADMIN, { notionPage: url });
    expect(await w.meetings.findMeetingIdBySource('notion:blk')).toBe(created.meetingId);
    expect(await stored(w, created.meetingId)).toMatchObject({ title: 'Planning', source: { type: 'notion', pageId: PAGE, blockId: 'blk' } });
    expect(w.notion.boardLinks).toEqual([{ pageId: PAGE, parentId: PAGE, blockId: 'blk', url: created.url, calloutBlockIds: ['callout-1'] }]);
    expect(w.scheduler.ticks).toEqual([{ meetingId: created.meetingId, delaySeconds: 0, seq: 0 }]);
  });

  it('prefers an explicit title over the block title', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk', title: 'Planning' });
    const created = await w.app.createMeetingManually(ADMIN, { notionPage: PAGE, title: ' Q3 planning ' });
    expect((await stored(w, created.meetingId)).title).toBe('Q3 planning');
  });

  it('rejects something that is not a Notion page reference', async () => {
    const w = setup();
    await expectAppError(w.app.createMeetingManually(ADMIN, { notionPage: 'not a page' }), 'invalid');
  });

  it('reports not found when the page holds no meeting block', async () => {
    const w = setup();
    await expectAppError(w.app.createMeetingManually(ADMIN, { notionPage: PAGE }), 'not_found');
  });

  it('reports a conflict when every block of the page already has a board', async () => {
    const w = setup();
    await notionMeeting(w);
    await expectAppError(w.app.createMeetingManually(ADMIN, { notionPage: PAGE }), 'conflict');
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('reports a conflict when it loses the creation race', async () => {
    const w = setup();
    await notionMeeting(w);
    w.meetings.findMeetingIdBySource = async () => undefined;
    await expectAppError(w.app.createMeetingManually(ADMIN, { notionPage: PAGE }), 'conflict');
  });

  it('picks the recording block among the blocks without a board', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'done', state: 'ended', lastActivityAt: T0 });
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'running-1' });
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'running-2' });
    w.meetings.findMeetingIdBySource = async (sourceKey) => (sourceKey === 'notion:running-1' ? 'taken' : undefined);
    const created = await w.app.createMeetingManually(ADMIN, { notionPage: PAGE });
    w.meetings.findMeetingIdBySource = MemoryMeetingRepository.prototype.findMeetingIdBySource;
    expect(await w.meetings.findMeetingIdBySource('notion:running-2')).toBe(created.meetingId);
    expect(await w.meetings.findMeetingIdBySource('notion:done')).toBeUndefined();
  });

  it('takes a block that ended recently when none is recording', async () => {
    const w = setup({ recentlyEndedWindowSeconds: 600 });
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'old-1', state: 'ended', lastActivityAt: T0 });
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'old-2', state: 'ended', lastActivityAt: T0 });
    w.clock.advance(600);
    const first = await w.app.createMeetingManually(ADMIN, { notionPage: PAGE });
    const second = await w.app.createMeetingManually(ADMIN, { notionPage: PAGE });
    expect(await w.meetings.findMeetingIdBySource('notion:old-1')).toBe(first.meetingId);
    expect(await w.meetings.findMeetingIdBySource('notion:old-2')).toBe(second.meetingId);
  });

  it('never binds a block that is not recording and did not end recently, whatever else is on the page', async () => {
    const w = setup({ recentlyEndedWindowSeconds: 600 });
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'idle', state: 'not_started', lastActivityAt: T0 });
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'long-ago', state: 'ended', lastActivityAt: T0 });
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'undated', state: 'ended' });
    w.clock.advance(601);
    await expectAppError(w.app.createMeetingManually(ADMIN, { notionPage: PAGE }), 'conflict');
    expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
    expect(w.notion.calls).toEqual([]);
  });
});

describe('push tokens', () => {
  async function token(w: World, label = 'recorder'): Promise<{ id: string; token: string }> {
    return w.app.createPushToken(ADMIN, label);
  }

  it('are managed with the admin key only', async () => {
    const w = setup();
    const made = await token(w);
    for (const key of [undefined, 'nope', made.token]) {
      await expectAppError(w.app.createPushToken(key, 'x'), 'unauthorized');
      await expectAppError(w.app.listPushTokens(key), 'unauthorized');
      await expectAppError(w.app.deletePushToken(key, made.id), 'unauthorized');
    }
    expect((await w.app.listPushTokens(ADMIN)).tokens).toHaveLength(1);
  });

  it('hands the token out once and stores only its hash', async () => {
    const w = setup();
    w.clock.advance(5);
    const made = await token(w, '  会議室A  ');
    // The token is `<id>.<secret>`; only a hash of it is stored.
    expect(made.token.startsWith(`${made.id}.`)).toBe(true);
    const secret = made.token.slice(made.id.length + 1);
    expect(secret).not.toBe('');
    expect(JSON.parse((await w.config.get(`push:${made.id}`)) as string)).toEqual({ hash: hashKey(made.token), label: '会議室A', createdAt: at(5) });
    expect(JSON.stringify(await w.config.list(''))).not.toContain(secret);
    expect(w.log.entries).toEqual([{ level: 'info', message: expect.any(String), data: { id: made.id } }]);
  });

  it('caps the label', async () => {
    const w = setup();
    await token(w, 'x'.repeat(150));
    expect((await w.app.listPushTokens(ADMIN)).tokens[0]?.label).toBe('x'.repeat(100));
  });

  it('lists ids, labels and times, oldest first, never the secret', async () => {
    const w = setup();
    const first = await token(w, 'first');
    const twin = await token(w, 'twin of first');
    w.clock.advance(10);
    const second = await token(w, 'second');
    w.clock.advance(10);
    await w.app.createMeetingManually(second.token, { title: 'x' });
    const listed = await w.app.listPushTokens(ADMIN);
    expect(listed).toEqual({
      tokens: [
        { id: first.id, label: 'first', createdAt: T0, lastUsedAt: '' },
        { id: twin.id, label: 'twin of first', createdAt: T0, lastUsedAt: '' },
        { id: second.id, label: 'second', createdAt: at(10), lastUsedAt: at(20) },
      ],
    });
    expect(JSON.stringify(listed)).not.toContain(second.token);
  });

  it('orders tokens made at the same instant by id', async () => {
    const w = setup();
    // The store lists keys in its own order; the answer must not depend on it.
    await w.config.set('push:b', JSON.stringify({ hash: 'h', label: 'B', createdAt: T0 }));
    await w.config.set('push:a', JSON.stringify({ hash: 'h', label: 'A', createdAt: T0 }));
    await w.config.set('push:c', JSON.stringify({ hash: 'h', label: 'C', createdAt: '2025-01-01T00:00:00.000Z' }));
    w.config.list = async () => [
      { key: 'push:b', value: (await w.config.get('push:b')) as string },
      { key: 'push:a', value: (await w.config.get('push:a')) as string },
      { key: 'push:c', value: (await w.config.get('push:c')) as string },
    ];
    expect((await w.app.listPushTokens(ADMIN)).tokens.map((t) => t.id)).toEqual(['c', 'a', 'b']);
  });

  it('creates push meetings, title only', async () => {
    const w = setup();
    const { token: pushToken } = await token(w);
    const created = await w.app.createMeetingManually(pushToken, { title: ' Standup ' });
    expect(await stored(w, created.meetingId)).toMatchObject({ title: 'Standup', source: { type: 'push' } });
    // The token is not a meeting key and not an admin key.
    await expectAppError(w.app.getSnapshot(created.meetingId, pushToken), 'not_found');
    await expectAppError(w.app.setupInfo(pushToken), 'unauthorized');
    await expectAppError(w.app.rotateKeys(created.meetingId, pushToken), 'not_found');
    await expectAppError(w.app.deleteMeeting(created.meetingId, pushToken), 'not_found');
  });

  it('may not bind Notion pages, and such an attempt costs no quota', async () => {
    const w = setup();
    const { id, token: pushToken } = await token(w);
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    await expectAppError(w.app.createMeetingManually(pushToken, { notionPage: PAGE }), 'forbidden');
    await expectAppError(w.app.createMeetingManually(pushToken, { notionPage: PAGE, title: 'x' }), 'forbidden');
    expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
    expect(await w.config.get(`pushuse:${id}`)).toBeUndefined();
  });

  it('rejects a token with a wrong secret, an unknown id or a hostile shape', async () => {
    const w = setup();
    const { id, token: pushToken } = await token(w);
    const gets: string[] = [];
    const get = w.config.get.bind(w.config);
    w.config.get = async (key) => {
      gets.push(key);
      return get(key);
    };
    for (const bad of [`${id}.wrong`, id, `${id}.`, `ghost.${pushToken.split('.')[1]}`, `.${pushToken}`, `${pushToken}.x`, `${pushToken}x`, '__proto__.x', 'a/b.c', `${'x'.repeat(65)}.y`]) {
      await expectAppError(w.app.createMeetingManually(bad, { title: 'x' }), 'unauthorized');
    }
    expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
    // Only well-formed ids are ever looked up.
    expect(new Set(gets)).toEqual(new Set([`push:${id}`, 'push:ghost', 'push:__proto__']));
  });

  it('stops working the moment it is deleted', async () => {
    const w = setup();
    const keep = await token(w, 'keep');
    const gone = await token(w, 'gone');
    await w.app.createMeetingManually(gone.token, {});
    w.log.entries.length = 0;
    await w.app.deletePushToken(ADMIN, gone.id);
    expect(w.log.entries).toEqual([{ level: 'info', message: expect.any(String), data: { id: gone.id } }]);
    await expectAppError(w.app.createMeetingManually(gone.token, {}), 'unauthorized');
    expect((await w.app.listPushTokens(ADMIN)).tokens.map((t) => t.id)).toEqual([keep.id]);
    expect((await w.config.list('push')).map((entry) => entry.key)).toEqual([`push:${keep.id}`]);
    await w.app.createMeetingManually(keep.token, {});
  });

  it('deletes idempotently and touches nothing for an id it never handed out', async () => {
    const w = setup();
    const made = await token(w);
    w.log.entries.length = 0;
    await w.app.deletePushToken(ADMIN, 'ghost');
    await w.app.deletePushToken(ADMIN, 'ghost');
    const deleted: string[] = [];
    w.config.delete = async (key) => void deleted.push(key);
    await w.app.deletePushToken(ADMIN, '../notion.verificationToken');
    await w.app.deletePushToken(ADMIN, '');
    expect(deleted).toEqual([]);
    expect(w.log.entries).toHaveLength(2);
    expect((await w.app.listPushTokens(ADMIN)).tokens.map((t) => t.id)).toEqual([made.id]);
  });

  it('allows 20 meetings per token per UTC day', async () => {
    const w = setup();
    w.clock.advance(23 * HOURS);
    const one = await token(w, 'one');
    const two = await token(w, 'two');
    for (let n = 0; n < 20; n += 1) await w.app.createMeetingManually(one.token, {});
    await expectAppError(w.app.createMeetingManually(one.token, {}), 'rate_limited');
    expect(await w.meetings.listLiveMeetingIds()).toHaveLength(20);
    // Another token has its own quota, and the admin none.
    await w.app.createMeetingManually(two.token, {});
    await w.app.createMeetingManually(ADMIN, {});
    w.clock.advance(HOURS - 1);
    await expectAppError(w.app.createMeetingManually(one.token, {}), 'rate_limited');
    // A new UTC day.
    w.clock.advance(1);
    await w.app.createMeetingManually(one.token, {});
    expect(await w.config.get(`pushuse:${one.id}`)).toBe(at(24 * HOURS));
  });

  it('allows at most 50 tokens to exist', async () => {
    const w = setup();
    const first = await token(w, 't0');
    for (let n = 1; n < 50; n += 1) await token(w, `t${n}`);
    expect(await failure(token(w, 'one too many'))).toMatchObject({ code: 'full' });
    await w.app.deletePushToken(ADMIN, first.id);
    await token(w, 'fits again');
    expect((await w.app.listPushTokens(ADMIN)).tokens).toHaveLength(50);
  });
});

describe('setup info', () => {
  it('requires the admin key', async () => {
    const w = setup();
    await expectAppError(w.app.setupInfo('nope'), 'unauthorized');
    await expectAppError(w.app.setupInfo(undefined), 'unauthorized');
  });

  it('never shows a webhook URL: the secret path is handed out by arming only (second audit, N4)', async () => {
    const w = setup({ apiBaseUrl: 'https://api.example' });
    expect(await w.app.setupInfo(ADMIN)).toStrictEqual({ webhookPathConfigured: false, verificationTokenStored: false });
    await handshake(w);
    expect(await w.app.setupInfo(ADMIN)).toStrictEqual({
      webhookPathConfigured: true,
      verificationTokenStored: true,
      verificationToken: TOKEN,
    });
  });
});

describe('tick: transcript', () => {
  it('does nothing for an unknown meeting', async () => {
    const w = setup();
    await tick(w, 'ghost');
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('stores new transcript segments and schedules the next tick', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.clock.advance(10);
    w.notion.appendTranscript('blk', 'おはようございます', '田中');
    w.notion.appendTranscript('blk', '始めましょう');

    await tick(w, m.id);

    expect(await w.app.getTranscript(m.id, m.key)).toEqual({
      segments: [
        { seq: 1, sourceId: 'blk-s1', speaker: '田中', text: 'おはようございます' },
        { seq: 2, sourceId: 'blk-s2', speaker: '', text: '始めましょう' },
      ],
      more: false,
    });
    const now = '2026-01-01T00:00:10.000Z';
    expect(await stored(w, m.id)).toMatchObject({ lastSeq: 2, lastTranscriptAt: now, updatedAt: now, revision: 0, writeCount: 3 });
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 1 }]);
    expect(w.summarizer.inputs).toEqual([]);
  });

  it('uses the configured poll interval', async () => {
    const w = setup({ pollIntervalSeconds: 7 });
    const m = await notionMeeting(w);
    await tick(w, m.id);
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 7, seq: 1 }]);
  });

  it('stores a refined segment as a new version and serves only the latest', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    const first = w.notion.appendTranscript('blk', 'きょうわ');
    w.notion.appendTranscript('blk', '進捗です');
    await tick(w, m.id);
    w.notion.editTranscript('blk', first, '今日は');
    await tick(w, m.id);

    expect(await w.app.getTranscript(m.id, m.key)).toEqual({
      segments: [
        { seq: 2, sourceId: 'blk-s2', speaker: '', text: '進捗です' },
        { seq: 3, sourceId: 'blk-s1', speaker: '', text: '今日は' },
      ],
      more: false,
    });
    expect(await w.meetings.listSegments(m.id)).toHaveLength(3);
    expect((await stored(w, m.id)).lastSeq).toBe(3);
  });

  it('only renews the tick lease when the transcript did not change', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', 'hello');
    await tick(w, m.id);
    const before = await stored(w, m.id);
    w.clock.advance(15);
    await tick(w, m.id);
    expect(await stored(w, m.id)).toEqual({
      ...before,
      tickSeq: 2,
      tickClaimedAt: at(15),
      updatedAt: at(15),
      writeCount: before.writeCount + 1,
    });
    expect(w.scheduler.ticks).toHaveLength(2);
  });

  it('publishes a changed title', async () => {
    const w = setup();
    const m = await notionMeeting(w, 'Untitled');
    await connect(w, m, 'c1');
    w.notion.updateBlock('blk', { title: 'Roadmap review' });

    await tick(w, m.id);

    expect(await stored(w, m.id)).toMatchObject({ title: 'Roadmap review', revision: 1, lastTranscriptAt: T0 });
    expect(w.broadcaster.messagesFor('c1')).toEqual([
      { type: 'patch', meetingId: m.id, revision: 1, items: [], meeting: expect.objectContaining({ title: 'Roadmap review', revision: 1 }) },
    ]);
  });

  it('keeps the title when Notion reports none', async () => {
    const w = setup();
    const m = await notionMeeting(w, 'Weekly sync');
    w.notion.updateBlock('blk', { title: '' });
    await tick(w, m.id);
    expect(await stored(w, m.id)).toMatchObject({ title: 'Weekly sync', revision: 0, writeCount: 2 });
  });

  it('does not treat an over-long title as changed on every tick', async () => {
    const w = setup();
    const m = await notionMeeting(w, 'x'.repeat(MAX_TITLE + 1));
    await connect(w, m, 'c1');
    await tick(w, m.id);
    expect((await stored(w, m.id)).revision).toBe(0);
    expect(w.broadcaster.sent).toEqual([]);
  });

  it('keeps ticking and changes nothing when Notion cannot be read', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(500));
    w.notion.failures.fetchTranscript = new Error('rate limited');
    const before = await stored(w, m.id);

    await tick(w, m.id);

    expect(await stored(w, m.id)).toEqual({ ...before, tickSeq: 1, tickClaimedAt: T0, writeCount: 2 });
    expect(w.summarizer.inputs).toEqual([]);
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 1 }]);
    expect(w.log.entries).toMatchObject([{ level: 'warn', data: { meetingId: m.id, orgId: 'default', error: 'Error' } }]);
  });

  it('still ends a meeting whose Notion block stays unreadable', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.failures.fetchTranscript = new Error('block deleted');
    w.clock.advance(1799);
    await tick(w, m.id);
    expect((await stored(w, m.id)).status).toBe('live');
    w.scheduler.drain();
    w.clock.advance(1);
    await tick(w, m.id);
    expect((await stored(w, m.id)).status).toBe('ended');
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('still stores the transcript when a human edit lands during the bookkeeping commit', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', 'hello');
    // Commit 1 claims the tick; the edit lands right before commit 2 (the transcript bookkeeping).
    beforeNextCommit(w, () => w.app.applyOp(m.id, m.key, 'Ann', { op: 'add', kind: 'topic', text: 'Budget' }), 1);

    await tick(w, m.id);

    expect(await stored(w, m.id)).toMatchObject({ lastSeq: 1, revision: 1, itemCounter: 1, writeCount: 4 });
    expect((await w.app.getTranscript(m.id, m.key)).segments).toHaveLength(1);
  });

});

describe('tick: one chain per meeting', () => {
  it('hands the next sequence number on to its successor', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.clock.advance(5);
    await w.app.tick(m.id, 0);
    expect(w.scheduler.drain()).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 1 }]);
    expect(await stored(w, m.id)).toMatchObject({ tickSeq: 1, tickClaimedAt: at(5) });
    w.clock.advance(15);
    await w.app.tick(m.id, 1);
    expect(w.scheduler.drain()).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 2 }]);
    expect(await stored(w, m.id)).toMatchObject({ tickSeq: 2, tickClaimedAt: at(20) });
  });

  it('acts on a tick message only once, however often it is delivered', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(600));
    await w.app.tick(m.id, 0);
    const after = await stored(w, m.id);
    w.notion.appendTranscript('blk', chars(600));

    await w.app.tick(m.id, 0);
    await w.app.tick(m.id, 0);

    expect(await stored(w, m.id)).toEqual(after);
    expect(w.summarizer.inputs).toHaveLength(1);
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 1 }]);
    expect(w.log.entries).toEqual([]);
  });

  it('drops stale messages and messages from the future, however old the lease', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await w.app.tick(m.id, 0);
    await w.app.tick(m.id, 1);
    await w.app.tick(m.id, 2);
    w.scheduler.drain();
    const after = await stored(w, m.id);
    w.clock.advance(100_000 - 14400);

    for (const seq of [0, 1, 4, 7]) await w.app.tick(m.id, seq);

    expect(await stored(w, m.id)).toEqual(after);
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('lets only one of two racing deliveries of the same tick through', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(600));
    // The duplicate claims the tick while the first delivery is about to.
    beforeNextCommit(w, () => w.app.tick(m.id, 0));

    await w.app.tick(m.id, 0);

    expect(w.summarizer.inputs).toHaveLength(1);
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 1 }]);
    expect(await stored(w, m.id)).toMatchObject({ tickSeq: 1 });
  });

  it('claims the tick on fresh state when another writer wins the race', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    beforeNextCommit(w, () => w.app.applyOp(m.id, m.key, 'Ann', { op: 'add', kind: 'topic', text: 'Budget' }));
    await w.app.tick(m.id, 0);
    expect(await stored(w, m.id)).toMatchObject({ tickSeq: 1, itemCounter: 1, revision: 1, writeCount: 3 });
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 1 }]);
  });

  it('fails with busy, without doing any work, when it cannot claim the tick in 65 attempts', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', 'hello');
    const counter = loseCommits(w, Number.POSITIVE_INFINITY);
    await expectAppError(w.app.tick(m.id, 0), 'busy');
    expect(counter.attempts).toBe(65);
    expect(await w.meetings.listSegments(m.id)).toEqual([]);
    expect(w.scheduler.ticks).toEqual([]);
    // Nothing was claimed: the redelivered message is taken as it is.
    expect((await stored(w, m.id)).tickSeq).toBe(0);
  });

  it('logs an unexpected failure of its work and still schedules the next tick', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.meetings.listSegments = async () => {
      throw new Error('database down');
    };

    await w.app.tick(m.id, 0);

    expect(w.log.entries).toMatchObject([{ level: 'error', data: { meetingId: m.id, orgId: 'default', seq: 0, error: 'Error' } }]);
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 1 }]);
  });

  it('carries on with the next tick when its bookkeeping keeps losing the commit race', async () => {
    const w = setup({ pollIntervalSeconds: 9 });
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', 'hello');
    const counter = loseCommits(w, Number.POSITIVE_INFINITY, 1);

    await w.app.tick(m.id, 0);

    expect(counter.attempts).toBe(66);
    expect(await w.meetings.listSegments(m.id)).toEqual([]);
    expect(w.log.entries).toMatchObject([{ level: 'error', data: { meetingId: m.id, orgId: 'default', error: 'Error' } }]);
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 9, seq: 1 }]);
  });

  it('tries again to end the meeting on the next tick when ending it failed', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.endMeeting(m.id, m.key);
    w.scheduler.drain();
    loseCommits(w, 65, 1);

    await tick(w, m.id);
    expect((await stored(w, m.id)).status).toBe('live');
    expect(w.scheduler.drain()).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 1 }]);

    await tick(w, m.id);
    expect((await stored(w, m.id)).status).toBe('ended');
    expect(w.scheduler.ticks).toEqual([]);
  });

  describe('when the next tick could not be scheduled', () => {
    async function brokenTick(overrides: Partial<AppConfig> = {}) {
      const w = setup(overrides);
      const m = await notionMeeting(w);
      w.scheduler.failWith = new Error('queue down');
      await expect(w.app.tick(m.id, 0)).rejects.toThrow('queue down');
      w.scheduler.failWith = undefined;
      return { w, m };
    }

    it('fails, so that the queue delivers the message again', async () => {
      const { w, m } = await brokenTick();
      expect(await stored(w, m.id)).toMatchObject({ status: 'live', tickSeq: 1, tickClaimedAt: T0 });
      expect(w.log.entries).toEqual([]);
    });

    it('ignores the redelivery while the lease of the first attempt is running', async () => {
      const { w, m } = await brokenTick();
      const before = await stored(w, m.id);
      w.clock.advance(149);
      await w.app.tick(m.id, 0);
      expect(await stored(w, m.id)).toEqual(before);
      expect(w.scheduler.ticks).toEqual([]);
    });

    it('runs the redelivered tick once the lease ran out, continuing the same chain', async () => {
      const { w, m } = await brokenTick();
      w.notion.appendTranscript('blk', 'hello');
      w.clock.advance(150);

      await w.app.tick(m.id, 0);

      expect(await stored(w, m.id)).toMatchObject({ tickSeq: 1, tickClaimedAt: at(150), lastSeq: 1 });
      expect(w.scheduler.drain()).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 1 }]);
      // The lease was renewed: a second redelivery is a duplicate again.
      w.clock.advance(149);
      await w.app.tick(m.id, 0);
      expect(w.scheduler.ticks).toEqual([]);
    });

    it('honours the configured lease', async () => {
      const { w, m } = await brokenTick({ tickLeaseSeconds: 20 });
      w.clock.advance(19);
      await w.app.tick(m.id, 0);
      expect(w.scheduler.ticks).toEqual([]);
      w.clock.advance(1);
      await w.app.tick(m.id, 0);
      expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 1 }]);
    });
  });
});

describe('tick: summarization', () => {
  it('waits while little new transcript has arrived', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(599));
    w.clock.advance(59);
    await tick(w, m.id);
    expect(w.summarizer.inputs).toEqual([]);
    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 0, lastSummarizedAt: '' });
  });

  it('summarizes once enough new text has accumulated across segments', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(300));
    w.notion.appendTranscript('blk', chars(300));
    await tick(w, m.id);
    expect(w.summarizer.inputs).toHaveLength(1);
  });

  it('honours the configured character threshold', async () => {
    const w = setup({ summarize: { minChars: 10, maxWaitSeconds: 45 } });
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(10));
    await tick(w, m.id);
    expect(w.summarizer.inputs).toHaveLength(1);
  });

  it('summarizes a small backlog once the maximum wait since creation has passed', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', 'short');
    w.clock.advance(60);
    await tick(w, m.id);
    expect(w.summarizer.inputs).toHaveLength(1);
  });

  it('measures the maximum wait from the previous summarization', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.clock.advance(100);
    w.notion.appendTranscript('blk', 'first');
    await tick(w, m.id); // summarized at +100s
    w.notion.appendTranscript('blk', 'second');
    w.clock.advance(59);
    await tick(w, m.id);
    expect(w.summarizer.inputs).toHaveLength(1);
    w.clock.advance(1);
    await tick(w, m.id);
    expect(w.summarizer.inputs).toHaveLength(2);
  });

  it('counts only text that was not summarized yet', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(600));
    await tick(w, m.id);
    w.notion.appendTranscript('blk', chars(100));
    await tick(w, m.id);
    expect(w.summarizer.inputs).toHaveLength(1);
  });

  it('gives the summarizer the board, recent context and the new segments', async () => {
    const w = setup({ contextChars: 450 });
    const m = await notionMeeting(w, 'Weekly sync');
    for (const n of [1, 2, 3]) w.notion.appendTranscript('blk', `old ${n} ${chars(200)}`);
    w.summarizer.enqueue({ summary: '進行中', ops: [{ op: 'add', kind: 'topic', text: '予算' }, { op: 'add', kind: 'fact', text: '却下' }] });
    await tick(w, m.id);
    await w.app.applyOp(m.id, m.key, 'Ann', { op: 'delete', id: 'i2', baseVersion: 1 });
    w.notion.appendTranscript('blk', `new 1 ${chars(300)}`);
    w.notion.appendTranscript('blk', `new 2 ${chars(300)}`);

    await tick(w, m.id);

    const input = w.summarizer.inputs[1];
    expect(input).toMatchObject({ meetingTitle: 'Weekly sync', summary: '進行中', final: false });
    expect(input?.items.map((i) => [i.id, i.text, i.deleted])).toEqual([
      ['i1', '予算', false],
      ['i2', '却下', true],
    ]);
    // Of the three old segments (206 characters each) only the newest two fit into 450.
    expect(input?.contextSegments.map((s) => s.seq)).toEqual([2, 3]);
    expect(input?.newSegments).toEqual([
      { seq: 4, sourceId: 'blk-s4', speaker: '', text: `new 1 ${chars(300)}` },
      { seq: 5, sourceId: 'blk-s5', speaker: '', text: `new 2 ${chars(300)}` },
    ]);
    expect(w.summarizer.inputs[0]).toMatchObject({ summary: '', items: [], contextSegments: [] });
    expect(w.summarizer.inputs[0]?.newSegments.map((s) => s.seq)).toEqual([1, 2, 3]);
  });

  it('passes everything summarized so far as context when it fits into the configured characters', async () => {
    const w = setup({ contextChars: 1500 });
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(600));
    await tick(w, m.id);
    w.notion.appendTranscript('blk', chars(600));
    await tick(w, m.id);
    expect(w.summarizer.inputs[1]?.contextSegments.map((s) => s.seq)).toEqual([1]);
  });

  it('fills the context up to exactly the configured characters, and not one character more', async () => {
    const fill = async (contextChars: number) => {
      const w = setup({ contextChars });
      const m = await notionMeeting(w);
      w.notion.appendTranscript('blk', chars(300));
      w.notion.appendTranscript('blk', chars(300));
      await tick(w, m.id);
      w.notion.appendTranscript('blk', chars(600));
      await tick(w, m.id);
      return w.summarizer.inputs[1]?.contextSegments.map((s) => s.seq);
    };
    expect(await fill(600)).toEqual([1, 2]);
    expect(await fill(599)).toEqual([2]);
    expect(await fill(300)).toEqual([2]);
    expect(await fill(299)).toEqual([]);
  });

  it('passes no context when configured with zero context characters', async () => {
    const w = setup({ contextChars: 0 });
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(600));
    await tick(w, m.id);
    w.notion.appendTranscript('blk', chars(600));
    await tick(w, m.id);
    expect(w.summarizer.inputs[1]?.contextSegments).toEqual([]);
  });

  it('passes no context at all when the newest summarized segment alone is longer than the budget', async () => {
    const w = setup({ contextChars: 700 });
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(300));
    w.notion.appendTranscript('blk', chars(800));
    await tick(w, m.id);
    w.notion.appendTranscript('blk', chars(600));
    await tick(w, m.id);
    // The 300 character segment would fit, but it is not adjacent to the new lines any more.
    expect(w.summarizer.inputs[1]?.contextSegments).toEqual([]);
  });

  it('applies the AI result to the board and pushes it to viewers', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await connect(w, m, 'c1');
    w.clock.advance(30);
    w.notion.appendTranscript('blk', chars(600));
    w.notion.appendTranscript('blk', chars(5));
    w.summarizer.enqueue({ summary: '金曜リリースで合意', ops: [{ op: 'add', kind: 'fact', text: '金曜にリリース' }] });

    await tick(w, m.id);

    const now = '2026-01-01T00:00:30.000Z';
    const snapshot = await w.app.getSnapshot(m.id, m.key);
    expect(snapshot.meeting).toMatchObject({ summary: '金曜リリースで合意', revision: 1 });
    expect(snapshot.items).toMatchObject([
      { id: 'i1', kind: 'fact', text: '金曜にリリース', status: '', origin: 'ai', updatedBy: 'AI', version: 1, updatedAt: now },
    ]);
    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 2, lastSummarizedAt: now, itemCounter: 1, writeCount: 6, llmCalls: 1 });
    expect(w.broadcaster.messagesFor('c1')).toEqual([
      {
        type: 'patch',
        meetingId: m.id,
        revision: 1,
        items: snapshot.items,
        meeting: expect.objectContaining({ summary: '金曜リリースで合意' }),
      },
    ]);
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 1 }]);
  });

  it('sends item-only patches when the summary stays the same', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await connect(w, m, 'c1');
    w.notion.appendTranscript('blk', chars(600));
    w.summarizer.enqueue(addDecision('金曜にリリース'));
    await tick(w, m.id);
    expect(w.broadcaster.messagesFor('c1')).toHaveLength(1);
    expect(w.broadcaster.messagesFor('c1')[0]).not.toHaveProperty('meeting');
  });

  it('marks the transcript as summarized without a new revision when the AI changes nothing', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await connect(w, m, 'c1');
    w.notion.appendTranscript('blk', chars(600));

    await tick(w, m.id);

    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 1, lastSummarizedAt: T0, revision: 0 });
    expect(w.broadcaster.sent).toEqual([]);
    expect(w.log.entries).toEqual([]);
  });

  it('logs AI operations that could not be applied', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(600));
    w.summarizer.enqueue({ ops: [{ op: 'remove', id: 'i404' }] });
    await tick(w, m.id);
    expect(w.log.entries).toMatchObject([{ level: 'info', data: { meetingId: m.id, orgId: 'default', index: 0, reason: 'not_found' } }]);
  });

  it('applies the AI result on top of a human edit made while the model was thinking', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(600));
    w.summarizer.enqueue(addDecision('金曜にリリース'));
    await tick(w, m.id);
    w.notion.appendTranscript('blk', chars(600));
    w.summarizer.enqueue(async () => {
      await w.app.applyOp(m.id, m.key, 'Ann', { op: 'update', id: 'i1', baseVersion: 1, fields: { text: '月曜にリリース' } });
      return { ops: [{ op: 'update', id: 'i1', fields: { text: '火曜にリリース', detail: 'QA後' } }] };
    });

    await tick(w, m.id);

    const [item] = (await w.app.getSnapshot(m.id, m.key)).items;
    expect(item).toMatchObject({ text: '月曜にリリース', detail: 'QA後', lockedFields: ['text'], version: 3 });
    expect(await stored(w, m.id)).toMatchObject({ revision: 3, summarizedSeq: 2 });
  });

  it('retries the AI commit on fresh state when a human edit wins the race', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await connect(w, m, 'c1');
    w.notion.appendTranscript('blk', chars(600));
    w.summarizer.enqueue(addDecision('金曜にリリース'));
    await tick(w, m.id);
    w.notion.appendTranscript('blk', chars(600));
    w.summarizer.enqueue(() => {
      beforeNextCommit(w, () =>
        w.app.applyOp(m.id, m.key, 'Ann', { op: 'update', id: 'i1', baseVersion: 1, fields: { text: '月曜にリリース' } }),
      );
      return { summary: '日程を調整', ops: [{ op: 'update', id: 'i1', fields: { text: '火曜にリリース', detail: 'QA後' } }] };
    });

    await tick(w, m.id);

    const snapshot = await w.app.getSnapshot(m.id, m.key);
    expect(snapshot.items[0]).toMatchObject({ text: '月曜にリリース', detail: 'QA後', updatedBy: 'AI', version: 3 });
    expect(snapshot.meeting).toMatchObject({ summary: '日程を調整', revision: 3 });
    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 2 });
    expect(patchesFor(w, 'c1').map((p) => p.revision)).toEqual([1, 2, 3]);
  });

  it('discards an AI result for transcript that an overlapping tick digested meanwhile', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.ingestSegments(m.id, m.key, [{ sourceId: 'a', speaker: '', text: chars(600) }]);
    w.summarizer.enqueue(
      async () => {
        // Another tick digests the same segment while this one is still waiting for the model.
        await tick(w, m.id);
        return addDecision('二重の決定');
      },
      addDecision('金曜にリリース'),
    );

    await tick(w, m.id);

    expect((await w.app.getSnapshot(m.id, m.key)).items.map((i) => i.text)).toEqual(['金曜にリリース']);
    // The discarded call was made, and paid for, all the same.
    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 1, revision: 1, itemCounter: 1, llmCalls: 2 });
  });

  it('never moves the summarized mark backwards', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.ingestSegments(m.id, m.key, [{ sourceId: 'a', speaker: '', text: chars(600) }]);
    w.summarizer.enqueue(async () => {
      // A newer pass completes while this one is still waiting for the model.
      await w.app.ingestSegments(m.id, m.key, [{ sourceId: 'b', speaker: '', text: chars(600) }]);
      await tick(w, m.id);
      return addDecision('古い結果');
    });
    await tick(w, m.id);
    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 2, itemCounter: 0 });
  });

  it('does not count a summarizer failure for transcript that an overlapping tick digested meanwhile', async () => {
    const w = setup({ maxSummarizeFailures: 1 });
    const m = await pushMeeting(w);
    await w.app.ingestSegments(m.id, m.key, [{ sourceId: 'a', speaker: '', text: chars(600) }]);
    w.summarizer.enqueue(async () => {
      await tick(w, m.id);
      throw new Error('model overloaded');
    });

    await tick(w, m.id);

    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 1, summarizeFailures: 0, lastSummarizeAttemptAt: '', lastSummarizedAt: T0 });
    // The failed call still counts against the budget.
    expect(await stored(w, m.id)).toMatchObject({ llmCalls: 2, revision: 0 });
    expect(w.log.entries).toHaveLength(1);
  });
});

describe('tick: summarizer failures', () => {
  const failed = (message: string): Error => new Error(message);

  it('keeps the transcript pending, keeps ticking and backs off, doubling the wait with every failure', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(600));
    w.summarizer.enqueue(failed('model overloaded'), failed('still overloaded'), addDecision('金曜にリリース'));

    await tick(w, m.id);

    expect(await stored(w, m.id)).toMatchObject({
      status: 'live',
      summarizedSeq: 0,
      lastSummarizedAt: '',
      revision: 0,
      lastSeq: 1,
      summarizeFailures: 1,
      lastSummarizeAttemptAt: T0,
    });
    expect(w.scheduler.drain()).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 1 }]);
    expect(w.log.entries).toMatchObject([{ level: 'error', data: { meetingId: m.id, orgId: 'default', error: 'Error' } }]);

    w.clock.advance(119);
    await tick(w, m.id);
    expect(w.summarizer.inputs).toHaveLength(1);
    w.clock.advance(1);
    await tick(w, m.id);
    expect(w.summarizer.inputs).toHaveLength(2);
    expect(await stored(w, m.id)).toMatchObject({ summarizeFailures: 2, lastSummarizeAttemptAt: at(120), summarizedSeq: 0 });

    w.clock.advance(239);
    await tick(w, m.id);
    expect(w.summarizer.inputs).toHaveLength(2);
    w.clock.advance(1);
    await tick(w, m.id);

    expect(w.summarizer.inputs[2]?.newSegments.map((s) => s.seq)).toEqual([1]);
    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 1, revision: 1, summarizeFailures: 0 });
    expect(w.scheduler.ticks).toHaveLength(4);
    expect(w.log.entries).toHaveLength(2);
  });

  it('counts only failures in a row', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.summarizer.enqueue(failed('overloaded'), { ops: [] }, failed('overloaded again'));
    w.notion.appendTranscript('blk', chars(600));
    await tick(w, m.id);
    w.clock.advance(120);
    await tick(w, m.id);
    w.notion.appendTranscript('blk', chars(600));
    await tick(w, m.id);
    expect(w.summarizer.inputs).toHaveLength(3);
    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 1, summarizeFailures: 1, lastSummarizeAttemptAt: at(120) });
  });

  it('skips a stretch of transcript after three failures in a row, so that the board cannot freeze', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(600));
    w.notion.appendTranscript('blk', chars(600));
    w.summarizer.enqueue(failed('refused'), failed('refused'), failed('refused'), addDecision('次の話題'));
    await tick(w, m.id);
    w.clock.advance(120);
    await tick(w, m.id);
    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 0, summarizeFailures: 2 });
    expect(w.log.entries).toHaveLength(2);
    w.clock.advance(240);

    await tick(w, m.id);

    expect(await stored(w, m.id)).toMatchObject({
      status: 'live',
      summarizedSeq: 2,
      summarizeFailures: 0,
      lastSummarizeAttemptAt: at(360),
      lastSummarizedAt: '',
      revision: 0,
    });
    expect(w.log.entries).toHaveLength(4);
    expect(w.log.entries[3]).toMatchObject({ level: 'error', data: { meetingId: m.id, orgId: 'default', fromSeq: 1, toSeq: 2 } });

    // The board goes on with what comes next, right away.
    w.notion.appendTranscript('blk', chars(600));
    await tick(w, m.id);
    expect(w.summarizer.inputs[3]?.newSegments.map((s) => s.seq)).toEqual([3]);
    expect(w.summarizer.inputs[3]?.contextSegments.map((s) => s.seq)).toEqual([1, 2]);
    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 3, revision: 1 });
  });

  it('honours the configured number of failures', async () => {
    const w = setup({ maxSummarizeFailures: 1 });
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(600));
    w.summarizer.enqueue(failed('refused'));
    await tick(w, m.id);
    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 1, summarizeFailures: 0 });
  });

  it('does not wait for the backoff on the final pass', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.ingestSegments(m.id, m.key, [{ sourceId: 'a', speaker: '', text: chars(600) }]);
    w.summarizer.enqueue(failed('overloaded'), addDecision('解散'));
    await tick(w, m.id);

    await endNow(w, m);

    expect(w.summarizer.inputs).toMatchObject([{ final: false }, { final: true }]);
    expect((await w.app.getSnapshot(m.id, m.key)).items).toMatchObject([{ text: '解散' }]);
    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', summarizedSeq: 1 });
  });
});

describe('tick: transcript batches', () => {
  const seqsOf = (w: World): number[][] => w.summarizer.inputs.map((input) => input.newSegments.map((s) => s.seq));

  it('hands the summarizer one batch of limited size per tick, oldest transcript first', async () => {
    const w = setup({ maxCharsPerSummarize: 700, contextChars: 900 });
    const m = await notionMeeting(w);
    for (let n = 0; n < 5; n += 1) w.notion.appendTranscript('blk', chars(300));

    await tick(w, m.id);
    expect(seqsOf(w)).toEqual([[1, 2]]);
    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 2 });

    await tick(w, m.id);
    expect(seqsOf(w)).toEqual([[1, 2], [3, 4]]);
    // What is left is small: it waits like any small backlog.
    await tick(w, m.id);
    expect(seqsOf(w)).toHaveLength(2);
    w.clock.advance(60);
    await tick(w, m.id);
    expect(seqsOf(w)).toEqual([[1, 2], [3, 4], [5]]);
    expect(w.summarizer.inputs.map((input) => input.final)).toEqual([false, false, false]);
    expect(w.summarizer.inputs[2]?.contextSegments.map((s) => s.seq)).toEqual([2, 3, 4]);
  });

  it('drains the backlog in several calls on the final pass, telling the summarizer which one is the last', async () => {
    const w = setup({ maxCharsPerSummarize: 700 });
    const m = await pushMeeting(w);
    const segments = [1, 2, 3, 4, 5].map((n) => ({ sourceId: `s${n}`, speaker: '', text: chars(300) }));
    await w.app.ingestSegments(m.id, m.key, segments);
    w.summarizer.enqueue(addDecision('一'), addDecision('二'), addDecision('三'));

    await endNow(w, m);

    expect(seqsOf(w)).toEqual([[1, 2], [3, 4], [5]]);
    expect(w.summarizer.inputs.map((input) => input.final)).toEqual([false, false, true]);
    expect(w.summarizer.inputs[1]?.items.map((i) => i.text)).toEqual(['一']);
    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', summarizedSeq: 5, itemCounter: 3 });
  });

  it('makes at most five summarizer calls on the final pass and ends with the rest unsummarized', async () => {
    const w = setup({ maxCharsPerSummarize: 1 });
    const m = await pushMeeting(w);
    const segments = [1, 2, 3, 4, 5, 6, 7].map((n) => ({ sourceId: `s${n}`, speaker: '', text: `segment ${n}` }));
    await w.app.ingestSegments(m.id, m.key, segments);

    await endNow(w, m);

    expect(seqsOf(w)).toEqual([[1], [2], [3], [4], [5]]);
    expect(w.summarizer.inputs[4]?.final).toBe(false);
    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', summarizedSeq: 5 });
  });

  it('stops the final pass at the first failure and still ends the meeting', async () => {
    const w = setup({ maxCharsPerSummarize: 1 });
    const m = await pushMeeting(w);
    const segments = [1, 2, 3].map((n) => ({ sourceId: `s${n}`, speaker: '', text: `segment ${n}` }));
    await w.app.ingestSegments(m.id, m.key, segments);
    w.summarizer.enqueue({ ops: [] }, new Error('model overloaded'));

    await endNow(w, m);

    expect(seqsOf(w)).toEqual([[1], [2]]);
    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', summarizedSeq: 1, summarizeFailures: 1 });
  });
});

describe('tick: end of meeting', () => {
  it('ends without calling the summarizer when the meeting has no transcript at all', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await connect(w, m, 'c1');
    await w.app.endMeeting(m.id, m.key);
    w.scheduler.drain();
    w.clock.advance(7);

    await tick(w, m.id);

    expect(w.summarizer.inputs).toEqual([]);
    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', endedAt: at(7), revision: 1 });
    expect(w.broadcaster.messagesFor('c1')).toEqual([
      { type: 'patch', meetingId: m.id, revision: 1, items: [], meeting: expect.objectContaining({ status: 'ended', endedAt: at(7) }) },
    ]);
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('ends the meeting even when the final summarization fails', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', 'bye');
    w.summarizer.enqueue(new Error('model overloaded'));
    await endNow(w, m);
    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', summarizedSeq: 0, revision: 1 });
  });

  it('does nothing once the meeting has ended', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await endNow(w, m);
    const ended = await stored(w, m.id);
    w.notion.appendTranscript('blk', chars(500));
    w.notion.updateBlock('blk', { title: 'changed afterwards' });

    await tick(w, m.id);

    expect(await stored(w, m.id)).toEqual(ended);
    expect(await w.meetings.listSegments(m.id)).toEqual([]);
    expect(w.scheduler.ticks).toEqual([]);
    expect(w.summarizer.inputs).toEqual([]);
  });

  it('ends a meeting that exceeds the maximum duration even while people talk', async () => {
    const w = setup({ lifecycle: lifecycle({ maxDurationSeconds: 600 }) });
    const m = await notionMeeting(w);
    w.clock.advance(599);
    w.notion.appendTranscript('blk', 'still talking');
    await tick(w, m.id);
    expect((await stored(w, m.id)).status).toBe('live');
    w.clock.advance(1);
    w.notion.appendTranscript('blk', 'and talking');
    await tick(w, m.id);
    expect((await stored(w, m.id)).status).toBe('ended');
    expect(w.summarizer.inputs.at(-1)).toMatchObject({ final: true });
  });

  it('never ends a silent meeting for idleness while Notion says it is recording', async () => {
    const w = setup({ lifecycle: lifecycle({ idleTimeoutSeconds: 300 }) });
    const m = await notionMeeting(w);
    w.clock.advance(300);
    await tick(w, m.id);
    w.clock.advance(3000);
    await tick(w, m.id);
    expect(await stored(w, m.id)).toMatchObject({ status: 'live', sourceEndedAt: '' });
    expect(w.scheduler.ticks).toHaveLength(2);
  });

  it('announces the end only once when two final passes overlap', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await connect(w, m, 'c1');
    await w.app.ingestSegments(m.id, m.key, [{ sourceId: 'a', speaker: '', text: 'bye' }]);
    await w.app.endMeeting(m.id, m.key);
    w.scheduler.drain();
    w.summarizer.enqueue(async () => {
      await tick(w, m.id);
      return { ops: [] };
    });

    await tick(w, m.id);

    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', revision: 1 });
    expect(w.broadcaster.messagesFor('c1')).toHaveLength(1);
    expect(w.scheduler.ticks).toEqual([]);
  });

  describe('closing call', () => {
    const SEGMENT = { seq: 1, sourceId: 'a', speaker: 'Ann', text: chars(600) };

    /** A push meeting whose whole transcript is on the board already: one topic under discussion. */
    async function digestedMeeting(overrides: Partial<AppConfig> = {}) {
      const w = setup(overrides);
      const m = await pushMeeting(w);
      await w.app.ingestSegments(m.id, m.key, [{ sourceId: 'a', speaker: 'Ann', text: chars(600) }]);
      w.summarizer.enqueue({ summary: '予算を議論中', ops: [{ op: 'add', kind: 'topic', text: '予算' }] });
      await tick(w, m.id);
      w.scheduler.drain();
      expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 1, revision: 1 });
      return { w, m };
    }
    const CLOSE: AiResult = { summary: '予算は承認された', ops: [{ op: 'update', id: 'i1', fields: { status: 'done' } }] };

    it('lets the model close the board when the meeting ends with nothing left to digest', async () => {
      const { w, m } = await digestedMeeting();
      const [topic] = await w.meetings.listItems(m.id);
      await connect(w, m, 'c1');
      w.summarizer.enqueue(CLOSE);
      w.clock.advance(60);

      await endNow(w, m);

      expect(w.summarizer.inputs).toHaveLength(2);
      expect(w.summarizer.inputs[1]).toEqual({
        meetingTitle: 'Standup',
        summary: '予算を議論中',
        nextUp: '',
        items: [topic],
        contextSegments: [SEGMENT],
        newSegments: [],
        final: true,
      });
      const closed = { ...topic, status: 'done', version: 2, updatedAt: at(60), activeSince: '', activeSeconds: 60 };
      expect(await w.meetings.listItems(m.id)).toEqual([closed]);
      expect(await stored(w, m.id)).toMatchObject({ status: 'ended', endedAt: at(60), summary: '予算は承認された', revision: 2, summarizedSeq: 1 });
      // The closing changes and the end arrive together.
      expect(w.broadcaster.messagesFor('c1')).toEqual([
        {
          type: 'patch',
          meetingId: m.id,
          revision: 2,
          items: [closed],
          meeting: expect.objectContaining({ status: 'ended', endedAt: at(60), summary: '予算は承認された' }),
        },
      ]);
      expect(w.scheduler.ticks).toEqual([]);
      expect(w.log.entries).toEqual([]);
    });

    it('hands the closing call no context when none is configured', async () => {
      const { w, m } = await digestedMeeting({ contextChars: 0 });
      await endNow(w, m);
      expect(w.summarizer.inputs[1]).toMatchObject({ contextSegments: [], newSegments: [], final: true });
    });

    it('also closes the board of a meeting that ends on its own', async () => {
      const { w, m } = await digestedMeeting({ lifecycle: lifecycle({ idleTimeoutSeconds: 300 }) });
      w.summarizer.enqueue(CLOSE);
      w.clock.advance(300);

      await tick(w, m.id);

      expect(await stored(w, m.id)).toMatchObject({ status: 'ended', summary: '予算は承認された' });
      expect(await w.meetings.listItems(m.id)).toMatchObject([{ status: 'done' }]);
    });

    it('is not made while the meeting goes on', async () => {
      const { w, m } = await digestedMeeting();
      w.clock.advance(100);
      await tick(w, m.id);
      expect(w.summarizer.inputs).toHaveLength(1);
      expect((await stored(w, m.id)).status).toBe('live');
    });

    it('is not made on top of a final pass that had transcript to digest', async () => {
      const { w, m } = await digestedMeeting();
      await w.app.ingestSegments(m.id, m.key, [{ sourceId: 'b', speaker: '', text: '以上です' }]);
      await endNow(w, m);
      expect(w.summarizer.inputs).toHaveLength(2);
      expect(w.summarizer.inputs[1]).toMatchObject({ newSegments: [{ seq: 2 }], final: true });
      expect((await stored(w, m.id)).status).toBe('ended');
    });

    it('is not made when the final pass could not digest what was pending', async () => {
      const { w, m } = await digestedMeeting();
      await w.app.ingestSegments(m.id, m.key, [{ sourceId: 'b', speaker: '', text: '以上です' }]);
      w.summarizer.enqueue(new Error('model overloaded'));
      await endNow(w, m);
      expect(w.summarizer.inputs).toHaveLength(2);
      expect(await stored(w, m.id)).toMatchObject({ status: 'ended', summarizedSeq: 1 });
    });

    it('ends the meeting with the board as it is when the closing call fails', async () => {
      const { w, m } = await digestedMeeting();
      const board = await w.meetings.listItems(m.id);
      w.summarizer.enqueue(new Error('model overloaded'));

      await endNow(w, m);

      expect(await stored(w, m.id)).toMatchObject({
        status: 'ended',
        summary: '予算を議論中',
        revision: 2,
        summarizeFailures: 0,
        lastSummarizeAttemptAt: '',
      });
      expect(await w.meetings.listItems(m.id)).toEqual(board);
      expect(w.log.entries).toMatchObject([{ level: 'error', data: { meetingId: m.id, orgId: 'default', error: 'Error' } }]);
      expect(w.scheduler.ticks).toEqual([]);
    });

    it('keeps counting items across what the closing call adds', async () => {
      const { w, m } = await digestedMeeting();
      w.summarizer.enqueue(addDecision('予算を承認'));
      await endNow(w, m);
      expect(await stored(w, m.id)).toMatchObject({ status: 'ended', itemCounter: 2 });
      const { outcome } = await w.app.applyOp(m.id, m.key, 'Ann', { op: 'add', kind: 'fact', text: '追記' });
      expect(outcome).toMatchObject({ ok: true, item: { id: 'i3' } });
    });

    it('respects a human edit made while the model was thinking, and logs what it could not apply', async () => {
      const { w, m } = await digestedMeeting();
      w.summarizer.enqueue(async () => {
        await w.app.applyOp(m.id, m.key, 'Ann', { op: 'update', id: 'i1', baseVersion: 1, fields: { status: 'pending' } });
        return CLOSE;
      });

      await endNow(w, m);

      expect(await w.meetings.listItems(m.id)).toMatchObject([{ status: 'pending', version: 2, updatedBy: 'Ann' }]);
      expect(await stored(w, m.id)).toMatchObject({ status: 'ended', summary: '予算は承認された' });
      expect(w.log.entries).toEqual([{ level: 'info', message: expect.any(String), data: { meetingId: m.id, orgId: 'default', index: 0, reason: 'locked' } }]);
    });

    it('is discarded when an overlapping final pass ended the meeting meanwhile', async () => {
      const { w, m } = await digestedMeeting();
      await connect(w, m, 'c1');
      await w.app.endMeeting(m.id, m.key);
      w.scheduler.drain();
      w.summarizer.enqueue(async () => {
        await tick(w, m.id);
        return CLOSE;
      });

      await tick(w, m.id);

      expect(await stored(w, m.id)).toMatchObject({ status: 'ended', summary: '予算を議論中', revision: 2 });
      expect(await w.meetings.listItems(m.id)).toMatchObject([{ status: 'active', version: 1 }]);
      expect(w.broadcaster.messagesFor('c1')).toHaveLength(1);
    });
  });
});

describe('sweep: tick chain recovery', () => {
  /** A Notion meeting whose first tick ran at T0 and whose next tick message got lost. */
  async function brokenChain(overrides: Partial<AppConfig> = {}) {
    const w = setup(overrides);
    const m = await notionMeeting(w);
    await w.app.tick(m.id, 0);
    expect(w.scheduler.drain()).toMatchObject([{ meetingId: m.id, seq: 1 }]);
    return { w, m };
  }

  it('sends the tick again once the chain has been silent for the poll interval plus the stale time', async () => {
    const { w, m } = await brokenChain();
    w.clock.advance(314);
    expect(await w.app.sweep()).toEqual([]);
    expect(w.scheduler.ticks).toEqual([]);
    expect(w.log.entries).toEqual([]);

    w.clock.advance(1);
    expect(await w.app.sweep()).toEqual([]);

    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 0, seq: 0 }]);
    expect(w.log.entries).toMatchObject([{ level: 'warn', data: { meetingId: m.id, orgId: 'default', seq: 0 } }]);
  });

  it('brings the meeting back to life: the repeated tick works and continues the chain', async () => {
    const { w, m } = await brokenChain();
    w.notion.appendTranscript('blk', chars(600));
    w.clock.advance(315);
    await w.app.sweep();

    for (const lost of w.scheduler.drain()) await w.app.tick(lost.meetingId, lost.seq);

    expect(await stored(w, m.id)).toMatchObject({ status: 'live', tickSeq: 1, tickClaimedAt: at(315), lastSeq: 1, summarizedSeq: 1 });
    expect(w.scheduler.drain()).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 1 }]);
    // The chain is alive again: the next sweep has nothing to repair.
    w.clock.advance(60);
    await w.app.sweep();
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('sends the first tick again for a meeting that was never ticked', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.clock.advance(314);
    await w.app.sweep();
    expect(w.scheduler.ticks).toEqual([]);
    w.clock.advance(1);
    await w.app.sweep();
    expect(w.scheduler.drain()).toEqual([{ meetingId: m.id, delaySeconds: 0, seq: 0 }]);

    await w.app.tick(m.id, 0);
    expect(await stored(w, m.id)).toMatchObject({ tickSeq: 1, tickClaimedAt: at(315) });
  });

  it('honours the configured poll interval and stale time', async () => {
    const { w, m } = await brokenChain({ pollIntervalSeconds: 30, chainStaleSeconds: 60 });
    w.clock.advance(89);
    await w.app.sweep();
    expect(w.scheduler.ticks).toEqual([]);
    w.clock.advance(1);
    await w.app.sweep();
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 0, seq: 0 }]);
  });

  it('repairs every broken chain, push meetings included', async () => {
    const w = setup();
    const a = await notionMeeting(w);
    const b = await pushMeeting(w);
    w.clock.advance(315);
    await w.app.sweep();
    expect(w.scheduler.ticks).toEqual([
      { meetingId: a.id, delaySeconds: 0, seq: 0 },
      { meetingId: b.id, delaySeconds: 0, seq: 0 },
    ]);
  });

  it('repairs chains even when Notion cannot be asked for new meetings', async () => {
    const { w, m } = await brokenChain();
    w.clock.advance(315);
    w.notion.failures.listRecentMeetingBlocks = new Error('notion down');
    await expect(w.app.sweep()).rejects.toThrow('notion down');
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 0, seq: 0 }]);
  });

  it('never touches an ended meeting', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await endNow(w, m);
    w.clock.advance(100_000);
    await w.app.sweep();
    expect(w.scheduler.ticks).toEqual([]);
    expect(w.log.entries).toEqual([]);
  });

  it('skips index entries of meetings that are gone or have ended, and repairs the rest', async () => {
    const w = setup();
    const ended = await notionMeeting(w);
    await endNow(w, ended);
    const live = await pushMeeting(w);
    w.meetings.listLiveMeetingIds = async () => ['no-such-meeting', ended.id, live.id];
    w.clock.advance(315);

    await w.app.sweep();

    expect(w.scheduler.ticks).toEqual([{ meetingId: live.id, delaySeconds: 0, seq: 0 }]);
  });

  it('leaves a healthy chain alone: sweeping all along causes no extra tick and no extra summarization', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    let delivered = 0;
    for (let round = 0; round < 30; round += 1) {
      w.notion.appendTranscript('blk', chars(600));
      for (const message of w.scheduler.drain()) {
        delivered += 1;
        await w.app.tick(message.meetingId, message.seq);
      }
      if (round === 0) await tick(w, m.id);
      await w.app.sweep();
      w.clock.advance(15);
    }
    // One tick per round (the first one delivered by hand), one summarization per tick, one pending successor.
    expect(delivered).toBe(29);
    expect(w.summarizer.inputs).toHaveLength(30);
    expect(await stored(w, m.id)).toMatchObject({ tickSeq: 30, summarizedSeq: 30 });
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 30 }]);
    expect(w.log.entries).toEqual([]);
  });

  it('collapses with the chain when the chain was only slow: whichever message comes second is dropped', async () => {
    const { w, m } = await brokenChain();
    w.notion.appendTranscript('blk', chars(600));
    w.clock.advance(315);
    await w.app.sweep();
    expect(w.scheduler.drain()).toEqual([{ meetingId: m.id, delaySeconds: 0, seq: 0 }]);

    // The chain's own message shows up after all, before the repair.
    await w.app.tick(m.id, 1);
    expect(w.scheduler.drain()).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 2 }]);
    const after = await stored(w, m.id);
    w.notion.appendTranscript('blk', chars(600));

    await w.app.tick(m.id, 0);

    expect(await stored(w, m.id)).toEqual(after);
    expect(w.summarizer.inputs).toHaveLength(1);
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('collapses with the chain when the repair comes first: the late original continues the one chain', async () => {
    const { w, m } = await brokenChain();
    w.clock.advance(315);
    await w.app.sweep();
    for (const repair of w.scheduler.drain()) await w.app.tick(repair.meetingId, repair.seq);
    expect(w.scheduler.drain()).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 1 }]);

    // The original message 1 arrives late, then the one the repair scheduled.
    await w.app.tick(m.id, 1);
    expect(w.scheduler.drain()).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 2 }]);
    const after = await stored(w, m.id);
    await w.app.tick(m.id, 1);

    expect(await stored(w, m.id)).toEqual(after);
    expect(w.scheduler.ticks).toEqual([]);
  });
});

describe('tick: after Notion ended the meeting', () => {
  it('keeps polling for late transcript, then runs the final pass once the transcript has settled', async () => {
    const w = setup({ summarize: PATIENT });
    const m = await notionMeeting(w);
    await connect(w, m, 'c1');
    w.notion.appendTranscript('blk', 'では終わります');
    w.notion.updateBlock('blk', { state: 'ended' });
    w.summarizer.enqueue(addDecision('次回は来週'));
    w.clock.advance(20);

    await tick(w, m.id);
    expect(await stored(w, m.id)).toMatchObject({ status: 'live', sourceEndedAt: at(20) });
    expect(w.scheduler.drain()).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 1 }]);

    w.clock.advance(59);
    await tick(w, m.id);
    expect(await stored(w, m.id)).toMatchObject({ status: 'live', sourceEndedAt: at(20) });
    expect(w.summarizer.inputs).toEqual([]);
    w.scheduler.drain();

    w.clock.advance(1);
    await tick(w, m.id);

    expect(w.summarizer.inputs).toMatchObject([{ final: true, newSegments: [{ seq: 1 }] }]);
    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', endedAt: at(80), revision: 2, summarizedSeq: 1 });
    expect(w.broadcaster.messagesFor('c1')).toEqual([
      expect.objectContaining({ revision: 1, items: [expect.objectContaining({ text: '次回は来週' })] }),
      { type: 'patch', meetingId: m.id, revision: 2, items: [], meeting: expect.objectContaining({ status: 'ended', endedAt: at(80) }) },
    ]);
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('digests a transcript that only shows up after the recording, and waits while it still grows', async () => {
    const w = setup({ summarize: PATIENT });
    const m = await notionMeeting(w);
    w.notion.updateBlock('blk', { state: 'ended' });
    await tick(w, m.id);
    w.clock.advance(60);
    await tick(w, m.id);
    expect((await stored(w, m.id)).status).toBe('live');

    w.clock.advance(15);
    w.notion.appendTranscript('blk', '遅れて届いた文字起こし');
    await tick(w, m.id);
    expect((await stored(w, m.id)).status).toBe('live');

    w.clock.advance(15);
    await tick(w, m.id);

    expect(w.summarizer.inputs).toMatchObject([{ final: true, newSegments: [{ text: '遅れて届いた文字起こし' }] }]);
    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', endedAt: at(90) });
  });

  it('gives up waiting for a transcript when the grace period is over', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.updateBlock('blk', { state: 'ended' });
    await tick(w, m.id);
    w.clock.advance(899);
    await tick(w, m.id);
    expect((await stored(w, m.id)).status).toBe('live');
    w.scheduler.drain();
    w.clock.advance(1);

    await tick(w, m.id);

    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', endedAt: at(900), revision: 1 });
    expect(w.summarizer.inputs).toEqual([]);
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('does not take the transcript as settled while Notion cannot be read', async () => {
    const w = setup({ summarize: PATIENT });
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', 'bye');
    w.notion.updateBlock('blk', { state: 'ended' });
    await tick(w, m.id);
    w.notion.failures.fetchTranscript = new Error('notion down');
    w.clock.advance(899);
    await tick(w, m.id);
    expect((await stored(w, m.id)).status).toBe('live');
    w.clock.advance(1);
    await tick(w, m.id);
    expect((await stored(w, m.id)).status).toBe('ended');
  });

  it('honours the configured settle time and grace period', async () => {
    const w = setup({ summarize: PATIENT, lifecycle: lifecycle({ settleSeconds: 5, endGraceSeconds: 30 }) });
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'with-text' });
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'empty' });
    const [withText, empty] = (await w.app.detectPage(PAGE)).map(handle) as [Handle, Handle];
    w.notion.appendTranscript('with-text', 'bye');
    w.notion.updateBlock('with-text', { state: 'ended' });
    w.notion.updateBlock('empty', { state: 'ended' });
    const statuses = async (): Promise<string[]> => [(await stored(w, withText.id)).status, (await stored(w, empty.id)).status];
    const tickBoth = async (): Promise<void> => {
      await tick(w, withText.id);
      await tick(w, empty.id);
    };

    await tickBoth();
    w.clock.advance(4);
    await tickBoth();
    expect(await statuses()).toEqual(['live', 'live']);
    w.clock.advance(1);
    await tickBoth();
    expect(await statuses()).toEqual(['ended', 'live']);
    w.clock.advance(24);
    await tickBoth();
    expect(await statuses()).toEqual(['ended', 'live']);
    w.clock.advance(1);
    await tickBoth();
    expect(await statuses()).toEqual(['ended', 'ended']);
  });

  it('goes back to normal when Notion records again', async () => {
    const w = setup({ summarize: PATIENT });
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', 'hello');
    w.notion.updateBlock('blk', { state: 'ended' });
    await tick(w, m.id);
    w.clock.advance(30);
    w.notion.updateBlock('blk', { state: 'in_progress' });
    await tick(w, m.id);
    expect(await stored(w, m.id)).toMatchObject({ status: 'live', sourceEndedAt: '' });

    w.clock.advance(5000);
    await tick(w, m.id);
    expect(await stored(w, m.id)).toMatchObject({ status: 'live', sourceEndedAt: '' });

    w.notion.updateBlock('blk', { state: 'ended' });
    await tick(w, m.id);
    expect(await stored(w, m.id)).toMatchObject({ status: 'live', sourceEndedAt: at(5030) });
    w.clock.advance(60);
    await tick(w, m.id);
    expect((await stored(w, m.id)).status).toBe('ended');
  });
});

describe('tick: push-source meetings', () => {
  it('summarizes pushed segments without talking to Notion', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    w.notion.failures.fetchTranscript = new Error('must not be called');
    await w.app.ingestSegments(m.id, m.key, [{ sourceId: 'a', speaker: '佐藤', text: chars(600) }]);
    w.summarizer.enqueue(addDecision('採用'));

    await tick(w, m.id);

    expect(w.summarizer.inputs).toMatchObject([{ meetingTitle: 'Standup', newSegments: [{ seq: 1, speaker: '佐藤' }], final: false }]);
    expect((await w.app.getSnapshot(m.id, m.key)).items).toMatchObject([{ text: '採用' }]);
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 1 }]);
    expect(w.log.entries).toEqual([]);
  });

  it('ends after the idle timeout without pushed segments', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    w.clock.advance(1799);
    await tick(w, m.id);
    expect((await stored(w, m.id)).status).toBe('live');
    w.clock.advance(1);
    await tick(w, m.id);
    expect((await stored(w, m.id)).status).toBe('ended');
  });

  it('measures the idle timeout from the last pushed segment', async () => {
    const w = setup({ lifecycle: lifecycle({ idleTimeoutSeconds: 300 }) });
    const m = await pushMeeting(w);
    w.clock.advance(100);
    await w.app.ingestSegments(m.id, m.key, [{ sourceId: 'a', speaker: '', text: 'still here' }]);
    w.clock.advance(299);
    await tick(w, m.id);
    expect(await stored(w, m.id)).toMatchObject({ status: 'live', sourceEndedAt: '' });
    w.clock.advance(1);
    await tick(w, m.id);
    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', endedAt: at(400) });
  });
});

describe('applyOp', () => {
  const addTopic = { op: 'add', kind: 'topic', text: '予算' } as const;

  it('hides the meeting from callers without a valid key', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await expectAppError(w.app.applyOp(m.id, 'wrong', 'Ann', addTopic), 'not_found');
    await expectAppError(w.app.applyOp(m.id, undefined, 'Ann', addTopic), 'not_found');
    await expectAppError(w.app.applyOp('ghost', m.key, 'Ann', addTopic), 'not_found');
    expect(await w.meetings.listItems(m.id)).toEqual([]);
  });

  it('stores a human edit and pushes it to every connection of that meeting', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const other = await pushMeeting(w);
    await connect(w, m, 'c1');
    await connect(w, m, 'c2');
    await connect(w, other, 'c3');
    w.clock.advance(5);

    const { outcome } = await w.app.applyOp(m.id, m.key, 'Ann', addTopic);

    const now = '2026-01-01T00:00:05.000Z';
    expect(outcome).toMatchObject({ ok: true, item: { id: 'i1', text: '予算', origin: 'human', updatedBy: 'Ann', updatedAt: now } });
    const item = (outcome as { item: BoardItem }).item;
    expect(await w.meetings.listItems(m.id)).toEqual([item]);
    expect(await stored(w, m.id)).toMatchObject({ revision: 1, writeCount: 1, itemCounter: 1, updatedAt: now });
    const patch = { type: 'patch', meetingId: m.id, revision: 1, items: [item] };
    expect(w.broadcaster.sent).toEqual([
      { connectionId: 'c1', message: patch },
      { connectionId: 'c2', message: patch },
    ]);
  });

  it('numbers items consecutively across edits', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.applyOp(m.id, m.key, 'Ann', addTopic);
    const { outcome } = await w.app.applyOp(m.id, m.key, 'Ann', { op: 'add', kind: 'topic', text: '採用' });
    expect(outcome).toMatchObject({ item: { id: 'i2', order: 2 } });
    expect((await stored(w, m.id)).revision).toBe(2);
  });

  it('forgets connections that are gone', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await connect(w, m, 'closed');
    await connect(w, m, 'open');
    w.broadcaster.gone.add('closed');
    await w.app.applyOp(m.id, m.key, 'Ann', addTopic);
    expect((await w.connections.listConnections(m.id)).map((c) => c.connectionId)).toEqual(['open']);
    expect(w.broadcaster.messagesFor('open')).toHaveLength(1);
  });

  it('succeeds and keeps the connection when a push fails unexpectedly', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await connect(w, m, 'c1');
    w.broadcaster.failWith = new Error('socket exploded');
    const { outcome } = await w.app.applyOp(m.id, m.key, 'Ann', addTopic);
    expect(outcome.ok).toBe(true);
    expect((await w.connections.listConnections(m.id)).map((c) => c.connectionId)).toEqual(['c1']);
    expect(w.log.entries).toEqual([{ level: 'warn', message: expect.any(String), data: { connectionId: 'c1', error: 'Error' } }]);
  });

  it('reports a conflict with the current item for an edit based on an old version', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.applyOp(m.id, m.key, 'Ann', addTopic);
    await w.app.applyOp(m.id, m.key, 'Ann', { op: 'update', id: 'i1', baseVersion: 1, fields: { text: '予算案' } });
    await connect(w, m, 'c1');
    const before = await stored(w, m.id);

    const { outcome } = await w.app.applyOp(m.id, m.key, 'Bob', { op: 'update', id: 'i1', baseVersion: 1, fields: { text: '費用' } });

    expect(outcome).toMatchObject({ ok: false, reason: 'conflict', current: { id: 'i1', text: '予算案', version: 2 } });
    expect(await stored(w, m.id)).toEqual(before);
    expect(w.broadcaster.sent).toEqual([]);
  });

  it('changes nothing for an edit without effect', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.applyOp(m.id, m.key, 'Ann', addTopic);
    const before = await stored(w, m.id);
    const { outcome } = await w.app.applyOp(m.id, m.key, 'Ann', { op: 'update', id: 'i1', baseVersion: 1, fields: { text: '予算' } });
    expect(outcome).toMatchObject({ ok: false, reason: 'noop' });
    expect(await stored(w, m.id)).toEqual(before);
  });

  it('retries after losing the commit race and bumps the revision exactly once', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await connect(w, m, 'c1');
    const counter = loseCommits(w, 4);
    const { outcome } = await w.app.applyOp(m.id, m.key, 'Ann', addTopic);
    expect(outcome).toMatchObject({ ok: true, item: { id: 'i1' } });
    expect(counter.attempts).toBe(5);
    expect(await stored(w, m.id)).toMatchObject({ revision: 1, writeCount: 1 });
    expect(w.broadcaster.messagesFor('c1')).toHaveLength(1);
  });

  it('gives up with busy after five lost races', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const counter = loseCommits(w, 5);
    await expectAppError(w.app.applyOp(m.id, m.key, 'Ann', addTopic), 'busy');
    expect(counter.attempts).toBe(5);
    expect(await w.meetings.listItems(m.id)).toEqual([]);
  });

  it('re-evaluates the edit against the winner of a race', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.applyOp(m.id, m.key, 'Ann', addTopic);
    beforeNextCommit(w, () => w.app.applyOp(m.id, m.key, 'Bob', { op: 'update', id: 'i1', baseVersion: 1, fields: { text: 'Bobの案' } }));

    const { outcome } = await w.app.applyOp(m.id, m.key, 'Ann', { op: 'update', id: 'i1', baseVersion: 1, fields: { text: 'Annの案' } });

    expect(outcome).toMatchObject({ ok: false, reason: 'conflict', current: { text: 'Bobの案', version: 2 } });
    expect((await w.meetings.listItems(m.id))[0]).toMatchObject({ text: 'Bobの案', updatedBy: 'Bob' });
    expect((await stored(w, m.id)).revision).toBe(2);
  });

  it('reports not found when the meeting disappears mid-edit', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const getMeeting = w.meetings.getMeeting.bind(w.meetings);
    let reads = 0;
    w.meetings.getMeeting = async (id) => ((reads += 1) > 1 ? undefined : getMeeting(id));
    await expectAppError(w.app.applyOp(m.id, m.key, 'Ann', addTopic), 'not_found');
  });

  it('publishes a summary written by a human and locks it against the AI', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await connect(w, m, 'c1');

    const { outcome } = await w.app.applyOp(m.id, m.key, 'Ann', { op: 'set_summary', summary: '人間の要約' });

    expect(outcome).toEqual({ ok: true, summary: true });
    expect(await stored(w, m.id)).toMatchObject({ summary: '人間の要約', summaryLocked: true, revision: 1 });
    expect(w.broadcaster.messagesFor('c1')).toEqual([
      { type: 'patch', meetingId: m.id, revision: 1, items: [], meeting: expect.objectContaining({ summary: '人間の要約', summaryLocked: true }) },
    ]);

    await w.app.ingestSegments(m.id, m.key, [{ sourceId: 'a', speaker: '', text: chars(600) }]);
    w.summarizer.enqueue({ summary: 'AIの要約', ops: [] });
    await tick(w, m.id);
    expect(await stored(w, m.id)).toMatchObject({ summary: '人間の要約', revision: 1, summarizedSeq: 1 });
  });

  it('publishes a rewritten summary and the unlocking of a summary', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.applyOp(m.id, m.key, 'Ann', { op: 'set_summary', summary: '初版' });
    await connect(w, m, 'c1');

    await w.app.applyOp(m.id, m.key, 'Ann', { op: 'set_summary', summary: '第二版' });
    await w.app.applyOp(m.id, m.key, 'Ann', { op: 'unlock_summary' });

    expect(await stored(w, m.id)).toMatchObject({ summary: '第二版', summaryLocked: false, revision: 3 });
    expect(patchesFor(w, 'c1').map((p) => [p.revision, p.meeting?.summary, p.meeting?.summaryLocked])).toEqual([
      [2, '第二版', true],
      [3, '第二版', false],
    ]);
  });

  it('does not publish a summary edit without effect', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const { outcome } = await w.app.applyOp(m.id, m.key, 'Ann', { op: 'unlock_summary' });
    expect(outcome).toMatchObject({ ok: false, reason: 'noop' });
    expect(await stored(w, m.id)).toMatchObject({ revision: 0, writeCount: 0 });
  });
});

describe('getSnapshot', () => {
  it('returns the board to whoever holds the key', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.applyOp(m.id, m.key, 'Ann', { op: 'add', kind: 'topic', text: '予算' });
    await w.app.applyOp(m.id, m.key, 'Ann', { op: 'add', kind: 'action_item', text: '見積もり', owner: '田中' });

    const snapshot = await w.app.getSnapshot(m.id, m.key);

    expect(Object.keys(snapshot).sort()).toEqual(['items', 'meeting']);
    expect(snapshot.meeting).toEqual({
      id: m.id,
      title: 'Standup',
      status: 'live',
      summary: '',
      summaryLocked: false,
      nextUp: '',
      aiPaused: '',
      stopCause: '',
      usageWarning: '',
      historyTruncated: false,
      historyClearedAt: '',
      revision: 2,
      createdAt: T0,
      endedAt: '',
    });
    expect(snapshot.items.map((i) => [i.id, i.text])).toEqual([
      ['i1', '予算'],
      ['i2', '見積もり'],
    ]);
  });

  it('does not reveal whether a meeting exists', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const wrongKey = await failure(w.app.getSnapshot(m.id, 'wrong'));
    const unknown = await failure(w.app.getSnapshot('ghost', m.key));
    expect(wrongKey).toBeInstanceOf(AppError);
    expect(wrongKey).toEqual(unknown);
    expect((wrongKey as AppError).message).toBe((unknown as AppError).message);
    await expectAppError(w.app.getSnapshot(m.id, undefined), 'not_found');
    await expectAppError(w.app.getSnapshot(m.id, ''), 'not_found');
    await expectAppError(w.app.getSnapshot(m.id, ADMIN), 'not_found');
  });

  it('never looks up an id it could not have handed out', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const asked: string[] = [];
    const getMeeting = w.meetings.getMeeting.bind(w.meetings);
    w.meetings.getMeeting = async (id) => {
      asked.push(id);
      return getMeeting(id);
    };
    for (const id of ['', '../x', 'a b', 'M#x', `${m.id}/`, ` ${m.id}`, `${m.id}\n`, 'x'.repeat(65), '__proto__/x']) {
      await expectAppError(w.app.getSnapshot(id, m.key), 'not_found');
    }
    expect(asked).toEqual([]);
    await expectAppError(w.app.getSnapshot('x'.repeat(64), m.key), 'not_found');
    expect(asked).toEqual(['x'.repeat(64)]);
  });
});

describe('getEvents', () => {
  it('requires the key', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await expectAppError(w.app.getEvents(m.id, 'wrong', 0), 'not_found');
    await expectAppError(w.app.getEvents('ghost', m.key, 0), 'not_found');
    expect(await w.app.getEvents(m.id, m.key, 0)).toEqual({ events: [], more: false });
  });

  it('replays every client-visible change, with who made it and when', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await connect(w, m, 'c1');
    w.clock.advance(1);
    await w.app.applyOp(m.id, m.key, ' Ann ', { op: 'add', kind: 'topic', text: '予算' });
    w.clock.advance(1);
    await w.app.applyOp(m.id, m.key, 'Bob', { op: 'set_summary', summary: '進行中' });
    w.clock.advance(1);
    await w.app.ingestSegments(m.id, m.key, [{ sourceId: 'a', speaker: '', text: chars(600) }]);
    w.summarizer.enqueue({ nextUp: '金額を決める', ops: [{ op: 'add', kind: 'issue', text: 'いくらにするか', parentId: 'i1' }] });
    await tick(w, m.id);

    const { events, more } = await w.app.getEvents(m.id, m.key, 0);
    const items = await w.meetings.listItems(m.id);
    expect(more).toBe(false);
    expect(events).toEqual([
      { revision: 1, at: at(1), by: 'Ann', actor: 'human', items: [expect.objectContaining({ id: 'i1', updatedBy: 'Ann' })] },
      { revision: 2, at: at(2), by: 'Bob', actor: 'human', items: [], meeting: expect.objectContaining({ summary: '進行中', summaryLocked: true, revision: 2 }) },
      { revision: 3, at: at(3), by: 'AI', actor: 'ai', items: [items[1]], meeting: expect.objectContaining({ nextUp: '金額を決める', revision: 3 }) },
    ]);
    // The stored events are exactly what was pushed, plus author and time.
    const patches = w.broadcaster.messagesFor('c1');
    expect(patches).toHaveLength(3);
    events.forEach((event, index) => {
      const { at: _at, by: _by, actor: _actor, ...rest } = event;
      expect(patches[index]).toEqual({ type: 'patch', meetingId: m.id, ...rest });
    });
    // Folding them gives the board.
    expect(foldEvents(events).items).toEqual(items);
    expect(await w.app.getEvents(m.id, m.key, 2)).toEqual({ events: [events[2]], more: false });
    expect(await w.app.getEvents(m.id, m.key, 3)).toEqual({ events: [], more: false });
  });

  it('stores no event for bookkeeping and for edits that change nothing', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', 'hello');
    await tick(w, m.id);
    await w.app.applyOp(m.id, m.key, 'Ann', { op: 'update', id: 'ghost', baseVersion: 1, fields: { text: 'x' } });
    await w.app.endMeeting(m.id, m.key);
    expect(await w.app.getEvents(m.id, m.key, 0)).toEqual({ events: [], more: false });
  });

  it('records a title change and the end of the meeting as the AI\'s', async () => {
    const w = setup();
    const m = await notionMeeting(w, 'Weekly sync');
    w.notion.updateBlock('blk', { title: 'Weekly sync (renamed)' });
    await tick(w, m.id);
    await endNow(w, m);
    expect((await w.app.getEvents(m.id, m.key, 0)).events).toMatchObject([
      { revision: 1, by: 'AI', items: [], meeting: { title: 'Weekly sync (renamed)' } },
      { revision: 2, by: 'AI', items: [], meeting: { status: 'ended' } },
    ]);
  });

  it('pages 200 events at a time', async () => {
    const w = setup({ maxOpsPerSecond: 1000 });
    const m = await pushMeeting(w);
    for (let n = 1; n <= 201; n += 1) await w.app.applyOp(m.id, m.key, 'Ann', { op: 'set_summary', summary: `v${n}` });
    const first = await w.app.getEvents(m.id, m.key, 0);
    expect(first.more).toBe(true);
    expect(first.events.map((e) => e.revision)).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
    expect(await w.app.getEvents(m.id, m.key, 200)).toMatchObject({ events: [{ revision: 201 }], more: false });
    expect(await w.app.getEvents(m.id, m.key, 1)).toMatchObject({ more: false, events: { length: 200 } });
  });
});

describe('editor names', () => {
  async function editAs(editor: string): Promise<{ updatedBy: string; by: string | undefined }> {
    const w = setup();
    const m = await pushMeeting(w);
    const { outcome } = await w.app.applyOp(m.id, m.key, editor, { op: 'add', kind: 'note', text: 'メモ' });
    const [event] = (await w.app.getEvents(m.id, m.key, 0)).events;
    return { updatedBy: (outcome as { item: BoardItem }).item.updatedBy, by: event?.by };
  }

  it('are trimmed and capped at 40 characters', async () => {
    expect(await editAs('  田中 太郎  ')).toEqual({ updatedBy: '田中 太郎', by: '田中 太郎' });
    expect(await editAs('x'.repeat(41))).toEqual({ updatedBy: 'x'.repeat(40), by: 'x'.repeat(40) });
    expect(await editAs('😀'.repeat(41))).toEqual({ updatedBy: '😀'.repeat(40), by: '😀'.repeat(40) });
  });

  it('fall back to anonymous when blank', async () => {
    expect(await editAs('')).toEqual({ updatedBy: 'anonymous', by: 'anonymous' });
    expect(await editAs(' \n\t ')).toEqual({ updatedBy: 'anonymous', by: 'anonymous' });
  });

  it('lose control and invisible characters', async () => {
    expect(await editAs('An\u0000n\u001b[31m\r\n\u007f')).toEqual({ updatedBy: 'Ann[31m', by: 'Ann[31m' });
    expect(await editAs('Bo\u200bb\u202e\u2028\u2029')).toEqual({ updatedBy: 'Bob', by: 'Bob' });
  });

  it('can never read as the AI', async () => {
    for (const spoof of ['AI', 'ai', ' Ai ', 'ＡＩ', 'ａｉ', 'A\u200bI', 'A I', 'A\u3000I', '\u0000AI\u0000', `AI${' '.repeat(50)}x`]) {
      expect(await editAs(spoof)).toEqual({ updatedBy: 'AI（参加者）', by: 'AI（参加者）' });
    }
    // Names that merely contain it are fine.
    expect(await editAs('AIko')).toEqual({ updatedBy: 'AIko', by: 'AIko' });
    expect(await editAs('Kai')).toEqual({ updatedBy: 'Kai', by: 'Kai' });
  });
});

describe('getTranscript', () => {
  it('requires a valid key', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await expectAppError(w.app.getTranscript(m.id, 'wrong'), 'not_found');
    await expectAppError(w.app.getTranscript('ghost', m.key), 'not_found');
    expect(await w.app.getTranscript(m.id, m.key)).toEqual({ segments: [], more: false });
  });
});

describe('ingestSegments', () => {
  const segment = (sourceId: string, text: string, speaker = '') => ({ sourceId, speaker, text });

  it('stores pushed segments and reports how many were new', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await connect(w, m, 'c1');
    w.clock.advance(12);

    expect(await w.app.ingestSegments(m.id, m.key, [segment('a', 'こんにちは', '佐藤'), segment('b', 'はい')])).toEqual({ accepted: 2 });

    expect(await w.app.getTranscript(m.id, m.key)).toEqual({
      segments: [
        { seq: 1, sourceId: 'a', speaker: '佐藤', text: 'こんにちは' },
        { seq: 2, sourceId: 'b', speaker: '', text: 'はい' },
      ],
      more: false,
    });
    expect(await stored(w, m.id)).toMatchObject({ lastSeq: 2, lastTranscriptAt: '2026-01-01T00:00:12.000Z', revision: 0 });
    expect(w.broadcaster.sent).toEqual([]);
  });

  it('accepts only what is new or changed when segments are pushed again', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.ingestSegments(m.id, m.key, [segment('a', 'こんにちわ'), segment('b', 'はい')]);
    w.clock.advance(30);
    expect(await w.app.ingestSegments(m.id, m.key, [segment('a', 'こんにちわ'), segment('b', 'はい')])).toEqual({ accepted: 0 });
    expect((await stored(w, m.id)).lastTranscriptAt).toBe(T0);
    expect(await w.app.ingestSegments(m.id, m.key, [segment('a', 'こんにちは'), segment('c', '次')])).toEqual({ accepted: 2 });
    expect((await w.app.getTranscript(m.id, m.key)).segments.map((s) => [s.seq, s.sourceId])).toEqual([
      [2, 'b'],
      [3, 'a'],
      [4, 'c'],
    ]);
  });

  it('is only available for push-source meetings', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await expectAppError(w.app.ingestSegments(m.id, m.key, [segment('a', 'x')]), 'invalid');
    await expectAppError(w.app.ingestSegments(m.id, m.key, []), 'invalid');
    expect(await w.meetings.listSegments(m.id)).toEqual([]);
  });

  it('refuses segments for an ended meeting', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await endNow(w, m);
    await expectAppError(w.app.ingestSegments(m.id, m.key, [segment('a', 'x')]), 'conflict');
    await expectAppError(w.app.ingestSegments(m.id, m.key, []), 'conflict');
    expect(await w.meetings.listSegments(m.id)).toEqual([]);
  });

  it('accepts up to 200 segments per request', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const many = Array.from({ length: MAX_SEGMENTS_PER_INGEST + 1 }, (_, n) => segment(`s${n}`, `line ${n}`));
    await expectAppError(w.app.ingestSegments(m.id, m.key, many), 'too_large');
    expect(await w.meetings.listSegments(m.id)).toEqual([]);
    expect(await w.app.ingestSegments(m.id, m.key, many.slice(1))).toEqual({ accepted: 200 });
  });

  it('accepts fields exactly at their length limits', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const big = segment('i'.repeat(MAX_SOURCE_ID), 't'.repeat(MAX_SEGMENT_TEXT), 's'.repeat(MAX_SPEAKER));
    expect(await w.app.ingestSegments(m.id, m.key, [big])).toEqual({ accepted: 1 });
    expect([MAX_SOURCE_ID, MAX_SEGMENT_TEXT, MAX_SPEAKER]).toEqual([200, 4000, 100]);
  });

  it.each([
    ['not an array', { sourceId: 'a', speaker: '', text: 'x' }],
    ['a string instead of segments', 'abc'],
    ['a null segment', [null]],
    ['a primitive segment', ['text']],
    ['a missing sourceId', [{ speaker: '', text: 'x' }]],
    ['an empty sourceId', [segment('', 'x')]],
    ['an over-long sourceId', [segment('i'.repeat(MAX_SOURCE_ID + 1), 'x')]],
    ['a numeric sourceId', [{ sourceId: 1, speaker: '', text: 'x' }]],
    ['a missing speaker', [{ sourceId: 'a', text: 'x' }]],
    ['an over-long speaker', [segment('a', 'x', 's'.repeat(MAX_SPEAKER + 1))]],
    ['a missing text', [{ sourceId: 'a', speaker: '' }]],
    ['an over-long text', [segment('a', 't'.repeat(MAX_SEGMENT_TEXT + 1))]],
    ['one bad segment among good ones', [segment('a', 'x'), { sourceId: 'b' }]],
  ])('rejects %s', async (_name, segments) => {
    const w = setup();
    const m = await pushMeeting(w);
    await expectAppError(w.app.ingestSegments(m.id, m.key, segments as never), 'invalid');
    expect(await w.meetings.listSegments(m.id)).toEqual([]);
  });
});

describe('endMeeting', () => {
  it('only records the request and wakes the tick chain, leaving the work to the tick', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await connect(w, m, 'c1');
    w.notion.appendTranscript('blk', '最後の一言');
    w.notion.failures.fetchTranscript = new Error('must not be called');
    w.clock.advance(30);

    await w.app.endMeeting(m.id, m.key);

    expect(await stored(w, m.id)).toMatchObject({
      status: 'live',
      endRequested: true,
      endedAt: '',
      revision: 0,
      writeCount: 2,
      updatedAt: at(30),
    });
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 0, seq: 0 }]);
    expect(w.summarizer.inputs).toEqual([]);
    expect(w.broadcaster.sent).toEqual([]);
    expect(w.log.entries).toEqual([]);
  });

  it('summarizes what is pending, ends the meeting and tells the viewers on the tick it woke', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await connect(w, m, 'c1');
    await w.app.ingestSegments(m.id, m.key, [{ sourceId: 'a', speaker: '', text: '以上です' }]);
    w.summarizer.enqueue(addDecision('解散'));
    w.clock.advance(90);
    await w.app.endMeeting(m.id, m.key);

    for (const wake of w.scheduler.drain()) await w.app.tick(wake.meetingId, wake.seq);

    expect(w.summarizer.inputs).toMatchObject([{ final: true }]);
    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', endedAt: '2026-01-01T00:01:30.000Z', revision: 2 });
    expect(w.broadcaster.messagesFor('c1').at(-1)).toMatchObject({ revision: 2, meeting: { status: 'ended' } });
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('ends a meeting that Notion still records, reading the latest transcript first', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', '最後の一言');
    await endNow(w, m);
    expect((await w.app.getTranscript(m.id, m.key)).segments).toMatchObject([{ text: '最後の一言' }]);
    expect(w.summarizer.inputs).toMatchObject([{ final: true, newSegments: [{ text: '最後の一言' }] }]);
    expect((await stored(w, m.id)).status).toBe('ended');
  });

  it('ends the meeting even when Notion cannot be read', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.failures.fetchTranscript = new Error('notion down');
    await w.app.endMeeting(m.id, m.key);
    w.scheduler.drain();
    await tick(w, m.id);
    expect((await stored(w, m.id)).status).toBe('ended');
    expect(w.scheduler.ticks).toEqual([]);
    expect(w.log.entries).toMatchObject([{ level: 'warn', data: { meetingId: m.id, orgId: 'default' } }]);
  });

  it('wakes the chain with the very tick the meeting is waiting for, so the two collapse into one', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await connect(w, m, 'c1');
    await tick(w, m.id);
    await tick(w, m.id); // the regular poll tick (seq 2) is now waiting in the queue
    await w.app.endMeeting(m.id, m.key);
    const [, poll, wake] = w.scheduler.drain();
    expect(poll).toEqual({ meetingId: m.id, delaySeconds: 15, seq: 2 });
    expect(wake).toEqual({ meetingId: m.id, delaySeconds: 0, seq: 2 });

    await w.app.tick(m.id, 2);
    const ended = await stored(w, m.id);
    await w.app.tick(m.id, 2);

    expect(ended.status).toBe('ended');
    expect(await stored(w, m.id)).toEqual(ended);
    expect(w.broadcaster.messagesFor('c1')).toHaveLength(1);
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('records a repeated request only once', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.endMeeting(m.id, m.key);
    const requested = await stored(w, m.id);
    w.clock.advance(5);
    await w.app.endMeeting(m.id, m.key);
    expect(await stored(w, m.id)).toEqual(requested);
    // Waking the chain again is harmless (and helps when the first wake-up got lost).
    expect(w.scheduler.ticks).toEqual([
      { meetingId: m.id, delaySeconds: 0, seq: 0 },
      { meetingId: m.id, delaySeconds: 0, seq: 0 },
    ]);
  });

  it('leaves an already ended meeting untouched', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await endNow(w, m);
    const ended = await stored(w, m.id);
    w.clock.advance(60);
    await w.app.endMeeting(m.id, m.key);
    expect(await stored(w, m.id)).toEqual(ended);
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('leaves a meeting that ended on its own untouched', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    w.clock.advance(1800);
    await tick(w, m.id);
    const ended = await stored(w, m.id);
    expect(ended).toMatchObject({ status: 'ended', endRequested: false });
    await w.app.endMeeting(m.id, m.key);
    expect(await stored(w, m.id)).toEqual(ended);
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('keeps the board editable after the end', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await endNow(w, m);
    const { outcome } = await w.app.applyOp(m.id, m.key, 'Ann', { op: 'add', kind: 'topic', text: '追記' });
    expect(outcome.ok).toBe(true);
    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', revision: 2 });
  });
});

describe('applyOp: discussion-map edits', () => {
  it('walks an issue from proposal to confirmed decision, with every step replayable', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const add = async (op: Record<string, unknown>): Promise<BoardItem> => {
      const { outcome } = await w.app.applyOp(m.id, m.key, 'Ann', { op: 'add', ...op } as never);
      return (outcome as { item: BoardItem }).item;
    };
    const issue = await add({ kind: 'issue', text: 'いつ出すか', optionMode: 'xor' });
    const option = await add({ kind: 'option', text: '金曜', parentId: issue.id });
    await add({ kind: 'con', text: 'テストが足りない', parentId: option.id });
    await add({ kind: 'link', from: option.id, to: issue.id, linkType: 'supports' });
    await w.app.applyOp(m.id, m.key, 'Ann', { op: 'update', id: issue.id, baseVersion: 1, fields: { status: 'tentative', chosen: option.id } });
    const { outcome } = await w.app.applyOp(m.id, m.key, 'Bob', { op: 'confirm', id: issue.id, baseVersion: 2 });
    expect(outcome).toMatchObject({ ok: true, item: { status: 'decided', chosen: [option.id], confirmedBy: 'Bob', version: 3 } });

    const { events } = await w.app.getEvents(m.id, m.key, 0);
    expect(events.map((e) => e.by)).toEqual(['Ann', 'Ann', 'Ann', 'Ann', 'Ann', 'Bob']);
    expect(foldEvents(events, 5).items.find((i) => i.id === issue.id)).toMatchObject({ status: 'tentative' });
    expect(foldEvents(events).items).toEqual(await w.meetings.listItems(m.id));
  });

  it('pushes moves and stamps without touching the item version', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.applyOp(m.id, m.key, 'Ann', { op: 'add', kind: 'note', text: 'メモ' });
    await connect(w, m, 'c1');
    await w.app.applyOp(m.id, m.key, 'Bob', { op: 'move', id: 'i1', pos: { x: 10, y: -20 } });
    await w.app.applyOp(m.id, m.key, 'Bob', { op: 'react', id: 'i1', stamp: 'like', on: true });
    expect(w.broadcaster.messagesFor('c1')).toMatchObject([
      { type: 'patch', revision: 2, items: [{ id: 'i1', pos: { x: 10, y: -20 }, version: 1 }] },
      { type: 'patch', revision: 3, items: [{ id: 'i1', reactions: { like: ['Bob'] }, version: 1 }] },
    ]);
    // Second audit, N6: where a card lies and who stamped it is not history. The revisions leave a gap.
    expect((await w.app.getEvents(m.id, m.key, 0)).events.map((e) => e.revision)).toEqual([1]);
    expect(await stored(w, m.id)).toMatchObject({ revision: 3, eventCount: 1 });
    await w.app.applyOp(m.id, m.key, 'Bob', { op: 'unpin', id: 'i1' });
    await w.app.applyOp(m.id, m.key, 'Bob', { op: 'update', id: 'i1', baseVersion: 1, fields: { text: 'メモ2' } });
    expect((await w.app.getEvents(m.id, m.key, 0)).events.map((e) => [e.revision, e.by])).toEqual([
      [1, 'Ann'],
      [5, 'Bob'],
    ]);
    // The layout reaches a replay with the next real change of the card.
    expect(foldEvents((await w.app.getEvents(m.id, m.key, 0)).events).items).toEqual(await w.meetings.listItems(m.id));
  });

  it('rejects hostile ops without storing anything', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    for (const op of [null, 'add', { op: 'drop_table' }, { op: 'add', kind: 'topic', text: 'x'.repeat(501) }, { op: 'move', id: 'i1', pos: { x: 1e9, y: 0 } }]) {
      expect(await w.app.applyOp(m.id, m.key, 'Ann', op as never)).toMatchObject({ outcome: { ok: false } });
    }
    expect(await stored(w, m.id)).toMatchObject({ revision: 0, writeCount: 0 });
  });
});

describe('tick: next up', () => {
  it('hands the current suggestion to the model and publishes a new one', async () => {
    const w = setup({ summarize: { minChars: 1, maxWaitSeconds: 0 } });
    const m = await pushMeeting(w);
    await connect(w, m, 'c1');
    w.summarizer.enqueue({ nextUp: '価格を決める', ops: [] }, { ops: [] }, { nextUp: '', ops: [] });
    for (const [index, sourceId] of ['a', 'b', 'c'].entries()) {
      await w.app.ingestSegments(m.id, m.key, [{ sourceId, speaker: '', text: 'はい' }]);
      await tick(w, m.id);
      expect(w.summarizer.inputs[index]?.nextUp).toBe(['', '価格を決める', '価格を決める'][index]);
    }
    expect((await w.app.getSnapshot(m.id, m.key)).meeting).toMatchObject({ nextUp: '', revision: 2 });
    // The call that changed nothing was not worth a patch.
    expect(w.broadcaster.messagesFor('c1')).toMatchObject([
      { revision: 1, items: [], meeting: { nextUp: '価格を決める' } },
      { revision: 2, items: [], meeting: { nextUp: '' } },
    ]);
  });

  it('lets the closing call set it as well', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.ingestSegments(m.id, m.key, [{ sourceId: 'a', speaker: '', text: chars(600) }]);
    await tick(w, m.id);
    w.summarizer.enqueue((input) => ({ nextUp: `${input.nextUp}次回に持ち越し`, ops: [] }));
    await endNow(w, m);
    expect((await w.app.getSnapshot(m.id, m.key)).meeting).toMatchObject({ status: 'ended', nextUp: '次回に持ち越し' });
  });
});

describe('transcript caps (SEC-1)', () => {
  const seg = (sourceId: string, text = 'x'): { sourceId: string; speaker: string; text: string } => ({ sourceId, speaker: '', text });
  const capLogs = (w: World): unknown[] => w.log.entries.filter((entry) => entry.level === 'warn');

  it('stores pushed segments up to the row cap, then answers full', async () => {
    const w = setup({ maxSegmentsPerMeeting: 3 });
    const m = await pushMeeting(w);
    expect(await w.app.ingestSegments(m.id, m.key, [seg('a'), seg('b')])).toEqual({ accepted: 2 });
    expect(capLogs(w)).toEqual([]);
    const error = await failure(w.app.ingestSegments(m.id, m.key, [seg('c'), seg('d')]));
    expect(error).toMatchObject({ code: 'full' });
    expect((await w.meetings.listSegments(m.id)).map((s) => s.sourceId)).toEqual(['a', 'b', 'c']);
    expect(await stored(w, m.id)).toMatchObject({ lastSeq: 3 });
    expect(capLogs(w)).toEqual([{ level: 'warn', message: expect.any(String), data: { meetingId: m.id, orgId: 'default' } }]);

    await expectAppError(w.app.ingestSegments(m.id, m.key, [seg('e')]), 'full');
    // A rewritten line is a new row too.
    await expectAppError(w.app.ingestSegments(m.id, m.key, [seg('a', 'changed')]), 'full');
    expect(await w.meetings.listSegments(m.id)).toHaveLength(3);
    expect(await stored(w, m.id)).toMatchObject({ lastSeq: 3 });
    // The cap was announced once.
    expect(capLogs(w)).toHaveLength(1);
    // Sending what is already stored is still fine.
    expect(await w.app.ingestSegments(m.id, m.key, [seg('a')])).toEqual({ accepted: 0 });
  });

  it('announces the cap the moment it is reached, even when nothing had to be refused yet', async () => {
    const w = setup({ maxSegmentsPerMeeting: 2 });
    const m = await pushMeeting(w);
    expect(await w.app.ingestSegments(m.id, m.key, [seg('a'), seg('b')])).toEqual({ accepted: 2 });
    expect(capLogs(w)).toHaveLength(1);
    await expectAppError(w.app.ingestSegments(m.id, m.key, [seg('c')]), 'full');
    expect(capLogs(w)).toHaveLength(1);
  });

  it('stops storing once the character cap is reached', async () => {
    const w = setup({ maxTranscriptChars: 12 });
    const m = await pushMeeting(w);
    expect(await w.app.ingestSegments(m.id, m.key, [seg('a', chars(6)), seg('b', chars(5))])).toEqual({ accepted: 2 });
    expect(capLogs(w)).toEqual([]);
    // 11 characters stored: one more segment fits, however long; the next one does not.
    await expectAppError(w.app.ingestSegments(m.id, m.key, [seg('c', chars(30)), seg('d')]), 'full');
    expect((await w.meetings.listSegments(m.id)).map((s) => s.sourceId)).toEqual(['a', 'b', 'c']);
    expect(capLogs(w)).toHaveLength(1);
  });

  it('is full at exactly the character cap', async () => {
    const w = setup({ maxTranscriptChars: 12 });
    const m = await pushMeeting(w);
    await w.app.ingestSegments(m.id, m.key, [seg('a', chars(12))]);
    expect(capLogs(w)).toHaveLength(1);
    await expectAppError(w.app.ingestSegments(m.id, m.key, [seg('b')]), 'full');
  });

  it('counts every stored version of a line towards the character cap', async () => {
    const w = setup({ maxTranscriptChars: 12 });
    const m = await pushMeeting(w);
    await w.app.ingestSegments(m.id, m.key, [seg('a', chars(6))]);
    await w.app.ingestSegments(m.id, m.key, [seg('a', chars(7))]);
    await expectAppError(w.app.ingestSegments(m.id, m.key, [seg('b')]), 'full');
  });

  it('ignores polled transcript beyond the cap with one warning, and keeps the meeting working', async () => {
    const w = setup({ maxSegmentsPerMeeting: 2, summarize: { minChars: 1, maxWaitSeconds: 0 } });
    const m = await notionMeeting(w);
    for (const line of ['一', '二', '三']) w.notion.appendTranscript('blk', line);
    await tick(w, m.id);
    expect((await w.app.getTranscript(m.id, m.key)).segments.map((s) => s.text)).toEqual(['一', '二']);
    expect(w.log.entries).toEqual([{ level: 'warn', message: expect.any(String), data: { meetingId: m.id, orgId: 'default' } }]);
    expect(w.summarizer.inputs).toHaveLength(1);

    w.notion.appendTranscript('blk', '四');
    await tick(w, m.id);
    await tick(w, m.id);
    expect(await w.meetings.listSegments(m.id)).toHaveLength(2);
    expect(w.log.entries).toHaveLength(1);
    expect((await w.app.applyOp(m.id, m.key, 'Ann', { op: 'add', kind: 'topic', text: '予算' })).outcome.ok).toBe(true);
    await endNow(w, m);
    expect((await stored(w, m.id)).status).toBe('ended');
  });

  it('cuts over-long polled lines and speaker names down to what a pushed segment may hold', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', 'x'.repeat(MAX_SEGMENT_TEXT + 1), 's'.repeat(MAX_SPEAKER + 1));
    await tick(w, m.id);
    await tick(w, m.id);
    expect(await w.meetings.listSegments(m.id)).toEqual([
      { seq: 1, sourceId: 'blk-s1', speaker: 's'.repeat(MAX_SPEAKER), text: 'x'.repeat(MAX_SEGMENT_TEXT) },
    ]);
  });
});

describe('LLM budget (SEC-1)', () => {
  const EAGER = { minChars: 1, maxWaitSeconds: 0 };
  async function say(w: World, m: Handle, sourceId: string): Promise<void> {
    await w.app.ingestSegments(m.id, m.key, [{ sourceId, speaker: '', text: 'はい' }]);
    await tick(w, m.id);
    w.scheduler.drain();
  }

  it('counts every summarizer call and pauses the AI when the budget is used up', async () => {
    const w = setup({ maxLlmCallsPerMeeting: 2, summarize: EAGER });
    const m = await pushMeeting(w);
    await connect(w, m, 'c1');
    await say(w, m, 'a');
    expect(await stored(w, m.id)).toMatchObject({ llmCalls: 1, revision: 0 });
    expect((await w.app.getSnapshot(m.id, m.key)).meeting.aiPaused).toBe('');
    expect(w.broadcaster.sent).toEqual([]);

    await say(w, m, 'b');
    // The last call changed nothing on the board, but the clients learn that the AI stopped.
    expect(await stored(w, m.id)).toMatchObject({ llmCalls: 2, revision: 1 });
    expect(w.broadcaster.messagesFor('c1')).toMatchObject([{ type: 'patch', revision: 1, items: [], meeting: { aiPaused: 'budget' } }]);
    expect((await w.app.getSnapshot(m.id, m.key)).meeting.aiPaused).toBe('budget');
    expect((await w.app.getEvents(m.id, m.key, 0)).events).toMatchObject([{ by: 'AI', meeting: { aiPaused: 'budget' } }]);

    await say(w, m, 'c');
    await say(w, m, 'd');
    expect(w.summarizer.inputs).toHaveLength(2);
    expect(await stored(w, m.id)).toMatchObject({ llmCalls: 2, summarizedSeq: 2, lastSeq: 4, revision: 1 });
  });

  it('keeps the meeting usable and lets it end without further calls', async () => {
    const w = setup({ maxLlmCallsPerMeeting: 1, summarize: EAGER });
    const m = await pushMeeting(w);
    await say(w, m, 'a');
    await say(w, m, 'b');
    const { outcome } = await w.app.applyOp(m.id, m.key, 'Ann', { op: 'add', kind: 'topic', text: '予算' });
    expect(outcome.ok).toBe(true);
    // Edits made while paused still say so.
    expect((await w.app.getEvents(m.id, m.key, 1)).events).toMatchObject([{ by: 'Ann', items: [{ id: 'i1' }] }]);
    await endNow(w, m);
    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', llmCalls: 1 });
    expect(w.summarizer.inputs).toHaveLength(1);
    expect((await w.app.getSnapshot(m.id, m.key)).meeting).toMatchObject({ status: 'ended', aiPaused: 'budget' });
  });

  it('skips the closing call when the budget is used up', async () => {
    const w = setup({ maxLlmCallsPerMeeting: 1, summarize: EAGER });
    const m = await pushMeeting(w);
    await say(w, m, 'a');
    await endNow(w, m);
    expect(w.summarizer.inputs).toHaveLength(1);
    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', llmCalls: 1 });
  });

  it('counts the closing call', async () => {
    const w = setup({ maxLlmCallsPerMeeting: 2, summarize: EAGER });
    const m = await pushMeeting(w);
    await say(w, m, 'a');
    await endNow(w, m);
    expect(w.summarizer.inputs).toHaveLength(2);
    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', llmCalls: 2 });
    expect((await w.app.getSnapshot(m.id, m.key)).meeting.aiPaused).toBe('budget');
  });

  it('counts failed calls too, and announces the pause when a failure uses up the budget', async () => {
    const w = setup({ maxLlmCallsPerMeeting: 2, summarize: EAGER });
    const m = await pushMeeting(w);
    await connect(w, m, 'c1');
    w.summarizer.enqueue(new Error('model overloaded'), new Error('model overloaded'));
    await say(w, m, 'a');
    expect(await stored(w, m.id)).toMatchObject({ llmCalls: 1, revision: 0, summarizeFailures: 1 });
    w.clock.advance(600);
    await tick(w, m.id);
    expect(await stored(w, m.id)).toMatchObject({ llmCalls: 2, revision: 1, summarizeFailures: 2 });
    expect(w.broadcaster.messagesFor('c1')).toMatchObject([{ meeting: { aiPaused: 'budget' } }]);
    w.clock.advance(600);
    await tick(w, m.id);
    expect(w.summarizer.inputs).toHaveLength(2);
  });

  it('stops a final pass in the middle when the budget runs out', async () => {
    const w = setup({ maxLlmCallsPerMeeting: 2, maxCharsPerSummarize: 2, summarize: PATIENT });
    const m = await pushMeeting(w);
    await w.app.ingestSegments(m.id, m.key, ['a', 'b', 'c'].map((sourceId) => ({ sourceId, speaker: '', text: 'はい' })));
    await endNow(w, m);
    expect(w.summarizer.inputs).toHaveLength(2);
    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', llmCalls: 2, summarizedSeq: 2 });
  });
});

describe('rotateKeys (SEC-2)', () => {
  it('replaces the key at once: the old link is dead, the new one works', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await w.app.applyOp(m.id, m.key, 'Ann', { op: 'add', kind: 'topic', text: '予算' });
    const before = await stored(w, m.id);

    const rotated = await w.app.rotateKeys(m.id, m.key);

    const newKey = rotated.url.split('/').at(-1) as string;
    expect(rotated).toEqual({ url: `https://board.example/#/m/${m.id}/${newKey}` });
    expect(newKey).not.toBe(m.key);
    await expectAppError(w.app.getSnapshot(m.id, m.key), 'not_found');
    await expectAppError(w.app.applyOp(m.id, m.key, 'Ann', { op: 'add', kind: 'topic', text: 'x' }), 'not_found');
    await expectAppError(w.app.rotateKeys(m.id, m.key), 'not_found');
    expect((await w.app.getSnapshot(m.id, newKey)).items).toHaveLength(1);
    // Nothing a client sees changed, and only the hash of the new key is stored (one write for the key, one
    // for the callout that now carries it).
    expect(await stored(w, m.id)).toEqual({ ...before, editKeyHash: hashKey(newKey), rotatedAt: w.clock.now(), writeCount: before.writeCount + 2 });
    expect((await w.app.getEvents(m.id, newKey, 0)).events).toHaveLength(1);
    expect(w.log.entries).toEqual([{ level: 'info', message: expect.any(String), data: { meetingId: m.id, orgId: 'default' } }]);
  });

  it('drops every connection of the meeting, and only of that meeting', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const other = await pushMeeting(w);
    await connect(w, m, 'c1');
    await connect(w, m, 'c2');
    await connect(w, other, 'c3');

    const { url } = await w.app.rotateKeys(m.id, m.key);

    expect(w.broadcaster.closed).toEqual(['c1', 'c2']);
    expect(await w.connections.listConnections(m.id)).toEqual([]);
    expect(await w.connections.getConnection('c3')).toBeDefined();
    // Nobody is told the new key over the old sockets.
    expect(w.broadcaster.sent).toEqual([]);
    // A dropped client cannot come back with the old key, but can with the new one.
    await w.app.wsMessage('c4', JSON.stringify({ type: 'auth', meetingId: m.id, key: m.key, name: 'Ann' }));
    expect(w.broadcaster.messagesFor('c4')).toEqual([{ type: 'auth_failed', reason: 'invalid' }]);
    await connect(w, { id: m.id, key: url.split('/').at(-1) as string }, 'c5');
    expect((await w.connections.listConnections(m.id)).map((c) => c.connectionId)).toEqual(['c5']);
  });

  it('rewrites the Notion callout with the new link', async () => {
    const w = setup();
    const m = await notionMeeting(w, '週次定例');
    const { url } = await w.app.rotateKeys(m.id, m.key);
    expect(w.notion.calls.at(-1)).toEqual({ method: 'updateBoardLink', calloutBlockIds: ['callout-1'], url });
    expect(w.notion.boardLinks.map((link) => link.url)).toEqual([url]);
  });

  it('rewrites the callout in the language of what the board says by then, or else of the title', async () => {
    const w = setup();
    const m = await notionMeeting(w, '');
    expect(w.notion.calls[0]).not.toHaveProperty('language');
    await w.app.rotateKeys(m.id, m.key);
    expect(w.notion.calls.at(-1)).not.toHaveProperty('language');

    const titled = setup();
    const english = await notionMeeting(titled);
    expect(titled.notion.calls[0]).toMatchObject({ method: 'postBoardLink', language: 'en' });
    const { url } = await titled.app.rotateKeys(english.id, english.key);
    expect(titled.notion.calls.at(-1)).toMatchObject({ method: 'updateBoardLink', language: 'en' });
    await titled.app.applyOp(english.id, url.slice(url.lastIndexOf('/') + 1), 'Ann', { op: 'add', kind: 'note', text: '出荷日' });
    titled.clock.advance(60);
    await titled.app.rotateKeys(english.id, url.slice(url.lastIndexOf('/') + 1));
    expect(titled.notion.calls.at(-1)).toMatchObject({ method: 'updateBoardLink' });
    expect(titled.notion.calls.at(-1)).not.toHaveProperty('language');
  });

  it('still rotates when Notion cannot be reached or a socket cannot be closed', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await connect(w, m, 'c1');
    w.notion.failures.updateBoardLink = new Error(`notion 500 for ${m.key}`);
    w.broadcaster.failWith = new TypeError('socket exploded');

    const { url } = await w.app.rotateKeys(m.id, m.key);

    await expectAppError(w.app.getSnapshot(m.id, m.key), 'not_found');
    expect(await w.connections.listConnections(m.id)).toEqual([]);
    // What was reported, not in which order the independent clean-ups ran.
    expect(w.log.entries).toHaveLength(3);
    expect(w.log.entries).toEqual(
      expect.arrayContaining([
        { level: 'warn', message: expect.any(String), data: { connectionId: 'c1', error: 'TypeError' } },
        { level: 'warn', message: expect.any(String), data: { meetingId: m.id, orgId: 'default', error: 'Error' } },
        { level: 'info', message: expect.any(String), data: { meetingId: m.id, orgId: 'default' } },
      ]),
    );
    const logged = JSON.stringify(w.log.entries);
    expect(logged).not.toContain(m.key);
    expect(logged).not.toContain(url.split('/').at(-1));
  });

  it('does not touch Notion for a meeting without a callout', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    w.notion.failures.updateBoardLink = new Error('must not be called');
    await w.app.rotateKeys(m.id, m.key);
    expect(w.log.entries.map((entry) => entry.level)).toEqual(['info']);
  });

  it('is open to the admin, and to nobody else', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const before = await stored(w, m.id);
    for (const key of [undefined, '', 'wrong', ADMIN.slice(1)]) {
      await expectAppError(w.app.rotateKeys(m.id, key), 'not_found');
    }
    await expectAppError(w.app.rotateKeys('ghost', m.key), 'not_found');
    expect(await stored(w, m.id)).toEqual(before);

    const { url } = await w.app.rotateKeys(m.id, ADMIN);
    await expectAppError(w.app.getSnapshot(m.id, m.key), 'not_found');
    expect((await w.app.getSnapshot(m.id, url.split('/').at(-1))).meeting.id).toBe(m.id);
    // Even the admin cannot rotate what does not exist.
    await expectAppError(w.app.rotateKeys('ghost', ADMIN), 'not_found');
    await expectAppError(w.app.rotateKeys('../x', ADMIN), 'not_found');
  });

  it('turns away a client that was authenticating with the old key while the key was rotated', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const addConnection = w.connections.addConnection.bind(w.connections);
    let rotated: Promise<unknown> | undefined;
    w.connections.addConnection = async (connection) => {
      // The rotation's sweep of the connections runs before this one is registered.
      rotated ??= w.app.rotateKeys(m.id, m.key);
      await rotated;
      await addConnection(connection);
    };
    await w.app.wsMessage('c1', JSON.stringify({ type: 'auth', meetingId: m.id, key: m.key, name: 'Ann' }));
    expect(w.broadcaster.messagesFor('c1')).toEqual([{ type: 'auth_failed', reason: 'invalid' }]);
    expect(w.broadcaster.closed).toEqual(['c1']);
    expect(await w.connections.listConnections(m.id)).toEqual([]);
  });
});

describe('deleteMeeting (SEC-2)', () => {
  /** A Notion meeting with everything a meeting can have stored. */
  async function busyMeeting(w: World): Promise<Handle> {
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(600));
    w.summarizer.enqueue(addDecision('金曜にリリース'));
    await tick(w, m.id);
    await w.app.applyOp(m.id, m.key, 'Ann', { op: 'add', kind: 'topic', text: '予算' });
    expect(await w.meetings.listItems(m.id)).toHaveLength(2);
    expect(await w.meetings.listSegments(m.id)).toHaveLength(1);
    expect(await w.meetings.listEvents(m.id, 0, 10)).toHaveLength(2);
    return m;
  }

  it('leaves nothing behind', async () => {
    const w = setup();
    const m = await busyMeeting(w);
    const other = await pushMeeting(w);
    await connect(w, m, 'c1');
    await connect(w, other, 'c2');
    w.log.entries.length = 0;

    await w.app.deleteMeeting(m.id, m.key);

    await expectErased(w, m.id, 'notion:blk');
    expect(await w.meetings.listLiveMeetingIds()).toEqual([other.id]);
    expect(await w.connections.getConnection('c1')).toBeUndefined();
    expect(w.broadcaster.closed).toEqual(['c1']);
    expect(w.notion.calls.at(-1)).toEqual({ method: 'removeBoardLink', calloutBlockIds: ['callout-1'] });
    expect(w.notion.boardLinks).toEqual([]);
    expect(w.log.entries).toEqual([{ level: 'info', message: expect.any(String), data: { meetingId: m.id, orgId: 'default' } }]);
    // The other meeting is untouched.
    expect(await w.connections.getConnection('c2')).toBeDefined();
    expect((await w.app.getSnapshot(other.id, other.key)).meeting.id).toBe(other.id);
  });

  it('makes the board vanish for its key, like a meeting that never existed', async () => {
    const w = setup();
    const m = await busyMeeting(w);
    await w.app.deleteMeeting(m.id, m.key);
    await expectAppError(w.app.getSnapshot(m.id, m.key), 'not_found');
    await expectAppError(w.app.getTranscript(m.id, m.key), 'not_found');
    await expectAppError(w.app.getEvents(m.id, m.key, 0), 'not_found');
    await expectAppError(w.app.applyOp(m.id, m.key, 'Ann', { op: 'add', kind: 'topic', text: 'x' }), 'not_found');
    // The key died with the meeting, so its holder cannot tell a second deletion from a wrong key.
    await expectAppError(w.app.deleteMeeting(m.id, m.key), 'not_found');
  });

  it('is idempotent for the admin, also for a meeting that never existed', async () => {
    const w = setup();
    const m = await busyMeeting(w);
    await w.app.deleteMeeting(m.id, ADMIN);
    await expectErased(w, m.id, 'notion:blk');
    const calls = w.notion.calls.length;
    w.log.entries.length = 0;
    await w.app.deleteMeeting(m.id, ADMIN);
    await w.app.deleteMeeting('ghost', ADMIN);
    await w.app.deleteMeeting('../../x', ADMIN);
    expect(w.notion.calls).toHaveLength(calls);
    expect(w.log.entries).toEqual([]);
  });

  it('never touches a store for an id it could not have handed out', async () => {
    const w = setup();
    const touched: string[] = [];
    w.meetings.deleteMeeting = async (id) => touched.push(id) > 0;
    w.meetings.getMeeting = async (id) => void touched.push(id);
    await w.app.deleteMeeting('M#x', ADMIN);
    expect(touched).toEqual([]);
  });

  it('deletes nothing without the meeting key or the admin key', async () => {
    const w = setup();
    const m = await busyMeeting(w);
    await connect(w, m, 'c1');
    for (const key of [undefined, '', 'wrong', `${m.key}x`]) {
      await expectAppError(w.app.deleteMeeting(m.id, key), 'not_found');
    }
    await expectAppError(w.app.deleteMeeting('ghost', m.key), 'not_found');
    expect(await w.meetings.listItems(m.id)).toHaveLength(2);
    expect(w.broadcaster.closed).toEqual([]);
    expect(w.notion.boardLinks).toHaveLength(1);
  });

  it('still deletes when Notion cannot be reached or a socket cannot be closed', async () => {
    const w = setup();
    const m = await busyMeeting(w);
    await connect(w, m, 'c1');
    w.log.entries.length = 0;
    w.notion.failures.removeBoardLink = new RangeError('notion 500');
    w.broadcaster.failWith = new Error('socket exploded');
    await w.app.deleteMeeting(m.id, m.key);
    await expectErased(w, m.id, 'notion:blk');
    expect(w.log.entries).toHaveLength(3);
    expect(w.log.entries).toEqual(
      expect.arrayContaining([
        { level: 'warn', message: expect.any(String), data: { connectionId: 'c1', error: 'Error' } },
        { level: 'warn', message: expect.any(String), data: { meetingId: m.id, orgId: 'default', error: 'RangeError' } },
        { level: 'info', message: expect.any(String), data: { meetingId: m.id, orgId: 'default' } },
      ]),
    );
  });

  it('forgets the connections even when the store does not do it by itself', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await connect(w, m, 'c1');
    const deleteMeeting = w.meetings.deleteMeeting.bind(w.meetings);
    w.meetings.deleteMeeting = async (id) => {
      const kept = await w.connections.listConnections(id);
      const done = await deleteMeeting(id);
      for (const connection of kept) await w.connections.addConnection(connection);
      return done;
    };
    await w.app.deleteMeeting(m.id, m.key);
    expect(await w.connections.getConnection('c1')).toBeUndefined();
    expect(w.broadcaster.closed).toEqual(['c1']);
  });

  it('does not touch Notion for a meeting without a callout', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    w.notion.failures.removeBoardLink = new Error('must not be called');
    await w.app.deleteMeeting(m.id, m.key);
    expect(w.log.entries.map((entry) => entry.level)).toEqual(['info']);
  });

  it('stops the tick chain of the deleted meeting', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await tick(w, m.id);
    const [pending] = w.scheduler.drain();
    await w.app.deleteMeeting(m.id, m.key);
    await w.app.tick(m.id, pending?.seq as number);
    expect(w.scheduler.ticks).toEqual([]);
    await expectErased(w, m.id, 'notion:blk');
  });
});

describe('WebSocket: authentication', () => {
  const authFrame = (m: Handle, over: Record<string, unknown> = {}): string =>
    JSON.stringify({ type: 'auth', meetingId: m.id, key: m.key, name: 'Ann', ...over });

  it('registers the connection under an opaque peer id and says so', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.wsMessage('conn-1', authFrame(m, { name: '  田中  ' }));
    expect(w.broadcaster.sent).toEqual([{ connectionId: 'conn-1', message: { type: 'auth_ok', peer: expect.any(String) } }]);
    const peer = (w.broadcaster.sent[0]?.message as { peer: string }).peer;
    expect(peer).not.toBe('conn-1');
    expect(await w.connections.listConnections(m.id)).toEqual([{ connectionId: 'conn-1', meetingId: m.id, peer, name: '田中' }]);
    expect(w.broadcaster.closed).toEqual([]);
    expect(w.log.entries).toEqual([]);
  });

  it('stores a display name that cannot pass for the AI', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.wsMessage('c1', authFrame(m, { name: 'ａｉ' }));
    expect((await w.connections.getConnection('c1'))?.name).toBe('AI（参加者）');
  });

  it('answers a wrong key and an unknown meeting identically, then closes', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.wsMessage('c1', authFrame(m, { key: 'wrong' }));
    await w.app.wsMessage('c2', authFrame(m, { meetingId: 'ghost' }));
    await w.app.wsMessage('c3', authFrame(m, { key: ADMIN }));
    expect(w.broadcaster.messagesFor('c1')).toEqual([{ type: 'auth_failed', reason: 'invalid' }]);
    expect(w.broadcaster.messagesFor('c2')).toEqual(w.broadcaster.messagesFor('c1'));
    expect(w.broadcaster.messagesFor('c3')).toEqual(w.broadcaster.messagesFor('c1'));
    expect(w.broadcaster.closed).toEqual(['c1', 'c2', 'c3']);
    expect(await w.connections.listConnections(m.id)).toEqual([]);
    expect(await w.connections.listConnections('ghost')).toEqual([]);
  });

  it('closes a connection whose first frame is not a well-formed auth, without a word', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const asked: string[] = [];
    w.meetings.getMeeting = async (id) => void asked.push(id);
    const frames = [
      '',
      '{oops',
      'null',
      '[]',
      '"auth"',
      '{}',
      JSON.stringify({ type: 'presence', cursor: null, selection: '' }),
      JSON.stringify({ type: 'patch', meetingId: m.id }),
      authFrame(m, { name: undefined }),
      authFrame(m, { name: 5 }),
      authFrame(m, { key: '' }),
      authFrame(m, { key: undefined }),
      authFrame(m, { key: ['x'] }),
      authFrame(m, { meetingId: undefined }),
      authFrame(m, { meetingId: { $ne: '' } }),
      authFrame(m, { meetingId: '../x' }),
      authFrame(m, { meetingId: 'x'.repeat(65) }),
      `{"type":"auth","__proto__":{"meetingId":"${m.id}","key":"${m.key}","name":"x"}}`,
    ];
    for (const [index, frame] of frames.entries()) {
      await w.app.wsMessage(`c${index}`, frame);
    }
    expect(w.broadcaster.sent).toEqual([]);
    expect(w.broadcaster.closed).toEqual(frames.map((_, index) => `c${index}`));
    expect(asked).toEqual([]);
    expect(await w.connections.listConnections(m.id)).toEqual([]);
    expect(w.log.entries).toEqual([]);
  });

  it('gives an unauthenticated connection three frames at most', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    // (A transport that is slow to close keeps delivering frames.)
    for (const connectionId of ['slow', 'patient']) {
      await w.app.wsMessage(connectionId, authFrame(m, { key: 'guess-1' }));
      await w.app.wsMessage(connectionId, authFrame(m, { key: 'guess-2' }));
    }
    w.broadcaster.sent.length = 0;
    w.broadcaster.gone.clear();
    await w.app.wsMessage('patient', authFrame(m));
    expect(w.broadcaster.messagesFor('patient')).toEqual([{ type: 'auth_ok', peer: expect.any(String) }]);

    await w.app.wsMessage('slow', authFrame(m, { key: 'guess-3' }));
    w.broadcaster.sent.length = 0;
    w.broadcaster.closed.length = 0;
    w.broadcaster.gone.clear();
    // The fourth frame is not even looked at, right key or not.
    await w.app.wsMessage('slow', authFrame(m));
    expect(w.broadcaster.sent).toEqual([]);
    expect(w.broadcaster.closed).toEqual(['slow']);
    expect(await w.connections.getConnection('slow')).toBeUndefined();
  });

  it('closes a connection that sends an oversized frame, without doing any other work', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const counted: string[] = [];
    const count = w.connections.countUnauthenticated.bind(w.connections);
    w.connections.countUnauthenticated = async (id) => {
      counted.push(id);
      return count(id);
    };
    const reads: string[] = [];
    w.connections.getConnection = async (id) => void reads.push(id);
    for (let n = 0; n < 5; n += 1) await w.app.wsMessage('c1', authFrame(m, { name: 'x'.repeat(1024) }));
    await w.app.wsMessage('c1', authFrame(m, { name: 'あ'.repeat(330) }));
    await w.app.wsMessage('c1', undefined as never);
    await w.app.wsMessage('c1', { type: 'auth' } as never);
    expect(reads).toEqual([]);
    expect(counted).toEqual([]);
    // Second audit, N9: each of them costs the sender its connection.
    expect(w.broadcaster.closed).toEqual(['c1']);
    expect(w.broadcaster.sent).toEqual([]);
  });

  it('accepts a frame of exactly 1024 bytes', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const frame = authFrame(m, { name: `Ann${' '.repeat(1024 - Buffer.byteLength(authFrame(m)))}` });
    expect(Buffer.byteLength(frame)).toBe(1024);
    await w.app.wsMessage('c1', frame);
    expect((await w.connections.getConnection('c1'))?.name).toBe('Ann');
  });

  it('refuses connections beyond the cap of a meeting with "full"', async () => {
    const w = setup({ maxConnectionsPerMeeting: 2 });
    const m = await pushMeeting(w);
    const other = await pushMeeting(w);
    await connect(w, m, 'c1');
    await connect(w, m, 'c2');
    await w.app.wsMessage('c3', authFrame(m));
    expect(w.broadcaster.messagesFor('c3')).toEqual([{ type: 'auth_failed', reason: 'full' }]);
    expect(w.broadcaster.closed).toEqual(['c3']);
    expect((await w.connections.listConnections(m.id)).map((c) => c.connectionId)).toEqual(['c1', 'c2']);
    // A wrong key learns nothing about how busy the meeting is.
    await w.app.wsMessage('c4', authFrame(m, { key: 'wrong' }));
    expect(w.broadcaster.messagesFor('c4')).toEqual([{ type: 'auth_failed', reason: 'invalid' }]);
    // Other meetings have their own cap, and a freed place can be taken.
    await connect(w, other, 'c5');
    await w.app.disconnect('c1');
    await connect(w, m, 'c6');
  });

  it('forgets a connection that is gone before it could be welcomed', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    w.broadcaster.gone.add('c1');
    await w.app.wsMessage('c1', authFrame(m));
    expect(await w.connections.listConnections(m.id)).toEqual([]);
  });

  it('survives a transport that fails while answering', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    w.broadcaster.failWith = new Error(`gone: ${m.key}`);
    await w.app.wsMessage('c1', authFrame(m, { key: 'wrong' }));
    await w.app.wsMessage('c2', '{}');
    expect(w.log.entries).toEqual([
      { level: 'warn', message: expect.any(String), data: { connectionId: 'c1', error: 'Error' } },
      { level: 'warn', message: expect.any(String), data: { connectionId: 'c1', error: 'Error' } },
      { level: 'warn', message: expect.any(String), data: { connectionId: 'c2', error: 'Error' } },
    ]);
  });

  it('ignores whatever an authenticated connection sends besides presence', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const other = await pushMeeting(w);
    await connect(w, m, 'c1', 'Ann');
    await connect(w, m, 'c2', 'Bob');
    const before = await w.connections.getConnection('c1');
    for (const frame of ['{oops', '{}', authFrame(other, { name: 'Mallory' }), authFrame(m, { key: 'wrong' }), authFrame(m), authFrame(m)]) {
      await w.app.wsMessage('c1', frame);
    }
    expect(w.broadcaster.sent).toEqual([]);
    expect(w.broadcaster.closed).toEqual([]);
    expect(await w.connections.getConnection('c1')).toEqual(before);
    expect(await w.connections.listConnections(other.id)).toEqual([]);
  });

  it('sends board patches to authenticated connections of the meeting only', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const other = await pushMeeting(w);
    await connect(w, m, 'member');
    await connect(w, other, 'elsewhere');
    await w.app.wsMessage('stranger', authFrame(m, { key: 'wrong' }));
    await w.app.wsMessage('lurker', '{}');
    w.broadcaster.sent.length = 0;
    w.broadcaster.gone.clear();
    await w.app.applyOp(m.id, m.key, 'Ann', { op: 'add', kind: 'topic', text: '予算' });
    expect(w.broadcaster.sent.map((s) => s.connectionId)).toEqual(['member']);
  });

  it('never logs a key, whatever happens during authentication', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    w.broadcaster.failWith = new Error(m.key);
    await w.app.wsMessage('c1', authFrame(m));
    await w.app.wsMessage('c2', authFrame(m, { key: 'wrong-key-value' }));
    const logged = JSON.stringify(w.log.entries);
    expect(logged).not.toContain(m.key);
    expect(logged).not.toContain('wrong-key-value');
  });
});

describe('WebSocket: presence', () => {
  const presence = (over: Record<string, unknown> = {}): string =>
    JSON.stringify({ type: 'presence', cursor: { x: 10, y: -20.5 }, selection: 'i7', ...over });

  async function room(overrides: Partial<AppConfig> = {}) {
    const w = setup(overrides);
    const m = await pushMeeting(w);
    const other = await pushMeeting(w);
    const peers = { ann: await connect(w, m, 'ann', 'Ann'), bob: await connect(w, m, 'bob', 'Bob'), cat: await connect(w, m, 'cat', 'Cat') };
    await connect(w, other, 'zed', 'Zed');
    return { w, m, other, peers };
  }

  it('relays to the other connections of the meeting, under the opaque peer id', async () => {
    const { w, m, peers } = await room();
    await w.app.wsMessage('ann', presence({ extra: 'dropped', name: 'AI', peer: 'forged' }));
    const message = { type: 'presence', peer: peers.ann, name: 'Ann', cursor: { x: 10, y: -20.5 }, selection: 'i7' };
    expect(w.broadcaster.sent).toEqual([
      { connectionId: 'bob', message },
      { connectionId: 'cat', message },
    ]);
    expect(JSON.stringify(w.broadcaster.sent)).not.toContain('"ann"');
    // Never stored.
    expect(await stored(w, m.id)).toMatchObject({ revision: 0, writeCount: 0 });
    expect(await w.meetings.listEvents(m.id, 0, 10)).toEqual([]);
  });

  it('relays a pointer that left the canvas and a cleared selection', async () => {
    const { w, peers } = await room();
    await w.app.wsMessage('bob', presence({ cursor: null, selection: '' }));
    expect(w.broadcaster.messagesFor('ann')).toEqual([{ type: 'presence', peer: peers.bob, name: 'Bob', cursor: null, selection: '' }]);
  });

  it('accepts coordinates up to the edge of the canvas', async () => {
    const { w } = await room();
    await w.app.wsMessage('ann', presence({ cursor: { x: 100000, y: -100000 }, selection: 'i999999999' }));
    expect(w.broadcaster.messagesFor('bob')).toMatchObject([{ cursor: { x: 100000, y: -100000 }, selection: 'i999999999' }]);
  });

  it('drops malformed presence silently and keeps the connection', async () => {
    const { w } = await room();
    const frames = [
      presence({ cursor: { x: 100000.5, y: 0 } }),
      presence({ cursor: { x: 0, y: -100001 } }),
      '{"type":"presence","cursor":{"x":1e999,"y":0},"selection":""}',
      '{"type":"presence","cursor":{"x":0,"y":-1e999},"selection":""}',
      presence({ cursor: { x: '1', y: 2 } }),
      presence({ cursor: { x: 1, y: null } }),
      presence({ cursor: { x: 1 } }),
      presence({ cursor: [1, 2] }),
      presence({ cursor: 'here' }),
      presence({ cursor: undefined }),
      presence({ selection: undefined }),
      presence({ selection: 7 }),
      presence({ selection: 'no spaces' }),
      presence({ selection: '<script>' }),
      presence({ selection: 'i1234567890' }),
      presence({ selection: 'i0' }),
      presence({ selection: 'A'.repeat(40) }),
      presence({ selection: ['i1'] }),
      presence({ padding: 'x'.repeat(512) }),
    ];
    for (const frame of frames) {
      w.clock.advance(1);
      await w.app.wsMessage('ann', frame);
    }
    expect(w.broadcaster.sent).toEqual([]);
    expect(w.broadcaster.closed).toEqual([]);
    expect(w.log.entries).toEqual([]);
    expect(await w.connections.getConnection('ann')).toBeDefined();
  });

  it('accepts a presence frame of exactly 512 bytes, and not one byte more', async () => {
    const { w } = await room();
    const sized = (bytes: number): string => {
      const frame = presence({ padding: 'x'.repeat(bytes - Buffer.byteLength(presence({ padding: '' }))) });
      expect(Buffer.byteLength(frame)).toBe(bytes);
      return frame;
    };
    await w.app.wsMessage('ann', sized(513));
    expect(w.broadcaster.sent).toEqual([]);
    w.clock.advance(1);
    await w.app.wsMessage('ann', sized(512));
    expect(w.broadcaster.messagesFor('bob')).toHaveLength(1);
  });

  it('relays at most one presence per connection per 200 ms', async () => {
    const { w } = await room();
    const step = (ms: number): void => w.clock.advance(ms / 1000);
    await w.app.wsMessage('ann', presence({ selection: 'i1' }));
    step(150);
    await w.app.wsMessage('ann', presence({ selection: 'i150' }));
    // Another connection has its own allowance.
    await w.app.wsMessage('bob', presence({ selection: 'i2' }));
    step(49);
    await w.app.wsMessage('ann', presence({ selection: 'i199' }));
    step(1);
    // 200 ms after the last one that was relayed: the dropped ones did not postpone it.
    await w.app.wsMessage('ann', presence({ selection: 'i200' }));
    step(199);
    await w.app.wsMessage('ann', presence({ selection: 'i399' }));
    expect(w.broadcaster.messagesFor('cat').map((message) => (message as { selection: string }).selection)).toEqual(['i1', 'i2', 'i200']);
  });

  it('spends neither a read nor a fan-out on a flood', async () => {
    const { w } = await room();
    const reads: string[] = [];
    const getConnection = w.connections.getConnection.bind(w.connections);
    w.connections.getConnection = async (id) => {
      reads.push(id);
      return getConnection(id);
    };
    for (let n = 0; n < 30; n += 1) await w.app.wsMessage('ann', presence());
    // (Third audit, R1: the connection comes with the count of the frame; it is never read separately.)
    expect(reads).toEqual([]);
    expect(w.broadcaster.messagesFor('bob')).toHaveLength(1);
    expect(w.broadcaster.closed).toEqual([]);
  });

  it('closes an unauthenticated connection that sends presence', async () => {
    const { w } = await room();
    await w.app.wsMessage('stranger', presence());
    expect(w.broadcaster.sent).toEqual([]);
    expect(w.broadcaster.closed).toEqual(['stranger']);
  });

  it('tells the others when a participant leaves', async () => {
    const { w, m, peers } = await room();
    await w.app.disconnect('ann');
    const gone = { type: 'presence', peer: peers.ann, name: 'Ann', cursor: null, selection: '', gone: true };
    expect(w.broadcaster.sent).toEqual([
      { connectionId: 'bob', message: gone },
      { connectionId: 'cat', message: gone },
    ]);
    expect((await w.connections.listConnections(m.id)).map((c) => c.connectionId)).toEqual(['bob', 'cat']);
    // Disconnecting twice, or a connection that never authenticated, is nothing.
    w.broadcaster.sent.length = 0;
    await w.app.disconnect('ann');
    await w.app.disconnect('never-seen');
    expect(w.broadcaster.sent).toEqual([]);
  });

  it('forgets a peer that turns out to be gone, and survives a failing transport', async () => {
    const { w, m } = await room();
    w.broadcaster.gone.add('bob');
    await w.app.wsMessage('ann', presence());
    expect((await w.connections.listConnections(m.id)).map((c) => c.connectionId)).toEqual(['ann', 'cat']);
    w.broadcaster.failWith = new Error('socket exploded');
    await w.app.disconnect('ann');
    expect(w.log.entries).toEqual([{ level: 'warn', message: expect.any(String), data: { connectionId: 'cat', error: 'Error' } }]);
  });

  it('can be switched off: nothing is relayed, everything else works', async () => {
    const { w, m } = await room({ presenceEnabled: false });
    await w.app.wsMessage('ann', presence());
    await w.app.disconnect('cat');
    expect(w.broadcaster.sent).toEqual([]);
    expect(w.broadcaster.closed).toEqual([]);
    expect((await w.connections.listConnections(m.id)).map((c) => c.connectionId)).toEqual(['ann', 'bob']);
    await w.app.applyOp(m.id, m.key, 'Ann', { op: 'add', kind: 'topic', text: '予算' });
    expect(w.broadcaster.sent.map((s) => s.connectionId)).toEqual(['ann', 'bob']);
  });
});

describe('logs', () => {
  it('never contain keys, tokens, transcript or card text', async () => {
    const w = setup({ summarize: { minChars: 1, maxWaitSeconds: 0 }, maxSegmentsPerMeeting: 3, maxSummarizeFailures: 1 });
    const secrets = ['SECRET-TRANSCRIPT', 'SECRET-CARD', 'SECRET-SUMMARY', 'SECRET-ERROR', TOKEN, ADMIN];
    await handshake(w);
    const push = await w.app.createPushToken(ADMIN, 'SECRET-LABEL');
    secrets.push(push.token, 'SECRET-LABEL');
    const m = await notionMeeting(w);
    secrets.push(m.key);
    w.notion.appendTranscript('blk', 'SECRET-TRANSCRIPT', 'SECRET-TRANSCRIPT');
    w.summarizer.enqueue(
      { summary: 'SECRET-SUMMARY', ops: [{ op: 'add', kind: 'fact', text: 'SECRET-CARD' }, { op: 'update', id: 'SECRET-CARD', fields: {} }] },
      new Error('SECRET-ERROR'),
    );
    await tick(w, m.id);
    w.notion.appendTranscript('blk', 'SECRET-TRANSCRIPT 2');
    await tick(w, m.id);
    for (const line of ['3', '4']) w.notion.appendTranscript('blk', `SECRET-TRANSCRIPT ${line}`);
    w.notion.failures.fetchTranscript = new Error('SECRET-ERROR');
    await tick(w, m.id);
    delete w.notion.failures.fetchTranscript;
    await tick(w, m.id);
    await connect(w, m, 'c1', 'SECRET-CARD');
    w.broadcaster.failWith = new Error('SECRET-ERROR');
    w.notion.failures.updateBoardLink = new Error('SECRET-ERROR');
    w.notion.failures.removeBoardLink = new Error('SECRET-ERROR');
    await w.app.applyOp(m.id, m.key, 'SECRET-CARD', { op: 'add', kind: 'note', text: 'SECRET-CARD' });
    const { url } = await w.app.rotateKeys(m.id, m.key);
    secrets.push(url.split('/').at(-1) as string);
    await w.app.createMeetingManually(push.token, { title: 'SECRET-CARD' });
    await w.app.deletePushToken(ADMIN, push.id);
    await w.app.deleteMeeting(m.id, ADMIN);

    expect(w.log.entries.length).toBeGreaterThan(8);
    const logged = JSON.stringify(w.log.entries);
    for (const secret of secrets) expect(logged).not.toContain(secret);
  });
});

describe('WebSocket: keepalive ping', () => {
  const PING = '{"type":"ping"}';

  it('is a no-op for an authenticated connection: nothing is answered, nothing is relayed, as often as it comes', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await connect(w, m, 'c1', 'Ann');
    await connect(w, m, 'c2', 'Bob');
    const before = await w.connections.listConnections(m.id);
    for (let i = 0; i < 10; i += 1) await w.app.wsMessage('c1', PING);
    expect(w.broadcaster.sent).toEqual([]);
    expect(w.broadcaster.closed).toEqual([]);
    expect(await w.connections.listConnections(m.id)).toEqual(before);
    expect(w.log.entries).toEqual([]);
    // The connection still takes part afterwards.
    w.clock.advance(1);
    await w.app.wsMessage('c1', JSON.stringify({ type: 'presence', cursor: null, selection: '' }));
    expect(w.broadcaster.sent.map((s) => s.connectionId)).toEqual(['c2']);
  });

  it('does not keep an unauthenticated connection alive: it counts as a frame that is not auth', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.wsMessage('lurker', PING);
    expect(w.broadcaster.sent).toEqual([]);
    expect(w.broadcaster.closed).toEqual(['lurker']);
    expect(await w.connections.listConnections(m.id)).toEqual([]);
    // Each one is counted like any other frame: the connection cannot authenticate after its allowance.
    w.broadcaster.gone.clear();
    await w.app.wsMessage('lurker', PING);
    await w.app.wsMessage('lurker', PING);
    await w.app.wsMessage('lurker', JSON.stringify({ type: 'auth', meetingId: m.id, key: m.key, name: 'Ann' }));
    expect(w.broadcaster.sent).toEqual([]);
    expect(await w.connections.getConnection('lurker')).toBeUndefined();
  });
});

describe('getTranscript: pages', () => {
  const segment = (n: number, text = `line ${n}`) => ({ sourceId: `s${n}`, speaker: '', text });

  async function withSegments(w: World, count: number, text?: string): Promise<Handle> {
    const m = await pushMeeting(w);
    for (let from = 1; from <= count; from += 100) {
      const batch = [];
      for (let n = from; n < from + 100 && n <= count; n += 1) batch.push(segment(n, text));
      await w.app.ingestSegments(m.id, m.key, batch);
    }
    return m;
  }
  const seqs = (page: { segments: Array<{ seq: number }> }): number[] => page.segments.map((s) => s.seq);
  const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);

  it('returns everything and no more-flag while the transcript fits one page', async () => {
    const w = setup();
    const m = await withSegments(w, 500);
    const page = await w.app.getTranscript(m.id, m.key);
    expect(seqs(page)).toEqual(range(1, 500));
    expect(page.more).toBe(false);
    expect(await w.app.getTranscript(m.id, m.key, 500)).toEqual({ segments: [], more: false });
  });

  it('returns 500 segments per page by default and says that there are more', async () => {
    const w = setup();
    const m = await withSegments(w, 501);
    const first = await w.app.getTranscript(m.id, m.key);
    expect(seqs(first)).toEqual(range(1, 500));
    expect(first.more).toBe(true);
    expect(await w.app.getTranscript(m.id, m.key, 500)).toEqual({ segments: [{ seq: 501, sourceId: 's501', speaker: '', text: 'line 501' }], more: false });
  });

  it('continues after the given seq with as many segments as asked for', async () => {
    const w = setup();
    const m = await withSegments(w, 10);
    expect(await w.app.getTranscript(m.id, m.key, 3, 2)).toMatchObject({ segments: [{ seq: 4 }, { seq: 5 }], more: true });
    expect(await w.app.getTranscript(m.id, m.key, 8, 2)).toMatchObject({ segments: [{ seq: 9 }, { seq: 10 }], more: false });
    expect(await w.app.getTranscript(m.id, m.key, 0, 10)).toMatchObject({ more: false });
    expect(await w.app.getTranscript(m.id, m.key, 0, 9)).toMatchObject({ more: true });
    expect(await w.app.getTranscript(m.id, m.key, 99, 2)).toEqual({ segments: [], more: false });
  });

  it('never returns more than 1000 segments, whatever is asked for', async () => {
    const w = setup();
    const m = await withSegments(w, 1001);
    const page = await w.app.getTranscript(m.id, m.key, 0, 5000);
    expect(seqs(page)).toEqual(range(1, 1000));
    expect(page.more).toBe(true);
    expect(seqs(await w.app.getTranscript(m.id, m.key, 1, 1000))).toEqual(range(2, 1001));
  });

  it('cuts a page once it holds 500,000 characters of text, keeping the segment that crosses the line', async () => {
    const w = setup();
    // 126 segments of 4,000 characters: the 125th reaches the limit exactly.
    const m = await withSegments(w, 126, chars(MAX_SEGMENT_TEXT));
    const first = await w.app.getTranscript(m.id, m.key);
    expect(seqs(first)).toEqual(range(1, 125));
    expect(first.more).toBe(true);
    expect(await w.app.getTranscript(m.id, m.key, 125)).toMatchObject({ segments: [{ seq: 126 }], more: false });
  });

  it('still adds a segment to a page that is one character short of the limit', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.ingestSegments(m.id, m.key, [segment(0, chars(MAX_SEGMENT_TEXT - 1))]);
    for (const from of [1, 101]) {
      await w.app.ingestSegments(m.id, m.key, range(from, from + 99).map((n) => segment(n, chars(MAX_SEGMENT_TEXT))));
    }
    const first = await w.app.getTranscript(m.id, m.key);
    expect(seqs(first)).toEqual(range(1, 126));
    expect(first.more).toBe(true);
  });

  it('pages over the transcript as it reads now: an edited segment appears once, at its new place', async () => {
    const w = setup();
    const m = await withSegments(w, 4);
    await w.app.ingestSegments(m.id, m.key, [segment(2, 'edited')]);
    expect(await w.app.getTranscript(m.id, m.key, 0, 2)).toMatchObject({ segments: [{ seq: 1 }, { seq: 3 }], more: true });
    expect(await w.app.getTranscript(m.id, m.key, 3, 2)).toEqual({
      segments: [
        { seq: 4, sourceId: 's4', speaker: '', text: 'line 4' },
        { seq: 5, sourceId: 's2', speaker: '', text: 'edited' },
      ],
      more: false,
    });
  });
});

describe('deleteMeeting: the Notion block is not picked up again', () => {
  const TOMBSTONE = 'deleted-source:notion:blk';
  // recentlyEndedWindowSeconds + lifecycle.maxDurationSeconds of the default configuration.
  const TTL = 1800 + 14400;

  it('leaves a tombstone for the block that detection respects, by webhook, sweep and direct call', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.clock.advance(5);
    await w.app.deleteMeeting(m.id, m.key);
    expect(await w.config.get(TOMBSTONE)).toBe(at(5));

    expect(await w.app.detectPage(PAGE)).toEqual([]);
    expect(await w.app.sweep()).toEqual([]);
    const [block] = await w.notion.findMeetingBlocks(PAGE);
    expect(await w.app.ensureMeetingForBlock(block as never)).toBeUndefined();
    expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
    expect(w.scheduler.ticks).toEqual([]);
    expect(w.notion.boardLinks).toEqual([]);
  });

  it('only shields the deleted block: other blocks of the page are detected as usual', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await w.app.deleteMeeting(m.id, ADMIN);
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk2', title: 'Next' });
    const created = await w.app.detectPage(PAGE);
    expect(created).toHaveLength(1);
    expect(await w.meetings.findMeetingIdBySource('notion:blk2')).toBe(created[0]?.meetingId);
    expect(await w.meetings.findMeetingIdBySource('notion:blk')).toBeUndefined();
  });

  it('keeps the tombstone for as long as the block could still be picked up, and no longer', async () => {
    const w = setup({ recentlyEndedWindowSeconds: 100, lifecycle: lifecycle({ maxDurationSeconds: 1000 }) });
    const m = await notionMeeting(w);
    await w.app.deleteMeeting(m.id, m.key);
    w.clock.advance(1099);
    expect(await w.app.detectPage(PAGE)).toEqual([]);
    w.clock.advance(1);
    expect(await w.config.get(TOMBSTONE)).toBeUndefined();
    expect(await w.app.detectPage(PAGE)).toHaveLength(1);
  });

  it('uses the sum of the detection window and the longest meeting duration by default', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await w.app.deleteMeeting(m.id, m.key);
    w.clock.advance(TTL - 1);
    expect(await w.config.get(TOMBSTONE)).toBeDefined();
    w.clock.advance(1);
    expect(await w.config.get(TOMBSTONE)).toBeUndefined();
  });

  it('is written before the meeting is erased, so that no detection can slip in between', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    const erase = w.meetings.deleteMeeting.bind(w.meetings);
    let seen: string | undefined;
    w.meetings.deleteMeeting = async (id) => {
      seen = await w.config.get(TOMBSTONE);
      return erase(id);
    };
    await w.app.deleteMeeting(m.id, m.key);
    expect(seen).toBe(T0);
  });

  it('lets the admin create a board for the block again, which also lifts the tombstone', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await w.app.deleteMeeting(m.id, m.key);

    const again = handle(await w.app.createMeetingManually(ADMIN, { notionPage: PAGE }));
    expect(again.id).not.toBe(m.id);
    expect(await w.meetings.findMeetingIdBySource('notion:blk')).toBe(again.id);
    expect(await w.config.get(TOMBSTONE)).toBeUndefined();
    expect(await w.config.list('deleted-source:')).toEqual([]);

    // From here on the block is an ordinary one again: when this board ends up unbound without a
    // deletion, detection may pick the block up.
    await w.meetings.deleteMeeting(again.id);
    expect(await w.app.detectPage(PAGE)).toHaveLength(1);
  });

  it('keeps the tombstone when the manual creation fails', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await w.app.deleteMeeting(m.id, m.key);
    w.notion.updateBlock('blk', { state: 'not_started' });
    await expectAppError(w.app.createMeetingManually(ADMIN, { notionPage: PAGE }), 'conflict');
    expect(await w.config.get(TOMBSTONE)).toBe(T0);
  });

  it('leaves no tombstone for a push meeting, nor for a deletion that was refused or found nothing', async () => {
    const w = setup();
    const push = await pushMeeting(w);
    const m = await notionMeeting(w);
    await w.app.deleteMeeting(push.id, push.key);
    await expectAppError(w.app.deleteMeeting(m.id, 'wrong'), 'not_found');
    await w.app.deleteMeeting('ghost', ADMIN);
    expect(await w.config.list('')).toEqual([]);
  });
});
