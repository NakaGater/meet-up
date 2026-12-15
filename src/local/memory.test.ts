import { describe, expect, it } from 'vitest';
import type { BoardItem, BoardPatch, Meeting } from '../core/types.js';
import {
  FakeNotion,
  FixedClock,
  MAX_ITEMS_PER_COMMIT,
  MemoryConfigStore,
  MemoryConnectionRepository,
  MemoryMeetingRepository,
  RecordingBroadcaster,
  RecordingLogger,
  RecordingScheduler,
  ScriptedSummarizer,
  SequentialIds,
  createMemoryWorld,
  silentLogger,
} from './memory.js';
import type { SummarizerInput } from '../core/ports.js';

function meeting(id: string, overrides: Partial<Meeting> = {}): Meeting {
  return {
    id,
    title: 'Weekly',
    status: 'live',
    source: { type: 'push' },
    editKeyHash: 'e',
    viewKeyHash: 'v',
    summary: '',
    summaryLocked: false,
    revision: 0,
    writeCount: 0,
    summarizedSeq: 0,
    lastSeq: 0,
    itemCounter: 0,
    createdAt: 't0',
    updatedAt: 't0',
    lastTranscriptAt: 't0',
    lastSummarizedAt: '',
    endedAt: '',
    tickSeq: 0,
    tickClaimedAt: '',
    endRequested: false,
    summarizeFailures: 0,
    lastSummarizeAttemptAt: '',
    sourceEndedAt: '',
    ...overrides,
  };
}

function item(id: string, order: number, overrides: Partial<BoardItem> = {}): BoardItem {
  return {
    id,
    kind: 'topic',
    text: id,
    detail: '',
    status: 'active',
    owner: '',
    due: '',
    topicId: '',
    origin: 'ai',
    lockedFields: [],
    deleted: false,
    version: 1,
    updatedAt: 't0',
    updatedBy: 'AI',
    order,
    ...overrides,
  };
}

describe('MemoryMeetingRepository', () => {
  it('stores a created meeting and returns it by id', async () => {
    const repo = new MemoryMeetingRepository();
    expect(await repo.createMeeting(meeting('m1'), undefined)).toBe(true);
    expect(await repo.getMeeting('m1')).toEqual(meeting('m1'));
    expect(await repo.getMeeting('other')).toBeUndefined();
  });

  it('binds a source key to exactly one meeting', async () => {
    const repo = new MemoryMeetingRepository();
    expect(await repo.findMeetingIdBySource('notion:b1')).toBeUndefined();
    expect(await repo.createMeeting(meeting('m1'), 'notion:b1')).toBe(true);
    expect(await repo.createMeeting(meeting('m2'), 'notion:b1')).toBe(false);
    expect(await repo.findMeetingIdBySource('notion:b1')).toBe('m1');
    expect(await repo.getMeeting('m2')).toBeUndefined();
    expect(await repo.createMeeting(meeting('m3'), 'notion:b2')).toBe(true);
    expect(await repo.findMeetingIdBySource('notion:b2')).toBe('m3');
  });

  it('allows any number of meetings without a source key', async () => {
    const repo = new MemoryMeetingRepository();
    expect(await repo.createMeeting(meeting('m1'), undefined)).toBe(true);
    expect(await repo.createMeeting(meeting('m2'), undefined)).toBe(true);
    expect(await repo.getMeeting('m2')).toEqual(meeting('m2'));
  });

  it('refuses to create the same meeting id twice and leaves the source key unbound', async () => {
    const repo = new MemoryMeetingRepository();
    await repo.createMeeting(meeting('m1'), undefined);
    await expect(repo.createMeeting(meeting('m1', { title: 'again' }), 'notion:b9')).rejects.toThrow('meeting m1 already exists');
    expect((await repo.getMeeting('m1'))?.title).toBe('Weekly');
    expect(await repo.findMeetingIdBySource('notion:b9')).toBeUndefined();
  });

  it('commits the meeting and its items when the write count matches', async () => {
    const repo = new MemoryMeetingRepository();
    await repo.createMeeting(meeting('m1'), undefined);
    const next = meeting('m1', { writeCount: 1, revision: 1, summary: 's' });
    expect(await repo.commit(next, 0, [item('i2', 2), item('i1', 1)])).toBe(true);
    expect(await repo.getMeeting('m1')).toEqual(next);
    expect((await repo.listItems('m1')).map((i) => i.id)).toEqual(['i1', 'i2']);
  });

  it('replaces an item that is committed again and keeps the others', async () => {
    const repo = new MemoryMeetingRepository();
    await repo.createMeeting(meeting('m1'), undefined);
    await repo.commit(meeting('m1', { writeCount: 1 }), 0, [item('i1', 1), item('i2', 2)]);
    await repo.commit(meeting('m1', { writeCount: 2 }), 1, [item('i1', 1, { text: 'changed', version: 2 })]);
    expect(await repo.listItems('m1')).toEqual([item('i1', 1, { text: 'changed', version: 2 }), item('i2', 2)]);
  });

  it('rejects a commit based on a stale write count and writes nothing', async () => {
    const repo = new MemoryMeetingRepository();
    await repo.createMeeting(meeting('m1'), undefined);
    await repo.commit(meeting('m1', { writeCount: 1 }), 0, []);
    expect(await repo.commit(meeting('m1', { writeCount: 1, summary: 'lost' }), 0, [item('i1', 1)])).toBe(false);
    expect(await repo.getMeeting('m1')).toEqual(meeting('m1', { writeCount: 1 }));
    expect(await repo.listItems('m1')).toEqual([]);
  });

  it('rejects a commit for a meeting that does not exist', async () => {
    const repo = new MemoryMeetingRepository();
    expect(await repo.commit(meeting('ghost', { writeCount: 1 }), 0, [])).toBe(false);
    expect(await repo.getMeeting('ghost')).toBeUndefined();
  });

  it('accepts at most 90 items per commit', async () => {
    const repo = new MemoryMeetingRepository();
    await repo.createMeeting(meeting('m1'), undefined);
    const items = Array.from({ length: MAX_ITEMS_PER_COMMIT + 1 }, (_, n) => item(`i${n}`, n));
    await expect(repo.commit(meeting('m1', { writeCount: 1 }), 0, items)).rejects.toThrow('at most 90 items per commit');
    expect(await repo.getMeeting('m1')).toEqual(meeting('m1'));
    expect(await repo.commit(meeting('m1', { writeCount: 1 }), 0, items.slice(1))).toBe(true);
    expect(await repo.listItems('m1')).toHaveLength(90);
  });

  it('lists a meeting as live from its creation until the commit that ends it', async () => {
    const repo = new MemoryMeetingRepository();
    expect(await repo.listLiveMeetingIds()).toEqual([]);
    await repo.createMeeting(meeting('m1'), undefined);
    await repo.createMeeting(meeting('m2'), 'notion:b2');
    expect(await repo.listLiveMeetingIds()).toEqual(['m1', 'm2']);
    await repo.commit(meeting('m1', { writeCount: 1, title: 'still live' }), 0, []);
    expect(await repo.listLiveMeetingIds()).toEqual(['m1', 'm2']);
    await repo.commit(meeting('m1', { writeCount: 2, status: 'ended' }), 1, []);
    expect(await repo.listLiveMeetingIds()).toEqual(['m2']);
  });

  it('keeps items and segments of different meetings apart', async () => {
    const repo = new MemoryMeetingRepository();
    await repo.createMeeting(meeting('m1'), undefined);
    await repo.createMeeting(meeting('m2'), undefined);
    await repo.commit(meeting('m1', { writeCount: 1 }), 0, [item('i1', 1)]);
    await repo.putSegments('m1', [{ seq: 1, sourceId: 'a', speaker: '', text: 'hello' }]);
    expect(await repo.listItems('m2')).toEqual([]);
    expect(await repo.listSegments('m2')).toEqual([]);
  });

  it('lists segments by seq and overwrites a segment stored under the same seq', async () => {
    const repo = new MemoryMeetingRepository();
    await repo.putSegments('m1', [
      { seq: 2, sourceId: 'b', speaker: '', text: 'two' },
      { seq: 1, sourceId: 'a', speaker: 'Ann', text: 'one' },
    ]);
    await repo.putSegments('m1', [{ seq: 2, sourceId: 'c', speaker: '', text: 'two again' }]);
    expect(await repo.listSegments('m1')).toEqual([
      { seq: 1, sourceId: 'a', speaker: 'Ann', text: 'one' },
      { seq: 2, sourceId: 'c', speaker: '', text: 'two again' },
    ]);
  });

  it('never shares object identity with its callers', async () => {
    const repo = new MemoryMeetingRepository();
    const created = meeting('m1');
    await repo.createMeeting(created, undefined);
    created.title = 'mutated after create';
    const committed = meeting('m1', { writeCount: 1 });
    const committedItem = item('i1', 1);
    const segment = { seq: 1, sourceId: 'a', speaker: '', text: 'hello' };
    await repo.commit(committed, 0, [committedItem]);
    await repo.putSegments('m1', [segment]);
    committed.title = 'mutated after commit';
    committedItem.text = 'mutated';
    segment.text = 'mutated';
    (await repo.getMeeting('m1'))!.title = 'mutated read';
    (await repo.listItems('m1'))[0]!.text = 'mutated read';
    (await repo.listSegments('m1'))[0]!.text = 'mutated read';

    expect((await repo.getMeeting('m1'))?.title).toBe('Weekly');
    expect((await repo.listItems('m1'))[0]?.text).toBe('i1');
    expect((await repo.listSegments('m1'))[0]?.text).toBe('hello');
  });
});

describe('MemoryConnectionRepository', () => {
  it('lists the connections of a meeting until they are removed', async () => {
    const repo = new MemoryConnectionRepository();
    await repo.addConnection('m1', 'c1');
    await repo.addConnection('m1', 'c2');
    await repo.addConnection('m2', 'c3');
    expect(await repo.listConnections('m1')).toEqual(['c1', 'c2']);
    expect(await repo.listConnections('m2')).toEqual(['c3']);
    await repo.removeConnection('c1');
    await repo.removeConnection('never-existed');
    expect(await repo.listConnections('m1')).toEqual(['c2']);
    expect(await repo.listConnections('nobody')).toEqual([]);
  });
});

describe('RecordingBroadcaster', () => {
  const patch = (revision: number): BoardPatch => ({ type: 'patch', meetingId: 'm1', revision, items: [] });

  it('records delivered messages per connection', async () => {
    const broadcaster = new RecordingBroadcaster();
    const first = patch(1);
    expect(await broadcaster.send('c1', first)).toBe(true);
    expect(await broadcaster.send('c2', patch(2))).toBe(true);
    first.revision = 99;
    expect(broadcaster.sent).toEqual([
      { connectionId: 'c1', message: patch(1) },
      { connectionId: 'c2', message: patch(2) },
    ]);
    expect(broadcaster.messagesFor('c2')).toEqual([patch(2)]);
    expect(broadcaster.messagesFor('c3')).toEqual([]);
  });

  it('reports gone connections without recording anything', async () => {
    const broadcaster = new RecordingBroadcaster();
    broadcaster.gone.add('c1');
    expect(await broadcaster.send('c1', patch(1))).toBe(false);
    expect(broadcaster.sent).toEqual([]);
  });

  it('rejects with the injected failure', async () => {
    const broadcaster = new RecordingBroadcaster();
    broadcaster.failWith = new Error('socket exploded');
    await expect(broadcaster.send('c1', patch(1))).rejects.toThrow('socket exploded');
    expect(broadcaster.sent).toEqual([]);
  });
});

describe('RecordingScheduler', () => {
  it('records ticks and hands them over once when drained', async () => {
    const scheduler = new RecordingScheduler();
    await scheduler.scheduleTick('m1', 0, 0);
    await scheduler.scheduleTick('m2', 15, 4);
    expect(scheduler.ticks).toEqual([
      { meetingId: 'm1', delaySeconds: 0, seq: 0 },
      { meetingId: 'm2', delaySeconds: 15, seq: 4 },
    ]);
    expect(scheduler.drain()).toEqual([
      { meetingId: 'm1', delaySeconds: 0, seq: 0 },
      { meetingId: 'm2', delaySeconds: 15, seq: 4 },
    ]);
    expect(scheduler.ticks).toEqual([]);
    expect(scheduler.drain()).toEqual([]);
  });

  it('rejects with the injected failure', async () => {
    const scheduler = new RecordingScheduler();
    scheduler.failWith = new Error('queue down');
    await expect(scheduler.scheduleTick('m1', 0, 0)).rejects.toThrow('queue down');
    expect(scheduler.ticks).toEqual([]);
  });
});

describe('FakeNotion', () => {
  it('finds the meeting blocks of a page with sensible defaults', async () => {
    const notion = new FakeNotion();
    notion.addMeetingBlock({ pageId: 'p1', blockId: 'b1' });
    notion.addMeetingBlock({ pageId: 'p1', blockId: 'b2', title: 'Kickoff', state: 'ended', lastActivityAt: 't5', transcriptBlockId: 'tr' });
    notion.addMeetingBlock({ pageId: 'p2', blockId: 'b3' });
    expect(await notion.findMeetingBlocks('p1')).toEqual([
      { pageId: 'p1', blockId: 'b1', parentId: 'p1', title: '', state: 'in_progress', transcriptBlockId: 'b1-transcript', lastActivityAt: '' },
      { pageId: 'p1', blockId: 'b2', parentId: 'p1', title: 'Kickoff', state: 'ended', transcriptBlockId: 'tr', lastActivityAt: 't5' },
    ]);
    expect(await notion.findMeetingBlocks('nothing-here')).toEqual([]);
  });

  it('finds a nested block only when hinted, and a full-page note as the page itself', async () => {
    const notion = new FakeNotion();
    notion.addMeetingBlock({ pageId: 'p1', blockId: 'top' });
    notion.addMeetingBlock({ pageId: 'p1', blockId: 'nested', parentId: 'column-1' });
    notion.addMeetingBlock({ pageId: 'p2', blockId: 'elsewhere', parentId: 'column-2' });
    notion.addMeetingBlock({ pageId: 'p3', blockId: 'p3', parentId: 'folder' });
    const ids = async (pageId: string, hints?: string[]): Promise<string[]> =>
      (await notion.findMeetingBlocks(pageId, hints)).map((block) => block.blockId);
    expect(await ids('p1')).toEqual(['top']);
    expect(await ids('p1', ['unknown'])).toEqual(['top']);
    expect(await ids('p1', ['nested', 'elsewhere', 'top'])).toEqual(['top', 'nested']);
    expect(await ids('p3')).toEqual(['p3']);
    expect((await notion.findMeetingBlocks('p3'))[0]).toMatchObject({ pageId: 'p3', parentId: 'folder' });
  });

  it('lists the most recently active blocks first, up to the limit', async () => {
    const notion = new FakeNotion();
    notion.addMeetingBlock({ pageId: 'p1', blockId: 'old', lastActivityAt: '2026-01-01T00:00:00Z' });
    notion.addMeetingBlock({ pageId: 'p2', blockId: 'new', lastActivityAt: '2026-01-03T00:00:00Z' });
    notion.addMeetingBlock({ pageId: 'p3', blockId: 'mid', lastActivityAt: '2026-01-02T00:00:00Z' });
    expect((await notion.listRecentMeetingBlocks(10)).map((b) => b.blockId)).toEqual(['new', 'mid', 'old']);
    expect((await notion.listRecentMeetingBlocks(2)).map((b) => b.blockId)).toEqual(['new', 'mid']);
  });

  it('serves a transcript that grows and gets refined', async () => {
    const notion = new FakeNotion();
    notion.addMeetingBlock({ pageId: 'p1', blockId: 'b1', title: 'Weekly' });
    expect(await notion.fetchTranscript('b1')).toEqual({ state: 'in_progress', title: 'Weekly', segments: [] });
    const first = notion.appendTranscript('b1', 'hello');
    const second = notion.appendTranscript('b1', 'world', 'Ann');
    notion.editTranscript('b1', first, 'hello!');
    notion.editTranscript('b1', second, 'world!');
    expect([first, second]).toEqual(['b1-s1', 'b1-s2']);
    expect(await notion.fetchTranscript('b1')).toEqual({
      state: 'in_progress',
      title: 'Weekly',
      segments: [
        { sourceId: 'b1-s1', speaker: '', text: 'hello!' },
        { sourceId: 'b1-s2', speaker: 'Ann', text: 'world!' },
      ],
    });
  });

  it('reflects block updates in what it serves', async () => {
    const notion = new FakeNotion();
    notion.addMeetingBlock({ pageId: 'p1', blockId: 'b1', state: 'not_started' });
    expect((await notion.fetchTranscript('b1')).state).toBe('in_progress');
    notion.updateBlock('b1', { state: 'ended', title: 'Done' });
    expect(await notion.fetchTranscript('b1')).toEqual({ state: 'ended', title: 'Done', segments: [] });
    expect((await notion.findMeetingBlocks('p1'))[0]).toMatchObject({ state: 'ended', title: 'Done' });
  });

  it('hands out copies, so callers cannot change the workspace', async () => {
    const notion = new FakeNotion();
    notion.addMeetingBlock({ pageId: 'p1', blockId: 'b1', title: 'Weekly' });
    notion.appendTranscript('b1', 'hello');
    (await notion.findMeetingBlocks('p1'))[0]!.title = 'x';
    (await notion.listRecentMeetingBlocks(1))[0]!.title = 'x';
    (await notion.fetchTranscript('b1')).segments[0]!.text = 'x';
    expect((await notion.findMeetingBlocks('p1'))[0]?.title).toBe('Weekly');
    expect((await notion.fetchTranscript('b1')).segments[0]?.text).toBe('hello');
  });

  it('rejects operations on unknown blocks and segments', async () => {
    const notion = new FakeNotion();
    notion.addMeetingBlock({ pageId: 'p1', blockId: 'b1' });
    await expect(notion.fetchTranscript('nope')).rejects.toThrow('unknown meeting block nope');
    expect(() => notion.appendTranscript('nope', 'x')).toThrow('unknown meeting block nope');
    expect(() => notion.updateBlock('nope', {})).toThrow('unknown meeting block nope');
    expect(() => notion.editTranscript('b1', 'b1-s7', 'x')).toThrow('unknown transcript segment b1-s7');
  });

  it('records posted board links', async () => {
    const notion = new FakeNotion();
    notion.addMeetingBlock({ pageId: 'p1', blockId: 'b1', parentId: 'column-1' });
    const links = { editUrl: 'https://board/#/m/1/k', viewUrl: 'https://board/#/m/1/v' };
    await notion.postBoardLink('column-1', 'b1', links);
    await notion.postBoardLink('p9', 'unknown-block', { editUrl: 'e', viewUrl: 'v' });
    expect(notion.boardLinks).toEqual([
      { pageId: 'p1', parentId: 'column-1', blockId: 'b1', editUrl: 'https://board/#/m/1/k', viewUrl: 'https://board/#/m/1/v' },
      { pageId: '', parentId: 'p9', blockId: 'unknown-block', editUrl: 'e', viewUrl: 'v' },
    ]);
    await expect(notion.postBoardLink('', 'b1', links)).rejects.toThrow('cannot post a board link without a parent');
    expect(notion.boardLinks).toHaveLength(2);
  });

  it('fails the scripted method until the failure is cleared', async () => {
    const notion = new FakeNotion();
    notion.addMeetingBlock({ pageId: 'p1', blockId: 'b1' });
    notion.failures.listRecentMeetingBlocks = new Error('list down');
    notion.failures.findMeetingBlocks = new Error('find down');
    notion.failures.fetchTranscript = new Error('fetch down');
    notion.failures.postBoardLink = new Error('post down');
    await expect(notion.listRecentMeetingBlocks(5)).rejects.toThrow('list down');
    await expect(notion.findMeetingBlocks('p1')).rejects.toThrow('find down');
    await expect(notion.fetchTranscript('b1')).rejects.toThrow('fetch down');
    await expect(notion.postBoardLink('p1', 'b1', { editUrl: 'e', viewUrl: 'v' })).rejects.toThrow('post down');
    expect(notion.boardLinks).toEqual([]);
    delete notion.failures.fetchTranscript;
    expect((await notion.fetchTranscript('b1')).state).toBe('in_progress');
  });
});

describe('ScriptedSummarizer', () => {
  const input = (title: string): SummarizerInput => ({
    meetingTitle: title,
    summary: '',
    items: [],
    contextSegments: [],
    newSegments: [],
    final: false,
  });

  it('answers with an empty result by default and records its inputs', async () => {
    const summarizer = new ScriptedSummarizer();
    const given = input('A');
    expect(await summarizer.summarize(given)).toEqual({ ops: [] });
    given.meetingTitle = 'mutated';
    expect(summarizer.inputs).toEqual([input('A')]);
  });

  it('plays queued results, errors and functions in order, then falls back', async () => {
    const summarizer = new ScriptedSummarizer();
    const scripted = { summary: 'first', ops: [] };
    const chained = summarizer.enqueue(scripted, new Error('model overloaded'), (i) => ({ summary: `about ${i.meetingTitle}`, ops: [] }));
    expect(chained).toBe(summarizer);
    summarizer.fallback = { summary: 'fallback', ops: [] };

    const first = await summarizer.summarize(input('A'));
    expect(first).toEqual({ summary: 'first', ops: [] });
    expect(first).not.toBe(scripted);
    await expect(summarizer.summarize(input('B'))).rejects.toThrow('model overloaded');
    expect(await summarizer.summarize(input('C'))).toEqual({ summary: 'about C', ops: [] });
    expect(await summarizer.summarize(input('D'))).toEqual({ summary: 'fallback', ops: [] });
    expect(summarizer.inputs.map((i) => i.meetingTitle)).toEqual(['A', 'B', 'C', 'D']);
  });

  it('awaits asynchronous step functions and supports a failing fallback', async () => {
    const summarizer = new ScriptedSummarizer();
    summarizer.enqueue(async () => ({ summary: 'async', ops: [] }));
    expect(await summarizer.summarize(input('A'))).toEqual({ summary: 'async', ops: [] });
    summarizer.fallback = new Error('always down');
    await expect(summarizer.summarize(input('B'))).rejects.toThrow('always down');
  });
});

describe('MemoryConfigStore', () => {
  it('keeps the first value written for a key', async () => {
    const store = new MemoryConfigStore();
    expect(await store.get('k')).toBeUndefined();
    expect(await store.setIfAbsent('k', 'one')).toBe(true);
    expect(await store.setIfAbsent('k', 'two')).toBe(false);
    expect(await store.get('k')).toBe('one');
    expect(await store.get('other')).toBeUndefined();
  });

  it('forgets a deleted value, so that the key can be set again', async () => {
    const store = new MemoryConfigStore();
    await store.setIfAbsent('k', 'one');
    await store.setIfAbsent('keep', 'kept');
    await store.delete('k');
    await store.delete('never-set');
    expect(await store.get('k')).toBeUndefined();
    expect(await store.get('keep')).toBe('kept');
    expect(await store.setIfAbsent('k', 'two')).toBe(true);
    expect(await store.get('k')).toBe('two');
  });
});

describe('FixedClock', () => {
  it('stands still until advanced', () => {
    const clock = new FixedClock('2026-03-01T10:00:00.000Z');
    expect(clock.now()).toBe('2026-03-01T10:00:00.000Z');
    clock.advance(90);
    expect(clock.now()).toBe('2026-03-01T10:01:30.000Z');
    expect(clock.now()).toBe('2026-03-01T10:01:30.000Z');
  });

  it('starts at a fixed default time', () => {
    expect(new FixedClock().now()).toBe('2026-01-01T00:00:00.000Z');
  });
});

describe('SequentialIds', () => {
  it('hands out predictable, distinct ids', () => {
    const ids = new SequentialIds();
    expect([ids.randomId(), ids.randomId(), ids.randomId()]).toEqual(['id-1', 'id-2', 'id-3']);
    expect(new SequentialIds('key').randomId()).toBe('key1');
  });
});

describe('loggers', () => {
  it('records entries with their level', () => {
    const log = new RecordingLogger();
    log.info('started', { a: 1 });
    log.warn('careful');
    log.error('broken', { cause: 'x' });
    expect(log.entries).toEqual([
      { level: 'info', message: 'started', data: { a: 1 } },
      { level: 'warn', message: 'careful', data: undefined },
      { level: 'error', message: 'broken', data: { cause: 'x' } },
    ]);
  });

  it('offers a logger that swallows everything', () => {
    expect(silentLogger.info('a')).toBeUndefined();
    expect(silentLogger.warn('b', { x: 1 })).toBeUndefined();
    expect(silentLogger.error('c')).toBeUndefined();
  });
});

describe('createMemoryWorld', () => {
  it('builds independent worlds with one instance of every port', async () => {
    const a = createMemoryWorld();
    const b = createMemoryWorld();
    await a.config.setIfAbsent('k', 'v');
    expect(await b.config.get('k')).toBeUndefined();
    expect(a.meetings).toBeInstanceOf(MemoryMeetingRepository);
    expect(a.connections).toBeInstanceOf(MemoryConnectionRepository);
    expect(a.broadcaster).toBeInstanceOf(RecordingBroadcaster);
    expect(a.scheduler).toBeInstanceOf(RecordingScheduler);
    expect(a.notion).toBeInstanceOf(FakeNotion);
    expect(a.summarizer).toBeInstanceOf(ScriptedSummarizer);
    expect(a.clock.now()).toBe('2026-01-01T00:00:00.000Z');
    expect(a.ids.randomId()).toBe('id-1');
    expect(a.log.entries).toEqual([]);
  });
});
