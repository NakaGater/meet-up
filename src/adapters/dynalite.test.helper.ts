/**
 * An in-process DynamoDB engine (dynalite, pure JS) for the adapter's tests, so that the adapter's
 * expressions, key conditions and paging run against something that evaluates them.
 *
 * What dynalite does NOT implement, and what this helper does about it (probed, see the report of the
 * test-quality work):
 *  - `TransactWriteItems` is answered with UnknownOperationException. `doc.send(new TransactWriteCommand(..))` is
 *    therefore emulated here by running the items one after the other as ordinary conditional writes
 *    (the engine still evaluates every ConditionExpression) and undoing the earlier ones when a later one
 *    fails (an `Update` item is undone by putting the old row back, or deleting a row it created). A `ConditionCheck` is run as a write that changes nothing: an update without changes for a row
 *    that exists, a delete for one that does not. That reproduces the all-or-nothing RESULT for one caller; it is not isolated against concurrent
 *    writers, and that a commit really is ONE transaction is asserted separately with an SDK mock.
 *  - `ReturnValuesOnConditionCheckFailure: 'ALL_OLD'` is accepted but the error carries no `Item`. For an
 *    UpdateCommand that asks for it the old row is read back and attached, as DynamoDB does.
 *  - Time-to-live is not enforced (like every emulator): expiry that the adapter checks itself is tested
 *    with the clock; the `ttl` attribute itself is read back raw.
 */
import { CreateTableCommand, DescribeTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import dynalite from 'dynalite';
import type { AddressInfo } from 'node:net';

type Row = Record<string, unknown>;
interface TransactItem {
  Put?: { TableName: string; Item: Row; ConditionExpression?: string; ExpressionAttributeNames?: Record<string, string>; ExpressionAttributeValues?: Row };
  Delete?: { TableName: string; Key: Row; ConditionExpression?: string; ExpressionAttributeNames?: Record<string, string>; ExpressionAttributeValues?: Row };
  Update?: { TableName: string; Key: Row; UpdateExpression: string; ConditionExpression?: string; ExpressionAttributeNames?: Record<string, string>; ExpressionAttributeValues?: Row };
  ConditionCheck?: { TableName: string; Key: Row; ConditionExpression: string; ExpressionAttributeNames?: Record<string, string>; ExpressionAttributeValues?: Row };
}

/** What DynamoDB reports for a failed transaction (the adapter looks at the error name). */
function canceled(): Error {
  const error = new Error('Transaction cancelled, please refer cancellation reasons for specific reasons [ConditionalCheckFailed]');
  error.name = 'TransactionCanceledException';
  return error;
}

/** Wraps `send` so that TransactWriteCommand and the ALL_OLD condition-failure item work like in DynamoDB. */
function emulateMissingFeatures(doc: DynamoDBDocumentClient): DynamoDBDocumentClient {
  const engine = doc.send.bind(doc) as (command: unknown) => Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const send = async (command: unknown): Promise<unknown> => {
    if (command instanceof UpdateCommand && command.input.ReturnValuesOnConditionCheckFailure === 'ALL_OLD') {
      try {
        return await engine(command);
      } catch (error) {
        if ((error as { name?: string }).name === 'ConditionalCheckFailedException') {
          const old = await engine(new GetCommand({ TableName: command.input.TableName, Key: command.input.Key, ConsistentRead: true }));
          if (old.Item) (error as { Item?: unknown }).Item = old.Item;
        }
        throw error;
      }
    }
    if (command && (command as { constructor: { name: string } }).constructor.name === 'TransactWriteCommand') {
      const items = (command as { input: { TransactItems: TransactItem[] } }).input.TransactItems;
      const undo: Array<() => Promise<unknown>> = [];
      for (const item of items) {
        const write = item.Put ?? item.Delete ?? item.Update ?? item.ConditionCheck;
        if (!write) throw new Error('unsupported transaction item');
        const { TableName } = write;
        try {
          if (item.Put) {
            const { Item, ConditionExpression, ExpressionAttributeNames, ExpressionAttributeValues } = item.Put;
            const out = await engine(new PutCommand({ TableName, Item, ConditionExpression, ExpressionAttributeNames, ExpressionAttributeValues, ReturnValues: 'ALL_OLD' }));
            const key = { pk: Item.pk, sk: Item.sk };
            undo.push(() => engine(out.Attributes ? new PutCommand({ TableName, Item: out.Attributes }) : new DeleteCommand({ TableName, Key: key })));
          } else if (item.Delete) {
            const { Key, ConditionExpression, ExpressionAttributeNames, ExpressionAttributeValues } = item.Delete;
            const out = await engine(new DeleteCommand({ TableName, Key, ConditionExpression, ExpressionAttributeNames, ExpressionAttributeValues, ReturnValues: 'ALL_OLD' }));
            if (out.Attributes) undo.push(() => engine(new PutCommand({ TableName, Item: out.Attributes })));
          } else if (item.Update) {
            const { Key } = item.Update;
            const out = await engine(new UpdateCommand({ ...item.Update, ReturnValues: 'ALL_OLD' }));
            undo.push(() => engine(out.Attributes ? new PutCommand({ TableName, Item: out.Attributes }) : new DeleteCommand({ TableName, Key })));
          } else if (item.ConditionCheck) {
            const { Key, ...condition } = item.ConditionCheck;
            const present = (await engine(new GetCommand({ TableName, Key, ConsistentRead: true }))).Item !== undefined;
            await engine(present ? new UpdateCommand({ Key, ...condition }) : new DeleteCommand({ Key, ...condition }));
          }
        } catch (error) {
          for (const revert of undo.reverse()) await revert();
          if ((error as { name?: string }).name === 'ConditionalCheckFailedException') throw canceled();
          throw error;
        }
      }
      return { $metadata: {} };
    }
    return engine(command);
  };
  doc.send = send as typeof doc.send;
  return doc;
}

export interface TestTable {
  doc: DynamoDBDocumentClient;
  table: string;
}

export interface TestEngine {
  /** A new, empty table (the adapter keeps everything in one) and a client for it. */
  newTable(): Promise<TestTable>;
  close(): Promise<void>;
}

export async function startEngine(): Promise<TestEngine> {
  const server = dynalite({ createTableMs: 0, deleteTableMs: 0, updateTableMs: 0 });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const client = new DynamoDBClient({
    endpoint: `http://127.0.0.1:${port}`,
    region: 'us-east-1',
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    maxAttempts: 1,
  });
  const doc = emulateMissingFeatures(DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } }));
  let tables = 0;
  return {
    async newTable() {
      tables += 1;
      const table = `contract-${tables}`;
      await client.send(
        new CreateTableCommand({
          TableName: table,
          BillingMode: 'PAY_PER_REQUEST',
          AttributeDefinitions: [
            { AttributeName: 'pk', AttributeType: 'S' },
            { AttributeName: 'sk', AttributeType: 'S' },
          ],
          KeySchema: [
            { AttributeName: 'pk', KeyType: 'HASH' },
            { AttributeName: 'sk', KeyType: 'RANGE' },
          ],
        }),
      );
      // The table is created asynchronously even with createTableMs 0.
      for (let tries = 0; tries < 200; tries += 1) {
        const described = await client.send(new DescribeTableCommand({ TableName: table }));
        if (described.Table?.TableStatus === 'ACTIVE') return { doc, table };
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error(`table ${table} did not become active`);
    },
    close: () => new Promise<void>((resolve) => { client.destroy(); server.close(() => resolve()); }),
  };
}
