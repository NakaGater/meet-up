import { GetParametersByPathCommand, SSMClient } from '@aws-sdk/client-ssm';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { loadSecrets } from './ssm.js';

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

describe('loadSecrets', () => {
  it('loads the decrypted secrets found under the prefix, following pagination', async () => {
    ssm
      .on(GetParametersByPathCommand)
      .resolvesOnce({ Parameters: [{ Name: '/meet-up/notion-token', Value: 'ntn_1' }], NextToken: 'page2' })
      .resolvesOnce({
        Parameters: [
          { Name: '/meet-up/admin-key', Value: 'adm' },
          { Name: '/meet-up/anthropic-api-key', Value: 'sk-ant' },
        ],
      });
    expect(await loadSecrets(client, '/meet-up/')).toEqual({
      notionToken: 'ntn_1',
      adminKey: 'adm',
      anthropicApiKey: 'sk-ant',
    });
    expect(ssm.commandCalls(GetParametersByPathCommand).map((call) => call.args[0].input)).toEqual([
      { Path: '/meet-up/', WithDecryption: true, NextToken: undefined },
      { Path: '/meet-up/', WithDecryption: true, NextToken: 'page2' },
    ]);
  });

  it('treats the Anthropic API key as optional', async () => {
    ssm.on(GetParametersByPathCommand).resolves({
      Parameters: [
        { Name: '/x/notion-token', Value: 'ntn' },
        { Name: '/x/admin-key', Value: 'adm' },
      ],
    });
    expect(await loadSecrets(client, '/x/')).toEqual({ notionToken: 'ntn', adminKey: 'adm', anthropicApiKey: undefined });
  });

  it('names the missing parameter when the Notion token is absent', async () => {
    ssm.on(GetParametersByPathCommand).resolves({ Parameters: [{ Name: '/meet-up/admin-key', Value: 'adm' }] });
    await expect(loadSecrets(client, '/meet-up/')).rejects.toThrow('Missing required SSM parameter /meet-up/notion-token');
  });

  it('names the missing parameter when the admin key is absent or nothing is stored', async () => {
    ssm
      .on(GetParametersByPathCommand)
      .resolvesOnce({ Parameters: [{ Name: '/meet-up/notion-token', Value: 'ntn' }] })
      .resolvesOnce({});
    await expect(loadSecrets(client, '/meet-up/')).rejects.toThrow('Missing required SSM parameter /meet-up/admin-key');
    await expect(loadSecrets(client, '/meet-up/')).rejects.toThrow('Missing required SSM parameter /meet-up/notion-token');
  });

  it('rejects an empty required value', async () => {
    ssm.on(GetParametersByPathCommand).resolves({
      Parameters: [
        { Name: '/meet-up/notion-token', Value: 'ntn' },
        { Name: '/meet-up/admin-key', Value: '' },
      ],
    });
    await expect(loadSecrets(client, '/meet-up/')).rejects.toThrow('/meet-up/admin-key');
  });
});
