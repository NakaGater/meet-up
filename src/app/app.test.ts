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

/** Runs `action` right before the next commit reaches the store (a concurrent writer winning the race). */
function beforeNextCommit(w: World, action: () => Promise<unknown>): void {
  const commit = w.meetings.commit.bind(w.meetings);
  let pending = true;
  w.meetings.commit = async (...args) => {
    if (pending) {
      pending = false;
      await action();
    }
    return commit(...args);
  };
}

/** Makes the next `times` commits lose the optimistic-lock race. Returns a counter of commit attempts. */
function loseCommits(w: World, times: number): { attempts: number } {
  const commit = w.meetings.commit.bind(w.meetings);
  const counter = { attempts: 0 };
  w.meetings.commit = async (...args) => {
    counter.attempts += 1;
    return counter.attempts > times ? commit(...args) : false;
  };
  return counter;
}

function sign(body: string, token = TOKEN): string {
  return `sha256=${createHmac('sha256', token).update(body).digest('hex')}`;
}

function pageEvent(type = 'page.content_updated', pageId = PAGE): string {
  return JSON.stringify({ id: 'evt-1', type, entity: { id: pageId, type: 'page' }, data: {} });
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
    expect(w.scheduler.ticks).toEqual([{ meetingId: 'id-1', delaySeconds: 0 }]);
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
    });
  });

  it('posts the edit link into the Notion page and schedules the first tick immediately', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    await w.app.detectPage(PAGE);
    expect(w.notion.boardLinks).toEqual([{ pageId: PAGE, blockId: 'blk', url: 'https://board.example/#/m/id-1/id-2' }]);
    expect(w.scheduler.ticks).toEqual([{ meetingId: 'id-1', delaySeconds: 0 }]);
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

  it('still creates the meeting and schedules ticks when posting the link fails', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    w.notion.failures.postBoardLink = new Error('notion 500');
    expect(await w.app.detectPage(PAGE)).toHaveLength(1);
    expect((await stored(w, 'id-1')).status).toBe('live');
    expect(w.scheduler.ticks).toEqual([{ meetingId: 'id-1', delaySeconds: 0 }]);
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
    const block = { pageId: PAGE, blockId: 'blk', title: 'T', state: 'in_progress' as const, transcriptBlockId: '', lastActivityAt: '' };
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
    expect(w.scheduler.ticks).toEqual([{ meetingId: 'id-1', delaySeconds: 0 }]);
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
    expect(w.notion.boardLinks).toEqual([{ pageId: PAGE, blockId: 'blk', url: created.editUrl }]);
    expect(w.scheduler.ticks).toEqual([{ meetingId: 'id-1', delaySeconds: 0 }]);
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

describe('tick: transcript', () => {
  it('does nothing for an unknown meeting', async () => {
    const w = setup();
    await w.app.tick('ghost');
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('stores new transcript segments and schedules the next tick', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.clock.advance(10);
    w.notion.appendTranscript('blk', 'おはようございます', '田中');
    w.notion.appendTranscript('blk', '始めましょう');

    await w.app.tick(m.id);

    expect(await w.app.getTranscript(m.id, m.viewKey)).toEqual({
      segments: [
        { seq: 1, sourceId: 'blk-s1', speaker: '田中', text: 'おはようございます' },
        { seq: 2, sourceId: 'blk-s2', speaker: '', text: '始めましょう' },
      ],
    });
    const now = '2026-01-01T00:00:10.000Z';
    expect(await stored(w, m.id)).toMatchObject({ lastSeq: 2, lastTranscriptAt: now, updatedAt: now, revision: 0, writeCount: 1 });
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 15 }]);
    expect(w.summarizer.inputs).toEqual([]);
  });

  it('uses the configured poll interval', async () => {
    const w = setup({ pollIntervalSeconds: 7 });
    const m = await notionMeeting(w);
    await w.app.tick(m.id);
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 7 }]);
  });

  it('stores a refined segment as a new version and serves only the latest', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    const first = w.notion.appendTranscript('blk', 'きょうわ');
    w.notion.appendTranscript('blk', '進捗です');
    await w.app.tick(m.id);
    w.notion.editTranscript('blk', first, '今日は');
    await w.app.tick(m.id);

    expect(await w.app.getTranscript(m.id, m.editKey)).toEqual({
      segments: [
        { seq: 2, sourceId: 'blk-s2', speaker: '', text: '進捗です' },
        { seq: 3, sourceId: 'blk-s1', speaker: '', text: '今日は' },
      ],
    });
    expect(await w.meetings.listSegments(m.id)).toHaveLength(3);
    expect((await stored(w, m.id)).lastSeq).toBe(3);
  });

  it('writes nothing when the transcript did not change', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', 'hello');
    await w.app.tick(m.id);
    const before = await stored(w, m.id);
    w.clock.advance(15);
    await w.app.tick(m.id);
    expect(await stored(w, m.id)).toEqual(before);
    expect(w.scheduler.ticks).toHaveLength(2);
  });

  it('publishes a changed title', async () => {
    const w = setup();
    const m = await notionMeeting(w, 'Untitled');
    await w.app.connect(m.id, m.viewKey, 'c1');
    w.notion.updateBlock('blk', { title: 'Roadmap review' });

    await w.app.tick(m.id);

    expect(await stored(w, m.id)).toMatchObject({ title: 'Roadmap review', revision: 1, lastTranscriptAt: T0 });
    expect(w.broadcaster.messagesFor('c1')).toEqual([
      { type: 'patch', meetingId: m.id, revision: 1, items: [], meeting: expect.objectContaining({ title: 'Roadmap review', revision: 1 }) },
    ]);
  });

  it('keeps the title when Notion reports none', async () => {
    const w = setup();
    const m = await notionMeeting(w, 'Weekly sync');
    w.notion.updateBlock('blk', { title: '' });
    await w.app.tick(m.id);
    expect(await stored(w, m.id)).toMatchObject({ title: 'Weekly sync', revision: 0, writeCount: 0 });
  });

  it('does not treat an over-long title as changed on every tick', async () => {
    const w = setup();
    const m = await notionMeeting(w, 'x'.repeat(MAX_TITLE + 1));
    await w.app.connect(m.id, m.viewKey, 'c1');
    await w.app.tick(m.id);
    expect((await stored(w, m.id)).revision).toBe(0);
    expect(w.broadcaster.sent).toEqual([]);
  });

  it('keeps ticking and changes nothing when Notion cannot be read', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(500));
    w.notion.failures.fetchTranscript = new Error('rate limited');
    const before = await stored(w, m.id);

    await w.app.tick(m.id);

    expect(await stored(w, m.id)).toEqual(before);
    expect(w.summarizer.inputs).toEqual([]);
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 15 }]);
    expect(w.log.entries).toMatchObject([{ level: 'warn', data: { meetingId: m.id, error: 'Error: rate limited' } }]);
  });

  it('still ends a meeting whose Notion block stays unreadable', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.failures.fetchTranscript = new Error('block deleted');
    w.clock.advance(1800);
    await w.app.tick(m.id);
    expect((await stored(w, m.id)).status).toBe('ended');
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('still stores the transcript when a human edit lands during the bookkeeping commit', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', 'hello');
    beforeNextCommit(w, () => w.app.applyOp(m.id, m.editKey, 'Ann', { op: 'add', kind: 'topic', text: 'Budget' }));

    await w.app.tick(m.id);

    expect(await stored(w, m.id)).toMatchObject({ lastSeq: 1, revision: 1, itemCounter: 1, writeCount: 2 });
    expect((await w.app.getTranscript(m.id, m.editKey)).segments).toHaveLength(1);
  });

  it('gives up with busy after losing the commit race five times', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', 'hello');
    const counter = loseCommits(w, Number.POSITIVE_INFINITY);
    await expectAppError(w.app.tick(m.id), 'busy');
    expect(counter.attempts).toBe(5);
    expect(await w.meetings.listSegments(m.id)).toEqual([]);
  });
});

describe('tick: summarization', () => {
  it('waits while little new transcript has arrived', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(399));
    w.clock.advance(44);
    await w.app.tick(m.id);
    expect(w.summarizer.inputs).toEqual([]);
    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 0, lastSummarizedAt: '' });
  });

  it('summarizes once enough new text has accumulated across segments', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(200));
    w.notion.appendTranscript('blk', chars(200));
    await w.app.tick(m.id);
    expect(w.summarizer.inputs).toHaveLength(1);
  });

  it('honours the configured character threshold', async () => {
    const w = setup({ summarize: { minChars: 10, maxWaitSeconds: 45 } });
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(10));
    await w.app.tick(m.id);
    expect(w.summarizer.inputs).toHaveLength(1);
  });

  it('summarizes a small backlog once the maximum wait since creation has passed', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', 'short');
    w.clock.advance(45);
    await w.app.tick(m.id);
    expect(w.summarizer.inputs).toHaveLength(1);
  });

  it('measures the maximum wait from the previous summarization', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.clock.advance(100);
    w.notion.appendTranscript('blk', 'first');
    await w.app.tick(m.id); // summarized at +100s
    w.notion.appendTranscript('blk', 'second');
    w.clock.advance(44);
    await w.app.tick(m.id);
    expect(w.summarizer.inputs).toHaveLength(1);
    w.clock.advance(1);
    await w.app.tick(m.id);
    expect(w.summarizer.inputs).toHaveLength(2);
  });

  it('counts only text that was not summarized yet', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(400));
    await w.app.tick(m.id);
    w.notion.appendTranscript('blk', chars(100));
    await w.app.tick(m.id);
    expect(w.summarizer.inputs).toHaveLength(1);
  });

  it('gives the summarizer the board, recent context and the new segments', async () => {
    const w = setup({ contextSegments: 2 });
    const m = await notionMeeting(w, 'Weekly sync');
    for (const n of [1, 2, 3]) w.notion.appendTranscript('blk', `old ${n} ${chars(200)}`);
    w.summarizer.enqueue({ summary: '進行中', ops: [{ op: 'add', kind: 'topic', text: '予算' }, { op: 'add', kind: 'decision', text: '却下' }] });
    await w.app.tick(m.id);
    await w.app.applyOp(m.id, m.editKey, 'Ann', { op: 'delete', id: 'i2', baseVersion: 1 });
    w.notion.appendTranscript('blk', `new 1 ${chars(200)}`);
    w.notion.appendTranscript('blk', `new 2 ${chars(200)}`);

    await w.app.tick(m.id);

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
    await w.app.tick(m.id);
    w.notion.appendTranscript('blk', chars(400));
    await w.app.tick(m.id);
    expect(w.summarizer.inputs[1]?.contextSegments.map((s) => s.seq)).toEqual([1]);
  });

  it('passes no context when configured with zero context segments', async () => {
    const w = setup({ contextSegments: 0 });
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(400));
    await w.app.tick(m.id);
    w.notion.appendTranscript('blk', chars(400));
    await w.app.tick(m.id);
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

    await w.app.tick(m.id);

    const now = '2026-01-01T00:00:30.000Z';
    const snapshot = await w.app.getSnapshot(m.id, m.viewKey);
    expect(snapshot.meeting).toMatchObject({ summary: '金曜リリースで合意', revision: 1 });
    expect(snapshot.items).toMatchObject([
      { id: 'i1', kind: 'decision', text: '金曜にリリース', status: 'decided', origin: 'ai', version: 1, updatedAt: now },
    ]);
    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 2, lastSummarizedAt: now, itemCounter: 1, writeCount: 2 });
    expect(w.broadcaster.messagesFor('c1')).toEqual([
      {
        type: 'patch',
        meetingId: m.id,
        revision: 1,
        items: snapshot.items,
        meeting: expect.objectContaining({ summary: '金曜リリースで合意' }),
      },
    ]);
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 15 }]);
  });

  it('sends item-only patches when the summary stays the same', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await w.app.connect(m.id, m.viewKey, 'c1');
    w.notion.appendTranscript('blk', chars(400));
    w.summarizer.enqueue(addDecision('金曜にリリース'));
    await w.app.tick(m.id);
    expect(w.broadcaster.messagesFor('c1')).toHaveLength(1);
    expect(w.broadcaster.messagesFor('c1')[0]).not.toHaveProperty('meeting');
  });

  it('marks the transcript as summarized without a new revision when the AI changes nothing', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await w.app.connect(m.id, m.viewKey, 'c1');
    w.notion.appendTranscript('blk', chars(400));

    await w.app.tick(m.id);

    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 1, lastSummarizedAt: T0, revision: 0 });
    expect(w.broadcaster.sent).toEqual([]);
    expect(w.log.entries).toEqual([]);
  });

  it('logs AI operations that could not be applied', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(400));
    w.summarizer.enqueue({ ops: [{ op: 'remove', id: 'i404' }] });
    await w.app.tick(m.id);
    expect(w.log.entries).toMatchObject([{ level: 'info', data: { meetingId: m.id, index: 0, reason: 'not_found' } }]);
  });

  it('applies the AI result on top of a human edit made while the model was thinking', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(400));
    w.summarizer.enqueue(addDecision('金曜にリリース'));
    await w.app.tick(m.id);
    w.notion.appendTranscript('blk', chars(400));
    w.summarizer.enqueue(async () => {
      await w.app.applyOp(m.id, m.editKey, 'Ann', { op: 'update', id: 'i1', baseVersion: 1, fields: { text: '月曜にリリース' } });
      return { ops: [{ op: 'update', id: 'i1', fields: { text: '火曜にリリース', detail: 'QA後' } }] };
    });

    await w.app.tick(m.id);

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
    await w.app.tick(m.id);
    w.notion.appendTranscript('blk', chars(400));
    w.summarizer.enqueue(() => {
      beforeNextCommit(w, () =>
        w.app.applyOp(m.id, m.editKey, 'Ann', { op: 'update', id: 'i1', baseVersion: 1, fields: { text: '月曜にリリース' } }),
      );
      return { summary: '日程を調整', ops: [{ op: 'update', id: 'i1', fields: { text: '火曜にリリース', detail: 'QA後' } }] };
    });

    await w.app.tick(m.id);

    const snapshot = await w.app.getSnapshot(m.id, m.editKey);
    expect(snapshot.items[0]).toMatchObject({ text: '月曜にリリース', detail: 'QA後', updatedBy: 'AI', version: 3 });
    expect(snapshot.meeting).toMatchObject({ summary: '日程を調整', revision: 3 });
    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 2 });
    expect(w.broadcaster.messagesFor('c1').map((p) => p.revision)).toEqual([1, 2, 3]);
  });

  it('never moves the summarized mark backwards', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.ingestSegments(m.id, m.editKey, [{ sourceId: 'a', speaker: '', text: chars(400) }]);
    w.summarizer.enqueue(async () => {
      // A newer pass completes while this one is still waiting for the model.
      await w.app.ingestSegments(m.id, m.editKey, [{ sourceId: 'b', speaker: '', text: chars(400) }]);
      await w.app.tick(m.id);
      return { ops: [] };
    });
    await w.app.tick(m.id);
    expect((await stored(w, m.id)).summarizedSeq).toBe(2);
  });

  it('keeps the transcript pending and keeps ticking when the summarizer fails', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', chars(400));
    w.summarizer.enqueue(new Error('model overloaded'), addDecision('金曜にリリース'));

    await w.app.tick(m.id);

    expect(await stored(w, m.id)).toMatchObject({ status: 'live', summarizedSeq: 0, lastSummarizedAt: '', revision: 0, lastSeq: 1 });
    expect(w.scheduler.drain()).toEqual([{ meetingId: m.id, delaySeconds: 15 }]);
    expect(w.log.entries).toMatchObject([{ level: 'error', data: { meetingId: m.id, error: 'Error: model overloaded' } }]);

    await w.app.tick(m.id);

    expect(w.summarizer.inputs[1]?.newSegments.map((s) => s.seq)).toEqual([1]);
    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 1, revision: 1 });
  });
});

describe('tick: end of meeting', () => {
  it('runs a final pass and ends the meeting when Notion says it is over', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await w.app.connect(m.id, m.viewKey, 'c1');
    w.notion.appendTranscript('blk', 'では終わります');
    w.notion.updateBlock('blk', { state: 'ended' });
    w.summarizer.enqueue(addDecision('次回は来週'));
    w.clock.advance(20);

    await w.app.tick(m.id);

    const now = '2026-01-01T00:00:20.000Z';
    expect(w.summarizer.inputs).toMatchObject([{ final: true, newSegments: [{ seq: 1 }] }]);
    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', endedAt: now, revision: 2, summarizedSeq: 1 });
    expect(w.broadcaster.messagesFor('c1')).toEqual([
      expect.objectContaining({ revision: 1, items: [expect.objectContaining({ text: '次回は来週' })] }),
      { type: 'patch', meetingId: m.id, revision: 2, items: [], meeting: expect.objectContaining({ status: 'ended', endedAt: now }) },
    ]);
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('ends without summarizing when nothing is pending', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.updateBlock('blk', { state: 'ended' });
    await w.app.tick(m.id);
    expect(w.summarizer.inputs).toEqual([]);
    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', endedAt: T0, revision: 1 });
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('ends the meeting even when the final summarization fails', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', 'bye');
    w.notion.updateBlock('blk', { state: 'ended' });
    w.summarizer.enqueue(new Error('model overloaded'));
    await w.app.tick(m.id);
    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', summarizedSeq: 0, revision: 1 });
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('does nothing once the meeting has ended', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.updateBlock('blk', { state: 'ended' });
    await w.app.tick(m.id);
    const ended = await stored(w, m.id);
    w.notion.appendTranscript('blk', chars(500));
    w.notion.updateBlock('blk', { title: 'changed afterwards' });

    await w.app.tick(m.id);

    expect(await stored(w, m.id)).toEqual(ended);
    expect(await w.meetings.listSegments(m.id)).toEqual([]);
    expect(w.scheduler.ticks).toEqual([]);
    expect(w.summarizer.inputs).toEqual([]);
  });

  it('ends an idle meeting after the idle timeout', async () => {
    const w = setup({ lifecycle: { maxDurationSeconds: 100_000, idleTimeoutSeconds: 300 } });
    const m = await notionMeeting(w);
    w.clock.advance(100);
    w.notion.appendTranscript('blk', 'still here');
    await w.app.tick(m.id); // last transcript at +100s
    w.clock.advance(299);
    await w.app.tick(m.id);
    expect((await stored(w, m.id)).status).toBe('live');
    w.clock.advance(1);
    await w.app.tick(m.id);
    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', endedAt: '2026-01-01T00:06:40.000Z' });
  });

  it('ends a meeting that exceeds the maximum duration even while people talk', async () => {
    const w = setup({ lifecycle: { maxDurationSeconds: 600, idleTimeoutSeconds: 100_000 } });
    const m = await notionMeeting(w);
    w.clock.advance(599);
    w.notion.appendTranscript('blk', 'still talking');
    await w.app.tick(m.id);
    expect((await stored(w, m.id)).status).toBe('live');
    w.clock.advance(1);
    w.notion.appendTranscript('blk', 'and talking');
    await w.app.tick(m.id);
    expect((await stored(w, m.id)).status).toBe('ended');
    expect(w.summarizer.inputs.at(-1)).toMatchObject({ final: true });
  });

  it('announces the end only once when the meeting is ended while the final pass runs', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await w.app.connect(m.id, m.viewKey, 'c1');
    w.notion.appendTranscript('blk', 'bye');
    w.notion.updateBlock('blk', { state: 'ended' });
    w.summarizer.enqueue(async () => {
      await w.app.endMeeting(m.id, m.editKey);
      return { ops: [] };
    });

    await w.app.tick(m.id);

    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', revision: 1 });
    expect(w.broadcaster.messagesFor('c1')).toHaveLength(1);
    expect(w.scheduler.ticks).toEqual([]);
  });
});

describe('tick: push-source meetings', () => {
  it('summarizes pushed segments without talking to Notion', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    w.notion.failures.fetchTranscript = new Error('must not be called');
    await w.app.ingestSegments(m.id, m.editKey, [{ sourceId: 'a', speaker: '佐藤', text: chars(400) }]);
    w.summarizer.enqueue(addDecision('採用'));

    await w.app.tick(m.id);

    expect(w.summarizer.inputs).toMatchObject([{ meetingTitle: 'Standup', newSegments: [{ seq: 1, speaker: '佐藤' }], final: false }]);
    expect((await w.app.getSnapshot(m.id, m.viewKey)).items).toMatchObject([{ text: '採用' }]);
    expect(w.scheduler.ticks).toEqual([{ meetingId: m.id, delaySeconds: 15 }]);
    expect(w.log.entries).toEqual([]);
  });

  it('ends after the idle timeout without pushed segments', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    w.clock.advance(1799);
    await w.app.tick(m.id);
    expect((await stored(w, m.id)).status).toBe('live');
    w.clock.advance(1);
    await w.app.tick(m.id);
    expect((await stored(w, m.id)).status).toBe('ended');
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
    await w.app.tick(m.id);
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
    await w.app.endMeeting(m.id, m.editKey);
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

  it('summarizes what is pending, ends the meeting and tells the viewers', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.connect(m.id, m.viewKey, 'c1');
    await w.app.ingestSegments(m.id, m.editKey, [{ sourceId: 'a', speaker: '', text: '以上です' }]);
    w.summarizer.enqueue(addDecision('解散'));
    w.clock.advance(90);

    await w.app.endMeeting(m.id, m.editKey);

    expect(w.summarizer.inputs).toMatchObject([{ final: true }]);
    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', endedAt: '2026-01-01T00:01:30.000Z', revision: 2 });
    expect(w.broadcaster.messagesFor('c1').at(-1)).toMatchObject({ revision: 2, meeting: { status: 'ended' } });
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('reads the latest Notion transcript before ending', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', '最後の一言');
    await w.app.endMeeting(m.id, m.editKey);
    expect((await w.app.getTranscript(m.id, m.viewKey)).segments).toMatchObject([{ text: '最後の一言' }]);
    expect(w.summarizer.inputs).toMatchObject([{ final: true, newSegments: [{ text: '最後の一言' }] }]);
    expect((await stored(w, m.id)).status).toBe('ended');
  });

  it('ends the meeting even when Notion cannot be read', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.failures.fetchTranscript = new Error('notion down');
    await w.app.endMeeting(m.id, m.editKey);
    expect((await stored(w, m.id)).status).toBe('ended');
    expect(w.scheduler.ticks).toEqual([]);
    expect(w.log.entries).toMatchObject([{ level: 'warn', data: { meetingId: m.id } }]);
  });

  it('leaves an already ended meeting untouched', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.endMeeting(m.id, m.editKey);
    const ended = await stored(w, m.id);
    w.clock.advance(60);
    await w.app.endMeeting(m.id, m.editKey);
    expect(await stored(w, m.id)).toEqual(ended);
  });

  it('keeps the board editable after the end', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.endMeeting(m.id, m.editKey);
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
