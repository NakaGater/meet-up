/**
 * DynamoDB single-table adapters (layout: docs/DESIGN-BRIEF.md "DynamoDB single table").
 *
 *  M#<id>      / META            { writeCount, data: Meeting }
 *  M#<id>      / ITEM#<itemId>   { data: BoardItem }
 *  M#<id>      / SEG#<seq, 8 digits> { data: TranscriptSegment }
 *  M#<id>      / CONN#<connId>   { connectionId, ttl }
 *  CONN#<id>   / META            { meetingId, ttl }
 *  SRC#<key>   / META            { meetingId }
 *  CFG#<key>   / META            { value }
 */
import {
  BatchWriteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import type { Clock, ConfigStore, ConnectionRepository, MeetingRepository } from '../core/ports.js';
import type { BoardItem, Meeting, TranscriptSegment } from '../core/types.js';

const META = 'META';
const BATCH_SIZE = 25;
const CONNECTION_TTL_SECONDS = 24 * 60 * 60;
const NOT_EXISTS = 'attribute_not_exists(pk)';

type Row = Record<string, unknown>;

const meetingPk = (meetingId: string): string => `M#${meetingId}`;

/** True when a write was rejected because one of its conditions did not hold. */
function isConditionFailure(error: unknown): boolean {
  const name = (error as { name?: unknown }).name;
  return name === 'TransactionCanceledException' || name === 'ConditionalCheckFailedException';
}

/** Runs a conditional write; resolves false when its condition failed. */
async function conditional(write: () => Promise<unknown>): Promise<boolean> {
  try {
    await write();
    return true;
  } catch (error) {
    if (isConditionFailure(error)) return false;
    throw error;
  }
}

async function getRow(doc: DynamoDBDocumentClient, table: string, pk: string): Promise<Row | undefined> {
  const out = await doc.send(new GetCommand({ TableName: table, Key: { pk, sk: META }, ConsistentRead: true }));
  return out.Item;
}

/** All rows of a meeting whose sort key starts with `prefix`, in sort-key order. */
async function queryAll(doc: DynamoDBDocumentClient, table: string, meetingId: string, prefix: string): Promise<Row[]> {
  const rows: Row[] = [];
  let startKey: Row | undefined;
  do {
    const out = await doc.send(
      new QueryCommand({
        TableName: table,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
        ExpressionAttributeValues: { ':pk': meetingPk(meetingId), ':prefix': prefix },
        ConsistentRead: true,
        ExclusiveStartKey: startKey,
      }),
    );
    rows.push(...(out.Items ?? []));
    startKey = out.LastEvaluatedKey;
  } while (startKey);
  return rows;
}

export class DynamoMeetingRepository implements MeetingRepository {
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly table: string,
  ) {}

  async getMeeting(id: string): Promise<Meeting | undefined> {
    const row = await getRow(this.doc, this.table, meetingPk(id));
    return row?.data as Meeting | undefined;
  }

  createMeeting(meeting: Meeting, sourceKey: string | undefined): Promise<boolean> {
    const puts = [{ Put: { TableName: this.table, Item: this.metaRow(meeting), ConditionExpression: NOT_EXISTS } }];
    if (sourceKey !== undefined) {
      puts.push({
        Put: {
          TableName: this.table,
          Item: { pk: `SRC#${sourceKey}`, sk: META, meetingId: meeting.id },
          ConditionExpression: NOT_EXISTS,
        },
      });
    }
    return conditional(() => this.doc.send(new TransactWriteCommand({ TransactItems: puts })));
  }

  async findMeetingIdBySource(sourceKey: string): Promise<string | undefined> {
    const row = await getRow(this.doc, this.table, `SRC#${sourceKey}`);
    return row?.meetingId as string | undefined;
  }

  commit(meeting: Meeting, expectedWriteCount: number, items: BoardItem[]): Promise<boolean> {
    const pk = meetingPk(meeting.id);
    return conditional(() =>
      this.doc.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.table,
                Item: this.metaRow(meeting),
                ConditionExpression: 'writeCount = :expected',
                ExpressionAttributeValues: { ':expected': expectedWriteCount },
              },
            },
            ...items.map((item) => ({
              Put: { TableName: this.table, Item: { pk, sk: `ITEM#${item.id}`, data: item } },
            })),
          ],
        }),
      ),
    );
  }

  async listItems(meetingId: string): Promise<BoardItem[]> {
    const rows = await queryAll(this.doc, this.table, meetingId, 'ITEM#');
    return rows.map((row) => row.data as BoardItem).sort((a, b) => a.order - b.order);
  }

  async listSegments(meetingId: string): Promise<TranscriptSegment[]> {
    const rows = await queryAll(this.doc, this.table, meetingId, 'SEG#');
    return rows.map((row) => row.data as TranscriptSegment);
  }

  async putSegments(meetingId: string, segments: TranscriptSegment[]): Promise<void> {
    const pk = meetingPk(meetingId);
    const requests = segments.map((segment) => ({
      PutRequest: { Item: { pk, sk: `SEG#${String(segment.seq).padStart(8, '0')}`, data: segment } },
    }));
    let queue: Row[] = requests;
    while (queue.length) {
      const out = await this.doc.send(
        new BatchWriteCommand({ RequestItems: { [this.table]: queue.slice(0, BATCH_SIZE) } }),
      );
      queue = [...(out.UnprocessedItems?.[this.table] ?? []), ...queue.slice(BATCH_SIZE)];
    }
  }

  private metaRow(meeting: Meeting): Row {
    return { pk: meetingPk(meeting.id), sk: META, writeCount: meeting.writeCount, data: meeting };
  }
}

export class DynamoConnectionRepository implements ConnectionRepository {
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly table: string,
    private readonly clock: Clock,
  ) {}

  async addConnection(meetingId: string, connectionId: string): Promise<void> {
    const ttl = Math.floor(Date.parse(this.clock.now()) / 1000) + CONNECTION_TTL_SECONDS;
    await this.doc.send(
      new TransactWriteCommand({
        TransactItems: [
          { Put: { TableName: this.table, Item: { pk: meetingPk(meetingId), sk: `CONN#${connectionId}`, connectionId, ttl } } },
          { Put: { TableName: this.table, Item: { pk: `CONN#${connectionId}`, sk: META, meetingId, ttl } } },
        ],
      }),
    );
  }

  async removeConnection(connectionId: string): Promise<void> {
    const pk = `CONN#${connectionId}`;
    const row = await getRow(this.doc, this.table, pk);
    if (!row) return;
    await this.doc.send(
      new TransactWriteCommand({
        TransactItems: [
          { Delete: { TableName: this.table, Key: { pk: meetingPk(row.meetingId as string), sk: pk } } },
          { Delete: { TableName: this.table, Key: { pk, sk: META } } },
        ],
      }),
    );
  }

  async listConnections(meetingId: string): Promise<string[]> {
    const rows = await queryAll(this.doc, this.table, meetingId, 'CONN#');
    return rows.map((row) => row.connectionId as string);
  }
}

export class DynamoConfigStore implements ConfigStore {
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly table: string,
  ) {}

  async get(key: string): Promise<string | undefined> {
    const row = await getRow(this.doc, this.table, `CFG#${key}`);
    return row?.value as string | undefined;
  }

  setIfAbsent(key: string, value: string): Promise<boolean> {
    return conditional(() =>
      this.doc.send(
        new PutCommand({
          TableName: this.table,
          Item: { pk: `CFG#${key}`, sk: META, value },
          ConditionExpression: NOT_EXISTS,
        }),
      ),
    );
  }
}
