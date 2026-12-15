import { GetParametersByPathCommand, type SSMClient } from '@aws-sdk/client-ssm';

export interface Secrets {
  notionToken: string;
  adminKey: string;
  /** Only needed when LLM_PROVIDER=anthropic. */
  anthropicApiKey?: string;
}

/** Loads the SecureString parameters stored under `prefix` (e.g. `/meet-up/`). */
export async function loadSecrets(client: SSMClient, prefix: string): Promise<Secrets> {
  const values = new Map<string, string>();
  let nextToken: string | undefined;
  do {
    const out = await client.send(
      new GetParametersByPathCommand({ Path: prefix, WithDecryption: true, NextToken: nextToken }),
    );
    for (const parameter of out.Parameters ?? []) values.set(String(parameter.Name), String(parameter.Value));
    nextToken = out.NextToken;
  } while (nextToken);

  const required = (name: string): string => {
    const value = values.get(prefix + name);
    if (!value) throw new Error(`Missing required SSM parameter ${prefix}${name}`);
    return value;
  };
  return {
    notionToken: required('notion-token'),
    adminKey: required('admin-key'),
    anthropicApiKey: values.get(`${prefix}anthropic-api-key`),
  };
}
