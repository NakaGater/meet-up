/**
 * Deployment-time configuration, resolved from CDK context (`-c key=value` or cdk.json).
 * Context values given on the command line are always strings, so everything is parsed defensively.
 */
export interface StackConfig {
  /** DynamoDB point-in-time recovery. On by default (SEC-8); billed per GB-month of table size. */
  pointInTimeRecovery: boolean;
  /** Create the EventBridge schedule that runs the sweep Lambda. */
  sweepEnabled: boolean;
  /** Sweep period in minutes (EventBridge minimum is 1). */
  sweepRateMinutes: number;
  llmProvider: string;
  llmModel?: string;
  /** `LLM_TOOL_CHOICE` of the tick function: `forced` (the app default) or `auto` (larger models need it). */
  llmToolChoice?: 'forced' | 'auto';
  /** `LLM_FINAL_MODEL` of the tick function: a separate model for the closing passes of a meeting. */
  llmFinalModel?: string;
  bedrockRegion?: string;
  /** Monthly AWS Budgets limit in USD. The budget is only created when `budgetEmail` is set. */
  budgetUsd: number;
  budgetEmail?: string;
  /**
   * API Gateway throttling (requests/second and burst), one class per kind of route (SEC-6):
   * `http*` = the board API (`/api/*`), `webhook*` = `POST /webhooks/notion/{token}` and, when on, `POST /webhooks/stripe` and
   * `POST /webhooks/slack/events` (each route has its own bucket of that size), `admin*` = `/api/admin/*`.
   * A limit is shared by all callers of the route (API Gateway does not throttle per client).
   * Third audit, I1: for the board API it is therefore only a backstop, sized by what the function's
   * reserved concurrency can serve; what binds a single client is the per-IP WAF limit (see DEFAULT_CONFIG).
   */
  httpRateLimit: number;
  httpBurstLimit: number;
  webhookRateLimit: number;
  webhookBurstLimit: number;
  adminRateLimit: number;
  adminBurstLimit: number;
  /**
   * Security review, M3: the throttle of each of the two sign-in routes (`GET /oauth/notion/start`, `.../callback`),
   * shared by everybody who signs in. Far above what the WAF lets one address send (`wafSigninRateLimit`,
   * whose class these paths are in), so that one address cannot keep the others from signing in.
   */
  oauthRateLimit: number;
  oauthBurstLimit: number;
  /**
   * WebSocket stage throttling (handshakes and messages), shared by every connection of the deployment.
   * Third audit, R1: one connection is held to 3 frames per second by the app (it is closed beyond
   * 30 frames per 10 s), so it can use at most 6 % of the default.
   */
  wsRateLimit: number;
  wsBurstLimit: number;
  /**
   * Reserved concurrency per Lambda (SEC-6): caps what a flood can cost and keeps one function from
   * starving the others. 0 = no reservation (needed in accounts whose concurrency quota is too small).
   */
  httpConcurrency: number;
  wsConcurrency: number;
  tickConcurrency: number;
  sweepConcurrency: number;
  /** Relay of cursors / selections between participants (`PRESENCE_ENABLED`). */
  presenceEnabled: boolean;
  /**
   * Notion meetings: write the results of a meeting (final summary, decisions, open issues, actions) into
   * its Notion page when it ends and when its board is changed afterwards (`NOTION_RESULTS_ENABLED`).
   */
  notionResults: boolean;
  /**
   * Notion meetings: show the board inside the Notion page (ADR-18). OFF unless switched on
   * (`-c notionEmbed=true`). One switch for both halves, which only work together: the app follows the
   * board link with an embed block (`NOTION_EMBED_ENABLED`), and the pages of the site may be framed by
   * `NOTION_FRAME_ANCESTORS` and by nobody else (`frame-ancestors` names them, `X-Frame-Options` is not
   * sent for the site). API, webhook and WebSocket answers are never framable.
   */
  notionEmbed: boolean;
  /**
   * Attach an AWS WAF web ACL to the distribution (second audit, N5: on by default; 12 USD/month plus
   * 0.60 USD per million requests): per-IP rate limits per class of path and two AWS managed rule groups.
   */
  wafEnabled: boolean;
  /**
   * Requests per 5 minutes from one client IP above which WAF blocks that IP, per class of path:
   * `wafRateLimit` = everything not named below (the board API and the site), `wafWebhookRateLimit` =
   * `/webhooks/*`, `wafSigninRateLimit` = `/oauth/*` and `/api/join`, `wafWsRateLimit` = WebSocket handshakes (`/ws`), `wafAdminRateLimit` = `/api/admin/*`.
   */
  wafRateLimit: number;
  wafWebhookRateLimit: number;
  wafSigninRateLimit: number;
  wafWsRateLimit: number;
  wafAdminRateLimit: number;
  /**
   * API Gateway access logs of the HTTP API and the WebSocket stage to CloudWatch Logs, kept 30 days
   * (second audit, N10e). On by default. A line holds time, source IP, route key, status and latency.
   */
  accessLogs: boolean;
  /** Custom domain of the site, with `certificateArn` (an ACM certificate in us-east-1). Both or neither. */
  domainName?: string;
  certificateArn?: string;
  /** E-mail address the CloudWatch alarms notify (through an SNS topic). Unset = alarms without notification. */
  alarmEmail?: string;
  /**
   * Regions the tick function may call Bedrock in. Unset = `bedrockRegion`, else the stack's region.
   * List every destination region when `llmModel` is a cross-region inference profile.
   */
  bedrockRegions?: string[];
  /**
   * Slack huddles as a meeting source. OFF unless both are given (`-c slackTeamId=T… -c slackAppId=A…`):
   * the one Slack workspace (`team_id`) and the one Slack app (`api_app_id`) whose events are acted on.
   * Only then does the stack get the route `POST /webhooks/slack/events`, and only then do the http function
   * (`slack-signing-secret`, `slack-bot-token`) and the tick function (`slack-bot-token`) name and may read
   * the Slack secrets, which must exist as SSM SecureString parameters before the deployment. Neither id
   * is a secret; the secrets never pass through CDK.
   */
  slackTeamId?: string;
  slackAppId?: string;
  /**
   * The public Notion connection (OAuth): customers connect their own Notion workspace. OFF unless
   * `-c notionOAuthClientId=…` (the connection's OAuth client id; not a secret) is given. Only then does the
   * stack get the routes `GET /oauth/notion/start` and `GET /oauth/notion/callback` (and the edge the
   * path `/oauth/*`), and only then does the http function name and may read the secret
   * `notion-oauth-client-secret`, which must exist as an SSM SecureString parameter before the deployment.
   */
  notionOAuthClientId?: string;
  /**
   * Paid subscriptions (Stripe). OFF unless all three are given (`-c stripePricePersonal=price_… -c
   * stripePriceTeam=price_… -c stripePriceBusiness=price_…`): the Stripe Price of each paid plan (ids, not
   * secrets). Only then does the stack get the route `POST /webhooks/stripe`, and only then do the http
   * function and the sweep function (which erases accounts, and with them their Stripe customers) name and
   * may read the secrets `stripe-secret-key` and `stripe-webhook-secret`, which must exist as SSM
   * SecureString parameters before the deployment.
   */
  stripePricePersonal?: string;
  stripePriceTeam?: string;
  stripePriceBusiness?: string;
  /**
   * The Notion workspace of the deployment's own token (`notion-token`), passed to the http function as
   * NOTION_WORKSPACE_ID. Optional, recommended with `notionOAuthClientId`: this workspace cannot be
   * connected through the public connection as well (it would get every board twice, once in each org),
   * and an event about it at the connection's webhook URL is ignored.
   */
  notionWorkspaceId?: string;
  /** Days after which meeting data expires from DynamoDB (TTL). 0 = keep forever. */
  retentionDays: number;
  /**
   * App pacing, passed to the Lambdas as POLL_INTERVAL_SECONDS / SUMMARIZE_MIN_CHARS /
   * SUMMARIZE_MAX_WAIT_SECONDS. Unset = the app's own default (15 s / 600 chars / 60 s).
   */
  pollIntervalSeconds?: number;
  summarizeMinChars?: number;
  summarizeMaxWaitSeconds?: number;
  /**
   * Fourth audit, S7: how many boards of Slack huddles may be live at once, in the whole deployment and in
   * one channel, passed to the Lambdas as MAX_LIVE_HUDDLES / MAX_LIVE_HUDDLES_PER_CHANNEL. A huddle above
   * either gets no board (one log line, no call to Slack). Unset = the app's own default (20 / 3).
   */
  maxLiveHuddles?: number;
  maxLiveHuddlesPerChannel?: number;
  /**
   * How many boards of one org (other than the default org) may be live at once, passed to the Lambdas as
   * MAX_LIVE_MEETINGS_PER_ORG. A meeting above it gets no board for now (one log line). Unset = the app's own default (10).
   */
  maxLiveMeetingsPerOrg?: number;
  /**
   * The operator's pool for the free plan: the most hours of AI time all accounts on the free plan together
   * may use in one calendar month (Asia/Tokyo), passed to the Lambdas as MONTHLY_AI_HOURS_CAP. When it is
   * reached every account on the free plan stops being summarized until the next month and one error line is
   * logged; paid plans neither count nor stop. Unset = no cap; REQUIRED with `notionOAuthClientId` (see `maxSignupsPerDay`).
   */
  monthlyAiHoursCap?: number;
  /**
   * The brake on new accounts: most people who may make an account per day (Asia/Tokyo), passed to the Lambdas
   * as MAX_SIGNUPS_PER_DAY. Unset = no brake. REQUIRED, like `monthlyAiHoursCap`, with `notionOAuthClientId`:
   * a deployment anybody can sign up to has a bound on what strangers can cost (the stack refuses to synthesize otherwise).
   */
  maxSignupsPerDay?: number;
  /** Most live boards of the accounts on the free plan together (a paid plan neither counts nor is refused), passed as MAX_LIVE_ACCOUNT_MEETINGS. Unset = the app's own default (100). */
  maxLiveAccountMeetings?: number;
}

/** Accepted ranges of the pacing settings and huddle caps (the same ones the app enforces; 900 s is the longest SQS delay). */
export const TUNING_RANGES = {
  pollIntervalSeconds: { min: 5, max: 900 },
  summarizeMinChars: { min: 1, max: 3600 },
  summarizeMaxWaitSeconds: { min: 1, max: 3600 },
  maxLiveHuddles: { min: 1, max: 1000 },
  maxLiveHuddlesPerChannel: { min: 1, max: 1000 },
  maxLiveMeetingsPerOrg: { min: 1, max: 1000 },
  monthlyAiHoursCap: { min: 1, max: 1_000_000 },
  maxSignupsPerDay: { min: 1, max: 100_000 },
  maxLiveAccountMeetings: { min: 1, max: 10_000 },
} as const;

/**
 * Third audit, I1 / R1: how the default limits fit together.
 *
 * Board API (`/api/*` except admin, and the site). Before, the shared route throttle (20 req/s) was the
 * tightest limit while WAF let one address send 1,000 requests per 5 minutes (3.3/s): seven addresses,
 * without any key, used the whole throttle up and every meeting got 429. Now the per-IP limit binds:
 *  - `wafRateLimit` 3000 per 5 minutes = 10 req/s on average from one address. An office of 30
 *    participants behind one NAT address, all editing: 30 x (6 requests to open the board + 5 polls +
 *    30 ops in 5 minutes) = about 1,250, a 2.4-fold margin (the old limit of 1,000 would have blocked it).
 *  - `httpRateLimit` 200 req/s (burst 400): what `httpConcurrency` 20 can serve at 100 ms per request
 *    (a snapshot or an op is two to four DynamoDB calls). It only keeps a flood from queueing on the
 *    function; one address at its WAF limit is 5 % of it, and it takes twenty abusive addresses at once,
 *    each soon blocked, to reach it. Raise both together with `httpConcurrency`.
 *  Left open, by the nature of a rate-based rule: WAF needs some seconds to notice an address that
 *  exceeds its limit, and until then that address is held only by the shared throttle.
 *  Unauthenticated probes (404 / 401) cannot be told apart at the edge (WAF does not see the answer), so
 *  they have no rule of their own; they are bounded like every request of their address, and made cheap:
 *  an id that we could not have handed out is refused without any I/O, any other costs one read.
 *
 * WebSocket. Frames on an open socket never pass WAF; the app meters them per connection (30 per 10 s).
 *  - `wsRateLimit` 50 frames/s (burst 100) for the whole deployment: a full meeting (50 connections, one
 *    presence per second each) fits; one connection can use 3/s = 6 % of it.
 *  - `wafWsRateLimit` 100 handshakes per 5 minutes from one address: 30 participants behind one NAT
 *    address can all reconnect three times. It also bounds what an address gets by reconnecting over
 *    and over: 0.33 connections/s x 30 frames = 10 frames/s (20 % of the stage throttle) with a key,
 *    0.33 x 3 frames = 1 frame/s without one.
 */
export const DEFAULT_CONFIG: StackConfig = {
  pointInTimeRecovery: true,
  sweepEnabled: true,
  sweepRateMinutes: 1,
  llmProvider: 'bedrock',
  // Above the idle cost with WAF on (about 14.5 USD/month): a budget that alerts every month says nothing.
  budgetUsd: 25,
  httpRateLimit: 200,
  httpBurstLimit: 400,
  webhookRateLimit: 5,
  webhookBurstLimit: 20,
  adminRateLimit: 1,
  adminBurstLimit: 5,
  // 20 requests/s: 100 times the 0.2 requests/s (60 per 5 minutes) one address is allowed by the WAF.
  oauthRateLimit: 20,
  oauthBurstLimit: 40,
  wsRateLimit: 50,
  wsBurstLimit: 100,
  httpConcurrency: 20,
  wsConcurrency: 20,
  tickConcurrency: 10,
  sweepConcurrency: 1,
  presenceEnabled: true,
  notionResults: true,
  notionEmbed: false,
  wafEnabled: true,
  wafRateLimit: 3000,
  wafWebhookRateLimit: 600,
  // 60 per 5 minutes = one sign-in or join every 5 seconds from one address: a person does it once; a NAT of
  // 10 people signing in together uses about 30 (start + callback each).
  wafSigninRateLimit: 60,
  wafWsRateLimit: 100,
  wafAdminRateLimit: 50,
  accessLogs: true,
  retentionDays: 90,
};

type Lookup = (key: string) => unknown;

function bool(value: unknown, fallback: boolean, key: string): boolean {
  if (value === undefined || value === null || value === '') return fallback;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  throw new Error(`context "${key}" must be true or false, got ${JSON.stringify(value)}`);
}

function positive(value: unknown, fallback: number, key: string): number {
  if (value === undefined || value === null || value === '') return fallback;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`context "${key}" must be a positive number, got ${JSON.stringify(value)}`);
  }
  return n;
}

function nonNegative(value: unknown, fallback: number, key: string): number {
  if (value === undefined || value === null || value === '') return fallback;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`context "${key}" must be a number >= 0, got ${JSON.stringify(value)}`);
  }
  return n;
}

function positiveInt(value: unknown, fallback: number, key: string): number {
  const n = positive(value, fallback, key);
  if (!Number.isInteger(n)) throw new Error(`context "${key}" must be an integer, got ${JSON.stringify(value)}`);
  return n;
}

/** A whole number within the range of a pacing setting, or undefined when the context value is unset. */
function optionalTuning(value: unknown, key: keyof typeof TUNING_RANGES): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const { min, max } = TUNING_RANGES[key];
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`context "${key}" must be a whole number from ${min} to ${max}, got ${JSON.stringify(value)}`);
  }
  return n;
}

function nonNegativeInt(value: unknown, fallback: number, key: string): number {
  const n = nonNegative(value, fallback, key);
  if (!Number.isInteger(n)) throw new Error(`context "${key}" must be an integer, got ${JSON.stringify(value)}`);
  return n;
}

/** A value that ends up in a resource property or an ARN: it must look like what it claims to be. */
function optionalMatching(value: unknown, pattern: RegExp, what: string, key: string): string | undefined {
  const s = optionalString(value);
  if (s !== undefined && !pattern.test(s)) throw new Error(`context "${key}" must be ${what}, got ${JSON.stringify(value)}`);
  return s;
}

const REGION = /^[a-z]{2}(-[a-z]+)+-\d+$/;
const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const CERTIFICATE_ARN = /^arn:aws[a-z-]*:acm:us-east-1:\d{12}:certificate\/[A-Za-z0-9-]+$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** Slack ids as the app accepts them (src/core/slack.ts `SLACK_ID`), with the letter of their kind. */
const SLACK_TEAM_ID = /^T[A-Z0-9]{1,19}$/;
const SLACK_APP_ID = /^A[A-Z0-9]{1,19}$/;

/** A Stripe Price id, as the app accepts it at start-up (src/handlers/bootstrap.ts). */
const STRIPE_PRICE = /^price_[A-Za-z0-9]+$/;

/** A Notion id (OAuth client id, workspace id): a UUID, with or without dashes. */
const NOTION_UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/** Comma-separated regions (or an array from cdk.json). Unset or empty = undefined. */
function regionList(value: unknown, key: string): string[] | undefined {
  const parts = (Array.isArray(value) ? value.map(String) : (optionalString(value) ?? '').split(','))
    .map((part) => part.trim())
    .filter((part) => part !== '');
  if (parts.length === 0) return undefined;
  for (const part of parts) {
    if (!REGION.test(part)) throw new Error(`context "${key}" must be a comma-separated list of AWS regions, got ${JSON.stringify(value)}`);
  }
  return [...new Set(parts)];
}

/** AWS WAF accepts rate limits from 10 to 2,000,000,000 requests per evaluation window. */
function wafRate(value: unknown, fallback: number, key = 'wafRateLimit'): number {
  const n = positiveInt(value, fallback, key);
  if (n < 10 || n > 2_000_000_000) throw new Error(`context "${key}" must be from 10 to 2000000000, got ${JSON.stringify(value)}`);
  return n;
}

/** `forced` or `auto` (what the app accepts as LLM_TOOL_CHOICE); unset = undefined. */
function toolChoice(value: unknown): 'forced' | 'auto' | undefined {
  const s = optionalString(value);
  if (s !== undefined && s !== 'forced' && s !== 'auto') throw new Error(`context "llmToolChoice" must be forced or auto, got ${JSON.stringify(value)}`);
  return s;
}

/** A model id or inference-profile id / ARN: it ends up in an environment variable, so nothing else is let through. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;

function optionalString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const s = String(value).trim();
  return s === '' ? undefined : s;
}

/** Build a StackConfig from a context lookup (e.g. `(k) => app.node.tryGetContext(k)`). */
export function configFromContext(get: Lookup): StackConfig {
  const d = DEFAULT_CONFIG;
  const domainName = optionalMatching(get('domainName'), DOMAIN, 'a lower-case host name', 'domainName');
  const certificateArn = optionalMatching(
    get('certificateArn'),
    CERTIFICATE_ARN,
    'the ARN of an ACM certificate in us-east-1 (CloudFront only takes certificates from there)',
    'certificateArn',
  );
  if ((domainName === undefined) !== (certificateArn === undefined)) {
    throw new Error('context "domainName" and "certificateArn" must be given together');
  }
  const slackTeamId = optionalMatching(get('slackTeamId'), SLACK_TEAM_ID, 'a Slack workspace id (T…)', 'slackTeamId');
  const slackAppId = optionalMatching(get('slackAppId'), SLACK_APP_ID, 'a Slack app id (A…)', 'slackAppId');
  // No half-configured Slack: an events route that would take any workspace, or any app, does not exist.
  if ((slackTeamId === undefined) !== (slackAppId === undefined)) {
    throw new Error('context "slackTeamId" and "slackAppId" must be given together');
  }
  const stripePrice = (key: 'stripePricePersonal' | 'stripePriceTeam' | 'stripePriceBusiness'): string | undefined =>
    optionalMatching(get(key), STRIPE_PRICE, 'a Stripe price id (price_…)', key);
  const stripePrices = {
    stripePricePersonal: stripePrice('stripePricePersonal'),
    stripePriceTeam: stripePrice('stripePriceTeam'),
    stripePriceBusiness: stripePrice('stripePriceBusiness'),
  };
  // No half-configured billing: a plan that is shown with a button but cannot be sold does not exist.
  if (new Set(Object.values(stripePrices).map((price) => price === undefined)).size > 1) {
    throw new Error('context "stripePricePersonal", "stripePriceTeam" and "stripePriceBusiness" must be given together');
  }
  return {
    pointInTimeRecovery: bool(get('pointInTimeRecovery'), d.pointInTimeRecovery, 'pointInTimeRecovery'),
    sweepEnabled: bool(get('sweepEnabled'), d.sweepEnabled, 'sweepEnabled'),
    sweepRateMinutes: positiveInt(get('sweepRateMinutes'), d.sweepRateMinutes, 'sweepRateMinutes'),
    llmProvider: optionalString(get('llmProvider')) ?? d.llmProvider,
    llmModel: optionalString(get('llmModel')),
    llmToolChoice: toolChoice(get('llmToolChoice')),
    llmFinalModel: optionalMatching(get('llmFinalModel'), MODEL_ID, 'a model id', 'llmFinalModel'),
    bedrockRegion: optionalMatching(get('bedrockRegion'), REGION, 'an AWS region', 'bedrockRegion'),
    bedrockRegions: regionList(get('bedrockRegions'), 'bedrockRegions'),
    budgetUsd: positive(get('budgetUsd'), d.budgetUsd, 'budgetUsd'),
    budgetEmail: optionalMatching(get('budgetEmail'), EMAIL, 'an e-mail address', 'budgetEmail'),
    alarmEmail: optionalMatching(get('alarmEmail'), EMAIL, 'an e-mail address', 'alarmEmail'),
    httpRateLimit: positive(get('httpRateLimit'), d.httpRateLimit, 'httpRateLimit'),
    httpBurstLimit: positiveInt(get('httpBurstLimit'), d.httpBurstLimit, 'httpBurstLimit'),
    webhookRateLimit: positive(get('webhookRateLimit'), d.webhookRateLimit, 'webhookRateLimit'),
    webhookBurstLimit: positiveInt(get('webhookBurstLimit'), d.webhookBurstLimit, 'webhookBurstLimit'),
    oauthRateLimit: positive(get('oauthRateLimit'), d.oauthRateLimit, 'oauthRateLimit'),
    oauthBurstLimit: positiveInt(get('oauthBurstLimit'), d.oauthBurstLimit, 'oauthBurstLimit'),
    adminRateLimit: positive(get('adminRateLimit'), d.adminRateLimit, 'adminRateLimit'),
    adminBurstLimit: positiveInt(get('adminBurstLimit'), d.adminBurstLimit, 'adminBurstLimit'),
    wsRateLimit: positive(get('wsRateLimit'), d.wsRateLimit, 'wsRateLimit'),
    wsBurstLimit: positiveInt(get('wsBurstLimit'), d.wsBurstLimit, 'wsBurstLimit'),
    httpConcurrency: nonNegativeInt(get('httpConcurrency'), d.httpConcurrency, 'httpConcurrency'),
    wsConcurrency: nonNegativeInt(get('wsConcurrency'), d.wsConcurrency, 'wsConcurrency'),
    tickConcurrency: nonNegativeInt(get('tickConcurrency'), d.tickConcurrency, 'tickConcurrency'),
    sweepConcurrency: nonNegativeInt(get('sweepConcurrency'), d.sweepConcurrency, 'sweepConcurrency'),
    presenceEnabled: bool(get('presenceEnabled'), d.presenceEnabled, 'presenceEnabled'),
    notionResults: bool(get('notionResults'), d.notionResults, 'notionResults'),
    notionEmbed: bool(get('notionEmbed'), d.notionEmbed, 'notionEmbed'),
    wafEnabled: bool(get('wafEnabled'), d.wafEnabled, 'wafEnabled'),
    wafRateLimit: wafRate(get('wafRateLimit'), d.wafRateLimit),
    wafWebhookRateLimit: wafRate(get('wafWebhookRateLimit'), d.wafWebhookRateLimit, 'wafWebhookRateLimit'),
    wafSigninRateLimit: wafRate(get('wafSigninRateLimit'), d.wafSigninRateLimit, 'wafSigninRateLimit'),
    wafWsRateLimit: wafRate(get('wafWsRateLimit'), d.wafWsRateLimit, 'wafWsRateLimit'),
    wafAdminRateLimit: wafRate(get('wafAdminRateLimit'), d.wafAdminRateLimit, 'wafAdminRateLimit'),
    accessLogs: bool(get('accessLogs'), d.accessLogs, 'accessLogs'),
    domainName,
    certificateArn,
    slackTeamId,
    slackAppId,
    ...stripePrices,
    notionOAuthClientId: optionalMatching(get('notionOAuthClientId'), NOTION_UUID, 'the OAuth client id of a Notion connection (a UUID)', 'notionOAuthClientId'),
    notionWorkspaceId: optionalMatching(get('notionWorkspaceId'), NOTION_UUID, 'a Notion workspace id (a UUID)', 'notionWorkspaceId'),
    retentionDays: nonNegative(get('retentionDays'), d.retentionDays, 'retentionDays'),
    pollIntervalSeconds: optionalTuning(get('pollIntervalSeconds'), 'pollIntervalSeconds'),
    summarizeMinChars: optionalTuning(get('summarizeMinChars'), 'summarizeMinChars'),
    summarizeMaxWaitSeconds: optionalTuning(get('summarizeMaxWaitSeconds'), 'summarizeMaxWaitSeconds'),
    maxLiveHuddles: optionalTuning(get('maxLiveHuddles'), 'maxLiveHuddles'),
    maxLiveHuddlesPerChannel: optionalTuning(get('maxLiveHuddlesPerChannel'), 'maxLiveHuddlesPerChannel'),
    maxLiveMeetingsPerOrg: optionalTuning(get('maxLiveMeetingsPerOrg'), 'maxLiveMeetingsPerOrg'),
    monthlyAiHoursCap: optionalTuning(get('monthlyAiHoursCap'), 'monthlyAiHoursCap'),
    maxSignupsPerDay: optionalTuning(get('maxSignupsPerDay'), 'maxSignupsPerDay'),
    maxLiveAccountMeetings: optionalTuning(get('maxLiveAccountMeetings'), 'maxLiveAccountMeetings'),
  };
}
