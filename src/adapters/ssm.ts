import { GetParametersCommand, type SSMClient } from '@aws-sdk/client-ssm';

/** The secrets of the deployment: SecureString parameters `<prefix><name>` (e.g. `/meet-up/admin-key`). */
/**
 * `slack-signing-secret` (the Slack app's signing secret) and `slack-bot-token` (its bot token, `xoxb-…`) exist only
 * in a deployment with Slack huddles turned on; no function names them otherwise.
 */
/**
 * `notion-oauth-client-secret` (the client secret of the public Notion connection) exists only in a deployment that
 * lets customers connect their own workspace; only the http function names it then.
 */
/**
 * `stripe-secret-key` (Stripe's secret or restricted API key) and `stripe-webhook-secret` (the signing secret of the
 * webhook endpoint, `whsec_…`) exist only in a deployment that takes payments; the http and the sweep function name them then.
 */
export const SECRET_NAMES = [
  'notion-token',
  'admin-key',
  'anthropic-api-key',
  'origin-secret',
  'slack-signing-secret',
  'slack-bot-token',
  'notion-oauth-client-secret',
  'stripe-secret-key',
  'stripe-webhook-secret',
] as const;
export type SecretName = (typeof SECRET_NAMES)[number];
export type Secrets = Partial<Record<SecretName, string>>;

/**
 * Shortest accepted value of the secrets that are compared against what a caller presents
 * (SEC-4, SEC-6): shorter ones could be guessed. `openssl rand -hex 32` gives 64 characters.
 */
export const MIN_SECRET_LENGTH = 32;
const MIN_LENGTH: Partial<Record<SecretName, number>> = {
  'admin-key': MIN_SECRET_LENGTH,
  'origin-secret': MIN_SECRET_LENGTH,
};

const isSecretName = (name: string): name is SecretName => (SECRET_NAMES as readonly string[]).includes(name);

/**
 * The secrets a function needs, from its `SECRET_NAMES` setting: names separated by commas
 * (the deployment gives every function its own list, matching what its role may read; SEC-8).
 * Unset or empty = none. An unknown name is a deployment error.
 */
export function parseSecretNames(setting: string | undefined): SecretName[] {
  const names = (setting ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
  return names.map((name) => {
    if (!isSecretName(name)) throw new Error(`Unknown secret "${name}" in SECRET_NAMES (expected: ${SECRET_NAMES.join(', ')})`);
    return name;
  });
}

/**
 * Loads exactly the named secrets (and nothing else) from the parameters under `prefix`.
 * Every named secret is required: a missing or empty one, or an admin key / origin secret
 * shorter than 32 characters, fails with an error that names the parameter and never its value.
 */
export async function loadSecrets(client: SSMClient, prefix: string, names: readonly SecretName[]): Promise<Secrets> {
  if (names.length === 0) return {};
  const out = await client.send(new GetParametersCommand({ Names: names.map((name) => prefix + name), WithDecryption: true }));
  const stored = new Map(out.Parameters?.map((parameter) => [parameter.Name, parameter.Value]));
  const secrets: Secrets = {};
  for (const name of names) {
    const value = stored.get(prefix + name);
    if (!value) throw new Error(`Missing required SSM parameter ${prefix}${name}`);
    const min = MIN_LENGTH[name] ?? 0;
    if (value.length < min) throw new Error(`SSM parameter ${prefix}${name} must be at least ${min} characters long`);
    secrets[name] = value;
  }
  return secrets;
}
