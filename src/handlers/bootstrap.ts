// Stryker disable all: composition root. It only wires the real AWS/Notion/Claude adapters to the app from
// environment variables (no branching logic of its own) and cannot run without AWS; every part it uses is
// tested on its own.
import { ApiGatewayManagementApiClient } from '@aws-sdk/client-apigatewaymanagementapi';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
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
import { HttpNotionGateway } from '../adapters/notion-http.js';
import { SqsTickScheduler } from '../adapters/sqs.js';
import { loadSecrets, parseSecretNames } from '../adapters/ssm.js';
import { jsonLogger, memoizeAsync, randomIds, requireEnv, systemClock } from '../adapters/system.js';
import { createApp, type App } from '../app/app.js';
import { defaultConfig, tuningFromEnv } from '../app/config.js';
import type { Summarizer } from '../core/ports.js';

export const log = jsonLogger((line) => console.log(line));

/**
 * Environment (set per function by the CDK stack):
 *  TABLE_NAME, TICK_QUEUE_URL, WS_ENDPOINT, PUBLIC_BASE_URL   wiring (required)
 *  SSM_PREFIX            prefix of the SecureString parameters (default `/meet-up/`)
 *  SECRET_NAMES          comma-separated secrets THIS function loads (SEC-8): http `admin-key,notion-token,origin-secret`,
 *                        ws `origin-secret`, tick `notion-token[,anthropic-api-key]`, sweep `notion-token`
 *  PRESENCE_ENABLED      `false` turns the relay of cursors/selections off (default on)
 *  RETENTION_DAYS, LLM_PROVIDER, LLM_MODEL, BEDROCK_REGION, POLL_INTERVAL_SECONDS, SUMMARIZE_MIN_CHARS,
 *  SUMMARIZE_MAX_WAIT_SECONDS   as before
 */
interface Runtime {
  app: App;
  /** '' in the functions that are not reachable from outside (tick, sweep). */
  originSecret: string;
}

async function build(env: NodeJS.ProcessEnv): Promise<Runtime> {
  const table = requireEnv(env, 'TABLE_NAME');
  // Only what this function needs; an admin key or origin secret shorter than 32 characters is a startup error.
  const secrets = await loadSecrets(new SSMClient({}), env.SSM_PREFIX || '/meet-up/', parseSecretNames(env.SECRET_NAMES));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
  // The model client is built on first use: only the tick function summarizes (and holds the provider's key).
  let summarizer: Summarizer | undefined;
  const getSummarizer = (): Summarizer => {
    if (!summarizer) {
      // Reads LLM_PROVIDER, LLM_MODEL, LLM_TOOL_CHOICE, LLM_FINAL_MODEL, BEDROCK_REGION.
      summarizer = createClaudeSummarizer({ ...env, ANTHROPIC_API_KEY: secrets['anthropic-api-key'] });
    }
    return summarizer;
  };
  const app = createApp(
    {
      meetings: new DynamoMeetingRepository(doc, table, systemClock, retentionSeconds(env.RETENTION_DAYS)),
      connections: new DynamoConnectionRepository(doc, table, systemClock),
      config: new DynamoConfigStore(doc, table, systemClock),
      broadcaster: new ApiGatewayBroadcaster(
        new ApiGatewayManagementApiClient({ endpoint: managementEndpoint(requireEnv(env, 'WS_ENDPOINT')) }),
      ),
      scheduler: new SqsTickScheduler(new SQSClient({}), requireEnv(env, 'TICK_QUEUE_URL')),
      notion: new HttpNotionGateway({
        // '' in the ws function, which never calls Notion.
        token: secrets['notion-token'] ?? '',
        fetch,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      }),
      summarizer: { summarize: (input) => getSummarizer().summarize(input) },
      clock: systemClock,
      ids: randomIds,
      log,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      random: Math.random,
    },
    defaultConfig({
      publicBaseUrl: requireEnv(env, 'PUBLIC_BASE_URL'),
      // '' (admin endpoints off) in every function but http.
      adminKey: secrets['admin-key'] ?? '',
      presenceEnabled: env.PRESENCE_ENABLED !== 'false',
      // Deploy-time tuning (POLL_INTERVAL_SECONDS, SUMMARIZE_MIN_CHARS, SUMMARIZE_MAX_WAIT_SECONDS).
      ...tuningFromEnv(env, log),
    }),
  );
  return { app, originSecret: secrets['origin-secret'] ?? '' };
}

/** Everything wired to the real adapters; built once per Lambda container (retried if building fails). */
const getRuntime: () => Promise<Runtime> = memoizeAsync(() => build(process.env));

export const getApp = async (): Promise<App> => (await getRuntime()).app;
/** The secret CloudFront presents in `x-origin-verify` ('' where none is loaded: nothing passes the check). */
export const getOriginSecret = async (): Promise<string> => (await getRuntime()).originSecret;
