/**
 * Behavioural contract of the persistence ports in ports.ts (MeetingRepository, ConnectionRepository,
 * ConfigStore), written ONLY through the port API: do something, observe it through the port.
 *
 * The same suite runs against the in-memory fakes (src/local/memory.contract.test.ts) and against the
 * real DynamoDB adapter on a DynamoDB-compatible engine (src/adapters/dynamo.contract.test.ts). That is
 * what makes the fakes, on which the application tests stand, trustworthy: whatever one of them does here,
 * the other does too. Not a test file itself (excluded from mutation by its name).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { ConfigStore, ConnectionRepository, MeetingRepository } from './ports.js';
import { card, meeting as fixtureMeeting } from './fixture.test.helper.js';
import type { BoardEvent, BoardItem, Meeting, TranscriptSegment } from './types.js';

export interface ContractWorld {
  meetings: MeetingRepository;
  connections: ConnectionRepository;
  config: ConfigStore;
  /** The clock the stores were built with; `advance(seconds)` moves time for their expiry checks. */
  clock: { now(): string; advance(seconds: number): void };
}

const newMeeting = (id: string, over: Partial<Meeting> = {}): Meeting => ({
  ...fixtureMeeting,
  id,
  status: 'live',
  writeCount: 0,
  endedAt: '',
  createdAt: '2026-12-15T00:00:00.000Z',
  ...over,
});

const item = (id: string, order: number, over: Partial<BoardItem> = {}): BoardItem => card({ id, order, ...over });
const event = (revision: number, items: BoardItem[] = []): BoardEvent => ({ revision, at: '2026-12-15T00:00:05.000Z', by: 'AI', items });
const segment = (seq: number, text = `t${seq}`): TranscriptSegment => ({ seq, sourceId: `s${seq}`, speaker: 'Sam', text });
const ids = (list: Array<{ id: string }>): string[] => list.map((entry) => entry.id);
/** A payload that makes a handful of rows exceed one query page (1 MB) of a real engine. */
const BULK = 'x'.repeat(100_000);

/** Stores a change through the port the way the application does: expected = the stored writeCount. */
async function write(
  repo: MeetingRepository,
  id: string,
  change: { items?: BoardItem[]; event?: BoardEvent; removed?: string[]; status?: Meeting['status'] } = {},
): Promise<boolean> {
  const current = await repo.getMeeting(id);
  if (!current) throw new Error(`no meeting ${id}`);
  const next = { ...current, writeCount: current.writeCount + 1, ...(change.status ? { status: change.status } : {}) };
  return repo.commit(next, current.writeCount, change.items ?? [], change.event, change.removed);
}

export function repositoryContract(label: string, make: () => Promise<ContractWorld>): void {
  describe(`persistence contract: ${label}`, () => {
    let w: ContractWorld;
    beforeEach(async () => {
      w = await make();
    });

    describe('MeetingRepository', () => {
      it('has no meeting before one is created, and none for an unknown source', async () => {
        expect(await w.meetings.getMeeting('m1')).toBeUndefined();
        expect(await w.meetings.findMeetingIdBySource('notion:b1')).toBeUndefined();
        expect(await w.meetings.listItems('m1')).toEqual([]);
        expect(await w.meetings.listSegments('m1')).toEqual([]);
        expect(await w.meetings.listEvents('m1', 0, 10)).toEqual([]);
        expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
        expect(await w.meetings.listPendingDeletions()).toEqual([]);
      });

      it('creates a meeting bound to its source and reads it back', async () => {
        const m = newMeeting('m1');
        expect(await w.meetings.createMeeting(m, 'notion:b1')).toBe(true);
        expect(await w.meetings.getMeeting('m1')).toEqual(m);
        expect(await w.meetings.findMeetingIdBySource('notion:b1')).toBe('m1');
      });

      it('binds a meeting to a Slack huddle (the keys the application makes for one) and reads its source back', async () => {
        const source = { type: 'slack' as const, teamId: 'T0123ABCD', channelId: 'C0123456789ABCDEFGHJ', messageTs: '176722560000.000001' };
        const sourceKey = 'slack:C0123456789ABCDEFGHJ-176722560000-000001';
        const m = newMeeting('m1', { source, calloutBlockIds: ['176722560001.000002'] });
        expect(await w.meetings.createMeeting(m, sourceKey)).toBe(true);
        expect(await w.meetings.getMeeting('m1')).toEqual(m);
        expect(await w.meetings.findMeetingIdBySource(sourceKey)).toBe('m1');
        expect(await w.meetings.createMeeting(newMeeting('m2', { source }), sourceKey)).toBe(false);
        // What the application remembers of a delivery and of a deleted huddle board.
        expect(await w.config.setIfAbsent('slk:Ev0123456789ABCDEFGHJ', 'seen', 3600)).toBe(true);
        expect(await w.config.setIfAbsent('slk:Ev0123456789ABCDEFGHJ', 'again', 3600)).toBe(false);
        await w.config.set(`deleted-source:${sourceKey}`, 'deleted', 3600);
        expect(await w.config.get(`deleted-source:${sourceKey}`)).toBe('deleted');
        expect(await w.meetings.deleteMeeting('m1')).toBe(true);
        expect(await w.meetings.findMeetingIdBySource(sourceKey)).toBeUndefined();
      });

      it('creates a meeting without a source', async () => {
        const m = newMeeting('m1', { source: { type: 'push' } });
        expect(await w.meetings.createMeeting(m, undefined)).toBe(true);
        expect(await w.meetings.getMeeting('m1')).toEqual(m);
      });

      it('hands out copies: changing a returned meeting or item does not change what is stored', async () => {
        await w.meetings.createMeeting(newMeeting('m1'), undefined);
        const read = (await w.meetings.getMeeting('m1')) as Meeting;
        read.title = 'tampered';
        expect((await w.meetings.getMeeting('m1'))?.title).toBe(fixtureMeeting.title);
        await write(w.meetings, 'm1', { items: [item('i1', 1)] });
        const [stored] = await w.meetings.listItems('m1');
        (stored as BoardItem).text = 'tampered';
        expect((await w.meetings.listItems('m1'))[0]?.text).toBe('i1');
      });

      it('refuses a second meeting with the same id (false, nothing written) instead of throwing', async () => {
        const first = newMeeting('m1', { title: 'first' });
        await w.meetings.createMeeting(first, 'notion:b1');
        expect(await w.meetings.createMeeting(newMeeting('m1', { title: 'second' }), 'notion:b2')).toBe(false);
        expect(await w.meetings.createMeeting(newMeeting('m1', { title: 'third' }), undefined)).toBe(false);
        expect((await w.meetings.getMeeting('m1'))?.title).toBe('first');
        expect(await w.meetings.findMeetingIdBySource('notion:b2')).toBeUndefined();
        expect(await w.meetings.listLiveMeetingIds()).toEqual(['m1']);
      });

      it('refuses a second meeting for a bound source (false) and leaves nothing of it behind', async () => {
        await w.meetings.createMeeting(newMeeting('m1'), 'notion:b1');
        expect(await w.meetings.createMeeting(newMeeting('m2'), 'notion:b1')).toBe(false);
        expect(await w.meetings.getMeeting('m2')).toBeUndefined();
        expect(await w.meetings.findMeetingIdBySource('notion:b1')).toBe('m1');
        expect(await w.meetings.listLiveMeetingIds()).toEqual(['m1']);
      });

      it('lets exactly one of two concurrent creations for one source win, and the loser leaves nothing', async () => {
        const results = await Promise.all([w.meetings.createMeeting(newMeeting('m1'), 'notion:b1'), w.meetings.createMeeting(newMeeting('m2'), 'notion:b1')]);
        expect(results.filter(Boolean)).toHaveLength(1);
        const winner = results[0] ? 'm1' : 'm2';
        const loser = results[0] ? 'm2' : 'm1';
        expect(await w.meetings.findMeetingIdBySource('notion:b1')).toBe(winner);
        expect(await w.meetings.getMeeting(loser)).toBeUndefined();
        expect(await w.meetings.listLiveMeetingIds()).toEqual([winner]);
      });

      describe('commit', () => {
        it('stores the meeting and the changed items when the write count is the expected one', async () => {
          await w.meetings.createMeeting(newMeeting('m1'), undefined);
          const changed = { ...newMeeting('m1'), writeCount: 1, title: 'changed', revision: 3 };
          expect(await w.meetings.commit(changed, 0, [item('i2', 2), item('i1', 1)])).toBe(true);
          expect(await w.meetings.getMeeting('m1')).toEqual(changed);
          expect(ids(await w.meetings.listItems('m1'))).toEqual(['i1', 'i2']);
        });

        it('stores nothing at all when the write count is stale: meeting, items, removals and event stay as they were', async () => {
          await w.meetings.createMeeting(newMeeting('m1'), undefined);
          await write(w.meetings, 'm1', { items: [item('i1', 1)], event: event(1) });
          const before = await w.meetings.getMeeting('m1');
          const stale = { ...(before as Meeting), writeCount: 9, title: 'stale writer' };
          expect(await w.meetings.commit(stale, 0, [item('i1', 1, { text: 'overwritten' }), item('i2', 2)], event(2), ['i1'])).toBe(false);
          expect(await w.meetings.getMeeting('m1')).toEqual(before);
          expect(await w.meetings.listItems('m1')).toEqual([item('i1', 1)]);
          expect(await w.meetings.listEvents('m1', 0, 10)).toEqual([event(1)]);
        });

        it('fails for a meeting that does not exist and stores nothing', async () => {
          expect(await w.meetings.commit(newMeeting('ghost', { writeCount: 1 }), 0, [item('i1', 1)], event(1))).toBe(false);
          expect(await w.meetings.getMeeting('ghost')).toBeUndefined();
          expect(await w.meetings.listItems('ghost')).toEqual([]);
          expect(await w.meetings.listEvents('ghost', 0, 10)).toEqual([]);
        });

        it('accepts a commit from the current count only once: of two concurrent commits exactly one wins', async () => {
          await w.meetings.createMeeting(newMeeting('m1'), undefined);
          const attempt = (title: string, id: string) => w.meetings.commit({ ...newMeeting('m1'), writeCount: 1, title }, 0, [item(id, 1)]);
          const results = await Promise.all([attempt('a', 'ia'), attempt('b', 'ib')]);
          expect(results.filter(Boolean)).toHaveLength(1);
          const winner = results[0] ? 'a' : 'b';
          expect((await w.meetings.getMeeting('m1'))?.title).toBe(winner);
          expect(ids(await w.meetings.listItems('m1'))).toEqual([`i${winner}`]);
        });

        it('replaces an item that is stored again and keeps the others', async () => {
          await w.meetings.createMeeting(newMeeting('m1'), undefined);
          await write(w.meetings, 'm1', { items: [item('i1', 1), item('i2', 2)] });
          await write(w.meetings, 'm1', { items: [item('i1', 1, { text: 'edited', version: 2 })] });
          const listed = await w.meetings.listItems('m1');
          expect(listed.map((i) => [i.id, i.text, i.version])).toEqual([
            ['i1', 'edited', 2],
            ['i2', 'i2', 1],
          ]);
        });

        it('lists items by their order, however they were written', async () => {
          await w.meetings.createMeeting(newMeeting('m1'), undefined);
          await write(w.meetings, 'm1', { items: [item('c', 30), item('a', 10)] });
          await write(w.meetings, 'm1', { items: [item('b', 20), item('z', 5)] });
          expect(ids(await w.meetings.listItems('m1'))).toEqual(['z', 'a', 'b', 'c']);
        });

        it('deletes the items named in removedItemIds for real, ignores one that is not stored, and keeps the rest', async () => {
          await w.meetings.createMeeting(newMeeting('m1'), undefined);
          await write(w.meetings, 'm1', { items: [item('i1', 1), item('i2', 2), item('i3', 3)] });
          expect(await write(w.meetings, 'm1', { items: [item('i3', 3, { text: 'kept' })], removed: ['i1', 'never-stored'] })).toBe(true);
          expect((await w.meetings.listItems('m1')).map((i) => [i.id, i.text])).toEqual([
            ['i2', 'i2'],
            ['i3', 'kept'],
          ]);
        });

        it('can commit the largest batch the port allows (90 items) together with an event', async () => {
          await w.meetings.createMeeting(newMeeting('m1'), undefined);
          const many = Array.from({ length: 90 }, (_, n) => item(`i${n + 1}`, n + 1));
          expect(await write(w.meetings, 'm1', { items: many, event: event(1, many.slice(0, 3)) })).toBe(true);
          expect(await w.meetings.listItems('m1')).toHaveLength(90);
          expect((await w.meetings.listEvents('m1', 0, 10))[0]?.items).toHaveLength(3);
        });

        it('does not touch the items or events of another meeting', async () => {
          await w.meetings.createMeeting(newMeeting('m1'), undefined);
          await w.meetings.createMeeting(newMeeting('m2'), undefined);
          await write(w.meetings, 'm1', { items: [item('i1', 1)], event: event(1) });
          await write(w.meetings, 'm2', { items: [item('x1', 1)], event: event(1) });
          await write(w.meetings, 'm2', { removed: ['i1'] });
          expect(ids(await w.meetings.listItems('m1'))).toEqual(['i1']);
          expect(ids(await w.meetings.listItems('m2'))).toEqual(['x1']);
        });

        it('lists a board whose rows do not fit into one page of a real engine, in full and in order', async () => {
          await w.meetings.createMeeting(newMeeting('m1'), undefined);
          const big = Array.from({ length: 20 }, (_, n) => item(`i${String(n).padStart(2, '0')}`, 20 - n, { detail: BULK }));
          await write(w.meetings, 'm1', { items: big.slice(0, 10) });
          await write(w.meetings, 'm1', { items: big.slice(10) });
          const listed = await w.meetings.listItems('m1');
          expect(listed).toHaveLength(20);
          expect(listed.map((i) => i.order)).toEqual(Array.from({ length: 20 }, (_, n) => n + 1));
        });
      });

      describe('replay events', () => {
        async function meetingWithEvents(count: number): Promise<void> {
          await w.meetings.createMeeting(newMeeting('m1'), undefined);
          for (let revision = 1; revision <= count; revision += 1) await write(w.meetings, 'm1', { event: event(revision, [item(`i${revision}`, revision)]) });
        }

        it('lists the events after a revision, ascending, at most `limit`', async () => {
          await meetingWithEvents(12);
          const revisions = async (after: number, limit: number) => (await w.meetings.listEvents('m1', after, limit)).map((e) => e.revision);
          expect(await revisions(0, 100)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
          expect(await revisions(9, 100)).toEqual([10, 11, 12]);
          expect(await revisions(2, 3)).toEqual([3, 4, 5]);
          expect(await revisions(12, 5)).toEqual([]);
          expect(await revisions(500, 5)).toEqual([]);
        });

        it('returns the stored event as it was committed, with its items', async () => {
          await w.meetings.createMeeting(newMeeting('m1'), undefined);
          const stored: BoardEvent = { revision: 4, at: '2026-12-15T00:00:09.000Z', by: 'Sam', actor: 'human', items: [item('i1', 1, { text: 'changed' })] };
          await write(w.meetings, 'm1', { event: stored });
          expect(await w.meetings.listEvents('m1', 0, 10)).toEqual([stored]);
        });

        it('sorts events by revision as a number, not as text', async () => {
          await w.meetings.createMeeting(newMeeting('m1'), undefined);
          for (const revision of [10, 9, 100, 2]) await write(w.meetings, 'm1', { event: event(revision) });
          expect((await w.meetings.listEvents('m1', 0, 10)).map((e) => e.revision)).toEqual([2, 9, 10, 100]);
        });

        it('serves a long replay in full when the events do not fit into one page of a real engine', async () => {
          await w.meetings.createMeeting(newMeeting('m1'), undefined);
          for (let revision = 1; revision <= 14; revision += 1) await write(w.meetings, 'm1', { event: event(revision, [item('i1', 1, { detail: BULK })]) });
          expect((await w.meetings.listEvents('m1', 0, 100)).map((e) => e.revision)).toEqual(Array.from({ length: 14 }, (_, n) => n + 1));
          expect((await w.meetings.listEvents('m1', 3, 12)).map((e) => e.revision)).toEqual(Array.from({ length: 11 }, (_, n) => n + 4));
          expect((await w.meetings.listEvents('m1', 0, 13)).map((e) => e.revision)).toEqual(Array.from({ length: 13 }, (_, n) => n + 1));
        });

        it('keeps events of different meetings apart', async () => {
          await meetingWithEvents(2);
          await w.meetings.createMeeting(newMeeting('m2'), undefined);
          await write(w.meetings, 'm2', { event: event(7) });
          expect((await w.meetings.listEvents('m1', 0, 10)).map((e) => e.revision)).toEqual([1, 2]);
          expect((await w.meetings.listEvents('m2', 0, 10)).map((e) => e.revision)).toEqual([7]);
        });

        it('deleteEvents removes every event of the meeting, and only the events', async () => {
          await meetingWithEvents(60);
          await write(w.meetings, 'm1', { items: [item('i1', 1)] });
          await w.meetings.createMeeting(newMeeting('m2'), undefined);
          await write(w.meetings, 'm2', { event: event(1) });
          const before = await w.meetings.getMeeting('m1');
          await w.meetings.deleteEvents('m1');
          expect(await w.meetings.listEvents('m1', 0, 1000)).toEqual([]);
          expect(await w.meetings.getMeeting('m1')).toEqual(before);
          expect(ids(await w.meetings.listItems('m1'))).toEqual(['i1']);
          expect(await w.meetings.listEvents('m2', 0, 10)).toHaveLength(1);
          // Idempotent, also for a meeting without events or without a record.
          await w.meetings.deleteEvents('m1');
          await w.meetings.deleteEvents('nobody');
        });

        it('stores events committed after deleteEvents again', async () => {
          await meetingWithEvents(3);
          await w.meetings.deleteEvents('m1');
          await write(w.meetings, 'm1', { event: event(4) });
          expect((await w.meetings.listEvents('m1', 0, 10)).map((e) => e.revision)).toEqual([4]);
        });
      });

      describe('segments', () => {
        it('stores segments and lists them by sequence number as a number', async () => {
          await w.meetings.putSegments('m1', [segment(10), segment(2)]);
          await w.meetings.putSegments('m1', [segment(1)]);
          expect((await w.meetings.listSegments('m1')).map((s) => s.seq)).toEqual([1, 2, 10]);
          expect((await w.meetings.listSegments('m1'))[0]).toEqual(segment(1));
        });

        it('replaces a segment that is stored again', async () => {
          await w.meetings.putSegments('m1', [segment(1), segment(2)]);
          await w.meetings.putSegments('m1', [segment(2, 'rewritten')]);
          expect((await w.meetings.listSegments('m1')).map((s) => s.text)).toEqual(['t1', 'rewritten']);
        });

        it('stores any number of segments at once, and nothing for an empty list', async () => {
          await w.meetings.putSegments('m1', []);
          expect(await w.meetings.listSegments('m1')).toEqual([]);
          const many = Array.from({ length: 130 }, (_, n) => segment(n + 1));
          await w.meetings.putSegments('m1', many);
          expect(await w.meetings.listSegments('m1')).toEqual(many);
        });

        it('keeps segments of different meetings apart, and needs no meeting record', async () => {
          await w.meetings.putSegments('m1', [segment(1)]);
          await w.meetings.putSegments('m2', [segment(5)]);
          expect((await w.meetings.listSegments('m1')).map((s) => s.seq)).toEqual([1]);
          expect((await w.meetings.listSegments('m2')).map((s) => s.seq)).toEqual([5]);
          expect(await w.meetings.getMeeting('m1')).toBeUndefined();
        });

        it('lists a transcript that does not fit into one page of a real engine in full', async () => {
          const big = Array.from({ length: 20 }, (_, n) => segment(n + 1, BULK));
          await w.meetings.putSegments('m1', big);
          expect((await w.meetings.listSegments('m1')).map((s) => s.seq)).toEqual(big.map((s) => s.seq));
        });
      });

      describe('index of live meetings', () => {
        it('lists a meeting from its creation until the commit that ends it, in no particular order', async () => {
          await w.meetings.createMeeting(newMeeting('m1'), undefined);
          await w.meetings.createMeeting(newMeeting('m2'), 'notion:b2');
          expect((await w.meetings.listLiveMeetingIds()).sort()).toEqual(['m1', 'm2']);
          await write(w.meetings, 'm1', { status: 'ended' });
          expect(await w.meetings.listLiveMeetingIds()).toEqual(['m2']);
          // Stays out: later writes to the ended meeting do not bring it back.
          await write(w.meetings, 'm1', { items: [item('i1', 1)] });
          expect(await w.meetings.listLiveMeetingIds()).toEqual(['m2']);
        });

        it('keeps a meeting listed through ordinary commits', async () => {
          await w.meetings.createMeeting(newMeeting('m1'), undefined);
          await write(w.meetings, 'm1', { items: [item('i1', 1)] });
          await write(w.meetings, 'm1', { event: event(1) });
          expect(await w.meetings.listLiveMeetingIds()).toEqual(['m1']);
        });

        it('does not list a meeting whose ending commit lost the race', async () => {
          await w.meetings.createMeeting(newMeeting('m1'), undefined);
          const ended = { ...newMeeting('m1'), writeCount: 5, status: 'ended' as const };
          expect(await w.meetings.commit(ended, 4, [])).toBe(false);
          expect(await w.meetings.listLiveMeetingIds()).toEqual(['m1']);
        });

        it('does not list a deleted meeting', async () => {
          await w.meetings.createMeeting(newMeeting('m1'), undefined);
          await w.meetings.deleteMeeting('m1');
          expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
        });
      });

      describe('deleteMeeting', () => {
        /** A meeting with 10 items, 10 events, 10 segments, a source binding and two connections. */
        async function populate(id: string, source: string | undefined): Promise<void> {
          await w.meetings.createMeeting(newMeeting(id), source);
          for (let n = 1; n <= 10; n += 1) await write(w.meetings, id, { items: [item(`${id}-i${n}`, n)], event: event(n) });
          await w.meetings.putSegments(id, Array.from({ length: 10 }, (_, n) => segment(n + 1)));
          await w.connections.addConnection({ connectionId: `${id}-c1`, meetingId: id, peer: 'p1', name: 'A' });
          await w.connections.addConnection({ connectionId: `${id}-c2`, meetingId: id, peer: 'p2', name: 'B' });
        }

        async function everythingOf(id: string): Promise<unknown[]> {
          return [
            await w.meetings.getMeeting(id),
            await w.meetings.listItems(id),
            await w.meetings.listEvents(id, 0, 1000),
            await w.meetings.listSegments(id),
            await w.connections.listConnections(id),
            await w.connections.getConnection(`${id}-c1`),
          ];
        }

        it('removes everything stored for the meeting and reports that it is complete', async () => {
          await populate('m1', 'notion:b1');
          expect(await w.meetings.deleteMeeting('m1')).toBe(true);
          expect(await everythingOf('m1')).toEqual([undefined, [], [], [], [], undefined]);
          expect(await w.meetings.findMeetingIdBySource('notion:b1')).toBeUndefined();
          expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
          expect(await w.meetings.listPendingDeletions()).toEqual([]);
        });

        it('leaves other meetings, their connections and their sources alone', async () => {
          await populate('m1', 'notion:b1');
          await populate('m2', 'notion:b2');
          const before = await everythingOf('m2');
          await w.meetings.deleteMeeting('m1');
          expect(await everythingOf('m2')).toEqual(before);
          expect(await w.meetings.findMeetingIdBySource('notion:b2')).toBe('m2');
          expect(await w.meetings.listLiveMeetingIds()).toEqual(['m2']);
        });

        it('frees the source: a new meeting can be bound to it afterwards, and the old id can be used again', async () => {
          await populate('m1', 'notion:b1');
          await w.meetings.deleteMeeting('m1');
          expect(await w.meetings.createMeeting(newMeeting('m3'), 'notion:b1')).toBe(true);
          expect(await w.meetings.createMeeting(newMeeting('m1'), undefined)).toBe(true);
          expect(await w.meetings.findMeetingIdBySource('notion:b1')).toBe('m3');
        });

        it('is idempotent and harmless for a meeting that does not exist', async () => {
          expect(await w.meetings.deleteMeeting('nobody')).toBe(true);
          expect(await w.meetings.deleteMeeting('nobody')).toBe(true);
          expect(await w.meetings.listPendingDeletions()).toEqual([]);
          await populate('m1', undefined);
          expect(await w.meetings.deleteMeeting('m1')).toBe(true);
          expect(await w.meetings.deleteMeeting('m1')).toBe(true);
        });

        it('can be interrupted: with a row budget it makes progress, keeps the deletion pending and ends with true', async () => {
          await populate('m1', 'notion:b1');
          let calls = 0;
          let complete = false;
          while (!complete) {
            calls += 1;
            expect(calls).toBeLessThan(60);
            complete = await w.meetings.deleteMeeting('m1', 7);
            // From the first call on the meeting is gone for readers and for writers.
            expect(await w.meetings.getMeeting('m1')).toBeUndefined();
            expect(await w.meetings.commit(newMeeting('m1', { writeCount: 1 }), 0, [item('late', 1)])).toBe(false);
            expect(await w.meetings.listPendingDeletions()).toEqual(complete ? [] : ['m1']);
            expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
          }
          // 30 rows, 7 per call: more than one call was needed, and not one per row.
          expect(calls).toBeGreaterThan(1);
          expect(calls).toBeLessThan(30);
          expect(await everythingOf('m1')).toEqual([undefined, [], [], [], [], undefined]);
          expect(await w.meetings.findMeetingIdBySource('notion:b1')).toBeUndefined();
        });

        it('frees the source right after the first call, before the rest is deleted', async () => {
          await populate('m1', 'notion:b1');
          expect(await w.meetings.deleteMeeting('m1', 1)).toBe(false);
          expect(await w.meetings.findMeetingIdBySource('notion:b1')).toBeUndefined();
          expect(await w.meetings.createMeeting(newMeeting('m2'), 'notion:b1')).toBe(true);
        });

        it('keeps the pending note of several interrupted deletions apart and clears each when done', async () => {
          await populate('m1', undefined);
          await populate('m2', undefined);
          await w.meetings.deleteMeeting('m1', 1);
          await w.meetings.deleteMeeting('m2', 1);
          expect((await w.meetings.listPendingDeletions()).sort()).toEqual(['m1', 'm2']);
          expect(await w.meetings.deleteMeeting('m1')).toBe(true);
          expect(await w.meetings.listPendingDeletions()).toEqual(['m2']);
        });

        it('deletes a meeting that has more rows than fit into one batch or page', async () => {
          await w.meetings.createMeeting(newMeeting('m1'), 'notion:b1');
          for (let n = 0; n < 4; n += 1) await write(w.meetings, 'm1', { items: Array.from({ length: 30 }, (_, k) => item(`i${n * 30 + k}`, n * 30 + k)) });
          await w.meetings.putSegments('m1', Array.from({ length: 60 }, (_, n) => segment(n + 1, BULK.slice(0, 20_000))));
          expect(await w.meetings.deleteMeeting('m1')).toBe(true);
          expect(await w.meetings.listItems('m1')).toEqual([]);
          expect(await w.meetings.listSegments('m1')).toEqual([]);
          expect(await w.meetings.listPendingDeletions()).toEqual([]);
        });
      });
    });

    describe('ConnectionRepository', () => {
      const conn = (connectionId: string, meetingId = 'm1') => ({ connectionId, meetingId, peer: `peer-${connectionId}`, name: `Name ${connectionId}` });

      it('registers, reads, lists and removes connections', async () => {
        expect(await w.connections.getConnection('c1')).toBeUndefined();
        await w.connections.addConnection(conn('c1'));
        await w.connections.addConnection(conn('c2'));
        await w.connections.addConnection(conn('c3', 'm2'));
        expect(await w.connections.getConnection('c1')).toEqual(conn('c1'));
        expect((await w.connections.listConnections('m1')).sort((a, b) => a.connectionId.localeCompare(b.connectionId))).toEqual([conn('c1'), conn('c2')]);
        expect(await w.connections.listConnections('m2')).toEqual([conn('c3', 'm2')]);
        expect(await w.connections.listConnections('nobody')).toEqual([]);
        expect(await w.connections.removeConnection('c1')).toEqual(conn('c1'));
        expect(await w.connections.getConnection('c1')).toBeUndefined();
        expect(await w.connections.listConnections('m1')).toEqual([conn('c2')]);
      });

      it('lists only connections, however much else is stored for the meeting', async () => {
        await w.meetings.createMeeting(newMeeting('m1'), 'notion:b1');
        await write(w.meetings, 'm1', { items: [item('i1', 1)], event: event(1) });
        await w.meetings.putSegments('m1', [segment(1)]);
        await w.connections.addConnection(conn('c1'));
        expect(await w.connections.listConnections('m1')).toEqual([conn('c1')]);
      });

      it('accepts the characters of API Gateway connection ids', async () => {
        await w.connections.addConnection(conn('Zm9v+Ba/r=='));
        expect(await w.connections.getConnection('Zm9v+Ba/r==')).toEqual(conn('Zm9v+Ba/r=='));
        expect(await w.connections.listConnections('m1')).toEqual([conn('Zm9v+Ba/r==')]);
      });

      it('returns undefined when removing an unknown connection, and the stored connection only once', async () => {
        expect(await w.connections.removeConnection('nope')).toBeUndefined();
        await w.connections.addConnection(conn('c1'));
        const removals = await Promise.all([w.connections.removeConnection('c1'), w.connections.removeConnection('c1')]);
        expect(removals.filter((removed) => removed !== undefined)).toEqual([conn('c1')]);
      });

      it('hands out copies', async () => {
        await w.connections.addConnection(conn('c1'));
        ((await w.connections.getConnection('c1')) as { name: string }).name = 'tampered';
        ((await w.connections.listConnections('m1'))[0] as { name: string }).name = 'tampered';
        expect((await w.connections.getConnection('c1'))?.name).toBe('Name c1');
      });

      it('counts the messages of an unauthenticated connection per connection, from 1', async () => {
        expect(await w.connections.countUnauthenticated('u1')).toBe(1);
        expect(await w.connections.countUnauthenticated('u1')).toBe(2);
        expect(await w.connections.countUnauthenticated('u2')).toBe(1);
        expect(await w.connections.countUnauthenticated('u1')).toBe(3);
      });

      describe('countFrame', () => {
        it('knows nothing of a connection that is not registered, and counts nothing for it', async () => {
          expect(await w.connections.countFrame('c1', 1000, 1)).toBeUndefined();
          await w.connections.addConnection(conn('c1'));
          expect((await w.connections.countFrame('c1', 1000, 1))?.frames).toBe(1);
        });

        it('adds the weights within one window and returns the connection', async () => {
          await w.connections.addConnection(conn('c1'));
          expect(await w.connections.countFrame('c1', 1000, 1)).toEqual({ connection: conn('c1'), frames: 1 });
          expect((await w.connections.countFrame('c1', 1000, 5))?.frames).toBe(6);
          expect((await w.connections.countFrame('c1', 1000, 2))?.frames).toBe(8);
        });

        it('starts again at the weight when the window is another one, in either direction', async () => {
          await w.connections.addConnection(conn('c1'));
          await w.connections.countFrame('c1', 1000, 4);
          expect((await w.connections.countFrame('c1', 2000, 3))?.frames).toBe(3);
          expect((await w.connections.countFrame('c1', 2000, 1))?.frames).toBe(4);
          expect((await w.connections.countFrame('c1', 1000, 2))?.frames).toBe(2);
        });

        it('counts per connection', async () => {
          await w.connections.addConnection(conn('c1'));
          await w.connections.addConnection(conn('c2'));
          await w.connections.countFrame('c1', 1000, 4);
          expect((await w.connections.countFrame('c2', 1000, 1))?.frames).toBe(1);
          expect((await w.connections.countFrame('c1', 1000, 1))?.frames).toBe(5);
        });

        it('does not count for a connection that was removed, and does not bring it back', async () => {
          await w.connections.addConnection(conn('c1'));
          await w.connections.countFrame('c1', 1000, 4);
          await w.connections.removeConnection('c1');
          expect(await w.connections.countFrame('c1', 1000, 1)).toBeUndefined();
          expect(await w.connections.countFrame('c1', 2000, 1)).toBeUndefined();
          expect(await w.connections.getConnection('c1')).toBeUndefined();
        });

        it('starts from zero for a connection that registers again under the same id', async () => {
          await w.connections.addConnection(conn('c1'));
          await w.connections.countFrame('c1', 1000, 4);
          await w.connections.addConnection(conn('c1'));
          expect((await w.connections.countFrame('c1', 1000, 1))?.frames).toBe(1);
        });

        it('forgets the count together with the connection', async () => {
          await w.connections.addConnection(conn('c1'));
          await w.connections.countFrame('c1', 1000, 4);
          await w.connections.removeConnection('c1');
          await w.connections.addConnection(conn('c1'));
          expect((await w.connections.countFrame('c1', 1000, 1))?.frames).toBe(1);
        });
      });
    });

    describe('ConfigStore', () => {
      it('stores, replaces and deletes values', async () => {
        expect(await w.config.get('k')).toBeUndefined();
        await w.config.set('k', 'one');
        expect(await w.config.get('k')).toBe('one');
        await w.config.set('k', 'two');
        expect(await w.config.get('k')).toBe('two');
        await w.config.delete('k');
        expect(await w.config.get('k')).toBeUndefined();
        await w.config.delete('k');
        await w.config.delete('never-set');
      });

      it('stores an empty value as a value', async () => {
        await w.config.set('k', '');
        expect(await w.config.get('k')).toBe('');
        expect(await w.config.setIfAbsent('k', 'x')).toBe(false);
        expect(await w.config.list('k')).toEqual([{ key: 'k', value: '' }]);
      });

      describe('setIfAbsent', () => {
        it('writes only when nothing is stored, and then leaves the first value', async () => {
          expect(await w.config.setIfAbsent('k', 'first')).toBe(true);
          expect(await w.config.setIfAbsent('k', 'second')).toBe(false);
          expect(await w.config.get('k')).toBe('first');
          await w.config.delete('k');
          expect(await w.config.setIfAbsent('k', 'third')).toBe(true);
          expect(await w.config.get('k')).toBe('third');
        });

        it('lets exactly one of two concurrent callers write', async () => {
          const results = await Promise.all([w.config.setIfAbsent('k', 'a'), w.config.setIfAbsent('k', 'b')]);
          expect(results.filter(Boolean)).toHaveLength(1);
          expect(await w.config.get('k')).toBe(results[0] ? 'a' : 'b');
        });

        it('holds the key until the entry expires; then the next caller may take it', async () => {
          expect(await w.config.setIfAbsent('lock', 'a', 60)).toBe(true);
          w.clock.advance(59);
          expect(await w.config.setIfAbsent('lock', 'b', 60)).toBe(false);
          expect(await w.config.get('lock')).toBe('a');
          w.clock.advance(1);
          expect(await w.config.get('lock')).toBeUndefined();
          expect(await w.config.setIfAbsent('lock', 'b', 60)).toBe(true);
          expect(await w.config.get('lock')).toBe('b');
          // The new entry has its own full lifetime.
          w.clock.advance(59);
          expect(await w.config.get('lock')).toBe('b');
        });

        it('keeps an entry without a TTL for good', async () => {
          await w.config.setIfAbsent('k', 'v');
          w.clock.advance(10 * 365 * 24 * 3600);
          expect(await w.config.get('k')).toBe('v');
          expect(await w.config.setIfAbsent('k', 'other')).toBe(false);
        });

        it('is refused for a key that a live counter holds', async () => {
          await w.config.increment('n', 60);
          expect(await w.config.setIfAbsent('n', 'v')).toBe(false);
          w.clock.advance(60);
          expect(await w.config.setIfAbsent('n', 'v')).toBe(true);
        });
      });

      describe('TTL of set', () => {
        it('expires a value after its TTL for get and list; a value without TTL does not expire', async () => {
          await w.config.set('a', 'short', 10);
          await w.config.set('b', 'forever');
          w.clock.advance(9);
          expect(await w.config.get('a')).toBe('short');
          expect(await w.config.list('')).toEqual([
            { key: 'a', value: 'short' },
            { key: 'b', value: 'forever' },
          ]);
          w.clock.advance(1);
          expect(await w.config.get('a')).toBeUndefined();
          expect(await w.config.list('')).toEqual([{ key: 'b', value: 'forever' }]);
        });

        it('replaces the lifetime: a value set again without a TTL no longer expires, and a new TTL starts over', async () => {
          await w.config.set('a', 'v1', 10);
          await w.config.set('a', 'v2');
          w.clock.advance(100);
          expect(await w.config.get('a')).toBe('v2');
          await w.config.set('a', 'v3', 10);
          w.clock.advance(6);
          await w.config.set('a', 'v4', 10);
          w.clock.advance(6);
          expect(await w.config.get('a')).toBe('v4');
        });
      });

      describe('list', () => {
        it('lists the keys that start with the prefix, with their values, in key order', async () => {
          for (const key of ['push.b', 'push.a', 'push2', 'other', 'Push.c', 'push:d', 'push-e']) await w.config.set(key, `v-${key}`);
          expect(await w.config.list('push.')).toEqual([
            { key: 'push.a', value: 'v-push.a' },
            { key: 'push.b', value: 'v-push.b' },
          ]);
          expect((await w.config.list('push')).map((e) => e.key)).toEqual(['push-e', 'push.a', 'push.b', 'push2', 'push:d']);
          expect((await w.config.list('')).map((e) => e.key)).toEqual(['Push.c', 'other', 'push-e', 'push.a', 'push.b', 'push2', 'push:d']);
          expect(await w.config.list('nothing')).toEqual([]);
        });

        it('does not list deleted values or counters', async () => {
          await w.config.set('x.a', '1');
          await w.config.set('x.b', '2');
          await w.config.increment('x.n', 60);
          await w.config.delete('x.a');
          expect(await w.config.list('x.')).toEqual([{ key: 'x.b', value: '2' }]);
        });
      });

      describe('increment', () => {
        it('counts from 1, per key', async () => {
          expect(await w.config.increment('a', 60)).toBe(1);
          expect(await w.config.increment('a', 60)).toBe(2);
          expect(await w.config.increment('b', 60)).toBe(1);
          expect(await w.config.increment('a', 60)).toBe(3);
        });

        it('counts every call of concurrent callers', async () => {
          const counts = await Promise.all([w.config.increment('a', 60), w.config.increment('a', 60), w.config.increment('a', 60)]);
          expect([...counts].sort()).toEqual([1, 2, 3]);
        });

        it('expires at the time set when the counter was created, however often it is counted, and then starts again at 1', async () => {
          expect(await w.config.increment('a', 10)).toBe(1);
          w.clock.advance(6);
          expect(await w.config.increment('a', 10)).toBe(2);
          w.clock.advance(3);
          expect(await w.config.increment('a', 10)).toBe(3);
          w.clock.advance(1);
          expect(await w.config.increment('a', 10)).toBe(1);
          w.clock.advance(9);
          expect(await w.config.increment('a', 10)).toBe(2);
        });

        it('is not a value: get and list do not see it, and delete takes it away', async () => {
          await w.config.increment('a', 60);
          expect(await w.config.get('a')).toBeUndefined();
          expect(await w.config.list('')).toEqual([]);
          await w.config.delete('a');
          expect(await w.config.increment('a', 60)).toBe(1);
        });
      });
    });
  });
}
