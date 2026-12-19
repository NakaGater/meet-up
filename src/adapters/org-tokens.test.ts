/**
 * The orgs' access tokens at rest: on the in-process DynamoDB engine, with a KMS stand-in that really
 * encrypts and really authenticates the encryption context (kms.test.helper.ts).
 */
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvalidOrgIdError } from '../core/org.js';
import type { ConnectionProvider } from '../core/ports.js';
import { FixedClock } from '../local/memory.js';
import { startEngine, type TestEngine, type TestTable } from './dynalite.test.helper.js';
import { FakeKms } from './kms.test.helper.js';
import { ConnectionUnreadableError, InvalidProviderError, KmsOrgTokenStore, noOrgTokens } from './org-tokens.js';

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
    await s.store.put('acme', 'notion', ACME_NOTION);
    await s.store.put('acme', 'slack', ACME_SLACK);
    await s.store.put('beta', 'notion', BETA_NOTION);
    expect(await s.store.get('acme', 'notion')).toBe(ACME_NOTION);
    expect(await s.store.get('acme', 'slack')).toBe(ACME_SLACK);
    expect(await s.store.get('beta', 'notion')).toBe(BETA_NOTION);
    expect(await s.store.get('beta', 'slack')).toBeUndefined();
    expect(await s.store.get('gamma', 'notion')).toBeUndefined();
    // An org that has nothing stored costs no request to KMS.
    expect(s.kms.calls.filter((call) => call.operation === 'Decrypt')).toHaveLength(3);
  });

  it("keeps a refresh token as a kind of its own: its own row and context, apart from the access token it came with", async () => {
    const s = await setup();
    await s.store.put('acme', 'notion', ACME_NOTION);
    await s.store.put('acme', 'notion-refresh', 'nrt_acme-refresh-0003');
    expect(await s.store.get('acme', 'notion-refresh')).toBe('nrt_acme-refresh-0003');
    expect(await s.store.get('acme', 'notion')).toBe(ACME_NOTION);
    expect(await s.store.get('beta', 'notion-refresh')).toBeUndefined();
    expect(s.kms.calls.filter((call) => call.operation === 'Encrypt').map((call) => call.context)).toEqual([
      { orgId: 'acme', provider: 'notion' },
      { orgId: 'acme', provider: 'notion-refresh' },
    ]);
    // The refresh token's ciphertext is no access token: in the access token's row it does not decrypt.
    const refresh = (await s.raw('TOK#acme', 'notion-refresh')) as Record<string, unknown>;
    await s.write({ ...refresh, sk: 'notion' });
    expect((await failure(s.store.get('acme', 'notion'))).message).toContain('InvalidCiphertextException');
    await s.store.delete('acme', 'notion-refresh');
    expect(await s.raw('TOK#acme', 'notion-refresh')).toBeUndefined();
  });

  it('stores one row per org and provider that holds the ciphertext and the time, and nothing of the token', async () => {
    const s = await setup();
    await s.store.put('acme', 'notion', ACME_NOTION);
    const row = (await s.raw('TOK#acme', 'notion')) as Record<string, unknown>;
    expect(Object.keys(row).sort()).toEqual(['ct', 'pk', 'sk', 'updatedAt']);
    expect(row.updatedAt).toBe('2026-03-01T10:00:00.000Z');
    expect(row.ct).toBeInstanceOf(Uint8Array);
    const stored = Buffer.from(row.ct as Uint8Array);
    expect(stored.includes(Buffer.from(ACME_NOTION))).toBe(false);
    expect(stored.includes(Buffer.from('acme-notion'))).toBe(false);
    expect(JSON.stringify(row)).not.toContain('acme-notion');
  });

  it('encrypts and decrypts under the one key, with the org and the provider as the encryption context', async () => {
    const s = await setup();
    await s.store.put('acme', 'slack', ACME_SLACK);
    await s.store.get('acme', 'slack');
    expect(s.kms.calls).toEqual([
      { operation: 'Encrypt', keyId: KEY, context: { orgId: 'acme', provider: 'slack' } },
      { operation: 'Decrypt', keyId: KEY, context: { orgId: 'acme', provider: 'slack' } },
    ]);
  });

  it('keeps a multi-byte token intact', async () => {
    const s = await setup();
    await s.store.put('acme', 'notion', 'トークン-é-🔑');
    expect(await s.store.get('acme', 'notion')).toBe('トークン-é-🔑');
  });

  it('replaces the token stored before, and stamps the row anew', async () => {
    const s = await setup();
    await s.store.put('acme', 'notion', ACME_NOTION);
    s.clock.advance(60);
    await s.store.put('acme', 'notion', 'ntn_acme-second-token');
    expect(await s.store.get('acme', 'notion')).toBe('ntn_acme-second-token');
    expect((await s.raw('TOK#acme', 'notion'))?.updatedAt).toBe('2026-03-01T10:01:00.000Z');
  });

  it('deletes the token of one org and provider, and no other; deleting what is not there is fine', async () => {
    const s = await setup();
    await s.store.put('acme', 'notion', ACME_NOTION);
    await s.store.put('acme', 'slack', ACME_SLACK);
    await s.store.put('beta', 'notion', BETA_NOTION);
    await s.store.delete('acme', 'notion');
    await s.store.delete('acme', 'notion');
    await s.store.delete('gamma', 'slack');
    expect(await s.store.get('acme', 'notion')).toBeUndefined();
    expect(await s.raw('TOK#acme', 'notion')).toBeUndefined();
    expect(await s.store.get('acme', 'slack')).toBe(ACME_SLACK);
    expect(await s.store.get('beta', 'notion')).toBe(BETA_NOTION);
  });

  describe('fails closed', () => {
    it("when another org's ciphertext was copied into the org's row: the context does not match", async () => {
      const s = await setup();
      await s.store.put('acme', 'notion', ACME_NOTION);
      await s.store.put('beta', 'notion', BETA_NOTION);
      const acme = (await s.raw('TOK#acme', 'notion')) as Record<string, unknown>;
      await s.write({ ...acme, pk: 'TOK#beta' });
      await s.write({ ...acme, pk: 'TOK#gamma' });
      for (const org of ['beta', 'gamma']) {
        const error = await failure(s.store.get(org, 'notion'));
        expect(error).toBeInstanceOf(ConnectionUnreadableError);
        expect(error.name).toBe('ConnectionUnreadableError');
        expect((error as ConnectionUnreadableError).reason).toBe('InvalidCiphertextException');
        expect(error.message).toBe('A stored connection cannot be read (InvalidCiphertextException)');
      }
      // The row it was copied from is as readable as before.
      expect(await s.store.get('acme', 'notion')).toBe(ACME_NOTION);
    });

    it("when the org's own ciphertext of the other provider was copied", async () => {
      const s = await setup();
      await s.store.put('acme', 'notion', ACME_NOTION);
      const row = (await s.raw('TOK#acme', 'notion')) as Record<string, unknown>;
      await s.write({ ...row, sk: 'slack' });
      expect((await failure(s.store.get('acme', 'slack'))).message).toContain('InvalidCiphertextException');
    });

    it('when the ciphertext was made with another key than the one the store is for', async () => {
      const s = await setup();
      const foreign = new KmsOrgTokenStore(s.doc, s.table, s.kms.client, OTHER_KEY, s.clock);
      await foreign.put('acme', 'notion', ACME_NOTION);
      expect(((await failure(s.store.get('acme', 'notion'))) as ConnectionUnreadableError).reason).toBe('IncorrectKeyException');
      expect(await foreign.get('acme', 'notion')).toBe(ACME_NOTION);
    });

    it('when the ciphertext was altered', async () => {
      const s = await setup();
      await s.store.put('acme', 'notion', ACME_NOTION);
      const row = (await s.raw('TOK#acme', 'notion')) as { ct: Uint8Array };
      const altered = Uint8Array.from(row.ct);
      altered[altered.length - 1] = (altered[altered.length - 1] as number) ^ 1;
      await s.write({ ...row, ct: altered });
      expect(((await failure(s.store.get('acme', 'notion'))) as ConnectionUnreadableError).reason).toBe('InvalidCiphertextException');
    });

    it.each([
      ['a text', ACME_NOTION],
      ['nothing', undefined],
      ['a number', 7],
    ])('when the row holds %s where the ciphertext belongs: it is never taken for a token, and KMS is not asked', async (_what, ct) => {
      const s = await setup();
      await s.write({ pk: 'TOK#acme', sk: 'notion', ...(ct === undefined ? {} : { ct }) });
      const error = (await failure(s.store.get('acme', 'notion'))) as ConnectionUnreadableError;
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
      await s.store.put('acme', 'notion', ACME_NOTION);
      s.kms.answer = answer;
      expect(((await failure(s.store.get('acme', 'notion'))) as ConnectionUnreadableError).reason).toBe('NoPlaintext');
    });

    it('when KMS refuses, whatever it throws: only the kind of the failure is passed on', async () => {
      const s = await setup();
      await s.store.put('acme', 'notion', ACME_NOTION);
      const denied = new Error(`not authorized to decrypt ${ACME_NOTION}`);
      denied.name = 'AccessDeniedException';
      s.kms.failure = denied;
      const error = (await failure(s.store.get('acme', 'notion'))) as ConnectionUnreadableError;
      expect(error.reason).toBe('AccessDeniedException');
      expect(error.message).not.toContain('ntn_');
      expect(JSON.stringify(error)).not.toContain('ntn_');
      s.kms.failure = 'a string' as unknown as Error;
      expect(((await failure(s.store.get('acme', 'notion'))) as ConnectionUnreadableError).reason).toBe('unknown');
    });

    it.each([
      ['no ciphertext', {}],
      ['a ciphertext that is no bytes', { CiphertextBlob: ACME_NOTION }],
    ])('and stores nothing when KMS answers an encryption with %s', async (_what, answer) => {
      const s = await setup();
      s.kms.answer = answer;
      const error = (await failure(s.store.put('acme', 'notion', ACME_NOTION))) as ConnectionUnreadableError;
      expect(error).toBeInstanceOf(ConnectionUnreadableError);
      expect(error.reason).toBe('NoCiphertext');
      expect(await s.raw('TOK#acme', 'notion')).toBeUndefined();
    });

    it('and stores nothing when KMS refuses to encrypt', async () => {
      const s = await setup();
      s.kms.failure = new Error('denied');
      await expect(s.store.put('acme', 'notion', ACME_NOTION)).rejects.toThrow('denied');
      expect(await s.raw('TOK#acme', 'notion')).toBeUndefined();
    });
  });

  it.each(['', 'a#b', 'a/b', 'TOK#acme', 'x'.repeat(65)])('refuses %j as an org before anything is asked of KMS or the table', async (org) => {
    const s = await setup();
    await expect(s.store.put(org, 'notion', ACME_NOTION)).rejects.toBeInstanceOf(InvalidOrgIdError);
    await expect(s.store.get(org, 'notion')).rejects.toBeInstanceOf(InvalidOrgIdError);
    await expect(s.store.delete(org, 'notion')).rejects.toBeInstanceOf(InvalidOrgIdError);
    expect(s.kms.calls).toEqual([]);
  });

  it.each(['', 'github', 'META', 'notion#x'])('refuses %j as a provider before anything is asked of KMS or the table', async (provider) => {
    const s = await setup();
    await s.store.put('acme', 'notion', ACME_NOTION);
    const calls = s.kms.calls.length;
    const bad = provider as ConnectionProvider;
    for (const attempt of [s.store.put('acme', bad, ACME_SLACK), s.store.get('acme', bad), s.store.delete('acme', bad)]) {
      const error = await failure(attempt);
      expect(error).toBeInstanceOf(InvalidProviderError);
      expect(error.name).toBe('InvalidProviderError');
      expect(error.message).toBe('Invalid connection provider');
    }
    expect(s.kms.calls).toHaveLength(calls);
    expect(await s.store.get('acme', 'notion')).toBe(ACME_NOTION);
  });

  it('reads the row consistently: a token that was just replaced is the one that is read', async () => {
    const s = await setup();
    const seen: unknown[] = [];
    const send = s.doc.send.bind(s.doc);
    const spying = { send: (command: unknown) => (seen.push(command), send(command as never)) } as unknown as typeof s.doc;
    const store = new KmsOrgTokenStore(spying, s.table, s.kms.client, KEY, s.clock);
    await store.put('acme', 'notion', ACME_NOTION);
    await store.get('acme', 'notion');
    const read = seen.find((command) => command instanceof GetCommand) as GetCommand;
    expect(read.input).toEqual({ TableName: s.table, Key: { pk: 'TOK#acme', sk: 'notion' }, ConsistentRead: true });
  });
});

describe('noOrgTokens (a function that was given no key)', () => {
  it('has no connection of any org, and refuses to keep or remove one', async () => {
    expect(await noOrgTokens.get('acme', 'notion')).toBeUndefined();
    await expect(noOrgTokens.get('a#b', 'notion')).rejects.toBeInstanceOf(InvalidOrgIdError);
    for (const attempt of [noOrgTokens.put('acme', 'notion', ACME_NOTION), noOrgTokens.delete('acme', 'notion')]) {
      const error = (await failure(attempt)) as ConnectionUnreadableError;
      expect(error).toBeInstanceOf(ConnectionUnreadableError);
      expect(error.reason).toBe('NoKey');
      expect(error.message).not.toContain('ntn_');
    }
  });
});
