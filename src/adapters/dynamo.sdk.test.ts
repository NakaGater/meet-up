/**
 * The few facts about the DynamoDB adapter that an engine cannot show (dynalite is always strongly
 * consistent, has no TransactWriteItems, never returns UnprocessedItems and does not report the old row of a
 * failed conditional update) and that matter all the same. Everything else is tested through the ports
 * against a real engine (dynamo.contract.test.ts, dynamo.test.ts). Each test says why it needs the mock.
 *
 * What these tests do NOT do: pin command contents, item order, expression text, placeholder names, page
 * sizes or the number of batches. Those are free to change as long as the port behaviour holds.
 */
import { BatchWriteCommand, DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, ScanCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { card, meeting as fixtureMeeting } from '../core/fixture.test.helper.js';
import type { BoardItem, Meeting, TranscriptSegment } from '../core/types.js';
import { DynamoConfigStore, DynamoConnectionRepository, DynamoMeetingRepository } from './dynamo.js';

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
const ddb = (mockClient as unknown as (client: unknown) => AwsMock)(DynamoDBDocumentClient);
const doc = ddb as unknown as DynamoDBDocumentClient;

const TABLE = 'meet-up-table';
const clock = { now: () => '2026-12-15T10:00:00.900Z' };
const meetings = new DynamoMeetingRepository(doc, TABLE, clock, 0);
const connections = new DynamoConnectionRepository(doc, TABLE, clock);
const config = new DynamoConfigStore(doc, TABLE, clock);

const meeting = (over: Partial<Meeting> = {}): Meeting => ({ ...fixtureMeeting, id: 'm1', status: 'live', writeCount: 1, createdAt: '2026-12-15T00:00:00.000Z', ...over });
const item = (id: string, order: number): BoardItem => card({ id, order });
const segment = (seq: number): TranscriptSegment => ({ seq, sourceId: `s${seq}`, speaker: '', text: `t${seq}` });

function named(name: string, extra: object = {}): Error {
  return Object.assign(new Error(name), { name }, extra);
}

const calls = (command: unknown) => ddb.commandCalls(command).map((call) => call.args[0].input);
/** Commands that write one row (or a batch) outside of a transaction. */
const loneWrites = () => [PutCommand, DeleteCommand, BatchWriteCommand].reduce((n, command) => n + calls(command).length, 0);

beforeEach(() => ddb.reset());

describe('consistency (an engine cannot show it: it is always strongly consistent)', () => {
  it('reads with ConsistentRead, because the optimistic lock and read-your-writes in the app depend on it', async () => {
    ddb.on(GetCommand).resolves({});
    ddb.on(QueryCommand).resolves({ Items: [] });
    ddb.on(ScanCommand).resolves({ Items: [] });
    ddb.on(TransactWriteCommand).resolves({});
    ddb.on(BatchWriteCommand).resolves({});
    await meetings.getMeeting('m1');
    await meetings.listMeetings('acme', 10);
    await meetings.indexLegacyMeetings();
    await config.forOrg('acme').get('k');
    await config.forOrg('acme').list('k');
    await meetings.findMeetingIdBySource('notion:b1');
    await meetings.listEvents('m1', 0, 10);
    await meetings.deleteEvents('m1');
    await meetings.listItems('m1');
    await meetings.listSegments('m1');
    await meetings.listLiveMeetingIds();
    await meetings.listPendingDeletions();
    await meetings.deleteMeeting('m1');
    await connections.getConnection('c1');
    await connections.listConnections('m1');
    await config.get('k');
    await config.list('k');
    const reads = [...calls(GetCommand), ...calls(QueryCommand), ...calls(ScanCommand)] as Array<{ ConsistentRead?: boolean }>;
    expect(reads.length).toBeGreaterThanOrEqual(17);
    expect(reads.filter((read) => read.ConsistentRead !== true)).toEqual([]);
  });
});

describe('atomicity (the emulation of transactions in the contract suite is not atomic)', () => {
  it.each([
    ['creating a meeting with its source binding', () => meetings.createMeeting(meeting(), 'notion:b1')],
    ['creating a meeting without a source', () => meetings.createMeeting(meeting(), undefined)],
    ['committing a change with items, removals and an event', () => meetings.commit(meeting(), 0, [item('i1', 1)], { revision: 1, at: clock.now(), by: 'AI', items: [] }, ['i2'])],
    ['committing the change that ends a meeting', () => meetings.commit(meeting({ status: 'ended' }), 0, [])],
    ['registering a connection', () => connections.addConnection({ connectionId: 'c1', meetingId: 'm1', peer: 'p', name: 'n' })],
  ])('%s is one transaction and no write on the side', async (_, act) => {
    ddb.on(TransactWriteCommand).resolves({});
    await act();
    expect(calls(TransactWriteCommand)).toHaveLength(1);
    expect(loneWrites()).toBe(0);
    expect(calls(UpdateCommand)).toHaveLength(0);
  });

  it('removes the meeting record, its live entry and notes the deletion in ONE transaction before any other row is touched', async () => {
    ddb.on(GetCommand).resolves({ Item: { pk: 'M#m1', sk: 'META', data: meeting() } });
    ddb.on(TransactWriteCommand).resolves({});
    ddb.on(QueryCommand).resolves({ Items: [{ pk: 'M#m1', sk: 'ITEM#i1' }] });
    ddb.on(BatchWriteCommand).resolves({});
    await meetings.deleteMeeting('m1');
    expect(calls(TransactWriteCommand)).toHaveLength(1);
    // Nothing was written before the transaction: of all that is not a read, it is the first command of the whole call.
    const sent = ddb.calls() as Array<{ args: [unknown] }>;
    expect(sent.find((call) => !(call.args[0] instanceof GetCommand))).toMatchObject({ args: [{ input: calls(TransactWriteCommand)[0] }] });
    const items = (calls(TransactWriteCommand)[0] as { TransactItems: Array<Record<string, { Item?: Record<string, unknown>; Key?: Record<string, unknown> }>> }).TransactItems;
    expect(items.some((entry) => entry.Delete?.Key?.pk === 'M#m1' && entry.Delete.Key.sk === 'META')).toBe(true);
    expect(items.some((entry) => entry.Put?.Item?.pk === 'PURGE' && entry.Put.Item.sk === 'm1')).toBe(true);
    // The meeting leaves its org's list in that same step.
    expect(items.some((entry) => entry.Delete?.Key?.pk === 'ORG#default' && entry.Delete.Key.sk === '2026-12-15T00:00:00.000Z#m1')).toBe(true);
  });

  it('turns a cancelled transaction into false, and any other failure into a rejection', async () => {
    for (const name of ['TransactionCanceledException', 'ConditionalCheckFailedException']) {
      ddb.reset();
      ddb.on(TransactWriteCommand).rejects(named(name));
      expect(await meetings.createMeeting(meeting(), undefined)).toBe(false);
      expect(await meetings.commit(meeting(), 0, [])).toBe(false);
    }
    ddb.reset();
    ddb.on(TransactWriteCommand).rejects(named('ProvisionedThroughputExceededException'));
    await expect(meetings.createMeeting(meeting(), undefined)).rejects.toThrow('ProvisionedThroughputExceededException');
    await expect(meetings.commit(meeting(), 0, [])).rejects.toThrow('ProvisionedThroughputExceededException');
  });
});

describe('listing the meetings stored before there were orgs (an engine cannot delete a meeting between the scan and the write)', () => {
  const legacyRow = { pk: 'M#m1', sk: 'META', writeCount: 1, data: meeting() };

  it('lists a meeting and checks that it is still there in ONE transaction, and counts it', async () => {
    ddb.on(ScanCommand).resolves({ Items: [legacyRow] });
    ddb.on(TransactWriteCommand).resolves({});
    expect(await meetings.indexLegacyMeetings()).toBe(1);
    expect(calls(TransactWriteCommand)).toHaveLength(1);
    expect(loneWrites()).toBe(0);
    const items = (calls(TransactWriteCommand)[0] as { TransactItems: Array<Record<string, { Key?: Record<string, unknown>; Item?: Record<string, unknown> }>> }).TransactItems;
    expect(items.some((entry) => entry.ConditionCheck?.Key?.pk === 'M#m1' && entry.ConditionCheck.Key.sk === 'META')).toBe(true);
    expect(items.some((entry) => entry.Put?.Item?.pk === 'ORG#default')).toBe(true);
  });

  it('does not count, and does not fail for, a meeting that was deleted meanwhile; any other failure is a rejection', async () => {
    ddb.on(ScanCommand).resolves({ Items: [legacyRow, { ...legacyRow, pk: 'M#m2', data: meeting({ id: 'm2' }) }] });
    ddb.on(TransactWriteCommand).rejectsOnce(named('TransactionCanceledException')).resolves({});
    expect(await meetings.indexLegacyMeetings()).toBe(1);
    ddb.on(TransactWriteCommand).rejects(named('ProvisionedThroughputExceededException'));
    await expect(meetings.indexLegacyMeetings()).rejects.toThrow('ProvisionedThroughputExceededException');
  });

  it('reads a scan that reports no rows as an empty table', async () => {
    ddb.on(ScanCommand).resolves({});
    expect(await meetings.indexLegacyMeetings()).toBe(0);
  });
});

describe('batches that DynamoDB only partly accepts (an engine never leaves items unprocessed)', () => {
  const keysWritten = (): string[] =>
    (calls(BatchWriteCommand) as Array<{ RequestItems: Record<string, Array<{ PutRequest?: { Item: { sk: string } }; DeleteRequest?: { Key: { sk: string } } }>> }>).flatMap((call) =>
      (call.RequestItems[TABLE] ?? []).map((request) => (request.PutRequest?.Item.sk ?? request.DeleteRequest?.Key.sk) as string),
    );

  it('writes again what DynamoDB left unprocessed, until every segment is stored', async () => {
    const all = Array.from({ length: 30 }, (_, n) => segment(n + 1));
    const left = [{ PutRequest: { Item: { pk: 'M#m1', sk: 'SEG#00000003' } } }, { PutRequest: { Item: { pk: 'M#m1', sk: 'SEG#00000030' } } }];
    ddb.on(BatchWriteCommand).resolvesOnce({ UnprocessedItems: { [TABLE]: left } }).resolves({});
    await meetings.putSegments('m1', all);
    const written = new Set(keysWritten());
    expect([...written].sort()).toEqual(all.map((s) => `SEG#${String(s.seq).padStart(8, '0')}`).sort());
    // Not a busy loop: after the retry it stops.
    expect(ddb.commandCalls(BatchWriteCommand).length).toBeLessThan(6);
  });

  it('writes again what DynamoDB left unprocessed when deleting', async () => {
    const rows = Array.from({ length: 30 }, (_, n) => ({ pk: 'M#m1', sk: `EVT#${String(n + 1).padStart(8, '0')}` }));
    ddb.on(QueryCommand).resolves({ Items: rows });
    ddb.on(BatchWriteCommand)
      .resolvesOnce({ UnprocessedItems: { [TABLE]: [{ DeleteRequest: { Key: rows[2] } }] } })
      .resolves({});
    await meetings.deleteEvents('m1');
    expect(new Set(keysWritten())).toEqual(new Set(rows.map((row) => row.sk)));
    expect(keysWritten().filter((sk) => sk === rows[2]?.sk).length).toBeGreaterThanOrEqual(2);
  });
});

describe('frame budget: how the adapter reads what DynamoDB reports for a failed conditional update', () => {
  // DynamoDB hands the old row back in `error.Item` when it was asked to; dynalite does not (the contract
  // suite adds it), so the adapter's reading of the real shape is checked here.
  const row = { pk: 'CONN#c1', sk: 'META', meetingId: 'm1', peer: 'peer-1', name: '田中' };
  const conditionFailed = (Item?: unknown): Error => named('ConditionalCheckFailedException', Item === undefined ? {} : { Item });
  const c1 = { connectionId: 'c1', meetingId: 'm1', peer: 'peer-1', name: '田中' };

  it('counts within the stored window with a single update', async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: { ...row, frames: 7 } });
    expect(await connections.countFrame('c1', 170_000, 2)).toEqual({ connection: c1, frames: 7 });
    expect(calls(UpdateCommand)).toHaveLength(1);
  });

  it('starts the new window of an existing connection when the old row came back with the failure', async () => {
    ddb.on(UpdateCommand).rejectsOnce(conditionFailed({ pk: { S: 'CONN#c1' } })).resolvesOnce({ Attributes: { ...row, frames: 2 } });
    expect(await connections.countFrame('c1', 170_000, 2)).toEqual({ connection: c1, frames: 2 });
    expect(calls(UpdateCommand)).toHaveLength(2);
  });

  it('knows nothing of a connection whose failure carried no old row, and writes nothing more', async () => {
    ddb.on(UpdateCommand).rejects(conditionFailed());
    expect(await connections.countFrame('c1', 170_000, 2)).toBeUndefined();
    expect(calls(UpdateCommand)).toHaveLength(1);
  });

  it('does not bring back a connection that was removed between the two updates', async () => {
    ddb.on(UpdateCommand).rejectsOnce(conditionFailed({})).rejectsOnce(conditionFailed());
    expect(await connections.countFrame('c1', 170_000, 2)).toBeUndefined();
  });

  it('rethrows any other failure of either update', async () => {
    ddb.on(UpdateCommand).rejectsOnce(named('ThrottlingException'));
    await expect(connections.countFrame('c1', 170_000, 1)).rejects.toThrow('ThrottlingException');
    ddb.reset();
    ddb.on(UpdateCommand).rejectsOnce(conditionFailed({})).rejectsOnce(named('InternalServerError'));
    await expect(connections.countFrame('c1', 170_000, 1)).rejects.toThrow('InternalServerError');
  });
});

describe('failures that are not a lost race are not swallowed', () => {
  it('rethrows an unexpected failure of setIfAbsent and of increment, but reads a lost race as false / a restart', async () => {
    ddb.on(PutCommand).rejects(named('ConditionalCheckFailedException'));
    expect(await config.setIfAbsent('k', 'v')).toBe(false);
    ddb.reset();
    ddb.on(PutCommand).rejects(named('ProvisionedThroughputExceededException'));
    await expect(config.setIfAbsent('k', 'v')).rejects.toThrow('ProvisionedThroughputExceededException');
    ddb.reset();
    ddb.on(UpdateCommand).rejects(named('InternalServerError'));
    await expect(config.increment('k', 60)).rejects.toThrow('InternalServerError');
  });

  it('starts an expired counter again at 1 when DynamoDB reports its condition as failed', async () => {
    ddb.on(UpdateCommand).rejects(named('ConditionalCheckFailedException'));
    ddb.on(PutCommand).resolves({});
    expect(await config.increment('k', 60)).toBe(1);
  });
});

describe('metering steps and conditional deletes (the emulation of transactions in the contract suite is not atomic)', () => {
  it('moves a part and its total in ONE transaction and no write on the side, for a new part and for one that exists', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    expect(await config.advance('part', 0, 60, 'total', 600)).toBe(true);
    expect(await config.forOrg('acme').advance('part', 60, 90, 'total', 600)).toBe(true);
    expect(calls(TransactWriteCommand)).toHaveLength(2);
    expect(loneWrites()).toBe(0);
    expect(calls(UpdateCommand)).toHaveLength(0);
    // Both rows of a step are rows of the one key space it was made in.
    const keysOf = (input: { TransactItems: Array<{ Update: { Key: { pk: string; sk: string } } }> }) => input.TransactItems.map((entry) => entry.Update.Key);
    expect((calls(TransactWriteCommand) as Array<Parameters<typeof keysOf>[0]>).map(keysOf)).toEqual([
      [{ pk: 'CFG', sk: 'part' }, { pk: 'CFG', sk: 'total' }],
      [{ pk: 'CFG#acme', sk: 'part' }, { pk: 'CFG#acme', sk: 'total' }],
    ]);
  });

  it('reads a step that lost its condition as false, a conditional delete likewise, and rethrows any other failure', async () => {
    for (const name of ['TransactionCanceledException', 'ConditionalCheckFailedException']) {
      ddb.reset();
      ddb.on(TransactWriteCommand).rejects(named(name));
      ddb.on(DeleteCommand).rejects(named(name));
      expect(await config.advance('part', 0, 60, 'total', 600)).toBe(false);
      expect(await config.deleteIfEquals('k', 'v')).toBe(false);
    }
    ddb.reset();
    ddb.on(TransactWriteCommand).rejects(named('ProvisionedThroughputExceededException'));
    ddb.on(DeleteCommand).rejects(named('InternalServerError'));
    await expect(config.advance('part', 0, 60, 'total', 600)).rejects.toThrow('ProvisionedThroughputExceededException');
    await expect(config.deleteIfEquals('k', 'v')).rejects.toThrow('InternalServerError');
  });

  it('deletes conditionally in ONE request: the condition travels with the delete', async () => {
    ddb.on(DeleteCommand).resolves({});
    expect(await config.deleteIfEquals('k', 'v')).toBe(true);
    expect(calls(DeleteCommand)).toHaveLength(1);
    expect(calls(DeleteCommand)[0]).toMatchObject({ Key: { pk: 'CFG', sk: 'k' }, ConditionExpression: expect.any(String) });
    expect(ddb.calls()).toHaveLength(1);
  });

  it('reads a counter with a consistent read', async () => {
    ddb.on(GetCommand).resolves({ Item: { pk: 'CFG', sk: 'n', n: 7 } });
    expect(await config.counter('n')).toBe(7);
    expect(calls(GetCommand)).toEqual([expect.objectContaining({ ConsistentRead: true })]);
  });
});

describe('a query that reports no rows at all (the field is optional in the SDK)', () => {
  it('reads as an empty result everywhere, instead of failing', async () => {
    ddb.on(GetCommand).resolves({});
    ddb.on(QueryCommand).resolves({});
    ddb.on(TransactWriteCommand).resolves({});
    ddb.on(BatchWriteCommand).resolves({});
    expect(await meetings.listItems('m1')).toEqual([]);
    expect(await meetings.listEvents('m1', 0, 10)).toEqual([]);
    await expect(meetings.deleteEvents('m1')).resolves.toBeUndefined();
    expect(calls(BatchWriteCommand)).toEqual([]);
    expect(await meetings.deleteMeeting('m1')).toBe(true);
    // Only the note that the deletion is complete is removed: no row was invented.
    const deleted = calls(BatchWriteCommand).flatMap((batch) =>
      Object.values((batch as { RequestItems: Record<string, Array<{ DeleteRequest?: { Key: unknown } }>> }).RequestItems).flat().map((request) => request.DeleteRequest?.Key),
    );
    expect(deleted).toEqual([{ pk: 'PURGE', sk: 'm1' }]);
    expect(await meetings.listPendingDeletions()).toEqual([]);
    expect(await meetings.listMeetings('acme', 10)).toEqual({ meetings: [] });
    expect(await connections.listConnections('m1')).toEqual([]);
  });
});
