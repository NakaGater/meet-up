/**
 * The access tokens of the connections, at rest: one DynamoDB row per org, user and provider that holds
 * nothing but ciphertext, encrypted and decrypted by AWS KMS itself (`Encrypt` / `Decrypt`; a token is far
 * below the 4096 bytes KMS takes directly, so there is no data key to keep).
 *
 *  TOK#<orgId> / <provider>#<userId>   { ct: binary, updatedAt }
 *
 * `<provider>` is a token kind (`TOKEN_KINDS`): `notion` / `slack` for the access token of a connection,
 * `notion-refresh` for the refresh token Notion hands out with one. Each is a row and a context of its own.
 *
 * ONE customer-managed key encrypts every token; what keeps the orgs and their users apart is the encryption
 * context `{ orgId, userId, provider }`, which is part of what KMS authenticates: the context is never
 * stored, it is rebuilt from the row's own key when the row is read. A ciphertext copied into the row of
 * another org, of another user of the same org or of the other provider is therefore asked for with a
 * context it was not encrypted under, and KMS refuses it. A read that KMS refuses, for this or any other reason, fails: nothing is returned.
 *
 * Neither a token nor a ciphertext is ever part of an error or a log line.
 */
import { DecryptCommand, EncryptCommand, type KMSClient } from '@aws-sdk/client-kms';
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { orgId as checkedOrgId, userId as checkedUserId } from '../core/org.js';
import { TOKEN_KINDS } from '../core/ports.js';
import type { Clock, OrgTokenStore, TokenKind } from '../core/ports.js';

const TOKENS = 'TOK';

/** A value that is not a provider was about to become part of a key. The value itself is never put in the message. */
export class InvalidProviderError extends Error {
  constructor() {
    super('Invalid connection provider');
    this.name = 'InvalidProviderError';
  }
}

/**
 * A stored connection could not be read: what is stored is no ciphertext, or KMS refused to decrypt it
 * for this org, user and provider. `reason` is the kind of the failure (an error name), never its content.
 */
export class ConnectionUnreadableError extends Error {
  constructor(readonly reason: string) {
    super(`A stored connection cannot be read (${reason})`);
    this.name = 'ConnectionUnreadableError';
  }
}

export class KmsOrgTokenStore implements OrgTokenStore {
  /** `keyId`: the id or ARN of the one key. It is named on `Decrypt` as well, so that no other key is ever used. */
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly table: string,
    private readonly kms: KMSClient,
    private readonly keyId: string,
    private readonly clock: Clock,
  ) {}

  /** The row of the connection and the encryption context of its token: both from the same three checked values. */
  private address(
    orgId: string,
    userId: string,
    provider: TokenKind,
  ): { key: { pk: string; sk: string }; context: { orgId: string; userId: string; provider: string } } {
    const org = checkedOrgId(orgId);
    const user = checkedUserId(userId);
    if (!TOKEN_KINDS.includes(provider)) throw new InvalidProviderError();
    // (Neither a provider nor a user id holds a `#`: two different connections never share a row.)
    return { key: { pk: `${TOKENS}#${org}`, sk: `${provider}#${user}` }, context: { orgId: org, userId: user, provider } };
  }

  async put(orgId: string, userId: string, provider: TokenKind, token: string): Promise<void> {
    const { key, context } = this.address(orgId, userId, provider);
    const out = await this.kms.send(
      new EncryptCommand({ KeyId: this.keyId, Plaintext: new TextEncoder().encode(token), EncryptionContext: context }),
    );
    if (!(out.CiphertextBlob instanceof Uint8Array)) throw new ConnectionUnreadableError('NoCiphertext');
    await this.doc.send(new PutCommand({ TableName: this.table, Item: { ...key, ct: out.CiphertextBlob, updatedAt: this.clock.now() } }));
  }

  async get(orgId: string, userId: string, provider: TokenKind): Promise<string | undefined> {
    const { key, context } = this.address(orgId, userId, provider);
    const { Item } = await this.doc.send(new GetCommand({ TableName: this.table, Key: key, ConsistentRead: true }));
    if (Item === undefined) return undefined;
    const ciphertext: unknown = Item.ct;
    if (!(ciphertext instanceof Uint8Array)) throw new ConnectionUnreadableError('NoCiphertext');
    let plaintext: Uint8Array | undefined;
    try {
      ({ Plaintext: plaintext } = await this.kms.send(new DecryptCommand({ KeyId: this.keyId, CiphertextBlob: ciphertext, EncryptionContext: context })));
    } catch (error) {
      // Fails closed. Only the kind of the failure is kept: e.g. InvalidCiphertextException for a context that does not match.
      throw new ConnectionUnreadableError(error instanceof Error ? error.name : 'unknown');
    }
    if (!(plaintext instanceof Uint8Array) || plaintext.length === 0) throw new ConnectionUnreadableError('NoPlaintext');
    return new TextDecoder().decode(plaintext);
  }

  async delete(orgId: string, userId: string, provider: TokenKind): Promise<void> {
    const { key } = this.address(orgId, userId, provider);
    await this.doc.send(new DeleteCommand({ TableName: this.table, Key: key }));
  }

  /** Lists the org's rows (they share a partition) and deletes them, until a listing finds none. Nothing is decrypted. */
  async deleteAll(orgId: string): Promise<void> {
    const pk = `${TOKENS}#${checkedOrgId(orgId)}`;
    for (;;) {
      const found = await this.doc.send(
        new QueryCommand({ TableName: this.table, KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': pk }, ProjectionExpression: 'sk', ConsistentRead: true }),
      );
      const rows = found.Items as Array<{ sk: string }>;
      if (rows.length === 0) return;
      for (const { sk } of rows) await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { pk, sk } }));
    }
  }
}

/**
 * The store of a function that was given no key (it calls neither Notion nor Slack): it has no
 * connection of any org, and keeps none.
 */
export const noOrgTokens: OrgTokenStore = {
  get: async (orgId, userId) => {
    checkedOrgId(orgId);
    checkedUserId(userId);
    return undefined;
  },
  put: async () => {
    throw new ConnectionUnreadableError('NoKey');
  },
  delete: async () => {
    throw new ConnectionUnreadableError('NoKey');
  },
  deleteAll: async () => {
    throw new ConnectionUnreadableError('NoKey');
  },
};
