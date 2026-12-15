/**
 * DynamoDB single-table adapters (layout also documented in docs/architecture.html).
 *
 *  M#<id>      / META            { writeCount, data: Meeting, ttl? }
 *  M#<id>      / ITEM#<itemId>   { data: BoardItem, ttl? }
 *  M#<id>      / SEG#<seq, 8 digits> { data: TranscriptSegment, ttl? }
 *  M#<id>      / CONN#<connId>   { connectionId, ttl }
 *  CONN#<id>   / META            { meetingId, ttl }
 *  SRC#<key>   / META            { meetingId, ttl? }
 *  LIVE        / <meetingId>     { ttl? }   index of the live meetings (present while status is 'live')
 *  CFG#<key>   / META            { value }
 *
 * `ttl` (epoch seconds) is the table's time-to-live attribute: DynamoDB deletes the row
 * some time after it. Connections live 24 h; meeting data lives for the retention period.
 */
import {
  BatchWriteCommand,
  DeleteCommand,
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
const LIVE = 'LIVE';
const NOT_EXISTS = 'attribute_not_exists(pk)';
const SECONDS_PER_DAY = 24 * 60 * 60;
export const DEFAULT_RETENTION_DAYS = 90;

/**
 * Retention period in seconds from the `RETENTION_DAYS` setting: a number of days,
 * `0` = keep forever. Unset, empty or not a non-negative number -> 90 days.
 */
export function retentionSeconds(retentionDays: string | undefined): number {
  const days = Number(retentionDays || DEFAULT_RETENTION_DAYS);
  return (days >= 0 ? days : DEFAULT_RETENTION_DAYS) * SECONDS_PER_DAY;
}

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

/** All rows of partition `pk` (whose sort key starts with `prefix`, when given), in sort-key order. */
async function queryAll(doc: DynamoDBDocumentClient, table: string, pk: string, prefix?: string): Promise<Row[]> {
  const condition =
    prefix === undefined
      ? { KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': pk } }
      : {
          KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
          ExpressionAttributeValues: { ':pk': pk, ':prefix': prefix },
        };
  const rows: Row[] = [];
  let startKey: Row | undefined;
  do {
    const out = await doc.send(
      new QueryCommand({
        TableName: table,
        ...condition,
        ConsistentRead: true,
        ExclusiveStartKey: startKey,
      }),
    );
    rows.push(...(out.Items ?? []));
    startKey = out.LastEvaluatedKey;
  } while (startKey);
  return rows;
}

/**
 * Data retention: every row of a meeting carries `ttl`, unless `retentionSeconds` is 0
 * (keep forever).
 *
 * Decision: the meeting record, its board items, its source binding and its entry in the
 * index of live meetings expire
 * `retentionSeconds` after the meeting was CREATED (not after the write), so they all
 * disappear together however late the board was last edited; a board can never lose
 * only its older items. Transcript segments are written without the meeting at hand
 * and expire `retentionSeconds` after the write, i.e. at most one meeting length later.
 */
export class DynamoMeetingRepository implements MeetingRepository {
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly table: string,
    private readonly clock: Clock,
    private readonly retentionSeconds: number,
  ) {}

  async getMeeting(id: string): Promise<Meeting | undefined> {
    const row = await getRow(this.doc, this.table, meetingPk(id));
    return row?.data as Meeting | undefined;
  }

  createMeeting(meeting: Meeting, sourceKey: string | undefined): Promise<boolean> {
    const expiry = this.expiry(meeting.createdAt);
    const puts: Array<{ Put: { TableName: string; Item: Row; ConditionExpression?: string } }> = [
      { Put: { TableName: this.table, Item: this.metaRow(meeting), ConditionExpression: NOT_EXISTS } },
      { Put: { TableName: this.table, Item: { pk: LIVE, sk: meeting.id, ...expiry } } },
    ];
    if (sourceKey !== undefined) {
      puts.push({
        Put: {
          TableName: this.table,
          Item: { pk: `SRC#${sourceKey}`, sk: META, meetingId: meeting.id, ...expiry },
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
    const expiry = this.expiry(meeting.createdAt);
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
              Put: { TableName: this.table, Item: { pk, sk: `ITEM#${item.id}`, data: item, ...expiry } },
            })),
            // An ended meeting leaves the index of live meetings with the very write that ends it
            // (repeated, harmlessly, by later writes to the ended meeting).
            ...(meeting.status === 'ended' ? [{ Delete: { TableName: this.table, Key: { pk: LIVE, sk: meeting.id } } }] : []),
          ],
        }),
      ),
    );
  }

  async listLiveMeetingIds(): Promise<string[]> {
    const rows = await queryAll(this.doc, this.table, LIVE);
    return rows.map((row) => row.sk as string);
  }

  async listItems(meetingId: string): Promise<BoardItem[]> {
    const rows = await queryAll(this.doc, this.table, meetingPk(meetingId), 'ITEM#');
    return rows.map((row) => row.data as BoardItem).sort((a, b) => a.order - b.order);
  }

  async listSegments(meetingId: string): Promise<TranscriptSegment[]> {
    const rows = await queryAll(this.doc, this.table, meetingPk(meetingId), 'SEG#');
    return rows.map((row) => row.data as TranscriptSegment);
  }

  async putSegments(meetingId: string, segments: TranscriptSegment[]): Promise<void> {
    const pk = meetingPk(meetingId);
    const expiry = this.expiry(this.clock.now());
    const requests = segments.map((segment) => ({
      PutRequest: { Item: { pk, sk: `SEG#${String(segment.seq).padStart(8, '0')}`, data: segment, ...expiry } },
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
    const row = { pk: meetingPk(meeting.id), sk: META, writeCount: meeting.writeCount, data: meeting };
    return { ...row, ...this.expiry(meeting.createdAt) };
  }

  /** The `ttl` attribute for a row whose retention period starts at ISO time `from`. */
  private expiry(from: string): { ttl?: number } {
    if (this.retentionSeconds <= 0) return {};
    return { ttl: Math.floor(Date.parse(from) / 1000 + this.retentionSeconds) };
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
    const rows = await queryAll(this.doc, this.table, meetingPk(meetingId), 'CONN#');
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

  async delete(key: string): Promise<void> {
    await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { pk: `CFG#${key}`, sk: META } }));
  }
}
