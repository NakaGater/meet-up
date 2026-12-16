import {
  BatchWriteCommand,
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { card, meeting as fixtureMeeting } from '../core/fixture.test.helper.js';
import type { BoardEvent, BoardItem, Meeting, TranscriptSegment } from '../core/types.js';
import {
  DEFAULT_RETENTION_DAYS,
  DynamoConfigStore,
  DynamoConnectionRepository,
  DynamoMeetingRepository,
  InvalidKeyError,
  retentionSeconds,
} from './dynamo.js';

// aws-sdk-client-mock's typings lag behind the installed AWS SDK (its runtime API is compatible),
// so the mock is used through this minimal structural view.
interface Stub {
  resolves(output: unknown): Stub;
  resolvesOnce(output: unknown): Stub;
  rejects(error: unknown): Stub;
  rejectsOnce(error: unknown): Stub;
}
interface AwsMock {
  reset(): void;
  on(command: unknown): Stub;
  calls(): unknown[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  commandCalls(command: unknown): Array<{ args: [{ input: any }] }>;
}
const mockAws = mockClient as unknown as (client: unknown) => AwsMock;

const TABLE = 'meet-up-table';
const ddb = mockAws(DynamoDBDocumentClient);
const doc = ddb as unknown as DynamoDBDocumentClient;

function named(name: string): Error {
  const error = new Error(name);
  error.name = name;
  return error;
}

const meeting = (over: Partial<Meeting> = {}): Meeting => ({ ...fixtureMeeting, id: 'm1', status: 'live', writeCount: 7, createdAt: '2026-12-15T00:00:00.000Z', ...over });

const item = (id: string, order: number): BoardItem => card({ id, order });

const event = (revision: number, items: BoardItem[] = []): BoardEvent => ({ revision, at: '2026-12-15T00:00:05.000Z', by: 'AI', items });

const segment = (seq: number): TranscriptSegment => ({ seq, sourceId: `s${seq}`, speaker: '', text: `t${seq}` });

const inputs = <T = unknown>(command: unknown): T[] => ddb.commandCalls(command).map((call) => call.args[0].input as T);

beforeEach(() => ddb.reset());

describe('DynamoMeetingRepository', () => {
  const clock = { now: () => '2026-12-15T10:00:00.900Z' };
  // Retention 0: rows never expire.
  const repo = new DynamoMeetingRepository(doc, TABLE, clock, 0);

  it('reads back the meeting stored in the META row with a consistent read', async () => {
    const m = meeting();
    ddb.on(GetCommand).resolves({ Item: { pk: 'M#m1', sk: 'META', writeCount: 7, data: m } });
    expect(await repo.getMeeting('m1')).toEqual(m);
    expect(inputs(GetCommand)).toEqual([{ TableName: TABLE, Key: { pk: 'M#m1', sk: 'META' }, ConsistentRead: true }]);
  });

  it('returns undefined for an unknown meeting', async () => {
    ddb.on(GetCommand).resolves({});
    expect(await repo.getMeeting('nope')).toBeUndefined();
  });

  it('reads a meeting stored before the second audit with the fields added then at their neutral values', async () => {
    const { aiLockUntil, opWindowStart, opWindowCount, eventCount, historyClearedAt, ...old } = meeting();
    expect([aiLockUntil, opWindowStart, opWindowCount, eventCount, historyClearedAt]).toEqual(['', '', 0, 0, '']);
    ddb.on(GetCommand).resolves({ Item: { pk: 'M#m1', sk: 'META', writeCount: 7, data: old } });
    expect(await repo.getMeeting('m1')).toEqual(meeting());
    // What is stored wins over the defaults.
    const current = { ...meeting(), aiLockUntil: '2026-12-15T10:00:03.000Z', opWindowStart: '2026-12-15T10:00:00.000Z', opWindowCount: 3, eventCount: 9, historyClearedAt: '2026-12-01T00:00:00.000Z' };
    ddb.on(GetCommand).resolves({ Item: { pk: 'M#m1', sk: 'META', writeCount: 7, data: current } });
    expect(await repo.getMeeting('m1')).toEqual(current);
  });

  it('creates a meeting bound to its source only if neither row exists yet, and lists it as live', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    const m = meeting();
    expect(await repo.createMeeting(m, 'notion:b1')).toBe(true);
    expect(inputs(TransactWriteCommand)).toEqual([
      {
        TransactItems: [
          {
            Put: {
              TableName: TABLE,
              Item: { pk: 'M#m1', sk: 'META', writeCount: 7, data: m },
              ConditionExpression: 'attribute_not_exists(pk)',
            },
          },
          { Put: { TableName: TABLE, Item: { pk: 'LIVE', sk: 'm1' } } },
          {
            Put: {
              TableName: TABLE,
              Item: { pk: 'SRC#notion:b1', sk: 'META', meetingId: 'm1' },
              ConditionExpression: 'attribute_not_exists(pk)',
            },
          },
          { Put: { TableName: TABLE, Item: { pk: 'M#m1', sk: 'SRC#notion:b1' } } },
        ],
      },
    ]);
  });

  it('creates a push meeting without a source row', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    const m = meeting({ source: { type: 'push' } });
    expect(await repo.createMeeting(m, undefined)).toBe(true);
    expect(inputs(TransactWriteCommand)).toEqual([
      {
        TransactItems: [
          {
            Put: {
              TableName: TABLE,
              Item: { pk: 'M#m1', sk: 'META', writeCount: 7, data: m },
              ConditionExpression: 'attribute_not_exists(pk)',
            },
          },
          { Put: { TableName: TABLE, Item: { pk: 'LIVE', sk: 'm1' } } },
        ],
      },
    ]);
  });

  it.each(['TransactionCanceledException', 'ConditionalCheckFailedException'])(
    'reports false when creation loses the race (%s)',
    async (name) => {
      ddb.on(TransactWriteCommand).rejects(named(name));
      expect(await repo.createMeeting(meeting(), 'notion:b1')).toBe(false);
    },
  );

  it('rethrows unexpected creation failures', async () => {
    const boom = named('ProvisionedThroughputExceededException');
    ddb.on(TransactWriteCommand).rejects(boom);
    await expect(repo.createMeeting(meeting(), 'notion:b1')).rejects.toBe(boom);
  });

  it('finds the meeting bound to a source key', async () => {
    ddb.on(GetCommand).resolves({ Item: { pk: 'SRC#notion:b1', sk: 'META', meetingId: 'm1' } });
    expect(await repo.findMeetingIdBySource('notion:b1')).toBe('m1');
    expect(inputs(GetCommand)).toEqual([
      { TableName: TABLE, Key: { pk: 'SRC#notion:b1', sk: 'META' }, ConsistentRead: true },
    ]);
  });

  it('finds nothing for an unbound source key', async () => {
    ddb.on(GetCommand).resolves({});
    expect(await repo.findMeetingIdBySource('notion:zz')).toBeUndefined();
  });

  it('commits the meeting and changed items atomically, guarded by the expected write count', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    const m = meeting({ writeCount: 8 });
    const a = item('i1', 1);
    const b = item('i2', 2);
    expect(await repo.commit(m, 7, [a, b])).toBe(true);
    expect(inputs(TransactWriteCommand)).toEqual([
      {
        TransactItems: [
          {
            Put: {
              TableName: TABLE,
              Item: { pk: 'M#m1', sk: 'META', writeCount: 8, data: m },
              ConditionExpression: 'writeCount = :expected',
              ExpressionAttributeValues: { ':expected': 7 },
            },
          },
          { Put: { TableName: TABLE, Item: { pk: 'M#m1', sk: 'ITEM#i1', data: a } } },
          { Put: { TableName: TABLE, Item: { pk: 'M#m1', sk: 'ITEM#i2', data: b } } },
        ],
      },
    ]);
  });

  it('takes a meeting off the list of live meetings in the commit that stores it as ended', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    const m = meeting({ writeCount: 8, status: 'ended' });
    const a = item('i1', 1);
    expect(await repo.commit(m, 7, [a])).toBe(true);
    expect(inputs(TransactWriteCommand)).toEqual([
      {
        TransactItems: [
          {
            Put: {
              TableName: TABLE,
              Item: { pk: 'M#m1', sk: 'META', writeCount: 8, data: m },
              ConditionExpression: 'writeCount = :expected',
              ExpressionAttributeValues: { ':expected': 7 },
            },
          },
          { Put: { TableName: TABLE, Item: { pk: 'M#m1', sk: 'ITEM#i1', data: a } } },
          { Delete: { TableName: TABLE, Key: { pk: 'LIVE', sk: 'm1' } } },
        ],
      },
    ]);
  });

  it('lists the ids of the live meetings across result pages', async () => {
    ddb
      .on(QueryCommand)
      .resolvesOnce({ Items: [{ pk: 'LIVE', sk: 'm1' }, { pk: 'LIVE', sk: 'm2' }], LastEvaluatedKey: { pk: 'LIVE', sk: 'm2' } })
      .resolvesOnce({ Items: [{ pk: 'LIVE', sk: 'm3' }] });
    expect(await repo.listLiveMeetingIds()).toEqual(['m1', 'm2', 'm3']);
    const query = {
      TableName: TABLE,
      KeyConditionExpression: 'pk = :pk',
      ExpressionAttributeValues: { ':pk': 'LIVE' },
      ConsistentRead: true,
    };
    expect(inputs(QueryCommand)).toEqual([
      { ...query, ExclusiveStartKey: undefined },
      { ...query, ExclusiveStartKey: { pk: 'LIVE', sk: 'm2' } },
    ]);
  });

  it('lists no live meetings when there are none', async () => {
    ddb.on(QueryCommand).resolves({});
    expect(await repo.listLiveMeetingIds()).toEqual([]);
  });

  it('reports false when the write count moved underneath the commit', async () => {
    ddb.on(TransactWriteCommand).rejects(named('TransactionCanceledException'));
    expect(await repo.commit(meeting({ writeCount: 8 }), 7, [])).toBe(false);
  });

  it('rethrows unexpected commit failures', async () => {
    const boom = named('InternalServerError');
    ddb.on(TransactWriteCommand).rejects(boom);
    await expect(repo.commit(meeting(), 6, [])).rejects.toBe(boom);
  });

  it('lists every item across result pages in board order', async () => {
    const [i1, i2, i10] = [item('i1', 1), item('i2', 2), item('i10', 10)];
    ddb
      .on(QueryCommand)
      .resolvesOnce({ Items: [{ data: i1 }, { data: i10 }], LastEvaluatedKey: { pk: 'M#m1', sk: 'ITEM#i10' } })
      .resolvesOnce({ LastEvaluatedKey: { pk: 'M#m1', sk: 'ITEM#i11' } })
      .resolvesOnce({ Items: [{ data: i2 }] });
    expect(await repo.listItems('m1')).toEqual([i1, i2, i10]);
    const query = {
      TableName: TABLE,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
      ExpressionAttributeValues: { ':pk': 'M#m1', ':prefix': 'ITEM#' },
      ConsistentRead: true,
    };
    expect(inputs(QueryCommand)).toEqual([
      { ...query, ExclusiveStartKey: undefined },
      { ...query, ExclusiveStartKey: { pk: 'M#m1', sk: 'ITEM#i10' } },
      { ...query, ExclusiveStartKey: { pk: 'M#m1', sk: 'ITEM#i11' } },
    ]);
  });

  it('lists segments across result pages in stored order', async () => {
    ddb
      .on(QueryCommand)
      .resolvesOnce({ Items: [{ data: segment(1) }], LastEvaluatedKey: { pk: 'M#m1', sk: 'SEG#00000001' } })
      .resolvesOnce({ Items: [{ data: segment(2) }, { data: segment(3) }] });
    expect(await repo.listSegments('m1')).toEqual([segment(1), segment(2), segment(3)]);
    expect(inputs<{ ExpressionAttributeValues: unknown }>(QueryCommand).map((i) => i.ExpressionAttributeValues)).toEqual([
      { ':pk': 'M#m1', ':prefix': 'SEG#' },
      { ':pk': 'M#m1', ':prefix': 'SEG#' },
    ]);
  });

  it('stores segments under zero-padded sequence keys in batches of 25', async () => {
    ddb.on(BatchWriteCommand).resolves({});
    const segments = Array.from({ length: 60 }, (_, i) => segment(i + 1));
    await repo.putSegments('m1', segments);
    const batches = inputs<{ RequestItems: Record<string, Array<{ PutRequest: { Item: { sk: string } } }>> }>(
      BatchWriteCommand,
    ).map((input) => input.RequestItems[TABLE] ?? []);
    expect(batches.map((batch) => batch.length)).toEqual([25, 25, 10]);
    expect(batches.flat().map((request) => request.PutRequest.Item.sk)).toEqual(
      segments.map((s) => `SEG#${String(s.seq).padStart(8, '0')}`),
    );
    expect(batches[0]?.[0]).toEqual({
      PutRequest: { Item: { pk: 'M#m1', sk: 'SEG#00000001', data: segment(1) } },
    });
    expect(batches[2]?.[9]).toEqual({
      PutRequest: { Item: { pk: 'M#m1', sk: 'SEG#00000060', data: segment(60) } },
    });
  });

  it('writes exactly one batch for 25 segments', async () => {
    ddb.on(BatchWriteCommand).resolves({});
    await repo.putSegments('m1', Array.from({ length: 25 }, (_, i) => segment(i + 1)));
    expect(ddb.commandCalls(BatchWriteCommand)).toHaveLength(1);
  });

  it('retries segments DynamoDB left unprocessed until all are stored', async () => {
    const unprocessed = [{ PutRequest: { Item: { pk: 'M#m1', sk: 'SEG#00000002', data: segment(2) } } }];
    ddb
      .on(BatchWriteCommand)
      .resolvesOnce({ UnprocessedItems: { [TABLE]: unprocessed } })
      .resolvesOnce({ UnprocessedItems: {} });
    await repo.putSegments('m1', [segment(1), segment(2)]);
    const batches = inputs<{ RequestItems: Record<string, unknown[]> }>(BatchWriteCommand).map(
      (input) => input.RequestItems[TABLE],
    );
    expect(batches).toHaveLength(2);
    expect(batches[1]).toEqual(unprocessed);
  });

  it('writes nothing when there are no segments', async () => {
    await repo.putSegments('m1', []);
    expect(ddb.calls()).toHaveLength(0);
  });
});

describe('DynamoMeetingRepository: replay events', () => {
  const repo = new DynamoMeetingRepository(doc, TABLE, { now: () => '2026-12-15T10:00:00.900Z' }, 0);

  it('stores the event of a client-visible commit in the same transaction, keyed by its zero-padded revision', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    const m = meeting({ writeCount: 8, status: 'ended' });
    const a = item('i1', 1);
    const e = event(12, [a]);
    expect(await repo.commit(m, 7, [a], e)).toBe(true);
    const [{ TransactItems }] = inputs<{ TransactItems: unknown[] }>(TransactWriteCommand) as [{ TransactItems: unknown[] }];
    expect(TransactItems.slice(1)).toEqual([
      { Put: { TableName: TABLE, Item: { pk: 'M#m1', sk: 'ITEM#i1', data: a } } },
      { Put: { TableName: TABLE, Item: { pk: 'M#m1', sk: 'EVT#00000012', data: e } } },
      { Delete: { TableName: TABLE, Key: { pk: 'LIVE', sk: 'm1' } } },
    ]);
  });

  it('lists the events after a revision in ascending order, at most `limit`', async () => {
    ddb.on(QueryCommand).resolves({ Items: [{ data: event(4) }, { data: event(5) }], LastEvaluatedKey: { pk: 'M#m1', sk: 'EVT#00000005' } });
    expect(await repo.listEvents('m1', 3, 2)).toEqual([event(4), event(5)]);
    expect(inputs(QueryCommand)).toEqual([
      {
        TableName: TABLE,
        KeyConditionExpression: 'pk = :pk AND sk BETWEEN :from AND :to',
        ExpressionAttributeValues: { ':pk': 'M#m1', ':from': 'EVT#00000004', ':to': 'EVT#99999999' },
        ConsistentRead: true,
        Limit: 2,
        ExclusiveStartKey: undefined,
      },
    ]);
  });

  it('keeps reading result pages until the limit is reached or the events run out', async () => {
    ddb
      .on(QueryCommand)
      .resolvesOnce({ Items: [{ data: event(1) }], LastEvaluatedKey: { pk: 'M#m1', sk: 'EVT#00000001' } })
      .resolvesOnce({ LastEvaluatedKey: { pk: 'M#m1', sk: 'EVT#00000002' } })
      .resolvesOnce({ Items: [{ data: event(3) }] });
    expect(await repo.listEvents('m1', 0, 5)).toEqual([event(1), event(3)]);
    expect(inputs<{ Limit: number; ExclusiveStartKey: unknown }>(QueryCommand).map((q) => [q.Limit, q.ExclusiveStartKey])).toEqual([
      [5, undefined],
      [4, { pk: 'M#m1', sk: 'EVT#00000001' }],
      [4, { pk: 'M#m1', sk: 'EVT#00000002' }],
    ]);
  });

  it('answers "after the last possible revision" with nothing, without asking DynamoDB', async () => {
    expect(await repo.listEvents('m1', 99_999_999, 10)).toEqual([]);
    expect(ddb.calls()).toHaveLength(0);
    ddb.on(QueryCommand).resolves({});
    expect(await repo.listEvents('m1', 99_999_998, 10)).toEqual([]);
    expect(inputs<{ ExpressionAttributeValues: Record<string, string> }>(QueryCommand)[0]?.ExpressionAttributeValues[':from']).toBe(
      'EVT#99999999',
    );
  });
});

describe('DynamoMeetingRepository: deleting a meeting (third audit: record first, resumable)', () => {
  const repo = new DynamoMeetingRepository(doc, TABLE, { now: () => '2026-12-15T10:00:00.900Z' }, 0);
  const deletes = (): Array<Array<{ pk: string; sk: string }>> =>
    inputs<{ RequestItems: Record<string, Array<{ DeleteRequest: { Key: { pk: string; sk: string } } }>> }>(BatchWriteCommand).map(
      (input) => (input.RequestItems[TABLE] ?? []).map((request) => request.DeleteRequest.Key),
    );
  const LIMIT = 2_147_483_647;
  const allKeys = {
    TableName: TABLE,
    KeyConditionExpression: 'pk = :pk',
    ExpressionAttributeValues: { ':pk': 'M#m1' },
    ProjectionExpression: 'pk, sk',
    ConsistentRead: true,
    Limit: LIMIT,
  };
  const sourceKeys = {
    ...allKeys,
    KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
    ExpressionAttributeValues: { ':pk': 'M#m1', ':prefix': 'SRC#' },
  };
  const firstStep = {
    TransactItems: [
      { Put: { TableName: TABLE, Item: { pk: 'PURGE', sk: 'm1' } } },
      { Delete: { TableName: TABLE, Key: { pk: 'M#m1', sk: 'META' } } },
      { Delete: { TableName: TABLE, Key: { pk: 'LIVE', sk: 'm1' } } },
    ],
  };
  /** The order in which the kinds of request were sent. */
  const order = (): string[] => ddb.calls().map((call) => (call as { args: [{ constructor: { name: string } }] }).args[0].constructor.name);

  beforeEach(() => {
    ddb.on(TransactWriteCommand).resolves({});
    ddb.on(BatchWriteCommand).resolves({});
  });

  it('removes the record, the live entry and notes the deletion in one transaction before anything else; then the source binding, then every row and the rows pointing at them; the note last', async () => {
    ddb
      .on(QueryCommand)
      .resolvesOnce({ Items: [{ pk: 'M#m1', sk: 'SRC#notion:b1' }] })
      .resolvesOnce({
        Items: [
          { pk: 'M#m1', sk: 'CONN#c1=' },
          { pk: 'M#m1', sk: 'EVT#00000001' },
          { pk: 'M#m1', sk: 'ITEM#i1' },
        ],
        LastEvaluatedKey: { pk: 'M#m1', sk: 'ITEM#i1' },
      })
      .resolvesOnce({ Items: [{ pk: 'M#m1', sk: 'SEG#00000001' }] });
    expect(await repo.deleteMeeting('m1')).toBe(true);
    expect(inputs(TransactWriteCommand)).toEqual([firstStep]);
    expect(order()).toEqual([
      'TransactWriteCommand',
      'QueryCommand',
      'BatchWriteCommand',
      'QueryCommand',
      'BatchWriteCommand',
      'QueryCommand',
      'BatchWriteCommand',
      'BatchWriteCommand',
    ]);
    expect(deletes()).toEqual([
      [
        { pk: 'SRC#notion:b1', sk: 'META' },
        { pk: 'M#m1', sk: 'SRC#notion:b1' },
      ],
      [
        { pk: 'CONN#c1=', sk: 'META' },
        { pk: 'M#m1', sk: 'CONN#c1=' },
        { pk: 'M#m1', sk: 'EVT#00000001' },
        { pk: 'M#m1', sk: 'ITEM#i1' },
      ],
      [{ pk: 'M#m1', sk: 'SEG#00000001' }],
      [{ pk: 'PURGE', sk: 'm1' }],
    ]);
    expect(inputs(QueryCommand)).toEqual([
      { ...sourceKeys, ExclusiveStartKey: undefined },
      { ...allKeys, ExclusiveStartKey: undefined },
      { ...allKeys, ExclusiveStartKey: { pk: 'M#m1', sk: 'ITEM#i1' } },
    ]);
  });

  it('stops after about `maxRows` rows, asks for no more than it may delete, and leaves the note for the next call', async () => {
    ddb
      .on(QueryCommand)
      .resolvesOnce({ Items: [{ pk: 'M#m1', sk: 'SRC#notion:b1' }] })
      .resolvesOnce({ Items: [{ pk: 'M#m1', sk: 'ITEM#i1' }, { pk: 'M#m1', sk: 'ITEM#i2' }], LastEvaluatedKey: { pk: 'M#m1', sk: 'ITEM#i2' } })
      .resolvesOnce({ Items: [{ pk: 'M#m1', sk: 'ITEM#i3' }, { pk: 'M#m1', sk: 'ITEM#i4' }], LastEvaluatedKey: { pk: 'M#m1', sk: 'ITEM#i4' } });
    expect(await repo.deleteMeeting('m1', 5)).toBe(false);
    expect(inputs<{ Limit: number }>(QueryCommand).map((input) => input.Limit)).toEqual([5, 4, 2]);
    expect(deletes().flat()).not.toContainEqual({ pk: 'PURGE', sk: 'm1' });
    expect(deletes()).toHaveLength(3);
  });

  it('stops right after the source binding when that used up the allowance', async () => {
    ddb.on(QueryCommand).resolvesOnce({ Items: [{ pk: 'M#m1', sk: 'SRC#notion:b1' }] });
    expect(await repo.deleteMeeting('m1', 1)).toBe(false);
    expect(ddb.commandCalls(QueryCommand)).toHaveLength(1);
    expect(deletes()).toHaveLength(1);
  });

  it('stops when the source bindings alone exceed the allowance', async () => {
    ddb.on(QueryCommand).resolvesOnce({ Items: [{ pk: 'M#m1', sk: 'SRC#notion:b1' }], LastEvaluatedKey: { pk: 'M#m1', sk: 'SRC#notion:b1' } });
    expect(await repo.deleteMeeting('m1', 1)).toBe(false);
    expect(ddb.commandCalls(QueryCommand)).toHaveLength(1);
  });

  it('carries on where an interrupted deletion stopped: the same call again finishes it', async () => {
    ddb.on(QueryCommand).resolvesOnce({}).resolvesOnce({ Items: [{ pk: 'M#m1', sk: 'SEG#00000009' }] });
    expect(await repo.deleteMeeting('m1', 4000)).toBe(true);
    expect(inputs(TransactWriteCommand)).toEqual([firstStep]);
    expect(deletes()).toEqual([[{ pk: 'M#m1', sk: 'SEG#00000009' }], [{ pk: 'PURGE', sk: 'm1' }]]);
  });

  it('lists the meetings whose deletion has not finished', async () => {
    ddb.on(QueryCommand).resolvesOnce({ Items: [{ pk: 'PURGE', sk: 'm1' }], LastEvaluatedKey: { pk: 'PURGE', sk: 'm1' } }).resolvesOnce({ Items: [{ pk: 'PURGE', sk: 'm2' }] });
    expect(await repo.listPendingDeletions()).toEqual(['m1', 'm2']);
    expect(inputs<{ ExpressionAttributeValues: unknown }>(QueryCommand)[0]?.ExpressionAttributeValues).toEqual({ ':pk': 'PURGE' });
  });

  it('does not mistake a row whose key merely contains CONN# or SRC# for a pointer', async () => {
    ddb.on(QueryCommand).resolvesOnce({}).resolvesOnce({ Items: [{ pk: 'M#m1', sk: 'ITEM#CONN#x' }, { pk: 'M#m1', sk: 'XSRC#y' }] });
    await repo.deleteMeeting('m1');
    expect(deletes()[0]).toEqual([
      { pk: 'M#m1', sk: 'ITEM#CONN#x' },
      { pk: 'M#m1', sk: 'XSRC#y' },
    ]);
  });

  it('deletes in batches of 25 and repeats what DynamoDB left unprocessed', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ pk: 'M#m1', sk: `ITEM#i${i}` }));
    const unprocessed = [{ DeleteRequest: { Key: { pk: 'M#m1', sk: 'ITEM#i3' } } }];
    ddb.on(QueryCommand).resolvesOnce({}).resolvesOnce({ Items: rows });
    ddb.on(BatchWriteCommand).resolvesOnce({ UnprocessedItems: { [TABLE]: unprocessed } }).resolves({});
    await repo.deleteMeeting('m1');
    expect(deletes().map((batch) => batch.length)).toEqual([25, 6, 1]);
    expect(deletes()[1]?.[0]).toEqual({ pk: 'M#m1', sk: 'ITEM#i3' });
  });

  it('is idempotent: deleting a meeting that is not there writes and removes the note, nothing else', async () => {
    ddb.on(QueryCommand).resolves({});
    expect(await repo.deleteMeeting('m1')).toBe(true);
    expect(deletes()).toEqual([[{ pk: 'PURGE', sk: 'm1' }]]);
  });

  it('refuses a hostile meeting id before any request', async () => {
    await expect(repo.deleteMeeting('m1#x')).rejects.toBeInstanceOf(InvalidKeyError);
    expect(ddb.calls()).toHaveLength(0);
  });
});

describe('key safety', () => {
  const clock = { now: () => '2026-12-15T10:00:00.900Z' };
  const repo = new DynamoMeetingRepository(doc, TABLE, clock, 0);
  const connections = new DynamoConnectionRepository(doc, TABLE, clock);
  const store = new DynamoConfigStore(doc, TABLE, clock);
  const conn = (over: Partial<{ connectionId: string; meetingId: string }>) => ({ connectionId: 'c1', meetingId: 'm1', peer: 'p1', name: 'n', ...over });

  const rejected = async (kind: string, run: () => Promise<unknown>): Promise<void> => {
    const error = await run().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(InvalidKeyError);
    expect(error).toMatchObject({ name: 'InvalidKeyError', kind, message: `Invalid ${kind}` });
  };

  it.each(['', 'm#1', 'm1#META', '#m1', 'a b', 'é', 'm1\n', 'x'.repeat(65), ['m1'] as unknown as string])(
    'refuses the meeting id %j everywhere, before any request',
    async (id) => {
      await rejected('meeting id', () => repo.getMeeting(id));
      await rejected('meeting id', () => repo.createMeeting(meeting({ id }), undefined));
      await rejected('meeting id', () => repo.commit(meeting({ id }), 1, []));
      await rejected('meeting id', () => repo.listEvents(id, 0, 10));
      await rejected('meeting id', () => repo.deleteMeeting(id));
      await rejected('meeting id', () => repo.listItems(id));
      await rejected('meeting id', () => repo.listSegments(id));
      await rejected('meeting id', () => repo.putSegments(id, [segment(1)]));
      await rejected('meeting id', () => connections.addConnection(conn({ meetingId: id })));
      await rejected('meeting id', () => connections.listConnections(id));
      expect(ddb.calls()).toHaveLength(0);
    },
  );

  it('accepts ids made of letters, digits, _ and - up to their longest length', async () => {
    ddb.on(GetCommand).resolves({});
    ddb.on(TransactWriteCommand).resolves({});
    ddb.on(DeleteCommand).resolves({});
    const id = `Az09_-${'x'.repeat(58)}`;
    await repo.getMeeting(id);
    expect(inputs<{ Key: unknown }>(GetCommand)[0]?.Key).toEqual({ pk: `M#${id}`, sk: 'META' });
    const itemId = `Az09_-${'i'.repeat(34)}`;
    expect(await repo.commit(meeting(), 1, [item(itemId, 1)])).toBe(true);
    const connectionId = `Az09_=+/-${'c'.repeat(119)}`;
    await connections.getConnection(connectionId);
    expect(inputs<{ Key: unknown }>(GetCommand)[1]?.Key).toEqual({ pk: `CONN#${connectionId}`, sk: 'META' });
    const sourceKey = `notion:Az09_-${'s'.repeat(67)}`;
    await repo.findMeetingIdBySource(sourceKey);
    expect(inputs<{ Key: unknown }>(GetCommand)[2]?.Key).toEqual({ pk: `SRC#${sourceKey}`, sk: 'META' });
    const key = `Az09._:-${'k'.repeat(192)}`;
    await store.delete(key);
    expect(inputs<{ Key: unknown }>(DeleteCommand)[0]?.Key).toEqual({ pk: 'CFG', sk: key });
  });

  it.each(['', 'i#1', 'i 1', '#i1', 'i1#', 'x'.repeat(41)])('refuses to commit an item with the id %j', async (id) => {
    await rejected('item id', () => repo.commit(meeting(), 1, [item(id, 1)]));
    expect(ddb.calls()).toHaveLength(0);
  });

  it.each([-1, 1.5, Number.NaN, 100_000_000])('refuses the revision / sequence number %j', async (n) => {
    await rejected('revision', () => repo.commit(meeting(), 1, [], event(n)));
    await rejected('segment sequence', () => repo.putSegments('m1', [segment(n)]));
    expect(ddb.calls()).toHaveLength(0);
  });

  it.each([-2, 0.5, Number.NaN, 100_000_000])('refuses to list events after revision %j', async (after) => {
    await rejected('revision', () => repo.listEvents('m1', after, 10));
    expect(ddb.calls()).toHaveLength(0);
  });

  it('accepts the first and the last sequence number', async () => {
    ddb.on(BatchWriteCommand).resolves({});
    ddb.on(TransactWriteCommand).resolves({});
    await repo.putSegments('m1', [segment(0), segment(99_999_999)]);
    expect(await repo.commit(meeting(), 1, [], event(0))).toBe(true);
    expect(await repo.commit(meeting(), 1, [], event(99_999_999))).toBe(true);
    expect(ddb.calls()).toHaveLength(3);
  });

  it.each(['', 'c#1', '#c1', 'c1#', 'c 1', 'x'.repeat(129)])('refuses the connection id %j', async (id) => {
    await rejected('connection id', () => connections.addConnection(conn({ connectionId: id })));
    await rejected('connection id', () => connections.getConnection(id));
    await rejected('connection id', () => connections.removeConnection(id));
    await rejected('connection id', () => connections.countUnauthenticated(id));
    expect(ddb.calls()).toHaveLength(0);
  });

  it.each(['', 'notion', 'notion:', ':b1', 'Notion:b1', 'notion:b#1', 'x notion:b1', 'notion:b1 x', 'notion:b1:c', `notion:${'x'.repeat(74)}`])(
    'refuses the source key %j',
    async (sourceKey) => {
      await rejected('source key', () => repo.createMeeting(meeting(), sourceKey));
      await rejected('source key', () => repo.findMeetingIdBySource(sourceKey));
      expect(ddb.calls()).toHaveLength(0);
    },
  );

  it.each(['', 'k#1', 'k 1', '#k', 'k#', 'x'.repeat(201)])('refuses the config key %j', async (key) => {
    await rejected('config key', () => store.get(key));
    await rejected('config key', async () => store.setIfAbsent(key, 'v'));
    await rejected('config key', () => store.set(key, 'v'));
    await rejected('config key', () => store.delete(key));
    expect(ddb.calls()).toHaveLength(0);
  });

  it.each(['k#', '#k', 'k k', 'x'.repeat(201)])('refuses the config key prefix %j', async (prefix) => {
    await rejected('config key prefix', () => store.list(prefix));
    expect(ddb.calls()).toHaveLength(0);
  });
});

describe('data retention', () => {
  const DAY = 86_400;
  const clock = { now: () => '2026-12-15T10:00:00.900Z' };
  const repo = new DynamoMeetingRepository(doc, TABLE, clock, 90 * DAY);
  const created = Math.floor(Date.UTC(2026, 10, 1, 8, 30, 0) / 1000);
  const m = meeting({ createdAt: '2026-11-01T08:30:00.700Z', writeCount: 8 });

  it('lets a new meeting, its live-index entry and its source binding expire one retention period after its creation', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    await repo.createMeeting(m, 'notion:b1');
    const [{ TransactItems }] = inputs<{ TransactItems: Array<{ Put: { Item: unknown } }> }>(TransactWriteCommand) as [
      { TransactItems: Array<{ Put: { Item: unknown } }> },
    ];
    expect(TransactItems.map((entry) => entry.Put.Item)).toEqual([
      { pk: 'M#m1', sk: 'META', writeCount: 8, data: m, ttl: created + 90 * DAY },
      { pk: 'LIVE', sk: 'm1', ttl: created + 90 * DAY },
      { pk: 'SRC#notion:b1', sk: 'META', meetingId: 'm1', ttl: created + 90 * DAY },
      { pk: 'M#m1', sk: 'SRC#notion:b1', ttl: created + 90 * DAY },
    ]);
  });

  it('keeps the same expiry on every later commit, for the meeting, its items and its replay events alike', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    const a = item('i1', 1);
    await repo.commit(m, 7, [a], event(4, [a]));
    const [{ TransactItems }] = inputs<{ TransactItems: Array<{ Put: { Item: unknown } }> }>(TransactWriteCommand) as [
      { TransactItems: Array<{ Put: { Item: unknown } }> },
    ];
    expect(TransactItems.map((entry) => entry.Put.Item)).toEqual([
      { pk: 'M#m1', sk: 'META', writeCount: 8, data: m, ttl: created + 90 * DAY },
      { pk: 'M#m1', sk: 'ITEM#i1', data: a, ttl: created + 90 * DAY },
      { pk: 'M#m1', sk: 'EVT#00000004', data: event(4, [a]), ttl: created + 90 * DAY },
    ]);
  });

  it('lets transcript segments expire one retention period after they were stored', async () => {
    ddb.on(BatchWriteCommand).resolves({});
    await repo.putSegments('m1', [segment(1)]);
    const now = Math.floor(Date.UTC(2026, 11, 15, 10, 0, 0) / 1000);
    expect(inputs(BatchWriteCommand)).toEqual([
      {
        RequestItems: {
          [TABLE]: [{ PutRequest: { Item: { pk: 'M#m1', sk: 'SEG#00000001', data: segment(1), ttl: now + 90 * DAY } } }],
        },
      },
    ]);
  });

  it('stores whole seconds even for a fractional retention period', async () => {
    ddb.on(BatchWriteCommand).resolves({});
    await new DynamoMeetingRepository(doc, TABLE, clock, 0.5).putSegments('m1', [segment(1)]);
    const [{ RequestItems }] = inputs<{ RequestItems: Record<string, Array<{ PutRequest: { Item: { ttl: number } } }>> }>(
      BatchWriteCommand,
    ) as [{ RequestItems: Record<string, Array<{ PutRequest: { Item: { ttl: number } } }>> }];
    expect(RequestItems[TABLE]?.[0]?.PutRequest.Item.ttl).toBe(Math.floor(Date.UTC(2026, 11, 15, 10, 0, 1) / 1000));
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
    expect(DEFAULT_RETENTION_DAYS).toBe(90);
  });
});

describe('DynamoConnectionRepository', () => {
  const clock = { now: () => '2026-12-15T10:00:00.900Z' };
  const repo = new DynamoConnectionRepository(doc, TABLE, clock);
  const now = Math.floor(Date.UTC(2026, 11, 15, 10, 0, 0) / 1000);
  const ttl = now + 86_400;
  const c1 = { connectionId: 'c1', meetingId: 'm1', peer: 'peer-1', name: '田中' };

  it('registers a connection under the meeting and by id, with who it is, expiring after 24h', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    await repo.addConnection(c1);
    expect(inputs(TransactWriteCommand)).toEqual([
      {
        TransactItems: [
          { Put: { TableName: TABLE, Item: { pk: 'M#m1', sk: 'CONN#c1', connectionId: 'c1', peer: 'peer-1', name: '田中', ttl } } },
          { Put: { TableName: TABLE, Item: { pk: 'CONN#c1', sk: 'META', meetingId: 'm1', peer: 'peer-1', name: '田中', ttl } } },
        ],
      },
    ]);
  });

  it('reads a registered connection', async () => {
    ddb.on(GetCommand).resolves({ Item: { pk: 'CONN#c1', sk: 'META', meetingId: 'm1', peer: 'peer-1', name: '田中', ttl } });
    expect(await repo.getConnection('c1')).toEqual(c1);
    expect(inputs(GetCommand)).toEqual([{ TableName: TABLE, Key: { pk: 'CONN#c1', sk: 'META' }, ConsistentRead: true }]);
  });

  it('knows nothing about a connection that never authenticated', async () => {
    ddb.on(GetCommand).resolves({});
    expect(await repo.getConnection('c1')).toBeUndefined();
  });

  it('removes both rows of a known connection and returns what was stored', async () => {
    ddb
      .on(DeleteCommand)
      .resolvesOnce({ Attributes: { pk: 'CONN#c1', sk: 'META', meetingId: 'm1', peer: 'peer-1', name: '田中', ttl } })
      .resolves({});
    expect(await repo.removeConnection('c1')).toEqual(c1);
    expect(inputs(DeleteCommand)).toEqual([
      { TableName: TABLE, Key: { pk: 'CONN#c1', sk: 'META' }, ReturnValues: 'ALL_OLD' },
      { TableName: TABLE, Key: { pk: 'M#m1', sk: 'CONN#c1' } },
    ]);
  });

  it('returns nothing when removing an unknown connection', async () => {
    ddb.on(DeleteCommand).resolves({});
    expect(await repo.removeConnection('gone')).toBeUndefined();
    expect(ddb.commandCalls(DeleteCommand)).toHaveLength(1);
  });

  it('lists the connections of a meeting across result pages', async () => {
    ddb
      .on(QueryCommand)
      .resolvesOnce({ Items: [{ connectionId: 'c1', peer: 'peer-1', name: '田中' }], LastEvaluatedKey: { pk: 'M#m1', sk: 'CONN#c1' } })
      .resolvesOnce({ Items: [{ connectionId: 'c2', peer: 'peer-2', name: '' }] });
    expect(await repo.listConnections('m1')).toEqual([c1, { connectionId: 'c2', meetingId: 'm1', peer: 'peer-2', name: '' }]);
    expect(inputs<{ ExpressionAttributeValues: unknown }>(QueryCommand)[0]?.ExpressionAttributeValues).toEqual({
      ':pk': 'M#m1',
      ':prefix': 'CONN#',
    });
  });

  describe('frame budget (third audit, R1)', () => {
    const row = { pk: 'CONN#c1', sk: 'META', meetingId: 'm1', peer: 'peer-1', name: '田中', ttl };
    const update = (UpdateExpression: string, ConditionExpression: string) => ({
      TableName: TABLE,
      Key: { pk: 'CONN#c1', sk: 'META' },
      UpdateExpression,
      ConditionExpression,
      ExpressionAttributeNames: { '#w': 'frameWindow', '#n': 'frames' },
      ExpressionAttributeValues: { ':w': 170_000, ':k': 2 },
      ReturnValues: 'ALL_NEW',
      ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
    });
    const conditionFailed = (Item?: unknown): Error => Object.assign(named('ConditionalCheckFailedException'), Item === undefined ? {} : { Item });

    it('counts a frame of the current window with one conditional update that returns the connection', async () => {
      ddb.on(UpdateCommand).resolves({ Attributes: { ...row, frameWindow: 170_000, frames: 7 } });
      expect(await repo.countFrame('c1', 170_000, 2)).toEqual({ connection: c1, frames: 7 });
      expect(inputs(UpdateCommand)).toEqual([update('ADD #n :k', '#w = :w')]);
    });

    it('starts a new window with a second update when the stored window is another one', async () => {
      ddb
        .on(UpdateCommand)
        .rejectsOnce(conditionFailed({ pk: { S: 'CONN#c1' } }))
        .resolvesOnce({ Attributes: { ...row, frameWindow: 170_000, frames: 2 } });
      expect(await repo.countFrame('c1', 170_000, 2)).toEqual({ connection: c1, frames: 2 });
      expect(inputs(UpdateCommand)).toEqual([update('ADD #n :k', '#w = :w'), update('SET #w = :w, #n = :k', 'attribute_exists(pk)')]);
    });

    it('knows nothing of a connection that is not registered, and writes nothing for it', async () => {
      ddb.on(UpdateCommand).rejects(conditionFailed());
      expect(await repo.countFrame('c1', 170_000, 2)).toBeUndefined();
      expect(ddb.commandCalls(UpdateCommand)).toHaveLength(1);
    });

    it('does not write back a connection that was removed between the two updates', async () => {
      ddb.on(UpdateCommand).rejectsOnce(conditionFailed({})).rejectsOnce(conditionFailed());
      expect(await repo.countFrame('c1', 170_000, 2)).toBeUndefined();
      expect(ddb.commandCalls(UpdateCommand)).toHaveLength(2);
    });

    it('rethrows any other failure of the first update, and refuses a hostile connection id', async () => {
      ddb.on(UpdateCommand).rejectsOnce(named('ThrottlingException'));
      await expect(repo.countFrame('c1', 170_000, 1)).rejects.toThrow('ThrottlingException');
      expect(ddb.commandCalls(UpdateCommand)).toHaveLength(1);
      await expect(repo.countFrame('c 1', 170_000, 1)).rejects.toBeInstanceOf(InvalidKeyError);
    });

    it('rethrows any other failure of the second update', async () => {
      ddb.on(UpdateCommand).rejectsOnce(conditionFailed({})).rejectsOnce(named('InternalServerError'));
      await expect(repo.countFrame('c1', 170_000, 1)).rejects.toThrow('InternalServerError');
      expect(ddb.commandCalls(UpdateCommand)).toHaveLength(2);
    });
  });

  it('counts the messages of an unauthenticated connection atomically, in a row that expires by itself', async () => {
    ddb.on(UpdateCommand).resolvesOnce({ Attributes: { n: 1 } }).resolvesOnce({ Attributes: { n: 2 } });
    expect(await repo.countUnauthenticated('c1')).toBe(1);
    expect(await repo.countUnauthenticated('c1')).toBe(2);
    expect(inputs(UpdateCommand)[0]).toEqual({
      TableName: TABLE,
      Key: { pk: 'UNAUTH#c1', sk: 'META' },
      UpdateExpression: 'ADD #n :one SET #ttl = if_not_exists(#ttl, :ttl)',
      ExpressionAttributeNames: { '#n': 'n', '#ttl': 'ttl' },
      ExpressionAttributeValues: { ':one': 1, ':ttl': now + 3 * 3600 },
      ReturnValues: 'UPDATED_NEW',
    });
  });
});

describe('DynamoConfigStore', () => {
  const clock = { now: () => '2026-12-15T10:00:00.900Z' };
  const now = Math.floor(Date.UTC(2026, 11, 15, 10, 0, 0) / 1000);
  const store = new DynamoConfigStore(doc, TABLE, clock);

  it('reads a stored value', async () => {
    ddb.on(GetCommand).resolves({ Item: { pk: 'CFG', sk: 'k', value: 'v' } });
    expect(await store.get('k')).toBe('v');
    expect(inputs(GetCommand)).toEqual([{ TableName: TABLE, Key: { pk: 'CFG', sk: 'k' }, ConsistentRead: true }]);
  });

  it('returns undefined for a missing key', async () => {
    ddb.on(GetCommand).resolves({});
    expect(await store.get('k')).toBeUndefined();
  });

  it('reads an entry until the second it expires, even though DynamoDB still stores it afterwards', async () => {
    ddb
      .on(GetCommand)
      .resolvesOnce({ Item: { pk: 'CFG', sk: 'k', value: 'v', ttl: now + 1 } })
      .resolvesOnce({ Item: { pk: 'CFG', sk: 'k', value: 'v', ttl: now } })
      .resolvesOnce({ Item: { pk: 'CFG', sk: 'k', value: 'v', ttl: now - 1 } });
    expect(await store.get('k')).toBe('v');
    expect(await store.get('k')).toBeUndefined();
    expect(await store.get('k')).toBeUndefined();
  });

  it('writes a value only when the key is absent or its entry has expired', async () => {
    ddb.on(PutCommand).resolves({});
    expect(await store.setIfAbsent('k', 'v')).toBe(true);
    expect(inputs(PutCommand)).toEqual([
      {
        TableName: TABLE,
        Item: { pk: 'CFG', sk: 'k', value: 'v' },
        ConditionExpression: 'attribute_not_exists(pk) OR #ttl <= :now',
        ExpressionAttributeNames: { '#ttl': 'ttl' },
        ExpressionAttributeValues: { ':now': now },
      },
    ]);
  });

  it('lets an entry written with a time to live expire that many seconds from now', async () => {
    ddb.on(PutCommand).resolves({});
    expect(await store.setIfAbsent('whk:e1', '1', 172_800)).toBe(true);
    await store.set('notion.handshakeArmedUntil', 'x', 600);
    await store.set('zero', 'x', 0);
    expect(inputs<{ Item: unknown }>(PutCommand).map((input) => input.Item)).toEqual([
      { pk: 'CFG', sk: 'whk:e1', value: '1', ttl: now + 172_800 },
      { pk: 'CFG', sk: 'notion.handshakeArmedUntil', value: 'x', ttl: now + 600 },
      { pk: 'CFG', sk: 'zero', value: 'x', ttl: now },
    ]);
  });

  it('reports false when the key already has a value', async () => {
    ddb.on(PutCommand).rejects(named('ConditionalCheckFailedException'));
    expect(await store.setIfAbsent('k', 'v2')).toBe(false);
  });

  it('rethrows unexpected write failures', async () => {
    const boom = named('AccessDeniedException');
    ddb.on(PutCommand).rejects(boom);
    await expect(store.setIfAbsent('k', 'v')).rejects.toBe(boom);
    await expect(store.set('k', 'v')).rejects.toBe(boom);
  });

  it('sets or replaces a value unconditionally', async () => {
    ddb.on(PutCommand).resolves({});
    await store.set('k', 'v');
    expect(inputs(PutCommand)).toEqual([{ TableName: TABLE, Item: { pk: 'CFG', sk: 'k', value: 'v' } }]);
  });

  it('lists the current entries whose key starts with a prefix', async () => {
    ddb.on(QueryCommand).resolves({
      Items: [
        { pk: 'CFG', sk: 'push:a', value: 'A' },
        { pk: 'CFG', sk: 'push:b', value: 'B', ttl: now },
        { pk: 'CFG', sk: 'push:c', value: 'C', ttl: now + 60 },
      ],
    });
    expect(await store.list('push:')).toEqual([
      { key: 'push:a', value: 'A' },
      { key: 'push:c', value: 'C' },
    ]);
    expect(inputs(QueryCommand)).toEqual([
      {
        TableName: TABLE,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
        ExpressionAttributeValues: { ':pk': 'CFG', ':prefix': 'push:' },
        ConsistentRead: true,
        ExclusiveStartKey: undefined,
      },
    ]);
  });

  it('lists everything for the empty prefix', async () => {
    ddb.on(QueryCommand).resolves({ Items: [{ pk: 'CFG', sk: 'k', value: 'v' }] });
    expect(await store.list('')).toEqual([{ key: 'k', value: 'v' }]);
  });

  it('deletes a value', async () => {
    ddb.on(DeleteCommand).resolves({});
    await store.delete('k');
    expect(inputs(DeleteCommand)).toEqual([{ TableName: TABLE, Key: { pk: 'CFG', sk: 'k' } }]);
  });
});

describe('second audit: purged items, clearing the replay log, atomic counters', () => {
  const clock = { now: () => '2026-12-15T10:00:00.900Z' };
  const now = Math.floor(Date.UTC(2026, 11, 15, 10, 0, 0) / 1000);
  const repo = new DynamoMeetingRepository(doc, TABLE, clock, 0);
  const store = new DynamoConfigStore(doc, TABLE, clock);

  it('deletes purged items in the very transaction that stores the change (N1)', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    const a = item('i1', 1);
    const e: BoardEvent = { ...event(12, [a]), removed: ['i7', 'i8'] };
    expect(await repo.commit(meeting({ writeCount: 8 }), 7, [a], e, ['i7', 'i8'])).toBe(true);
    const sent = inputs<{ TransactItems: unknown[] }>(TransactWriteCommand);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.TransactItems.slice(1)).toEqual([
      { Put: { TableName: TABLE, Item: { pk: 'M#m1', sk: 'ITEM#i1', data: a } } },
      { Delete: { TableName: TABLE, Key: { pk: 'M#m1', sk: 'ITEM#i7' } } },
      { Delete: { TableName: TABLE, Key: { pk: 'M#m1', sk: 'ITEM#i8' } } },
      { Put: { TableName: TABLE, Item: { pk: 'M#m1', sk: 'EVT#00000012', data: e } } },
    ]);
  });

  it('removes nothing when no ids are given', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    await repo.commit(meeting({ writeCount: 8 }), 7, [], undefined, []);
    await repo.commit(meeting({ writeCount: 9 }), 8, []);
    for (const sent of inputs<{ TransactItems: unknown[] }>(TransactWriteCommand)) expect(sent.TransactItems).toHaveLength(1);
  });

  it.each(['', 'i#1', 'i 1', 'x'.repeat(41)])('refuses to purge an item with the id %j', async (id) => {
    await expect(repo.commit(meeting(), 1, [], undefined, [id])).rejects.toBeInstanceOf(InvalidKeyError);
    expect(ddb.calls()).toHaveLength(0);
  });

  it('deletes every replay event of a meeting, page by page, and nothing else (N6)', async () => {
    ddb
      .on(QueryCommand)
      .resolvesOnce({ Items: [{ pk: 'M#m1', sk: 'EVT#00000001' }, { pk: 'M#m1', sk: 'EVT#00000002' }], LastEvaluatedKey: { pk: 'M#m1', sk: 'EVT#00000002' } })
      .resolvesOnce({ Items: [{ pk: 'M#m1', sk: 'EVT#00000009' }] });
    ddb.on(BatchWriteCommand).resolves({});
    await repo.deleteEvents('m1');
    const query = {
      TableName: TABLE,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
      ExpressionAttributeValues: { ':pk': 'M#m1', ':prefix': 'EVT#' },
      ProjectionExpression: 'pk, sk',
      ConsistentRead: true,
    };
    expect(inputs(QueryCommand)).toEqual([
      { ...query, ExclusiveStartKey: undefined },
      { ...query, ExclusiveStartKey: { pk: 'M#m1', sk: 'EVT#00000002' } },
    ]);
    expect(inputs(BatchWriteCommand)).toEqual([
      { RequestItems: { [TABLE]: [{ DeleteRequest: { Key: { pk: 'M#m1', sk: 'EVT#00000001' } } }, { DeleteRequest: { Key: { pk: 'M#m1', sk: 'EVT#00000002' } } }] } },
      { RequestItems: { [TABLE]: [{ DeleteRequest: { Key: { pk: 'M#m1', sk: 'EVT#00000009' } } }] } },
    ]);
  });

  it('has nothing to delete in an empty replay log, and refuses a hostile meeting id', async () => {
    ddb.on(QueryCommand).resolves({});
    await repo.deleteEvents('m1');
    expect(ddb.commandCalls(BatchWriteCommand)).toHaveLength(0);
    await expect(repo.deleteEvents('m#1')).rejects.toBeInstanceOf(InvalidKeyError);
  });

  it('increments a counter atomically and returns the new count (N10b)', async () => {
    ddb.on(UpdateCommand).resolvesOnce({ Attributes: { n: 1 } }).resolvesOnce({ Attributes: { n: 21 } });
    expect(await store.increment('pushcount:t1:2026-12-15', 172_800)).toBe(1);
    expect(await store.increment('pushcount:t1:2026-12-15', 172_800)).toBe(21);
    expect(inputs(UpdateCommand)[0]).toEqual({
      TableName: TABLE,
      Key: { pk: 'CFG', sk: 'pushcount:t1:2026-12-15' },
      UpdateExpression: 'ADD #n :one SET #ttl = if_not_exists(#ttl, :ttl)',
      ConditionExpression: 'attribute_not_exists(#ttl) OR #ttl > :now',
      ExpressionAttributeNames: { '#n': 'n', '#ttl': 'ttl' },
      ExpressionAttributeValues: { ':one': 1, ':ttl': now + 172_800, ':now': now },
      ReturnValues: 'UPDATED_NEW',
    });
    expect(ddb.commandCalls(PutCommand)).toHaveLength(0);
  });

  it('starts an expired counter that DynamoDB has not removed yet again at 1', async () => {
    ddb.on(UpdateCommand).rejects(named('ConditionalCheckFailedException'));
    ddb.on(PutCommand).resolves({});
    expect(await store.increment('c', 60)).toBe(1);
    expect(inputs(PutCommand)).toEqual([{ TableName: TABLE, Item: { pk: 'CFG', sk: 'c', n: 1, ttl: now + 60 } }]);
  });

  it('rethrows any other failure of a counter and refuses a hostile key', async () => {
    const boom = named('ProvisionedThroughputExceededException');
    ddb.on(UpdateCommand).rejects(boom);
    await expect(store.increment('c', 60)).rejects.toBe(boom);
    expect(ddb.commandCalls(PutCommand)).toHaveLength(0);
    await expect(store.increment('a#b', 60)).rejects.toBeInstanceOf(InvalidKeyError);
  });

  it('does not list counters among the values', async () => {
    ddb.on(QueryCommand).resolves({ Items: [{ pk: 'CFG', sk: 'push:a', value: 'A' }, { pk: 'CFG', sk: 'push:n', n: 3, ttl: now + 60 }, { pk: 'CFG', sk: 'push:z', value: '' }] });
    expect(await store.list('push:')).toEqual([
      { key: 'push:a', value: 'A' },
      { key: 'push:z', value: '' },
    ]);
    ddb.on(GetCommand).resolves({ Item: { pk: 'CFG', sk: 'push:n', n: 3 } });
    expect(await store.get('push:n')).toBeUndefined();
  });
});
