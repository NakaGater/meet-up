/**
 * The access tokens of the orgs' connections, at rest: one DynamoDB row per org and provider that holds
 * nothing but ciphertext, encrypted and decrypted by AWS KMS itself (`Encrypt` / `Decrypt`; a token is far
 * below the 4096 bytes KMS takes directly, so there is no data key to keep).
 *
 *  TOK#<orgId> / <provider>   { ct: binary, updatedAt }
 *
 * `<provider>` is a token kind (`TOKEN_KINDS`): `notion` / `slack` for the access token of a connection,
 * `notion-refresh` for the refresh token Notion hands out with one. Each is a row and a context of its own.
 *
 * ONE customer-managed key encrypts every token; what keeps the orgs apart is the encryption context
 * `{ orgId, provider }`, which is part of what KMS authenticates: the context is never stored, it is
 * rebuilt from the row's own key when the row is read. A ciphertext copied into the row of another org
 * (or of the other provider) is therefore asked for with a context it was not encrypted under, and KMS
 * refuses it. A read that KMS refuses, for this or any other reason, fails: nothing is returned.
 *
 * Neither a token nor a ciphertext is ever part of an error or a log line.
 */
import { DecryptCommand, EncryptCommand, type KMSClient } from '@aws-sdk/client-kms';
import { DeleteCommand, GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { orgId as checkedOrgId } from '../core/org.js';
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
 * for this org and provider. `reason` is the kind of the failure (an error name), never its content.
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

  /** The row of the connection and the encryption context of its token: both from the same two checked values. */
  private address(orgId: string, provider: TokenKind): { key: { pk: string; sk: string }; context: { orgId: string; provider: string } } {
    const org = checkedOrgId(orgId);
    if (!TOKEN_KINDS.includes(provider)) throw new InvalidProviderError();
    return { key: { pk: `${TOKENS}#${org}`, sk: provider }, context: { orgId: org, provider } };
  }

  async put(orgId: string, provider: TokenKind, token: string): Promise<void> {
    const { key, context } = this.address(orgId, provider);
    const out = await this.kms.send(
      new EncryptCommand({ KeyId: this.keyId, Plaintext: new TextEncoder().encode(token), EncryptionContext: context }),
    );
    if (!(out.CiphertextBlob instanceof Uint8Array)) throw new ConnectionUnreadableError('NoCiphertext');
    await this.doc.send(new PutCommand({ TableName: this.table, Item: { ...key, ct: out.CiphertextBlob, updatedAt: this.clock.now() } }));
  }

  async get(orgId: string, provider: TokenKind): Promise<string | undefined> {
    const { key, context } = this.address(orgId, provider);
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

  async delete(orgId: string, provider: TokenKind): Promise<void> {
    const { key } = this.address(orgId, provider);
    await this.doc.send(new DeleteCommand({ TableName: this.table, Key: key }));
  }
}

/**
 * The store of a function that was given no key (it calls neither Notion nor Slack): it has no
 * connection of any org, and keeps none.
 */
export const noOrgTokens: OrgTokenStore = {
  get: async (orgId) => {
    checkedOrgId(orgId);
    return undefined;
  },
  put: async () => {
    throw new ConnectionUnreadableError('NoKey');
  },
  delete: async () => {
    throw new ConnectionUnreadableError('NoKey');
  },
};
