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
import { InvalidKeyError } from './keys.js';
import { InvalidPageError } from './listing.js';
import { DEFAULT_ORG_ID, InvalidOrgIdError } from './org.js';
import type { ConnectionRepository, MeetingRepository, SystemConfigStore } from './ports.js';
import { card, meeting as fixtureMeeting } from './fixture.test.helper.js';
import type { BoardEvent, BoardItem, Meeting, TranscriptSegment } from './types.js';

export interface ContractWorld {
  meetings: MeetingRepository;
  connections: ConnectionRepository;
  config: SystemConfigStore;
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
/** Values that must never be taken for an org id: each could otherwise end, leave or widen a storage key. */
const HOSTILE_ORG_IDS = ['', '#', 'a#b', 'default#', 'default#x', 'a/b', '../a', 'a:b', 'a.b', 'a b', ' a', 'a\n', 'é', 'x'.repeat(65)];
/** The outcome of `run`, whether it throws at once or rejects. */
const failure = (run: () => unknown): Promise<unknown> =>
  (async () => run())().then(
    () => undefined,
    (error: unknown) => error,
  );
/** A creation time `minutes` after the start of the test day. */
const createdAt = (minutes: number): string => new Date(Date.UTC(2026, 11, 15, 0, minutes)).toISOString();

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

/** Expects `run` to be refused as something that must not become part of a key. */
async function refusedKey(run: () => unknown, kind = 'config key'): Promise<void> {
  const error = await failure(run);
  expect(error).toBeInstanceOf(InvalidKeyError);
  expect(error).toMatchObject({ kind });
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
        const sourceKey = 'slack:T0123ABCD-C0123456789ABCDEFGHJ-176722560000-000001';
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

      it('binds the meeting of an account to its Notion block (the key the application makes for one, with the longest org id)', async () => {
        const orgId = `org_${'o'.repeat(60)}`;
        const source = { type: 'notion' as const, pageId: '11111111-2222-4333-8444-555555555555', blockId: '99999999-2222-4333-8444-555555555555' };
        const sourceKey = `org:${orgId}:notion:${source.blockId}`;
        const m = newMeeting('m1', { orgId, source });
        expect(await w.meetings.createMeeting(m, sourceKey)).toBe(true);
        expect(await w.meetings.findMeetingIdBySource(sourceKey)).toBe('m1');
        expect(await w.meetings.findMeetingIdBySource(`notion:${source.blockId}`)).toBeUndefined();
        expect(await w.meetings.createMeeting(newMeeting('m2', { orgId, source }), sourceKey)).toBe(false);
        // What the application remembers of the deleted board of an account, in the account's key space.
        await w.config.forOrg(orgId).set(`deleted-source:${sourceKey}`, 'deleted', 3600);
        expect(await w.config.forOrg(orgId).get(`deleted-source:${sourceKey}`)).toBe('deleted');
        expect(await w.meetings.deleteMeeting('m1')).toBe(true);
        expect(await w.meetings.findMeetingIdBySource(sourceKey)).toBeUndefined();
      });

      it('refuses, before anything is written, whatever must not become part of a key', async () => {
        const refused = (kind: string, run: () => unknown): Promise<void> => refusedKey(run, kind);
        await w.meetings.createMeeting(newMeeting('m1'), undefined);
        for (const id of ['', 'm#1', 'a:b', 'x'.repeat(65)]) {
          await refused('meeting id', () => w.meetings.createMeeting(newMeeting(id), undefined));
          await refused('meeting id', () => w.meetings.getMeeting(id));
          await refused('meeting id', () => w.meetings.commit(newMeeting(id, { writeCount: 1 }), 0, []));
          await refused('meeting id', () => w.meetings.listItems(id));
          await refused('meeting id', () => w.meetings.listSegments(id));
          await refused('meeting id', () => w.meetings.putSegments(id, [segment(1)]));
          await refused('meeting id', () => w.meetings.listEvents(id, 0, 10));
          await refused('meeting id', () => w.meetings.deleteEvents(id));
          await refused('meeting id', () => w.meetings.deleteMeeting(id));
          await refused('meeting id', () => w.connections.addConnection({ connectionId: 'c1', meetingId: id, peer: 'p', name: 'n' }));
          await refused('meeting id', () => w.connections.listConnections(id));
        }
        for (const sourceKey of ['', 'notion', 'notion:b#1', 'notion:b1:c', 'org:a:b:notion:c', `notion:${'x'.repeat(154)}`]) {
          await refused('source key', () => w.meetings.createMeeting(newMeeting('m2'), sourceKey));
          await refused('source key', () => w.meetings.findMeetingIdBySource(sourceKey));
        }
        for (const id of ['', 'i#1', 'x'.repeat(41)]) {
          await refused('item id', () => w.meetings.commit(newMeeting('m1', { writeCount: 1 }), 0, [item(id, 1)]));
          await refused('item id', () => w.meetings.commit(newMeeting('m1', { writeCount: 1 }), 0, [], undefined, [id]));
        }
        await refused('revision', () => w.meetings.commit(newMeeting('m1', { writeCount: 1 }), 0, [], event(-1)));
        await refused('revision', () => w.meetings.listEvents('m1', -2, 10));
        expect(await w.meetings.listEvents('m1', 99_999_999, 10)).toEqual([]);
        await refused('revision', () => w.meetings.listEvents('m1', 100_000_000, 10));
        await refused('segment sequence', () => w.meetings.putSegments('m1', [segment(1.5)]));
        for (const connectionId of ['', 'c#1', 'x'.repeat(129)]) {
          await refused('connection id', () => w.connections.addConnection({ connectionId, meetingId: 'm1', peer: 'p', name: 'n' }));
          await refused('connection id', () => w.connections.getConnection(connectionId));
          await refused('connection id', () => w.connections.removeConnection(connectionId));
          await refused('connection id', () => w.connections.countUnauthenticated(connectionId));
          await refused('connection id', () => w.connections.countFrame(connectionId, 1000, 1));
        }
        for (const space of [w.config, w.config.forOrg('acme')]) {
          for (const key of ['', 'k#1', 'k 1', 'x'.repeat(201)]) {
            await refused('config key', () => space.get(key));
            await refused('config key', () => space.set(key, 'v'));
            await refused('config key', () => space.setIfAbsent(key, 'v'));
            await refused('config key', () => space.delete(key));
            await refused('config key', () => space.deleteIfEquals(key, 'v'));
            await refused('config key', () => space.increment(key, 60));
            await refused('config key', () => space.counter(key));
            await refused('config key', () => space.advance(key, 0, 1, 'total', 60));
            await refused('config key', () => space.advance('part', 0, 1, key, 60));
          }
          for (const prefix of ['k#', 'k k', 'x'.repeat(201)]) await refused('config key prefix', () => space.list(prefix));
          expect(await space.list('')).toEqual([]);
          expect(await space.counter('part')).toBe(0);
        }
        // Nothing of what was refused is there.
        expect(await w.meetings.getMeeting('m2')).toBeUndefined();
        expect((await w.meetings.getMeeting('m1'))?.writeCount).toBe(0);
        expect(await w.meetings.listItems('m1')).toEqual([]);
        expect(await w.meetings.listSegments('m1')).toEqual([]);
        expect(await w.connections.listConnections('m1')).toEqual([]);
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

      describe('the org of a meeting', () => {
        it('is stored with the meeting, for the default org and for any other', async () => {
          await w.meetings.createMeeting(newMeeting('m1'), undefined);
          await w.meetings.createMeeting(newMeeting('m2', { orgId: 'acme' }), undefined);
          expect((await w.meetings.getMeeting('m1'))?.orgId).toBe(DEFAULT_ORG_ID);
          expect((await w.meetings.getMeeting('m2'))?.orgId).toBe('acme');
        });

        it('never changes: a commit that carries another org stores nothing at all (false), whichever way it tries to move the meeting', async () => {
          await w.meetings.createMeeting(newMeeting('m1', { orgId: 'acme' }), undefined);
          await w.meetings.createMeeting(newMeeting('m2'), undefined);
          for (const [id, orgId] of [['m1', 'other'], ['m1', DEFAULT_ORG_ID], ['m2', 'acme'], ['m1', ''], ['m1', 'acme#x']] as const) {
            const before = (await w.meetings.getMeeting(id)) as Meeting;
            const moved = { ...before, orgId, title: 'moved', writeCount: before.writeCount + 1 };
            expect(await w.meetings.commit(moved, before.writeCount, [item('i1', 1)], event(1), ['i9']), `${id} -> ${orgId}`).toBe(false);
            expect(await w.meetings.getMeeting(id)).toEqual(before);
            expect(await w.meetings.listItems(id)).toEqual([]);
            expect(await w.meetings.listEvents(id, 0, 10)).toEqual([]);
          }
          expect(ids((await w.meetings.listMeetings('acme', 10)).meetings)).toEqual(['m1']);
          expect(ids((await w.meetings.listMeetings(DEFAULT_ORG_ID, 10)).meetings)).toEqual(['m2']);
          expect((await w.meetings.listMeetings('other', 10)).meetings).toEqual([]);
        });

        it('stays what it was through ordinary commits, which go on working', async () => {
          await w.meetings.createMeeting(newMeeting('m1', { orgId: 'acme' }), undefined);
          await w.meetings.createMeeting(newMeeting('m2'), undefined);
          expect(await write(w.meetings, 'm1', { items: [item('i1', 1)] })).toBe(true);
          expect(await write(w.meetings, 'm1', { status: 'ended' })).toBe(true);
          expect(await write(w.meetings, 'm2', { items: [item('i1', 1)] })).toBe(true);
          expect(await w.meetings.getMeeting('m1')).toMatchObject({ orgId: 'acme', writeCount: 2, status: 'ended' });
          expect(await w.meetings.getMeeting('m2')).toMatchObject({ orgId: DEFAULT_ORG_ID, writeCount: 1 });
        });

        it.each(HOSTILE_ORG_IDS)('refuses to create a meeting for the org id %j, and stores nothing of it', async (orgId) => {
          expect(await failure(() => w.meetings.createMeeting(newMeeting('m1', { orgId }), 'notion:b1'))).toBeInstanceOf(InvalidOrgIdError);
          expect(await w.meetings.getMeeting('m1')).toBeUndefined();
          expect(await w.meetings.findMeetingIdBySource('notion:b1')).toBeUndefined();
          expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
        });

        it('refuses to create a meeting whose creation time has not the stored form (it orders the list of its org)', async () => {
          for (const bad of ['', 'yesterday', '2026-12-15', '2026-12-15T00:00:00.000Z#x']) {
            expect(await failure(() => w.meetings.createMeeting(newMeeting('m1', { createdAt: bad }), undefined))).toBeInstanceOf(InvalidPageError);
          }
          expect(await w.meetings.getMeeting('m1')).toBeUndefined();
        });
      });

      describe('listMeetings: the meetings of one org', () => {
        /** Meetings `a1..aN` of org `orgId`, created one minute after the other. */
        async function createMany(orgId: string, prefix: string, count: number, firstMinute = 0): Promise<void> {
          for (let n = 1; n <= count; n += 1) {
            await w.meetings.createMeeting(newMeeting(`${prefix}${n}`, { orgId, createdAt: createdAt(firstMinute + n) }), undefined);
          }
        }

        /** Every page of the org, `limit` meetings at a time. */
        async function pages(orgId: string, limit: number): Promise<string[][]> {
          const all: string[][] = [];
          let cursor: string | undefined;
          do {
            const page = await w.meetings.listMeetings(orgId, limit, cursor);
            all.push(ids(page.meetings));
            cursor = page.next;
            expect(all.length).toBeLessThan(50);
          } while (cursor !== undefined);
          return all;
        }

        it('is empty, without a next page, for an org that has no meeting', async () => {
          expect(await w.meetings.listMeetings('acme', 10)).toEqual({ meetings: [] });
          expect(await w.meetings.listMeetings(DEFAULT_ORG_ID, 10)).toEqual({ meetings: [] });
        });

        it('lists the meetings as they are stored now, newest first', async () => {
          await createMany('acme', 'a', 3);
          await write(w.meetings, 'a2', { status: 'ended' });
          const { meetings, next } = await w.meetings.listMeetings('acme', 10);
          expect(next).toBeUndefined();
          expect(meetings).toEqual([await w.meetings.getMeeting('a3'), await w.meetings.getMeeting('a2'), await w.meetings.getMeeting('a1')]);
          expect(meetings.map((m) => m.status)).toEqual(['live', 'ended', 'live']);
        });

        it('orders by creation time and not by id or by the order of writing; meetings of the same moment by id', async () => {
          await w.meetings.createMeeting(newMeeting('z', { createdAt: createdAt(1) }), undefined);
          await w.meetings.createMeeting(newMeeting('a', { createdAt: createdAt(3) }), undefined);
          await w.meetings.createMeeting(newMeeting('m', { createdAt: createdAt(2) }), undefined);
          await w.meetings.createMeeting(newMeeting('k', { createdAt: createdAt(2) }), undefined);
          expect(await pages(DEFAULT_ORG_ID, 10)).toEqual([['a', 'm', 'k', 'z']]);
          expect(await pages(DEFAULT_ORG_ID, 1)).toEqual([['a'], ['m'], ['k'], ['z']]);
        });

        it('pages: at most `limit` meetings, a next page exactly while there are more, every meeting once', async () => {
          await createMany('acme', 'a', 5);
          expect(await pages('acme', 2)).toEqual([['a5', 'a4'], ['a3', 'a2'], ['a1']]);
          expect(await pages('acme', 5)).toEqual([['a5', 'a4', 'a3', 'a2', 'a1']]);
          expect(await pages('acme', 4)).toEqual([['a5', 'a4', 'a3', 'a2'], ['a1']]);
          expect(await pages('acme', 100)).toEqual([['a5', 'a4', 'a3', 'a2', 'a1']]);
          const first = await w.meetings.listMeetings('acme', 2);
          expect(first.next).toEqual(expect.any(String));
          // The same cursor gives the same page again.
          expect(ids((await w.meetings.listMeetings('acme', 2, first.next)).meetings)).toEqual(['a3', 'a2']);
          expect(ids((await w.meetings.listMeetings('acme', 3, first.next)).meetings)).toEqual(['a3', 'a2', 'a1']);
        });

        it('never lists a meeting of another org, on any page', async () => {
          // The two orgs' meetings alternate in time, so that each is next to the other's in any common order.
          for (let n = 1; n <= 4; n += 1) {
            await w.meetings.createMeeting(newMeeting(`a${n}`, { orgId: 'acme', createdAt: createdAt(2 * n) }), undefined);
            await w.meetings.createMeeting(newMeeting(`b${n}`, { orgId: 'beta', createdAt: createdAt(2 * n + 1) }), undefined);
          }
          await w.meetings.createMeeting(newMeeting('d1', { createdAt: createdAt(5) }), undefined);
          for (const limit of [1, 2, 3, 100]) {
            expect((await pages('acme', limit)).flat()).toEqual(['a4', 'a3', 'a2', 'a1']);
            expect((await pages('beta', limit)).flat()).toEqual(['b4', 'b3', 'b2', 'b1']);
            expect((await pages(DEFAULT_ORG_ID, limit)).flat()).toEqual(['d1']);
          }
          expect(await w.meetings.listMeetings('gamma', 100)).toEqual({ meetings: [] });
          // An org id that another one merely starts with is another org.
          expect(await w.meetings.listMeetings('acm', 100)).toEqual({ meetings: [] });
          expect(await w.meetings.listMeetings('acmee', 100)).toEqual({ meetings: [] });
          expect(await w.meetings.listMeetings('ACME', 100)).toEqual({ meetings: [] });
        });

        it("only ever reads on in the org that is asked, whatever cursor it is given: another org's cursor shows nothing of that org", async () => {
          for (let n = 1; n <= 4; n += 1) {
            await w.meetings.createMeeting(newMeeting(`a${n}`, { orgId: 'acme', createdAt: createdAt(2 * n) }), undefined);
            await w.meetings.createMeeting(newMeeting(`b${n}`, { orgId: 'beta', createdAt: createdAt(2 * n + 1) }), undefined);
          }
          const acme = await w.meetings.listMeetings('acme', 2);
          expect(ids(acme.meetings)).toEqual(['a4', 'a3']);
          // The cursor is a place in time: in beta's list it stands before b2, and all it shows is beta's.
          const crossed = await w.meetings.listMeetings('beta', 100, acme.next);
          expect(ids(crossed.meetings)).toEqual(['b2', 'b1']);
          expect(await w.meetings.listMeetings('gamma', 100, acme.next)).toEqual({ meetings: [] });
        });

        it('refuses a cursor it did not hand out, a limit outside 1..100 and an org id that is not one', async () => {
          await createMany('acme', 'a', 2);
          for (const cursor of ['', 'a1', 'ORG#beta', '2026-12-15T00:01:00.000Z', '2026-12-15T00:01:00.000Z#a#1', '2026-12-15T00:01:00.000Z#']) {
            expect(await failure(() => w.meetings.listMeetings('acme', 10, cursor)), cursor).toBeInstanceOf(InvalidPageError);
          }
          for (const limit of [0, -1, 101, 1.5, Number.NaN]) {
            expect(await failure(() => w.meetings.listMeetings('acme', limit)), String(limit)).toBeInstanceOf(InvalidPageError);
          }
          for (const orgId of HOSTILE_ORG_IDS) {
            expect(await failure(() => w.meetings.listMeetings(orgId, 10)), orgId).toBeInstanceOf(InvalidOrgIdError);
          }
        });

        it('hands out copies', async () => {
          await createMany('acme', 'a', 1);
          const [listed] = (await w.meetings.listMeetings('acme', 10)).meetings;
          (listed as Meeting).title = 'tampered';
          expect((await w.meetings.listMeetings('acme', 10)).meetings[0]?.title).toBe(fixtureMeeting.title);
        });

        it('does not list a meeting that could not be created: not in the org it was meant for, not in any other', async () => {
          expect(await w.meetings.createMeeting(newMeeting('m1', { orgId: 'acme' }), 'notion:b1')).toBe(true);
          expect(await w.meetings.createMeeting(newMeeting('m1', { orgId: 'beta', createdAt: createdAt(9) }), undefined)).toBe(false);
          expect(await w.meetings.createMeeting(newMeeting('m2', { orgId: 'beta' }), 'notion:b1')).toBe(false);
          expect(await pages('acme', 10)).toEqual([['m1']]);
          expect(await pages('beta', 10)).toEqual([[]]);
        });

        it('no longer lists a meeting from the moment its deletion begins, even one that is cut short; the others stay', async () => {
          await createMany('acme', 'a', 3);
          await write(w.meetings, 'a2', { items: Array.from({ length: 5 }, (_, n) => item(`i${n}`, n)) });
          expect(await w.meetings.deleteMeeting('a2', 1)).toBe(false);
          expect(await pages('acme', 10)).toEqual([['a3', 'a1']]);
          expect(await pages('acme', 1)).toEqual([['a3'], ['a1']]);
          expect(await w.meetings.deleteMeeting('a2')).toBe(true);
          expect(await pages('acme', 10)).toEqual([['a3', 'a1']]);
        });

        it('lists an id that is used again after a deletion only in the org of the meeting that has it now', async () => {
          await w.meetings.createMeeting(newMeeting('m1', { orgId: 'acme' }), undefined);
          await w.meetings.deleteMeeting('m1');
          await w.meetings.createMeeting(newMeeting('m1', { orgId: 'beta', createdAt: createdAt(7) }), undefined);
          expect(await pages('acme', 10)).toEqual([[]]);
          expect(await pages('beta', 10)).toEqual([['m1']]);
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
            expect(await w.meetings.listPendingDeletions()).toEqual(complete ? [] : [{ meetingId: 'm1', orgId: 'default' }]);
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
          expect((await w.meetings.listPendingDeletions()).map((pending) => pending.meetingId).sort()).toEqual(['m1', 'm2']);
          expect(await w.meetings.deleteMeeting('m1')).toBe(true);
          expect(await w.meetings.listPendingDeletions()).toEqual([{ meetingId: 'm2', orgId: 'default' }]);
        });

        it('notes the org of a meeting whose deletion is pending, and keeps it through the calls that carry the deletion on', async () => {
          await w.meetings.createMeeting(newMeeting('m1', { orgId: 'acme' }), undefined);
          await w.meetings.putSegments('m1', Array.from({ length: 6 }, (_, n) => segment(n + 1)));
          await w.meetings.createMeeting(newMeeting('m2'), undefined);
          await w.meetings.putSegments('m2', [segment(1), segment(2)]);
          expect(await w.meetings.deleteMeeting('m1', 2)).toBe(false);
          expect(await w.meetings.deleteMeeting('m2', 1)).toBe(false);
          const pending = async (): Promise<unknown[]> => (await w.meetings.listPendingDeletions()).sort((a, b) => a.meetingId.localeCompare(b.meetingId));
          expect(await pending()).toEqual([{ meetingId: 'm1', orgId: 'acme' }, { meetingId: 'm2', orgId: DEFAULT_ORG_ID }]);
          // The record is gone by now: the org is known from the note alone.
          expect(await w.meetings.deleteMeeting('m1', 2)).toBe(false);
          expect(await pending()).toEqual([{ meetingId: 'm1', orgId: 'acme' }, { meetingId: 'm2', orgId: DEFAULT_ORG_ID }]);
          expect(await w.meetings.deleteMeeting('m1')).toBe(true);
          expect(await pending()).toEqual([{ meetingId: 'm2', orgId: DEFAULT_ORG_ID }]);
        });

        it('notes rows left over without a meeting record (nothing says whose they were) for the default org', async () => {
          await w.meetings.putSegments('ghost', [segment(1), segment(2), segment(3)]);
          expect(await w.meetings.deleteMeeting('ghost', 1)).toBe(false);
          expect(await w.meetings.listPendingDeletions()).toEqual([{ meetingId: 'ghost', orgId: DEFAULT_ORG_ID }]);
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

      describe('counter: reading a counter', () => {
        it('is 0 for a counter that does not exist, and the count of one that does; reading changes nothing', async () => {
          expect(await w.config.counter('a')).toBe(0);
          await w.config.increment('a', 60);
          await w.config.increment('a', 60);
          expect(await w.config.counter('a')).toBe(2);
          expect(await w.config.counter('a')).toBe(2);
          expect(await w.config.counter('b')).toBe(0);
          expect(await w.config.increment('a', 60)).toBe(3);
        });

        it('is 0 for a counter that has expired, and for a key that holds a value', async () => {
          await w.config.increment('a', 10);
          w.clock.advance(9);
          expect(await w.config.counter('a')).toBe(1);
          w.clock.advance(1);
          expect(await w.config.counter('a')).toBe(0);
          await w.config.set('v', '7');
          expect(await w.config.counter('v')).toBe(0);
        });
      });

      describe('advance: moving a part and its total in one step', () => {
        it('moves the part from where it is to the new count and adds the difference to the total', async () => {
          expect(await w.config.advance('part', 0, 60, 'total', 600)).toBe(true);
          expect([await w.config.counter('part'), await w.config.counter('total')]).toEqual([60, 60]);
          expect(await w.config.advance('part', 60, 135, 'total', 600)).toBe(true);
          expect([await w.config.counter('part'), await w.config.counter('total')]).toEqual([135, 135]);
          // Another part of the same total.
          expect(await w.config.advance('other', 0, 5, 'total', 600)).toBe(true);
          expect([await w.config.counter('part'), await w.config.counter('other'), await w.config.counter('total')]).toEqual([135, 5, 140]);
        });

        it('changes nothing when the part is not where the caller says: a step that was done already is not done again', async () => {
          await w.config.advance('part', 0, 60, 'total', 600);
          for (const [from, to] of [[0, 60], [0, 90], [59, 90], [61, 90], [30, 60]] as const) {
            expect(await w.config.advance('part', from, to, 'total', 600), `${from} -> ${to}`).toBe(false);
          }
          expect([await w.config.counter('part'), await w.config.counter('total')]).toEqual([60, 60]);
          // A part that does not exist is at 0, and nowhere else.
          expect(await w.config.advance('new', 1, 2, 'total', 600)).toBe(false);
          expect([await w.config.counter('new'), await w.config.counter('total')]).toEqual([0, 60]);
        });

        it('lets exactly one of several callers make the same step', async () => {
          const done = await Promise.all([1, 2, 3, 4].map(() => w.config.advance('part', 0, 60, 'total', 600)));
          expect(done.filter(Boolean)).toHaveLength(1);
          expect([await w.config.counter('part'), await w.config.counter('total')]).toEqual([60, 60]);
        });

        it('counts every step of callers that move different parts of one total at the same moment', async () => {
          await Promise.all([1, 2, 3, 4, 5].map((n) => w.config.advance(`part${n}`, 0, n * 10, 'total', 600)));
          expect(await w.config.counter('total')).toBe(150);
          await Promise.all([1, 2, 3, 4, 5].map((n) => w.config.advance(`part${n}`, n * 10, n * 10 + 1, 'total', 600)));
          expect(await w.config.counter('total')).toBe(155);
        });

        it('adds to a total that is counted by increment as well', async () => {
          await w.config.increment('total', 600);
          await w.config.advance('part', 0, 3, 'total', 600);
          expect(await w.config.increment('total', 600)).toBe(5);
        });

        it.each([
          [0, 0],
          [5, 5],
          [5, 4],
          [-1, 1],
          [0, 1.5],
          [0.5, 2],
        ])('rejects the step %d -> %d before anything is written', async (from, to) => {
          await expect(w.config.advance('part', from, to, 'total', 600)).rejects.toMatchObject({ name: 'InvalidAdvanceError' });
          expect([await w.config.counter('part'), await w.config.counter('total')]).toEqual([0, 0]);
        });

        it('sets the expiry of each counter when it is created, and never moves it', async () => {
          await w.config.advance('part', 0, 1, 'total', 10);
          w.clock.advance(6);
          await w.config.advance('part', 1, 2, 'total', 10);
          await w.config.advance('late', 0, 1, 'total', 10);
          w.clock.advance(3);
          expect([await w.config.counter('part'), await w.config.counter('late'), await w.config.counter('total')]).toEqual([2, 1, 3]);
          w.clock.advance(1);
          expect([await w.config.counter('part'), await w.config.counter('late'), await w.config.counter('total')]).toEqual([0, 1, 0]);
        });

        it('makes counters, not values: get and list do not see them', async () => {
          await w.config.advance('part', 0, 1, 'total', 600);
          expect([await w.config.get('part'), await w.config.get('total')]).toEqual([undefined, undefined]);
          expect(await w.config.list('')).toEqual([]);
        });
      });

      describe('deleteIfEquals', () => {
        it('removes the value when it is the expected one, and says so', async () => {
          await w.config.set('k', 'mine');
          expect(await w.config.deleteIfEquals('k', 'mine')).toBe(true);
          expect(await w.config.get('k')).toBeUndefined();
          expect(await w.config.setIfAbsent('k', 'next')).toBe(true);
        });

        it('leaves another value where it is, and says so', async () => {
          await w.config.set('k', 'theirs');
          for (const expected of ['mine', 'their', 'theirs ', 'THEIRS', '']) expect(await w.config.deleteIfEquals('k', expected), expected).toBe(false);
          expect(await w.config.get('k')).toBe('theirs');
        });

        it('removes nothing where there is no value, or a counter', async () => {
          expect(await w.config.deleteIfEquals('k', 'mine')).toBe(false);
          await w.config.increment('n', 60);
          expect(await w.config.deleteIfEquals('n', '1')).toBe(false);
          expect(await w.config.counter('n')).toBe(1);
        });

        it('removes an empty value that is expected', async () => {
          await w.config.set('k', '');
          expect(await w.config.deleteIfEquals('k', 'x')).toBe(false);
          expect(await w.config.deleteIfEquals('k', '')).toBe(true);
          expect(await w.config.list('')).toEqual([]);
        });

        it('lets one of two callers remove a value: the other finds it gone', async () => {
          await w.config.set('k', 'mine');
          const removed = await Promise.all([w.config.deleteIfEquals('k', 'mine'), w.config.deleteIfEquals('k', 'mine')]);
          expect([...removed].sort()).toEqual([false, true]);
        });
      });

      describe('deleteIfEquals and expiry', () => {
        it('removes nothing where the value has expired, even while its row may still be stored', async () => {
          await w.config.set('k', 'mine', 60);
          w.clock.advance(61);
          expect(await w.config.deleteIfEquals('k', 'mine')).toBe(false);
          // The key is free: whoever comes next takes it.
          expect(await w.config.setIfAbsent('k', 'theirs')).toBe(true);
          expect(await w.config.get('k')).toBe('theirs');
        });
      });

      describe('replace: a value in place of the one that was read', () => {
        it('stores the new value only where the expected one is stored', async () => {
          await w.config.set('k', 'old');
          expect(await w.config.replace('k', 'other', 'new')).toBe(false);
          expect(await w.config.get('k')).toBe('old');
          expect(await w.config.replace('k', 'old', 'new')).toBe(true);
          expect(await w.config.get('k')).toBe('new');
          expect(await w.config.replace('k', 'old', 'newer')).toBe(false);
          expect(await w.config.list('')).toEqual([{ key: 'k', value: 'new' }]);
        });

        it('never brings back what is gone: no value, a removed one, an expired one and a counter stay as they are', async () => {
          expect(await w.config.replace('k', '', 'new')).toBe(false);
          await w.config.set('k', 'old');
          await w.config.delete('k');
          expect(await w.config.replace('k', 'old', 'new')).toBe(false);
          await w.config.set('k', 'old', 60);
          w.clock.advance(61);
          expect(await w.config.replace('k', 'old', 'new')).toBe(false);
          expect(await w.config.get('k')).toBeUndefined();
          await w.config.increment('n', 60);
          expect(await w.config.replace('n', '1', 'new')).toBe(false);
          expect(await w.config.counter('n')).toBe(1);
          expect(await w.config.list('')).toEqual([]);
        });

        it('keeps the expiry of the value it replaces', async () => {
          await w.config.set('k', 'old', 60);
          w.clock.advance(30);
          expect(await w.config.replace('k', 'old', 'new')).toBe(true);
          w.clock.advance(29);
          expect(await w.config.get('k')).toBe('new');
          w.clock.advance(2);
          expect(await w.config.get('k')).toBeUndefined();
        });

        it('lets one of two callers replace a value: the other changes nothing', async () => {
          await w.config.set('k', 'old');
          const replaced = await Promise.all([w.config.replace('k', 'old', 'one'), w.config.replace('k', 'old', 'two')]);
          expect([...replaced].sort()).toEqual([false, true]);
          expect(await w.config.get('k')).toBe(replaced[0] ? 'one' : 'two');
        });

        it('replaces only in its own key space', async () => {
          const acme = w.config.forOrg('acme');
          await w.config.set('k', 'old');
          expect(await acme.replace('k', 'old', 'new')).toBe(false);
          await acme.set('k', 'old');
          expect(await acme.replace('k', 'old', 'new')).toBe(true);
          expect([await w.config.get('k'), await acme.get('k')]).toEqual(['old', 'new']);
          await refusedKey(() => acme.replace('k#1', 'old', 'new'));
        });
      });

      describe('keys: everything that is stored, values and counters alike', () => {
        it('names every key with the prefix that holds a value or a counter, sorted, and none that expired', async () => {
          expect(await w.config.keys('')).toEqual([]);
          await w.config.set('b:value', 'v');
          await w.config.increment('b:counter', 60);
          await w.config.advance('a:part', 0, 5, 'a:total', 60);
          await w.config.set('c:short', 'v', 30);
          expect(await w.config.keys('')).toEqual(['a:part', 'a:total', 'b:counter', 'b:value', 'c:short']);
          expect(await w.config.keys('b:')).toEqual(['b:counter', 'b:value']);
          w.clock.advance(31);
          expect(await w.config.keys('')).toEqual(['a:part', 'a:total', 'b:counter', 'b:value']);
          w.clock.advance(30);
          expect(await w.config.keys('')).toEqual(['b:value']);
          await w.config.delete('b:value');
          expect(await w.config.keys('')).toEqual([]);
        });

        it('names the keys of its own key space only, and a counter can be removed like a value', async () => {
          const acme = w.config.forOrg('acme');
          await w.config.increment('n', 60);
          await acme.increment('usage:2026-12:seconds', 60);
          expect(await acme.keys('')).toEqual(['usage:2026-12:seconds']);
          expect(await w.config.keys('')).toEqual(['n']);
          await acme.delete('usage:2026-12:seconds');
          expect(await acme.keys('')).toEqual([]);
          expect(await acme.counter('usage:2026-12:seconds')).toBe(0);
          await refusedKey(() => acme.keys('k#'), 'config key prefix');
        });
      });

      describe('forOrg: the key space of one org', () => {
        it('moves, reads and conditionally deletes in its own key space only', async () => {
          const [acme, beta] = [w.config.forOrg('acme'), w.config.forOrg('beta')];
          await acme.advance('part', 0, 60, 'total', 600);
          expect([await acme.counter('total'), await beta.counter('total'), await w.config.counter('total')]).toEqual([60, 0, 0]);
          expect(await beta.advance('part', 60, 70, 'total', 600)).toBe(false);
          expect(await beta.advance('part', 0, 7, 'total', 600)).toBe(true);
          expect(await w.config.advance('part', 0, 9, 'total', 600)).toBe(true);
          expect([await acme.counter('part'), await beta.counter('part'), await w.config.counter('part')]).toEqual([60, 7, 9]);
          expect([await acme.counter('total'), await beta.counter('total'), await w.config.counter('total')]).toEqual([60, 7, 9]);
          await acme.set('k', 'same');
          await beta.set('k', 'same');
          await w.config.set('k', 'same');
          expect(await acme.deleteIfEquals('k', 'same')).toBe(true);
          expect([await acme.get('k'), await beta.get('k'), await w.config.get('k')]).toEqual([undefined, 'same', 'same']);
        });

        it('reads nothing of what another org or the system stored under the same key', async () => {
          const [acme, beta] = [w.config.forOrg('acme'), w.config.forOrg('beta')];
          await w.config.set('k', 'system');
          expect(await acme.get('k')).toBeUndefined();
          await acme.set('k', 'acme');
          expect(await beta.get('k')).toBeUndefined();
          await beta.set('k', 'beta');
          expect([await w.config.get('k'), await acme.get('k'), await beta.get('k')]).toEqual(['system', 'acme', 'beta']);
        });

        it('replaces and deletes only its own entry', async () => {
          const [acme, beta] = [w.config.forOrg('acme'), w.config.forOrg('beta')];
          for (const space of [w.config, acme, beta]) await space.set('k', 'first');
          await acme.set('k', 'second');
          expect([await w.config.get('k'), await acme.get('k'), await beta.get('k')]).toEqual(['first', 'second', 'first']);
          await acme.delete('k');
          expect([await w.config.get('k'), await acme.get('k'), await beta.get('k')]).toEqual(['first', undefined, 'first']);
          await w.config.delete('k');
          expect([await w.config.get('k'), await acme.get('k'), await beta.get('k')]).toEqual([undefined, undefined, 'first']);
          await beta.delete('k');
          expect(await beta.get('k')).toBeUndefined();
        });

        it('takes a key with setIfAbsent whoever else holds the same key elsewhere, and holds it only there', async () => {
          const [acme, beta] = [w.config.forOrg('acme'), w.config.forOrg('beta')];
          expect(await w.config.setIfAbsent('k', 'system')).toBe(true);
          expect(await acme.setIfAbsent('k', 'acme')).toBe(true);
          expect(await beta.setIfAbsent('k', 'beta')).toBe(true);
          expect(await acme.setIfAbsent('k', 'again')).toBe(false);
          expect([await w.config.get('k'), await acme.get('k'), await beta.get('k')]).toEqual(['system', 'acme', 'beta']);
        });

        it('lists by prefix only what the org itself stored, also with the empty prefix', async () => {
          const [acme, beta] = [w.config.forOrg('acme'), w.config.forOrg('beta')];
          await w.config.set('push:s', 'system');
          await acme.set('push:a1', 'A1');
          await acme.set('push:a2', 'A2');
          await acme.set('other', 'A3');
          await beta.set('push:b1', 'B1');
          expect(await acme.list('push:')).toEqual([{ key: 'push:a1', value: 'A1' }, { key: 'push:a2', value: 'A2' }]);
          expect(await acme.list('')).toEqual([{ key: 'other', value: 'A3' }, { key: 'push:a1', value: 'A1' }, { key: 'push:a2', value: 'A2' }]);
          expect(await beta.list('push:')).toEqual([{ key: 'push:b1', value: 'B1' }]);
          expect(await beta.list('')).toEqual([{ key: 'push:b1', value: 'B1' }]);
          expect(await w.config.list('')).toEqual([{ key: 'push:s', value: 'system' }]);
          expect(await w.config.forOrg('gamma').list('')).toEqual([]);
        });

        it('counts per org', async () => {
          const [acme, beta] = [w.config.forOrg('acme'), w.config.forOrg('beta')];
          expect(await acme.increment('n', 60)).toBe(1);
          expect(await acme.increment('n', 60)).toBe(2);
          expect(await beta.increment('n', 60)).toBe(1);
          expect(await w.config.increment('n', 60)).toBe(1);
          expect(await acme.increment('n', 60)).toBe(3);
        });

        it("cannot name another org's entries through a key or a prefix that spells out an org", async () => {
          const acme = w.config.forOrg('acme');
          await w.config.forOrg('beta').set('k', 'beta');
          await w.config.set('k', 'system');
          for (const key of ['beta:k', 'beta.k', 'org:beta:k', 'beta', 'k']) {
            expect(await acme.get(key).catch(() => undefined), key).toBeUndefined();
            expect(await acme.list(key).catch(() => []), key).toEqual([]);
          }
        });

        it('is one key space per org id, however often it is asked for, and another for an id that differs in anything', async () => {
          await w.config.forOrg('acme').set('k', 'v');
          await w.config.forOrg('acme').increment('n', 60);
          expect(await w.config.forOrg('acme').get('k')).toBe('v');
          expect(await w.config.forOrg('acme').increment('n', 60)).toBe(2);
          for (const other of ['acm', 'acmee', 'ACME', 'acme_', 'acme-']) {
            expect(await w.config.forOrg(other).get('k'), other).toBeUndefined();
            expect(await w.config.forOrg(other).list(''), other).toEqual([]);
          }
        });

        it('expires its entries by the same clock', async () => {
          const acme = w.config.forOrg('acme');
          await acme.set('k', 'v', 10);
          expect(await acme.setIfAbsent('k', 'w', 10)).toBe(false);
          w.clock.advance(10);
          expect(await acme.get('k')).toBeUndefined();
          expect(await acme.list('')).toEqual([]);
          expect(await acme.setIfAbsent('k', 'w', 10)).toBe(true);
          expect(await acme.increment('n', 10)).toBe(1);
          w.clock.advance(10);
          expect(await acme.increment('n', 10)).toBe(1);
        });

        it('is, for the default org, the system-wide key space itself: what was stored before there were orgs is its', async () => {
          const legacy = w.config.forOrg(DEFAULT_ORG_ID);
          await w.config.set('push:t1', 'stored before');
          await w.config.increment('pushcount:t1', 60);
          expect(await legacy.get('push:t1')).toBe('stored before');
          expect(await legacy.list('push:')).toEqual([{ key: 'push:t1', value: 'stored before' }]);
          expect(await legacy.increment('pushcount:t1', 60)).toBe(2);
          await legacy.set('push:t2', 'stored after');
          expect(await w.config.get('push:t2')).toBe('stored after');
          await legacy.delete('push:t1');
          expect(await w.config.get('push:t1')).toBeUndefined();
          // And no other org sees any of it.
          expect(await w.config.forOrg('acme').list('')).toEqual([]);
        });

        it.each(HOSTILE_ORG_IDS)('refuses the org id %j', async (orgId) => {
          expect(await failure(() => w.config.forOrg(orgId))).toBeInstanceOf(InvalidOrgIdError);
        });
      });
    });
  });
}
