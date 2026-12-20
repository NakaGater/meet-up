/**
 * The orgs' access tokens at rest: on the in-process DynamoDB engine, with a KMS stand-in that really
 * encrypts and really authenticates the encryption context (kms.test.helper.ts).
 */
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvalidOrgIdError, InvalidUserIdError } from '../core/org.js';
import type { ConnectionProvider } from '../core/ports.js';
import { FixedClock } from '../local/memory.js';
import { startEngine, type TestEngine, type TestTable } from './dynalite.test.helper.js';
import { FakeKms } from './kms.test.helper.js';
import { ConnectionUnreadableError, InvalidProviderError, KmsOrgTokenStore, noOrgTokens } from './org-tokens.js';

/** The user of an org whose connection is meant, where a test is not about users. */
const U = 'user-1';
const V = 'user-2';

const KEY = 'arn:aws:kms:ap-northeast-1:111122223333:key/connections';
const OTHER_KEY = 'arn:aws:kms:ap-northeast-1:111122223333:key/another';
const ACME_NOTION = 'ntn_acme-notion-token-0001';
const ACME_SLACK = 'xoxb-acme-slack-token-0002';
const BETA_NOTION = 'ntn_beta-notion-token-0003';

let engine: TestEngine;
beforeAll(async () => {
  engine = await startEngine();
});
afterAll(async () => {
  await engine.close();
});

async function setup(keyId = KEY) {
  const t: TestTable = await engine.newTable();
  const kms = new FakeKms(KEY, OTHER_KEY);
  const clock = new FixedClock('2026-03-01T10:00:00.000Z');
  const store = new KmsOrgTokenStore(t.doc, t.table, kms.client, keyId, clock);
  const raw = async (pk: string, sk: string) => (await t.doc.send(new GetCommand({ TableName: t.table, Key: { pk, sk }, ConsistentRead: true }))).Item;
  const write = (item: Record<string, unknown>) => t.doc.send(new PutCommand({ TableName: t.table, Item: item }));
  return { ...t, kms, clock, store, raw, write };
}

/** Whatever the rejection is, as an Error (fails when the promise resolves). */
async function failure(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected a rejection');
}

describe('KmsOrgTokenStore', () => {
  it('gives back each token to the org and the provider it was stored for, and to nobody else', async () => {
    const s = await setup();
    await s.store.put('acme', U, 'notion', ACME_NOTION);
    await s.store.put('acme', U, 'slack', ACME_SLACK);
    await s.store.put('beta', U, 'notion', BETA_NOTION);
    expect(await s.store.get('acme', U, 'notion')).toBe(ACME_NOTION);
    expect(await s.store.get('acme', U, 'slack')).toBe(ACME_SLACK);
    expect(await s.store.get('beta', U, 'notion')).toBe(BETA_NOTION);
    expect(await s.store.get('beta', U, 'slack')).toBeUndefined();
    expect(await s.store.get('gamma', U, 'notion')).toBeUndefined();
    // An org that has nothing stored costs no request to KMS.
    expect(s.kms.calls.filter((call) => call.operation === 'Decrypt')).toHaveLength(3);
  });

  it("keeps a refresh token as a kind of its own: its own row and context, apart from the access token it came with", async () => {
    const s = await setup();
    await s.store.put('acme', U, 'notion', ACME_NOTION);
    await s.store.put('acme', U, 'notion-refresh', 'nrt_acme-refresh-0003');
    expect(await s.store.get('acme', U, 'notion-refresh')).toBe('nrt_acme-refresh-0003');
    expect(await s.store.get('acme', U, 'notion')).toBe(ACME_NOTION);
    expect(await s.store.get('beta', U, 'notion-refresh')).toBeUndefined();
    expect(s.kms.calls.filter((call) => call.operation === 'Encrypt').map((call) => call.context)).toEqual([
      { orgId: 'acme', userId: U, provider: 'notion' },
      { orgId: 'acme', userId: U, provider: 'notion-refresh' },
    ]);
    // The refresh token's ciphertext is no access token: in the access token's row it does not decrypt.
    const refresh = (await s.raw('TOK#acme', `notion-refresh#${U}`)) as Record<string, unknown>;
    await s.write({ ...refresh, sk: `notion#${U}` });
    expect((await failure(s.store.get('acme', U, 'notion'))).message).toContain('InvalidCiphertextException');
    await s.store.delete('acme', U, 'notion-refresh');
    expect(await s.raw('TOK#acme', `notion-refresh#${U}`)).toBeUndefined();
  });

  it('keeps the address a person left for the plan announcement like a token: ciphertext only, bound to the org, the user and its own kind, gone with the org', async () => {
    const s = await setup();
    const row = JSON.stringify({ email: 'alice@example.com', plan: 'team', at: '2026-03-01T10:00:00.000Z' });
    await s.store.put('acme', U, 'plan-interest', row);
    expect(await s.store.get('acme', U, 'plan-interest')).toBe(row);
    expect(s.kms.calls.filter((call) => call.operation === 'Encrypt').map((call) => call.context)).toEqual([{ orgId: 'acme', userId: U, provider: 'plan-interest' }]);
    const stored = (await s.raw('TOK#acme', `plan-interest#${U}`)) as Record<string, unknown>;
    expect(Object.keys(stored).sort()).toEqual(['ct', 'pk', 'sk', 'updatedAt']);
    expect(Buffer.from(stored.ct as Uint8Array).includes(Buffer.from('alice'))).toBe(false);
    expect(Buffer.from(stored.ct as Uint8Array).includes(Buffer.from('example.com'))).toBe(false);
    // Copied into the row of another user, of another org or of another kind, it is nobody's address.
    await s.write({ ...stored, sk: `plan-interest#${V}` });
    await s.write({ ...stored, pk: 'TOK#beta' });
    await s.write({ ...stored, sk: `notion#${U}` });
    for (const read of [s.store.get('acme', V, 'plan-interest'), s.store.get('beta', U, 'plan-interest'), s.store.get('acme', U, 'notion')]) {
      expect((await failure(read)).message).toContain('InvalidCiphertextException');
    }
    await s.store.deleteAll('acme');
    expect(await s.store.get('acme', U, 'plan-interest')).toBeUndefined();
  });

  it('stores one row per org, user and provider that holds the ciphertext and the time, and nothing of the token', async () => {
    const s = await setup();
    await s.store.put('acme', U, 'notion', ACME_NOTION);
    const row = (await s.raw('TOK#acme', `notion#${U}`)) as Record<string, unknown>;
    expect(Object.keys(row).sort()).toEqual(['ct', 'pk', 'sk', 'updatedAt']);
    expect(row.updatedAt).toBe('2026-03-01T10:00:00.000Z');
    expect(row.ct).toBeInstanceOf(Uint8Array);
    const stored = Buffer.from(row.ct as Uint8Array);
    expect(stored.includes(Buffer.from(ACME_NOTION))).toBe(false);
    expect(stored.includes(Buffer.from('acme-notion'))).toBe(false);
    expect(JSON.stringify(row)).not.toContain('acme-notion');
  });

  it('encrypts and decrypts under the one key, with the org, the user and the provider as the encryption context', async () => {
    const s = await setup();
    await s.store.put('acme', U, 'slack', ACME_SLACK);
    await s.store.get('acme', U, 'slack');
    expect(s.kms.calls).toEqual([
      { operation: 'Encrypt', keyId: KEY, context: { orgId: 'acme', userId: U, provider: 'slack' } },
      { operation: 'Decrypt', keyId: KEY, context: { orgId: 'acme', userId: U, provider: 'slack' } },
    ]);
  });

  it('keeps a multi-byte token intact', async () => {
    const s = await setup();
    await s.store.put('acme', U, 'notion', 'トークン-é-🔑');
    expect(await s.store.get('acme', U, 'notion')).toBe('トークン-é-🔑');
  });

  it('replaces the token stored before, and stamps the row anew', async () => {
    const s = await setup();
    await s.store.put('acme', U, 'notion', ACME_NOTION);
    s.clock.advance(60);
    await s.store.put('acme', U, 'notion', 'ntn_acme-second-token');
    expect(await s.store.get('acme', U, 'notion')).toBe('ntn_acme-second-token');
    expect((await s.raw('TOK#acme', `notion#${U}`))?.updatedAt).toBe('2026-03-01T10:01:00.000Z');
  });

  it('deletes the token of one org and provider, and no other; deleting what is not there is fine', async () => {
    const s = await setup();
    await s.store.put('acme', U, 'notion', ACME_NOTION);
    await s.store.put('acme', U, 'slack', ACME_SLACK);
    await s.store.put('beta', U, 'notion', BETA_NOTION);
    await s.store.delete('acme', U, 'notion');
    await s.store.delete('acme', U, 'notion');
    await s.store.delete('gamma', U, 'slack');
    expect(await s.store.get('acme', U, 'notion')).toBeUndefined();
    expect(await s.raw('TOK#acme', `notion#${U}`)).toBeUndefined();
    expect(await s.store.get('acme', U, 'slack')).toBe(ACME_SLACK);
    expect(await s.store.get('beta', U, 'notion')).toBe(BETA_NOTION);
  });

  describe('fails closed', () => {
    it("when another org's ciphertext was copied into the org's row: the context does not match", async () => {
      const s = await setup();
      await s.store.put('acme', U, 'notion', ACME_NOTION);
      await s.store.put('beta', U, 'notion', BETA_NOTION);
      const acme = (await s.raw('TOK#acme', `notion#${U}`)) as Record<string, unknown>;
      await s.write({ ...acme, pk: 'TOK#beta' });
      await s.write({ ...acme, pk: 'TOK#gamma' });
      for (const org of ['beta', 'gamma']) {
        const error = await failure(s.store.get(org, U, 'notion'));
        expect(error).toBeInstanceOf(ConnectionUnreadableError);
        expect(error.name).toBe('ConnectionUnreadableError');
        expect((error as ConnectionUnreadableError).reason).toBe('InvalidCiphertextException');
        expect(error.message).toBe('A stored connection cannot be read (InvalidCiphertextException)');
      }
      // The row it was copied from is as readable as before.
      expect(await s.store.get('acme', U, 'notion')).toBe(ACME_NOTION);
    });

    it("when the org's own ciphertext of the other provider was copied", async () => {
      const s = await setup();
      await s.store.put('acme', U, 'notion', ACME_NOTION);
      const row = (await s.raw('TOK#acme', `notion#${U}`)) as Record<string, unknown>;
      await s.write({ ...row, sk: `slack#${U}` });
      expect((await failure(s.store.get('acme', U, 'slack'))).message).toContain('InvalidCiphertextException');
    });

    it('when the ciphertext was made with another key than the one the store is for', async () => {
      const s = await setup();
      const foreign = new KmsOrgTokenStore(s.doc, s.table, s.kms.client, OTHER_KEY, s.clock);
      await foreign.put('acme', U, 'notion', ACME_NOTION);
      expect(((await failure(s.store.get('acme', U, 'notion'))) as ConnectionUnreadableError).reason).toBe('IncorrectKeyException');
      expect(await foreign.get('acme', U, 'notion')).toBe(ACME_NOTION);
    });

    it('when the ciphertext was altered', async () => {
      const s = await setup();
      await s.store.put('acme', U, 'notion', ACME_NOTION);
      const row = (await s.raw('TOK#acme', `notion#${U}`)) as { ct: Uint8Array };
      const altered = Uint8Array.from(row.ct);
      altered[altered.length - 1] = (altered[altered.length - 1] as number) ^ 1;
      await s.write({ ...row, ct: altered });
      expect(((await failure(s.store.get('acme', U, 'notion'))) as ConnectionUnreadableError).reason).toBe('InvalidCiphertextException');
    });

    it.each([
      ['a text', ACME_NOTION],
      ['nothing', undefined],
      ['a number', 7],
    ])('when the row holds %s where the ciphertext belongs: it is never taken for a token, and KMS is not asked', async (_what, ct) => {
      const s = await setup();
      await s.write({ pk: 'TOK#acme', sk: `notion#${U}`, ...(ct === undefined ? {} : { ct }) });
      const error = (await failure(s.store.get('acme', U, 'notion'))) as ConnectionUnreadableError;
      expect(error).toBeInstanceOf(ConnectionUnreadableError);
      expect(error.reason).toBe('NoCiphertext');
      expect(s.kms.calls).toEqual([]);
    });

    it.each([
      ['no plaintext', {}],
      ['an empty plaintext', { Plaintext: new Uint8Array() }],
      ['a plaintext that is no bytes', { Plaintext: 'ntn_text' }],
    ])('when KMS answers with %s', async (_what, answer) => {
      const s = await setup();
      await s.store.put('acme', U, 'notion', ACME_NOTION);
      s.kms.answer = answer;
      expect(((await failure(s.store.get('acme', U, 'notion'))) as ConnectionUnreadableError).reason).toBe('NoPlaintext');
    });

    it('when KMS refuses, whatever it throws: only the kind of the failure is passed on', async () => {
      const s = await setup();
      await s.store.put('acme', U, 'notion', ACME_NOTION);
      const denied = new Error(`not authorized to decrypt ${ACME_NOTION}`);
      denied.name = 'AccessDeniedException';
      s.kms.failure = denied;
      const error = (await failure(s.store.get('acme', U, 'notion'))) as ConnectionUnreadableError;
      expect(error.reason).toBe('AccessDeniedException');
      expect(error.message).not.toContain('ntn_');
      expect(JSON.stringify(error)).not.toContain('ntn_');
      s.kms.failure = 'a string' as unknown as Error;
      expect(((await failure(s.store.get('acme', U, 'notion'))) as ConnectionUnreadableError).reason).toBe('unknown');
    });

    it.each([
      ['no ciphertext', {}],
      ['a ciphertext that is no bytes', { CiphertextBlob: ACME_NOTION }],
    ])('and stores nothing when KMS answers an encryption with %s', async (_what, answer) => {
      const s = await setup();
      s.kms.answer = answer;
      const error = (await failure(s.store.put('acme', U, 'notion', ACME_NOTION))) as ConnectionUnreadableError;
      expect(error).toBeInstanceOf(ConnectionUnreadableError);
      expect(error.reason).toBe('NoCiphertext');
      expect(await s.raw('TOK#acme', `notion#${U}`)).toBeUndefined();
    });

    it('and stores nothing when KMS refuses to encrypt', async () => {
      const s = await setup();
      s.kms.failure = new Error('denied');
      await expect(s.store.put('acme', U, 'notion', ACME_NOTION)).rejects.toThrow('denied');
      expect(await s.raw('TOK#acme', `notion#${U}`)).toBeUndefined();
    });
  });

  it.each(['', 'a#b', 'a/b', 'TOK#acme', 'x'.repeat(65)])('refuses %j as an org before anything is asked of KMS or the table', async (org) => {
    const s = await setup();
    await expect(s.store.put(org, U, 'notion', ACME_NOTION)).rejects.toBeInstanceOf(InvalidOrgIdError);
    await expect(s.store.get(org, U, 'notion')).rejects.toBeInstanceOf(InvalidOrgIdError);
    await expect(s.store.delete(org, U, 'notion')).rejects.toBeInstanceOf(InvalidOrgIdError);
    expect(s.kms.calls).toEqual([]);
  });

  it.each(['', 'a#b', 'a/b', 'notion#user-1', 'x'.repeat(65)])('refuses %j as a user before anything is asked of KMS or the table', async (user) => {
    const s = await setup();
    await expect(s.store.put('acme', user, 'notion', ACME_NOTION)).rejects.toBeInstanceOf(InvalidUserIdError);
    await expect(s.store.get('acme', user, 'notion')).rejects.toBeInstanceOf(InvalidUserIdError);
    await expect(s.store.delete('acme', user, 'notion')).rejects.toBeInstanceOf(InvalidUserIdError);
    expect(s.kms.calls).toEqual([]);
  });

  it('keeps the tokens of two users of one org apart: each has a row and a context of its own, and neither reads, replaces or removes the other\'s', async () => {
    const s = await setup();
    await s.store.put('acme', 'ann', 'notion', ACME_NOTION);
    await s.store.put('acme', 'bob', 'notion', BETA_NOTION);
    expect(await s.store.get('acme', 'ann', 'notion')).toBe(ACME_NOTION);
    expect(await s.store.get('acme', 'bob', 'notion')).toBe(BETA_NOTION);
    expect(await s.store.get('acme', 'cid', 'notion')).toBeUndefined();
    expect(s.kms.calls.filter((call) => call.operation === 'Encrypt').map((call) => call.context)).toEqual([
      { orgId: 'acme', userId: 'ann', provider: 'notion' },
      { orgId: 'acme', userId: 'bob', provider: 'notion' },
    ]);
    // Ann's ciphertext in Bob's row was not encrypted for Bob: it does not decrypt there.
    const ann = (await s.raw('TOK#acme', 'notion#ann')) as Record<string, unknown>;
    const bob = (await s.raw('TOK#acme', 'notion#bob')) as Record<string, unknown>;
    await s.write({ ...ann, sk: 'notion#bob' });
    expect(((await failure(s.store.get('acme', 'bob', 'notion'))) as ConnectionUnreadableError).reason).toBe('InvalidCiphertextException');
    await s.write(bob);
    await s.store.delete('acme', 'ann', 'notion');
    expect(await s.store.get('acme', 'ann', 'notion')).toBeUndefined();
    expect(await s.store.get('acme', 'bob', 'notion')).toBe(BETA_NOTION);
  });

  it.each(['', 'github', 'META', 'notion#x'])('refuses %j as a provider before anything is asked of KMS or the table', async (provider) => {
    const s = await setup();
    await s.store.put('acme', U, 'notion', ACME_NOTION);
    const calls = s.kms.calls.length;
    const bad = provider as ConnectionProvider;
    for (const attempt of [s.store.put('acme', U, bad, ACME_SLACK), s.store.get('acme', U, bad), s.store.delete('acme', U, bad)]) {
      const error = await failure(attempt);
      expect(error).toBeInstanceOf(InvalidProviderError);
      expect(error.name).toBe('InvalidProviderError');
      expect(error.message).toBe('Invalid connection provider');
    }
    expect(s.kms.calls).toHaveLength(calls);
    expect(await s.store.get('acme', U, 'notion')).toBe(ACME_NOTION);
  });

  it('removes every token of an org at once, whoever they are of and however many, and nothing of another org', async () => {
    const s = await setup();
    const users = Array.from({ length: 40 }, (_, n) => `user-${n}`);
    for (const user of users) await s.store.put('acme', user, 'notion', ACME_NOTION);
    await s.store.put('acme', U, 'notion-refresh', 'nrt_acme-refresh-0003');
    await s.store.put('acme', U, 'slack', ACME_SLACK);
    await s.store.put('acme-2', U, 'notion', BETA_NOTION);
    await s.store.put('acm', U, 'notion', BETA_NOTION);
    const kmsCalls = s.kms.calls.length;
    await s.store.deleteAll('acme');
    for (const user of users) expect(await s.store.get('acme', user, 'notion')).toBeUndefined();
    expect([await s.store.get('acme', U, 'notion-refresh'), await s.store.get('acme', U, 'slack')]).toEqual([undefined, undefined]);
    expect([await s.store.get('acme-2', U, 'notion'), await s.store.get('acm', U, 'notion')]).toEqual([BETA_NOTION, BETA_NOTION]);
    // (Nothing is decrypted to remove it: two reads of what is left, and no more.)
    expect(s.kms.calls).toHaveLength(kmsCalls + 2);
    // An org that has none: nothing to do.
    await s.store.deleteAll('acme');
    await s.store.deleteAll('gamma');
    await expect(s.store.deleteAll('a#b')).rejects.toBeInstanceOf(InvalidOrgIdError);
  });

  it('lists what it removes consistently, and by the key of the row alone', async () => {
    const s = await setup();
    const seen: unknown[] = [];
    const send = s.doc.send.bind(s.doc);
    const spying = { send: (command: unknown) => (seen.push(command), send(command as never)) } as unknown as typeof s.doc;
    const store = new KmsOrgTokenStore(spying, s.table, s.kms.client, KEY, s.clock);
    await store.put('acme', U, 'notion', ACME_NOTION);
    seen.length = 0;
    await store.deleteAll('acme');
    const listing = { TableName: s.table, KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': 'TOK#acme' }, ProjectionExpression: 'sk', ConsistentRead: true };
    expect(seen.map((command) => (command as { input: unknown }).input)).toEqual([listing, { TableName: s.table, Key: { pk: 'TOK#acme', sk: `notion#${U}` } }, listing]);
    expect(seen.map((command) => (command as object).constructor.name)).toEqual(['QueryCommand', 'DeleteCommand', 'QueryCommand']);
  });

  it('reads the row consistently: a token that was just replaced is the one that is read', async () => {
    const s = await setup();
    const seen: unknown[] = [];
    const send = s.doc.send.bind(s.doc);
    const spying = { send: (command: unknown) => (seen.push(command), send(command as never)) } as unknown as typeof s.doc;
    const store = new KmsOrgTokenStore(spying, s.table, s.kms.client, KEY, s.clock);
    await store.put('acme', U, 'notion', ACME_NOTION);
    await store.get('acme', U, 'notion');
    const read = seen.find((command) => command instanceof GetCommand) as GetCommand;
    expect(read.input).toEqual({ TableName: s.table, Key: { pk: 'TOK#acme', sk: `notion#${U}` }, ConsistentRead: true });
  });
});

describe('noOrgTokens (a function that was given no key)', () => {
  it('has no connection of any org, and refuses to keep or remove one', async () => {
    expect(await noOrgTokens.get('acme', U, 'notion')).toBeUndefined();
    await expect(noOrgTokens.get('a#b', U, 'notion')).rejects.toBeInstanceOf(InvalidOrgIdError);
    await expect(noOrgTokens.get('acme', 'a#b', 'notion')).rejects.toBeInstanceOf(InvalidUserIdError);
    for (const attempt of [noOrgTokens.put('acme', U, 'notion', ACME_NOTION), noOrgTokens.delete('acme', U, 'notion'), noOrgTokens.deleteAll('acme')]) {
      const error = (await failure(attempt)) as ConnectionUnreadableError;
      expect(error).toBeInstanceOf(ConnectionUnreadableError);
      expect(error.reason).toBe('NoKey');
      expect(error.message).not.toContain('ntn_');
    }
  });
});
