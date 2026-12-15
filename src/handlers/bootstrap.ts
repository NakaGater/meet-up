// Stryker disable all: composition root. It only wires the real AWS/Notion/Claude adapters to the app from
// environment variables (no branching logic of its own) and cannot run without AWS; every part it uses is
// tested on its own.
import { ApiGatewayManagementApiClient } from '@aws-sdk/client-apigatewaymanagementapi';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SQSClient } from '@aws-sdk/client-sqs';
import { SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { ApiGatewayBroadcaster, managementEndpoint } from '../adapters/apigw.js';
import { ClaudeSummarizer, createLlmClient } from '../adapters/claude.js';
import {
  DynamoConfigStore,
  DynamoConnectionRepository,
  DynamoMeetingRepository,
  retentionSeconds,
} from '../adapters/dynamo.js';
import { HttpNotionGateway } from '../adapters/notion-http.js';
import { SqsTickScheduler } from '../adapters/sqs.js';
import { loadSecrets } from '../adapters/ssm.js';
import { jsonLogger, memoizeAsync, randomIds, requireEnv, systemClock } from '../adapters/system.js';
import { createApp, type App } from '../app/app.js';
import { defaultConfig, tuningFromEnv } from '../app/config.js';

export const log = jsonLogger((line) => console.log(line));

async function buildApp(env: NodeJS.ProcessEnv): Promise<App> {
  const table = requireEnv(env, 'TABLE_NAME');
  const secrets = await loadSecrets(new SSMClient({}), env.SSM_PREFIX || '/meet-up/');
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
  const llm = createLlmClient({ ...env, ANTHROPIC_API_KEY: secrets.anthropicApiKey });
  return createApp(
    {
      meetings: new DynamoMeetingRepository(doc, table, systemClock, retentionSeconds(env.RETENTION_DAYS)),
      connections: new DynamoConnectionRepository(doc, table, systemClock),
      config: new DynamoConfigStore(doc, table),
      broadcaster: new ApiGatewayBroadcaster(
        new ApiGatewayManagementApiClient({ endpoint: managementEndpoint(requireEnv(env, 'WS_ENDPOINT')) }),
      ),
      scheduler: new SqsTickScheduler(new SQSClient({}), requireEnv(env, 'TICK_QUEUE_URL')),
      notion: new HttpNotionGateway({
        token: secrets.notionToken,
        fetch,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      }),
      summarizer: new ClaudeSummarizer(llm.client, llm.model),
      clock: systemClock,
      ids: randomIds,
      log,
    },
    defaultConfig({
      publicBaseUrl: requireEnv(env, 'PUBLIC_BASE_URL'),
      apiBaseUrl: env.API_BASE_URL || '',
      adminKey: secrets.adminKey,
      // Deploy-time tuning (POLL_INTERVAL_SECONDS, SUMMARIZE_MIN_CHARS, SUMMARIZE_MAX_WAIT_SECONDS).
      ...tuningFromEnv(env, log),
    }),
  );
}

/** The app wired to the real adapters; built once per Lambda container (retried if building fails). */
export const getApp: () => Promise<App> = memoizeAsync(() => buildApp(process.env));
