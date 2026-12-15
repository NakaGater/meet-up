import {
  BatchWriteCommand,
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import type { BoardItem, Meeting, TranscriptSegment } from '../core/types.js';
import {
  DEFAULT_RETENTION_DAYS,
  DynamoConfigStore,
  DynamoConnectionRepository,
  DynamoMeetingRepository,
  retentionSeconds,
} from './dynamo.js';

// aws-sdk-client-mock's typings lag behind the installed AWS SDK (its runtime API is compatible),
// so the mock is used through this minimal structural view.
interface Stub {
  resolves(output: unknown): Stub;
  resolvesOnce(output: unknown): Stub;
  rejects(error: unknown): Stub;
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

const meeting = (over: Partial<Meeting> = {}): Meeting => ({
  id: 'm1',
  title: 'Weekly',
  status: 'live',
  source: { type: 'notion', pageId: 'p1', blockId: 'b1' },
  editKeyHash: 'eh',
  viewKeyHash: 'vh',
  summary: '',
  summaryLocked: false,
  revision: 3,
  writeCount: 7,
  summarizedSeq: 0,
  lastSeq: 0,
  itemCounter: 0,
  createdAt: '2026-12-15T00:00:00.000Z',
  updatedAt: '2026-12-15T00:00:00.000Z',
  lastTranscriptAt: '',
  lastSummarizedAt: '',
  endedAt: '',
  tickSeq: 0,
  tickClaimedAt: '',
  endRequested: false,
  summarizeFailures: 0,
  lastSummarizeAttemptAt: '',
  sourceEndedAt: '',
  ...over,
});

const item = (id: string, order: number): BoardItem => ({
  id,
  kind: 'topic',
  text: `text ${id}`,
  detail: '',
  status: 'active',
  owner: '',
  due: '',
  topicId: '',
  origin: 'ai',
  lockedFields: [],
  deleted: false,
  version: 1,
  updatedAt: '2026-12-15T00:00:00.000Z',
  updatedBy: 'AI',
  order,
});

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
    ]);
  });

  it('keeps the same expiry on every later commit, for the meeting and its items alike', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    const a = item('i1', 1);
    await repo.commit(m, 7, [a]);
    const [{ TransactItems }] = inputs<{ TransactItems: Array<{ Put: { Item: unknown } }> }>(TransactWriteCommand) as [
      { TransactItems: Array<{ Put: { Item: unknown } }> },
    ];
    expect(TransactItems.map((entry) => entry.Put.Item)).toEqual([
      { pk: 'M#m1', sk: 'META', writeCount: 8, data: m, ttl: created + 90 * DAY },
      { pk: 'M#m1', sk: 'ITEM#i1', data: a, ttl: created + 90 * DAY },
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
  const ttl = Math.floor(Date.UTC(2026, 11, 15, 10, 0, 0) / 1000) + 86_400;

  it('registers a connection under the meeting and by id, expiring after 24h', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    await repo.addConnection('m1', 'c1');
    expect(inputs(TransactWriteCommand)).toEqual([
      {
        TransactItems: [
          { Put: { TableName: TABLE, Item: { pk: 'M#m1', sk: 'CONN#c1', connectionId: 'c1', ttl } } },
          { Put: { TableName: TABLE, Item: { pk: 'CONN#c1', sk: 'META', meetingId: 'm1', ttl } } },
        ],
      },
    ]);
  });

  it('removes both rows of a known connection', async () => {
    ddb.on(GetCommand).resolves({ Item: { pk: 'CONN#c1', sk: 'META', meetingId: 'm1', ttl } });
    ddb.on(TransactWriteCommand).resolves({});
    await repo.removeConnection('c1');
    expect(inputs(GetCommand)).toEqual([{ TableName: TABLE, Key: { pk: 'CONN#c1', sk: 'META' }, ConsistentRead: true }]);
    expect(inputs(TransactWriteCommand)).toEqual([
      {
        TransactItems: [
          { Delete: { TableName: TABLE, Key: { pk: 'M#m1', sk: 'CONN#c1' } } },
          { Delete: { TableName: TABLE, Key: { pk: 'CONN#c1', sk: 'META' } } },
        ],
      },
    ]);
  });

  it('does nothing when removing an unknown connection', async () => {
    ddb.on(GetCommand).resolves({});
    await repo.removeConnection('gone');
    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it('lists the connection ids of a meeting across result pages', async () => {
    ddb
      .on(QueryCommand)
      .resolvesOnce({ Items: [{ connectionId: 'c1' }], LastEvaluatedKey: { pk: 'M#m1', sk: 'CONN#c1' } })
      .resolvesOnce({ Items: [{ connectionId: 'c2' }] });
    expect(await repo.listConnections('m1')).toEqual(['c1', 'c2']);
    expect(inputs<{ ExpressionAttributeValues: unknown }>(QueryCommand)[0]?.ExpressionAttributeValues).toEqual({
      ':pk': 'M#m1',
      ':prefix': 'CONN#',
    });
  });
});

describe('DynamoConfigStore', () => {
  const store = new DynamoConfigStore(doc, TABLE);

  it('reads a stored value', async () => {
    ddb.on(GetCommand).resolves({ Item: { pk: 'CFG#k', sk: 'META', value: 'v' } });
    expect(await store.get('k')).toBe('v');
    expect(inputs(GetCommand)).toEqual([{ TableName: TABLE, Key: { pk: 'CFG#k', sk: 'META' }, ConsistentRead: true }]);
  });

  it('returns undefined for a missing key', async () => {
    ddb.on(GetCommand).resolves({});
    expect(await store.get('k')).toBeUndefined();
  });

  it('writes a value only when the key is absent', async () => {
    ddb.on(PutCommand).resolves({});
    expect(await store.setIfAbsent('k', 'v')).toBe(true);
    expect(inputs(PutCommand)).toEqual([
      { TableName: TABLE, Item: { pk: 'CFG#k', sk: 'META', value: 'v' }, ConditionExpression: 'attribute_not_exists(pk)' },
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
  });

  it('deletes a value', async () => {
    ddb.on(DeleteCommand).resolves({});
    await store.delete('k');
    expect(inputs(DeleteCommand)).toEqual([{ TableName: TABLE, Key: { pk: 'CFG#k', sk: 'META' } }]);
  });
});
