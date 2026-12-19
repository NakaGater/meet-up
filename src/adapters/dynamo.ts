/**
 * DynamoDB single-table adapters (layout also documented in docs/architecture.html).
 *
 *  M#<id>         / META                 { writeCount, orgId?, data: Meeting, ttl? }   orgId absent = stored before there were orgs
 *  M#<id>         / ITEM#<itemId>        { data: BoardItem, ttl? }
 *  M#<id>         / SEG#<seq, 8 digits>  { data: TranscriptSegment, ttl? }
 *  M#<id>         / EVT#<revision, 8 digits> { data: BoardEvent, ttl? }   replay log, written by the commit
 *  M#<id>         / CONN#<connId>        { connectionId, peer, name, ttl }
 *  M#<id>         / SRC#<sourceKey>      { ttl? }   back-pointer to the source binding (for deletion)
 *  CONN#<connId>  / META                 { meetingId, peer, name, ttl, frameWindow?, frames? }  the last two: frame budget (third audit, R1)
 *  UNAUTH#<connId>/ META                 { n, ttl }  messages received before authentication
 *  SRC#<sourceKey>/ META                 { meetingId, ttl? }
 *  LIVE           / <meetingId>          { ttl? }   index of the live meetings (present while status is 'live')
 *  ORG#<orgId>    / <createdAt>#<meetingId>  { ttl? }   the org's list of its meetings, newest last (read backwards)
 *  PURGE          / <meetingId>          { orgId? } a deletion that began and has not finished (third audit)
 *  CFG            / <key>                { value, ttl? }   or, for an atomic counter, { n, ttl }: system-wide entries, and those of the default org
 *  CFG#<orgId>    / <key>                the same, for the entries of any other org
 *  TOK#<orgId>    / <provider>#<userId>  { ct, updatedAt }   the Notion / Slack token of a user of an org as KMS ciphertext (written by org-tokens.ts, not here)
 *
 * `ttl` (epoch seconds) is the table's time-to-live attribute: DynamoDB deletes the row
 * some time after it. Connections live 24 h; meeting data lives for the retention period.
 *
 * Keys: every key is built from a value that matched a strict pattern (`InvalidKeyError`
 * otherwise, before any request is made), so a hostile id can neither reach another
 * partition nor another kind of row.
 *
 * Organisations: an org id is checked by the one rule of core/org.ts (`InvalidOrgIdError`) before it
 * becomes part of a key. What belongs to one org and is found by the org lives in partitions that carry
 * its id (`ORG#<orgId>`, `CFG#<orgId>`): a query is always for ONE partition, so no key, prefix or cursor
 * of one org can reach a row of another. The default org is the exception that keeps old data readable:
 * its config entries stay in `CFG`, where they were written before there were orgs. Meetings created
 * before then have no `ORG#` row until `indexLegacyMeetings` gives them one.
 *
 * Deletion: every row that belongs to a meeting but lives outside its partition (the
 * `CONN#` and `SRC#` pointer rows) has a back-pointer row inside the partition whose sort
 * key equals the pointer's partition key. Deleting a meeting therefore needs nothing but
 * the rows of its partition.
 *
 * Third audit: a deletion may be cut short (a full meeting has some 25,000 rows, the HTTP function
 * 15 seconds). So the meeting record is deleted FIRST, in one transaction with its live-index entry and
 * with the creation of a `PURGE` row; from then on the meeting cannot be read and no commit succeeds.
 * The rows that are left are found through the `PURGE` partition (`listPendingDeletions`): the sweep
 * repeats `deleteMeeting` for each id until the partition is empty, which removes the `PURGE` row.
 */
import {
  BatchWriteCommand,
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { cursorPosition, listPosition, pageLimit } from '../core/listing.js';
import { DEFAULT_ORG_ID, orgId as checkedOrgId } from '../core/org.js';
import { checkAdvance } from '../core/plans.js';
import type {
  Clock,
  ConfigStore,
  Connection,
  ConnectionRepository,
  MeetingPage,
  MeetingRepository,
  PendingDeletion,
  SystemConfigStore,
} from '../core/ports.js';
import type { BoardEvent, BoardItem, Meeting, TranscriptSegment } from '../core/types.js';

const META = 'META';
const BATCH_SIZE = 25;
const CONNECTION_TTL_SECONDS = 24 * 60 * 60;
/** Longer than the longest WebSocket connection (API Gateway closes one after 2 h). */
const UNAUTHENTICATED_TTL_SECONDS = 3 * 60 * 60;
const LIVE = 'LIVE';
const PURGE = 'PURGE';
const CONFIG = 'CFG';
const NOT_EXISTS = 'attribute_not_exists(pk)';
const SECONDS_PER_DAY = 24 * 60 * 60;
/** Sequence numbers and revisions are stored as 8 digits so that they sort as numbers. */
const SEQ_DIGITS = 8;
const MAX_SEQ = 99_999_999;
/** Largest `Limit` of a query. */
const MAX_QUERY_LIMIT = 2_147_483_647;
export const DEFAULT_RETENTION_DAYS = 90;

/**
 * Retention period in seconds from the `RETENTION_DAYS` setting: a number of days,
 * `0` = keep forever. Unset, empty or not a non-negative number -> 90 days.
 */
export function retentionSeconds(retentionDays: string | undefined): number {
  const days = Number(retentionDays || DEFAULT_RETENTION_DAYS);
  return (days >= 0 ? days : DEFAULT_RETENTION_DAYS) * SECONDS_PER_DAY;
}

/** A value that must not become part of a table key. The value itself is never put in the message. */
export class InvalidKeyError extends Error {
  constructor(readonly kind: string) {
    super(`Invalid ${kind}`);
    this.name = 'InvalidKeyError';
  }
}

/** What may become part of a key, per kind of value: allowed characters (whole string) and longest length. */
const KEY_PARTS = {
  'meeting id': { pattern: /^[A-Za-z0-9_-]+$/, max: 64 },
  'item id': { pattern: /^[A-Za-z0-9_-]+$/, max: 40 },
  // API Gateway connection ids are base64 text.
  'connection id': { pattern: /^[A-Za-z0-9_=+/-]+$/, max: 128 },
  // `<source type>:<id in the source>`, e.g. `notion:<block uuid>`.
  'source key': { pattern: /^[a-z]+:[A-Za-z0-9_-]+$/, max: 80 },
  'config key': { pattern: /^[A-Za-z0-9._:-]+$/, max: 200 },
  // A prefix may be empty (everything) and need not be a complete key.
  'config key prefix': { pattern: /^[A-Za-z0-9._:-]*$/, max: 200 },
} as const;

function keyPart(kind: keyof typeof KEY_PARTS, value: string): string {
  const { pattern, max } = KEY_PARTS[kind];
  if (typeof value !== 'string' || value.length > max || !pattern.test(value)) throw new InvalidKeyError(kind);
  return value;
}

/** A sequence number / revision as a fixed-width sort-key part. */
function seqPart(kind: string, value: number): string {
  if (!Number.isInteger(value) || value < 0 || value > MAX_SEQ) throw new InvalidKeyError(kind);
  return String(value).padStart(SEQ_DIGITS, '0');
}

type Row = Record<string, unknown>;
type Key = { pk: string; sk: string };

const meetingPk = (meetingId: string): string => `M#${keyPart('meeting id', meetingId)}`;
const connectionPk = (connectionId: string): string => `CONN#${keyPart('connection id', connectionId)}`;
const sourcePk = (sourceKey: string): string => `SRC#${keyPart('source key', sourceKey)}`;
/** The partition of an org's list of meetings. */
const orgPk = (orgId: string): string => `ORG#${checkedOrgId(orgId)}`;
/** The org of a stored row (a meeting record or a pending deletion): rows written before there were orgs carry none. */
const orgOf = (stored: { orgId?: unknown } | undefined): string => (stored?.orgId as string | undefined) ?? DEFAULT_ORG_ID;

/** Whole seconds since the epoch at ISO time `iso`. */
const epochSeconds = (iso: string): number => Math.floor(Date.parse(iso) / 1000);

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

async function getRow(doc: DynamoDBDocumentClient, table: string, pk: string, sk: string = META): Promise<Row | undefined> {
  const out = await doc.send(new GetCommand({ TableName: table, Key: { pk, sk }, ConsistentRead: true }));
  return out.Item;
}

/** Key condition of the rows of partition `pk` (whose sort key starts with `prefix`, when given). */
function partitionCondition(pk: string, prefix?: string): { KeyConditionExpression: string; ExpressionAttributeValues: Row } {
  return prefix === undefined
    ? { KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': pk } }
    : { KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)', ExpressionAttributeValues: { ':pk': pk, ':prefix': prefix } };
}

/** All rows of partition `pk` (whose sort key starts with `prefix`, when given), in sort-key order. */
async function queryAll(doc: DynamoDBDocumentClient, table: string, pk: string, prefix?: string): Promise<Row[]> {
  const condition = partitionCondition(pk, prefix);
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

/** Sends put/delete requests in batches of 25, repeating whatever DynamoDB leaves unprocessed. */
async function batchWrite(doc: DynamoDBDocumentClient, table: string, requests: Row[]): Promise<void> {
  let queue = requests;
  while (queue.length) {
    const out = await doc.send(new BatchWriteCommand({ RequestItems: { [table]: queue.slice(0, BATCH_SIZE) } }));
    queue = [...(out.UnprocessedItems?.[table] ?? []), ...queue.slice(BATCH_SIZE)];
  }
}

const batchDelete = (doc: DynamoDBDocumentClient, table: string, keys: Key[]): Promise<void> =>
  batchWrite(
    doc,
    table,
    keys.map((Key) => ({ DeleteRequest: { Key } })),
  );

/** Sort keys of the back-pointer rows: each equals the partition key of a pointer row outside the partition. */
const BACK_POINTER = /^(CONN|SRC)#/;

/**
 * Data retention: every row of a meeting carries `ttl`, unless `retentionSeconds` is 0
 * (keep forever).
 *
 * Decision: the meeting record, its board items, its replay events, its source binding and
 * its entry in the index of live meetings expire
 * `retentionSeconds` after the meeting was CREATED (not after the write), so they all
 * disappear together however late the board was last edited; a board can never lose
 * only its older items. Transcript segments are written without the meeting at hand
 * and expire `retentionSeconds` after the write, i.e. at most one meeting length later.
 *
 * Limit: one replay event is one row, and DynamoDB stores at most 400 KB per row. A commit
 * whose changed items exceed that together is rejected by DynamoDB as a whole (nothing is
 * written, the error is rethrown).
 */
/** The row that lists a meeting in its org's list (see `listMeetings`). */
function orgIndexKey(meeting: Pick<Meeting, 'id' | 'orgId' | 'createdAt'>): Key {
  return { pk: orgPk(meeting.orgId), sk: listPosition(meeting) };
}

const LATER_FIELD_DEFAULTS: Pick<
  Meeting,
  'orgId' | 'connectionUserId' | 'aiLockUntil' | 'opWindowStart' | 'opWindowCount' | 'eventCount' | 'historyClearedAt' | 'linkPendingSince' | 'rotatedAt' | 'transcriptFileId' | 'threadSearchedTs' | 'resultBlockIds' | 'resultsPendingSince' | 'planOrdinal' | 'usage' | 'meteredAt' | 'usageLimited'
> = {
  // A meeting stored before there were orgs belongs to the default org.
  orgId: DEFAULT_ORG_ID,
  // ... and before connections belonged to users: it is read with no user's connection.
  connectionUserId: '',
  aiLockUntil: '',
  opWindowStart: '',
  opWindowCount: 0,
  eventCount: 0,
  historyClearedAt: '',
  // Fourth audit: no link is owed, the key was never rotated, the transcript file of a huddle is not known yet.
  linkPendingSince: '',
  rotatedAt: '',
  transcriptFileId: '',
  threadSearchedTs: '',
  // Results at the source: none were written, none are owed.
  resultBlockIds: [],
  resultsPendingSince: '',
  // Usage metering: a meeting stored before there was any was not counted, and is not limited.
  planOrdinal: 0,
  usage: {},
  meteredAt: '',
  usageLimited: false,
};

export class DynamoMeetingRepository implements MeetingRepository {
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly table: string,
    private readonly clock: Clock,
    private readonly retentionSeconds: number,
  ) {}

  async getMeeting(id: string): Promise<Meeting | undefined> {
    const row = await getRow(this.doc, this.table, meetingPk(id));
    // A meeting stored before the second audit lacks the fields added then: it reads as never
    // leased, never rate limited, with an empty event count and a history that was never cleared.
    // Likewise the fields of the fourth audit, and the org (see LATER_FIELD_DEFAULTS).
    return row ? { ...LATER_FIELD_DEFAULTS, ...(row.data as Meeting) } : undefined;
  }

  async createMeeting(meeting: Meeting, sourceKey: string | undefined): Promise<boolean> {
    const expiry = this.expiry(meeting.createdAt);
    const puts: Array<{ Put: { TableName: string; Item: Row; ConditionExpression?: string } }> = [
      { Put: { TableName: this.table, Item: this.metaRow(meeting), ConditionExpression: NOT_EXISTS } },
      { Put: { TableName: this.table, Item: { pk: LIVE, sk: meeting.id, ...expiry } } },
      { Put: { TableName: this.table, Item: { ...orgIndexKey(meeting), ...expiry } } },
    ];
    if (sourceKey !== undefined) {
      const pk = sourcePk(sourceKey);
      puts.push(
        { Put: { TableName: this.table, Item: { pk, sk: META, meetingId: meeting.id, ...expiry }, ConditionExpression: NOT_EXISTS } },
        { Put: { TableName: this.table, Item: { pk: meetingPk(meeting.id), sk: pk, ...expiry } } },
      );
    }
    return conditional(() => this.doc.send(new TransactWriteCommand({ TransactItems: puts })));
  }

  async findMeetingIdBySource(sourceKey: string): Promise<string | undefined> {
    const row = await getRow(this.doc, this.table, sourcePk(sourceKey));
    return row?.meetingId as string | undefined;
  }

  async commit(meeting: Meeting, expectedWriteCount: number, items: BoardItem[], event?: BoardEvent, removedItemIds: string[] = []): Promise<boolean> {
    const pk = meetingPk(meeting.id);
    const expiry = this.expiry(meeting.createdAt);
    const put = (sk: string, data: unknown): { Put: { TableName: string; Item: Row } } => ({
      Put: { TableName: this.table, Item: { pk, sk, data, ...expiry } },
    });
    const TransactItems = [
      {
        Put: {
          TableName: this.table,
          Item: this.metaRow(meeting),
          // The org is the stored one (a record written before there were orgs carries none: the default org's).
          ConditionExpression: `writeCount = :expected AND ${meeting.orgId === DEFAULT_ORG_ID ? '(orgId = :org OR attribute_not_exists(orgId))' : 'orgId = :org'}`,
          ExpressionAttributeValues: { ':expected': expectedWriteCount, ':org': meeting.orgId },
        },
      },
      ...items.map((item) => put(`ITEM#${keyPart('item id', item.id)}`, item)),
      // Purged for real (second audit, N1), in the same transaction as the change that purged them.
      ...removedItemIds.map((id) => ({ Delete: { TableName: this.table, Key: { pk, sk: `ITEM#${keyPart('item id', id)}` } } })),
      ...(event ? [put(`EVT#${seqPart('revision', event.revision)}`, event)] : []),
      // An ended meeting leaves the index of live meetings with the very write that ends it
      // (repeated, harmlessly, by later writes to the ended meeting).
      ...(meeting.status === 'ended' ? [{ Delete: { TableName: this.table, Key: { pk: LIVE, sk: meeting.id } } }] : []),
    ];
    return conditional(() => this.doc.send(new TransactWriteCommand({ TransactItems })));
  }

  async listEvents(meetingId: string, afterRevision: number, limit: number): Promise<BoardEvent[]> {
    const pk = meetingPk(meetingId);
    // "After the last possible revision" is a valid question with an empty answer.
    if (afterRevision === MAX_SEQ) return [];
    const from = `EVT#${seqPart('revision', afterRevision + 1)}`;
    const events: BoardEvent[] = [];
    let startKey: Row | undefined;
    do {
      const out = await this.doc.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: 'pk = :pk AND sk BETWEEN :from AND :to',
          ExpressionAttributeValues: { ':pk': pk, ':from': from, ':to': `EVT#${MAX_SEQ}` },
          ConsistentRead: true,
          Limit: limit - events.length,
          ExclusiveStartKey: startKey,
        }),
      );
      events.push(...(out.Items ?? []).map((row) => row.data as BoardEvent));
      startKey = out.LastEvaluatedKey;
    } while (startKey && events.length < limit);
    return events;
  }

  /** Deletes the replay log, page by page (second audit, N6); the board itself is not touched. */
  async deleteEvents(meetingId: string): Promise<void> {
    const pk = meetingPk(meetingId);
    let startKey: Row | undefined;
    do {
      const out = await this.doc.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
          ExpressionAttributeValues: { ':pk': pk, ':prefix': 'EVT#' },
          ProjectionExpression: 'pk, sk',
          ConsistentRead: true,
          ExclusiveStartKey: startKey,
        }),
      );
      await batchDelete(
        this.doc,
        this.table,
        (out.Items ?? []).map((row) => ({ pk, sk: row.sk as string })),
      );
      startKey = out.LastEvaluatedKey;
    } while (startKey);
  }

  /**
   * Interruptible and repeatable (see the file header). The source binding goes right after the
   * record, so that a new board can be bound to the same source without waiting for the rest.
   */
  async deleteMeeting(meetingId: string, maxRows = Infinity): Promise<boolean> {
    const pk = meetingPk(meetingId);
    const pending = { pk: PURGE, sk: meetingId };
    // The org is read off the record while there is one, and kept in the note for the calls after this one.
    const meeting = await this.getMeeting(meetingId);
    const orgId = orgOf(meeting ?? (await getRow(this.doc, this.table, PURGE, meetingId)));
    await this.doc.send(
      new TransactWriteCommand({
        TransactItems: [
          { Put: { TableName: this.table, Item: { ...pending, orgId } } },
          { Delete: { TableName: this.table, Key: { pk, sk: META } } },
          { Delete: { TableName: this.table, Key: { pk: LIVE, sk: meetingId } } },
          // The meeting leaves its org's list with its record.
          ...(meeting ? [{ Delete: { TableName: this.table, Key: orgIndexKey(meeting) } }] : []),
        ],
      }),
    );
    const sources = await this.purge(pk, maxRows, 'SRC#');
    if (sources === undefined || (await this.purge(pk, maxRows - sources)) === undefined) return false;
    await batchDelete(this.doc, this.table, [pending]);
    return true;
  }

  async listPendingDeletions(): Promise<PendingDeletion[]> {
    const rows = await queryAll(this.doc, this.table, PURGE);
    return rows.map((row) => ({ meetingId: row.sk as string, orgId: orgOf(row) }));
  }

  /**
   * Deletes, page by page, the rows of the partition (those whose sort key starts with `prefix`, when
   * given), and the pointer rows they stand for first. Stops once `maxRows` rows are deleted. Returns how
   * many it deleted, or undefined when it stopped with rows possibly left.
   */
  private async purge(pk: string, maxRows: number, prefix?: string): Promise<number | undefined> {
    const condition = partitionCondition(pk, prefix);
    let deleted = 0;
    let startKey: Row | undefined;
    do {
      if (deleted >= maxRows) return undefined;
      const out = await this.doc.send(
        new QueryCommand({
          TableName: this.table,
          ...condition,
          ProjectionExpression: 'pk, sk',
          ConsistentRead: true,
          // (DynamoDB accepts at most 2^31 - 1 here.)
          Limit: Math.min(maxRows - deleted, MAX_QUERY_LIMIT),
          ExclusiveStartKey: startKey,
        }),
      );
      const sortKeys = (out.Items ?? []).map((row) => row.sk as string);
      await batchDelete(this.doc, this.table, [
        ...sortKeys.filter((sk) => BACK_POINTER.test(sk)).map((sk) => ({ pk: sk, sk: META })),
        ...sortKeys.map((sk) => ({ pk, sk })),
      ]);
      deleted += sortKeys.length;
      startKey = out.LastEvaluatedKey;
    } while (startKey);
    return deleted;
  }

  async listLiveMeetingIds(): Promise<string[]> {
    const rows = await queryAll(this.doc, this.table, LIVE);
    return rows.map((row) => row.sk as string);
  }

  /**
   * One query of the org's own partition, backwards (newest first), for one row more than the page: that
   * row says whether there is a next page. The cursor is the sort key of the last row of a page, so it
   * can only ever point into the partition that is asked. A row whose meeting is gone (deleted or expired
   * a moment ago) is left out, and so is, as a second line of defence, one whose meeting says it belongs
   * to another org: a page can be shorter than `limit`.
   */
  async listMeetings(orgId: string, limit: number, cursor?: string): Promise<MeetingPage> {
    const pk = orgPk(orgId);
    const size = pageLimit(limit);
    const out = await this.doc.send(
      new QueryCommand({
        TableName: this.table,
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': pk },
        ScanIndexForward: false,
        ConsistentRead: true,
        Limit: size + 1,
        ExclusiveStartKey: cursor === undefined ? undefined : { pk, sk: cursorPosition(cursor) },
      }),
    );
    const positions = (out.Items ?? []).map((row) => row.sk as string);
    const page = positions.slice(0, size);
    const stored = await Promise.all(page.map((position) => this.getMeeting(position.slice(position.indexOf('#') + 1))));
    const meetings = stored.filter((meeting): meeting is Meeting => meeting?.orgId === orgId);
    return positions.length > size ? { meetings, next: page[size - 1] as string } : { meetings };
  }

  /**
   * Gives the meetings stored before there were orgs their place in the default org's list. To be run
   * once after the version that writes `ORG#` rows is deployed (it reads the whole table); running it
   * again is harmless. Returns how many meetings it listed.
   */
  async indexLegacyMeetings(): Promise<number> {
    let indexed = 0;
    let startKey: Row | undefined;
    do {
      const out = await this.doc.send(
        new ScanCommand({
          TableName: this.table,
          FilterExpression: 'sk = :meta AND begins_with(pk, :meeting) AND attribute_not_exists(orgId)',
          ExpressionAttributeValues: { ':meta': META, ':meeting': 'M#' },
          ConsistentRead: true,
          ExclusiveStartKey: startKey,
        }),
      );
      for (const row of out.Items ?? []) {
        const meeting = row.data as Meeting;
        const Item = { ...orgIndexKey({ ...meeting, orgId: DEFAULT_ORG_ID }), ...this.expiry(meeting.createdAt) };
        // Only for a meeting that is still there: one deleted since the scan read it must not come back into the list.
        const listed = await conditional(() =>
          this.doc.send(
            new TransactWriteCommand({
              TransactItems: [
                { ConditionCheck: { TableName: this.table, Key: { pk: row.pk, sk: META }, ConditionExpression: 'attribute_exists(pk)' } },
                { Put: { TableName: this.table, Item } },
              ],
            }),
          ),
        );
        if (listed) indexed += 1;
      }
      startKey = out.LastEvaluatedKey;
    } while (startKey);
    return indexed;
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
      PutRequest: { Item: { pk, sk: `SEG#${seqPart('segment sequence', segment.seq)}`, data: segment, ...expiry } },
    }));
    await batchWrite(this.doc, this.table, requests);
  }

  private metaRow(meeting: Meeting): Row {
    const row = { pk: meetingPk(meeting.id), sk: META, writeCount: meeting.writeCount, orgId: meeting.orgId, data: meeting };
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

  async addConnection(connection: Connection): Promise<void> {
    const { connectionId, meetingId, peer, name } = connection;
    const pointer = connectionPk(connectionId);
    const ttl = epochSeconds(this.clock.now()) + CONNECTION_TTL_SECONDS;
    await this.doc.send(
      new TransactWriteCommand({
        TransactItems: [
          { Put: { TableName: this.table, Item: { pk: meetingPk(meetingId), sk: pointer, connectionId, peer, name, ttl } } },
          { Put: { TableName: this.table, Item: { pk: pointer, sk: META, meetingId, peer, name, ttl } } },
        ],
      }),
    );
  }

  async getConnection(connectionId: string): Promise<Connection | undefined> {
    const row = await getRow(this.doc, this.table, connectionPk(connectionId));
    return row && { connectionId, meetingId: row.meetingId as string, peer: row.peer as string, name: row.name as string };
  }

  /** The pointer row is deleted first and returned by that very delete, so only one caller gets the connection. */
  async removeConnection(connectionId: string): Promise<Connection | undefined> {
    const pk = connectionPk(connectionId);
    const out = await this.doc.send(
      new DeleteCommand({ TableName: this.table, Key: { pk, sk: META }, ReturnValues: 'ALL_OLD' }),
    );
    const row = out.Attributes;
    if (!row) return undefined;
    const meetingId = row.meetingId as string;
    await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { pk: meetingPk(meetingId), sk: pk } }));
    return { connectionId, meetingId, peer: row.peer as string, name: row.name as string };
  }

  async listConnections(meetingId: string): Promise<Connection[]> {
    const rows = await queryAll(this.doc, this.table, meetingPk(meetingId), 'CONN#');
    return rows.map((row) => ({
      connectionId: row.connectionId as string,
      meetingId,
      peer: row.peer as string,
      name: row.name as string,
    }));
  }

  /** One atomic counter per connection; its expiry is set by the first message and never moved. */
  async countUnauthenticated(connectionId: string): Promise<number> {
    const out = await this.doc.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { pk: `UNAUTH#${keyPart('connection id', connectionId)}`, sk: META },
        UpdateExpression: 'ADD #n :one SET #ttl = if_not_exists(#ttl, :ttl)',
        ExpressionAttributeNames: { '#n': 'n', '#ttl': 'ttl' },
        ExpressionAttributeValues: { ':one': 1, ':ttl': epochSeconds(this.clock.now()) + UNAUTHENTICATED_TTL_SECONDS },
        ReturnValues: 'UPDATED_NEW',
      }),
    );
    return out.Attributes?.n as number;
  }

  /**
   * Third audit, R1: one conditional `ADD` on the connection's own row, which returns the row. The
   * condition (same window) fails for a row of another window and for a missing row; DynamoDB then hands
   * back the old row, if there is one, and only then a second write starts the new window (once per
   * window; it requires the row to exist, so a connection removed in between is not written back).
   * Two frames that open a window at the same moment both read as its first: one frame per window can
   * go uncounted.
   */
  async countFrame(connectionId: string, windowStartMs: number, weight: number): Promise<{ connection: Connection; frames: number } | undefined> {
    const send = (UpdateExpression: string, ConditionExpression: string): Promise<{ Attributes?: Row }> =>
      this.doc.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { pk: connectionPk(connectionId), sk: META },
          UpdateExpression,
          ConditionExpression,
          ExpressionAttributeNames: { '#w': 'frameWindow', '#n': 'frames' },
          ExpressionAttributeValues: { ':w': windowStartMs, ':k': weight },
          ReturnValues: 'ALL_NEW',
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        }),
      );
    let row: Row | undefined;
    try {
      row = (await send('ADD #n :k', '#w = :w')).Attributes;
    } catch (error) {
      if (!isConditionFailure(error)) throw error;
      if ((error as { Item?: unknown }).Item === undefined) return undefined;
      try {
        row = (await send('SET #w = :w, #n = :k', 'attribute_exists(pk)')).Attributes;
      } catch (again) {
        if (!isConditionFailure(again)) throw again;
        return undefined;
      }
    }
    const { meetingId, peer, name, frames } = row as Row;
    return { connection: { connectionId, meetingId: meetingId as string, peer: peer as string, name: name as string }, frames: frames as number };
  }
}

/**
 * Entries with `ttlSeconds` expire by themselves. DynamoDB removes an expired row only some
 * time (up to days) after its `ttl`, so expiry is also checked here: an entry whose `ttl`
 * has passed is absent for `get` / `list`, and `setIfAbsent` may take its place.
 */
class DynamoKeySpace implements ConfigStore {
  /** `partition` holds the entries of this key space, and of no other. */
  constructor(
    protected readonly doc: DynamoDBDocumentClient,
    protected readonly table: string,
    protected readonly clock: Clock,
    private readonly partition: string,
  ) {}

  async get(key: string): Promise<string | undefined> {
    const row = await getRow(this.doc, this.table, this.partition, keyPart('config key', key));
    return row && this.isCurrent(row) ? (row.value as string) : undefined;
  }

  setIfAbsent(key: string, value: string, ttlSeconds?: number): Promise<boolean> {
    const Item = this.row(key, value, ttlSeconds);
    return conditional(() =>
      this.doc.send(
        new PutCommand({
          TableName: this.table,
          Item,
          ConditionExpression: `${NOT_EXISTS} OR #ttl <= :now`,
          ExpressionAttributeNames: { '#ttl': 'ttl' },
          ExpressionAttributeValues: { ':now': this.now() },
        }),
      ),
    );
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    await this.doc.send(new PutCommand({ TableName: this.table, Item: this.row(key, value, ttlSeconds) }));
  }

  async list(prefix: string): Promise<Array<{ key: string; value: string }>> {
    const rows = await queryAll(this.doc, this.table, this.partition, keyPart('config key prefix', prefix));
    // Counter rows (see `increment`) share the partition but carry no value.
    return rows.filter((row) => typeof row.value === 'string' && this.isCurrent(row)).map((row) => ({ key: row.sk as string, value: row.value as string }));
  }

  async delete(key: string): Promise<void> {
    await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { pk: this.partition, sk: keyPart('config key', key) } }));
  }

  /**
   * One atomic `ADD` (second audit, N10b). A counter whose `ttl` has passed but which DynamoDB has not
   * removed yet fails the condition and is started again at 1 (two callers doing that at the same moment
   * both get 1: an expired counter is rare, and its users tolerate one uncounted use).
   */
  async increment(key: string, ttlSeconds: number): Promise<number> {
    const Key = { pk: this.partition, sk: keyPart('config key', key) };
    const now = this.now();
    const ttl = now + ttlSeconds;
    try {
      const out = await this.doc.send(
        new UpdateCommand({
          TableName: this.table,
          Key,
          UpdateExpression: 'ADD #n :one SET #ttl = if_not_exists(#ttl, :ttl)',
          ConditionExpression: 'attribute_not_exists(#ttl) OR #ttl > :now',
          ExpressionAttributeNames: { '#n': 'n', '#ttl': 'ttl' },
          ExpressionAttributeValues: { ':one': 1, ':ttl': ttl, ':now': now },
          ReturnValues: 'UPDATED_NEW',
        }),
      );
      return out.Attributes?.n as number;
    } catch (error) {
      if (!isConditionFailure(error)) throw error;
    }
    await this.doc.send(new PutCommand({ TableName: this.table, Item: { ...Key, n: 1, ttl } }));
    return 1;
  }

  async counter(key: string): Promise<number> {
    const row = await getRow(this.doc, this.table, this.partition, keyPart('config key', key));
    return row && this.isCurrent(row) && typeof row.n === 'number' ? row.n : 0;
  }

  /**
   * ONE transaction of two updates: the part moves only from `from` (a part at 0 is a row that is not
   * there), and the total gets the difference by an atomic `ADD` in the same step. (A counter whose `ttl`
   * has passed is not started again here: the counters this is used for expire long after anybody adds to them.)
   */
  async advance(part: string, from: number, to: number, total: string, ttlSeconds: number): Promise<boolean> {
    checkAdvance(from, to);
    const ttl = this.now() + ttlSeconds;
    const keyOf = (key: string): Key => ({ pk: this.partition, sk: keyPart('config key', key) });
    const ExpressionAttributeNames = { '#n': 'n', '#ttl': 'ttl' };
    const moved = from === 0 ? { ConditionExpression: NOT_EXISTS, ExpressionAttributeValues: { ':to': to, ':ttl': ttl } } : { ConditionExpression: '#n = :from', ExpressionAttributeValues: { ':to': to, ':ttl': ttl, ':from': from } };
    return conditional(() =>
      this.doc.send(
        new TransactWriteCommand({
          TransactItems: [
            { Update: { TableName: this.table, Key: keyOf(part), UpdateExpression: 'SET #n = :to, #ttl = if_not_exists(#ttl, :ttl)', ExpressionAttributeNames, ...moved } },
            {
              Update: {
                TableName: this.table,
                Key: keyOf(total),
                UpdateExpression: 'ADD #n :add SET #ttl = if_not_exists(#ttl, :ttl)',
                ExpressionAttributeNames,
                ExpressionAttributeValues: { ':add': to - from, ':ttl': ttl },
              },
            },
          ],
        }),
      ),
    );
  }

  async deleteIfEquals(key: string, expected: string): Promise<boolean> {
    return conditional(() =>
      this.doc.send(
        new DeleteCommand({
          TableName: this.table,
          Key: { pk: this.partition, sk: keyPart('config key', key) },
          ConditionExpression: '#value = :expected',
          ExpressionAttributeNames: { '#value': 'value' },
          ExpressionAttributeValues: { ':expected': expected },
        }),
      ),
    );
  }

  private now(): number {
    return epochSeconds(this.clock.now());
  }

  private row(key: string, value: string, ttlSeconds: number | undefined): Row {
    const row = { pk: this.partition, sk: keyPart('config key', key), value };
    return ttlSeconds === undefined ? row : { ...row, ttl: this.now() + ttlSeconds };
  }

  private isCurrent(row: Row): boolean {
    return row.ttl === undefined || (row.ttl as number) > this.now();
  }
}

/**
 * The system-wide entries (partition `CFG`) and, through `forOrg`, the entries of each org: partition
 * `CFG#<orgId>`, which no key or prefix of another key space can name. The default org's entries are the
 * ones in `CFG` (see the file header).
 */
export class DynamoConfigStore extends DynamoKeySpace implements SystemConfigStore {
  constructor(doc: DynamoDBDocumentClient, table: string, clock: Clock) {
    super(doc, table, clock, CONFIG);
  }

  forOrg(orgId: string): ConfigStore {
    if (checkedOrgId(orgId) === DEFAULT_ORG_ID) return this;
    return new DynamoKeySpace(this.doc, this.table, this.clock, `${CONFIG}#${orgId}`);
  }
}
