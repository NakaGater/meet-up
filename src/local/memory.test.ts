import { describe, expect, it, vi } from 'vitest';
import { card, meeting as fixtureMeeting } from '../core/fixture.test.helper.js';
import type { Connection, SummarizerInput } from '../core/ports.js';
import type { BoardEvent, BoardItem, BoardPatch, Meeting } from '../core/types.js';
import {
  FakeNotion,
  FixedClock,
  MAX_ITEMS_PER_COMMIT,
  MemoryConfigStore,
  MemoryConnectionRepository,
  MemoryMeetingRepository,
  MemoryOrgTokenStore,
  MemoryWorkspaces,
  RecordingBroadcaster,
  RecordingLogger,
  RecordingScheduler,
  ScriptedSummarizer,
  SequentialIds,
  createMemoryWorld,
  memoryOrgConnections,
  silentLogger,
} from './memory.js';
import { InvalidOrgIdError } from '../core/org.js';

/** The user of an org whose connection is meant, where a test is not about users. */
const U = 'user-1';

function meeting(id: string, overrides: Partial<Meeting> = {}): Meeting {
  return { ...fixtureMeeting, id, title: 'Weekly', status: 'live', source: { type: 'push' }, revision: 0, writeCount: 0, ...overrides };
}

function item(id: string, order: number, overrides: Partial<BoardItem> = {}): BoardItem {
  return card({ id, order, ...overrides });
}

function event(revision: number, overrides: Partial<BoardEvent> = {}): BoardEvent {
  return { revision, at: 't0', by: 'AI', items: [], ...overrides };
}

const connection = (connectionId: string, meetingId: string): Connection => ({ connectionId, meetingId, peer: `peer-${connectionId}`, name: connectionId });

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
    await expect(repo.commit(meeting('m1', { writeCount: 1 }), 0, items)).rejects.toThrow(/90/);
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

describe('MemoryMeetingRepository: events', () => {
  it('stores the event of a commit and lists events by revision', async () => {
    const repo = new MemoryMeetingRepository();
    await repo.createMeeting(meeting('m1'), undefined);
    expect(await repo.listEvents('m1', 0, 10)).toEqual([]);
    await repo.commit(meeting('m1', { writeCount: 1 }), 0, []);
    await repo.commit(meeting('m1', { writeCount: 2, revision: 2 }), 1, [item('i2', 2)], event(2, { items: [item('i2', 2)] }));
    await repo.commit(meeting('m1', { writeCount: 3, revision: 1 }), 2, [], event(1, { by: 'Ann', meeting: { summary: 's' } }));
    await repo.commit(meeting('m1', { writeCount: 4, revision: 3 }), 3, [], event(3));
    expect(await repo.listEvents('m1', 0, 10)).toEqual([
      event(1, { by: 'Ann', meeting: { summary: 's' } }),
      event(2, { items: [item('i2', 2)] }),
      event(3),
    ]);
    expect(await repo.listEvents('other', 0, 10)).toEqual([]);
  });

  it('lists the events after a revision, up to the limit', async () => {
    const repo = new MemoryMeetingRepository();
    await repo.createMeeting(meeting('m1'), undefined);
    for (let revision = 1; revision <= 5; revision += 1) {
      await repo.commit(meeting('m1', { writeCount: revision, revision }), revision - 1, [], event(revision));
    }
    const revisions = async (after: number, limit: number): Promise<number[]> => (await repo.listEvents('m1', after, limit)).map((e) => e.revision);
    expect(await revisions(0, 2)).toEqual([1, 2]);
    expect(await revisions(2, 2)).toEqual([3, 4]);
    expect(await revisions(4, 2)).toEqual([5]);
    expect(await revisions(5, 2)).toEqual([]);
    expect(await revisions(3, 0)).toEqual([]);
  });

  it('stores no event for a rejected commit', async () => {
    const repo = new MemoryMeetingRepository();
    await repo.createMeeting(meeting('m1'), undefined);
    expect(await repo.commit(meeting('m1', { writeCount: 5 }), 4, [], event(1))).toBe(false);
    expect(await repo.listEvents('m1', 0, 10)).toEqual([]);
  });

  it('never shares an event with its callers', async () => {
    const repo = new MemoryMeetingRepository();
    await repo.createMeeting(meeting('m1'), undefined);
    const stored = event(1);
    await repo.commit(meeting('m1', { writeCount: 1 }), 0, [], stored);
    stored.by = 'mutated';
    (await repo.listEvents('m1', 0, 1))[0]!.by = 'mutated read';
    expect((await repo.listEvents('m1', 0, 1))[0]?.by).toBe('AI');
  });
});

describe('MemoryMeetingRepository: deleteMeeting', () => {
  async function filled(): Promise<{ repo: MemoryMeetingRepository; connections: MemoryConnectionRepository }> {
    const connections = new MemoryConnectionRepository();
    const repo = new MemoryMeetingRepository(connections);
    for (const id of ['m1', 'm2']) {
      await repo.createMeeting(meeting(id), `notion:block-of-${id}`);
      await repo.commit(meeting(id, { writeCount: 1, revision: 1 }), 0, [item('i1', 1)], event(1));
      await repo.putSegments(id, [{ seq: 1, sourceId: 'a', speaker: '', text: 'hello' }]);
      await connections.addConnection(connection(`c-${id}`, id));
    }
    return { repo, connections };
  }

  it('removes everything stored for the meeting, and nothing else', async () => {
    const { repo, connections } = await filled();
    await repo.deleteMeeting('m1');

    expect(await repo.getMeeting('m1')).toBeUndefined();
    expect(await repo.listItems('m1')).toEqual([]);
    expect(await repo.listSegments('m1')).toEqual([]);
    expect(await repo.listEvents('m1', 0, 10)).toEqual([]);
    expect(await repo.findMeetingIdBySource('notion:block-of-m1')).toBeUndefined();
    expect(await repo.listLiveMeetingIds()).toEqual(['m2']);
    expect(await connections.listConnections('m1')).toEqual([]);
    expect(await connections.getConnection('c-m1')).toBeUndefined();

    expect(await repo.getMeeting('m2')).toBeDefined();
    expect(await repo.listItems('m2')).toHaveLength(1);
    expect(await repo.listSegments('m2')).toHaveLength(1);
    expect(await repo.listEvents('m2', 0, 10)).toHaveLength(1);
    expect(await repo.findMeetingIdBySource('notion:block-of-m2')).toBe('m2');
    expect(await connections.listConnections('m2')).toEqual([connection('c-m2', 'm2')]);
  });

  it('is idempotent, and frees the id and the source for a new meeting', async () => {
    const { repo } = await filled();
    await repo.deleteMeeting('m1');
    await repo.deleteMeeting('m1');
    await repo.deleteMeeting('never-existed');
    expect(await repo.commit(meeting('m1', { writeCount: 2 }), 1, [item('i9', 9)], event(2))).toBe(false);
    expect(await repo.listItems('m1')).toEqual([]);
    expect(await repo.listEvents('m1', 0, 10)).toEqual([]);
    expect(await repo.createMeeting(meeting('m1'), 'notion:block-of-m1')).toBe(true);
    expect(await repo.listItems('m1')).toEqual([]);
  });

  describe('interrupted deletion (third audit)', () => {
    async function large() {
      const { repo, connections } = await filled();
      const m = meeting('m1', { writeCount: 2 });
      expect(await repo.commit(m, 1, [item('i2', 2), item('i3', 3)], event(2))).toBe(true);
      await repo.putSegments('m1', [
        { seq: 2, sourceId: 'b', speaker: '', text: 'b' },
        { seq: 3, sourceId: 'c', speaker: '', text: 'c' },
      ]);
      return { repo, connections };
    }
    const left = async (repo: MemoryMeetingRepository): Promise<number[]> => [
      (await repo.listItems('m1')).length,
      (await repo.listEvents('m1', 0, 10)).length,
      (await repo.listSegments('m1')).length,
    ];

    it('takes the meeting, its source binding and its connections away at once, and at most `maxRows` of the other rows per call', async () => {
      const { repo, connections } = await large();
      expect(await left(repo)).toEqual([3, 2, 3]);
      expect(await repo.deleteMeeting('m1', 4)).toBe(false);
      expect(await repo.getMeeting('m1')).toBeUndefined();
      expect(await repo.findMeetingIdBySource('notion:block-of-m1')).toBeUndefined();
      expect(await connections.listConnections('m1')).toEqual([]);
      expect(await repo.listLiveMeetingIds()).toEqual(['m2']);
      expect(await left(repo)).toEqual([0, 1, 3]);
      expect(await repo.listPendingDeletions()).toEqual([{ meetingId: 'm1', orgId: 'default' }]);
      // No commit gets through to a meeting that is being deleted.
      expect(await repo.commit(meeting('m1', { writeCount: 3 }), 2, [item('i9', 9)])).toBe(false);

      expect(await repo.deleteMeeting('m1', 3)).toBe(false);
      expect(await left(repo)).toEqual([0, 0, 1]);
      expect(await repo.listPendingDeletions()).toEqual([{ meetingId: 'm1', orgId: 'default' }]);
      expect(await repo.deleteMeeting('m1', 3)).toBe(true);
      expect(await left(repo)).toEqual([0, 0, 0]);
      expect(await repo.listPendingDeletions()).toEqual([]);
      expect(await repo.listItems('m2')).toHaveLength(1);
    });

    it('finishes in one call when the allowance covers every row exactly, or none is given', async () => {
      const first = await large();
      expect(await first.repo.deleteMeeting('m1', 8)).toBe(true);
      expect(await left(first.repo)).toEqual([0, 0, 0]);
      const second = await large();
      expect(await second.repo.deleteMeeting('m1')).toBe(true);
      expect(await left(second.repo)).toEqual([0, 0, 0]);
      expect(await second.repo.listPendingDeletions()).toEqual([]);
    });

    it('removes nothing but the record with an allowance of 0, and notes every unfinished deletion', async () => {
      const { repo } = await large();
      expect(await repo.deleteMeeting('m1', 0)).toBe(false);
      expect(await left(repo)).toEqual([3, 2, 3]);
      expect(await repo.deleteMeeting('m2', 1)).toBe(false);
      expect(await repo.listPendingDeletions()).toEqual([{ meetingId: 'm1', orgId: 'default' }, { meetingId: 'm2', orgId: 'default' }]);
    });
  });

  describe('frame budget (third audit, R1)', () => {
    it('counts the frames of a registered connection per window and hands the connection back', async () => {
      const connections = new MemoryConnectionRepository();
      await connections.addConnection(connection('c1', 'm1'));
      await connections.addConnection(connection('c2', 'm1'));
      expect(await connections.countFrame('c1', 1000, 1)).toEqual({ connection: connection('c1', 'm1'), frames: 1 });
      expect(await connections.countFrame('c1', 1000, 2)).toEqual({ connection: connection('c1', 'm1'), frames: 3 });
      expect((await connections.countFrame('c2', 1000, 1))?.frames).toBe(1);
      // Another window starts again, whichever way the clock went.
      expect((await connections.countFrame('c1', 2000, 2))?.frames).toBe(2);
      expect((await connections.countFrame('c1', 1000, 1))?.frames).toBe(1);
    });

    it('knows nothing of a connection that is not registered, and forgets the count of a removed one', async () => {
      const connections = new MemoryConnectionRepository();
      expect(await connections.countFrame('c1', 1000, 1)).toBeUndefined();
      await connections.addConnection(connection('c1', 'm1'));
      expect((await connections.countFrame('c1', 1000, 5))?.frames).toBe(5);
      await connections.removeConnection('c1');
      expect(await connections.countFrame('c1', 1000, 1)).toBeUndefined();
      await connections.addConnection(connection('c1', 'm1'));
      expect((await connections.countFrame('c1', 1000, 1))?.frames).toBe(1);
    });

    it('never shares the connection with its callers', async () => {
      const connections = new MemoryConnectionRepository();
      await connections.addConnection(connection('c1', 'm1'));
      const counted = await connections.countFrame('c1', 1000, 1);
      (counted as { connection: { name: string } }).connection.name = 'changed';
      expect(await connections.getConnection('c1')).toEqual(connection('c1', 'm1'));
    });
  });

  it('works without a connection repository attached', async () => {
    const repo = new MemoryMeetingRepository();
    await repo.createMeeting(meeting('m1'), undefined);
    await repo.deleteMeeting('m1');
    expect(await repo.getMeeting('m1')).toBeUndefined();
  });

});

describe('MemoryConnectionRepository', () => {
  it('counts every call as one operation, so that tests can state how many round trips something costs', async () => {
    const repo = new MemoryConnectionRepository();
    const calls: Array<() => Promise<unknown>> = [
      () => repo.addConnection(connection('c1', 'm1')),
      () => repo.getConnection('c1'),
      () => repo.listConnections('m1'),
      () => repo.countUnauthenticated('u1'),
      () => repo.countFrame('c1', 1000, 1),
      () => repo.removeConnection('c1'),
    ];
    expect(repo.operations).toBe(0);
    for (const [done, call] of calls.entries()) {
      await call();
      expect(repo.operations).toBe(done + 1);
    }
  });

  it('lists the connections of a meeting until they are removed', async () => {
    const repo = new MemoryConnectionRepository();
    await repo.addConnection(connection('c1', 'm1'));
    await repo.addConnection(connection('c2', 'm1'));
    await repo.addConnection(connection('c3', 'm2'));
    expect(await repo.listConnections('m1')).toEqual([connection('c1', 'm1'), connection('c2', 'm1')]);
    expect(await repo.listConnections('m2')).toEqual([connection('c3', 'm2')]);
    expect(await repo.removeConnection('c1')).toEqual(connection('c1', 'm1'));
    expect(await repo.removeConnection('c1')).toBeUndefined();
    expect(await repo.removeConnection('never-existed')).toBeUndefined();
    expect(await repo.listConnections('m1')).toEqual([connection('c2', 'm1')]);
    expect(await repo.listConnections('nobody')).toEqual([]);
  });

  it('finds a connection by its id', async () => {
    const repo = new MemoryConnectionRepository();
    await repo.addConnection(connection('c1', 'm1'));
    expect(await repo.getConnection('c1')).toEqual(connection('c1', 'm1'));
    expect(await repo.getConnection('c2')).toBeUndefined();
  });

  it('never shares a connection with its callers', async () => {
    const repo = new MemoryConnectionRepository();
    const added = connection('c1', 'm1');
    await repo.addConnection(added);
    added.name = 'mutated';
    (await repo.getConnection('c1'))!.name = 'mutated read';
    (await repo.listConnections('m1'))[0]!.name = 'mutated list';
    expect((await repo.getConnection('c1'))?.name).toBe('c1');
  });

  it('counts the messages of each unauthenticated connection', async () => {
    const repo = new MemoryConnectionRepository();
    expect(await repo.countUnauthenticated('c1')).toBe(1);
    expect(await repo.countUnauthenticated('c1')).toBe(2);
    expect(await repo.countUnauthenticated('c2')).toBe(1);
    expect(await repo.countUnauthenticated('c1')).toBe(3);
  });

  it('forgets all connections of a meeting at once', async () => {
    const repo = new MemoryConnectionRepository();
    await repo.addConnection(connection('c1', 'm1'));
    await repo.addConnection(connection('c2', 'm2'));
    await repo.addConnection(connection('c3', 'm1'));
    repo.removeMeeting('m1');
    expect(await repo.listConnections('m1')).toEqual([]);
    expect(await repo.listConnections('m2')).toEqual([connection('c2', 'm2')]);
    expect(await repo.getConnection('c3')).toBeUndefined();
  });
});

describe('RecordingBroadcaster', () => {
  const patch = (revision: number): BoardPatch => ({ type: 'patch', meetingId: 'm1', revision, items: [] });

  it('records delivered messages per connection', async () => {
    const broadcaster = new RecordingBroadcaster();
    const first = patch(1);
    expect(await broadcaster.send('c1', first)).toBe(true);
    expect(await broadcaster.send('c2', patch(2))).toBe(true);
    expect(await broadcaster.send('c2', { type: 'auth_ok', peer: 'p' })).toBe(true);
    first.revision = 99;
    expect(broadcaster.sent).toEqual([
      { connectionId: 'c1', message: patch(1) },
      { connectionId: 'c2', message: patch(2) },
      { connectionId: 'c2', message: { type: 'auth_ok', peer: 'p' } },
    ]);
    expect(broadcaster.messagesFor('c2')).toEqual([patch(2), { type: 'auth_ok', peer: 'p' }]);
    expect(broadcaster.messagesFor('c3')).toEqual([]);
  });

  it('reports gone connections without recording anything', async () => {
    const broadcaster = new RecordingBroadcaster();
    broadcaster.gone.add('c1');
    expect(await broadcaster.send('c1', patch(1))).toBe(false);
    expect(broadcaster.sent).toEqual([]);
  });

  it('closes a connection once: it is gone from then on', async () => {
    const broadcaster = new RecordingBroadcaster();
    await broadcaster.close('c1');
    await broadcaster.close('c1');
    await broadcaster.close('c2');
    expect(broadcaster.closed).toEqual(['c1', 'c2']);
    expect(await broadcaster.send('c1', patch(1))).toBe(false);
    expect(await broadcaster.send('c3', patch(1))).toBe(true);
  });

  it('does not record closing a connection that was gone already', async () => {
    const broadcaster = new RecordingBroadcaster();
    broadcaster.gone.add('c1');
    await broadcaster.close('c1');
    expect(broadcaster.closed).toEqual([]);
  });

  it('rejects with the injected failure', async () => {
    const broadcaster = new RecordingBroadcaster();
    broadcaster.failWith = new Error('socket exploded');
    await expect(broadcaster.send('c1', patch(1))).rejects.toThrow('socket exploded');
    await expect(broadcaster.close('c1')).rejects.toThrow('socket exploded');
    expect(broadcaster.sent).toEqual([]);
    expect(broadcaster.closed).toEqual([]);
    expect(broadcaster.gone.size).toBe(0);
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
    await expect(notion.fetchTranscript('nope')).rejects.toThrow(/nope/);
    expect(() => notion.appendTranscript('nope', 'x')).toThrow(/nope/);
    expect(() => notion.updateBlock('nope', {})).toThrow(/nope/);
    expect(() => notion.editTranscript('b1', 'b1-s7', 'x')).toThrow(/b1-s7/);
  });

  it('records posted board links and returns the ids of their callout blocks', async () => {
    const notion = new FakeNotion();
    notion.addMeetingBlock({ pageId: 'p1', blockId: 'b1', parentId: 'column-1' });
    const ids = await notion.postBoardLink('column-1', 'b1', 'https://board/#/m/1/k');
    expect(ids).toEqual(['callout-1']);
    ids.push('mutated');
    expect(await notion.postBoardLink('p9', 'unknown-block', 'u')).toEqual(['callout-2']);
    expect(notion.boardLinks).toEqual([
      { pageId: 'p1', parentId: 'column-1', blockId: 'b1', url: 'https://board/#/m/1/k', calloutBlockIds: ['callout-1'] },
      { pageId: '', parentId: 'p9', blockId: 'unknown-block', url: 'u', calloutBlockIds: ['callout-2'] },
    ]);
    await expect(notion.postBoardLink('', 'b1', 'x')).rejects.toThrow(/parent/);
    expect(notion.boardLinks).toHaveLength(2);
    expect(notion.calls).toEqual([
      { method: 'postBoardLink', parentId: 'column-1', blockId: 'b1', url: 'https://board/#/m/1/k' },
      { method: 'postBoardLink', parentId: 'p9', blockId: 'unknown-block', url: 'u' },
    ]);
    // The next callout gets the next id, failed attempts aside.
    expect(await notion.postBoardLink('p1', 'b1', 'again')).toEqual(['callout-3']);
  });

  it('records the language of a board link only where it is English', async () => {
    const notion = new FakeNotion();
    await notion.postBoardLink('p1', 'b1', 'u1', false, 'en');
    await notion.updateBoardLink(['callout-1'], 'u2', false, 'en');
    await notion.updateBoardLink(['callout-1'], 'u3', false, 'ja');
    expect(notion.calls.map((call) => (call as { language?: string }).language)).toEqual(['en', 'en', undefined]);
    expect(notion.calls.at(-1)).not.toHaveProperty('language');
  });

  it('rewrites the link of the callouts it is given, and only of those', async () => {
    const notion = new FakeNotion();
    await notion.postBoardLink('p1', 'b1', 'old-1');
    await notion.postBoardLink('p2', 'b2', 'old-2');
    const ids = ['callout-2', 'unknown'];
    await notion.updateBoardLink(ids, 'new-2');
    ids.length = 0;
    expect(notion.boardLinks.map((link) => link.url)).toEqual(['old-1', 'new-2']);
    expect(notion.calls.at(-1)).toEqual({ method: 'updateBoardLink', calloutBlockIds: ['callout-2', 'unknown'], url: 'new-2' });
    await notion.updateBoardLink([], 'nothing');
    expect(notion.boardLinks.map((link) => link.url)).toEqual(['old-1', 'new-2']);
  });

  it('removes the callouts it is given and ignores missing ones', async () => {
    const notion = new FakeNotion();
    await notion.postBoardLink('p1', 'b1', 'u1');
    await notion.postBoardLink('p2', 'b2', 'u2');
    const ids = ['callout-1', 'unknown'];
    await notion.removeBoardLink(ids);
    ids.length = 0;
    expect(notion.boardLinks.map((link) => link.url)).toEqual(['u2']);
    await notion.removeBoardLink(['callout-1']);
    await notion.removeBoardLink([]);
    expect(notion.boardLinks.map((link) => link.url)).toEqual(['u2']);
    expect(notion.calls.slice(2)).toEqual([
      { method: 'removeBoardLink', calloutBlockIds: ['callout-1', 'unknown'] },
      { method: 'removeBoardLink', calloutBlockIds: ['callout-1'] },
      { method: 'removeBoardLink', calloutBlockIds: [] },
    ]);
  });

  it('posts an embed block after the callout only when asked to, and says so', async () => {
    const notion = new FakeNotion();
    notion.addMeetingBlock({ pageId: 'p1', blockId: 'b1' });
    expect(await notion.postBoardLink('p1', 'b1', 'u1', true)).toEqual(['callout-1', 'embed-1']);
    expect(await notion.postBoardLink('p1', 'b1', 'u2', false)).toEqual(['callout-2']);
    expect(notion.boardLinks).toEqual([
      { pageId: 'p1', parentId: 'p1', blockId: 'b1', url: 'u1', calloutBlockIds: ['callout-1', 'embed-1'], embed: true },
      { pageId: 'p1', parentId: 'p1', blockId: 'b1', url: 'u2', calloutBlockIds: ['callout-2'] },
    ]);
    expect(notion.calls).toEqual([
      { method: 'postBoardLink', parentId: 'p1', blockId: 'b1', url: 'u1', embed: true },
      { method: 'postBoardLink', parentId: 'p1', blockId: 'b1', url: 'u2' },
    ]);
  });

  it('keeps an embed block through a rewrite that asks for it, removes it otherwise and never adds one', async () => {
    const notion = new FakeNotion();
    await notion.postBoardLink('p1', 'b1', 'u1', true);
    await notion.postBoardLink('p2', 'b2', 'u2');
    await notion.updateBoardLink(['callout-1', 'embed-1'], 'n1', true);
    await notion.updateBoardLink(['callout-2'], 'n2', true);
    expect(notion.boardLinks.map(({ url, embed }) => ({ url, embed }))).toEqual([{ url: 'n1', embed: true }, { url: 'n2', embed: undefined }]);
    expect(notion.calls.slice(2)).toEqual([
      { method: 'updateBoardLink', calloutBlockIds: ['callout-1', 'embed-1'], url: 'n1', embed: true },
      { method: 'updateBoardLink', calloutBlockIds: ['callout-2'], url: 'n2', embed: true },
    ]);
    await notion.updateBoardLink(['callout-1', 'embed-1'], 'm1');
    expect(notion.boardLinks[0]).toEqual({ pageId: '', parentId: 'p1', blockId: 'b1', url: 'm1', calloutBlockIds: ['callout-1', 'embed-1'] });
    expect(notion.calls.at(-1)).toEqual({ method: 'updateBoardLink', calloutBlockIds: ['callout-1', 'embed-1'], url: 'm1' });
  });

  it('writes a results section to the end of a page and replaces exactly the blocks it is told to', async () => {
    const notion = new FakeNotion();
    const foreign = notion.addPageBlock('p1', '人が書いたメモ');
    const other = notion.addPageBlock('p2', '別のページ');
    expect([foreign, other]).toEqual(['page-block-1', 'page-block-2']);
    const blocks = [
      { type: 'heading' as const, level: 2 as const, text: '結果' },
      { type: 'todo' as const, text: '宿題', checked: false },
    ];
    const first = await notion.writeResults('p1', [], blocks);
    expect(first).toEqual(['page-block-3', 'page-block-4']);
    blocks[0]!.text = 'mutated';
    expect(notion.pageBlocks('p1')).toEqual([
      { id: foreign, block: { type: 'paragraph', text: '人が書いたメモ' }, ours: false },
      { id: 'page-block-3', block: { type: 'heading', level: 2, text: '結果' }, ours: true },
      { id: 'page-block-4', block: { type: 'todo', text: '宿題', checked: false }, ours: true },
    ]);
    const previous = [...first, 'unknown'];
    const second = await notion.writeResults('p1', previous, [{ type: 'paragraph', text: '書き直し' }]);
    previous.length = 0;
    expect(second).toEqual(['page-block-5']);
    expect(notion.pageBlocks('p1').map((entry) => entry.id)).toEqual([foreign, 'page-block-5']);
    expect(notion.pageBlocks('p2').map((entry) => entry.id)).toEqual([other]);
    expect(notion.pageBlocks('nowhere')).toEqual([]);
    expect(notion.allPages()).toEqual({ p1: notion.pageBlocks('p1'), p2: notion.pageBlocks('p2') });
    expect(new FakeNotion().allPages()).toEqual({});
    expect(notion.calls).toEqual([
      { method: 'writeResults', pageId: 'p1', previousBlockIds: [], blocks: [{ type: 'heading', level: 2, text: '結果' }, { type: 'todo', text: '宿題', checked: false }] },
      { method: 'writeResults', pageId: 'p1', previousBlockIds: ['page-block-3', 'page-block-4', 'unknown'], blocks: [{ type: 'paragraph', text: '書き直し' }] },
    ]);
    // What it hands out is a copy: the page cannot be changed through it.
    notion.pageBlocks('p1')[0]!.id = 'mutated';
    expect(notion.pageBlocks('p1')[0]!.id).toBe(foreign);
  });

  it('deletes a named block wherever it is, like the real workspace, and refuses a write without a page', async () => {
    const notion = new FakeNotion();
    const first = await notion.writeResults('p1', [], [{ type: 'paragraph', text: 'a' }]);
    await notion.writeResults('p2', first, [{ type: 'paragraph', text: 'b' }]);
    expect(notion.pageBlocks('p1')).toEqual([]);
    expect(notion.pageBlocks('p2').map((entry) => entry.block.text)).toEqual(['b']);
    await expect(notion.writeResults('', [], [])).rejects.toThrow(/page/);
    expect(notion.calls).toHaveLength(2);
    notion.failures.writeResults = new Error('results down');
    await expect(notion.writeResults('p2', [], [{ type: 'paragraph', text: 'c' }])).rejects.toThrow('results down');
    expect(notion.pageBlocks('p2').map((entry) => entry.block.text)).toEqual(['b']);
    expect(notion.calls).toHaveLength(2);
  });

  it('can read a page that was shared with it, or that a meeting note was put in, and no other; a scripted failure fails the question', async () => {
    const notion = new FakeNotion();
    expect(await notion.canReadPage('p1')).toBe(false);
    notion.sharePage('p1');
    notion.addMeetingBlock({ pageId: 'p2', blockId: 'b2' });
    expect([await notion.canReadPage('p1'), await notion.canReadPage('p2'), await notion.canReadPage('b2'), await notion.canReadPage('p3')]).toEqual([true, true, false, false]);
    // A shared page holds no meeting, and sharing it writes nothing.
    expect(await notion.findMeetingBlocks('p1')).toEqual([]);
    expect(notion.calls).toEqual([]);
    notion.failures.canReadPage = new Error('ask down');
    await expect(notion.canReadPage('p1')).rejects.toThrow('ask down');
    delete notion.failures.canReadPage;
    expect(await notion.canReadPage('p1')).toBe(true);
  });

  it('gives the title of a page it can read, if it was given one (sharePage); of no other; a scripted failure fails the question', async () => {
    const notion = new FakeNotion();
    notion.sharePage('p1', '週次の定例');
    notion.sharePage('p2');
    notion.addMeetingBlock({ pageId: 'p3', blockId: 'b3' });
    expect([await notion.pageTitle('p1'), await notion.pageTitle('p2'), await notion.pageTitle('p3'), await notion.pageTitle('p4')]).toEqual(['週次の定例', undefined, undefined, undefined]);
    notion.failures.pageTitle = new Error('title down');
    await expect(notion.pageTitle('p1')).rejects.toThrow('title down');
  });

  it('fails the scripted method until the failure is cleared', async () => {
    const notion = new FakeNotion();
    notion.addMeetingBlock({ pageId: 'p1', blockId: 'b1' });
    await notion.postBoardLink('p1', 'b1', 'u');
    notion.failures.listRecentMeetingBlocks = new Error('list down');
    notion.failures.findMeetingBlocks = new Error('find down');
    notion.failures.fetchTranscript = new Error('fetch down');
    notion.failures.postBoardLink = new Error('post down');
    notion.failures.updateBoardLink = new Error('update down');
    notion.failures.removeBoardLink = new Error('remove down');
    await expect(notion.listRecentMeetingBlocks(5)).rejects.toThrow('list down');
    await expect(notion.findMeetingBlocks('p1')).rejects.toThrow('find down');
    await expect(notion.fetchTranscript('b1')).rejects.toThrow('fetch down');
    await expect(notion.postBoardLink('p1', 'b1', 'x')).rejects.toThrow('post down');
    await expect(notion.updateBoardLink(['callout-1'], 'x')).rejects.toThrow('update down');
    await expect(notion.removeBoardLink(['callout-1'])).rejects.toThrow('remove down');
    expect(notion.boardLinks).toEqual([{ pageId: 'p1', parentId: 'p1', blockId: 'b1', url: 'u', calloutBlockIds: ['callout-1'] }]);
    expect(notion.calls).toHaveLength(1);
    delete notion.failures.fetchTranscript;
    expect((await notion.fetchTranscript('b1')).state).toBe('in_progress');
  });
});

describe('ScriptedSummarizer', () => {
  const input = (title: string): SummarizerInput => ({
    meetingTitle: title,
    summary: '',
    nextUp: '',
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

  it('sets and replaces a value', async () => {
    const store = new MemoryConfigStore();
    await store.set('k', 'one');
    await store.set('k', 'two');
    expect(await store.get('k')).toBe('two');
    expect(await store.setIfAbsent('k', 'three')).toBe(false);
  });

  it('lists the entries under a prefix, by key', async () => {
    const store = new MemoryConfigStore();
    await store.set('push:b', '2');
    await store.set('push:a', '1');
    await store.set('pushuse:a', 'x');
    await store.set('other', 'y');
    expect(await store.list('push:')).toEqual([
      { key: 'push:a', value: '1' },
      { key: 'push:b', value: '2' },
    ]);
    expect(await store.list('nothing')).toEqual([]);
    expect(await store.list('')).toHaveLength(4);
  });

  it('expires an entry when its TTL has passed', async () => {
    const clock = new FixedClock();
    const store = new MemoryConfigStore(clock);
    await store.set('short', 's', 10);
    await store.set('long', 'l', 20);
    await store.set('forever', 'f');
    clock.advance(9.999);
    expect(await store.get('short')).toBe('s');
    expect(await store.list('')).toHaveLength(3);
    clock.advance(0.001);
    expect(await store.get('short')).toBeUndefined();
    expect(await store.list('')).toEqual([
      { key: 'forever', value: 'f' },
      { key: 'long', value: 'l' },
    ]);
    clock.advance(1_000_000);
    expect(await store.list('')).toEqual([{ key: 'forever', value: 'f' }]);
    expect(await store.get('forever')).toBe('f');
  });

  it('treats an expired entry as absent when setting', async () => {
    const clock = new FixedClock();
    const store = new MemoryConfigStore(clock);
    expect(await store.setIfAbsent('k', 'one', 10)).toBe(true);
    clock.advance(5);
    expect(await store.setIfAbsent('k', 'two', 10)).toBe(false);
    clock.advance(5);
    expect(await store.setIfAbsent('k', 'three', 10)).toBe(true);
    // The TTL of the new entry counts from when it was written.
    clock.advance(9);
    expect(await store.get('k')).toBe('three');
    clock.advance(1);
    expect(await store.get('k')).toBeUndefined();
  });

  it('gives a replaced entry the TTL of the replacement', async () => {
    const clock = new FixedClock();
    const store = new MemoryConfigStore(clock);
    await store.set('k', 'short', 10);
    await store.set('k', 'forever');
    clock.advance(100);
    expect(await store.get('k')).toBe('forever');
    await store.set('k', 'short again', 10);
    clock.advance(10);
    expect(await store.get('k')).toBeUndefined();
  });

  it('runs on the wall clock unless given another', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-05-01T00:00:00.000Z'));
      const store = new MemoryConfigStore();
      await store.set('k', 'v', 60);
      vi.setSystemTime(new Date('2026-05-01T00:00:59.999Z'));
      expect(await store.get('k')).toBe('v');
      vi.setSystemTime(new Date('2026-05-01T00:01:00.000Z'));
      expect(await store.get('k')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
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

  it('wires the stores of one world together', async () => {
    const world = createMemoryWorld();
    // The config store expires entries by the world's clock.
    await world.config.set('k', 'v', 10);
    world.clock.advance(10);
    expect(await world.config.get('k')).toBeUndefined();
    // Deleting a meeting forgets its connections.
    await world.meetings.createMeeting(meeting('m1'), undefined);
    await world.connections.addConnection(connection('c1', 'm1'));
    await world.meetings.deleteMeeting('m1');
    expect(await world.connections.listConnections('m1')).toEqual([]);
  });
});

describe('second audit: purged items, clearing the replay log, atomic counters', () => {
  it('removes purged items in the commit that stores the change; unknown ids are ignored (N1)', async () => {
    const repo = new MemoryMeetingRepository();
    await repo.createMeeting(meeting('m1'), undefined);
    await repo.commit(meeting('m1', { writeCount: 1 }), 0, [item('i1', 1), item('i2', 2), item('i3', 3)]);
    expect(await repo.commit(meeting('m1', { writeCount: 2 }), 1, [item('i4', 4)], undefined, ['i1', 'i3', 'i99'])).toBe(true);
    expect((await repo.listItems('m1')).map((i) => i.id)).toEqual(['i2', 'i4']);
  });

  it('removes nothing when the commit is rejected', async () => {
    const repo = new MemoryMeetingRepository();
    await repo.createMeeting(meeting('m1'), undefined);
    await repo.commit(meeting('m1', { writeCount: 1 }), 0, [item('i1', 1)]);
    expect(await repo.commit(meeting('m1', { writeCount: 2 }), 0, [], undefined, ['i1'])).toBe(false);
    expect((await repo.listItems('m1')).map((i) => i.id)).toEqual(['i1']);
  });

  it('counts removed items against the size of a commit, like stored ones', async () => {
    const repo = new MemoryMeetingRepository();
    await repo.createMeeting(meeting('m1'), undefined);
    const stored = Array.from({ length: 45 }, (_, n) => item(`i${n + 1}`, n + 1));
    const removed = Array.from({ length: 45 }, (_, n) => `i${n + 100}`);
    expect(await repo.commit(meeting('m1', { writeCount: 1 }), 0, stored, undefined, removed)).toBe(true);
    await expect(repo.commit(meeting('m1', { writeCount: 2 }), 1, stored, undefined, [...removed, 'i999'])).rejects.toThrow(/at most/);
    expect((await repo.getMeeting('m1'))?.writeCount).toBe(1);
  });

  it('deletes the replay events of one meeting and nothing else (N6)', async () => {
    const repo = new MemoryMeetingRepository();
    await repo.createMeeting(meeting('m1'), undefined);
    await repo.createMeeting(meeting('m2'), undefined);
    await repo.commit(meeting('m1', { writeCount: 1, revision: 1 }), 0, [item('i1', 1)], event(1));
    await repo.commit(meeting('m2', { writeCount: 1, revision: 1 }), 0, [], event(1));
    await repo.putSegments('m1', [{ seq: 1, sourceId: 's1', speaker: '', text: 't' }]);
    await repo.deleteEvents('m1');
    await repo.deleteEvents('m1');
    await repo.deleteEvents('unknown');
    expect(await repo.listEvents('m1', 0, 10)).toEqual([]);
    expect(await repo.listEvents('m2', 0, 10)).toEqual([event(1)]);
    expect(await repo.listItems('m1')).toHaveLength(1);
    expect(await repo.listSegments('m1')).toHaveLength(1);
    expect((await repo.getMeeting('m1'))?.revision).toBe(1);
    // The log can be written again afterwards.
    await repo.commit(meeting('m1', { writeCount: 2, revision: 2 }), 1, [], event(2));
    expect(await repo.listEvents('m1', 0, 10)).toEqual([event(2)]);
  });

  it('counts atomically per key and starts again once the counter expired (N10b)', async () => {
    const clock = new FixedClock();
    const store = new MemoryConfigStore(clock);
    expect(await store.increment('a', 60)).toBe(1);
    expect(await store.increment('a', 60)).toBe(2);
    expect(await store.increment('b', 60)).toBe(1);
    clock.advance(59);
    // The expiry is the one of the first count: counting does not extend it.
    expect(await store.increment('a', 3600)).toBe(3);
    clock.advance(1);
    expect(await store.increment('a', 10)).toBe(1);
    clock.advance(9);
    expect(await store.increment('a', 10)).toBe(2);
    clock.advance(1);
    expect(await store.increment('a', 10)).toBe(1);
  });
});

describe('createMemoryWorld: time without waiting (second audit)', () => {
  it('sleeps by moving its clock, and records every pause', async () => {
    const world = createMemoryWorld();
    await world.sleep(100);
    await world.sleep(7);
    expect(world.sleeps).toEqual([100, 7]);
    expect(world.clock.now()).toBe('2026-01-01T00:00:00.107Z');
  });

  it('never jitters: its random number is the largest one', () => {
    const world = createMemoryWorld();
    expect(world.random()).toBe(0.999);
  });

  it('moves a FixedClock by milliseconds', () => {
    const clock = new FixedClock();
    clock.advanceMs(1);
    clock.advanceMs(999);
    expect(clock.now()).toBe('2026-01-01T00:00:01.000Z');
  });
});

describe('MemoryOrgTokenStore', () => {
  it('keeps one token per org and provider, replaces it, and deletes only the one asked for', async () => {
    const store = new MemoryOrgTokenStore();
    await store.put('acme', U, 'notion', 'ntn_acme');
    await store.put('acme', U, 'slack', 'xoxb-acme');
    await store.put('beta', U, 'notion', 'ntn_beta');
    expect(await store.get('acme', U, 'notion')).toBe('ntn_acme');
    expect(await store.get('acme', U, 'slack')).toBe('xoxb-acme');
    expect(await store.get('beta', U, 'notion')).toBe('ntn_beta');
    expect(await store.get('beta', U, 'slack')).toBeUndefined();
    await store.put('acme', U, 'notion', 'ntn_acme_2');
    expect(await store.get('acme', U, 'notion')).toBe('ntn_acme_2');
    await store.delete('acme', U, 'notion');
    await store.delete('acme', U, 'notion');
    expect(await store.get('acme', U, 'notion')).toBeUndefined();
    expect(await store.get('acme', U, 'slack')).toBe('xoxb-acme');
    expect(await store.get('beta', U, 'notion')).toBe('ntn_beta');
  });

  it('removes every token of an org at once, whoever they are of, and nothing of another org', async () => {
    const store = new MemoryOrgTokenStore();
    await store.put('acme', U, 'notion', 'ntn_acme');
    await store.put('acme', 'user-2', 'notion-refresh', 'nrt_acme');
    await store.put('acme', 'user-3', 'slack', 'xoxb-acme');
    await store.put('acme-2', U, 'notion', 'ntn_other');
    await store.put('acm', U, 'notion', 'ntn_short');
    await store.deleteAll('acme');
    expect([await store.get('acme', U, 'notion'), await store.get('acme', 'user-2', 'notion-refresh'), await store.get('acme', 'user-3', 'slack')]).toEqual([undefined, undefined, undefined]);
    expect([await store.get('acme-2', U, 'notion'), await store.get('acm', U, 'notion')]).toEqual(['ntn_other', 'ntn_short']);
    await store.deleteAll('acme');
    await expect(store.deleteAll('a#b')).rejects.toBeInstanceOf(InvalidOrgIdError);
  });

  it('records every read, in order', async () => {
    const store = new MemoryOrgTokenStore();
    await store.get('acme', U, 'notion');
    await store.get('beta', U, 'slack');
    expect(store.reads).toEqual([
      { orgId: 'acme', userId: U, provider: 'notion' },
      { orgId: 'beta', userId: U, provider: 'slack' },
    ]);
  });

  it('keeps orgs whose ids run into the provider apart', async () => {
    const store = new MemoryOrgTokenStore();
    await store.put('a', U, 'notion', 'one');
    await store.put('a-notion', U, 'slack', 'two');
    expect(await store.get('a', U, 'notion')).toBe('one');
    expect(await store.get('a-notion', U, 'slack')).toBe('two');
    expect(await store.get('a', U, 'slack')).toBeUndefined();
  });

  it.each(['', 'a#b', 'a b', 'x'.repeat(65)])('refuses %j as an org, and records no read of it', async (org) => {
    const store = new MemoryOrgTokenStore();
    await expect(store.put(org, U, 'notion', 't')).rejects.toBeInstanceOf(InvalidOrgIdError);
    await expect(store.get(org, U, 'notion')).rejects.toBeInstanceOf(InvalidOrgIdError);
    await expect(store.delete(org, U, 'notion')).rejects.toBeInstanceOf(InvalidOrgIdError);
    expect(store.reads).toEqual([]);
  });
});

describe('MemoryWorkspaces', () => {
  const setup = () => {
    const clock = new FixedClock('2026-03-01T10:00:00.000Z');
    const sleeps: number[] = [];
    return { clock, sleeps, workspaces: new MemoryWorkspaces(() => Date.parse(clock.now()), async (ms) => void sleeps.push(ms)) };
  };

  it('opens one Notion workspace per token: the same one every time, another one for another token', async () => {
    const { workspaces } = setup();
    const acme = workspaces.notion('ntn_acme');
    expect(acme).toBeInstanceOf(FakeNotion);
    expect(workspaces.notion('ntn_acme')).toBe(acme);
    expect(workspaces.notion('ntn_beta')).not.toBe(acme);
    acme.addMeetingBlock({ pageId: 'p', blockId: 'b' });
    expect(await workspaces.notion('ntn_acme').findMeetingBlocks('p')).toHaveLength(1);
    expect(await workspaces.notion('ntn_beta').findMeetingBlocks('p')).toEqual([]);
  });

  it('lets a second token open a workspace that exists already, without closing it to the first', () => {
    const { workspaces } = setup();
    const acme = workspaces.notion('ntn_acme');
    workspaces.attachNotion('ntn_acme_again', acme);
    expect(workspaces.notion('ntn_acme_again')).toBe(acme);
    expect(workspaces.notion('ntn_acme')).toBe(acme);
    expect(workspaces.notion('ntn_other')).not.toBe(acme);
  });

  it('opens one Slack workspace per token, on the clock it was given, whose bot token is that token', () => {
    const { workspaces } = setup();
    const acme = workspaces.slack('xoxb-acme');
    expect(workspaces.slack('xoxb-acme')).toBe(acme);
    expect(workspaces.slack('xoxb-beta')).not.toBe(acme);
    expect(acme.botToken).toBe('xoxb-acme');
    expect(acme.signingSecret).toBe('local-slack-signing-secret-0123456789');
    expect(acme.startHuddle().messageTs).toBe('1772359200.000001');
  });

  it('gives a real gateway that talks to the workspace of its token, and gets nothing from it with another token', async () => {
    const { workspaces } = setup();
    const huddle = workspaces.slack('xoxb-acme').startHuddle();
    const replyTs = await workspaces.slackGateway('xoxb-acme').postBoardLink(huddle, 'https://board.example/#/m/1/k');
    expect(workspaces.slack('xoxb-acme').replies).toMatchObject([{ ts: replyTs }]);
    expect(workspaces.slack('xoxb-acme').requests.map((request) => request.headers.Authorization)).toEqual(['Bearer xoxb-acme']);
    // The same huddle exists in beta's workspace, which its own gateway reaches; acme's reply is not there.
    expect(workspaces.slack('xoxb-beta').startHuddle()).toEqual(huddle);
    await workspaces.slackGateway('xoxb-beta').postBoardLink(huddle, 'https://board.example/#/m/2/k');
    expect(workspaces.slack('xoxb-beta').replies).toHaveLength(1);
    expect(workspaces.slack('xoxb-acme').replies).toHaveLength(1);
  });

  it('gives the gateway the sleep it was given: a rate-limited read waits through it', async () => {
    const { workspaces, sleeps } = setup();
    const sim = workspaces.slack('xoxb-acme');
    const huddle = sim.startHuddle();
    sim.script('conversations.replies', { status: 429, headers: { 'retry-after': '2' } });
    await workspaces.slackGateway('xoxb-acme').fetchHuddle(huddle);
    expect(sleeps).toEqual([2000]);
  });
});

describe('memoryOrgConnections', () => {
  it('wires the default org to the gateways given, and every other org to the workspace its stored token opens', async () => {
    const world = createMemoryWorld();
    const other = new FakeNotion();
    const connections = memoryOrgConnections(world, { notion: other, slack: world.slack });
    expect(await connections.notionFor('default', U)).toBe(other);
    expect(await connections.slackFor('default', U)).toBe(world.slack);
    expect(await connections.notionFor('acme', U)).toBeUndefined();
    await world.orgTokens.put('acme', U, 'notion', 'ntn_acme');
    await world.orgTokens.put('acme', U, 'slack', 'xoxb-acme');
    expect(await connections.notionFor('acme', U)).toBe(world.workspaces.notion('ntn_acme'));
    const huddle = world.workspaces.slack('xoxb-acme').startHuddle();
    await (await connections.slackFor('acme', U))?.postBoardLink(huddle, 'https://board.example/#/m/1/k');
    expect(world.workspaces.slack('xoxb-acme').replies).toHaveLength(1);
    expect(world.slackSim.requests).toEqual([]);
    // On the world's clock: remembered for five minutes.
    await world.orgTokens.delete('acme', U, 'notion');
    world.clock.advance(299);
    expect(await connections.notionFor('acme', U)).toBeDefined();
    world.clock.advance(1);
    expect(await connections.notionFor('acme', U)).toBeUndefined();
  });

  it('is what a memory world acts with: its own Notion and Slack are the default org\'s', async () => {
    const world = createMemoryWorld();
    expect(await world.orgConnections.notionFor('default', U)).toBe(world.notion);
    expect(await world.orgConnections.slackFor('default', U)).toBe(world.slack);
    await world.orgTokens.put('acme', U, 'slack', 'xoxb-acme');
    const sim = world.workspaces.slack('xoxb-acme');
    const huddle = sim.startHuddle();
    sim.script('conversations.replies', { status: 429, headers: { 'retry-after': '3' } });
    await (await world.orgConnections.slackFor('acme', U))?.fetchHuddle(huddle);
    // The workspaces of the other orgs run on the world's clock and sleep.
    expect(huddle.messageTs.startsWith(String(Date.parse(world.clock.now()) / 1000 - 3))).toBe(true);
    expect(world.sleeps).toEqual([3000]);
  });
});
