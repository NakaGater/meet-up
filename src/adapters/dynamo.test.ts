/**
 * What is specific to the DynamoDB adapter and cannot be stated against the ports alone (the ports'
 * behaviour is in repositories.contract.test.helper.ts, run by dynamo.contract.test.ts): which values may
 * become part of a key, when rows are marked to expire, how meetings stored by older versions read, and what
 * a purge leaves alone. Runs on the in-process engine; the few things only an SDK mock can see are in
 * dynamo.sdk.test.ts.
 */
import { GetCommand, PutCommand, QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { card, meeting as fixtureMeeting } from '../core/fixture.test.helper.js';
import type { BoardEvent, BoardItem, Meeting, TranscriptSegment } from '../core/types.js';
import { InvalidPageError } from '../core/listing.js';
import { InvalidOrgIdError } from '../core/org.js';
import { FixedClock } from '../local/memory.js';
import { startEngine, type TestEngine } from './dynalite.test.helper.js';
import { DynamoConfigStore, DynamoConnectionRepository, DynamoMeetingRepository, InvalidKeyError, retentionSeconds } from './dynamo.js';

const DAY = 86_400;
let engine: TestEngine;
beforeAll(async () => {
  engine = await startEngine();
});
afterAll(async () => {
  await engine.close();
});

const meeting = (over: Partial<Meeting> = {}): Meeting => ({
  ...fixtureMeeting,
  id: 'm1',
  status: 'live',
  writeCount: 0,
  createdAt: '2026-11-01T08:30:00.700Z',
  ...over,
});
const item = (id: string, order: number): BoardItem => card({ id, order });
const event = (revision: number): BoardEvent => ({
  revision,
  at: '2026-12-15T00:00:05.000Z',
  by: 'AI',
  items: [],
});
const segment = (seq: number): TranscriptSegment => ({
  seq,
  sourceId: `s${seq}`,
  speaker: '',
  text: `t${seq}`,
});

interface Setup {
  doc: DynamoDBDocumentClient;
  table: string;
  clock: FixedClock;
  meetings: (retentionSecondsSetting: number) => DynamoMeetingRepository;
  connections: DynamoConnectionRepository;
  config: DynamoConfigStore;
  /** The stored row as it is in the table, whatever the ports would make of it. */
  raw: (pk: string, sk: string) => Promise<Record<string, unknown> | undefined>;
}

async function setup(): Promise<Setup> {
  const { doc, table } = await engine.newTable();
  const clock = new FixedClock('2026-12-15T10:00:00.900Z');
  return {
    doc,
    table,
    clock,
    meetings: (retention) => new DynamoMeetingRepository(doc, table, clock, retention),
    connections: new DynamoConnectionRepository(doc, table, clock),
    config: new DynamoConfigStore(doc, table, clock),
    raw: async (pk, sk) =>
      (
        await doc.send(
          new GetCommand({
            TableName: table,
            Key: { pk, sk },
            ConsistentRead: true,
          }),
        )
      ).Item,
  };
}

describe('the engine behind the contract suite', () => {
  it('splits a big partition into several query pages (so the paging tests do page)', async () => {
    const s = await setup();
    const repo = s.meetings(0);
    await repo.createMeeting(meeting(), undefined);
    for (let start = 0; start < 20; start += 10) {
      const items = Array.from({ length: 10 }, (_, n) => ({
        ...item(`i${start + n}`, start + n),
        detail: 'x'.repeat(100_000),
      }));
      await repo.commit(meeting({ writeCount: start / 10 + 1 }), start / 10, items);
    }
    const page = await s.doc.send(
      new QueryCommand({
        TableName: s.table,
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': 'M#m1' },
        ConsistentRead: true,
      }),
    );
    expect(page.LastEvaluatedKey).toBeDefined();
    expect(page.Items?.length).toBeLessThan(21);
    expect(await repo.listItems('m1')).toHaveLength(20);
  });
});

const BULK = 'x'.repeat(100_000);
/** A meeting with `count` items of ~100 kB each, written in batches of ten (a query page of the engine holds about nine). */
async function bigMeeting(s: Setup, count: number, sourceKey?: string): Promise<DynamoMeetingRepository> {
  const repo = s.meetings(0);
  await repo.createMeeting(meeting(), sourceKey);
  for (let start = 0; start < count; start += 10) {
    const items = Array.from({ length: Math.min(10, count - start) }, (_, n) => ({
      ...item(`i${String(start + n).padStart(2, '0')}`, start + n),
      detail: BULK,
    }));
    await repo.commit(meeting({ writeCount: start / 10 + 1 }), start / 10, items);
  }
  return repo;
}

describe('work that spans several pages of the engine', () => {
  it('deleteEvents removes the replay log of a meeting whose events do not fit into one page', async () => {
    const s = await setup();
    const repo = s.meetings(0);
    await repo.createMeeting(meeting(), undefined);
    for (let n = 0; n < 20; n++) {
      await repo.commit(meeting({ writeCount: n + 1 }), n, [], {
        ...event(n),
        items: [{ ...item(`i${n}`, 1), detail: BULK }],
      });
    }
    expect(await repo.listEvents('m1', -1, 100)).toHaveLength(20);
    await repo.deleteEvents('m1');
    expect(await repo.listEvents('m1', -1, 100)).toEqual([]);
  });

  it('deleteMeeting deletes no more rows than its budget in one call, however many pages that takes', async () => {
    const s = await setup();
    const repo = await bigMeeting(s, 20);
    expect(await repo.deleteMeeting('m1', 14)).toBe(false);
    expect(await repo.listItems('m1')).toHaveLength(6);
    expect(await repo.listPendingDeletions()).toEqual([{ meetingId: 'm1', orgId: 'default' }]);
    expect(await repo.deleteMeeting('m1')).toBe(true);
    expect(await repo.listItems('m1')).toEqual([]);
  });

  it('deleteMeeting counts the freed source pointer against its budget', async () => {
    const s = await setup();
    const repo = s.meetings(0);
    await repo.createMeeting(meeting(), 'notion:b1');
    await repo.commit(
      meeting({ writeCount: 1 }),
      0,
      Array.from({ length: 6 }, (_, n) => item(`i${n}`, n)),
    );
    expect(await repo.deleteMeeting('m1', 3)).toBe(false);
    expect(await repo.findMeetingIdBySource('notion:b1')).toBeUndefined();
    expect(await repo.listItems('m1')).toHaveLength(4);
  });
});

describe('storage that older versions wrote', () => {
  it('reads a meeting stored before the second audit with the fields added then at their neutral values; stored values win', async () => {
    const s = await setup();
    const repo = s.meetings(0);
    const { aiLockUntil, opWindowStart, opWindowCount, eventCount, historyClearedAt, ...old } = meeting();
    expect([aiLockUntil, opWindowStart, opWindowCount, eventCount, historyClearedAt]).toEqual(['', '', 0, 0, '']);
    await s.doc.send(
      new PutCommand({
        TableName: s.table,
        Item: { pk: 'M#m1', sk: 'META', writeCount: 0, data: old },
      }),
    );
    expect(await repo.getMeeting('m1')).toEqual(meeting());
    const current = {
      ...meeting(),
      aiLockUntil: '2026-12-15T10:00:03.000Z',
      opWindowStart: '2026-12-15T10:00:00.000Z',
      opWindowCount: 3,
      eventCount: 9,
      historyClearedAt: '2026-12-01T00:00:00.000Z',
    };
    await s.doc.send(
      new PutCommand({
        TableName: s.table,
        Item: { pk: 'M#m1', sk: 'META', writeCount: 0, data: current },
      }),
    );
    expect(await repo.getMeeting('m1')).toEqual(current);
  });

  it('reads a meeting stored before the fourth audit as one that owes no link, was never rotated and knows no transcript file; stored values win', async () => {
    const s = await setup();
    const repo = s.meetings(0);
    const { linkPendingSince, rotatedAt, transcriptFileId, threadSearchedTs, ...old } = meeting();
    expect([linkPendingSince, rotatedAt, transcriptFileId, threadSearchedTs]).toEqual(['', '', '', '']);
    await s.doc.send(new PutCommand({ TableName: s.table, Item: { pk: 'M#m1', sk: 'META', writeCount: 0, data: old } }));
    expect(await repo.getMeeting('m1')).toEqual(meeting());
    const current = {
      ...meeting(),
      linkPendingSince: '2026-12-15T10:00:00.000Z',
      rotatedAt: '2026-12-15T10:00:01.000Z',
      transcriptFileId: 'F0TRANSCRIPT',
      threadSearchedTs: '1767225600.000300',
    };
    await s.doc.send(new PutCommand({ TableName: s.table, Item: { pk: 'M#m1', sk: 'META', writeCount: 0, data: current } }));
    expect(await repo.getMeeting('m1')).toEqual(current);
  });
});

describe('storage written before results were written back to the page', () => {
  it('reads such a meeting as one with no results at the source and none owed; stored values win', async () => {
    const s = await setup();
    const repo = s.meetings(0);
    const { resultBlockIds, resultsPendingSince, ...old } = meeting();
    expect([resultBlockIds, resultsPendingSince]).toEqual([[], '']);
    await s.doc.send(new PutCommand({ TableName: s.table, Item: { pk: 'M#m1', sk: 'META', writeCount: 0, data: old } }));
    expect(await repo.getMeeting('m1')).toEqual(meeting());
    const current = { ...meeting(), resultBlockIds: ['block-a', 'block-b'], resultsPendingSince: '2026-12-15T10:00:00.000Z' };
    await s.doc.send(new PutCommand({ TableName: s.table, Item: { pk: 'M#m1', sk: 'META', writeCount: 0, data: current } }));
    expect(await repo.getMeeting('m1')).toEqual(current);
  });
});

describe('storage written before usage was metered', () => {
  it('reads such a meeting as one that is not counted, used nothing and is not stopped; stored values win', async () => {
    const s = await setup();
    const repo = s.meetings(0);
    const { planOrdinal, usage, meteredAt, usageLimited, usageStop, usageWarning, ...old } = meeting();
    expect([planOrdinal, usage, meteredAt, usageLimited, usageStop, usageWarning]).toEqual([0, {}, '', false, '', '']);
    await s.doc.send(new PutCommand({ TableName: s.table, Item: { pk: 'M#m1', sk: 'META', writeCount: 0, data: old } }));
    expect(await repo.getMeeting('m1')).toEqual(meeting());
    const current = { ...meeting(), planOrdinal: 6, usage: { '2026-12': 1260 }, meteredAt: '2026-12-15T10:00:00.000Z', usageLimited: true, usageStop: 'meetings' as const, usageWarning: 'last_one' as const };
    await s.doc.send(new PutCommand({ TableName: s.table, Item: { pk: 'M#m1', sk: 'META', writeCount: 0, data: current } }));
    expect(await repo.getMeeting('m1')).toEqual(current);
  });
});

describe('storage written before there were organisations', () => {
  /** The record as the version before stored it: no `orgId`, neither on the row nor in the meeting. */
  async function putLegacy(s: Setup, over: Partial<Meeting> = {}, extra: Record<string, unknown> = {}): Promise<Meeting> {
    const { orgId, ...old } = meeting(over);
    expect(orgId).toBe('default');
    await s.doc.send(new PutCommand({ TableName: s.table, Item: { pk: `M#${old.id}`, sk: 'META', writeCount: old.writeCount, data: old, ...extra } }));
    return { orgId, ...old };
  }
  const listed = async (repo: DynamoMeetingRepository, orgId: string): Promise<string[]> => (await repo.listMeetings(orgId, 100)).meetings.map((m) => m.id);

  it('reads a meeting stored without an org as one of the default org; a stored org wins', async () => {
    const s = await setup();
    const repo = s.meetings(0);
    expect(await repo.getMeeting((await putLegacy(s)).id)).toEqual(meeting());
    await s.doc.send(new PutCommand({ TableName: s.table, Item: { pk: 'M#m2', sk: 'META', writeCount: 0, orgId: 'acme', data: meeting({ id: 'm2', orgId: 'acme' }) } }));
    expect((await repo.getMeeting('m2'))?.orgId).toBe('acme');
  });

  it('reads a meeting stored before meetings recorded whose connection reads them as one of nobody\'s: the deployment\'s own', async () => {
    const s = await setup();
    const { connectionUserId, ...old } = meeting({ id: 'm3' });
    expect(connectionUserId).toBe('');
    await s.doc.send(new PutCommand({ TableName: s.table, Item: { pk: 'M#m3', sk: 'META', writeCount: 0, orgId: 'default', data: old } }));
    expect((await s.meetings(0).getMeeting('m3'))?.connectionUserId).toBe('');
    await s.doc.send(new PutCommand({ TableName: s.table, Item: { pk: 'M#m4', sk: 'META', writeCount: 0, orgId: 'acme', data: meeting({ id: 'm4', orgId: 'acme', connectionUserId: 'user-1' }) } }));
    expect((await s.meetings(0).getMeeting('m4'))?.connectionUserId).toBe('user-1');
  });

  it('goes on committing to such a meeting as the default org, refuses to commit it into another one, and stores the org from then on', async () => {
    const s = await setup();
    const repo = s.meetings(0);
    await putLegacy(s);
    expect(await repo.commit(meeting({ orgId: 'acme', writeCount: 1, title: 'moved' }), 0, [item('i1', 1)])).toBe(false);
    expect(await repo.getMeeting('m1')).toEqual(meeting());
    expect(await repo.listItems('m1')).toEqual([]);
    expect(await repo.commit(meeting({ writeCount: 1 }), 0, [item('i1', 1)])).toBe(true);
    expect((await s.raw('M#m1', 'META'))?.orgId).toBe('default');
    expect(await repo.commit(meeting({ orgId: 'acme', writeCount: 2 }), 1, [])).toBe(false);
    expect(await repo.commit(meeting({ writeCount: 2 }), 1, [])).toBe(true);
    expect(await repo.getMeeting('m1')).toEqual(meeting({ writeCount: 2 }));
  });

  it('deletes such a meeting, and reads a deletion noted without an org as one of the default org', async () => {
    const s = await setup();
    const repo = s.meetings(0);
    await putLegacy(s);
    await repo.putSegments('m1', [segment(1), segment(2), segment(3)]);
    await s.doc.send(new PutCommand({ TableName: s.table, Item: { pk: 'PURGE', sk: 'm0' } }));
    await s.doc.send(new PutCommand({ TableName: s.table, Item: { pk: 'M#m0', sk: 'SEG#00000001', data: segment(1) } }));
    await s.doc.send(new PutCommand({ TableName: s.table, Item: { pk: 'M#m0', sk: 'SEG#00000002', data: segment(2) } }));
    expect(await repo.deleteMeeting('m1', 1)).toBe(false);
    expect(await repo.getMeeting('m1')).toBeUndefined();
    expect(await repo.listPendingDeletions()).toEqual([
      { meetingId: 'm0', orgId: 'default' },
      { meetingId: 'm1', orgId: 'default' },
    ]);
    expect(await repo.deleteMeeting('m0', 1)).toBe(false);
    expect(await repo.listPendingDeletions()).toContainEqual({ meetingId: 'm0', orgId: 'default' });
    expect(await repo.deleteMeeting('m0')).toBe(true);
    expect(await repo.deleteMeeting('m1')).toBe(true);
    expect(await repo.listPendingDeletions()).toEqual([]);
  });

  it('keeps the config entries of the default org where they always were, and those of any other org in a partition of its own', async () => {
    const s = await setup();
    await s.doc.send(new PutCommand({ TableName: s.table, Item: { pk: 'CFG', sk: 'push:t1', value: 'stored before' } }));
    expect(await s.config.forOrg('default').get('push:t1')).toBe('stored before');
    await s.config.forOrg('default').set('push:t2', 'v');
    await s.config.forOrg('acme').set('push:t3', 'v');
    await s.config.forOrg('acme').setIfAbsent('seen', 'v', 30);
    await s.config.forOrg('acme').increment('n', 60);
    expect(await s.raw('CFG', 'push:t2')).toMatchObject({ value: 'v' });
    expect(await s.raw('CFG#acme', 'push:t3')).toMatchObject({ value: 'v' });
    expect(await s.raw('CFG#acme', 'seen')).toMatchObject({ value: 'v', ttl: expect.any(Number) });
    expect(await s.raw('CFG#acme', 'n')).toMatchObject({ n: 1 });
    expect(await s.raw('CFG', 'push:t3')).toBeUndefined();
    expect(await s.raw('CFG', 'n')).toBeUndefined();
  });

  describe('indexLegacyMeetings', () => {
    it('gives the meetings stored without an org their place in the list of the default org, and only them', async () => {
      const s = await setup();
      const repo = s.meetings(0);
      await putLegacy(s, { id: 'old1', createdAt: '2026-10-01T00:00:00.000Z' });
      await putLegacy(s, { id: 'old2', createdAt: '2026-10-03T00:00:00.000Z' });
      await repo.createMeeting(meeting({ id: 'new1', createdAt: '2026-10-02T00:00:00.000Z' }), 'notion:b1');
      await repo.createMeeting(meeting({ id: 'new2', orgId: 'acme' }), undefined);
      await repo.putSegments('old1', [segment(1)]);
      await s.connections.addConnection({ connectionId: 'c1', meetingId: 'old1', peer: 'p', name: 'n' });
      await s.config.set('META', 'v');
      expect(await listed(repo, 'default')).toEqual(['new1']);
      expect(await repo.indexLegacyMeetings()).toBe(2);
      expect(await listed(repo, 'default')).toEqual(['old2', 'new1', 'old1']);
      expect(await listed(repo, 'acme')).toEqual(['new2']);
      // Nothing but list entries was written: the records are as they were.
      expect(await s.raw('M#old1', 'META')).not.toHaveProperty('orgId');
      expect(await repo.getMeeting('old1')).toEqual(meeting({ id: 'old1', createdAt: '2026-10-01T00:00:00.000Z' }));
    });

    it('is harmless when run again, and leaves a meeting alone once a commit stored its org', async () => {
      const s = await setup();
      const repo = s.meetings(0);
      await putLegacy(s, { id: 'old1' });
      await putLegacy(s, { id: 'old2' });
      expect(await repo.indexLegacyMeetings()).toBe(2);
      expect(await repo.commit(meeting({ id: 'old1', writeCount: 1 }), 0, [])).toBe(true);
      expect(await repo.indexLegacyMeetings()).toBe(1);
      expect(await listed(repo, 'default')).toEqual(['old2', 'old1']);
    });

    it('lets a listed meeting be deleted like any other: it leaves the list with its record', async () => {
      const s = await setup();
      const repo = s.meetings(0);
      await putLegacy(s, { id: 'old1' });
      await repo.indexLegacyMeetings();
      expect(await repo.deleteMeeting('old1')).toBe(true);
      expect(await listed(repo, 'default')).toEqual([]);
      expect(await repo.indexLegacyMeetings()).toBe(0);
    });

    it('lets the list entry expire with the meeting, one retention period after its creation', async () => {
      const s = await setup();
      await putLegacy(s, { id: 'old1' });
      await s.meetings(90 * DAY).indexLegacyMeetings();
      expect((await s.raw('ORG#default', '2026-11-01T08:30:00.700Z#old1'))?.ttl).toBe(Math.floor(Date.UTC(2026, 10, 1, 8, 30, 0) / 1000) + 90 * DAY);
    });

    it('finds every such meeting of a table that does not fit into one page of the engine', async () => {
      const s = await setup();
      const repo = s.meetings(0);
      const expected: string[] = [];
      for (let n = 1; n <= 14; n += 1) {
        const id = `old${String(n).padStart(2, '0')}`;
        await putLegacy(s, { id, createdAt: `2026-10-${String(n).padStart(2, '0')}T00:00:00.000Z` }, { padding: 'x'.repeat(100_000) });
        expected.unshift(id);
      }
      expect(await repo.indexLegacyMeetings()).toBe(14);
      expect(await listed(repo, 'default')).toEqual(expected);
    });
  });
});

describe("an org's list of meetings is its own (second line of defence)", () => {
  it('leaves out a list entry whose meeting says it belongs to another org, and one whose meeting is gone', async () => {
    const s = await setup();
    const repo = s.meetings(0);
    await repo.createMeeting(meeting({ id: 'a1', orgId: 'acme', createdAt: '2026-11-01T00:00:00.000Z' }), undefined);
    await repo.createMeeting(meeting({ id: 'a2', orgId: 'acme', createdAt: '2026-11-04T00:00:00.000Z' }), undefined);
    await repo.createMeeting(meeting({ id: 'b1', orgId: 'beta', createdAt: '2026-11-02T00:00:00.000Z' }), undefined);
    // Entries that no version of the adapter writes: a meeting of beta, and a meeting that does not exist, in acme's list.
    await s.doc.send(new PutCommand({ TableName: s.table, Item: { pk: 'ORG#acme', sk: '2026-11-02T00:00:00.000Z#b1' } }));
    await s.doc.send(new PutCommand({ TableName: s.table, Item: { pk: 'ORG#acme', sk: '2026-11-03T00:00:00.000Z#gone' } }));
    expect((await repo.listMeetings('acme', 100)).meetings.map((m) => m.id)).toEqual(['a2', 'a1']);
    // Paging walks over them: a page may be shorter than asked for, and the next one carries on behind it.
    const first = await repo.listMeetings('acme', 2);
    expect(first.meetings.map((m) => m.id)).toEqual(['a2']);
    const second = await repo.listMeetings('acme', 2, first.next);
    expect(second.meetings.map((m) => m.id)).toEqual(['a1']);
    expect(second.next).toBeUndefined();
    expect((await repo.listMeetings('beta', 100)).meetings.map((m) => m.id)).toEqual(['b1']);
  });
});

describe('deleting a meeting only touches what belongs to it', () => {
  it('does not mistake a row whose sort key merely contains CONN# or SRC# for a pointer to another row', async () => {
    const s = await setup();
    const repo = s.meetings(0);
    await repo.createMeeting(meeting(), undefined);
    await s.doc.send(
      new PutCommand({
        TableName: s.table,
        Item: { pk: 'M#m1', sk: 'ITEM#CONN#x', data: item('x', 1) },
      }),
    );
    await s.doc.send(
      new PutCommand({
        TableName: s.table,
        Item: { pk: 'M#m1', sk: 'XSRC#y' },
      }),
    );
    // Rows that would be deleted if the two above were taken for back-pointers.
    await s.doc.send(
      new PutCommand({
        TableName: s.table,
        Item: { pk: 'CONN#x', sk: 'META', keep: true },
      }),
    );
    await s.doc.send(
      new PutCommand({
        TableName: s.table,
        Item: { pk: 'XSRC#y', sk: 'META', keep: true },
      }),
    );
    expect(await repo.deleteMeeting('m1')).toBe(true);
    expect(await s.raw('M#m1', 'ITEM#CONN#x')).toBeUndefined();
    expect(await s.raw('M#m1', 'XSRC#y')).toBeUndefined();
    expect(await s.raw('CONN#x', 'META')).toBeDefined();
    expect(await s.raw('XSRC#y', 'META')).toBeDefined();
  });

  it("deletes the pointer rows of the meeting's connections and source along with it", async () => {
    const s = await setup();
    const repo = s.meetings(0);
    await repo.createMeeting(meeting(), 'notion:b1');
    await s.connections.addConnection({
      connectionId: 'c1',
      meetingId: 'm1',
      peer: 'p',
      name: 'n',
    });
    await repo.deleteMeeting('m1');
    expect(await s.raw('CONN#c1', 'META')).toBeUndefined();
    expect(await s.raw('SRC#notion:b1', 'META')).toBeUndefined();
    expect(await s.raw('PURGE', 'm1')).toBeUndefined();
  });
});

describe('key safety: nothing hostile becomes part of a key', () => {
  const conn = (over: Partial<{ connectionId: string; meetingId: string }>) => ({
    connectionId: 'c1',
    meetingId: 'm1',
    peer: 'p1',
    name: 'n',
    ...over,
  });

  /** Runs `run` and checks that it was refused for `kind` without a single request reaching the engine. */
  async function refused(s: Setup, kind: string, run: () => Promise<unknown>): Promise<void> {
    const sent = vi.spyOn(s.doc, 'send');
    const error = await (async () => run())().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(InvalidKeyError);
    expect(error).toMatchObject({ kind, name: 'InvalidKeyError' });
    expect((error as Error).message).toContain(kind);
    expect(sent).not.toHaveBeenCalled();
    sent.mockRestore();
  }

  let s: Setup;
  beforeEach(async () => {
    s = await setup();
  });

  it.each(['', 'm#1', 'm1#META', '#m1', 'a b', 'é', 'm1\n', 'x'.repeat(65), ['m1'] as unknown as string])(
    'refuses the meeting id %j everywhere',
    async (id) => {
      const repo = s.meetings(0);
      await refused(s, 'meeting id', () => repo.getMeeting(id));
      await refused(s, 'meeting id', () => repo.createMeeting(meeting({ id }), undefined));
      await refused(s, 'meeting id', () => repo.commit(meeting({ id }), 0, []));
      await refused(s, 'meeting id', () => repo.listEvents(id, 0, 10));
      await refused(s, 'meeting id', () => repo.deleteEvents(id));
      await refused(s, 'meeting id', () => repo.deleteMeeting(id));
      await refused(s, 'meeting id', () => repo.listItems(id));
      await refused(s, 'meeting id', () => repo.listSegments(id));
      await refused(s, 'meeting id', () => repo.putSegments(id, [segment(1)]));
      await refused(s, 'meeting id', () => s.connections.addConnection(conn({ meetingId: id })));
      await refused(s, 'meeting id', () => s.connections.listConnections(id));
    },
  );

  it.each(['', 'i#1', 'i 1', '#i1', 'i1#', 'x'.repeat(41)])('refuses an item with the id %j, in a commit and as a removal', async (id) => {
    const repo = s.meetings(0);
    await refused(s, 'item id', () => repo.commit(meeting(), 0, [item(id, 1)]));
    await refused(s, 'item id', () => repo.commit(meeting(), 0, [], undefined, [id]));
  });

  it.each([-1, 1.5, Number.NaN, 100_000_000])('refuses the revision / sequence number %j', async (n) => {
    const repo = s.meetings(0);
    await refused(s, 'revision', () => repo.commit(meeting(), 0, [], event(n)));
    await refused(s, 'segment sequence', () => repo.putSegments('m1', [segment(n)]));
  });

  it.each([-2, 0.5, Number.NaN, 100_000_000])('refuses to list events after revision %j', async (after) => {
    await refused(s, 'revision', () => s.meetings(0).listEvents('m1', after, 10));
  });

  it('accepts the first and the last sequence number, and answers "after the last one" with nothing', async () => {
    const repo = s.meetings(0);
    await repo.createMeeting(meeting(), undefined);
    await repo.putSegments('m1', [segment(0), segment(99_999_999)]);
    expect((await repo.listSegments('m1')).map((x) => x.seq)).toEqual([0, 99_999_999]);
    expect(await repo.commit(meeting({ writeCount: 1 }), 0, [], event(0))).toBe(true);
    expect(await repo.commit(meeting({ writeCount: 2 }), 1, [], event(99_999_999))).toBe(true);
    expect((await repo.listEvents('m1', -1, 10)).map((e) => e.revision)).toEqual([0, 99_999_999]);
    expect((await repo.listEvents('m1', 0, 10)).map((e) => e.revision)).toEqual([99_999_999]);
    expect(await repo.listEvents('m1', 99_999_999, 10)).toEqual([]);
  });

  it.each(['', 'c#1', '#c1', 'c1#', 'c 1', 'x'.repeat(129)])('refuses the connection id %j', async (connectionId) => {
    await refused(s, 'connection id', () => s.connections.addConnection(conn({ connectionId })));
    await refused(s, 'connection id', () => s.connections.getConnection(connectionId));
    await refused(s, 'connection id', () => s.connections.removeConnection(connectionId));
    await refused(s, 'connection id', () => s.connections.countUnauthenticated(connectionId));
    await refused(s, 'connection id', () => s.connections.countFrame(connectionId, 1000, 1));
  });

  it.each(['', 'notion', 'notion:', ':b1', 'Notion:b1', 'notion:b#1', 'x notion:b1', 'notion:b1 x', 'notion:b1:c', 'org:a:b:notion:c', `notion:${'x'.repeat(154)}`])(
    'refuses the source key %j',
    async (sourceKey) => {
      await refused(s, 'source key', () => s.meetings(0).createMeeting(meeting(), sourceKey));
      await refused(s, 'source key', () => s.meetings(0).findMeetingIdBySource(sourceKey));
    },
  );

  it.each(['', 'k#1', 'k 1', '#k', 'k#', 'x'.repeat(201)])('refuses the config key %j', async (key) => {
    await refused(s, 'config key', () => s.config.get(key));
    await refused(s, 'config key', () => s.config.setIfAbsent(key, 'v'));
    await refused(s, 'config key', () => s.config.set(key, 'v'));
    await refused(s, 'config key', () => s.config.delete(key));
    await refused(s, 'config key', () => s.config.increment(key, 60));
    await refused(s, 'config key', () => s.config.counter(key));
    await refused(s, 'config key', () => s.config.deleteIfEquals(key, 'v'));
    await refused(s, 'config key', () => s.config.advance(key, 0, 1, 'total', 60));
    await refused(s, 'config key', () => s.config.advance('part', 0, 1, key, 60));
  });

  it.each(['k#', '#k', 'k k', 'x'.repeat(201)])('refuses the config key prefix %j', async (prefix) => {
    await refused(s, 'config key prefix', () => s.config.list(prefix));
  });

  const HOSTILE_ORG_IDS = ['', '#', 'a#b', 'default#', 'default#META', 'a/b', 'a:b', 'a.b', 'a b', 'a\n', 'é', 'x'.repeat(65), ['acme'] as unknown as string];

  /** Like `refused`, for an org id: `InvalidOrgIdError`, and not a single request. */
  async function orgRefused(run: () => unknown): Promise<void> {
    const sent = vi.spyOn(s.doc, 'send');
    const error = await (async () => run())().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(InvalidOrgIdError);
    expect(sent).not.toHaveBeenCalled();
    sent.mockRestore();
  }

  it.each(HOSTILE_ORG_IDS)('refuses the org id %j everywhere, before anything is sent', async (orgId) => {
    const repo = s.meetings(0);
    await orgRefused(() => repo.createMeeting(meeting({ orgId }), undefined));
    await orgRefused(() => repo.createMeeting(meeting({ orgId }), 'notion:b1'));
    await orgRefused(() => repo.listMeetings(orgId, 10));
    await orgRefused(() => repo.listMeetings(orgId, 10, '2026-11-01T08:30:00.700Z#m1'));
    await orgRefused(() => s.config.forOrg(orgId));
  });

  it('refuses a page limit or a cursor that cannot be, and a creation time that is none, before anything is sent', async () => {
    const repo = s.meetings(0);
    const sent = vi.spyOn(s.doc, 'send');
    for (const run of [
      () => repo.listMeetings('acme', 0),
      () => repo.listMeetings('acme', 101),
      () => repo.listMeetings('acme', 10, 'ORG#beta'),
      () => repo.listMeetings('acme', 10, '2026-11-01T08:30:00.700Z#m#1'),
      () => repo.createMeeting(meeting({ createdAt: 'x#y' }), undefined),
    ]) {
      await expect(run()).rejects.toBeInstanceOf(InvalidPageError);
    }
    expect(sent).not.toHaveBeenCalled();
    sent.mockRestore();
  });

  it.each(['', 'k#1', 'CFG#beta', '#k', 'k k', 'x'.repeat(201)])("refuses the config key %j in an org's key space as well", async (key) => {
    const acme = s.config.forOrg('acme');
    await refused(s, 'config key', () => acme.get(key));
    await refused(s, 'config key', () => acme.setIfAbsent(key, 'v'));
    await refused(s, 'config key', () => acme.set(key, 'v'));
    await refused(s, 'config key', () => acme.delete(key));
    await refused(s, 'config key', () => acme.increment(key, 60));
    await refused(s, 'config key', () => acme.counter(key));
    await refused(s, 'config key', () => acme.deleteIfEquals(key, 'v'));
    await refused(s, 'config key', () => acme.advance(key, 0, 1, 'total', 60));
    await refused(s, 'config key', () => acme.advance('part', 0, 1, key, 60));
    if (key !== '') await refused(s, 'config key prefix', () => acme.list(key));
  });

  it('accepts an org id of letters, digits, _ and - up to 64 characters', async () => {
    const repo = s.meetings(0);
    const orgId = `Az09_-${'o'.repeat(58)}`;
    expect(await repo.createMeeting(meeting({ orgId }), undefined)).toBe(true);
    expect((await repo.listMeetings(orgId, 1)).meetings.map((m) => m.id)).toEqual(['m1']);
    await s.config.forOrg(orgId).set('k', 'v');
    expect(await s.config.forOrg(orgId).get('k')).toBe('v');
  });

  it('accepts ids made of letters, digits, _ and - up to their longest length', async () => {
    const repo = s.meetings(0);
    const id = `Az09_-${'x'.repeat(58)}`;
    expect(await repo.createMeeting(meeting({ id }), `notion:Az09_-${'s'.repeat(147)}`)).toBe(true);
    expect(await repo.getMeeting(id)).toBeDefined();
    expect(await repo.findMeetingIdBySource(`notion:Az09_-${'s'.repeat(147)}`)).toBe(id);
    const itemId = `Az09_-${'i'.repeat(34)}`;
    expect(await repo.commit(meeting({ id, writeCount: 1 }), 0, [item(itemId, 1)])).toBe(true);
    expect((await repo.listItems(id)).map((i) => i.id)).toEqual([itemId]);
    const connectionId = `Az09_=+/-${'c'.repeat(119)}`;
    await s.connections.addConnection(conn({ connectionId, meetingId: id }));
    expect((await s.connections.getConnection(connectionId))?.meetingId).toBe(id);
    const key = `Az09._:-${'k'.repeat(192)}`;
    await s.config.set(key, 'v');
    expect(await s.config.get(key)).toBe('v');
    expect(await s.config.list(key)).toEqual([{ key, value: 'v' }]);
  });
});

describe('data retention: when rows are marked to expire (the table deletes them by their ttl attribute)', () => {
  // The engine does not delete expired rows, so what can be checked is the attribute the table's TTL setting reads.
  const created = Math.floor(Date.UTC(2026, 10, 1, 8, 30, 0) / 1000);
  const writtenAt = Math.floor(Date.UTC(2026, 11, 15, 10, 0, 0) / 1000);

  it('lets a new meeting, its live-index entry and its source binding expire one retention period after its creation', async () => {
    const s = await setup();
    await s.meetings(90 * DAY).createMeeting(meeting(), 'notion:b1');
    const expected = created + 90 * DAY;
    expect((await s.raw('M#m1', 'META'))?.ttl).toBe(expected);
    expect((await s.raw('LIVE', 'm1'))?.ttl).toBe(expected);
    expect((await s.raw('SRC#notion:b1', 'META'))?.ttl).toBe(expected);
    expect((await s.raw('M#m1', 'SRC#notion:b1'))?.ttl).toBe(expected);
    expect((await s.raw('ORG#default', '2026-11-01T08:30:00.700Z#m1'))?.ttl).toBe(expected);
  });

  it('keeps the same expiry on every later commit, for the meeting, its items and its replay events alike', async () => {
    const s = await setup();
    const repo = s.meetings(90 * DAY);
    await repo.createMeeting(meeting(), undefined);
    s.clock.advance(5 * DAY);
    await repo.commit(meeting({ writeCount: 1 }), 0, [item('i1', 1)], event(4));
    const expected = created + 90 * DAY;
    expect((await s.raw('M#m1', 'META'))?.ttl).toBe(expected);
    expect((await s.raw('M#m1', 'ITEM#i1'))?.ttl).toBe(expected);
    expect((await s.raw('M#m1', 'EVT#00000004'))?.ttl).toBe(expected);
  });

  it('lets transcript segments expire one retention period after they were stored', async () => {
    const s = await setup();
    await s.meetings(90 * DAY).putSegments('m1', [segment(1)]);
    expect((await s.raw('M#m1', 'SEG#00000001'))?.ttl).toBe(writtenAt + 90 * DAY);
  });

  it('stores whole seconds even for a fractional retention period', async () => {
    const s = await setup();
    await s.meetings(0.5).putSegments('m1', [segment(1)]);
    expect((await s.raw('M#m1', 'SEG#00000001'))?.ttl).toBe(writtenAt + 1);
    await s.meetings(1.5).putSegments('m1', [segment(2)]);
    expect((await s.raw('M#m1', 'SEG#00000002'))?.ttl).toBe(writtenAt + 2);
  });

  it('writes no expiry at all when the retention is 0 (keep forever)', async () => {
    const s = await setup();
    const repo = s.meetings(0);
    await repo.createMeeting(meeting(), 'notion:b1');
    await repo.commit(meeting({ writeCount: 1 }), 0, [item('i1', 1)], event(1));
    await repo.putSegments('m1', [segment(1)]);
    for (const [pk, sk] of [
      ['M#m1', 'META'],
      ['LIVE', 'm1'],
      ['ORG#default', '2026-11-01T08:30:00.700Z#m1'],
      ['SRC#notion:b1', 'META'],
      ['M#m1', 'ITEM#i1'],
      ['M#m1', 'EVT#00000001'],
      ['M#m1', 'SEG#00000001'],
    ] as const) {
      const row = await s.raw(pk, sk);
      expect(row, `${pk} ${sk}`).toBeDefined();
      expect(row).not.toHaveProperty('ttl');
    }
  });

  it('lets a connection expire after 24 hours, in both of its rows', async () => {
    const s = await setup();
    await s.connections.addConnection({
      connectionId: 'c1',
      meetingId: 'm1',
      peer: 'p',
      name: 'n',
    });
    expect((await s.raw('CONN#c1', 'META'))?.ttl).toBe(writtenAt + DAY);
    expect((await s.raw('M#m1', 'CONN#c1'))?.ttl).toBe(writtenAt + DAY);
  });

  it('lets the count of an unauthenticated connection expire after 3 hours, counted from the first message', async () => {
    const s = await setup();
    await s.connections.countUnauthenticated('c1');
    s.clock.advance(600);
    await s.connections.countUnauthenticated('c1');
    expect((await s.raw('UNAUTH#c1', 'META'))?.ttl).toBe(writtenAt + 3 * 3600);
  });

  it('marks config entries with their expiry as well', async () => {
    const s = await setup();
    await s.config.set('a', 'v', 30);
    await s.config.setIfAbsent('b', 'v', 40);
    await s.config.increment('c', 50);
    await s.config.set('d', 'v');
    expect([(await s.raw('CFG', 'a'))?.ttl, (await s.raw('CFG', 'b'))?.ttl, (await s.raw('CFG', 'c'))?.ttl, (await s.raw('CFG', 'd'))?.ttl]).toEqual([
      writtenAt + 30,
      writtenAt + 40,
      writtenAt + 50,
      undefined,
    ]);
  });

  it('marks the counters of a metering step with their expiry when they are created, and leaves it at that', async () => {
    const s = await setup();
    await s.config.advance('part', 0, 5, 'total', 70);
    s.clock.advance(20);
    await s.config.advance('part', 5, 9, 'total', 70);
    await s.config.advance('late', 0, 1, 'total', 70);
    expect([(await s.raw('CFG', 'part'))?.ttl, (await s.raw('CFG', 'total'))?.ttl, (await s.raw('CFG', 'late'))?.ttl]).toEqual([writtenAt + 70, writtenAt + 70, writtenAt + 90]);
    expect([(await s.raw('CFG', 'part'))?.n, (await s.raw('CFG', 'total'))?.n]).toEqual([9, 10]);
  });

  it.each([
    [undefined, 90],
    ['', 90],
    ['90', 90],
    ['30', 30],
    ['0.5', 0.5],
    ['0', 0],
    ['-1', 90],
    ['forever', 90],
  ])('reads RETENTION_DAYS=%j as %d days', (setting, days) => {
    expect(retentionSeconds(setting)).toBe(days * DAY);
  });
});
