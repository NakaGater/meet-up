import { ApiGatewayManagementApiClient } from '@aws-sdk/client-apigatewaymanagementapi';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { KMSClient } from '@aws-sdk/client-kms';
import { SQSClient } from '@aws-sdk/client-sqs';
import { SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { ApiGatewayBroadcaster, managementEndpoint } from '../adapters/apigw.js';
import { createClaudeSummarizer } from '../adapters/claude.js';
import {
  DynamoConfigStore,
  DynamoConnectionRepository,
  DynamoMeetingRepository,
  retentionSeconds,
} from '../adapters/dynamo.js';
import { canonicalNotionId, HttpNotionGateway } from '../adapters/notion-http.js';
import { HttpNotionOAuthClient } from '../adapters/notion-oauth.js';
import { CachedOrgConnections } from '../adapters/org-connections.js';
import { KmsOrgTokenStore, noOrgTokens } from '../adapters/org-tokens.js';
import { HttpSlackGateway } from '../adapters/slack-http.js';
import { SqsTickScheduler } from '../adapters/sqs.js';
import { HttpStripeGateway } from '../adapters/stripe-http.js';
import { loadSecrets, parseSecretNames } from '../adapters/ssm.js';
import type { Secrets } from '../adapters/ssm.js';
import { jsonLogger, memoizeAsync, randomIds, requireEnv, sleep, systemClock } from '../adapters/system.js';
import { createApp, type App } from '../app/app.js';
import { defaultConfig, tuningFromEnv } from '../app/config.js';
import type { AppConfig } from '../app/config.js';
import type { BillingGateway, Logger, NotionGateway, NotionOAuthClient, SlackGateway, Summarizer } from '../core/ports.js';

export const log = jsonLogger((line) => console.log(line));

/**
 * Environment (set per function by the CDK stack):
 *  TABLE_NAME, TICK_QUEUE_URL, WS_ENDPOINT, PUBLIC_BASE_URL   wiring (required)
 *  SSM_PREFIX            prefix of the SecureString parameters (default `/meet-up/`)
 *  SECRET_NAMES          comma-separated secrets THIS function loads (SEC-8): http `admin-key,notion-token,origin-secret`,
 *                        ws `origin-secret`, tick `notion-token[,anthropic-api-key]`, sweep `notion-token`;
 *                        with Slack huddles on, http also `slack-signing-secret,slack-bot-token` and tick `slack-bot-token`
 *  CONNECTIONS_KMS_ARN   ARN of the KMS key of the orgs' connections (http, tick, sweep; unset in ws: no org's connection is readable there)
 *  SLACK_TEAM_ID, SLACK_APP_ID   the one Slack workspace / app whose events are acted on (http; without both the events route answers 404)
 *  NOTION_OAUTH_CLIENT_ID  client id of the public Notion connection (http). Customers can connect a workspace only when it is set
 *                        AND the function was given the secret `notion-oauth-client-secret`; otherwise the install routes answer 404
 *  STRIPE_PRICE_PERSONAL, STRIPE_PRICE_TEAM, STRIPE_PRICE_BUSINESS   the Stripe price of each paid plan (http, sweep). Payments are taken
 *                        only when all three are set AND the function was given the secrets `stripe-secret-key` and
 *                        `stripe-webhook-secret`; none of the five = billing off; a part of them = the function does not start
 *  NOTION_WORKSPACE_ID   the Notion workspace of the deployment's own token (http): it cannot be connected through the public connection as well
 *  MAX_LIVE_MEETINGS_PER_ORG  most live boards of one org other than the default one (default 10)
 *  MONTHLY_AI_HOURS_CAP  the free plan's pool: most metered AI hours of all accounts on the free plan per calendar month (tick, http; unset = none)
 *  MAX_SIGNUPS_PER_DAY   most people who may make a new account per day of Tokyo (http; unset = no brake)
 *  MAX_LIVE_ACCOUNT_MEETINGS  most live boards of the accounts on the free plan together (default 100)
 *  PRESENCE_ENABLED      `false` turns the relay of cursors/selections off (default on)
 *  NOTION_RESULTS_ENABLED  `false` turns writing a meeting's results into its Notion page off (default on)
 *  NOTION_EMBED_ENABLED  `true` adds an embed block showing the board to the link in the Notion page (default off)
 *  RETENTION_DAYS, LLM_PROVIDER, LLM_MODEL, BEDROCK_REGION, POLL_INTERVAL_SECONDS, SUMMARIZE_MIN_CHARS,
 *  SUMMARIZE_MAX_WAIT_SECONDS   as before
 */
export interface Runtime {
  app: App;
  /** '' in the functions that are not reachable from outside (tick, sweep). */
  originSecret: string;
}

/** NOTION_RESULTS_ENABLED (only `false` turns the results written to Notion pages off) and NOTION_EMBED_ENABLED (only `true` turns the embedded board on). */
export function notionSwitchesFromEnv(env: NodeJS.ProcessEnv): Pick<AppConfig, 'notionResultsEnabled' | 'notionEmbedEnabled'> {
  return { notionResultsEnabled: env.NOTION_RESULTS_ENABLED !== 'false', notionEmbedEnabled: env.NOTION_EMBED_ENABLED === 'true' };
}

/**
 * The application's settings from the function's environment: PUBLIC_BASE_URL (required), PRESENCE_ENABLED
 * (`false` turns the relay of cursors off), NOTION_RESULTS_ENABLED (`false` turns the results written to Notion
 * pages off), NOTION_EMBED_ENABLED (only `true` turns the embedded board on) and the deploy-time tuning (POLL_INTERVAL_SECONDS,
 * SUMMARIZE_MIN_CHARS, SUMMARIZE_MAX_WAIT_SECONDS; a bad value is ignored with a warning). `adminKey` is
 * '' (admin endpoints off) in every function but http. `slackSigningSecret` is '' (the Slack events route is
 * off) unless the function was given the secret; SLACK_TEAM_ID / SLACK_APP_ID name the workspace and the app
 * whose events are acted on (the route is off as well while either is missing).
 */
export function appConfigFromEnv(
  env: NodeJS.ProcessEnv,
  adminKey: string,
  logger: Pick<Logger, 'warn'> = log,
  slackSigningSecret = '',
): AppConfig {
  return defaultConfig({
    publicBaseUrl: requireEnv(env, 'PUBLIC_BASE_URL'),
    adminKey,
    slackSigningSecret,
    slackTeamId: env.SLACK_TEAM_ID ?? '',
    slackAppId: env.SLACK_APP_ID ?? '',
    // A value that is not a Notion id names no workspace.
    notionWorkspaceId: canonicalNotionId(env.NOTION_WORKSPACE_ID) ?? '',
    presenceEnabled: env.PRESENCE_ENABLED !== 'false',
    ...notionSwitchesFromEnv(env),
    ...tuningFromEnv(env, logger),
  });
}

/**
 * The public Notion connection of the deployment, or undefined (the install routes are off) unless both
 * halves are there: the client id (NOTION_OAUTH_CLIENT_ID) and the client secret (`notion-oauth-client-secret`).
 */
export function notionOAuthFromEnv(env: NodeJS.ProcessEnv, secrets: Secrets, fetcher: typeof fetch = fetch): NotionOAuthClient | undefined {
  const clientId = env.NOTION_OAUTH_CLIENT_ID;
  const clientSecret = secrets['notion-oauth-client-secret'];
  return clientId && clientSecret ? new HttpNotionOAuthClient({ clientId, clientSecret, fetch: fetcher }) : undefined;
}

const PRICE_SETTINGS = { personal: 'STRIPE_PRICE_PERSONAL', team: 'STRIPE_PRICE_TEAM', business: 'STRIPE_PRICE_BUSINESS' } as const;
const BILLING_SECRETS = ['stripe-secret-key', 'stripe-webhook-secret'] as const;

/**
 * The payment provider of the deployment, or undefined (billing is off) while NOTHING of it is configured:
 * the secrets `stripe-secret-key` and `stripe-webhook-secret`, and one price id per paid plan
 * (STRIPE_PRICE_PERSONAL, STRIPE_PRICE_TEAM, STRIPE_PRICE_BUSINESS). A part of them is a start-up error
 * that names what is missing (never a value): nothing is sold half configured.
 */
export function billingFromEnv(env: NodeJS.ProcessEnv, secrets: Secrets, fetcher: typeof fetch = fetch): BillingGateway | undefined {
  const settings = Object.values(PRICE_SETTINGS);
  const missing = [...BILLING_SECRETS.filter((name) => !secrets[name]), ...settings.filter((name) => !env[name])];
  if (missing.length === BILLING_SECRETS.length + settings.length) return undefined;
  if (missing.length > 0) throw new Error(`Billing is configured in part: missing ${missing.join(', ')}`);
  for (const name of settings) {
    if (!(env[name] as string).startsWith('price_')) throw new Error(`${name} must be a Stripe price id (price_…)`);
  }
  return new HttpStripeGateway({
    secretKey: secrets['stripe-secret-key'] as string,
    webhookSecret: secrets['stripe-webhook-secret'] as string,
    prices: { personal: env.STRIPE_PRICE_PERSONAL as string, team: env.STRIPE_PRICE_TEAM as string, business: env.STRIPE_PRICE_BUSINESS as string },
    fetch: fetcher,
  });
}

/** A summarizer whose model client is created by `create` on the first `summarize`, then kept. */
export function lazySummarizer(create: () => Summarizer): Summarizer {
  let summarizer: Summarizer | undefined;
  return {
    summarize: (input) => {
      summarizer ??= create();
      return summarizer.summarize(input);
    },
  };
}

/**
 * The summarizer of the function. Its model client is built on first use: only the tick function
 * summarizes (and holds the provider's key). Reads LLM_PROVIDER, LLM_MODEL, LLM_TOOL_CHOICE,
 * LLM_FINAL_MODEL, BEDROCK_REGION; the Anthropic key is the `anthropic-api-key` secret (absent for Bedrock).
 */
export function summarizerFromEnv(env: NodeJS.ProcessEnv, secrets: Secrets): Summarizer {
  return lazySummarizer(() => createClaudeSummarizer({ ...env, ANTHROPIC_API_KEY: secrets['anthropic-api-key'] }));
}

export async function build(env: NodeJS.ProcessEnv): Promise<Runtime> {
  const table = requireEnv(env, 'TABLE_NAME');
  // Only what this function needs; an admin key or origin secret shorter than 32 characters is a startup error.
  const secrets = await loadSecrets(new SSMClient({}), env.SSM_PREFIX || '/meet-up/', parseSecretNames(env.SECRET_NAMES));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
  // The orgs' connections: ciphertext rows of the table, under the one key this function was given.
  // A function that calls neither Notion nor Slack (ws) is given none, and then has no connection of any org.
  const orgTokens = env.CONNECTIONS_KMS_ARN ? new KmsOrgTokenStore(doc, table, new KMSClient({}), env.CONNECTIONS_KMS_ARN, systemClock) : noOrgTokens;
  const notionGateway = (token: string): NotionGateway => new HttpNotionGateway({ token, fetch, sleep });
  const slackGateway = (token: string): SlackGateway => new HttpSlackGateway({ token, fetch, sleep });
  const app = createApp(
    {
      meetings: new DynamoMeetingRepository(doc, table, systemClock, retentionSeconds(env.RETENTION_DAYS)),
      connections: new DynamoConnectionRepository(doc, table, systemClock),
      config: new DynamoConfigStore(doc, table, systemClock),
      broadcaster: new ApiGatewayBroadcaster(
        new ApiGatewayManagementApiClient({ endpoint: managementEndpoint(requireEnv(env, 'WS_ENDPOINT')) }),
      ),
      scheduler: new SqsTickScheduler(new SQSClient({}), requireEnv(env, 'TICK_QUEUE_URL')),
      orgTokens,
      orgConnections: new CachedOrgConnections({
        tokens: orgTokens,
        // The default org is this deployment's own workspace: its tokens are the SSM secrets, as before there were orgs.
        defaults: {
          // '' in the ws function, which never calls Notion.
          notion: notionGateway(secrets['notion-token'] ?? ''),
          // '' wherever Slack is off or never called (ws, sweep): the gateway then refuses to send anything.
          slack: slackGateway(secrets['slack-bot-token'] ?? ''),
        },
        // Every other org: a gateway of its own, made from its own token.
        create: { notion: notionGateway, slack: slackGateway },
        clock: systemClock,
      }),
      notionOAuth: notionOAuthFromEnv(env, secrets),
      billing: billingFromEnv(env, secrets),
      summarizer: summarizerFromEnv(env, secrets),
      clock: systemClock,
      ids: randomIds,
      log,
      sleep,
      random: Math.random,
    },
    appConfigFromEnv(env, secrets['admin-key'] ?? '', log, secrets['slack-signing-secret'] ?? ''),
  );
  return { app, originSecret: secrets['origin-secret'] ?? '' };
}

/** Everything wired to the real adapters from `env`; built on first use, once (retried if building fails). */
export const createRuntimeLoader = (env: NodeJS.ProcessEnv): (() => Promise<Runtime>) => memoizeAsync(() => build(env));

/** The Lambda container's runtime: built once per container from its environment. */
const getRuntime = createRuntimeLoader(process.env);

export const getApp = async (): Promise<App> => (await getRuntime()).app;
/** The secret CloudFront presents in `x-origin-verify` ('' where none is loaded: nothing passes the check). */
export const getOriginSecret = async (): Promise<string> => (await getRuntime()).originSecret;
