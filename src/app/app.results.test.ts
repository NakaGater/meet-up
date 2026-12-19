/**
 * Results written back to the Notion page of a meeting, and the board embedded in it, through the app's
 * public surface. The tests state what the page holds afterwards (the simulated workspace keeps the
 * blocks of a page, ours and other people's) and what is stored for the meeting, not how it got there.
 */
import { describe, expect, it } from 'vitest';
import { hashKey } from '../core/auth.js';
import { meeting as fixtureMeeting } from '../core/fixture.test.helper.js';
import { RESULTS_BOARD, RESULTS_HEADING, RESULTS_NONE, RESULTS_NO_SUMMARY, RESULTS_NOTICE, resultsBlocks } from '../core/results.js';
import type { HumanOp, Meeting, MeetingSource } from '../core/types.js';
import { createMemoryWorld } from '../local/memory.js';
import type { FakeNotion } from '../local/memory.js';
import { createApp } from './app.js';
import type { CreatedMeeting } from './app.js';
import { defaultConfig, RESULTS_RESYNC_SECONDS, RESULTS_RETRY_SECONDS } from './config.js';
import type { AppConfig } from './config.js';

/** The user of an org whose connection is meant, where a test is not about users. */
const U = 'user-1';

const ADMIN = 'admin-secret-0123456789-0123456789';
const PAGE = '11111111-2222-4333-8444-555555555555';
const BLOCK = 'blk';
const KEY = 'the-edit-key';
const ACME_TOKEN = 'ntn_ACME-notion-token-1111';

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
  return { id: created.meetingId, key: created.url.slice(created.url.lastIndexOf('/') + 1) };
}

/** A live meeting detected from a Notion page; the initial tick is taken off the queue. */
async function notionMeeting(w: World): Promise<Handle> {
  w.notion.addMeetingBlock({ pageId: PAGE, blockId: BLOCK, title: '週次定例' });
  const [created] = await w.app.detectPage(PAGE);
  w.scheduler.drain();
  return handle(created);
}

async function stored(w: World, id: string): Promise<Meeting> {
  const meeting = await w.meetings.getMeeting(id);
  if (!meeting) throw new Error(`meeting ${id} is not stored`);
  return meeting;
}

/** Delivers the tick message the meeting is waiting for (the head of its tick chain). */
async function tick(w: World, id: string): Promise<void> {
  await w.app.tick(id, (await stored(w, id)).tickSeq);
}

const op = (w: World, m: Handle, input: HumanOp) => w.app.applyOp(m.id, m.key, 'Ann', input);

/** A board with a decision, an open question and an action: i1 issue, i2 option (chosen), i3 question, i4 action. */
async function fillBoard(w: World, m: Handle): Promise<void> {
  await op(w, m, { op: 'set_summary', summary: '料金は据え置きに決まった。' });
  await op(w, m, { op: 'add', kind: 'issue', text: '料金をどうするか' });
  await op(w, m, { op: 'add', kind: 'option', text: '据え置き', parentId: 'i1' });
  await op(w, m, { op: 'update', id: 'i1', baseVersion: 1, fields: { status: 'decided', chosen: 'i2' } });
  await op(w, m, { op: 'add', kind: 'open_question', text: '告知の時期は' });
  await op(w, m, { op: 'add', kind: 'action_item', text: '見積もりを出す', owner: '田中', due: '12/20' });
}

/** Ends the meeting the way an editor does: the request, then the tick it wakes. */
async function end(w: World, m: Handle): Promise<void> {
  await w.app.endMeeting(m.id, m.key);
  // (The request wakes the chain with a duplicate of the pending tick: taken off the queue.)
  w.scheduler.drain();
  await tick(w, m.id);
}

const texts = (notion: FakeNotion, pageId = PAGE): string[] => notion.pageBlocks(pageId).map((entry) => entry.block.text);
const writes = (notion: FakeNotion) => notion.calls.filter((call) => call.method === 'writeResults');
const headings = (notion: FakeNotion): number => texts(notion).filter((text) => text === RESULTS_HEADING).length;

describe('results written to the Notion page when a meeting ends', () => {
  it('writes one section: the marker, the final summary, decisions, open issues, actions as to-dos, and where the board is', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await fillBoard(w, m);
    await end(w, m);
    const meeting = await stored(w, m.id);
    expect(meeting.status).toBe('ended');
    expect(w.notion.pageBlocks(PAGE).map((entry) => entry.block)).toEqual([
      { type: 'heading', level: 2, text: RESULTS_HEADING },
      { type: 'paragraph', text: RESULTS_NOTICE },
      { type: 'paragraph', text: '料金は据え置きに決まった。' },
      { type: 'heading', level: 3, text: '決定事項' },
      { type: 'bullet', text: '料金をどうするか → 据え置き' },
      { type: 'heading', level: 3, text: '未決事項' },
      { type: 'bullet', text: '告知の時期は' },
      { type: 'heading', level: 3, text: 'アクション' },
      { type: 'todo', text: '見積もりを出す（担当：田中、期限：12/20）', checked: false },
      { type: 'paragraph', text: RESULTS_BOARD },
    ]);
    // What we created is remembered, nothing is owed, and the tick chain of the ended meeting stops.
    expect(meeting.resultBlockIds).toEqual(w.notion.pageBlocks(PAGE).map((entry) => entry.id));
    expect(meeting.resultsPendingSince).toBe('');
    expect(w.scheduler.drain()).toEqual([]);
    expect(w.log.entries.filter((entry) => entry.level !== 'info')).toEqual([]);
  });

  it('writes the section of an empty board, too', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await end(w, m);
    expect(texts(w.notion)).toEqual([RESULTS_HEADING, RESULTS_NOTICE, RESULTS_NO_SUMMARY, '決定事項', RESULTS_NONE, '未決事項', RESULTS_NONE, 'アクション', RESULTS_NONE, RESULTS_BOARD]);
  });

  it('carries no link and no key: the page holds the one link in its callout', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await fillBoard(w, m);
    await end(w, m);
    const written = JSON.stringify(writes(w.notion));
    expect(written).not.toContain(m.key);
    expect(written).not.toContain('board.example');
    expect(w.notion.boardLinks.map((link) => link.url)).toEqual([`https://board.example/#/m/${m.id}/${m.key}`]);
  });

  it('writes the section once: ending again and a tick delivered again change nothing', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await fillBoard(w, m);
    const { tickSeq } = await stored(w, m.id);
    await end(w, m);
    await w.app.endMeeting(m.id, m.key);
    await w.app.tick(m.id, tickSeq);
    await tick(w, m.id);
    expect(writes(w.notion)).toHaveLength(1);
    expect(headings(w.notion)).toBe(1);
    expect(w.scheduler.drain()).toEqual([]);
  });

  it('writes when the meeting ends by itself, without anybody asking', async () => {
    const w = setup({ lifecycle: { ...defaultConfig().lifecycle, maxDurationSeconds: 60 } });
    const m = await notionMeeting(w);
    w.clock.advance(61);
    await tick(w, m.id);
    expect((await stored(w, m.id)).status).toBe('ended');
    expect(headings(w.notion)).toBe(1);
  });

  it('writes nothing while the meeting is live', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await fillBoard(w, m);
    await tick(w, m.id);
    expect((await stored(w, m.id)).status).toBe('live');
    expect(writes(w.notion)).toEqual([]);
    expect((await stored(w, m.id)).resultsPendingSince).toBe('');
  });

  it('writes nothing for a meeting that is not a Notion meeting', async () => {
    const w = setup();
    const m = handle(await w.app.createMeetingManually(ADMIN, { title: 'Standup' }));
    await fillBoard(w, m);
    await end(w, m);
    const meeting = await stored(w, m.id);
    expect([meeting.status, meeting.resultsPendingSince, meeting.resultBlockIds]).toEqual(['ended', '', []]);
    expect(writes(w.notion)).toEqual([]);
    // Nor when its board is changed afterwards.
    w.scheduler.drain();
    await op(w, m, { op: 'add', kind: 'action_item', text: '後から' });
    expect((await stored(w, m.id)).resultsPendingSince).toBe('');
    expect(w.scheduler.drain()).toEqual([]);
  });

  it('writes nothing for a Notion meeting whose page is not known', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: '', blockId: BLOCK, parentId: 'some-block', lastActivityAt: w.clock.now() });
    await w.app.sweep();
    const [id] = await w.meetings.listLiveMeetingIds();
    w.scheduler.drain();
    const live = await stored(w, id as string);
    expect(live.source).toEqual({ type: 'notion', pageId: '', blockId: BLOCK });
    await w.meetings.commit({ ...live, endRequested: true, writeCount: live.writeCount + 1 }, live.writeCount, []);
    await tick(w, id as string);
    const meeting = await stored(w, id as string);
    expect([meeting.status, meeting.resultsPendingSince]).toEqual(['ended', '']);
    expect(writes(w.notion)).toEqual([]);
    expect(w.scheduler.drain()).toEqual([]);
  });

  it('writes nothing when the switch is off, at the end and after it', async () => {
    const w = setup({ notionResultsEnabled: false });
    const m = await notionMeeting(w);
    await fillBoard(w, m);
    await end(w, m);
    expect((await stored(w, m.id)).status).toBe('ended');
    expect(w.scheduler.drain()).toEqual([]);
    await op(w, m, { op: 'add', kind: 'action_item', text: '後から' });
    expect(w.scheduler.drain()).toEqual([]);
    expect((await stored(w, m.id)).resultsPendingSince).toBe('');
    expect(writes(w.notion)).toEqual([]);
  });

  it('with the switch off, leaves results alone that are still owed from before', async () => {
    const w = setup({ notionResultsEnabled: false });
    const m = await notionMeeting(w);
    const current = await stored(w, m.id);
    await w.meetings.commit({ ...current, status: 'ended', endedAt: w.clock.now(), resultsPendingSince: w.clock.now(), writeCount: current.writeCount + 1 }, current.writeCount, []);
    await tick(w, m.id);
    expect(writes(w.notion)).toEqual([]);
    expect(w.scheduler.drain()).toEqual([]);
  });
});

describe('results and what they leave alone', () => {
  it('never writes for a meeting that is not from Notion, even if results are marked as owed', async () => {
    const w = setup();
    const m = handle(await w.app.createMeetingManually(ADMIN, { title: 'Standup' }));
    w.scheduler.drain();
    const current = await stored(w, m.id);
    await w.meetings.commit({ ...current, status: 'ended', endedAt: w.clock.now(), resultsPendingSince: w.clock.now(), writeCount: current.writeCount + 1 }, current.writeCount, []);
    await tick(w, m.id);
    expect(w.notion.calls).toEqual([]);
  });

  it('is bookkeeping of the system: the write does not count against the editors\' op limit', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await fillBoard(w, m);
    await w.app.endMeeting(m.id, m.key);
    w.scheduler.drain();
    const before = await stored(w, m.id);
    await tick(w, m.id);
    const after = await stored(w, m.id);
    expect(after.resultBlockIds).toHaveLength(10);
    expect({ start: after.opWindowStart, count: after.opWindowCount }).toEqual({ start: before.opWindowStart, count: before.opWindowCount });
  });
});

describe('results that could not be written', () => {
  it('never fail the end of the meeting: it ends, the failure is logged without content, and the next tick writes', async () => {
    const w = setup({ pollIntervalSeconds: 15 });
    const m = await notionMeeting(w);
    await fillBoard(w, m);
    w.notion.failures.writeResults = new Error('料金は据え置き: Notion is down');
    await end(w, m);
    const ended = await stored(w, m.id);
    expect(ended.status).toBe('ended');
    expect(ended.resultsPendingSince).toBe(ended.endedAt);
    expect(ended.resultBlockIds).toEqual([]);
    expect(w.log.entries.filter((entry) => entry.level !== 'info')).toEqual([
      { level: 'warn', message: expect.any(String), data: { meetingId: m.id, orgId: 'default', error: 'Error' } },
    ]);
    expect(JSON.stringify(w.log.entries)).not.toContain('料金');
    // The chain goes on for the owed results.
    expect(w.scheduler.drain()).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: ended.tickSeq }]);
    await tick(w, m.id);
    expect(w.scheduler.drain()).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: ended.tickSeq + 1 }]);
    expect(texts(w.notion)).toEqual([]);

    delete w.notion.failures.writeResults;
    await tick(w, m.id);
    expect(headings(w.notion)).toBe(1);
    const settled = await stored(w, m.id);
    expect(settled.resultsPendingSince).toBe('');
    expect(settled.resultBlockIds).toHaveLength(10);
    expect(w.scheduler.drain()).toEqual([]);
    // Nothing is left to do: a further tick is dropped.
    await w.app.tick(m.id, settled.tickSeq);
    expect(writes(w.notion)).toHaveLength(1);
  });

  it('are tried for RESULTS_RETRY_SECONDS after they became owed, then given up', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.failures.writeResults = new Error('down');
    await end(w, m);
    w.scheduler.drain();
    w.clock.advance(RESULTS_RETRY_SECONDS - 1);
    await tick(w, m.id);
    expect(w.scheduler.drain()).toHaveLength(1);
    expect(w.log.entries.filter((entry) => entry.level === 'warn')).toHaveLength(2);
    w.clock.advance(1);
    delete w.notion.failures.writeResults;
    const { tickSeq } = await stored(w, m.id);
    await tick(w, m.id);
    expect(writes(w.notion)).toEqual([]);
    expect(w.scheduler.drain()).toEqual([]);
    expect((await stored(w, m.id)).tickSeq).toBe(tickSeq);
  });

  it('stop the chain at the tick that finds the time used up', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.failures.writeResults = new Error('down');
    await end(w, m);
    w.scheduler.drain();
    w.clock.advance(RESULTS_RETRY_SECONDS - 1);
    // The tick is claimed in time; by the time it has failed again the hour is over.
    const fail = w.notion.writeResults.bind(w.notion);
    w.notion.writeResults = async (...args) => {
      w.clock.advance(1);
      return fail(...args);
    };
    await tick(w, m.id);
    expect(w.scheduler.drain()).toEqual([]);
  });

  it('are written by a later tick when the tick that ended the meeting died before it wrote them', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await fillBoard(w, m);
    const live = await stored(w, m.id);
    const now = w.clock.now();
    await w.meetings.commit({ ...live, status: 'ended', endedAt: now, resultsPendingSince: now, writeCount: live.writeCount + 1 }, live.writeCount, []);
    await tick(w, m.id);
    expect(headings(w.notion)).toBe(1);
    expect((await stored(w, m.id)).resultsPendingSince).toBe('');
  });

  it('do not disturb the meeting when it was deleted while they were written', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    const write = w.notion.writeResults.bind(w.notion);
    w.notion.writeResults = async (...args) => {
      const ids = await write(...args);
      await w.app.deleteMeeting(m.id, m.key);
      return ids;
    };
    await end(w, m);
    expect(await w.meetings.getMeeting(m.id)).toBeUndefined();
    expect(w.scheduler.drain()).toEqual([]);
    expect(w.log.entries.filter((entry) => entry.level === 'error')).toEqual([]);
  });

  it('do nothing for a meeting that is gone', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await w.app.endMeeting(m.id, m.key);
    w.scheduler.drain();
    // The meeting is deleted right after the tick ended it, before its results are looked at.
    const get = w.meetings.getMeeting.bind(w.meetings);
    let ended = false;
    w.meetings.getMeeting = async (id) => {
      const meeting = await get(id);
      if (meeting?.status === 'ended' && !ended) {
        ended = true;
        await w.meetings.deleteMeeting(id);
        return undefined;
      }
      return meeting;
    };
    await tick(w, m.id);
    expect(writes(w.notion)).toEqual([]);
    expect(w.scheduler.drain()).toEqual([]);
  });
});

describe('results of a meeting of an org', () => {
  /** An ended-to-be Notion meeting of `orgId`, stored directly (no route creates one for another org yet). */
  async function storeMeeting(w: World, orgId: string, source: MeetingSource): Promise<Handle> {
    const now = w.clock.now();
    const meeting: Meeting = {
      ...fixtureMeeting,
      id: `${orgId}-meeting`,
      orgId,
      connectionUserId: U,
      status: 'live',
      source,
      editKeyHash: hashKey(KEY),
      summary: '',
      summaryLocked: false,
      revision: 0,
      writeCount: 0,
      itemCounter: 0,
      lastSeq: 0,
      summarizedSeq: 0,
      createdAt: now,
      updatedAt: now,
      lastTranscriptAt: now,
      endRequested: true,
    };
    await w.meetings.createMeeting(meeting, undefined);
    return { id: meeting.id, key: KEY };
  }

  it('go to the workspace of that org and to no other', async () => {
    const w = setup();
    await w.app.storeConnection('acme', U, 'notion', ACME_TOKEN);
    const acme = w.workspaces.notion(ACME_TOKEN);
    for (const notion of [acme, w.notion]) notion.addMeetingBlock({ pageId: PAGE, blockId: BLOCK });
    const m = await storeMeeting(w, 'acme', { type: 'notion', pageId: PAGE, blockId: BLOCK });
    await tick(w, m.id);
    expect((await stored(w, m.id)).status).toBe('ended');
    expect(headings(acme)).toBe(1);
    expect(w.notion.calls).toEqual([]);
  });

  it('are owed, and logged as failed, while the org has no connection to Notion', async () => {
    const w = setup();
    const m = await storeMeeting(w, 'acme', { type: 'notion', pageId: PAGE, blockId: BLOCK });
    await tick(w, m.id);
    const meeting = await stored(w, m.id);
    expect([meeting.status, meeting.resultsPendingSince]).toEqual(['ended', meeting.endedAt]);
    expect(w.log.entries.at(-1)).toEqual({ level: 'warn', message: expect.any(String), data: { meetingId: m.id, orgId: 'acme', error: 'OrgNotConnectedError' } });
    expect(w.notion.calls).toEqual([]);
  });
});

describe('results after the board of an ended meeting was changed', () => {
  async function ended(w: World): Promise<Handle> {
    const m = await notionMeeting(w);
    await fillBoard(w, m);
    await end(w, m);
    w.scheduler.drain();
    return m;
  }

  it('are written again, in place of the section written before: nothing is duplicated and nothing of other people is touched', async () => {
    const w = setup();
    const before = w.notion.addPageBlock(PAGE, '人が書いたメモ');
    const m = await ended(w);
    const after = w.notion.addPageBlock(PAGE, '後から人が足したメモ');
    const first = (await stored(w, m.id)).resultBlockIds;
    w.clock.advance(120);

    // Somebody reopens the decision after the meeting.
    await op(w, m, { op: 'update', id: 'i1', baseVersion: 2, fields: { status: 'converging' } });
    const owing = await stored(w, m.id);
    expect(owing.resultsPendingSince).toBe(w.clock.now());
    expect(w.scheduler.drain()).toEqual([{ meetingId: m.id, delaySeconds: RESULTS_RESYNC_SECONDS, seq: owing.tickSeq }]);
    expect(writes(w.notion)).toHaveLength(1);

    await tick(w, m.id);
    const settled = await stored(w, m.id);
    const page = w.notion.pageBlocks(PAGE);
    expect(page.filter((entry) => !entry.ours).map((entry) => entry.id)).toEqual([before, after]);
    expect(page.filter((entry) => entry.ours).map((entry) => entry.id)).toEqual(settled.resultBlockIds);
    expect(first.some((id) => settled.resultBlockIds.includes(id))).toBe(false);
    expect(writes(w.notion).at(-1)).toMatchObject({ pageId: PAGE, previousBlockIds: first });
    expect(headings(w.notion)).toBe(1);
    expect(texts(w.notion)).toContain('料金をどうするか（収束中） 選択肢：据え置き');
    expect(texts(w.notion)).not.toContain('料金をどうするか → 据え置き');
    expect(settled.resultsPendingSince).toBe('');
    expect(w.scheduler.drain()).toEqual([]);
  });

  it('are written once for the changes of the next moments: only the first of them starts the tick', async () => {
    const w = setup();
    const m = await ended(w);
    await op(w, m, { op: 'add', kind: 'action_item', text: '追加1' });
    const since = (await stored(w, m.id)).resultsPendingSince;
    w.clock.advance(5);
    await op(w, m, { op: 'add', kind: 'action_item', text: '追加2' });
    await op(w, m, { op: 'set_summary', summary: '書き直したサマリー' });
    expect((await stored(w, m.id)).resultsPendingSince).toBe(since);
    expect(w.scheduler.drain()).toHaveLength(1);
    await tick(w, m.id);
    expect(writes(w.notion)).toHaveLength(2);
    expect(texts(w.notion)).toEqual(expect.arrayContaining(['追加1', '追加2', '書き直したサマリー']));
    expect(headings(w.notion)).toBe(1);
  });

  it('are not owed for where a card lies or who stamped it, nor for an op that changed nothing', async () => {
    const w = setup();
    const m = await ended(w);
    await op(w, m, { op: 'move', id: 'i1', pos: { x: 10, y: 20 } });
    await op(w, m, { op: 'react', id: 'i1', stamp: 'like', on: true });
    const { outcome } = await op(w, m, { op: 'update', id: 'i1', baseVersion: 1, fields: { text: '古い版への変更' } });
    expect(outcome).toMatchObject({ ok: false, reason: 'conflict' });
    expect((await stored(w, m.id)).resultsPendingSince).toBe('');
    expect(w.scheduler.drain()).toEqual([]);
  });

  it('are not owed for a change of a board that is still live', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    await fillBoard(w, m);
    expect((await stored(w, m.id)).resultsPendingSince).toBe('');
    expect(w.scheduler.drain()).toEqual([]);
  });

  it('stay owed when the board changed while they were written, and the next tick writes the newer board over what was written', async () => {
    const w = setup({ pollIntervalSeconds: 15 });
    const m = await ended(w);
    await op(w, m, { op: 'add', kind: 'action_item', text: '追加1' });
    w.scheduler.drain();
    const write = w.notion.writeResults.bind(w.notion);
    w.notion.writeResults = async (...args) => {
      const ids = await write(...args);
      w.notion.writeResults = write;
      // Lands after the board was read for this write.
      await op(w, m, { op: 'add', kind: 'action_item', text: '書き込み中の追加' });
      return ids;
    };
    await tick(w, m.id);
    const between = await stored(w, m.id);
    expect(between.resultsPendingSince).not.toBe('');
    expect(between.resultBlockIds).toEqual(w.notion.pageBlocks(PAGE).map((entry) => entry.id));
    expect(texts(w.notion)).not.toContain('書き込み中の追加');
    // The change itself started no second chain (the results were owed already); the tick goes on.
    expect(w.scheduler.drain()).toEqual([{ meetingId: m.id, delaySeconds: 15, seq: between.tickSeq }]);

    await tick(w, m.id);
    expect(writes(w.notion).at(-1)).toMatchObject({ previousBlockIds: between.resultBlockIds });
    expect(texts(w.notion)).toContain('書き込み中の追加');
    expect(headings(w.notion)).toBe(1);
    expect((await stored(w, m.id)).resultsPendingSince).toBe('');
    expect(w.scheduler.drain()).toEqual([]);
  });

  it('become owed afresh by a change made after an earlier attempt was given up', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.failures.writeResults = new Error('down');
    await end(w, m);
    w.scheduler.drain();
    delete w.notion.failures.writeResults;
    w.clock.advance(RESULTS_RETRY_SECONDS);
    await op(w, m, { op: 'add', kind: 'action_item', text: '翌日の追加' });
    const owing = await stored(w, m.id);
    expect(owing.resultsPendingSince).toBe(w.clock.now());
    expect(w.scheduler.drain()).toEqual([{ meetingId: m.id, delaySeconds: RESULTS_RESYNC_SECONDS, seq: owing.tickSeq }]);
    await tick(w, m.id);
    expect(texts(w.notion)).toContain('翌日の追加');
  });

  it('start one tick, not two, when two changes race for the same commit', async () => {
    const w = setup();
    const m = await ended(w);
    const commit = w.meetings.commit.bind(w.meetings);
    let raced = false;
    w.meetings.commit = async (...args) => {
      if (!raced) {
        raced = true;
        // The same change by somebody else wins the race: ours is replayed on it and finds nothing to do.
        w.meetings.commit = commit;
        await op(w, m, { op: 'update', id: 'i4', baseVersion: 1, fields: { status: 'done' } });
      }
      return commit(...args);
    };
    const { outcome } = await op(w, m, { op: 'update', id: 'i4', baseVersion: 1, fields: { status: 'done' } });
    expect(outcome).toMatchObject({ ok: false });
    expect(w.scheduler.drain()).toHaveLength(1);
  });

  it('survive the deletion of the meeting: the section stays on the page, only the link goes', async () => {
    const w = setup();
    const m = await ended(w);
    await w.app.deleteMeeting(m.id, m.key);
    expect(headings(w.notion)).toBe(1);
    expect(w.notion.boardLinks).toEqual([]);
    expect(writes(w.notion)).toHaveLength(1);
  });

  it('render what the core renders for the stored board', async () => {
    const w = setup();
    const m = await ended(w);
    const meeting = await stored(w, m.id);
    expect(w.notion.pageBlocks(PAGE).map((entry) => entry.block)).toEqual(resultsBlocks(meeting, await w.meetings.listItems(m.id)));
  });
});

describe('the board embedded in the Notion page', () => {
  it('is off by default: the link is posted and rewritten without an embed block', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    expect(w.notion.boardLinks).toMatchObject([{ calloutBlockIds: ['callout-1'] }]);
    expect(w.notion.boardLinks[0]).not.toHaveProperty('embed');
    await w.app.rotateKeys(m.id, m.key);
    expect(w.notion.calls.filter((call) => 'embed' in call)).toEqual([]);
  });

  it('when on, an embed block with the board link follows the callout, and both are remembered', async () => {
    const w = setup({ notionEmbedEnabled: true });
    const m = await notionMeeting(w);
    const url = `https://board.example/#/m/${m.id}/${m.key}`;
    expect(w.notion.boardLinks).toEqual([{ pageId: PAGE, parentId: PAGE, blockId: BLOCK, url, calloutBlockIds: ['callout-1', 'embed-1'], embed: true }]);
    expect((await stored(w, m.id)).calloutBlockIds).toEqual(['callout-1', 'embed-1']);
  });

  it('when on, a rotated key is written to the callout and to the embed block alike, in place', async () => {
    const w = setup({ notionEmbedEnabled: true });
    const m = await notionMeeting(w);
    const { url } = await w.app.rotateKeys(m.id, m.key);
    expect(url).not.toContain(m.key);
    expect(w.notion.boardLinks).toMatchObject([{ url, calloutBlockIds: ['callout-1', 'embed-1'], embed: true }]);
    expect(w.notion.calls.at(-1)).toEqual({ method: 'updateBoardLink', calloutBlockIds: ['callout-1', 'embed-1'], url, embed: true });
    expect(w.notion.calls.filter((call) => call.method === 'postBoardLink')).toHaveLength(1);
  });

  it('is removed with the link when the meeting is deleted', async () => {
    const w = setup({ notionEmbedEnabled: true });
    const m = await notionMeeting(w);
    await w.app.deleteMeeting(m.id, m.key);
    expect(w.notion.calls.at(-1)).toEqual({ method: 'removeBoardLink', calloutBlockIds: ['callout-1', 'embed-1'] });
    expect(w.notion.boardLinks).toEqual([]);
  });
});
