import { createHmac } from 'node:crypto';
import { ApiGatewayManagementApiClient, DeleteConnectionCommand } from '@aws-sdk/client-apigatewaymanagementapi';
import { DecryptCommand, EncryptCommand, KMSClient } from '@aws-sdk/client-kms';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { GetParametersCommand, SSMClient } from '@aws-sdk/client-ssm';
import { BatchWriteCommand, DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeKms } from '../adapters/kms.test.helper.js';
import { meeting as fixtureMeeting } from '../core/fixture.test.helper.js';
import type { SummarizerInput } from '../core/ports.js';
import type { Meeting } from '../core/types.js';
import { appConfigFromEnv, billingFromEnv, createRuntimeLoader, lazySummarizer, log, notionOAuthFromEnv, summarizerFromEnv } from './bootstrap.js';
import { ADMIN_KEY, ORIGIN_SECRET, httpEvent, sqsEvent, wsEvent } from '../local/lambda-world.test.helper.js';
import { SlackSimulator } from '../local/slack-sim.js';

/** The user of an org whose connection is meant, where a test is not about users. */
const U = 'user-1';

// aws-sdk-client-mock's typings lag behind the installed AWS SDK (its runtime API is compatible),
// so the mock is used through this minimal structural view. The SDK clients are the true boundary:
// everything above them (adapters, application, handlers) is real.
interface Stub {
  resolves(output: unknown): Stub;
  rejects(error: unknown): Stub;
  callsFake(answer: (input: any) => unknown): Stub;
}
interface AwsMock {
  reset(): void;
  on(command: unknown): Stub;
  commandCalls(command: unknown): Array<{ args: [{ input: any }]; thisValue: any }>;
}
const mockAws = mockClient as unknown as (client: unknown) => AwsMock;

const ssm = mockAws(SSMClient);
const dynamo = mockAws(DynamoDBDocumentClient);
const sqs = mockAws(SQSClient);
const gateway = mockAws(ApiGatewayManagementApiClient);
const kms = mockAws(KMSClient);

const NOTION_TOKEN = 'ntn_secret_token';
const SECRETS: Record<string, string> = {
  '/meet-up/admin-key': ADMIN_KEY,
  '/meet-up/origin-secret': ORIGIN_SECRET,
  '/meet-up/notion-token': NOTION_TOKEN,
};

const WIRING = {
  TABLE_NAME: 'meet-up-table',
  TICK_QUEUE_URL: 'https://sqs.example/tick-queue',
  WS_ENDPOINT: 'wss://ws.example/prod',
  PUBLIC_BASE_URL: 'https://board.example',
};

/** SSM answers with the secrets whose full parameter names were asked for. */
function ssmHoldsSecrets(stored: Record<string, string> = SECRETS): void {
  ssm.on(GetParametersCommand).resolves({ Parameters: Object.entries(stored).map(([Name, Value]) => ({ Name, Value })) });
}

/** An empty table: nothing is stored, every write is accepted. */
function dynamoIsEmpty(): void {
  dynamo.on(GetCommand).resolves({});
  dynamo.on(QueryCommand).resolves({ Items: [] });
  for (const command of [PutCommand, UpdateCommand, DeleteCommand, TransactWriteCommand]) dynamo.on(command).resolves({});
}

beforeEach(() => {
  for (const mock of [ssm, dynamo, sqs, gateway, kms]) mock.reset();
  ssmHoldsSecrets();
  dynamoIsEmpty();
  sqs.on(SendMessageCommand).resolves({});
  gateway.on(DeleteConnectionCommand).resolves({});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('createRuntimeLoader', () => {
  it('reads nothing until the first call', () => {
    expect(() => createRuntimeLoader({})).not.toThrow();
  });

  it.each(['TABLE_NAME', 'TICK_QUEUE_URL', 'WS_ENDPOINT', 'PUBLIC_BASE_URL'])('refuses to start without %s, naming it', async (name) => {
    const env = { ...WIRING, [name]: undefined };
    await expect(createRuntimeLoader(env)()).rejects.toThrow(`Missing required environment variable ${name}`);
    await expect(createRuntimeLoader({ ...WIRING, [name]: '' })()).rejects.toThrow(`Missing required environment variable ${name}`);
  });

  it('builds once and shares the runtime, and tries again after a failed start', async () => {
    const env: NodeJS.ProcessEnv = { ...WIRING, TABLE_NAME: '', SECRET_NAMES: 'origin-secret' };
    const load = createRuntimeLoader(env);
    await expect(load()).rejects.toThrow('TABLE_NAME');
    env.TABLE_NAME = 'meet-up-table';
    const runtime = await load();
    // SSM is not asked again, and the first runtime is the one everybody gets.
    ssm.on(GetParametersCommand).rejects(new Error('ssm down'));
    expect(await load()).toBe(runtime);
  });

  it('exposes the origin secret of the function: loaded from SSM, or empty where the function has none', async () => {
    expect((await createRuntimeLoader({ ...WIRING, SECRET_NAMES: 'origin-secret' })()).originSecret).toBe(ORIGIN_SECRET);
    expect((await createRuntimeLoader({ ...WIRING, SECRET_NAMES: 'notion-token' })()).originSecret).toBe('');
    expect((await createRuntimeLoader(WIRING)()).originSecret).toBe('');
  });

  it('reads the secrets under SSM_PREFIX (default /meet-up/) and loads only the ones named', async () => {
    const other = { '/other/origin-secret': `${ORIGIN_SECRET}-other` };
    ssmHoldsSecrets({ ...SECRETS, ...other });
    expect((await createRuntimeLoader({ ...WIRING, SECRET_NAMES: 'origin-secret', SSM_PREFIX: '/other/' })()).originSecret).toBe(`${ORIGIN_SECRET}-other`);
    expect((await createRuntimeLoader({ ...WIRING, SECRET_NAMES: 'origin-secret', SSM_PREFIX: '' })()).originSecret).toBe(ORIGIN_SECRET);
    ssmHoldsSecrets({});
    await expect(createRuntimeLoader({ ...WIRING, SECRET_NAMES: 'origin-secret' })()).rejects.toThrow('Missing required SSM parameter /meet-up/origin-secret');
  });

  it.each([
    ['an unknown secret name', { SECRET_NAMES: 'origin-secret,typo' }, 'Unknown secret "typo"'],
    ['a short origin secret', { SECRET_NAMES: 'origin-secret' }, 'must be at least 32 characters'],
  ])('refuses to start with %s', async (_case, extra, message) => {
    ssmHoldsSecrets({ '/meet-up/origin-secret': 'short' });
    await expect(createRuntimeLoader({ ...WIRING, ...extra })()).rejects.toThrow(message);
  });
});

describe('appConfigFromEnv', () => {
  it('takes the public URL from the environment and the admin key it is given', () => {
    expect(appConfigFromEnv({ PUBLIC_BASE_URL: 'https://b.example' }, 'k'.repeat(32))).toMatchObject({
      publicBaseUrl: 'https://b.example',
      adminKey: 'k'.repeat(32),
      presenceEnabled: true,
      pollIntervalSeconds: 15,
      summarize: { minChars: 600, maxWaitSeconds: 60 },
    });
    expect(() => appConfigFromEnv({}, '')).toThrow('Missing required environment variable PUBLIC_BASE_URL');
  });

  it('leaves Slack off unless it is given the signing secret, and takes the workspace and the app from the environment', () => {
    const env = { PUBLIC_BASE_URL: 'https://b' };
    expect(appConfigFromEnv(env, '')).toMatchObject({ slackSigningSecret: '', slackTeamId: '', slackAppId: '' });
    expect(appConfigFromEnv({ ...env, SLACK_TEAM_ID: 'T012ABCDE', SLACK_APP_ID: 'A0XYZ9' }, '', undefined, 'signing-secret')).toMatchObject({
      slackSigningSecret: 'signing-secret',
      slackTeamId: 'T012ABCDE',
      slackAppId: 'A0XYZ9',
    });
  });

  it("takes the deployment's own Notion workspace from the environment, as a dashed lower-case id, and has none for anything else", () => {
    const workspace = (value: string | undefined) => appConfigFromEnv({ PUBLIC_BASE_URL: 'https://b', NOTION_WORKSPACE_ID: value }, '').notionWorkspaceId;
    expect(workspace('AAAAAAAA00004000800000000000000A')).toBe('aaaaaaaa-0000-4000-8000-00000000000a');
    expect(workspace('aaaaaaaa-0000-4000-8000-00000000000a')).toBe('aaaaaaaa-0000-4000-8000-00000000000a');
    expect([workspace(undefined), workspace(''), workspace('acme')]).toEqual(['', '', '']);
  });

  it('takes the cap on live boards per org from the environment (default 10)', () => {
    const cap = (value: string | undefined) => appConfigFromEnv({ PUBLIC_BASE_URL: 'https://b', MAX_LIVE_MEETINGS_PER_ORG: value }, '', { warn: () => undefined }).maxLiveMeetingsPerOrg;
    expect([cap(undefined), cap('3'), cap('1000'), cap('0'), cap('1001')]).toEqual([10, 3, 1000, 10, 10]);
  });

  it('takes the system-wide cap on metered AI hours per month from the environment (default: none)', () => {
    const cap = (value: string | undefined) => appConfigFromEnv({ PUBLIC_BASE_URL: 'https://b', MONTHLY_AI_HOURS_CAP: value }, '', { warn: () => undefined }).monthlyAiHoursCap;
    expect([cap(undefined), cap('300'), cap('0'), cap('x')]).toEqual([0, 300, 0, 0]);
  });

  it('switches presence off only by the word false', () => {
    const presence = (value: string | undefined) => appConfigFromEnv({ PUBLIC_BASE_URL: 'https://b', PRESENCE_ENABLED: value }, '').presenceEnabled;
    expect([presence('false'), presence('true'), presence(''), presence(undefined), presence('FALSE'), presence('0')]).toEqual([false, true, true, true, true, true]);
  });

  it('switches the results written to Notion pages off only by the word false', () => {
    const results = (value: string | undefined) => appConfigFromEnv({ PUBLIC_BASE_URL: 'https://b', NOTION_RESULTS_ENABLED: value }, '').notionResultsEnabled;
    expect([results('false'), results('true'), results(''), results(undefined), results('FALSE'), results('0')]).toEqual([false, true, true, true, true, true]);
  });

  it('switches the board embedded in Notion pages on only by the word true', () => {
    const embed = (value: string | undefined) => appConfigFromEnv({ PUBLIC_BASE_URL: 'https://b', NOTION_EMBED_ENABLED: value }, '').notionEmbedEnabled;
    expect([embed('true'), embed('false'), embed(''), embed(undefined), embed('TRUE'), embed('1')]).toEqual([true, false, false, false, false, false]);
  });

  it('applies the deploy-time tuning and warns about values it ignores', () => {
    const warnings: unknown[] = [];
    const config = appConfigFromEnv(
      { PUBLIC_BASE_URL: 'https://b', POLL_INTERVAL_SECONDS: '30', SUMMARIZE_MIN_CHARS: '100', SUMMARIZE_MAX_WAIT_SECONDS: 'soon' },
      '',
      { warn: (_message, data) => warnings.push(data) },
    );
    expect(config).toMatchObject({ pollIntervalSeconds: 30, summarize: { minChars: 100, maxWaitSeconds: 60 } });
    expect(warnings).toMatchObject([{ name: 'SUMMARIZE_MAX_WAIT_SECONDS', value: 'soon' }]);
  });

  it('logs its warnings through the function logger by default', () => {
    const lines: string[] = [];
    const original = console.log;
    console.log = (line: string) => void lines.push(line);
    try {
      appConfigFromEnv({ PUBLIC_BASE_URL: 'https://b', POLL_INTERVAL_SECONDS: '1' }, '');
    } finally {
      console.log = original;
    }
    expect(lines.map((line) => JSON.parse(line))).toMatchObject([{ level: 'warn', name: 'POLL_INTERVAL_SECONDS', value: '1' }]);
  });
});

describe('notionOAuthFromEnv', () => {
  const CLIENT_ID = '43ad872b-0000-4000-8000-000000000001';
  const CLIENT_SECRET = 'secret_CLIENT-SECRET-do-not-leak';

  it('is there only when the client id and the client secret both are', () => {
    const fetcher = vi.fn();
    expect(notionOAuthFromEnv({}, {}, fetcher)).toBeUndefined();
    expect(notionOAuthFromEnv({ NOTION_OAUTH_CLIENT_ID: CLIENT_ID }, {}, fetcher)).toBeUndefined();
    expect(notionOAuthFromEnv({ NOTION_OAUTH_CLIENT_ID: CLIENT_ID }, { 'notion-oauth-client-secret': '' }, fetcher)).toBeUndefined();
    expect(notionOAuthFromEnv({}, { 'notion-oauth-client-secret': CLIENT_SECRET }, fetcher)).toBeUndefined();
    expect(notionOAuthFromEnv({ NOTION_OAUTH_CLIENT_ID: '' }, { 'notion-oauth-client-secret': CLIENT_SECRET }, fetcher)).toBeUndefined();
    expect(notionOAuthFromEnv({ NOTION_OAUTH_CLIENT_ID: CLIENT_ID }, { 'notion-oauth-client-secret': CLIENT_SECRET }, fetcher)).toBeDefined();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("sends the browser to Notion with the client id, and exchanges a code at Notion with the id and the secret", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ access_token: 'ntn_x', workspace_id: 'aaaaaaaa-0000-4000-8000-00000000000a', owner: { type: 'user', user: { id: 'cccccccc-0000-4000-8000-00000000000c' } } }), { status: 200 }));
    const client = notionOAuthFromEnv({ NOTION_OAUTH_CLIENT_ID: CLIENT_ID }, { 'notion-oauth-client-secret': CLIENT_SECRET }, fetcher as unknown as typeof fetch);
    const url = new URL(client?.authorizeUrl('https://b/oauth/notion/callback', 'the-state') as string);
    expect(`${url.origin}${url.pathname}`).toBe('https://api.notion.com/v1/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(url.toString()).not.toContain(CLIENT_SECRET);
    expect(await client?.exchangeCode('the-code', 'https://b/oauth/notion/callback')).toEqual({ accessToken: 'ntn_x', workspaceId: 'aaaaaaaa-0000-4000-8000-00000000000a', userId: 'cccccccc-0000-4000-8000-00000000000c' });
    const [target, init] = fetcher.mock.calls[0] as unknown as [string, { headers: Record<string, string> }];
    expect(target).toBe('https://api.notion.com/v1/oauth/token');
    expect(init.headers.authorization).toBe(`Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`);
  });

  it('uses the global fetch unless it is given another', async () => {
    const fetcher = vi.fn(async () => new Response('{}', { status: 500 }));
    vi.stubGlobal('fetch', fetcher);
    // The default is bound when the function is called... which is why the stub must be in place when the module was loaded: ask through a fresh import.
    vi.resetModules();
    const fresh = await import('./bootstrap.js');
    const client = fresh.notionOAuthFromEnv({ NOTION_OAUTH_CLIENT_ID: CLIENT_ID }, { 'notion-oauth-client-secret': CLIENT_SECRET });
    await expect(client?.exchangeCode('c', 'https://b/cb')).rejects.toMatchObject({ status: 500 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('billingFromEnv', () => {
  const PRICES = { STRIPE_PRICE_PERSONAL: 'price_personal1', STRIPE_PRICE_TEAM: 'price_team1', STRIPE_PRICE_BUSINESS: 'price_business1' };
  const KEYS = { 'stripe-secret-key': 'sk_test_SECRET-KEY-do-not-leak', 'stripe-webhook-secret': 'whsec_SIGNING-SECRET-do-not-leak' };

  it('is off (undefined) while nothing of it is configured', () => {
    expect(billingFromEnv({}, {})).toBeUndefined();
    expect(billingFromEnv({ STRIPE_PRICE_PERSONAL: '', STRIPE_PRICE_TEAM: '', STRIPE_PRICE_BUSINESS: '' }, { 'notion-token': 'x' })).toBeUndefined();
  });

  it('is on with the two secrets and the three prices: the gateway signs with the key, asks Stripe, and knows which price is which plan', async () => {
    const fetcher = vi.fn(async () => Response.json({ id: 'sub_1', customer: 'cus_1', status: 'active', cancel_at_period_end: false, current_period_end: 1_769_904_000, items: { data: [{ price: { id: 'price_team1' } }] } }));
    const gateway = billingFromEnv(PRICES, KEYS, fetcher as unknown as typeof fetch);
    expect(await gateway?.subscription('sub_1')).toMatchObject({ id: 'sub_1', plan: 'team', status: 'active' });
    const [target, init] = fetcher.mock.calls[0] as unknown as [string, { headers: Record<string, string> }];
    expect(target).toBe('https://api.stripe.com/v1/subscriptions/sub_1');
    expect(init.headers.authorization).toBe('Bearer sk_test_SECRET-KEY-do-not-leak');
    // The signing secret is the one webhook requests are checked with.
    const body = '{}';
    const signature = `t=1700000000,v1=${createHmac('sha256', KEYS['stripe-webhook-secret']).update(`1700000000.${body}`).digest('hex')}`;
    expect(gateway?.verify(body, signature, 1_700_000_000_000)).toBe(true);
  });

  it.each([
    ['the secret key', PRICES, { 'stripe-webhook-secret': KEYS['stripe-webhook-secret'] }, 'stripe-secret-key'],
    ['the signing secret', PRICES, { 'stripe-secret-key': KEYS['stripe-secret-key'] }, 'stripe-webhook-secret'],
    ['a price', { ...PRICES, STRIPE_PRICE_TEAM: undefined }, KEYS, 'STRIPE_PRICE_TEAM'],
    ['an empty price', { ...PRICES, STRIPE_PRICE_BUSINESS: '' }, KEYS, 'STRIPE_PRICE_BUSINESS'],
    ['everything but one price', { STRIPE_PRICE_PERSONAL: 'price_personal1' }, {}, 'stripe-secret-key, stripe-webhook-secret, STRIPE_PRICE_TEAM, STRIPE_PRICE_BUSINESS'],
    ['the prices (only the keys are there)', {}, KEYS, 'STRIPE_PRICE_PERSONAL, STRIPE_PRICE_TEAM, STRIPE_PRICE_BUSINESS'],
  ])('refuses to start half configured, without %s: the error names what is missing and no value', (_case, env, secrets, missing) => {
    let message = '';
    try {
      billingFromEnv(env, secrets);
    } catch (error) {
      message = String(error);
    }
    expect(message).toBe(`Error: Billing is configured in part: missing ${missing}`);
    expect(message).not.toContain('do-not-leak');
  });

  it('refuses a price that is no price id (a product id, say), naming the setting', () => {
    expect(() => billingFromEnv({ ...PRICES, STRIPE_PRICE_TEAM: 'prod_team1' }, KEYS)).toThrow('STRIPE_PRICE_TEAM must be a Stripe price id (price_…)');
    expect(() => billingFromEnv({ ...PRICES, STRIPE_PRICE_PERSONAL: 'xprice_1' }, KEYS)).toThrow('STRIPE_PRICE_PERSONAL must be a Stripe price id (price_…)');
  });

  it('a function starts with it, and does not start half configured', async () => {
    ssmHoldsSecrets({ '/meet-up/stripe-secret-key': KEYS['stripe-secret-key'], '/meet-up/stripe-webhook-secret': KEYS['stripe-webhook-secret'] });
    const SECRET_NAMES = 'stripe-secret-key,stripe-webhook-secret';
    await expect(createRuntimeLoader({ ...WIRING, SECRET_NAMES })()).rejects.toThrow('Billing is configured in part: missing STRIPE_PRICE_PERSONAL');
    const { app } = await createRuntimeLoader({ ...WIRING, ...PRICES, SECRET_NAMES })();
    // Billing is on: the webhook is there and refuses what is not signed (off, it would not be there at all).
    await expect(app.handleBillingWebhook('{}', undefined)).rejects.toMatchObject({ code: 'invalid' });
    await expect((await createRuntimeLoader(WIRING)()).app.handleBillingWebhook('{}', undefined)).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('log', () => {
  it('writes one JSON line per entry to the console, where CloudWatch collects it', () => {
    const lines: string[] = [];
    const original = console.log;
    console.log = (line: string) => void lines.push(line);
    try {
      log.error('tick failed', { messageId: 'm1' });
    } finally {
      console.log = original;
    }
    expect(lines.map((line) => JSON.parse(line))).toEqual([{ level: 'error', message: 'tick failed', messageId: 'm1' }]);
  });
});

describe('lazySummarizer', () => {
  const input = { newSegments: [] } as unknown as SummarizerInput;

  it('builds the model client on the first summary, not before, and keeps it', async () => {
    let built = 0;
    const summarizer = lazySummarizer(() => {
      built += 1;
      const client = built;
      return { summarize: async () => ({ ops: [{ op: 'add', kind: 'fact', text: `from client ${client}` }] }) };
    });
    expect(built).toBe(0);
    expect(await summarizer.summarize(input)).toEqual({ ops: [{ op: 'add', kind: 'fact', text: 'from client 1' }] });
    await summarizer.summarize(input);
    expect(built).toBe(1);
  });

  it('reports a client that cannot be built to the caller of the summary, and tries again at the next one', async () => {
    let attempts = 0;
    const summarizer = lazySummarizer(() => {
      attempts += 1;
      if (attempts === 1) throw new Error('no API key');
      return { summarize: async () => ({ ops: [] }) };
    });
    expect(() => summarizer.summarize(input)).toThrow('no API key');
    expect(await summarizer.summarize(input)).toEqual({ ops: [] });
  });
});

describe('summarizerFromEnv', () => {
  const input = {
    meetingTitle: '週次定例',
    summary: '',
    nextUp: '',
    items: [],
    contextSegments: [],
    newSegments: [{ seq: 1, sourceId: 's1', speaker: '田中', text: '金曜にリリースします' }],
    final: false,
  } as SummarizerInput;

  /** The Anthropic API as the SDK sees it: one forced tool call that adds a fact. */
  function anthropicAnswers() {
    const requests: Array<{ apiKey: string | null; model: unknown }> = [];
    vi.stubGlobal('fetch', async (_url: unknown, init: { headers: Headers | Record<string, string>; body: string }) => {
      const headers = new Headers(init.headers);
      requests.push({ apiKey: headers.get('authorization'), model: JSON.parse(init.body).model });
      const board = { summary: '', nextUp: '', ops: [{ op: 'add', id: '', ref: '', kind: 'fact', text: 'ship on Friday', detail: null, status: '', owner: null, due: null, parentId: null, optionMode: 'xor', axis: null, chosen: null, rationale: null, rejectedReason: null, speaker: null, plannedMinutes: null, from: '', to: '', linkType: '', evidence: [1], confidence: 'high', revisited: false, reconsider: null }] };
      return new Response(
        JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'm', stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'tool_use', id: 'tu', name: 'update_board', input: board }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    return requests;
  }

  it('summarizes with the Anthropic key from SSM and the model of the environment, only when a summary is asked for', async () => {
    const requests = anthropicAnswers();
    const summarizer = summarizerFromEnv({ LLM_PROVIDER: 'anthropic', LLM_MODEL: 'claude-test-model' }, { 'anthropic-api-key': 'sk-ant-from-ssm' });
    expect(requests).toEqual([]);
    expect(await summarizer.summarize(input)).toMatchObject({ ops: [{ op: 'add', kind: 'fact', text: 'ship on Friday' }] });
    expect(requests).toEqual([{ apiKey: 'Bearer sk-ant-from-ssm', model: 'claude-test-model' }]);
  });

  it('fails at the first summary, not at start, when the function has no key for the provider', () => {
    const summarizer = summarizerFromEnv({ LLM_PROVIDER: 'anthropic' }, { 'notion-token': 'ntn' });
    expect(() => summarizer.summarize(input)).toThrow('requires an Anthropic API key');
  });
});

/** Notion answers every request with an empty list; returns the Authorization headers it was asked with. */
function notionAnswersEmpty(): unknown[] {
  const authorizations: unknown[] = [];
  vi.stubGlobal('fetch', async (_url: unknown, init: { headers: Record<string, string> }) => {
    authorizations.push(init.headers.authorization ?? init.headers.Authorization);
    return new Response(JSON.stringify({ results: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  return authorizations;
}

describe('the Lambda entry points, from environment variables to the AWS SDK', () => {
  const stub = (env: Record<string, string>): void => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  };

  it('http: refuses requests without the origin secret that SSM holds, and serves the admin API to the admin key from SSM', async () => {
    stub({ ...WIRING, SECRET_NAMES: 'admin-key,notion-token,origin-secret' });
    const { handler } = await import('./http.js');
    const call = async (...args: Parameters<typeof httpEvent>) => (await handler(httpEvent(...args))) as { statusCode: number; body: string };

    expect((await call('GET', '/api/meetings/m1', { direct: true })).statusCode).toBe(403);
    expect((await call('GET', '/api/meetings/m1')).statusCode).toBe(404);
    expect((await call('GET', '/api/admin/setup', { key: 'wrong' })).statusCode).toBe(401);
    expect(JSON.parse((await call('GET', '/api/admin/setup', { key: ADMIN_KEY })).body)).toMatchObject({ webhookPathConfigured: false });
  });

  it('http: a meeting created through the entry point is stored in the table and its first tick queued, and its link uses PUBLIC_BASE_URL', async () => {
    stub({ ...WIRING, SECRET_NAMES: 'admin-key,notion-token,origin-secret' });
    const { handler } = await import('./http.js');
    const created = (await handler(httpEvent('POST', '/api/meetings', { key: ADMIN_KEY, body: '{"title":"Standup"}' }))) as { statusCode: number; body: string };
    expect(created.statusCode).toBe(201);
    const { meetingId, url } = JSON.parse(created.body);
    expect(url).toMatch(new RegExp(`^https://board\\.example/#/m/${meetingId}/`));
    expect(dynamo.commandCalls(TransactWriteCommand).flatMap((call) => call.args[0].input.TransactItems.map((item: any) => item.Put?.TableName))).toContain('meet-up-table');
    const queued = sqs.commandCalls(SendMessageCommand).map((call) => call.args[0].input);
    expect(queued).toMatchObject([{ QueueUrl: WIRING.TICK_QUEUE_URL, MessageBody: JSON.stringify({ meetingId, seq: 0 }) }]);
  });

  describe('http with the public Notion connection', () => {
    const CLIENT_ID = '43ad872b-0000-4000-8000-000000000001';
    const OAUTH_SECRETS = { ...SECRETS, '/meet-up/notion-oauth-client-secret': 'secret_CLIENT-SECRET-do-not-leak' };
    type Answer = { statusCode: number; headers: Record<string, string>; cookies?: string[]; body: string };

    it('starts an install when the client id and the client secret are configured: a redirect to Notion, the state in a cookie API Gateway sets', async () => {
      ssmHoldsSecrets(OAUTH_SECRETS);
      stub({ ...WIRING, NOTION_OAUTH_CLIENT_ID: CLIENT_ID, SECRET_NAMES: 'admin-key,notion-token,origin-secret,notion-oauth-client-secret' });
      const { handler } = await import('./http.js');
      const answer = (await handler(httpEvent('GET', '/oauth/notion/start'))) as Answer;
      expect(answer.statusCode).toBe(302);
      const target = new URL(answer.headers.location as string);
      expect(`${target.origin}${target.pathname}`).toBe('https://api.notion.com/v1/oauth/authorize');
      expect(target.searchParams.get('client_id')).toBe(CLIENT_ID);
      expect(target.searchParams.get('redirect_uri')).toBe('https://board.example/oauth/notion/callback');
      const state = target.searchParams.get('state') as string;
      // 24 random bytes (192 bits), as base64url.
      expect(state).toMatch(/^[A-Za-z0-9_-]{32}$/);
      expect(answer.cookies).toEqual([`__Host-meetup-oauth=${state}; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax`]);
      expect(JSON.stringify(answer)).not.toContain('do-not-leak');
    });

    it.each([
      ['without the client id', { SECRET_NAMES: 'admin-key,notion-token,origin-secret,notion-oauth-client-secret' }],
      ['without the client secret', { NOTION_OAUTH_CLIENT_ID: CLIENT_ID, SECRET_NAMES: 'admin-key,notion-token,origin-secret' }],
    ])('answers 404 %s', async (_case, env) => {
      ssmHoldsSecrets(OAUTH_SECRETS);
      stub({ ...WIRING, ...env });
      const { handler } = await import('./http.js');
      expect(((await handler(httpEvent('GET', '/oauth/notion/start'))) as Answer).statusCode).toBe(404);
      expect(((await handler(httpEvent('GET', '/oauth/notion/callback', { query: { state: 's', code: 'c' } }))) as Answer).statusCode).toBe(404);
    });
  });

  describe('http with Slack huddles on', () => {
    const SIGNING_SECRET = 'slack-signing-secret-from-ssm-0123456789';
    const BOT_TOKEN = 'xoxb-bot-token-from-ssm';
    const SLACK_SECRETS = { ...SECRETS, '/meet-up/slack-signing-secret': SIGNING_SECRET, '/meet-up/slack-bot-token': BOT_TOKEN };
    const ALL = 'admin-key,notion-token,origin-secret,slack-signing-secret,slack-bot-token';
    type Answer = { statusCode: number; body: string };

    /** The workspace the deployment is configured for; the functions reach it through the global `fetch`. */
    function workspace(): SlackSimulator {
      const sim = new SlackSimulator(() => Date.now(), SIGNING_SECRET, BOT_TOKEN);
      vi.stubGlobal('fetch', sim.fetch);
      return sim;
    }
    const ids = (sim: SlackSimulator): Record<string, string> => ({ SLACK_TEAM_ID: sim.teamId, SLACK_APP_ID: sim.appId });
    /** Slack delivers the event of a new huddle, signed, through CloudFront. */
    function huddleEvent(sim: SlackSimulator) {
      const body = JSON.stringify(sim.event(sim.startHuddle()));
      return httpEvent('POST', '/webhooks/slack/events', { body, headers: sim.sign(body) });
    }

    it('takes a signed huddle event: the meeting is stored, its tick queued, and the link posted to slack.com with the bot token from SSM', async () => {
      ssmHoldsSecrets(SLACK_SECRETS);
      const sim = workspace();
      stub({ ...WIRING, ...ids(sim), SECRET_NAMES: ALL });
      const { handler } = await import('./http.js');
      const answer = (await handler(huddleEvent(sim))) as Answer;
      expect([answer.statusCode, JSON.parse(answer.body)]).toEqual([200, { ok: true, result: 'huddle' }]);
      expect(ssm.commandCalls(GetParametersCommand)[0]?.args[0].input.Names).toEqual(ALL.split(',').map((name) => `/meet-up/${name}`));
      expect(sqs.commandCalls(SendMessageCommand)).toHaveLength(1);
      expect(sim.requests.map((request) => [request.url, request.headers.Authorization])).toEqual([['https://slack.com/api/chat.postMessage', `Bearer ${BOT_TOKEN}`]]);
      expect(sim.replies).toMatchObject([{ text: expect.stringContaining('https://board.example/#/m/') }]);
    });

    it('refuses an event signed with any other secret, and one that did not come through CloudFront', async () => {
      ssmHoldsSecrets(SLACK_SECRETS);
      const sim = workspace();
      stub({ ...WIRING, ...ids(sim), SECRET_NAMES: ALL });
      const { handler } = await import('./http.js');
      const stranger = new SlackSimulator(() => Date.now(), 'another-signing-secret-0123456789', BOT_TOKEN);
      expect(((await handler(huddleEvent(stranger))) as Answer).statusCode).toBe(401);
      const body = JSON.stringify(sim.event(sim.startHuddle()));
      expect(((await handler(httpEvent('POST', '/webhooks/slack/events', { body, headers: sim.sign(body), direct: true }))) as Answer).statusCode).toBe(403);
      expect(sim.requests).toEqual([]);
      expect(dynamo.commandCalls(TransactWriteCommand)).toEqual([]);
      expect(sqs.commandCalls(SendMessageCommand)).toEqual([]);
    });

    it.each([
      ['the signing secret', (sim: SlackSimulator) => ({ ...ids(sim), SECRET_NAMES: 'admin-key,notion-token,origin-secret' })],
      ['the workspace id', (sim: SlackSimulator) => ({ SLACK_APP_ID: sim.appId, SECRET_NAMES: ALL })],
      ['the app id', (sim: SlackSimulator) => ({ SLACK_TEAM_ID: sim.teamId, SECRET_NAMES: ALL })],
    ])('is not an endpoint (404) in a deployment without %s', async (_case, env) => {
      ssmHoldsSecrets(SLACK_SECRETS);
      const sim = workspace();
      stub({ ...WIRING, ...env(sim) });
      const { handler } = await import('./http.js');
      expect(((await handler(huddleEvent(sim))) as Answer).statusCode).toBe(404);
      expect(sim.requests).toEqual([]);
      expect(dynamo.commandCalls(TransactWriteCommand)).toEqual([]);
    });

    it('a function without the bot token sends nothing to Slack: the board exists, its link is not posted', async () => {
      ssmHoldsSecrets(SLACK_SECRETS);
      const sim = workspace();
      stub({ ...WIRING, ...ids(sim), SECRET_NAMES: 'origin-secret,slack-signing-secret' });
      const { handler } = await import('./http.js');
      expect(((await handler(huddleEvent(sim))) as Answer).statusCode).toBe(200);
      expect(sim.requests).toEqual([]);
      expect(sqs.commandCalls(SendMessageCommand)).toHaveLength(1);
    });

    it('fails to start when a Slack secret the function names is missing, naming the parameter', async () => {
      const sim = workspace();
      stub({ ...WIRING, ...ids(sim), SECRET_NAMES: ALL });
      const { handler } = await import('./http.js');
      await expect(handler(huddleEvent(sim))).rejects.toThrow('Missing required SSM parameter /meet-up/slack-signing-secret');
    });

    it('never writes a Slack secret or the board link to the log', async () => {
      ssmHoldsSecrets(SLACK_SECRETS);
      const sim = workspace();
      stub({ ...WIRING, ...ids(sim), SECRET_NAMES: ALL });
      const lines: string[] = [];
      const original = console.log;
      console.log = (line: string) => void lines.push(line);
      try {
        const { handler } = await import('./http.js');
        sim.script('chat.postMessage', { status: 500 });
        await handler(huddleEvent(sim));
        await handler(huddleEvent(sim));
        await handler(huddleEvent(new SlackSimulator(() => Date.now(), 'another-signing-secret-0123456789')));
      } finally {
        console.log = original;
      }
      const logged = lines.join('\n');
      expect(lines.length).toBeGreaterThan(0);
      expect(logged).not.toContain(SIGNING_SECRET);
      expect(logged).not.toContain(BOT_TOKEN);
      expect(logged).not.toContain('/m/');
    });
  });

  it('http: a failing start is reported to the caller and retried by the next invocation', async () => {
    stub({ ...WIRING, SECRET_NAMES: 'origin-secret' });
    ssm.on(GetParametersCommand).rejects(new Error('ssm down'));
    const { handler } = await import('./http.js');
    await expect(handler(httpEvent('GET', '/api/meetings/m1'))).rejects.toThrow('ssm down');
    ssmHoldsSecrets();
    expect(((await handler(httpEvent('GET', '/api/meetings/m1'))) as { statusCode: number }).statusCode).toBe(404);
  });

  it('ws: checks the handshake against the origin secret, and closes a bad frame through the management endpoint', async () => {
    stub({ ...WIRING, SECRET_NAMES: 'origin-secret' });
    const { handler } = await import('./ws.js');
    const run = (event: ReturnType<typeof wsEvent>) => handler(event);
    expect(await run(wsEvent('$connect', 'c1', { headers: { 'x-origin-verify': ORIGIN_SECRET } }))).toEqual({ statusCode: 200 });
    expect(await run(wsEvent('$connect', 'c1', { headers: {} }))).toEqual({ statusCode: 403 });

    expect(await run(wsEvent('$default', 'c1', { body: 'x'.repeat(2000) }))).toEqual({ statusCode: 200 });
    const closes = gateway.commandCalls(DeleteConnectionCommand);
    expect(closes.map((call) => call.args[0].input)).toEqual([{ ConnectionId: 'c1' }]);
    expect((await closes[0]?.thisValue.config.endpoint()).hostname).toBe('ws.example');
    expect((await closes[0]?.thisValue.config.endpoint()).protocol).toBe('https:');
  });

  it('tick: a queued tick for a meeting that no longer exists is acknowledged, a malformed one is reported', async () => {
    stub({ ...WIRING, SECRET_NAMES: 'notion-token' });
    const { handler } = await import('./tick.js');
    const result = await handler(sqsEvent('{"meetingId":"gone","seq":0}', 'garbage'));
    expect(result).toEqual({ batchItemFailures: [{ itemIdentifier: 'msg-2' }] });
  });

  it('sweep: asks Notion with the token from SSM and reports what it created', async () => {
    stub({ ...WIRING, SECRET_NAMES: 'notion-token' });
    const authorizations = notionAnswersEmpty();
    const { handler } = await import('./sweep.js');
    expect(await handler()).toEqual({ created: 0 });
    expect(authorizations).toEqual([`Bearer ${NOTION_TOKEN}`]);
  });

  it('a function without a Notion token presents none (the ws function never calls Notion)', async () => {
    stub(WIRING);
    const authorizations = notionAnswersEmpty();
    const { handler } = await import('./sweep.js');
    await handler();
    expect(authorizations).toEqual(['Bearer ']);
  });

  describe("the connections of the orgs: ciphertext rows of the table, under the function's KMS key", () => {
    const KEY_ARN = 'arn:aws:kms:ap-northeast-1:111122223333:key/11111111-2222-3333-4444-555555555555';
    const ACME_NOTION = 'ntn_acme-token-from-the-table';
    const ACME_SLACK = 'xoxb-acme-token-from-the-table';
    const REPLY_TS = '1767225600.000002';
    const row = (meeting: Partial<Meeting>): Record<string, unknown> => ({
      writeCount: 0,
      orgId: 'acme',
      data: { ...fixtureMeeting, orgId: 'acme', connectionUserId: U, status: 'ended', ...meeting },
    });
    const MEETINGS: Record<string, Record<string, unknown>> = {
      'M#acme-notion': row({ id: 'acme-notion', source: { type: 'notion', pageId: 'page', blockId: 'blk' }, calloutBlockIds: ['11111111-2222-4333-8444-555555555555'] }),
      'M#acme-slack': row({ id: 'acme-slack', source: { type: 'slack', teamId: 'T0ACME', channelId: 'C0GENERAL', messageTs: '1767225600.000001' }, calloutBlockIds: [REPLY_TS] }),
    };

    /** The table holds two meetings of org `acme` and whatever is put into it; KMS is the encrypting stand-in. */
    function world() {
      const fake = new FakeKms(KEY_ARN);
      kms.on(EncryptCommand).callsFake((input) => fake.send(new EncryptCommand(input)));
      kms.on(DecryptCommand).callsFake((input) => fake.send(new DecryptCommand(input)));
      const rows = new Map<string, Record<string, unknown>>(Object.entries(MEETINGS).map(([pk, item]) => [`${pk}/META`, item]));
      dynamo.on(PutCommand).callsFake((input) => {
        rows.set(`${input.Item.pk}/${input.Item.sk}`, input.Item);
        return {};
      });
      dynamo.on(GetCommand).callsFake((input) => ({ Item: rows.get(`${input.Key.pk}/${input.Key.sk}`) }));
      dynamo.on(BatchWriteCommand).resolves({});
      const requests: Array<{ url: string; authorization: unknown }> = [];
      vi.stubGlobal('fetch', async (url: unknown, init: { headers: Record<string, string> }) => {
        requests.push({ url: String(url), authorization: init.headers.authorization ?? init.headers.Authorization });
        return new Response(JSON.stringify({ ok: true, results: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      });
      return { fake, rows, requests };
    }
    const SECRET_NAMES = 'admin-key,notion-token,origin-secret';

    it('stores a token as ciphertext made with the key of CONNECTIONS_KMS_ARN, and acts for the org with what KMS decrypts', async () => {
      const w = world();
      const { app } = await createRuntimeLoader({ ...WIRING, SECRET_NAMES, CONNECTIONS_KMS_ARN: KEY_ARN })();
      await app.storeConnection('acme', U, 'notion', ACME_NOTION);
      await app.storeConnection('acme', U, 'slack', ACME_SLACK);
      expect(w.fake.calls).toEqual([
        { operation: 'Encrypt', keyId: KEY_ARN, context: { orgId: 'acme', userId: U, provider: 'notion' } },
        { operation: 'Encrypt', keyId: KEY_ARN, context: { orgId: 'acme', userId: U, provider: 'slack' } },
      ]);
      const stored = w.rows.get(`TOK#acme/notion#${U}`) as { ct: Uint8Array; updatedAt: string };
      expect(stored.ct).toBeInstanceOf(Uint8Array);
      expect(Buffer.from(stored.ct).includes(Buffer.from(ACME_NOTION))).toBe(false);
      expect(Date.parse(stored.updatedAt)).toBeGreaterThan(Date.now() - 60_000);
      expect(dynamo.commandCalls(PutCommand).map((call) => call.args[0].input.TableName)).toEqual(['meet-up-table', 'meet-up-table']);

      await app.deleteMeeting('acme-notion', ADMIN_KEY);
      await app.deleteMeeting('acme-slack', ADMIN_KEY);
      // Each callout is removed with the token of the org; the deployment's own Notion token is never presented.
      expect(w.requests.map((request) => [new URL(request.url).host, request.authorization])).toEqual([
        ['api.notion.com', `Bearer ${ACME_NOTION}`],
        ['slack.com', `Bearer ${ACME_SLACK}`],
      ]);
      expect(w.fake.calls.slice(2)).toEqual([
        { operation: 'Decrypt', keyId: KEY_ARN, context: { orgId: 'acme', userId: U, provider: 'notion' } },
        { operation: 'Decrypt', keyId: KEY_ARN, context: { orgId: 'acme', userId: U, provider: 'slack' } },
      ]);
    });

    it('acts for the default org with the token from SSM, as before, and asks neither KMS nor the table for one', async () => {
      const w = world();
      w.rows.set('M#own/META', { ...row({ id: 'own', orgId: 'default', source: { type: 'notion', pageId: 'page', blockId: 'blk' }, calloutBlockIds: ['11111111-2222-4333-8444-555555555555'] }), orgId: 'default' });
      const { app } = await createRuntimeLoader({ ...WIRING, SECRET_NAMES, CONNECTIONS_KMS_ARN: KEY_ARN })();
      await app.deleteMeeting('own', ADMIN_KEY);
      expect(w.requests.map((request) => request.authorization)).toEqual([`Bearer ${NOTION_TOKEN}`]);
      expect(w.fake.calls).toEqual([]);
      expect(dynamo.commandCalls(GetCommand).map((call) => call.args[0].input.Key.pk).filter((pk: string) => pk.startsWith('TOK#'))).toEqual([]);
    });

    it.each([undefined, ''])('a function without CONNECTIONS_KMS_ARN (%j) has no connection of any org: nothing is sent, stored or asked of KMS', async (keyId) => {
      const w = world();
      // Even with a ciphertext row in the table.
      w.rows.set(`TOK#acme/notion#${U}`, { pk: 'TOK#acme', sk: `notion#${U}`, ct: new Uint8Array([1, 2, 3]) });
      const { app } = await createRuntimeLoader({ ...WIRING, SECRET_NAMES, CONNECTIONS_KMS_ARN: keyId })();
      await expect(app.storeConnection('acme', U, 'slack', ACME_SLACK)).rejects.toMatchObject({ name: 'ConnectionUnreadableError', reason: 'NoKey' });
      await app.deleteMeeting('acme-notion', ADMIN_KEY);
      await app.deleteMeeting('acme-slack', ADMIN_KEY);
      expect(w.requests).toEqual([]);
      expect(kms.commandCalls(EncryptCommand)).toEqual([]);
      expect(kms.commandCalls(DecryptCommand)).toEqual([]);
      expect(w.rows.has('TOK#acme/slack')).toBe(false);
    });
  });

  it('stores documents without their undefined attributes (the DynamoDB document client is configured so)', async () => {
    stub({ ...WIRING, SECRET_NAMES: 'origin-secret' });
    const { handler } = await import('./http.js');
    await handler(httpEvent('GET', '/api/meetings/m1'));
    const client = dynamo.commandCalls(GetCommand)[0]?.thisValue;
    expect(client.config.translateConfig.marshallOptions).toEqual({ removeUndefinedValues: true });
  });
});
