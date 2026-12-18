/**
 * Second security audit (docs/security.html, 第2回監査): each test plays the
 * attack of one finding against the app, through its public use cases, on the in-memory ports.
 */
import { describe, expect, it } from 'vitest';
import { MAX_BOARD_BYTES, MAX_PURGE_PER_OP, MAX_TOMBSTONES, boardBytes } from '../core/board.js';
import { foldEvents } from '../core/replay.js';
import type { AiResult, BoardEvent, BoardItem, BoardPatch, HumanOp, Meeting } from '../core/types.js';
import { createMemoryWorld } from '../local/memory.js';
import { createApp } from './app.js';
import type { CreatedMeeting } from './app.js';
import { defaultConfig } from './config.js';
import type { AppConfig } from './config.js';
import { AppError } from './errors.js';

const T0 = '2026-01-01T00:00:00.000Z';
const ADMIN = 'admin-secret-0123456789-0123456789';
const PAGE = '11111111-2222-4333-8444-555555555555';
const EAGER = { minChars: 1, maxWaitSeconds: 0 };

function setup(overrides: Partial<AppConfig> = {}) {
  const world = createMemoryWorld();
  const config = defaultConfig({ publicBaseUrl: 'https://board.example', adminKey: ADMIN, ...overrides });
  return { ...world, world, app: createApp(world, config) };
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

async function pushMeeting(w: World): Promise<Handle> {
  const created = await w.app.createMeetingManually(ADMIN, { title: 'Standup' });
  w.scheduler.drain();
  return handle(created);
}

async function notionMeeting(w: World): Promise<Handle> {
  w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk', title: 'Weekly' });
  const [created] = await w.app.detectPage(PAGE);
  w.scheduler.drain();
  return handle(created);
}

async function stored(w: World, id: string): Promise<Meeting> {
  const meeting = await w.meetings.getMeeting(id);
  if (!meeting) throw new Error(`meeting ${id} is not stored`);
  return meeting;
}

async function tick(w: World, id: string): Promise<void> {
  await w.app.tick(id, (await stored(w, id)).tickSeq);
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppError) return error.code;
    throw error;
  }
  return 'ok';
}

const at = (ms: number): string => new Date(Date.parse(T0) + ms).toISOString();
const note = (text: string, more: Record<string, unknown> = {}): HumanOp => ({ op: 'add', kind: 'note', text, ...more }) as HumanOp;
const op = (w: World, m: Handle, humanOp: HumanOp, editor = 'Ann') => w.app.applyOp(m.id, m.key, editor, humanOp);

async function connect(w: World, m: Handle, connectionId: string): Promise<void> {
  await w.app.wsMessage(connectionId, JSON.stringify({ type: 'auth', meetingId: m.id, key: m.key, name: connectionId }));
  w.broadcaster.sent.length = 0;
}

const patchesFor = (w: World, connectionId: string): BoardPatch[] =>
  w.broadcaster.messagesFor(connectionId).filter((message) => message.type === 'patch');

async function allEvents(w: World, m: Handle): Promise<BoardEvent[]> {
  const events: BoardEvent[] = [];
  for (;;) {
    const page = await w.app.getEvents(m.id, m.key, events.at(-1)?.revision ?? 0);
    events.push(...page.events);
    if (!page.more) return events;
  }
}

/** Writes items straight into the store (a board that grew over a long meeting), 80 per commit. */
async function seed(w: World, id: string, items: BoardItem[]): Promise<void> {
  for (let from = 0; from < items.length; from += 80) {
    const meeting = await stored(w, id);
    const next = { ...meeting, writeCount: meeting.writeCount + 1, itemCounter: meeting.itemCounter + 80 };
    expect(await w.meetings.commit(next, meeting.writeCount, items.slice(from, from + 80))).toBe(true);
  }
}

/** A stored note as the board writes it, taken from a real op and re-labelled. */
async function template(w: World, m: Handle): Promise<BoardItem> {
  const { outcome } = await op(w, m, note('template'));
  return (outcome as { item: BoardItem }).item;
}

describe('N1: the board stays bounded in bytes', () => {
  it('purges the oldest tombstone for real once more than 300 exist, and tells clients and replays', async () => {
    const w = setup({ maxOpsPerSecond: 1_000_000 });
    const m = await pushMeeting(w);
    for (let n = 1; n <= MAX_TOMBSTONES + 1; n += 1) await op(w, m, note(`n${n}`));
    await connect(w, m, 'c1');
    for (let n = 1; n <= MAX_TOMBSTONES; n += 1) {
      w.clock.advanceMs(1);
      await op(w, m, { op: 'delete', id: `i${n}`, baseVersion: 1 });
    }
    expect(await w.meetings.listItems(m.id)).toHaveLength(MAX_TOMBSTONES + 1);
    expect(patchesFor(w, 'c1').every((patch) => patch.removed === undefined)).toBe(true);
    w.broadcaster.sent.length = 0;

    w.clock.advanceMs(1);
    const { outcome } = await op(w, m, { op: 'delete', id: `i${MAX_TOMBSTONES + 1}`, baseVersion: 1 });

    expect(outcome).toMatchObject({ ok: true });
    const items = await w.meetings.listItems(m.id);
    expect(items).toHaveLength(MAX_TOMBSTONES);
    expect(items.map((item) => item.id)).not.toContain('i1');
    expect(patchesFor(w, 'c1')).toMatchObject([{ removed: ['i1'], items: [{ id: `i${MAX_TOMBSTONES + 1}` }] }]);
    const events = await allEvents(w, m);
    expect(events.at(-1)).toMatchObject({ removed: ['i1'] });
    expect(foldEvents(events).items).toEqual(items);
  });

  it('stores an event for a stamp or a move that purged something, although layout alone is not replayed', async () => {
    const w = setup({ maxOpsPerSecond: 1_000_000 });
    const m = await pushMeeting(w);
    const base = await template(w, m);
    // A backlog of tombstones (purging lags behind by design: at most 25 per op).
    const backlog = MAX_TOMBSTONES + 2 * MAX_PURGE_PER_OP;
    const tombstones = Array.from({ length: backlog }, (_, n) => ({ ...base, id: `i${n + 2}`, order: n + 2, text: `gone ${n}`, deleted: true }));
    await seed(w, m.id, tombstones);
    const eventsBefore = (await allEvents(w, m)).length;

    await op(w, m, { op: 'react', id: 'i1', stamp: 'like', on: true });
    await op(w, m, { op: 'move', id: 'i1', pos: { x: 1, y: 2 } });
    const events = await allEvents(w, m);
    expect(events).toHaveLength(eventsBefore + 2);
    expect(events.slice(-2).map((event) => event.removed?.length)).toEqual([MAX_PURGE_PER_OP, MAX_PURGE_PER_OP]);
    expect(await w.meetings.listItems(m.id)).toHaveLength(1 + MAX_TOMBSTONES);

    // Nothing left to purge: layout is not replayed again.
    await op(w, m, { op: 'move', id: 'i1', pos: { x: 3, y: 4 } });
    expect(await allEvents(w, m)).toHaveLength(eventsBefore + 2);
  });

  it('stores the purge of an op it refuses as full, so that the next one gets further', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const base = await template(w, m);
    const fat = 'あ'.repeat(2000);
    const live: BoardItem[] = Array.from({ length: 97 }, (_, n) => ({ ...base, id: `i${100 + n}`, order: 100 + n, text: `live${n}`, detail: fat }));
    const dead: BoardItem[] = Array.from({ length: 40 }, (_, n) => ({
      ...base,
      id: `i${300 + n}`,
      order: 300 + n,
      text: `dead${n}`,
      deleted: true,
      updatedAt: at(n),
    }));
    // A few more live cards take all but 100 bytes of what is left.
    const fillers: BoardItem[] = [];
    for (;;) {
      const filler: BoardItem = { ...base, id: `i${900 + fillers.length}`, order: 900 + fillers.length, text: 'filler', detail: '' };
      const room = MAX_BOARD_BYTES - 100 - boardBytes([base, ...live, ...dead, ...fillers, filler]);
      fillers.push({ ...filler, detail: 'x'.repeat(Math.min(room, 2000)) });
      if (room <= 2000) break;
    }
    await seed(w, m.id, [...live, ...dead, ...fillers]);
    const before = await w.meetings.listItems(m.id);
    expect(boardBytes(before)).toBe(MAX_BOARD_BYTES - 100);
    await connect(w, m, 'c1');
    // Purging 25 small tombstones does not make room for this one.
    const huge = note('one more', { detail: fat, rationale: fat });

    const refused = await op(w, m, huge);

    expect(refused.outcome).toEqual({ ok: false, reason: 'full' });
    const after = await w.meetings.listItems(m.id);
    expect(after).toHaveLength(before.length - MAX_PURGE_PER_OP);
    const gone = dead.slice(0, MAX_PURGE_PER_OP).map((item) => item.id);
    expect(after.map((item) => item.id).filter((id) => gone.includes(id))).toEqual([]);
    expect(patchesFor(w, 'c1')).toEqual([{ type: 'patch', meetingId: m.id, revision: 2, items: [], removed: gone }]);
    expect((await allEvents(w, m)).at(-1)).toMatchObject({ revision: 2, items: [], removed: gone });
    // Nothing is ever stored beyond the budget.
    expect(boardBytes(after)).toBeLessThanOrEqual(MAX_BOARD_BYTES);
    // The next attempt purges the remaining 15, and is refused for good: nothing is left to purge.
    expect((await op(w, m, huge)).outcome).toEqual({ ok: false, reason: 'full' });
    expect(await w.meetings.listItems(m.id)).toHaveLength(before.length - 40);
    const settled = await stored(w, m.id);
    expect((await op(w, m, huge)).outcome).toEqual({ ok: false, reason: 'full' });
    expect(await stored(w, m.id)).toEqual(settled);
  });

  it('never lets the stored board exceed the byte budget, whatever people add', async () => {
    const w = setup({ maxOpsPerSecond: 1_000_000 });
    const m = await pushMeeting(w);
    const detail = 'あ'.repeat(2000);
    const outcomes: string[] = [];
    for (let n = 0; n < 130; n += 1) {
      const { outcome } = await op(w, m, note('あ'.repeat(500), { detail, rationale: detail }));
      outcomes.push(outcome.ok ? 'ok' : outcome.reason);
    }
    expect(outcomes.filter((o) => o === 'ok').length).toBeGreaterThan(30);
    expect(outcomes.at(-1)).toBe('full');
    expect(new Set(outcomes)).toEqual(new Set(['ok', 'full']));
    expect(boardBytes(await w.meetings.listItems(m.id))).toBeLessThanOrEqual(MAX_BOARD_BYTES);
    // A refused op left nothing behind.
    expect(await w.meetings.listItems(m.id)).toHaveLength(outcomes.filter((o) => o === 'ok').length);
  });

  it('skips AI additions that do not fit, and still applies the rest of the result', async () => {
    const w = setup({ summarize: EAGER });
    const m = await pushMeeting(w);
    const base = await template(w, m);
    const fat = 'あ'.repeat(2000);
    await seed(w, m.id, Array.from({ length: 99 }, (_, n) => ({ ...base, id: `i${100 + n}`, order: 100 + n, detail: fat })));
    await w.app.ingestSegments(m.id, m.key, [{ sourceId: 's1', speaker: '', text: 'はい' }]);
    w.summarizer.enqueue({ summary: 'まとめ', ops: [{ op: 'add', kind: 'fact', text: 'x', detail: fat + fat }] } as AiResult);
    await tick(w, m.id);
    expect((await stored(w, m.id)).summary).toBe('まとめ');
    expect((await w.meetings.listItems(m.id)).some((item) => item.kind === 'fact')).toBe(false);
    expect(w.log.entries.some((entry) => JSON.stringify(entry.data).includes('full'))).toBe(true);
  });
});

describe('N1: GET events is bounded in bytes', () => {
  it('ends a page before it exceeds 1 MB, and loses no event over the pages', async () => {
    const w = setup({ maxOpsPerSecond: 1_000_000 });
    const m = await pushMeeting(w);
    const detail = 'あ'.repeat(2000);
    await op(w, m, note('n0', { detail, rationale: detail }));
    // Every edit of the fat card stores the whole card again.
    for (let n = 1; n <= 180; n += 1) await op(w, m, { op: 'update', id: 'i1', baseVersion: n, fields: { text: `n${n}` } });

    const first = await w.app.getEvents(m.id, m.key, 0);

    const bytes = Buffer.byteLength(JSON.stringify(first.events));
    expect(first.more).toBe(true);
    expect(bytes).toBeLessThanOrEqual(1_000_000 + first.events.length);
    expect(bytes).toBeGreaterThan(1_000_000 - 13_000);
    expect(first.events.length).toBeLessThan(181);
    const all = await allEvents(w, m);
    expect(all.map((event) => event.revision)).toEqual(Array.from({ length: 181 }, (_, n) => n + 1));
  });

  it('fills a page to exactly the byte limit, and not one byte more', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const meeting = await stored(w, m.id);
    const event = (revision: number, pad: number): BoardEvent => ({ revision, at: T0, by: 'x'.repeat(pad), items: [] });
    const size = (e: BoardEvent): number => Buffer.byteLength(JSON.stringify(e));
    const half = event(1, 0);
    const pad = 500_000 - size(half);
    await w.meetings.commit({ ...meeting, writeCount: 1 }, 0, [], event(1, pad));
    await w.meetings.commit({ ...meeting, writeCount: 2 }, 1, [], event(2, pad));
    await w.meetings.commit({ ...meeting, writeCount: 3 }, 2, [], event(3, 0));
    expect(size(event(1, pad)) + size(event(2, pad))).toBe(1_000_000);
    expect(await w.app.getEvents(m.id, m.key, 0)).toMatchObject({ events: [{ revision: 1 }, { revision: 2 }], more: true });
    expect(await w.app.getEvents(m.id, m.key, 2)).toMatchObject({ events: [{ revision: 3 }], more: false });

    // One byte more in the second event: it has to wait for the next page.
    await w.meetings.commit({ ...meeting, writeCount: 4 }, 3, [], event(2, pad + 1));
    const page = await w.app.getEvents(m.id, m.key, 0);
    expect(page.events.map((e) => e.revision)).toEqual([1]);
    expect(page.more).toBe(true);
  });

  it('always returns at least one event, even one that alone exceeds the limit', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const meeting = await stored(w, m.id);
    const giant: BoardEvent = { revision: 1, at: T0, by: 'x'.repeat(1_100_000), items: [] };
    await w.meetings.commit({ ...meeting, writeCount: 1 }, 0, [], giant);
    await w.meetings.commit({ ...meeting, writeCount: 2 }, 1, [], { ...giant, revision: 2 });
    expect(await w.app.getEvents(m.id, m.key, 0)).toMatchObject({ events: [{ revision: 1 }], more: true });
    expect(await w.app.getEvents(m.id, m.key, 1)).toMatchObject({ events: [{ revision: 2 }], more: false });
  });

  it('reads the events in chunks of 20 and stops reading when the page is full', async () => {
    const w = setup({ maxOpsPerSecond: 1_000_000 });
    const m = await pushMeeting(w);
    for (let n = 1; n <= 40; n += 1) await op(w, m, { op: 'set_summary', summary: `v${n}` });
    const reads: Array<[number, number]> = [];
    const listEvents = w.meetings.listEvents.bind(w.meetings);
    w.meetings.listEvents = async (id, after, limit) => {
      reads.push([after, limit]);
      return listEvents(id, after, limit);
    };
    expect(await w.app.getEvents(m.id, m.key, 0)).toMatchObject({ events: { length: 40 }, more: false });
    expect(reads).toEqual([
      [0, 20],
      [20, 20],
      [40, 20],
    ]);
    reads.length = 0;
    expect(await w.app.getEvents(m.id, m.key, 25)).toMatchObject({ events: { length: 15 }, more: false });
    expect(reads).toEqual([[25, 20]]);
  });
});

describe('N2: the per-meeting rate limit of key holders', () => {
  it('refuses the 21st write within one second with rate_limited, and stores nothing of it', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    for (let n = 1; n <= 20; n += 1) expect((await op(w, m, note(`n${n}`))).outcome.ok).toBe(true);
    const before = await stored(w, m.id);
    expect(before).toMatchObject({ opWindowStart: T0, opWindowCount: 20 });

    expect(await codeOf(op(w, m, note('one too many')))).toBe('rate_limited');
    expect(await stored(w, m.id)).toEqual(before);
    expect(await w.meetings.listItems(m.id)).toHaveLength(20);

    w.clock.advanceMs(999);
    expect(await codeOf(op(w, m, note('still too many')))).toBe('rate_limited');
    w.clock.advanceMs(1);
    expect(await codeOf(op(w, m, note('a new second')))).toBe('ok');
    expect(await stored(w, m.id)).toMatchObject({ opWindowStart: at(1000), opWindowCount: 1 });
  });

  it('counts within a window from its first write, not from the last one', async () => {
    const w = setup({ maxOpsPerSecond: 2 });
    const m = await pushMeeting(w);
    await op(w, m, note('a'));
    w.clock.advanceMs(600);
    await op(w, m, note('b'));
    expect(await stored(w, m.id)).toMatchObject({ opWindowStart: T0, opWindowCount: 2 });
    w.clock.advanceMs(399);
    expect(await codeOf(op(w, m, note('c')))).toBe('rate_limited');
    w.clock.advanceMs(1);
    expect(await codeOf(op(w, m, note('c')))).toBe('ok');
  });

  it('counts moves, stamps, ingests and every other write of a key holder alike', async () => {
    const w = setup({ maxOpsPerSecond: 4 });
    const m = await pushMeeting(w);
    await op(w, m, note('a'));
    await op(w, m, { op: 'move', id: 'i1', pos: { x: 1, y: 2 } });
    await op(w, m, { op: 'react', id: 'i1', stamp: 'like', on: true });
    await w.app.ingestSegments(m.id, m.key, [{ sourceId: 's1', speaker: '', text: 'はい' }]);
    expect((await stored(w, m.id)).opWindowCount).toBe(4);
    expect(await codeOf(op(w, m, { op: 'move', id: 'i1', pos: { x: 3, y: 4 } }))).toBe('rate_limited');
    expect(await codeOf(op(w, m, { op: 'react', id: 'i1', stamp: 'like', on: false }))).toBe('rate_limited');
    expect(await codeOf(w.app.ingestSegments(m.id, m.key, [{ sourceId: 's2', speaker: '', text: 'はい' }]))).toBe('rate_limited');
    expect(await codeOf(w.app.endMeeting(m.id, m.key))).toBe('rate_limited');
    expect(await codeOf(w.app.clearHistory(m.id, m.key))).toBe('rate_limited');
    expect(await w.meetings.listSegments(m.id)).toHaveLength(1);
    // Revoking the key is the one thing a flood of ops must never hold up.
    expect(await codeOf(w.app.rotateKeys(m.id, m.key))).toBe('ok');
    expect((await stored(w, m.id)).opWindowCount).toBe(4);
  });

  it('does not count what changes nothing, nor what the system itself writes', async () => {
    const w = setup({ maxOpsPerSecond: 1, summarize: EAGER });
    const m = await pushMeeting(w);
    await op(w, m, note('a'));
    // A refused op commits nothing: it is not counted (and not limited).
    expect((await op(w, m, { op: 'delete', id: 'i9', baseVersion: 1 })).outcome).toMatchObject({ ok: false });
    w.summarizer.enqueue({ ops: [{ op: 'add', kind: 'fact', text: 'AI' }] });
    w.clock.advanceMs(1000);
    await w.app.ingestSegments(m.id, m.key, [{ sourceId: 's1', speaker: '', text: 'はい' }]);
    await tick(w, m.id);
    expect(await w.meetings.listItems(m.id)).toHaveLength(2);
    expect(await stored(w, m.id)).toMatchObject({ opWindowStart: at(1000), opWindowCount: 1, llmCalls: 1 });
  });

  it('neither limits nor counts anything a tick writes, even while people have used up the second', async () => {
    const w = setup({ maxOpsPerSecond: 1, summarize: EAGER });
    const m = await notionMeeting(w);
    w.clock.advanceMs(5000);
    await op(w, m, note('a'));
    const full = { opWindowStart: at(5000), opWindowCount: 1 };
    expect(await stored(w, m.id)).toMatchObject(full);

    // Transcript from the source, claim, reservation, lease and result: all within that used-up second.
    w.notion.appendTranscript('blk', 'はい');
    w.summarizer.enqueue({ ops: [{ op: 'add', kind: 'fact', text: 'AI' }] });
    await tick(w, m.id);
    expect(await w.meetings.listSegments(m.id)).toHaveLength(1);
    expect(await w.meetings.listItems(m.id)).toHaveLength(2);
    expect(await stored(w, m.id)).toMatchObject({ ...full, llmCalls: 1, summarizedSeq: 1 });

    // A failed call and its bookkeeping, too.
    w.notion.appendTranscript('blk', 'ええ');
    w.summarizer.enqueue(new Error('model down'));
    await tick(w, m.id);
    expect(await stored(w, m.id)).toMatchObject({ ...full, llmCalls: 2, summarizeFailures: 1, summarizedSeq: 1 });
    expect(w.clock.now()).toBe(at(5000));
  });

  it('takes a window start it cannot read for no window at all', async () => {
    const w = setup({ maxOpsPerSecond: 1 });
    const m = await pushMeeting(w);
    const meeting = await stored(w, m.id);
    await w.meetings.commit({ ...meeting, writeCount: 1, opWindowStart: 'garbage', opWindowCount: 99 }, 0, []);
    expect(await codeOf(op(w, m, note('a')))).toBe('ok');
    expect(await stored(w, m.id)).toMatchObject({ opWindowStart: T0, opWindowCount: 1 });
  });
});

describe('N2: the AI apply lease', () => {
  async function leased(untilMs: number) {
    const w = setup();
    const m = await pushMeeting(w);
    const meeting = await stored(w, m.id);
    await w.meetings.commit({ ...meeting, writeCount: 1, aiLockUntil: at(untilMs) }, 0, []);
    return { w, m };
  }

  it('makes a human write wait in steps of 100 ms, and proceed as soon as the lease is over', async () => {
    const { w, m } = await leased(250);
    const { outcome } = await op(w, m, note('a'));
    expect(outcome.ok).toBe(true);
    expect(w.sleeps).toEqual([100, 100, 100]);
    expect((await stored(w, m.id)).opWindowStart).toBe(at(300));
  });

  it('does not wait for a lease that ends this very moment, is unset or unreadable', async () => {
    for (const aiLockUntil of [T0, '', 'garbage']) {
      const w = setup();
      const m = await pushMeeting(w);
      const meeting = await stored(w, m.id);
      await w.meetings.commit({ ...meeting, writeCount: 1, aiLockUntil }, 0, []);
      expect(await codeOf(op(w, m, note('a')))).toBe('ok');
      expect(w.sleeps).toEqual([]);
    }
  });

  it('gives up with busy after 1.5 s of waiting, having written nothing', async () => {
    const { w, m } = await leased(60_000);
    expect(await codeOf(op(w, m, note('a')))).toBe('busy');
    expect(w.sleeps).toEqual(Array.from({ length: 15 }, () => 100));
    expect(await w.meetings.listItems(m.id)).toEqual([]);
    expect(await codeOf(w.app.ingestSegments(m.id, m.key, [{ sourceId: 's1', speaker: '', text: 'はい' }]))).toBe('busy');
    expect(await codeOf(w.app.endMeeting(m.id, m.key))).toBe('busy');
    expect(await codeOf(w.app.clearHistory(m.id, m.key))).toBe('busy');
    expect(await stored(w, m.id)).toMatchObject({ writeCount: 1, endRequested: false });
    // Not so the rotation of the key: revocation does not wait.
    w.sleeps.length = 0;
    expect(await codeOf(w.app.rotateKeys(m.id, m.key))).toBe('ok');
    expect(w.sleeps).toEqual([]);
  });

  it('proceeds when the lease is released while it waits', async () => {
    const { w, m } = await leased(3000);
    const sleep = w.world.sleep.bind(w.world);
    w.world.sleep = async (ms) => {
      await sleep(ms);
      if (w.sleeps.length === 2) {
        const meeting = await stored(w, m.id);
        await w.meetings.commit({ ...meeting, writeCount: meeting.writeCount + 1, aiLockUntil: '' }, meeting.writeCount, []);
      }
    };
    expect(await codeOf(op(w, m, note('a')))).toBe('ok');
    expect(w.sleeps).toEqual([100, 100]);
  });

  it('is taken for 3 s right before the AI result is stored, and released by that very commit', async () => {
    const w = setup({ summarize: EAGER });
    const m = await pushMeeting(w);
    await w.app.ingestSegments(m.id, m.key, [{ sourceId: 's1', speaker: '', text: 'はい' }]);
    w.clock.advanceMs(5000);
    const leases: string[] = [];
    const commit = w.meetings.commit.bind(w.meetings);
    w.meetings.commit = async (meeting, ...rest) => {
      leases.push(meeting.aiLockUntil);
      return commit(meeting, ...rest);
    };
    w.summarizer.enqueue(async () => {
      // During the (slow) model call nobody is held up.
      expect((await stored(w, m.id)).aiLockUntil).toBe('');
      return { ops: [{ op: 'add', kind: 'fact', text: 'AI' }] };
    });
    await tick(w, m.id);
    // claim, reservation, lease, result.
    expect(leases).toEqual(['', '', at(8000), '']);
    expect(await w.meetings.listItems(m.id)).toHaveLength(1);
  });

  it('is released when the AI result turns out to be stale', async () => {
    const w = setup({ summarize: EAGER });
    const m = await pushMeeting(w);
    await w.app.ingestSegments(m.id, m.key, [{ sourceId: 's1', speaker: '', text: 'はい' }]);
    w.summarizer.enqueue(async () => {
      // Another tick digested the same transcript meanwhile.
      const meeting = await stored(w, m.id);
      await w.meetings.commit({ ...meeting, writeCount: meeting.writeCount + 1, summarizedSeq: 1 }, meeting.writeCount, []);
      return { ops: [{ op: 'add', kind: 'fact', text: 'twice' }] };
    });
    await tick(w, m.id);
    expect(await w.meetings.listItems(m.id)).toEqual([]);
    expect(await stored(w, m.id)).toMatchObject({ aiLockUntil: '', llmCalls: 1 });
  });

  it('is taken before the meeting ends, and released with the end (also when it had ended already)', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.app.endMeeting(m.id, m.key);
    const leases: string[] = [];
    const commit = w.meetings.commit.bind(w.meetings);
    w.meetings.commit = async (meeting, ...rest) => {
      leases.push(`${meeting.status}:${meeting.aiLockUntil}`);
      return commit(meeting, ...rest);
    };
    await tick(w, m.id);
    expect(leases).toEqual(['live:', `live:${at(3000)}`, 'ended:']);

    // Two final passes overlapping: the second finds the meeting ended, and only gives the lease back.
    const w2 = setup();
    const m2 = await pushMeeting(w2);
    await w2.app.endMeeting(m2.id, m2.key);
    const commit2 = w2.meetings.commit.bind(w2.meetings);
    let seen = 0;
    w2.meetings.commit = async (meeting, expected, ...rest) => {
      seen += 1;
      if (seen === 3) {
        const now = await stored(w2, m2.id);
        await commit2({ ...now, writeCount: now.writeCount + 1, status: 'ended', endedAt: 'earlier' }, now.writeCount, []);
      }
      return commit2(meeting, expected, ...rest);
    };
    await tick(w2, m2.id);
    expect(await stored(w2, m2.id)).toMatchObject({ status: 'ended', endedAt: 'earlier', aiLockUntil: '' });
  });
});

describe('N2: the LLM budget cannot be bypassed', () => {
  async function talking(overrides: Partial<AppConfig> = {}) {
    const w = setup({ summarize: EAGER, ...overrides });
    const m = await pushMeeting(w);
    await w.app.ingestSegments(m.id, m.key, [{ sourceId: 's1', speaker: '', text: 'はい' }]);
    w.clock.advanceMs(2000);
    return { w, m };
  }

  it('counts a call before it is made', async () => {
    const { w, m } = await talking();
    let countedAtCall = -1;
    w.summarizer.enqueue(async () => {
      countedAtCall = (await stored(w, m.id)).llmCalls;
      return { ops: [] };
    });
    await tick(w, m.id);
    expect(countedAtCall).toBe(1);
    expect((await stored(w, m.id)).llmCalls).toBe(1);
  });

  it('makes no call when the reservation cannot be stored', async () => {
    const { w, m } = await talking();
    const commit = w.meetings.commit.bind(w.meetings);
    let attempts = 0;
    // The claim gets through; from then on every commit loses its race.
    w.meetings.commit = async (...args) => {
      attempts += 1;
      return attempts === 1 ? commit(...args) : false;
    };
    await tick(w, m.id);
    expect(w.summarizer.inputs).toEqual([]);
    expect((await stored(w, m.id)).llmCalls).toBe(0);
    expect(attempts).toBe(1 + 65);
  });

  it('counts every call exactly once, even when everything after the call is lost', async () => {
    const { w, m } = await talking();
    const commit = w.meetings.commit.bind(w.meetings);
    let called = false;
    w.summarizer.enqueue(async () => {
      called = true;
      return { ops: [{ op: 'add', kind: 'fact', text: 'lost' }] };
    });
    w.meetings.commit = async (...args) => (called ? false : commit(...args));
    for (let n = 0; n < 5; n += 1) {
      called = false;
      w.summarizer.enqueue(async () => {
        called = true;
        return { ops: [{ op: 'add', kind: 'fact', text: 'lost' }] };
      });
      await tick(w, m.id);
      w.clock.advanceMs(600_000);
    }
    w.meetings.commit = commit;
    expect(w.summarizer.inputs.length).toBeGreaterThanOrEqual(5);
    expect((await stored(w, m.id)).llmCalls).toBe(w.summarizer.inputs.length);
    expect(await w.meetings.listItems(m.id)).toEqual([]);
  });

  it('makes no call, and counts none, for a batch that someone else digested in the meantime', async () => {
    for (const digestedUpTo of [1, 2]) {
      const { w, m } = await talking();
      const listSegments = w.meetings.listSegments.bind(w.meetings);
      let raced = false;
      // Right after the tick has read the transcript, an overlapping tick finishes the same batch (seq 1).
      w.meetings.listSegments = async (id) => {
        const segments = await listSegments(id);
        if (!raced) {
          raced = true;
          const meeting = await stored(w, m.id);
          expect(meeting.tickClaimedAt).toBe(w.clock.now());
          expect(await w.meetings.commit({ ...meeting, writeCount: meeting.writeCount + 1, summarizedSeq: digestedUpTo }, meeting.writeCount, [])).toBe(true);
        }
        return segments;
      };
      await tick(w, m.id);
      expect(raced).toBe(true);
      expect(w.summarizer.inputs).toEqual([]);
      expect(await stored(w, m.id)).toMatchObject({ llmCalls: 0, summarizedSeq: digestedUpTo });
    }
  });

  it('counts a failed call once, and the failure bookkeeping adds nothing', async () => {
    const { w, m } = await talking();
    w.summarizer.enqueue(new Error('model down'));
    await tick(w, m.id);
    expect(await stored(w, m.id)).toMatchObject({ llmCalls: 1, summarizeFailures: 1 });
  });

  it('stops calling exactly at the budget, under commits lost at random', async () => {
    const { w, m } = await talking({ maxLlmCallsPerMeeting: 7, maxSummarizeFailures: 1000 });
    const commit = w.meetings.commit.bind(w.meetings);
    let n = 0;
    w.meetings.commit = async (...args) => {
      n += 1;
      // Roughly every third commit loses.
      return (n * 7919) % 3 === 0 ? false : commit(...args);
    };
    w.summarizer.fallback = new Error('model down');
    for (let round = 0; round < 40; round += 1) {
      await tick(w, m.id);
      w.clock.advanceMs(1000);
    }
    expect(w.summarizer.inputs).toHaveLength(7);
    expect((await stored(w, m.id)).llmCalls).toBe(7);
  });

  it('reserves the closing call of the final pass like any other, and makes none without budget or for an ended meeting', async () => {
    const { w, m } = await talking({ maxLlmCallsPerMeeting: 2 });
    await tick(w, m.id);
    expect((await stored(w, m.id)).llmCalls).toBe(1);
    await w.app.endMeeting(m.id, m.key);
    let countedAtCall = -1;
    w.summarizer.enqueue(async (input) => {
      countedAtCall = (await stored(w, m.id)).llmCalls;
      expect(input.final).toBe(true);
      return { summary: '最終', ops: [] };
    });
    await tick(w, m.id);
    expect(countedAtCall).toBe(2);
    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', llmCalls: 2, summary: '最終' });

    // Out of budget: the meeting ends without the closing call.
    const dry = await talking({ maxLlmCallsPerMeeting: 1 });
    await tick(dry.w, dry.m.id);
    await dry.w.app.endMeeting(dry.m.id, dry.m.key);
    await tick(dry.w, dry.m.id);
    expect(dry.w.summarizer.inputs).toHaveLength(1);
    expect(await stored(dry.w, dry.m.id)).toMatchObject({ status: 'ended', llmCalls: 1 });

    // Ended by an overlapping tick right before the reservation: no call, no count.
    const raced = await talking();
    await tick(raced.w, raced.m.id);
    await raced.w.app.endMeeting(raced.m.id, raced.m.key);
    const commit = raced.w.meetings.commit.bind(raced.w.meetings);
    let seen = 0;
    raced.w.meetings.commit = async (meeting, expected, ...rest) => {
      seen += 1;
      if (seen === 2) {
        const now = await stored(raced.w, raced.m.id);
        await commit({ ...now, writeCount: now.writeCount + 1, status: 'ended' }, now.writeCount, []);
      }
      return commit(meeting, expected, ...rest);
    };
    await tick(raced.w, raced.m.id);
    expect(raced.w.summarizer.inputs).toHaveLength(1);
    expect((await stored(raced.w, raced.m.id)).llmCalls).toBe(1);
  });
});

describe('N2: a stream of human ops cannot starve the AI', () => {
  /**
   * The adversary: a key holder who lands an op right before every commit attempt of anyone else, as
   * often as the app lets them. Returns what became of their ops.
   */
  function adversary(w: World, m: Handle) {
    const results: Record<string, number> = {};
    const commit = w.meetings.commit.bind(w.meetings);
    let attacking = false;
    w.meetings.commit = async (...args) => {
      if (!attacking) {
        attacking = true;
        const result = await codeOf(op(w, m, { op: 'set_summary', summary: `spam ${Math.random()}` }, 'Mallory'));
        results[result] = (results[result] ?? 0) + 1;
        attacking = false;
      }
      return commit(...args);
    };
    return {
      results,
      stop: (): void => {
        w.meetings.commit = commit;
      },
    };
  }

  it('lets the AI result and the end of the meeting through, with every call counted once', async () => {
    const w = setup({ summarize: EAGER });
    const m = await pushMeeting(w);
    await w.app.ingestSegments(m.id, m.key, [{ sourceId: 's1', speaker: '', text: 'はい' }]);
    w.clock.advanceMs(5000);
    const { results, stop } = adversary(w, m);
    w.summarizer.enqueue({ ops: [{ op: 'add', kind: 'fact', text: '金曜にリリース' }] });

    await tick(w, m.id);
    stop();

    expect((await w.meetings.listItems(m.id)).map((item) => item.text)).toEqual(['金曜にリリース']);
    expect(await stored(w, m.id)).toMatchObject({ summarizedSeq: 1, llmCalls: 1, aiLockUntil: '' });
    expect(w.log.entries.filter((entry) => entry.level === 'error')).toEqual([]);
    // The adversary did win races, and was then stopped by the rate limit.
    expect(results.ok).toBeGreaterThanOrEqual(20);
    expect(results.rate_limited).toBeGreaterThan(0);

    // While the lease was held, the adversary's writes waited, and were sent away.
    expect(results.busy).toBeGreaterThan(0);

    w.clock.advanceMs(5000);
    await w.app.endMeeting(m.id, m.key);
    const second = adversary(w, m);
    w.summarizer.enqueue({ ops: [] });
    await tick(w, m.id);
    second.stop();

    expect(second.results.ok).toBeGreaterThanOrEqual(19);
    expect(await stored(w, m.id)).toMatchObject({ status: 'ended', llmCalls: 2, aiLockUntil: '' });
    expect(w.summarizer.inputs).toHaveLength(2);
    expect(w.log.entries.filter((entry) => entry.level === 'error')).toEqual([]);
  });

  it('pauses between the attempts of a tick: at most 250 / (limit + 5) ms, jittered down to half', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const commit = w.meetings.commit.bind(w.meetings);
    let lost = 0;
    w.meetings.commit = async (...args) => {
      lost += 1;
      return lost <= 3 ? false : commit(...args);
    };
    const randoms = [0, 0.5, 0.999];
    w.world.random = () => randoms.shift() as number;
    await tick(w, m.id);
    // 10 ms * (0.5 + random / 2), rounded up.
    expect(w.sleeps).toEqual([5, 8, 10]);

    const slow = setup({ maxOpsPerSecond: 1 });
    const m2 = await pushMeeting(slow);
    slow.meetings.commit = async () => false;
    expect(await codeOf(slow.app.tick(m2.id, 0))).toBe('busy');
    // 3 * 1 + 5 attempts, each followed by a pause of 250 / 6 ms at most.
    expect(slow.sleeps).toEqual(Array.from({ length: 8 }, () => 42));
  });

  it('gives a human writer five attempts, without pausing', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    let attempts = 0;
    w.meetings.commit = async () => {
      attempts += 1;
      return false;
    };
    expect(await codeOf(op(w, m, note('a')))).toBe('busy');
    expect(attempts).toBe(5);
    expect(w.sleeps).toEqual([]);
  });

  it('stores the board link of a detected meeting as the system: neither rate limited nor held up by the lease', async () => {
    const w = setup({ maxOpsPerSecond: 1 });
    const create = w.meetings.createMeeting.bind(w.meetings);
    w.meetings.createMeeting = async (meeting, sourceKey) =>
      create({ ...meeting, aiLockUntil: at(60_000), opWindowStart: T0, opWindowCount: 1 }, sourceKey);
    const m = await notionMeeting(w);
    expect(await stored(w, m.id)).toMatchObject({ calloutBlockIds: ['callout-1'], opWindowCount: 1 });
    expect(w.sleeps).toEqual([]);
  });
});

describe('N3: a transcript written after the meeting was deleted does not outlive it', () => {
  function deleteBeforeSegments(w: World, m: Handle): void {
    const putSegments = w.meetings.putSegments.bind(w.meetings);
    w.meetings.putSegments = async (id, segments) => {
      // The deletion slips in between the commit and the write of the segments.
      await w.app.deleteMeeting(m.id, m.key);
      await putSegments(id, segments);
    };
  }

  it('on ingest: the segments are erased again and the caller learns that the meeting is gone', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    deleteBeforeSegments(w, m);
    expect(await codeOf(w.app.ingestSegments(m.id, m.key, [{ sourceId: 's1', speaker: 'A', text: '秘密の話' }]))).toBe('not_found');
    expect(await w.meetings.listSegments(m.id)).toEqual([]);
    expect(await w.meetings.getMeeting(m.id)).toBeUndefined();
  });

  it('on a tick: the segments fetched from Notion are erased again, and the tick fails', async () => {
    const w = setup();
    const m = await notionMeeting(w);
    w.notion.appendTranscript('blk', '秘密の話');
    deleteBeforeSegments(w, m);
    await w.app.tick(m.id, 0);
    expect(await w.meetings.listSegments(m.id)).toEqual([]);
    expect(await w.meetings.listItems(m.id)).toEqual([]);
    expect(w.summarizer.inputs).toEqual([]);
    expect(w.log.entries.filter((entry) => entry.level === 'error')).toMatchObject([{ data: { meetingId: m.id, orgId: 'default' } }]);
  });

  it('leaves the segments of a meeting that is still there alone', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    let deletions = 0;
    const deleteMeeting = w.meetings.deleteMeeting.bind(w.meetings);
    w.meetings.deleteMeeting = async (id) => {
      deletions += 1;
      return deleteMeeting(id);
    };
    expect(await w.app.ingestSegments(m.id, m.key, [{ sourceId: 's1', speaker: 'A', text: 'はい' }])).toEqual({ accepted: 1 });
    expect(await w.meetings.listSegments(m.id)).toHaveLength(1);
    expect(deletions).toBe(0);
  });
});

describe('N6: the replay history is bounded and can be cleared', () => {
  it('stores no event beyond the cap, and tells the clients that the history is incomplete', async () => {
    const w = setup({ maxEventsPerMeeting: 3 });
    const m = await pushMeeting(w);
    await connect(w, m, 'c1');
    await op(w, m, note('a'));
    await op(w, m, note('b'));
    expect((await w.app.getSnapshot(m.id, m.key)).meeting.historyTruncated).toBe(false);
    expect(patchesFor(w, 'c1').map((patch) => patch.meeting)).toEqual([undefined, undefined]);

    await op(w, m, note('c'));
    // The third event is the last one that fits: from now on the history is marked incomplete.
    expect(patchesFor(w, 'c1')[2]).toMatchObject({ revision: 3, items: [{ id: 'i3' }], meeting: { historyTruncated: true } });
    await op(w, m, note('d'));
    await op(w, m, { op: 'set_summary', summary: 'x' });

    expect((await allEvents(w, m)).map((event) => event.revision)).toEqual([1, 2, 3]);
    expect(await stored(w, m.id)).toMatchObject({ revision: 5, eventCount: 3 });
    expect((await w.app.getSnapshot(m.id, m.key)).meeting).toMatchObject({ historyTruncated: true, revision: 5 });
    // Later patches do not repeat what did not change.
    expect(patchesFor(w, 'c1')[3]?.meeting).toBeUndefined();
    expect(await w.meetings.listItems(m.id)).toHaveLength(4);
  });

  it('does not count what stores no event: layout, stamps, bookkeeping', async () => {
    const w = setup({ maxEventsPerMeeting: 2 });
    const m = await pushMeeting(w);
    await op(w, m, note('a'));
    for (let n = 0; n < 5; n += 1) {
      await op(w, m, { op: 'move', id: 'i1', pos: { x: n, y: n } });
      await op(w, m, { op: 'react', id: 'i1', stamp: 'like', on: n % 2 === 0 });
    }
    await op(w, m, { op: 'unpin', id: 'i1' });
    await w.app.ingestSegments(m.id, m.key, [{ sourceId: 's1', speaker: '', text: 'はい' }]);
    expect(await stored(w, m.id)).toMatchObject({ eventCount: 1, revision: 12 });
    expect((await allEvents(w, m)).map((event) => event.revision)).toEqual([1]);
    expect((await w.app.getSnapshot(m.id, m.key)).meeting.historyTruncated).toBe(false);
  });

  /** One tick whose AI result adds `pads.length` fat facts; the n-th one's text is `pads[n]` characters long. */
  async function bigResult(pads: number[]) {
    const w = setup({ summarize: EAGER });
    const m = await pushMeeting(w);
    await connect(w, m, 'c1');
    await w.app.ingestSegments(m.id, m.key, [{ sourceId: 's1', speaker: '', text: 'はい' }]);
    const detail = 'あ'.repeat(2000);
    w.summarizer.enqueue({ ops: pads.map((pad, n) => ({ op: 'add', kind: 'fact', text: `${n + 10}${'x'.repeat(pad)}`, detail: `${n + 10}${detail}`.slice(0, 2000) })) } as AiResult);
    w.log.entries.length = 0;
    await tick(w, m.id);
    const events = await allEvents(w, m);
    return { w, m, events, bytes: Buffer.byteLength(JSON.stringify(events[0] ?? '')) };
  }

  it('does not store an event larger than 300 kB, and marks the history as truncated for good', async () => {
    const { w, m, events } = await bigResult(Array.from({ length: 60 }, () => 1));

    expect(await w.meetings.listItems(m.id)).toHaveLength(60);
    expect(events).toEqual([]);
    expect(await stored(w, m.id)).toMatchObject({ revision: 1, eventCount: 3000 });
    expect(patchesFor(w, 'c1')).toMatchObject([{ revision: 1, items: { length: 60 }, meeting: { historyTruncated: true } }]);
    expect(w.log.entries).toEqual([{ level: 'warn', message: expect.any(String), data: { meetingId: m.id, orgId: 'default', revision: 1 } }]);
    await op(w, m, note('later'));
    expect(await allEvents(w, m)).toEqual([]);
    expect((await w.app.getSnapshot(m.id, m.key)).meeting.historyTruncated).toBe(true);
  });

  it('stores an event of exactly 300 kB, and not one of a byte more', async () => {
    // As many fat facts as stay below the limit, then single characters up to it.
    let count = 40;
    let base = await bigResult(Array.from({ length: count }, () => 1));
    for (;;) {
      const next = await bigResult(Array.from({ length: count + 1 }, () => 1));
      if (next.events.length === 0 || next.bytes > 300_000) break;
      count += 1;
      base = next;
    }
    const missing = 300_000 - base.bytes;
    expect(missing).toBeGreaterThanOrEqual(0);
    expect(missing).toBeLessThan(count * 490);
    const pads = (extra: number): number[] => Array.from({ length: count }, (_, n) => 1 + Math.max(0, Math.min(490, extra - n * 490)));

    const exact = await bigResult(pads(missing));
    expect(exact.bytes).toBe(300_000);
    expect(exact.events).toHaveLength(1);
    expect(await stored(exact.w, exact.m.id)).toMatchObject({ eventCount: 1 });
    expect(exact.w.log.entries).toEqual([]);

    const over = await bigResult(pads(missing + 1));
    expect(over.events).toEqual([]);
    expect(await stored(over.w, over.m.id)).toMatchObject({ eventCount: 3000 });
  });

  it('clears the history for a key holder: the events go, the board stays', async () => {
    const w = setup({ maxEventsPerMeeting: 2 });
    const m = await pushMeeting(w);
    await op(w, m, note('a'));
    await op(w, m, note('b'));
    await op(w, m, note('c'));
    await connect(w, m, 'c1');
    w.clock.advanceMs(60_000);
    w.log.entries.length = 0;

    expect(await codeOf(w.app.clearHistory(m.id, 'wrong-key'))).toBe('not_found');
    expect(await codeOf(w.app.clearHistory(m.id, undefined))).toBe('not_found');
    expect(await allEvents(w, m)).toHaveLength(2);

    expect(await w.app.clearHistory(m.id, m.key)).toEqual({ historyClearedAt: at(60_000) });

    expect(await allEvents(w, m)).toEqual([]);
    expect(await w.meetings.listItems(m.id)).toHaveLength(3);
    expect((await w.app.getSnapshot(m.id, m.key)).meeting).toMatchObject({
      historyTruncated: false,
      historyClearedAt: at(60_000),
      revision: 4,
    });
    expect(patchesFor(w, 'c1')).toMatchObject([
      { revision: 4, items: [], meeting: { historyTruncated: false, historyClearedAt: at(60_000) } },
    ]);
    expect(patchesFor(w, 'c1')[0]?.removed).toBeUndefined();
    expect(w.log.entries).toEqual([{ level: 'info', message: expect.any(String), data: { meetingId: m.id, orgId: 'default' } }]);
    expect((await stored(w, m.id)).eventCount).toBe(0);

    // History is recorded again from here.
    await op(w, m, note('d'));
    expect((await allEvents(w, m)).map((event) => event.revision)).toEqual([5]);
    expect((await stored(w, m.id)).eventCount).toBe(1);
  });

  it('resets the counter before it deletes the rows, so a failed deletion can be repeated', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await op(w, m, note('a'));
    w.meetings.deleteEvents = async () => {
      // The counter is already stored when the rows go.
      expect((await stored(w, m.id)).eventCount).toBe(0);
      throw new Error('database down');
    };
    await expect(w.app.clearHistory(m.id, m.key)).rejects.toThrow('database down');
    expect(await stored(w, m.id)).toMatchObject({ eventCount: 0, historyClearedAt: T0 });
  });
});

describe('N9: frames no client sends cost the connection', () => {
  it('closes a connection the transport reports a violation for, authenticated or not', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await connect(w, m, 'c1');
    await w.app.wsViolation('c1');
    await w.app.wsViolation('stranger');
    expect(w.broadcaster.closed).toEqual(['c1', 'stranger']);
    expect(w.broadcaster.sent).toEqual([]);
  });

  it('closes an authenticated connection that sends an oversized frame', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await connect(w, m, 'c1');
    await w.app.wsMessage('c1', JSON.stringify({ type: 'ping', pad: 'x'.repeat(1024) }));
    expect(w.broadcaster.closed).toEqual(['c1']);
  });

  it('survives a close that fails', async () => {
    const w = setup();
    w.broadcaster.failWith = new Error('gone');
    await w.app.wsViolation('c1');
    expect(w.log.entries).toMatchObject([{ level: 'warn', data: { connectionId: 'c1' } }]);
  });
});

describe('N10: small hardenings', () => {
  it('(a) ignores a webhook event dated more than 10 minutes ahead, without remembering it', async () => {
    const w = setup();
    const { createHmac } = await import('node:crypto');
    const { hashKey } = await import('../core/auth.js');
    await w.config.set('notion.webhookPathHash', hashKey('p'));
    await w.config.set('notion.verificationToken', 'secret_1');
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    const send = async (timestamp: string, id: string) => {
      const body = JSON.stringify({ id, timestamp, type: 'page.content_updated', entity: { id: PAGE, type: 'page' }, data: {} });
      return w.app.handleWebhook('p', body, `sha256=${createHmac('sha256', 'secret_1').update(body).digest('hex')}`);
    };
    const id = 'aaaaaaaa-0000-4000-8000-000000000001';
    expect(await send(at(600_001), id)).toBe('ignore');
    expect(await send('2099-01-01T00:00:00.000Z', id)).toBe('ignore');
    expect(await w.config.get(`whk:${id}`)).toBeUndefined();
    expect(w.scheduler.ticks).toEqual([]);
    // Exactly 10 minutes ahead (clock skew) is still taken.
    expect(await send(at(600_000), id)).toBe('page_changed');
    expect(w.scheduler.ticks).toHaveLength(1);
  });

  it('(b) holds the daily quota of a push token under simultaneous use', async () => {
    const w = setup();
    const { token, id } = await w.app.createPushToken(ADMIN, 'ext');
    const counted: Array<[string, number]> = [];
    const increment = w.config.increment.bind(w.config);
    w.config.increment = async (key, ttl) => {
      counted.push([key, ttl]);
      return increment(key, ttl);
    };
    const results = await Promise.all(Array.from({ length: 30 }, () => codeOf(w.app.createMeetingManually(token, {}))));
    expect(results.filter((code) => code === 'ok')).toHaveLength(20);
    expect(results.filter((code) => code === 'rate_limited')).toHaveLength(10);
    expect(await w.meetings.listLiveMeetingIds()).toHaveLength(20);
    expect(counted[0]).toEqual([`pushcount:${id}:2026-01-01`, 172_800]);
    // A refused use is not a use.
    expect((await w.app.listPushTokens(ADMIN)).tokens).toMatchObject([{ id, lastUsedAt: T0 }]);
    w.clock.advance(3600);
    expect(await codeOf(w.app.createMeetingManually(token, {}))).toBe('rate_limited');
    expect((await w.app.listPushTokens(ADMIN)).tokens).toMatchObject([{ id, lastUsedAt: T0 }]);
  });

  it('(b) shows a token that was never used as such, and forgets the last use with the token', async () => {
    const w = setup();
    const { token, id } = await w.app.createPushToken(ADMIN, 'ext');
    expect((await w.app.listPushTokens(ADMIN)).tokens).toMatchObject([{ id, lastUsedAt: '' }]);
    w.clock.advance(60);
    await w.app.createMeetingManually(token, {});
    expect((await w.app.listPushTokens(ADMIN)).tokens).toMatchObject([{ id, lastUsedAt: at(60_000) }]);
    await w.app.deletePushToken(ADMIN, id);
    expect(await w.config.get(`pushuse:${id}`)).toBeUndefined();
  });

  it('(b) still reads the last use a token recorded before the second audit', async () => {
    const w = setup();
    const { id } = await w.app.createPushToken(ADMIN, 'ext');
    await w.config.set(`pushuse:${id}`, JSON.stringify({ day: '2025-12-31', count: 3, lastUsedAt: '2025-12-31T10:00:00.000Z' }));
    expect((await w.app.listPushTokens(ADMIN)).tokens).toMatchObject([{ id, lastUsedAt: '2025-12-31T10:00:00.000Z' }]);
  });
});
