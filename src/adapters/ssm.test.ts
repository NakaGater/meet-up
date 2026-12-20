import { GetParametersCommand, SSMClient } from '@aws-sdk/client-ssm';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { MIN_SECRET_LENGTH, SECRET_NAMES, loadSecrets, parseSecretNames } from './ssm.js';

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

const ssm = mockAws(SSMClient);
const client = ssm as unknown as SSMClient;

beforeEach(() => ssm.reset());

const LONG = 'k'.repeat(32);

describe('loadSecrets', () => {
  it('fetches exactly the named parameters, decrypted, in one request', async () => {
    ssm.on(GetParametersCommand).resolves({
      Parameters: [
        { Name: '/meet-up/notion-token', Value: 'ntn_1' },
        { Name: '/meet-up/admin-key', Value: LONG },
        { Name: '/meet-up/origin-secret', Value: `${LONG}o` },
      ],
    });
    expect(await loadSecrets(client, '/meet-up/', ['admin-key', 'notion-token', 'origin-secret'])).toEqual({
      'notion-token': 'ntn_1',
      'admin-key': LONG,
      'origin-secret': `${LONG}o`,
    });
    expect(ssm.commandCalls(GetParametersCommand).map((call) => call.args[0].input)).toEqual([
      { Names: ['/meet-up/admin-key', '/meet-up/notion-token', '/meet-up/origin-secret'], WithDecryption: true },
    ]);
  });

  it('returns only what was asked for, even if SSM answers with more', async () => {
    ssm.on(GetParametersCommand).resolves({
      Parameters: [
        { Name: '/x/notion-token', Value: 'ntn' },
        { Name: '/x/admin-key', Value: LONG },
      ],
    });
    expect(await loadSecrets(client, '/x/', ['notion-token'])).toEqual({ 'notion-token': 'ntn' });
  });

  it('asks SSM for nothing when the function needs no secret', async () => {
    expect(await loadSecrets(client, '/meet-up/', [])).toEqual({});
    expect(ssm.calls()).toHaveLength(0);
  });

  it('names the missing parameter when a named secret is absent, empty or nothing is stored', async () => {
    ssm
      .on(GetParametersCommand)
      .resolvesOnce({ Parameters: [{ Name: '/meet-up/notion-token', Value: 'ntn' }], InvalidParameters: ['/meet-up/admin-key'] })
      .resolvesOnce({ Parameters: [{ Name: '/meet-up/notion-token', Value: '' }] })
      .resolvesOnce({});
    await expect(loadSecrets(client, '/meet-up/', ['notion-token', 'admin-key'])).rejects.toThrow(
      'Missing required SSM parameter /meet-up/admin-key',
    );
    await expect(loadSecrets(client, '/meet-up/', ['notion-token'])).rejects.toThrow(/\/meet-up\/notion-token/);
    await expect(loadSecrets(client, '/meet-up/', ['anthropic-api-key'])).rejects.toThrow(
      'Missing required SSM parameter /meet-up/anthropic-api-key',
    );
  });

  it.each(['admin-key', 'origin-secret'] as const)('refuses a %s shorter than 32 characters without revealing it', async (name) => {
    const short = 's3cr3t-'.repeat(4) + 'abc';
    expect(short).toHaveLength(31);
    ssm.on(GetParametersCommand).resolves({ Parameters: [{ Name: `/meet-up/${name}`, Value: short }] });
    const error = (await loadSecrets(client, '/meet-up/', [name]).catch((e: unknown) => e)) as Error;
    expect(error.message).toBe(`SSM parameter /meet-up/${name} must be at least 32 characters long`);
    expect(error.message).not.toContain('s3cr3t');
  });

  it.each(['admin-key', 'origin-secret'] as const)('accepts a %s of exactly 32 characters', async (name) => {
    ssm.on(GetParametersCommand).resolves({ Parameters: [{ Name: `/meet-up/${name}`, Value: LONG }] });
    expect(await loadSecrets(client, '/meet-up/', [name])).toEqual({ [name]: LONG });
  });

  it('puts no length requirement on the other secrets', async () => {
    ssm.on(GetParametersCommand).resolves({
      Parameters: [
        { Name: '/meet-up/notion-token', Value: 'n' },
        { Name: '/meet-up/anthropic-api-key', Value: 'a' },
      ],
    });
    expect(await loadSecrets(client, '/meet-up/', ['notion-token', 'anthropic-api-key'])).toEqual({
      'notion-token': 'n',
      'anthropic-api-key': 'a',
    });
  });
});

describe('parseSecretNames', () => {
  it('reads a comma-separated list, ignoring blanks', () => {
    expect(parseSecretNames('admin-key, notion-token ,origin-secret,,')).toEqual(['admin-key', 'notion-token', 'origin-secret']);
    expect(parseSecretNames('anthropic-api-key')).toEqual(['anthropic-api-key']);
    expect(parseSecretNames('slack-signing-secret,slack-bot-token')).toEqual(['slack-signing-secret', 'slack-bot-token']);
  });

  it.each([undefined, '', ' , '])('reads %j as no secrets', (setting) => {
    expect(parseSecretNames(setting)).toEqual([]);
  });

  it('rejects an unknown name, listing the known ones', () => {
    expect(() => parseSecretNames('admin-key,db-password')).toThrow(
      'Unknown secret "db-password" in SECRET_NAMES (expected: notion-token, admin-key, anthropic-api-key, origin-secret, slack-signing-secret, slack-bot-token, notion-oauth-client-secret, stripe-secret-key, stripe-webhook-secret)',
    );
    expect(SECRET_NAMES).toEqual(['notion-token', 'admin-key', 'anthropic-api-key', 'origin-secret', 'slack-signing-secret', 'slack-bot-token', 'notion-oauth-client-secret', 'stripe-secret-key', 'stripe-webhook-secret']);
  });
});
