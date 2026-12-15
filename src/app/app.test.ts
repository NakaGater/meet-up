import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { hashKey } from '../core/auth.js';
import type { AiResult, BoardItem, Meeting } from '../core/types.js';
import { createMemoryWorld } from '../local/memory.js';
import { createApp } from './app.js';
import type { CreatedMeeting } from './app.js';
import { defaultConfig, MAX_SEGMENTS_PER_INGEST, MAX_SEGMENT_TEXT, MAX_SOURCE_ID, MAX_SPEAKER, MAX_TITLE } from './config.js';
import type { AppConfig } from './config.js';
import { AppError } from './errors.js';

const T0 = '2026-01-01T00:00:00.000Z';
const ADMIN = 'admin-secret';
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
  editKey: string;
  viewKey: string;
}

function handle(created: CreatedMeeting | undefined): Handle {
  if (!created) throw new Error('expected a meeting to be created');
  const keyOf = (url: string): string => url.slice(url.lastIndexOf('/') + 1);
  return { id: created.meetingId, editKey: keyOf(created.editUrl), viewKey: keyOf(created.viewUrl) };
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
  await w.app.endMeeting(m.id, m.editKey);
  await tick(w, m.id);
  w.scheduler.drain();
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

function pageEvent(type = 'page.content_updated', pageId = PAGE, data: unknown = {}): string {
  return JSON.stringify({ id: 'evt-1', type, entity: { id: pageId, type: 'page' }, data });
}

async function handshake(w: World, token = TOKEN): Promise<void> {
  await w.app.handleWebhook(JSON.stringify({ verification_token: token }), undefined);
}

const addDecision = (text: string): AiResult => ({ ops: [{ op: 'add', kind: 'decision', text }] });
const chars = (n: number): string => 'あ'.repeat(n);

describe('Notion webhook', () => {
  it('stores the verification token of the first handshake', async () => {
    const w = setup();
    expect(await w.app.handleWebhook(JSON.stringify({ verification_token: TOKEN }), undefined)).toBe('verification');
    expect(await w.config.get('notion.verificationToken')).toBe(TOKEN);
    expect(w.log.entries).toMatchObject([{ level: 'info', data: { stored: true } }]);
  });

  it('never replaces the token on a later handshake', async () => {
    const w = setup();
    await handshake(w);
    expect(await w.app.handleWebhook(JSON.stringify({ verification_token: 'secret_attacker' }), undefined)).toBe('verification');
    expect(await w.config.get('notion.verificationToken')).toBe(TOKEN);
    expect(w.log.entries.at(-1)).toMatchObject({ level: 'info', data: { stored: false } });
  });

  it('creates a meeting for a signed page change', async () => {
    const w = setup();
    await handshake(w);
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    const body = pageEvent();
    expect(await w.app.handleWebhook(body, sign(body))).toBe('page_changed');
    expect(await w.meetings.findMeetingIdBySource('notion:blk')).toBe('id-1');
    expect(w.scheduler.ticks).toEqual([{ meetingId: 'id-1', delaySeconds: 0, seq: 0 }]);
  });

  it('finds a meeting block nested deep in the page through the blocks the event names', async () => {
    const w = setup();
    await handshake(w);
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'nested', parentId: 'column-1' });
    const unhinted = pageEvent();
    await w.app.handleWebhook(unhinted, sign(unhinted));
    expect(await w.meetings.findMeetingIdBySource('notion:nested')).toBeUndefined();

    const body = pageEvent('page.content_updated', PAGE, { updated_blocks: [{ id: 'nested', type: 'block' }] });
    await w.app.handleWebhook(body, sign(body));
    expect(await w.meetings.findMeetingIdBySource('notion:nested')).toBe('id-1');
  });

  it('rejects events before any handshake happened', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    const body = pageEvent();
    await expectAppError(w.app.handleWebhook(body, sign(body)), 'unauthorized');
    await expectAppError(w.app.handleWebhook(body, sign(body, '')), 'unauthorized');
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('rejects events with a wrong or missing signature', async () => {
    const w = setup();
    await handshake(w);
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    const body = pageEvent();
    await expectAppError(w.app.handleWebhook(body, sign(body, 'secret_other')), 'unauthorized');
    await expectAppError(w.app.handleWebhook(body, undefined), 'unauthorized');
    await expectAppError(w.app.handleWebhook(JSON.stringify({ type: 'comment.created' }), 'sha256=00'), 'unauthorized');
    expect(await w.meetings.findMeetingIdBySource('notion:blk')).toBeUndefined();
  });

  it('acknowledges signed events it does not care about', async () => {
    const w = setup();
    await handshake(w);
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    w.notion.failures.findMeetingBlocks = new Error('must not be called');
    const body = JSON.stringify({ type: 'comment.created', entity: { id: PAGE, type: 'page' } });
    expect(await w.app.handleWebhook(body, sign(body))).toBe('ignore');
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('rejects a body that is not JSON', async () => {
    const w = setup();
    await handshake(w);
    await expectAppError(w.app.handleWebhook('{oops', sign('{oops')), 'invalid');
  });
});

describe('meeting detection', () => {
  it('creates a live meeting with fresh keys for a recording block', async () => {
    const w = setup();
    w.clock.advance(60);
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk', title: 'Weekly sync' });

    const created = await w.app.detectPage(PAGE);

    expect(created).toEqual([
      { meetingId: 'id-1', editUrl: 'https://board.example/#/m/id-1/id-2', viewUrl: 'https://board.example/#/m/id-1/id-3' },
    ]);
    const now = '2026-01-01T00:01:00.000Z';
    expect(await stored(w, 'id-1')).toEqual({
      id: 'id-1',
      title: 'Weekly sync',
      status: 'live',
      source: { type: 'notion', pageId: PAGE, blockId: 'blk' },
      editKeyHash: hashKey('id-2'),
      viewKeyHash: hashKey('id-3'),
      summary: '',
      summaryLocked: false,
      revision: 0,
      writeCount: 0,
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
    });
  });

  it('posts the edit link and the view-only link into the Notion page and schedules the first tick immediately', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    await w.app.detectPage(PAGE);
    expect(w.notion.boardLinks).toEqual([
      {
        pageId: PAGE,
        parentId: PAGE,
        blockId: 'blk',
        editUrl: 'https://board.example/#/m/id-1/id-2',
        viewUrl: 'https://board.example/#/m/id-1/id-3',
      },
    ]);
    expect(w.scheduler.ticks).toEqual([{ meetingId: 'id-1', delaySeconds: 0, seq: 0 }]);
  });

  it('creates the meeting only once however often the page is seen', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    await w.app.detectPage(PAGE);
    expect(await w.app.detectPage(PAGE)).toEqual([]);
    expect(await w.app.sweep()).toEqual([]);
    expect(w.notion.boardLinks).toHaveLength(1);
    expect(w.scheduler.ticks).toHaveLength(1);
    // No creation was even attempted: the next meeting gets the very next ids.
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'later' });
    expect(await w.app.detectPage(PAGE)).toMatchObject([{ meetingId: 'id-4' }]);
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
    expect(created.map((c) => c.meetingId)).toEqual(['id-1', 'id-4']);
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
    expect(await w.app.detectPage(PAGE, ['other', 'nested'])).toHaveLength(1);
    expect(await stored(w, 'id-1')).toMatchObject({ source: { type: 'notion', pageId: PAGE, blockId: 'nested' } });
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
    expect(await w.app.ensureMeetingForBlock(block)).toMatchObject({ meetingId: 'id-1' });
    expect(w.notion.boardLinks).toEqual([]);
    expect(w.log.entries).toMatchObject([{ level: 'warn', data: { meetingId: 'id-1' } }]);
    expect(w.scheduler.ticks).toEqual([{ meetingId: 'id-1', delaySeconds: 0, seq: 0 }]);
  });

  it('still creates the meeting and schedules ticks when posting the link fails', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    w.notion.failures.postBoardLink = new Error('notion 500');
    expect(await w.app.detectPage(PAGE)).toHaveLength(1);
    expect((await stored(w, 'id-1')).status).toBe('live');
    expect(w.scheduler.ticks).toEqual([{ meetingId: 'id-1', delaySeconds: 0, seq: 0 }]);
    expect(w.log.entries).toMatchObject([{ level: 'warn', data: { meetingId: 'id-1', error: 'Error: notion 500' } }]);
  });

  it('logs nothing when everything works', async () => {
    const w = setup();
    await notionMeeting(w);
    expect(w.log.entries).toEqual([]);
  });

  it('caps the stored title', async () => {
    const w = setup();
    const { id } = await notionMeeting(w, 'x'.repeat(MAX_TITLE + 50));
    expect((await stored(w, id)).title).toBe('x'.repeat(MAX_TITLE));
  });

  it('ensures a meeting for a single block and reports what it created', async () => {
    const w = setup();
    const block = { pageId: PAGE, blockId: 'blk', parentId: PAGE, title: 'T', state: 'in_progress' as const, transcriptBlockId: '', lastActivityAt: '' };
    expect(await w.app.ensureMeetingForBlock(block)).toEqual({
      meetingId: 'id-1',
      editUrl: 'https://board.example/#/m/id-1/id-2',
      viewUrl: 'https://board.example/#/m/id-1/id-3',
    });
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
  it('requires the admin key', async () => {
    const w = setup();
    await expectAppError(w.app.createMeetingManually('wrong', {}), 'unauthorized');
    await expectAppError(w.app.createMeetingManually(undefined, {}), 'unauthorized');
    await expectAppError(w.app.createMeetingManually('', {}), 'unauthorized');
  });

  it('is disabled when no admin key is configured', async () => {
    const w = setup({ adminKey: '' });
    await expectAppError(w.app.createMeetingManually('', {}), 'unauthorized');
    await expectAppError(w.app.setupInfo(''), 'unauthorized');
  });

  it('creates a push-source meeting when no Notion page is given', async () => {
    const w = setup();
    const created = await w.app.createMeetingManually(ADMIN, { title: '  Standup  ' });
    expect(created).toEqual({
      meetingId: 'id-1',
      editUrl: 'https://board.example/#/m/id-1/id-2',
      viewUrl: 'https://board.example/#/m/id-1/id-3',
    });
    expect(await stored(w, 'id-1')).toMatchObject({ title: 'Standup', source: { type: 'push' }, status: 'live' });
    expect(w.scheduler.ticks).toEqual([{ meetingId: 'id-1', delaySeconds: 0, seq: 0 }]);
    expect(w.notion.boardLinks).toEqual([]);
  });

  it('creates an untitled push-source meeting', async () => {
    const w = setup();
    await w.app.createMeetingManually(ADMIN, {});
    expect((await stored(w, 'id-1')).title).toBe('');
  });

  it('binds a Notion page given as URL, whatever state its block is in', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk', title: 'Planning', state: 'not_started' });
    const url = `https://www.notion.so/acme/Planning-${PAGE.replaceAll('-', '')}`;
    const created = await w.app.createMeetingManually(ADMIN, { notionPage: url });
    expect(created.meetingId).toBe('id-1');
    expect(await stored(w, 'id-1')).toMatchObject({ title: 'Planning', source: { type: 'notion', pageId: PAGE, blockId: 'blk' } });
    expect(w.notion.boardLinks).toEqual([
      { pageId: PAGE, parentId: PAGE, blockId: 'blk', editUrl: created.editUrl, viewUrl: created.viewUrl },
    ]);
    expect(w.scheduler.ticks).toEqual([{ meetingId: 'id-1', delaySeconds: 0, seq: 0 }]);
  });

  it('prefers an explicit title over the block title', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk', title: 'Planning' });
    await w.app.createMeetingManually(ADMIN, { notionPage: PAGE, title: ' Q3 planning ' });
    expect((await stored(w, 'id-1')).title).toBe('Q3 planning');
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
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'done', state: 'ended' });
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'running-1' });
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'running-2' });
    await w.app.detectPage(PAGE); // boards for running-1 (id-1) and running-2 (id-4)
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'running-3' });
    const created = await w.app.createMeetingManually(ADMIN, { notionPage: PAGE });
    expect(await w.meetings.findMeetingIdBySource('notion:running-3')).toBe(created.meetingId);
    expect(await w.meetings.findMeetingIdBySource('notion:done')).toBeUndefined();
  });

  it('falls back to the first block without a board when none is recording', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'old-1', state: 'ended' });
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'old-2', state: 'ended' });
    const first = await w.app.createMeetingManually(ADMIN, { notionPage: PAGE });
    const second = await w.app.createMeetingManually(ADMIN, { notionPage: PAGE });
    expect(await w.meetings.findMeetingIdBySource('notion:old-1')).toBe(first.meetingId);
    expect(await w.meetings.findMeetingIdBySource('notion:old-2')).toBe(second.meetingId);
  });
});

describe('setup info', () => {
  it('requires the admin key', async () => {
    const w = setup();
    await expectAppError(w.app.setupInfo('nope'), 'unauthorized');
    await expectAppError(w.app.setupInfo(undefined), 'unauthorized');
  });

  it('shows the webhook URL before the handshake', async () => {
    const w = setup();
    expect(await w.app.setupInfo(ADMIN)).toStrictEqual({ webhookUrl: 'https://board.example/webhooks/notion' });
  });

  it('shows the verification token once Notion sent it', async () => {
    const w = setup({ apiBaseUrl: 'https://api.example' });
    await handshake(w);
    expect(await w.app.setupInfo(ADMIN)).toStrictEqual({
      verificationToken: TOKEN,
      webhookUrl: 'https://api.example/webhooks/notion',
    });
  });
});

describe('webhook reset', () => {
  it('requires the admin key', async () => {
    const w = setup();
    await handshake(w);
    await expectAppError(w.app.resetWebhook('nope'), 'unauthorized');
    await expectAppError(w.app.resetWebhook(undefined), 'unauthorized');
    expect(await w.config.get('notion.verificationToken')).toBe(TOKEN);
  });

  it('forgets the verification token so that the next handshake is accepted', async () => {
    const w = setup();
    await handshake(w);
    await w.app.resetWebhook(ADMIN);
    expect(await w.app.setupInfo(ADMIN)).toStrictEqual({ webhookUrl: 'https://board.example/webhooks/notion' });
    expect(w.log.entries.map((entry) => entry.level)).toEqual(['info', 'info']);

    await handshake(w, 'secret_token_2');
    expect(await w.config.get('notion.verificationToken')).toBe('secret_token_2');
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    const body = pageEvent();
    await expectAppError(w.app.handleWebhook(body, sign(body, TOKEN)), 'unauthorized');
    expect(await w.app.handleWebhook(body, sign(body, 'secret_token_2'))).toBe('page_changed');
  });

  it('rejects every event until the next handshake', async () => {
    const w = setup();
    await handshake(w);
    await w.app.resetWebhook(ADMIN);
    const body = pageEvent();
    await expectAppError(w.app.handleWebhook(body, sign(body)), 'unauthorized');
  });

  it('is harmless when no token is stored', async () => {
    const w = setup();
    await w.app.resetWebhook(ADMIN);
    expect(await w.config.get('notion.verificationToken')).toBeUndefined();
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

    expect(await w.app.getTranscript(m.id, m.viewKey)).toEqual({
      segments: [
        { seq: 1, sourceId: 'blk-s1', speaker: '田中', text: 'おはようございます' },
        { seq: 2, sourceId: 'blk-s2', speaker: '', text: '始めましょう' },
      ],
    });
    const now = '2026-01-01T00:00:10.000Z';
    expect(await stored(w, m.id)).toMatchObject({ lastSeq: 2, lastTranscriptAt: now, updatedAt: now, revision: 0, writeCount: 2 });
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

    expect(await w.app.getTranscript(m.id, m.editKey)).toEqual({
      segments: [
        { seq: 2, sourceId: 'blk-s2', speaker: '', text: '進捗です' },
        { seq: 3, sourceId: 'blk-s1', speaker: '', text: '今日は' },
      ],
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
    await w.app.connect(m.id, m.viewKey, 'c1');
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
    expect(await stored(w, m.id)).toMatchObject({ title: 'Weekly sync', revision: 0, writeCount: 1 });
  });

  it('does not treat an over-long title as changed on every tick', async () => {
    const w = setup();
    const m = await notionMeeting(w, 'x'.repeat(MAX_TITLE + 1));
    await w.app.connect(m.id, m.viewKey, 'c1');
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

    expect(await stored(w, m.id)).toEqual({ ...before, tickSeq: 1, tickClaimedAt: T0, writeCount: 1 });
    expect(w.summarizer.inputs).toEqual([]);
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 1 }]);
    expect(w.log.entries).toMatchObject([{ level: 'warn', data: { meetingId: m.id, error: 'Error: rate limited' } }]);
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
    beforeNextCommit(w, () => w.app.applyOp(m.id, m.editKey, 'Ann', { op: 'add', kind: 'topic', text: 'Budget' }), 1);

    await tick(w, m.id);

    expect(await stored(w, m.id)).toMatchObject({ lastSeq: 1, revision: 1, itemCounter: 1, writeCount: 3 });
    expect((await w.app.getTranscript(m.id, m.editKey)).segments).toHaveLength(1);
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
    w.notion.appendTranscript('blk', chars(400));
    await w.app.tick(m.id, 0);
    const after = await stored(w, m.id);
    w.notion.appendTranscript('blk', chars(400));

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
    w.notion.appendTranscript('blk', chars(400));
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
    beforeNextCommit(w, () => w.app.applyOp(m.id, m.editKey, 'Ann', { op: 'add', kind: 'topic', text: 'Budget' }));
    await w.app.tick(m.id, 0);
    expect(await stored(w, m.id)).toMatchObject({ tickSeq: 1, itemCounter: 1, revision: 1, writeCount: 2 });
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 1 }]);
  });

  it('fails with busy, without doing any work, when it cannot claim the tick in five attempts', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', 'hello');
    const counter = loseCommits(w, Number.POSITIVE_INFINITY);
    await expectAppError(w.app.tick(m.id, 0), 'busy');
    expect(counter.attempts).toBe(5);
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

    expect(w.log.entries).toMatchObject([{ level: 'error', data: { meetingId: m.id, seq: 0, error: 'Error: database down' } }]);
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 1 }]);
  });

  it('carries on with the next tick when its bookkeeping keeps losing the commit race', async () => {
    const w = setup({ pollIntervalSeconds: 9 });
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', 'hello');
    const counter = loseCommits(w, Number.POSITIVE_INFINITY, 1);

    await w.app.tick(m.id, 0);

    expect(counter.attempts).toBe(6);
    expect(await w.meetings.listSegments(m.id)).toEqual([]);
    expect(w.log.entries).toMatchObject([{ level: 'error', data: { meetingId: m.id, error: 'Error: busy' } }]);
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 9, seq: 1 }]);
  });

  it('tries again to end the meeting on the next tick when ending it failed', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.endMeeting(m.id, m.editKey);
    w.scheduler.drain();
    loseCommits(w, 5, 1);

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
    w.notion.appendTranscript('blk', chars(399));
    w.clock.advance(44);
    await tick(w, m.id);
    expect(w.summarizer.inputs).toEqual([]);
    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 0, lastSummarizedAt: '' });
  });

  it('summarizes once enough new text has accumulated across segments', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(200));
    w.notion.appendTranscript('blk', chars(200));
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
    w.clock.advance(45);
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
    w.clock.advance(44);
    await tick(w, m.id);
    expect(w.summarizer.inputs).toHaveLength(1);
    w.clock.advance(1);
    await tick(w, m.id);
    expect(w.summarizer.inputs).toHaveLength(2);
  });

  it('counts only text that was not summarized yet', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(400));
    await tick(w, m.id);
    w.notion.appendTranscript('blk', chars(100));
    await tick(w, m.id);
    expect(w.summarizer.inputs).toHaveLength(1);
  });

  it('gives the summarizer the board, recent context and the new segments', async () => {
    const w = setup({ contextSegments: 2 });
    const m = await notionMeeting(w, 'Weekly sync');
    for (const n of [1, 2, 3]) w.notion.appendTranscript('blk', `old ${n} ${chars(200)}`);
    w.summarizer.enqueue({ summary: '進行中', ops: [{ op: 'add', kind: 'topic', text: '予算' }, { op: 'add', kind: 'decision', text: '却下' }] });
    await tick(w, m.id);
    await w.app.applyOp(m.id, m.editKey, 'Ann', { op: 'delete', id: 'i2', baseVersion: 1 });
    w.notion.appendTranscript('blk', `new 1 ${chars(200)}`);
    w.notion.appendTranscript('blk', `new 2 ${chars(200)}`);

    await tick(w, m.id);

    const input = w.summarizer.inputs[1];
    expect(input).toMatchObject({ meetingTitle: 'Weekly sync', summary: '進行中', final: false });
    expect(input?.items.map((i) => [i.id, i.text, i.deleted])).toEqual([
      ['i1', '予算', false],
      ['i2', '却下', true],
    ]);
    expect(input?.contextSegments.map((s) => s.seq)).toEqual([2, 3]);
    expect(input?.newSegments).toEqual([
      { seq: 4, sourceId: 'blk-s4', speaker: '', text: `new 1 ${chars(200)}` },
      { seq: 5, sourceId: 'blk-s5', speaker: '', text: `new 2 ${chars(200)}` },
    ]);
    expect(w.summarizer.inputs[0]).toMatchObject({ summary: '', items: [], contextSegments: [] });
    expect(w.summarizer.inputs[0]?.newSegments.map((s) => s.seq)).toEqual([1, 2, 3]);
  });

  it('passes all summarized segments as context when there are fewer than configured', async () => {
    const w = setup({ contextSegments: 3 });
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(400));
    await tick(w, m.id);
    w.notion.appendTranscript('blk', chars(400));
    await tick(w, m.id);
    expect(w.summarizer.inputs[1]?.contextSegments.map((s) => s.seq)).toEqual([1]);
  });

  it('passes no context when configured with zero context segments', async () => {
    const w = setup({ contextSegments: 0 });
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(400));
    await tick(w, m.id);
    w.notion.appendTranscript('blk', chars(400));
    await tick(w, m.id);
    expect(w.summarizer.inputs[1]?.contextSegments).toEqual([]);
  });

  it('applies the AI result to the board and pushes it to viewers', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await w.app.connect(m.id, m.viewKey, 'c1');
    w.clock.advance(30);
    w.notion.appendTranscript('blk', chars(400));
    w.notion.appendTranscript('blk', chars(5));
    w.summarizer.enqueue({ summary: '金曜リリースで合意', ops: [{ op: 'add', kind: 'decision', text: '金曜にリリース' }] });

    await tick(w, m.id);

    const now = '2026-01-01T00:00:30.000Z';
    const snapshot = await w.app.getSnapshot(m.id, m.viewKey);
    expect(snapshot.meeting).toMatchObject({ summary: '金曜リリースで合意', revision: 1 });
    expect(snapshot.items).toMatchObject([
      { id: 'i1', kind: 'decision', text: '金曜にリリース', status: 'decided', origin: 'ai', version: 1, updatedAt: now },
    ]);
    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 2, lastSummarizedAt: now, itemCounter: 1, writeCount: 3 });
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
    await w.app.connect(m.id, m.viewKey, 'c1');
    w.notion.appendTranscript('blk', chars(400));
    w.summarizer.enqueue(addDecision('金曜にリリース'));
    await tick(w, m.id);
    expect(w.broadcaster.messagesFor('c1')).toHaveLength(1);
    expect(w.broadcaster.messagesFor('c1')[0]).not.toHaveProperty('meeting');
  });

  it('marks the transcript as summarized without a new revision when the AI changes nothing', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await w.app.connect(m.id, m.viewKey, 'c1');
    w.notion.appendTranscript('blk', chars(400));

    await tick(w, m.id);

    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 1, lastSummarizedAt: T0, revision: 0 });
    expect(w.broadcaster.sent).toEqual([]);
    expect(w.log.entries).toEqual([]);
  });

  it('logs AI operations that could not be applied', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(400));
    w.summarizer.enqueue({ ops: [{ op: 'remove', id: 'i404' }] });
    await tick(w, m.id);
    expect(w.log.entries).toMatchObject([{ level: 'info', data: { meetingId: m.id, index: 0, reason: 'not_found' } }]);
  });

  it('applies the AI result on top of a human edit made while the model was thinking', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(400));
    w.summarizer.enqueue(addDecision('金曜にリリース'));
    await tick(w, m.id);
    w.notion.appendTranscript('blk', chars(400));
    w.summarizer.enqueue(async () => {
      await w.app.applyOp(m.id, m.editKey, 'Ann', { op: 'update', id: 'i1', baseVersion: 1, fields: { text: '月曜にリリース' } });
      return { ops: [{ op: 'update', id: 'i1', fields: { text: '火曜にリリース', detail: 'QA後' } }] };
    });

    await tick(w, m.id);

    const [item] = (await w.app.getSnapshot(m.id, m.editKey)).items;
    expect(item).toMatchObject({ text: '月曜にリリース', detail: 'QA後', lockedFields: ['text'], version: 3 });
    expect(await stored(w, m.id)).toMatchObject({ revision: 3, summarizedSeq: 2 });
  });

  it('retries the AI commit on fresh state when a human edit wins the race', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await w.app.connect(m.id, m.viewKey, 'c1');
    w.notion.appendTranscript('blk', chars(400));
    w.summarizer.enqueue(addDecision('金曜にリリース'));
    await tick(w, m.id);
    w.notion.appendTranscript('blk', chars(400));
    w.summarizer.enqueue(() => {
      beforeNextCommit(w, () =>
        w.app.applyOp(m.id, m.editKey, 'Ann', { op: 'update', id: 'i1', baseVersion: 1, fields: { text: '月曜にリリース' } }),
      );
      return { summary: '日程を調整', ops: [{ op: 'update', id: 'i1', fields: { text: '火曜にリリース', detail: 'QA後' } }] };
    });

    await tick(w, m.id);

    const snapshot = await w.app.getSnapshot(m.id, m.editKey);
    expect(snapshot.items[0]).toMatchObject({ text: '月曜にリリース', detail: 'QA後', updatedBy: 'AI', version: 3 });
    expect(snapshot.meeting).toMatchObject({ summary: '日程を調整', revision: 3 });
    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 2 });
    expect(w.broadcaster.messagesFor('c1').map((p) => p.revision)).toEqual([1, 2, 3]);
  });

  it('discards an AI result for transcript that an overlapping tick digested meanwhile', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.ingestSegments(m.id, m.editKey, [{ sourceId: 'a', speaker: '', text: chars(400) }]);
    w.summarizer.enqueue(
      async () => {
        // Another tick digests the same segment while this one is still waiting for the model.
        await tick(w, m.id);
        return addDecision('二重の決定');
      },
      addDecision('金曜にリリース'),
    );

    await tick(w, m.id);

    expect((await w.app.getSnapshot(m.id, m.viewKey)).items.map((i) => i.text)).toEqual(['金曜にリリース']);
    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 1, revision: 1, itemCounter: 1 });
  });

  it('never moves the summarized mark backwards', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.ingestSegments(m.id, m.editKey, [{ sourceId: 'a', speaker: '', text: chars(400) }]);
    w.summarizer.enqueue(async () => {
      // A newer pass completes while this one is still waiting for the model.
      await w.app.ingestSegments(m.id, m.editKey, [{ sourceId: 'b', speaker: '', text: chars(400) }]);
      await tick(w, m.id);
      return addDecision('古い結果');
    });
    await tick(w, m.id);
    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 2, itemCounter: 0 });
  });

  it('does not count a summarizer failure for transcript that an overlapping tick digested meanwhile', async () => {
    const w = setup({ maxSummarizeFailures: 1 });
    const m = await pushMeeting(w);
    await w.app.ingestSegments(m.id, m.editKey, [{ sourceId: 'a', speaker: '', text: chars(400) }]);
    w.summarizer.enqueue(async () => {
      await tick(w, m.id);
      throw new Error('model overloaded');
    });

    await tick(w, m.id);

    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 1, summarizeFailures: 0, lastSummarizeAttemptAt: '', lastSummarizedAt: T0 });
    expect(w.log.entries).toHaveLength(1);
  });
});

describe('tick: summarizer failures', () => {
  const failed = (message: string): Error => new Error(message);

  it('keeps the transcript pending, keeps ticking and backs off, doubling the wait with every failure', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(400));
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
    expect(w.log.entries).toMatchObject([{ level: 'error', data: { meetingId: m.id, error: 'Error: model overloaded' } }]);

    w.clock.advance(89);
    await tick(w, m.id);
    expect(w.summarizer.inputs).toHaveLength(1);
    w.clock.advance(1);
    await tick(w, m.id);
    expect(w.summarizer.inputs).toHaveLength(2);
    expect(await stored(w, m.id)).toMatchObject({ summarizeFailures: 2, lastSummarizeAttemptAt: at(90), summarizedSeq: 0 });

    w.clock.advance(179);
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
    w.notion.appendTranscript('blk', chars(400));
    await tick(w, m.id);
    w.clock.advance(90);
    await tick(w, m.id);
    w.notion.appendTranscript('blk', chars(400));
    await tick(w, m.id);
    expect(w.summarizer.inputs).toHaveLength(3);
    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 1, summarizeFailures: 1, lastSummarizeAttemptAt: at(90) });
  });

  it('skips a stretch of transcript after three failures in a row, so that the board cannot freeze', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(400));
    w.notion.appendTranscript('blk', chars(400));
    w.summarizer.enqueue(failed('refused'), failed('refused'), failed('refused'), addDecision('次の話題'));
    await tick(w, m.id);
    w.clock.advance(90);
    await tick(w, m.id);
    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 0, summarizeFailures: 2 });
    expect(w.log.entries).toHaveLength(2);
    w.clock.advance(180);

    await tick(w, m.id);

    expect(await stored(w, m.id)).toMatchObject({
      status: 'live',
      summarizedSeq: 2,
      summarizeFailures: 0,
      lastSummarizeAttemptAt: at(270),
      lastSummarizedAt: '',
      revision: 0,
    });
    expect(w.log.entries).toHaveLength(4);
    expect(w.log.entries[3]).toMatchObject({ level: 'error', data: { meetingId: m.id, fromSeq: 1, toSeq: 2 } });

    // The board goes on with what comes next, right away.
    w.notion.appendTranscript('blk', chars(400));
    await tick(w, m.id);
    expect(w.summarizer.inputs[3]?.newSegments.map((s) => s.seq)).toEqual([3]);
    expect(w.summarizer.inputs[3]?.contextSegments.map((s) => s.seq)).toEqual([1, 2]);
    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 3, revision: 1 });
  });

  it('honours the configured number of failures', async () => {
    const w = setup({ maxSummarizeFailures: 1 });
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(400));
    w.summarizer.enqueue(failed('refused'));
    await tick(w, m.id);
    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 1, summarizeFailures: 0 });
  });

  it('does not wait for the backoff on the final pass', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.ingestSegments(m.id, m.editKey, [{ sourceId: 'a', speaker: '', text: chars(400) }]);
    w.summarizer.enqueue(failed('overloaded'), addDecision('解散'));
    await tick(w, m.id);

    await endNow(w, m);

    expect(w.summarizer.inputs).toMatchObject([{ final: false }, { final: true }]);
    expect((await w.app.getSnapshot(m.id, m.viewKey)).items).toMatchObject([{ text: '解散' }]);
    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', summarizedSeq: 1 });
  });
});

describe('tick: transcript batches', () => {
  const seqsOf = (w: World): number[][] => w.summarizer.inputs.map((input) => input.newSegments.map((s) => s.seq));

  it('hands the summarizer one batch of limited size per tick, oldest transcript first', async () => {
    const w = setup({ maxCharsPerSummarize: 700 });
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
    w.clock.advance(45);
    await tick(w, m.id);
    expect(seqsOf(w)).toEqual([[1, 2], [3, 4], [5]]);
    expect(w.summarizer.inputs.map((input) => input.final)).toEqual([false, false, false]);
    expect(w.summarizer.inputs[2]?.contextSegments.map((s) => s.seq)).toEqual([2, 3, 4]);
  });

  it('drains the backlog in several calls on the final pass, telling the summarizer which one is the last', async () => {
    const w = setup({ maxCharsPerSummarize: 700 });
    const m = await pushMeeting(w);
    const segments = [1, 2, 3, 4, 5].map((n) => ({ sourceId: `s${n}`, speaker: '', text: chars(300) }));
    await w.app.ingestSegments(m.id, m.editKey, segments);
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
    await w.app.ingestSegments(m.id, m.editKey, segments);

    await endNow(w, m);

    expect(seqsOf(w)).toEqual([[1], [2], [3], [4], [5]]);
    expect(w.summarizer.inputs[4]?.final).toBe(false);
    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', summarizedSeq: 5 });
  });

  it('stops the final pass at the first failure and still ends the meeting', async () => {
    const w = setup({ maxCharsPerSummarize: 1 });
    const m = await pushMeeting(w);
    const segments = [1, 2, 3].map((n) => ({ sourceId: `s${n}`, speaker: '', text: `segment ${n}` }));
    await w.app.ingestSegments(m.id, m.editKey, segments);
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
    await w.app.connect(m.id, m.viewKey, 'c1');
    await w.app.endMeeting(m.id, m.editKey);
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
    await w.app.connect(m.id, m.viewKey, 'c1');
    await w.app.ingestSegments(m.id, m.editKey, [{ sourceId: 'a', speaker: '', text: 'bye' }]);
    await w.app.endMeeting(m.id, m.editKey);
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
    const SEGMENT = { seq: 1, sourceId: 'a', speaker: 'Ann', text: chars(400) };

    /** A push meeting whose whole transcript is on the board already: one topic under discussion. */
    async function digestedMeeting(overrides: Partial<AppConfig> = {}) {
      const w = setup(overrides);
      const m = await pushMeeting(w);
      await w.app.ingestSegments(m.id, m.editKey, [{ sourceId: 'a', speaker: 'Ann', text: chars(400) }]);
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
      await w.app.connect(m.id, m.viewKey, 'c1');
      w.summarizer.enqueue(CLOSE);
      w.clock.advance(60);

      await endNow(w, m);

      expect(w.summarizer.inputs).toHaveLength(2);
      expect(w.summarizer.inputs[1]).toEqual({
        meetingTitle: 'Standup',
        summary: '予算を議論中',
        items: [topic],
        contextSegments: [SEGMENT],
        newSegments: [],
        final: true,
      });
      const closed = { ...topic, status: 'done', version: 2, updatedAt: at(60) };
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

    it('hands the closing call only the configured tail of the transcript as context', async () => {
      const { w, m } = await digestedMeeting({ contextSegments: 0 });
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
      await w.app.ingestSegments(m.id, m.editKey, [{ sourceId: 'b', speaker: '', text: '以上です' }]);
      await endNow(w, m);
      expect(w.summarizer.inputs).toHaveLength(2);
      expect(w.summarizer.inputs[1]).toMatchObject({ newSegments: [{ seq: 2 }], final: true });
      expect((await stored(w, m.id)).status).toBe('ended');
    });

    it('is not made when the final pass could not digest what was pending', async () => {
      const { w, m } = await digestedMeeting();
      await w.app.ingestSegments(m.id, m.editKey, [{ sourceId: 'b', speaker: '', text: '以上です' }]);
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
      expect(w.log.entries).toMatchObject([{ level: 'error', data: { meetingId: m.id, error: 'Error: model overloaded' } }]);
      expect(w.scheduler.ticks).toEqual([]);
    });

    it('keeps counting items across what the closing call adds', async () => {
      const { w, m } = await digestedMeeting();
      w.summarizer.enqueue(addDecision('予算を承認'));
      await endNow(w, m);
      expect(await stored(w, m.id)).toMatchObject({ status: 'ended', itemCounter: 2 });
      const { outcome } = await w.app.applyOp(m.id, m.editKey, 'Ann', { op: 'add', kind: 'decision', text: '追記' });
      expect(outcome).toMatchObject({ ok: true, item: { id: 'i3' } });
    });

    it('respects a human edit made while the model was thinking, and logs what it could not apply', async () => {
      const { w, m } = await digestedMeeting();
      w.summarizer.enqueue(async () => {
        await w.app.applyOp(m.id, m.editKey, 'Ann', { op: 'update', id: 'i1', baseVersion: 1, fields: { status: 'pending' } });
        return CLOSE;
      });

      await endNow(w, m);

      expect(await w.meetings.listItems(m.id)).toMatchObject([{ status: 'pending', version: 2, updatedBy: 'Ann' }]);
      expect(await stored(w, m.id)).toMatchObject({ status: 'ended', summary: '予算は承認された' });
      expect(w.log.entries).toEqual([{ level: 'info', message: 'AI op skipped', data: { meetingId: m.id, index: 0, reason: 'locked' } }]);
    });

    it('is discarded when an overlapping final pass ended the meeting meanwhile', async () => {
      const { w, m } = await digestedMeeting();
      await w.app.connect(m.id, m.viewKey, 'c1');
      await w.app.endMeeting(m.id, m.editKey);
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
    expect(w.log.entries).toMatchObject([{ level: 'warn', data: { meetingId: m.id, seq: 0 } }]);
  });

  it('brings the meeting back to life: the repeated tick works and continues the chain', async () => {
    const { w, m } = await brokenChain();
    w.notion.appendTranscript('blk', chars(400));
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
      w.notion.appendTranscript('blk', chars(400));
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
    w.notion.appendTranscript('blk', chars(400));
    w.clock.advance(315);
    await w.app.sweep();
    expect(w.scheduler.drain()).toEqual([{ meetingId: m.id, delaySeconds: 0, seq: 0 }]);

    // The chain's own message shows up after all, before the repair.
    await w.app.tick(m.id, 1);
    expect(w.scheduler.drain()).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: 2 }]);
    const after = await stored(w, m.id);
    w.notion.appendTranscript('blk', chars(400));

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
    await w.app.connect(m.id, m.viewKey, 'c1');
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
    await w.app.ingestSegments(m.id, m.editKey, [{ sourceId: 'a', speaker: '佐藤', text: chars(400) }]);
    w.summarizer.enqueue(addDecision('採用'));

    await tick(w, m.id);

    expect(w.summarizer.inputs).toMatchObject([{ meetingTitle: 'Standup', newSegments: [{ seq: 1, speaker: '佐藤' }], final: false }]);
    expect((await w.app.getSnapshot(m.id, m.viewKey)).items).toMatchObject([{ text: '採用' }]);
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
    await w.app.ingestSegments(m.id, m.editKey, [{ sourceId: 'a', speaker: '', text: 'still here' }]);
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
    await expectAppError(w.app.applyOp('ghost', m.editKey, 'Ann', addTopic), 'not_found');
    expect(await w.meetings.listItems(m.id)).toEqual([]);
  });

  it('forbids edits with the view key', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await expectAppError(w.app.applyOp(m.id, m.viewKey, 'Ann', addTopic), 'forbidden');
    expect(await w.meetings.listItems(m.id)).toEqual([]);
    expect((await stored(w, m.id)).revision).toBe(0);
  });

  it('stores a human edit and pushes it to every connection of that meeting', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const other = await pushMeeting(w);
    await w.app.connect(m.id, m.viewKey, 'c1');
    await w.app.connect(m.id, m.editKey, 'c2');
    await w.app.connect(other.id, other.viewKey, 'c3');
    w.clock.advance(5);

    const { outcome } = await w.app.applyOp(m.id, m.editKey, 'Ann', addTopic);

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
    await w.app.applyOp(m.id, m.editKey, 'Ann', addTopic);
    const { outcome } = await w.app.applyOp(m.id, m.editKey, 'Ann', { op: 'add', kind: 'topic', text: '採用' });
    expect(outcome).toMatchObject({ item: { id: 'i2', order: 2 } });
    expect((await stored(w, m.id)).revision).toBe(2);
  });

  it('forgets connections that are gone', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.connect(m.id, m.viewKey, 'closed');
    await w.app.connect(m.id, m.viewKey, 'open');
    w.broadcaster.gone.add('closed');
    await w.app.applyOp(m.id, m.editKey, 'Ann', addTopic);
    expect(await w.connections.listConnections(m.id)).toEqual(['open']);
    expect(w.broadcaster.messagesFor('open')).toHaveLength(1);
  });

  it('succeeds and keeps the connection when a push fails unexpectedly', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.connect(m.id, m.viewKey, 'c1');
    w.broadcaster.failWith = new Error('socket exploded');
    const { outcome } = await w.app.applyOp(m.id, m.editKey, 'Ann', addTopic);
    expect(outcome.ok).toBe(true);
    expect(await w.connections.listConnections(m.id)).toEqual(['c1']);
    expect(w.log.entries).toMatchObject([{ level: 'warn', data: { connectionId: 'c1', error: 'Error: socket exploded' } }]);
  });

  it('reports a conflict with the current item for an edit based on an old version', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.applyOp(m.id, m.editKey, 'Ann', addTopic);
    await w.app.applyOp(m.id, m.editKey, 'Ann', { op: 'update', id: 'i1', baseVersion: 1, fields: { text: '予算案' } });
    await w.app.connect(m.id, m.viewKey, 'c1');
    const before = await stored(w, m.id);

    const { outcome } = await w.app.applyOp(m.id, m.editKey, 'Bob', { op: 'update', id: 'i1', baseVersion: 1, fields: { text: '費用' } });

    expect(outcome).toMatchObject({ ok: false, reason: 'conflict', current: { id: 'i1', text: '予算案', version: 2 } });
    expect(await stored(w, m.id)).toEqual(before);
    expect(w.broadcaster.sent).toEqual([]);
  });

  it('changes nothing for an edit without effect', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.applyOp(m.id, m.editKey, 'Ann', addTopic);
    const before = await stored(w, m.id);
    const { outcome } = await w.app.applyOp(m.id, m.editKey, 'Ann', { op: 'update', id: 'i1', baseVersion: 1, fields: { text: '予算' } });
    expect(outcome).toMatchObject({ ok: false, reason: 'noop' });
    expect(await stored(w, m.id)).toEqual(before);
  });

  it('retries after losing the commit race and bumps the revision exactly once', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.connect(m.id, m.viewKey, 'c1');
    const counter = loseCommits(w, 4);
    const { outcome } = await w.app.applyOp(m.id, m.editKey, 'Ann', addTopic);
    expect(outcome).toMatchObject({ ok: true, item: { id: 'i1' } });
    expect(counter.attempts).toBe(5);
    expect(await stored(w, m.id)).toMatchObject({ revision: 1, writeCount: 1 });
    expect(w.broadcaster.messagesFor('c1')).toHaveLength(1);
  });

  it('gives up with busy after five lost races', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const counter = loseCommits(w, 5);
    await expectAppError(w.app.applyOp(m.id, m.editKey, 'Ann', addTopic), 'busy');
    expect(counter.attempts).toBe(5);
    expect(await w.meetings.listItems(m.id)).toEqual([]);
  });

  it('re-evaluates the edit against the winner of a race', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.applyOp(m.id, m.editKey, 'Ann', addTopic);
    beforeNextCommit(w, () => w.app.applyOp(m.id, m.editKey, 'Bob', { op: 'update', id: 'i1', baseVersion: 1, fields: { text: 'Bobの案' } }));

    const { outcome } = await w.app.applyOp(m.id, m.editKey, 'Ann', { op: 'update', id: 'i1', baseVersion: 1, fields: { text: 'Annの案' } });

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
    await expectAppError(w.app.applyOp(m.id, m.editKey, 'Ann', addTopic), 'not_found');
  });

  it('publishes a summary written by a human and locks it against the AI', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.connect(m.id, m.viewKey, 'c1');

    const { outcome } = await w.app.applyOp(m.id, m.editKey, 'Ann', { op: 'set_summary', summary: '人間の要約' });

    expect(outcome).toEqual({ ok: true, summary: true });
    expect(await stored(w, m.id)).toMatchObject({ summary: '人間の要約', summaryLocked: true, revision: 1 });
    expect(w.broadcaster.messagesFor('c1')).toEqual([
      { type: 'patch', meetingId: m.id, revision: 1, items: [], meeting: expect.objectContaining({ summary: '人間の要約', summaryLocked: true }) },
    ]);

    await w.app.ingestSegments(m.id, m.editKey, [{ sourceId: 'a', speaker: '', text: chars(400) }]);
    w.summarizer.enqueue({ summary: 'AIの要約', ops: [] });
    await tick(w, m.id);
    expect(await stored(w, m.id)).toMatchObject({ summary: '人間の要約', revision: 1, summarizedSeq: 1 });
  });

  it('publishes a rewritten summary and the unlocking of a summary', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.applyOp(m.id, m.editKey, 'Ann', { op: 'set_summary', summary: '初版' });
    await w.app.connect(m.id, m.viewKey, 'c1');

    await w.app.applyOp(m.id, m.editKey, 'Ann', { op: 'set_summary', summary: '第二版' });
    await w.app.applyOp(m.id, m.editKey, 'Ann', { op: 'unlock_summary' });

    expect(await stored(w, m.id)).toMatchObject({ summary: '第二版', summaryLocked: false, revision: 3 });
    expect(w.broadcaster.messagesFor('c1').map((p) => [p.revision, p.meeting?.summary, p.meeting?.summaryLocked])).toEqual([
      [2, '第二版', true],
      [3, '第二版', false],
    ]);
  });

  it('does not publish a summary edit without effect', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const { outcome } = await w.app.applyOp(m.id, m.editKey, 'Ann', { op: 'unlock_summary' });
    expect(outcome).toMatchObject({ ok: false, reason: 'noop' });
    expect(await stored(w, m.id)).toMatchObject({ revision: 0, writeCount: 0 });
  });
});

describe('getSnapshot', () => {
  it('returns the board with the access level of the key', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.applyOp(m.id, m.editKey, 'Ann', { op: 'add', kind: 'topic', text: '予算' });
    await w.app.applyOp(m.id, m.editKey, 'Ann', { op: 'add', kind: 'action_item', text: '見積もり', owner: '田中' });

    const snapshot = await w.app.getSnapshot(m.id, m.editKey);

    expect(snapshot.access).toBe('edit');
    expect(snapshot.meeting).toEqual({
      id: m.id,
      title: 'Standup',
      status: 'live',
      summary: '',
      summaryLocked: false,
      revision: 2,
      createdAt: T0,
      endedAt: '',
    });
    expect(snapshot.items.map((i) => [i.id, i.text])).toEqual([
      ['i1', '予算'],
      ['i2', '見積もり'],
    ]);
    expect((await w.app.getSnapshot(m.id, m.viewKey)).access).toBe('view');
  });

  it('does not reveal whether a meeting exists', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await expectAppError(w.app.getSnapshot(m.id, 'wrong'), 'not_found');
    await expectAppError(w.app.getSnapshot(m.id, undefined), 'not_found');
    await expectAppError(w.app.getSnapshot('ghost', m.editKey), 'not_found');
  });
});

describe('getTranscript', () => {
  it('requires a valid key', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await expectAppError(w.app.getTranscript(m.id, 'wrong'), 'not_found');
    await expectAppError(w.app.getTranscript('ghost', m.viewKey), 'not_found');
    expect(await w.app.getTranscript(m.id, m.viewKey)).toEqual({ segments: [] });
  });
});

describe('ingestSegments', () => {
  const segment = (sourceId: string, text: string, speaker = '') => ({ sourceId, speaker, text });

  it('stores pushed segments and reports how many were new', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.connect(m.id, m.viewKey, 'c1');
    w.clock.advance(12);

    expect(await w.app.ingestSegments(m.id, m.editKey, [segment('a', 'こんにちは', '佐藤'), segment('b', 'はい')])).toEqual({ accepted: 2 });

    expect(await w.app.getTranscript(m.id, m.viewKey)).toEqual({
      segments: [
        { seq: 1, sourceId: 'a', speaker: '佐藤', text: 'こんにちは' },
        { seq: 2, sourceId: 'b', speaker: '', text: 'はい' },
      ],
    });
    expect(await stored(w, m.id)).toMatchObject({ lastSeq: 2, lastTranscriptAt: '2026-01-01T00:00:12.000Z', revision: 0 });
    expect(w.broadcaster.sent).toEqual([]);
  });

  it('accepts only what is new or changed when segments are pushed again', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.ingestSegments(m.id, m.editKey, [segment('a', 'こんにちわ'), segment('b', 'はい')]);
    w.clock.advance(30);
    expect(await w.app.ingestSegments(m.id, m.editKey, [segment('a', 'こんにちわ'), segment('b', 'はい')])).toEqual({ accepted: 0 });
    expect((await stored(w, m.id)).lastTranscriptAt).toBe(T0);
    expect(await w.app.ingestSegments(m.id, m.editKey, [segment('a', 'こんにちは'), segment('c', '次')])).toEqual({ accepted: 2 });
    expect((await w.app.getTranscript(m.id, m.editKey)).segments.map((s) => [s.seq, s.sourceId])).toEqual([
      [2, 'b'],
      [3, 'a'],
      [4, 'c'],
    ]);
  });

  it('requires the edit key', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await expectAppError(w.app.ingestSegments(m.id, m.viewKey, [segment('a', 'x')]), 'forbidden');
    await expectAppError(w.app.ingestSegments(m.id, 'wrong', [segment('a', 'x')]), 'not_found');
    await expectAppError(w.app.ingestSegments('ghost', m.editKey, [segment('a', 'x')]), 'not_found');
    expect(await w.meetings.listSegments(m.id)).toEqual([]);
  });

  it('is only available for push-source meetings', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await expectAppError(w.app.ingestSegments(m.id, m.editKey, [segment('a', 'x')]), 'invalid');
    expect(await failure(w.app.ingestSegments(m.id, m.editKey, []))).toMatchObject({ message: 'not a push-source meeting' });
    expect(await w.meetings.listSegments(m.id)).toEqual([]);
  });

  it('refuses segments for an ended meeting', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await endNow(w, m);
    await expectAppError(w.app.ingestSegments(m.id, m.editKey, [segment('a', 'x')]), 'conflict');
    expect(await failure(w.app.ingestSegments(m.id, m.editKey, []))).toMatchObject({ message: 'meeting ended' });
    expect(await w.meetings.listSegments(m.id)).toEqual([]);
  });

  it('accepts up to 200 segments per request', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const many = Array.from({ length: MAX_SEGMENTS_PER_INGEST + 1 }, (_, n) => segment(`s${n}`, `line ${n}`));
    await expectAppError(w.app.ingestSegments(m.id, m.editKey, many), 'too_large');
    expect(await w.meetings.listSegments(m.id)).toEqual([]);
    expect(await w.app.ingestSegments(m.id, m.editKey, many.slice(1))).toEqual({ accepted: 200 });
    expect(MAX_SEGMENTS_PER_INGEST).toBe(200);
  });

  it('accepts fields exactly at their length limits', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const big = segment('i'.repeat(MAX_SOURCE_ID), 't'.repeat(MAX_SEGMENT_TEXT), 's'.repeat(MAX_SPEAKER));
    expect(await w.app.ingestSegments(m.id, m.editKey, [big])).toEqual({ accepted: 1 });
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
    await expectAppError(w.app.ingestSegments(m.id, m.editKey, segments as never), 'invalid');
    expect(await w.meetings.listSegments(m.id)).toEqual([]);
  });
});

describe('endMeeting', () => {
  it('requires the edit key', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await expectAppError(w.app.endMeeting(m.id, m.viewKey), 'forbidden');
    await expectAppError(w.app.endMeeting(m.id, 'wrong'), 'not_found');
    await expectAppError(w.app.endMeeting('ghost', m.editKey), 'not_found');
    expect((await stored(w, m.id)).status).toBe('live');
  });

  it('only records the request and wakes the tick chain, leaving the work to the tick', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await w.app.connect(m.id, m.viewKey, 'c1');
    w.notion.appendTranscript('blk', '最後の一言');
    w.notion.failures.fetchTranscript = new Error('must not be called');
    w.clock.advance(30);

    await w.app.endMeeting(m.id, m.editKey);

    expect(await stored(w, m.id)).toMatchObject({
      status: 'live',
      endRequested: true,
      endedAt: '',
      revision: 0,
      writeCount: 1,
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
    await w.app.connect(m.id, m.viewKey, 'c1');
    await w.app.ingestSegments(m.id, m.editKey, [{ sourceId: 'a', speaker: '', text: '以上です' }]);
    w.summarizer.enqueue(addDecision('解散'));
    w.clock.advance(90);
    await w.app.endMeeting(m.id, m.editKey);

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
    expect((await w.app.getTranscript(m.id, m.viewKey)).segments).toMatchObject([{ text: '最後の一言' }]);
    expect(w.summarizer.inputs).toMatchObject([{ final: true, newSegments: [{ text: '最後の一言' }] }]);
    expect((await stored(w, m.id)).status).toBe('ended');
  });

  it('ends the meeting even when Notion cannot be read', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.failures.fetchTranscript = new Error('notion down');
    await w.app.endMeeting(m.id, m.editKey);
    w.scheduler.drain();
    await tick(w, m.id);
    expect((await stored(w, m.id)).status).toBe('ended');
    expect(w.scheduler.ticks).toEqual([]);
    expect(w.log.entries).toMatchObject([{ level: 'warn', data: { meetingId: m.id } }]);
  });

  it('wakes the chain with the very tick the meeting is waiting for, so the two collapse into one', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await w.app.connect(m.id, m.viewKey, 'c1');
    await tick(w, m.id);
    await tick(w, m.id); // the regular poll tick (seq 2) is now waiting in the queue
    await w.app.endMeeting(m.id, m.editKey);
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
    await w.app.endMeeting(m.id, m.editKey);
    const requested = await stored(w, m.id);
    w.clock.advance(5);
    await w.app.endMeeting(m.id, m.editKey);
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
    await w.app.endMeeting(m.id, m.editKey);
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
    await w.app.endMeeting(m.id, m.editKey);
    expect(await stored(w, m.id)).toEqual(ended);
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('keeps the board editable after the end', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await endNow(w, m);
    const { outcome } = await w.app.applyOp(m.id, m.editKey, 'Ann', { op: 'add', kind: 'topic', text: '追記' });
    expect(outcome.ok).toBe(true);
    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', revision: 2 });
  });
});

describe('connections', () => {
  it('registers a connection for either key and reports its access', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    expect(await w.app.connect(m.id, m.viewKey, 'c1')).toEqual({ access: 'view' });
    expect(await w.app.connect(m.id, m.editKey, 'c2')).toEqual({ access: 'edit' });
    expect(await w.connections.listConnections(m.id)).toEqual(['c1', 'c2']);
  });

  it('refuses a connection without a valid key', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await expectAppError(w.app.connect(m.id, 'wrong', 'c1'), 'not_found');
    await expectAppError(w.app.connect('ghost', m.viewKey, 'c1'), 'not_found');
    expect(await w.connections.listConnections(m.id)).toEqual([]);
  });

  it('stops pushing to a disconnected client', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.connect(m.id, m.viewKey, 'c1');
    await w.app.disconnect('c1');
    await w.app.applyOp(m.id, m.editKey, 'Ann', { op: 'add', kind: 'topic', text: '予算' });
    expect(await w.connections.listConnections(m.id)).toEqual([]);
    expect(w.broadcaster.sent).toEqual([]);
  });
});
