import * as path from 'node:path';
import {
  Aws,
  CfnOutput,
  CfnParameter,
  Duration,
  RemovalPolicy,
  Stack,
  type StackProps,
  aws_apigateway as apigateway,
  aws_apigatewayv2 as apigwv2,
  aws_apigatewayv2_integrations as integrations,
  aws_budgets as budgets,
  aws_certificatemanager as acm,
  aws_cloudfront as cloudfront,
  aws_cloudfront_origins as origins,
  aws_cloudwatch as cloudwatch,
  aws_cloudwatch_actions as cloudwatchActions,
  aws_dynamodb as dynamodb,
  aws_events as events,
  aws_events_targets as targets,
  aws_iam as iam,
  aws_kms as kms,
  aws_lambda as lambda,
  aws_lambda_event_sources as eventSources,
  aws_lambda_nodejs as nodejs,
  aws_logs as logs,
  aws_s3 as s3,
  aws_s3_deployment as s3deploy,
  aws_sns as sns,
  aws_sns_subscriptions as subscriptions,
  aws_sqs as sqs,
} from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import { DEFAULT_CONFIG, type StackConfig } from './config.js';

export const SSM_PREFIX = '/meet-up/';
export const WS_STAGE_NAME = 'prod';
/** Path of the WebSocket endpoint on the site origin (the SPA connects to `wss://<site>/ws`). */
export const WS_PATH = '/ws';
/** Header CloudFront adds to every origin request; the http and ws Lambdas refuse requests without it (src/handlers/http.ts). */
export const ORIGIN_HEADER = 'x-origin-verify';
/** Log line the http Lambda writes for an admin request answered 401/403 (src/handlers/http.ts `ADMIN_REFUSED`). */
export const ADMIN_REFUSED_MESSAGE = 'admin request refused';

/**
 * Operator alarms from the application's own log lines (`log.error` / `log.warn`, written as JSON with a `message`
 * field). Each entry is the START of the line (the filters match `<prefix>*`, so the structured fields and a later
 * rewording of the tail do not matter). `source` names where the text lives in src/: the infra test reads that file
 * and fails when the text is no longer there, so a renamed log line cannot silently kill an alarm.
 */
export const OPERATOR_LOG_LINES = {
  signupBrake: { source: 'src/app/accounts/lifecycle.ts', prefixes: ['the limit of new accounts per day is reached'] },
  aiPool: { source: 'src/app/metering.ts', prefixes: ['the monthly pool of AI time of the free plan is used up'] },
  liveBoardCap: { source: 'src/app/sources/notion.ts', prefixes: ['too many live boards of the accounts on the free plan'] },
  eraseFailed: {
    source: 'src/app/accounts/lifecycle.ts',
    prefixes: ['erasing an account failed', 'removing the tokens of an erased account failed'],
  },
  eraseLeftoverFailed: { source: 'src/app/meetings/sweep.ts', prefixes: ['removing what is left of a deleted account failed'] },
  billingRefund: { source: 'src/app/billing.ts', prefixes: ['a subscription was paid for and cancelled at once'] },
} as const;
/** The functions whose logs are searched for those lines (the websocket function writes none of them). */
export const OPERATOR_LOG_FUNCTIONS = ['http', 'tick', 'sweep'] as const;

/**
 * API Gateway access-log lines (second audit, N10e): time, source IP, route key, status, latency in ms.
 * Deliberately WITHOUT `$context.path` and any query string: the webhook path contains a secret. (A
 * WebSocket API has no `responseLatency`; the time its integration took is what there is.)
 */
export const ACCESS_LOG_FORMAT = {
  http: JSON.stringify({
    time: '$context.requestTime',
    ip: '$context.identity.sourceIp',
    routeKey: '$context.routeKey',
    status: '$context.status',
    latencyMs: '$context.responseLatency',
  }),
  ws: JSON.stringify({
    time: '$context.requestTime',
    ip: '$context.identity.sourceIp',
    routeKey: '$context.routeKey',
    status: '$context.status',
    latencyMs: '$context.integrationLatency',
  }),
} as const;

/** Content-Security-Policy of every response (SEC-6). The SPA loads nothing from other origins and uses no inline code. */
export const CONTENT_SECURITY_POLICY =
  "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; " +
  "frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
/**
 * ADR-18: the origins whose pages may show the board in a frame when the stack is deployed with
 * `notionEmbed`: the Notion web app. (The desktop app is believed to load the same origin; that, and
 * whether Notion frames an embed directly, is to be confirmed on real Notion before the switch is used.)
 */
export const NOTION_FRAME_ANCESTORS: readonly string[] = ['https://www.notion.so'];
/** The Content-Security-Policy of the site's pages when exactly `ancestors` may frame them (ADR-18). */
export const framableContentSecurityPolicy = (ancestors: readonly string[]): string =>
  CONTENT_SECURITY_POLICY.replace("frame-ancestors 'none'", `frame-ancestors ${ancestors.join(' ')}`);
/** The board needs no device or browser feature beyond the defaults (the clipboard-write of "copy link" is not policy-controlled). */
export const PERMISSIONS_POLICY =
  'accelerometer=(), autoplay=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), magnetometer=(), ' +
  'microphone=(), midi=(), payment=(), usb=(), browsing-topics=()';

export interface MeetUpStackProps extends StackProps {
  /** Directory holding `http.ts`, `ws.ts`, `tick.ts`, `sweep.ts` (each exporting `handler`). */
  readonly handlersDir: string;
  /**
   * Root that esbuild bundles from. Must contain `package-lock.json` and (transitively) the
   * handlers plus their node_modules. For the real app this is the repository root.
   */
  readonly projectRoot: string;
  /** Built SPA directory (the output of `node scripts/build-web.mjs`, i.e. `dist/web`). */
  readonly webDistDir: string;
  readonly config?: Partial<StackConfig>;
  /** ARN of a WAF web ACL with scope CLOUDFRONT (it lives in us-east-1; see `MeetUpWafStack`). */
  readonly webAclArn?: string;
}

export type FunctionName = 'http' | 'ws' | 'tick' | 'sweep';

const FUNCTION_SPECS: Record<FunctionName, { memoryMb: number; timeoutSeconds: number; description: string }> = {
  http: { memoryMb: 256, timeoutSeconds: 15, description: 'meet-up REST API + Notion webhook' },
  ws: { memoryMb: 256, timeoutSeconds: 10, description: 'meet-up WebSocket handshake, auth and presence relay' },
  // Must cover the slowest tick: one Claude call may take 2 x 60 s (client timeout, one retry), plus Notion.
  tick: { memoryMb: 512, timeoutSeconds: 180, description: 'meet-up per-meeting poll + summarize tick' },
  sweep: { memoryMb: 256, timeoutSeconds: 30, description: 'meet-up periodic sweep: Notion detection + tick chain repair' },
};

/**
 * The secrets each function loads (its `SECRET_NAMES`) and may read (its SSM policy): nothing more (SEC-8).
 * `anthropic-api-key` is added to tick when the Anthropic API is the provider; with Slack huddles on,
 * `slack-signing-secret` and `slack-bot-token` to http and `slack-bot-token` to tick; with the public Notion
 * connection on, `notion-oauth-client-secret` to http (the only function that exchanges a code); with paid
 * subscriptions on, `stripe-secret-key` and `stripe-webhook-secret` to http and sweep.
 */
const FUNCTION_SECRETS: Record<FunctionName, string[]> = {
  http: ['admin-key', 'notion-token', 'origin-secret'],
  ws: ['origin-secret'],
  tick: ['notion-token'],
  sweep: ['notion-token'],
};

/**
 * The connections of the orgs (their Notion and Slack access tokens) are rows of the table that hold only
 * ciphertext made by ONE customer-managed KMS key, with the encryption context `{ orgId, userId, provider }`
 * (src/adapters/org-tokens.ts). Which providers' tokens each function may DECRYPT: exactly those of the
 * workspaces it calls. ws calls neither and gets no access to the key at all (nor its ARN). `slack` is
 * added to http and tick when Slack huddles are on (the two functions that call Slack), and only then.
 */
export const CONNECTION_DECRYPT_PROVIDERS: Record<FunctionName, string[]> = {
  http: ['notion'],
  ws: [],
  tick: ['notion'],
  sweep: ['notion'],
};
/** The install routes of the public Notion connection (src/app/config.ts), and the path the edge sends to the API for them. */
export const OAUTH_ROUTES = ['/oauth/notion/start', '/oauth/notion/callback'];
export const OAUTH_PATH = '/oauth/*';
/**
 * Security review, L4: the pages of the site that are never shown in a frame, also with `notionEmbed`
 * (every page but the board document and `SELF_FRAMED_PAGES`): the account screen, where a sign-in ends, the legal pages and the landing page.
 */
export const UNFRAMED_PAGES = ['/account.html', '/connected.html', '/connect-failed.html', '/terms.html', '/privacy.html', '/tokushoho.html', '/welcome.html', '/welcome.en.html'];
/**
 * The one page that is shown in a frame by the site itself, and by no other origin: the demo of the landing
 * page (welcome.html and welcome.en.html show demo.html in an iframe). It holds no account and no meeting: the board in it runs
 * on a meeting scripted in the page.
 */
export const SELF_FRAMED_PAGES = ['/demo.html'];
export const SLACK_CONNECTION_FUNCTIONS: FunctionName[] = ['http', 'tick'];
/** A token is stored (encrypted) only where a connection is made: the http function. */
export const CONNECTION_ENCRYPT_FUNCTIONS: FunctionName[] = ['http'];
/**
 * With the public Notion connection on, the http function also stores the refresh token Notion may hand out
 * with an access token, as a token of its own kind. No function may decrypt it: nothing uses it yet.
 */
export const OAUTH_ENCRYPT_ONLY_PROVIDERS = ['notion-refresh'];
/** The keys of the encryption context, as the adapter sends them. */
export const CONNECTION_CONTEXT_KEYS = ['orgId', 'userId', 'provider'];

/** Item-level DynamoDB actions the adapters use. No Scan, no table administration. */
const TABLE_RW_ACTIONS = [
  'dynamodb:GetItem',
  'dynamodb:BatchGetItem',
  'dynamodb:Query',
  'dynamodb:PutItem',
  'dynamodb:UpdateItem',
  'dynamodb:DeleteItem',
  'dynamodb:BatchWriteItem',
  'dynamodb:ConditionCheckItem',
];

export class MeetUpStack extends Stack {
  constructor(scope: Construct, id: string, props: MeetUpStackProps) {
    super(scope, id, props);
    const config: StackConfig = { ...DEFAULT_CONFIG, ...props.config };

    // ---------------------------------------------------------------- data
    const table = new dynamodb.Table(this, 'Table', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: config.pointInTimeRecovery },
      // The table cannot be deleted (console, CLI or a stack change) until this is switched off by hand.
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // ---------------------------------------------------------------- key of the orgs' connections
    // One symmetric key for every org's tokens; the encryption context keeps the orgs apart. Rotated yearly
    // (old ciphertexts stay readable: KMS keeps the earlier key material). Kept when the stack is deleted:
    // without it the ciphertext rows of the (equally retained) table could never be read again.
    const connectionsKey = new kms.Key(this, 'ConnectionsKey', {
      description: "meet-up: encrypts the access tokens of the orgs' connections",
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // ---------------------------------------------------------------- queue
    const tickTimeout = Duration.seconds(FUNCTION_SPECS.tick.timeoutSeconds);
    const tickDlq = new sqs.Queue(this, 'TickDlq', {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
    });
    const tickQueue = new sqs.Queue(this, 'TickQueue', {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      // Must exceed the tick Lambda timeout so a running tick is never redelivered, and must exceed the
      // app's tick lease (tickLeaseSeconds, 150 s) with a margin: a redelivery that arrives while the
      // lease of the crashed attempt still runs is dropped as a duplicate, which would end the chain.
      // Kept close to the timeout (rather than the usual 6x) so a crashed tick resumes after ~3.5 min.
      visibilityTimeout: tickTimeout.plus(Duration.seconds(30)),
      retentionPeriod: Duration.days(1),
      deadLetterQueue: { queue: tickDlq, maxReceiveCount: 3 },
    });

    // ---------------------------------------------------------------- origin secret (SEC-6)
    // CloudFront presents this value to both APIs in `x-origin-verify`; the Lambdas compare it with the
    // SSM SecureString `<prefix>origin-secret`. It is a NoEcho stack parameter because a CloudFront header
    // value must be a plain string at deploy time, and this keeps it out of the synthesized template,
    // cdk.out, git and the CloudFormation console/API (see README "Origin secret" for the alternatives).
    const originSecret = new CfnParameter(this, 'OriginSecret', {
      type: 'String',
      noEcho: true,
      minLength: 32,
      maxLength: 128,
      allowedPattern: '^[A-Za-z0-9_-]+$',
      constraintDescription: 'must be 32-128 characters of A-Z a-z 0-9 _ -',
      description: `Same value as the SSM SecureString ${SSM_PREFIX}origin-secret (deploy with --parameters OriginSecret=...).`,
    });
    const originHeaders = { [ORIGIN_HEADER]: originSecret.valueAsString };

    // ---------------------------------------------------------------- APIs (created before the
    // Lambdas so their URLs can go into the environment; routes are attached further down)
    const httpApi = new apigwv2.HttpApi(this, 'HttpApi', {
      description: 'meet-up REST API + Notion webhook',
      createDefaultStage: false,
    });
    const httpStage = new apigwv2.HttpStage(this, 'HttpStage', {
      httpApi,
      stageName: '$default',
      autoDeploy: true,
      // The board API class; the webhook and admin classes are set per route further down.
      throttle: { rateLimit: config.httpRateLimit, burstLimit: config.httpBurstLimit },
    });

    const wsApi = new apigwv2.WebSocketApi(this, 'WsApi', {
      description: 'meet-up board push channel',
    });
    const wsHost = `${wsApi.apiId}.execute-api.${Aws.REGION}.${Aws.URL_SUFFIX}`;
    const wsManagementEndpoint = `https://${wsHost}/${WS_STAGE_NAME}`;

    // ---------------------------------------------------------------- web hosting
    const siteBucket = new s3.Bucket(this, 'SiteBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      // Contents are a build artefact, fully reproducible from the repository.
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    // Security headers on every response of every behaviour (SEC-6). No CORS section: everything is same-origin.
    const securityHeadersBehavior: cloudfront.ResponseSecurityHeadersBehavior = {
      contentSecurityPolicy: { contentSecurityPolicy: CONTENT_SECURITY_POLICY, override: true },
      strictTransportSecurity: { accessControlMaxAge: Duration.days(730), includeSubdomains: true, override: true },
      contentTypeOptions: { override: true },
      referrerPolicy: { referrerPolicy: cloudfront.HeadersReferrerPolicy.NO_REFERRER, override: true },
      frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
    };
    const permissionsPolicy = { header: 'Permissions-Policy', value: PERMISSIONS_POLICY, override: true };
    // ADR-18: with the embedded board the board document (and only it: see `pageHeaders`) may be framed, by Notion (and
    // only by it). X-Frame-Options cannot name an origin and DENY would win over the CSP: it is not sent then.
    const { frameOptions: _deny, ...framableBehavior } = securityHeadersBehavior;
    const framableHeadersBehavior: cloudfront.ResponseSecurityHeadersBehavior = {
      ...framableBehavior,
      contentSecurityPolicy: { contentSecurityPolicy: framableContentSecurityPolicy(NOTION_FRAME_ANCESTORS), override: true },
    };
    const siteHeaders = new cloudfront.ResponseHeadersPolicy(this, 'SiteHeaders', {
      comment: 'meet-up: security headers (static site)',
      securityHeadersBehavior: config.notionEmbed ? framableHeadersBehavior : securityHeadersBehavior,
      customHeadersBehavior: { customHeaders: [permissionsPolicy] },
    });
    // L4: only the board document is framed. With the embedded board the other pages get the strict headers back.
    const pageHeaders = config.notionEmbed
      ? new cloudfront.ResponseHeadersPolicy(this, 'PageHeaders', {
          comment: 'meet-up: security headers (pages of the site that are never framed)',
          securityHeadersBehavior,
          customHeadersBehavior: { customHeaders: [permissionsPolicy] },
        })
      : undefined;
    // The demo of the landing page is framed by the landing page: by this origin, by no other, with or without the embedded board.
    const demoHeaders = new cloudfront.ResponseHeadersPolicy(this, 'DemoHeaders', {
      comment: 'meet-up: security headers (the demo of the landing page: framed by the site itself only)',
      securityHeadersBehavior: {
        ...securityHeadersBehavior,
        contentSecurityPolicy: { contentSecurityPolicy: framableContentSecurityPolicy(["'self'"]), override: true },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.SAMEORIGIN, override: true },
      },
      customHeadersBehavior: { customHeaders: [permissionsPolicy] },
    });
    // API answers carry meeting content: additionally never stored by browsers or intermediaries.
    const apiHeaders = new cloudfront.ResponseHeadersPolicy(this, 'ApiHeaders', {
      comment: 'meet-up: security headers + no-store (API, webhook, WebSocket)',
      securityHeadersBehavior,
      customHeadersBehavior: {
        customHeaders: [permissionsPolicy, { header: 'Cache-Control', value: 'no-store', override: true }],
      },
    });

    const apiOrigin = new origins.HttpOrigin(`${httpApi.apiId}.execute-api.${Aws.REGION}.${Aws.URL_SUFFIX}`, {
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
      originSslProtocols: [cloudfront.OriginSslPolicy.TLS_V1_2],
      customHeaders: originHeaders,
    });
    // Same-origin API for the SPA: never cached, every viewer header except Host forwarded
    // (Authorization, X-Notion-Signature, X-Slack-Signature and X-Slack-Request-Timestamp must reach the Lambda untouched).
    const apiBehavior: cloudfront.BehaviorOptions = {
      origin: apiOrigin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      responseHeadersPolicy: apiHeaders,
      compress: true,
    };

    // WebSocket API as a third origin: `wss://<site>/ws` -> `wss://<api>.execute-api.../prod/`.
    // The stage is the origin path; a CloudFront Function maps the viewer path to `/` (an API Gateway
    // WebSocket endpoint has no paths below its stage) and drops any query string (credentials never
    // travel in the URL: authentication is the first message). Only the handshake headers are forwarded.
    const wsOrigin = new origins.HttpOrigin(wsHost, {
      originPath: `/${WS_STAGE_NAME}`,
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
      originSslProtocols: [cloudfront.OriginSslPolicy.TLS_V1_2],
      customHeaders: originHeaders,
      // Longest allowed without a quota increase: an idle WebSocket must not be cut sooner than necessary.
      readTimeout: Duration.seconds(60),
    });
    const wsOriginRequestPolicy = new cloudfront.OriginRequestPolicy(this, 'WsOriginRequestPolicy', {
      comment: 'meet-up: WebSocket handshake headers only (no Host, no cookies, no query string)',
      headerBehavior: cloudfront.OriginRequestHeaderBehavior.allowList(
        'Sec-WebSocket-Key',
        'Sec-WebSocket-Version',
        'Sec-WebSocket-Protocol',
        'Sec-WebSocket-Accept',
        'Sec-WebSocket-Extensions',
      ),
      cookieBehavior: cloudfront.OriginRequestCookieBehavior.none(),
      queryStringBehavior: cloudfront.OriginRequestQueryStringBehavior.none(),
    });
    const wsRewrite = new cloudfront.Function(this, 'WsRewrite', {
      comment: 'meet-up: /ws -> stage root of the WebSocket API, query string dropped',
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(
        "function handler(event) { var request = event.request; request.uri = '/'; request.querystring = {}; return request; }",
      ),
    });
    const wsBehavior: cloudfront.BehaviorOptions = {
      origin: wsOrigin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      originRequestPolicy: wsOriginRequestPolicy,
      responseHeadersPolicy: apiHeaders,
      compress: false,
      functionAssociations: [{ function: wsRewrite, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
    };

    const customDomain =
      config.domainName && config.certificateArn
        ? {
            domainNames: [config.domainName],
            certificate: acm.Certificate.fromCertificateArn(this, 'SiteCertificate', config.certificateArn),
            // Only possible with a custom certificate: the default *.cloudfront.net certificate is fixed at TLSv1.
            minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
          }
        : {};
    const siteBehavior: cloudfront.BehaviorOptions = {
      origin: origins.S3BucketOrigin.withOriginAccessControl(siteBucket),
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
      cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
      responseHeadersPolicy: siteHeaders,
      compress: true,
    };
    const distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: 'meet-up SPA + same-origin API + WebSocket',
      ...customDomain,
      webAclId: props.webAclArn,
      // PriceClass_100 has no Asian edge locations (NA + Europe + Israel only), so Japanese viewers
      // would be served from the US. PriceClass_200 is the cheapest class with Japanese edges.
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      defaultRootObject: 'index.html',
      // No custom error responses on purpose: they are distribution-wide and would rewrite the
      // API's own 403/404 JSON answers into index.html. The SPA uses hash routing (/#/m/...),
      // so it never needs a path fallback.
      defaultBehavior: siteBehavior,
      additionalBehaviors: {
        // L4: with the embedded board, only the board may be framed; the other pages keep the strict headers.
        ...Object.fromEntries(pageHeaders === undefined ? [] : UNFRAMED_PAGES.map((page) => [page, { ...siteBehavior, responseHeadersPolicy: pageHeaders }])),
        ...Object.fromEntries(SELF_FRAMED_PAGES.map((page) => [page, { ...siteBehavior, responseHeadersPolicy: demoHeaders }])),
        '/api/*': apiBehavior,
        '/webhooks/*': apiBehavior,
        // The install of the public Notion connection (only when it is on; otherwise the path is the site's, a 403/404 of the bucket).
        ...(config.notionOAuthClientId !== undefined ? { [OAUTH_PATH]: apiBehavior } : {}),
        [WS_PATH]: wsBehavior,
      },
    });
    const siteHost = config.domainName ?? distribution.distributionDomainName;
    const siteUrl = `https://${siteHost}`;
    const wsUrl = `wss://${siteHost}${WS_PATH}`;

    // ---------------------------------------------------------------- Lambdas
    const environment: Record<string, string> = {
      TABLE_NAME: table.tableName,
      TICK_QUEUE_URL: tickQueue.queueUrl,
      WS_ENDPOINT: wsManagementEndpoint,
      PUBLIC_BASE_URL: siteUrl,
      SSM_PREFIX,
      LLM_PROVIDER: config.llmProvider,
      RETENTION_DAYS: String(config.retentionDays),
      PRESENCE_ENABLED: String(config.presenceEnabled),
      NOTION_RESULTS_ENABLED: String(config.notionResults),
      NOTION_EMBED_ENABLED: String(config.notionEmbed),
      ...(config.llmModel ? { LLM_MODEL: config.llmModel } : {}),
      ...(config.bedrockRegion ? { BEDROCK_REGION: config.bedrockRegion } : {}),
      // App pacing: only set when given, so the app's own defaults stay the single source of truth.
      ...(config.pollIntervalSeconds !== undefined ? { POLL_INTERVAL_SECONDS: String(config.pollIntervalSeconds) } : {}),
      ...(config.summarizeMinChars !== undefined ? { SUMMARIZE_MIN_CHARS: String(config.summarizeMinChars) } : {}),
      ...(config.summarizeMaxWaitSeconds !== undefined
        ? { SUMMARIZE_MAX_WAIT_SECONDS: String(config.summarizeMaxWaitSeconds) }
        : {}),
      // Fourth audit, S7: caps on live boards of Slack huddles, likewise only when given.
      ...(config.maxLiveHuddles !== undefined ? { MAX_LIVE_HUDDLES: String(config.maxLiveHuddles) } : {}),
      ...(config.maxLiveHuddlesPerChannel !== undefined
        ? { MAX_LIVE_HUDDLES_PER_CHANNEL: String(config.maxLiveHuddlesPerChannel) }
        : {}),
      // The cap on live boards of one org, likewise only when given.
      ...(config.maxLiveMeetingsPerOrg !== undefined ? { MAX_LIVE_MEETINGS_PER_ORG: String(config.maxLiveMeetingsPerOrg) } : {}),
      // The system-wide monthly cap on metered AI hours (safety valve), likewise only when given: unset = no cap.
      ...(config.monthlyAiHoursCap !== undefined ? { MONTHLY_AI_HOURS_CAP: String(config.monthlyAiHoursCap) } : {}),
      // The brake on new accounts per day and the cap on live boards of all accounts, likewise.
      ...(config.maxSignupsPerDay !== undefined ? { MAX_SIGNUPS_PER_DAY: String(config.maxSignupsPerDay) } : {}),
      ...(config.maxLiveAccountMeetings !== undefined ? { MAX_LIVE_ACCOUNT_MEETINGS: String(config.maxLiveAccountMeetings) } : {}),
    };

    // How the model is asked: only the tick function calls it.
    const tickEnvironment: Record<string, string> = {
      ...(config.llmToolChoice ? { LLM_TOOL_CHOICE: config.llmToolChoice } : {}),
      ...(config.llmFinalModel ? { LLM_FINAL_MODEL: config.llmFinalModel } : {}),
    };

    // Slack huddles (off by default): on only when the workspace AND the app are named (see StackConfig).
    // Then, and only then, http verifies the events (signing secret) and posts the board link (bot token),
    // and tick reads the huddle (bot token). ws and sweep never get either.
    if ((config.slackTeamId === undefined) !== (config.slackAppId === undefined)) {
      throw new Error('slackTeamId and slackAppId must be given together');
    }
    const slack = config.slackTeamId !== undefined && config.slackAppId !== undefined
      ? { teamId: config.slackTeamId, appId: config.slackAppId }
      : undefined;
    // The public Notion connection (off by default): on only when its client id is given (see StackConfig).
    const notionOAuth = config.notionOAuthClientId !== undefined;
    // Security review, H2: a deployment anybody can sign up to must bound what strangers can cost the operator.
    if (notionOAuth && (config.monthlyAiHoursCap === undefined || config.maxSignupsPerDay === undefined)) {
      throw new Error('with "notionOAuthClientId" (anybody can sign up) both "monthlyAiHoursCap" and "maxSignupsPerDay" must be given');
    }
    // Paid subscriptions (off by default): on only when the price of every paid plan is given (see StackConfig).
    // Then http (Checkout, the portal, the webhook) and sweep (which erases accounts and their Stripe customers)
    // get the prices and the two secrets: the app refuses to start with a part of them. ws and tick get nothing.
    const stripePrices = [config.stripePricePersonal, config.stripePriceTeam, config.stripePriceBusiness];
    const billing = stripePrices.every((price) => price !== undefined);
    if (!billing && stripePrices.some((price) => price !== undefined)) {
      throw new Error('stripePricePersonal, stripePriceTeam and stripePriceBusiness must be given together');
    }
    const billingSecrets = billing ? ['stripe-secret-key', 'stripe-webhook-secret'] : [];
    const billingEnvironment: Record<string, string> = billing
      ? { STRIPE_PRICE_PERSONAL: config.stripePricePersonal!, STRIPE_PRICE_TEAM: config.stripePriceTeam!, STRIPE_PRICE_BUSINESS: config.stripePriceBusiness! }
      : {};
    const secretNames: Record<FunctionName, string[]> = {
      ...FUNCTION_SECRETS,
      http: [
        ...FUNCTION_SECRETS.http,
        ...(slack ? ['slack-signing-secret', 'slack-bot-token'] : []),
        ...(notionOAuth ? ['notion-oauth-client-secret'] : []),
        ...billingSecrets,
      ],
      tick: [
        ...FUNCTION_SECRETS.tick,
        ...(config.llmProvider === 'anthropic' ? ['anthropic-api-key'] : []),
        ...(slack ? ['slack-bot-token'] : []),
      ],
      sweep: [...FUNCTION_SECRETS.sweep, ...billingSecrets],
    };
    // Whose Slack events count: only the http function receives events. (Ids, not secrets.)
    // Likewise the public Notion connection and the deployment's own workspace: only http installs, and only http routes webhook events.
    const httpEnvironment: Record<string, string> = {
      ...(slack ? { SLACK_TEAM_ID: slack.teamId, SLACK_APP_ID: slack.appId } : {}),
      ...(config.notionOAuthClientId !== undefined ? { NOTION_OAUTH_CLIENT_ID: config.notionOAuthClientId } : {}),
      ...(config.notionWorkspaceId !== undefined ? { NOTION_WORKSPACE_ID: config.notionWorkspaceId } : {}),
      ...billingEnvironment,
    };
    // The key of the orgs' connections is named only to the functions that may use it.
    const connectionsEnvironment = (name: FunctionName): Record<string, string> =>
      CONNECTION_DECRYPT_PROVIDERS[name].length > 0 ? { CONNECTIONS_KMS_ARN: connectionsKey.keyArn } : {};
    const baseEnvironment: Record<FunctionName, Record<string, string>> = { http: httpEnvironment, ws: {}, tick: tickEnvironment, sweep: billingEnvironment };
    const functionEnvironment = Object.fromEntries(
      (Object.keys(baseEnvironment) as FunctionName[]).map((name) => [name, { ...baseEnvironment[name], ...connectionsEnvironment(name) }]),
    ) as Record<FunctionName, Record<string, string>>;
    const reserved: Record<FunctionName, number> = {
      http: config.httpConcurrency,
      ws: config.wsConcurrency,
      tick: config.tickConcurrency,
      sweep: config.sweepConcurrency,
    };
    const logGroups = {} as Record<FunctionName, logs.LogGroup>;

    const makeFunction = (name: FunctionName): nodejs.NodejsFunction => {
      const spec = FUNCTION_SPECS[name];
      const construct = name.charAt(0).toUpperCase() + name.slice(1);
      const logGroup = new logs.LogGroup(this, `${construct}Logs`, {
        retention: logs.RetentionDays.TWO_WEEKS,
        removalPolicy: RemovalPolicy.DESTROY,
      });
      logGroups[name] = logGroup;
      return new nodejs.NodejsFunction(this, `${construct}Fn`, {
        description: spec.description,
        entry: path.join(props.handlersDir, `${name}.ts`),
        handler: 'handler',
        projectRoot: props.projectRoot,
        depsLockFilePath: path.join(props.projectRoot, 'package-lock.json'),
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64,
        memorySize: spec.memoryMb,
        timeout: Duration.seconds(spec.timeoutSeconds),
        logGroup,
        // 0 = no reservation.
        reservedConcurrentExecutions: reserved[name] > 0 ? reserved[name] : undefined,
        environment: { ...environment, ...functionEnvironment[name], SECRET_NAMES: secretNames[name].join(',') },
        bundling: {
          // Bundle everything (including the AWS SDK) so deployed code matches package-lock.json.
          externalModules: [],
          minify: true,
          sourceMap: false,
          target: 'node22',
        },
      });
    };
    const httpFn = makeFunction('http');
    const wsFn = makeFunction('ws');
    const tickFn = makeFunction('tick');
    const sweepFn = makeFunction('sweep');
    const allFns = [httpFn, wsFn, tickFn, sweepFn];

    // ---------------------------------------------------------------- IAM (least privilege)
    const functions: Record<FunctionName, nodejs.NodejsFunction> = { http: httpFn, ws: wsFn, tick: tickFn, sweep: sweepFn };
    for (const [name, fn] of Object.entries(functions) as Array<[FunctionName, nodejs.NodejsFunction]>) {
      table.grant(fn, ...TABLE_RW_ACTIONS);
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'ReadOwnSecrets',
          // Exactly the parameters this function loads, by name; no listing by path.
          actions: ['ssm:GetParameters'],
          resources: secretNames[name].map((secret) =>
            this.formatArn({ service: 'ssm', resource: 'parameter', resourceName: `${SSM_PREFIX.replace(/^\/|\/$/g, '')}/${secret}` }),
          ),
        }),
      );
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'DecryptSecureStringsViaSsm',
          actions: ['kms:Decrypt'],
          resources: [this.formatArn({ service: 'kms', resource: 'key', resourceName: '*' })],
          // Only the AWS-managed aws/ssm key, and only when SSM makes the call on our behalf.
          conditions: {
            StringEquals: { 'kms:ViaService': `ssm.${Aws.REGION}.${Aws.URL_SUFFIX}` },
            'ForAnyValue:StringEquals': { 'kms:ResourceAliases': 'alias/aws/ssm' },
          },
        }),
      );
    }
    // The orgs' connections: only with the full context `{ orgId, userId, provider }` and no other key in it,
    // and only for the providers the function calls. (IAM cannot tie `orgId` or `userId` to a caller: every
    // function acts for every org. What it does enforce: a ciphertext is only ever used as the token of the
    // org, user and provider it names.)
    const connectionContext = (providers: string[]): Record<string, Record<string, unknown>> => ({
      StringEquals: { 'kms:EncryptionContext:provider': providers },
      Null: { 'kms:EncryptionContext:orgId': 'false', 'kms:EncryptionContext:userId': 'false' },
      'ForAllValues:StringEquals': { 'kms:EncryptionContextKeys': CONNECTION_CONTEXT_KEYS },
    });
    for (const [name, fn] of Object.entries(functions) as Array<[FunctionName, nodejs.NodejsFunction]>) {
      const providers = [...CONNECTION_DECRYPT_PROVIDERS[name], ...(slack && SLACK_CONNECTION_FUNCTIONS.includes(name) ? ['slack'] : [])];
      if (providers.length === 0) continue;
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'DecryptOrgConnections',
          actions: ['kms:Decrypt'],
          resources: [connectionsKey.keyArn],
          conditions: connectionContext(providers),
        }),
      );
      if (!CONNECTION_ENCRYPT_FUNCTIONS.includes(name)) continue;
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'EncryptOrgConnections',
          actions: ['kms:Encrypt'],
          resources: [connectionsKey.keyArn],
          conditions: connectionContext([...providers, ...(notionOAuth ? OAUTH_ENCRYPT_ONLY_PROVIDERS : [])]),
        }),
      );
    }
    for (const fn of [httpFn, tickFn, sweepFn]) tickQueue.grantSendMessages(fn);
    // Board patches (http, tick), auth answers and presence relay (ws), dropping connections (http: key rotation, deletion).
    for (const fn of [httpFn, wsFn, tickFn]) {
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'PushToBoardConnections',
          actions: ['execute-api:ManageConnections'],
          resources: [
            this.formatArn({
              service: 'execute-api',
              resource: wsApi.apiId,
              resourceName: `${WS_STAGE_NAME}/*/@connections/*`,
            }),
          ],
        }),
      );
    }
    // Claude via Bedrock: tick only (the http Lambda never calls the model: ending a meeting only
    // wakes the tick chain), only when Bedrock is the provider, and only in the configured region(s)
    // of this account (SEC-8). Foundation models are AWS-owned resources (no account in their ARN);
    // inference profiles belong to this account. Both Bedrock endpoints are covered (bedrock-runtime
    // InvokeModel and the Messages-API "bedrock-mantle" endpoint).
    if (config.llmProvider === 'bedrock') {
      const regions = config.bedrockRegions ?? [config.bedrockRegion ?? this.region];
      const foundationModels = regions.map((region) => `arn:${Aws.PARTITION}:bedrock:${region}::foundation-model/anthropic.*`);
      tickFn.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'InvokeClaudeOnBedrock',
          actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
          resources: [
            ...foundationModels,
            ...regions.map((region) => `arn:${Aws.PARTITION}:bedrock:${region}:${Aws.ACCOUNT_ID}:inference-profile/*anthropic.*`),
          ],
        }),
      );
      tickFn.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'InvokeClaudeOnBedrockMantle',
          actions: ['bedrock-mantle:CreateInference'],
          resources: [
            ...foundationModels,
            // The resource form of this endpoint could not be checked against a live account (README "UNVERIFIED"):
            // both the AWS-owned and the account-owned spelling are allowed, in the configured region(s) only.
            ...regions.flatMap((region) => [
              `arn:${Aws.PARTITION}:bedrock-mantle:${region}::*anthropic.*`,
              `arn:${Aws.PARTITION}:bedrock-mantle:${region}:${Aws.ACCOUNT_ID}:*anthropic.*`,
            ]),
          ],
        }),
      );
    }

    // ---------------------------------------------------------------- routes
    // Three throttling classes on the HTTP API (SEC-6): the board API (stage default), the webhook and
    // the admin endpoints (stricter, per route). `/api/admin/{proxy+}` is the more specific route, so
    // admin requests never fall into the general class.
    const httpIntegration = new integrations.HttpLambdaIntegration('HttpIntegration', httpFn);
    const ADMIN_ROUTE = '/api/admin/{proxy+}';
    // Second audit, N4: the last path segment is the secret of the webhook URL (made by `POST
    // /api/admin/webhook-arm`). Any other path below /webhooks has no route: API Gateway answers 404 itself.
    const WEBHOOK_ROUTE = '/webhooks/notion/{token}';
    // Slack Events API (only with Slack huddles on; without the route API Gateway answers 404 itself). The
    // path holds no secret: every request is signed, and the function refuses what is not (before any work).
    // It is throttled like the Notion webhook, with a bucket of its own: one cannot starve the other.
    const SLACK_ROUTE = '/webhooks/slack/events';
    // Stripe events (only with paid subscriptions on), signed like Slack's and refused likewise; a bucket of its own.
    const STRIPE_ROUTE = '/webhooks/stripe';
    const webhookRoutes = [WEBHOOK_ROUTE, ...(slack ? [SLACK_ROUTE] : []), ...(billing ? [STRIPE_ROUTE] : [])];
    // The install of the public Notion connection (only when it is on). Anybody may open these two pages:
    // each has a bucket of its own (`oauthRateLimit`), far above what the WAF lets one address send.
    const oauthRoutes = notionOAuth ? OAUTH_ROUTES : [];
    const classRoutes = [
      ...httpApi.addRoutes({ path: ADMIN_ROUTE, methods: [apigwv2.HttpMethod.ANY], integration: httpIntegration }),
      ...webhookRoutes.flatMap((route) => httpApi.addRoutes({ path: route, methods: [apigwv2.HttpMethod.POST], integration: httpIntegration })),
      ...oauthRoutes.flatMap((route) => httpApi.addRoutes({ path: route, methods: [apigwv2.HttpMethod.GET], integration: httpIntegration })),
    ];
    httpApi.addRoutes({ path: '/api/{proxy+}', methods: [apigwv2.HttpMethod.ANY], integration: httpIntegration });
    const cfnHttpStage = httpStage.node.defaultChild as apigwv2.CfnStage;
    cfnHttpStage.routeSettings = {
      [`ANY ${ADMIN_ROUTE}`]: { ThrottlingRateLimit: config.adminRateLimit, ThrottlingBurstLimit: config.adminBurstLimit },
      ...Object.fromEntries(
        webhookRoutes.map((route) => [`POST ${route}`, { ThrottlingRateLimit: config.webhookRateLimit, ThrottlingBurstLimit: config.webhookBurstLimit }]),
      ),
      ...Object.fromEntries(oauthRoutes.map((route) => [`GET ${route}`, { ThrottlingRateLimit: config.oauthRateLimit, ThrottlingBurstLimit: config.oauthBurstLimit }])),
    };
    // Route settings may only name routes that exist.
    for (const route of classRoutes) httpStage.node.addDependency(route);

    wsApi.addRoute('$connect', { integration: new integrations.WebSocketLambdaIntegration('WsConnect', wsFn) });
    wsApi.addRoute('$disconnect', { integration: new integrations.WebSocketLambdaIntegration('WsDisconnect', wsFn) });
    wsApi.addRoute('$default', { integration: new integrations.WebSocketLambdaIntegration('WsDefault', wsFn) });
    const wsStage = new apigwv2.WebSocketStage(this, 'WsStage', {
      webSocketApi: wsApi,
      stageName: WS_STAGE_NAME,
      autoDeploy: true,
      throttle: { rateLimit: config.wsRateLimit, burstLimit: config.wsBurstLimit },
    });

    // ---------------------------------------------------------------- access logs (second audit, N10e)
    // Who called which route when: one JSON line per HTTP request and per WebSocket route invocation.
    // NEVER the path or the query string: the path of a webhook request ends in a secret (N4), and
    // `$context.routeKey` is the route's template (`POST /webhooks/notion/{token}`), not the request's path.
    if (config.accessLogs) {
      const accessLogGroup = (id: string): logs.LogGroup =>
        new logs.LogGroup(this, id, { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY });
      const httpAccessLogs = accessLogGroup('HttpAccessLogs');
      cfnHttpStage.accessLogSettings = { destinationArn: httpAccessLogs.logGroupArn, format: ACCESS_LOG_FORMAT.http };
      const wsAccessLogs = accessLogGroup('WsAccessLogs');
      const cfnWsStage = wsStage.node.defaultChild as apigwv2.CfnStage;
      cfnWsStage.accessLogSettings = { destinationArn: wsAccessLogs.logGroupArn, format: ACCESS_LOG_FORMAT.ws };
      // A WebSocket (like a REST) stage writes its logs with the role named in the REGION-WIDE API Gateway
      // account settings; an HTTP API needs none (it uses vended log delivery). The role and the setting
      // are kept when the stack is deleted: other APIs of the account in this region may rely on them by then.
      const pushLogsRole = new iam.Role(this, 'ApiGatewayPushLogsRole', {
        assumedBy: new iam.ServicePrincipal('apigateway.amazonaws.com'),
        managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonAPIGatewayPushToCloudWatchLogs')],
      });
      pushLogsRole.applyRemovalPolicy(RemovalPolicy.RETAIN);
      const account = new apigateway.CfnAccount(this, 'ApiGatewayAccount', { cloudWatchRoleArn: pushLogsRole.roleArn });
      account.applyRemovalPolicy(RemovalPolicy.RETAIN);
      wsStage.node.addDependency(account);
    }

    // ---------------------------------------------------------------- async triggers
    tickFn.addEventSource(
      new eventSources.SqsEventSource(tickQueue, {
        batchSize: 1,
        reportBatchItemFailures: true,
        // Never hand the function more messages than its reserved concurrency: a throttled delivery counts
        // as a receive and would push healthy ticks towards the DLQ (SQS allows 2 at the least).
        maxConcurrency: config.tickConcurrency >= 2 ? config.tickConcurrency : undefined,
      }),
    );
    if (config.sweepEnabled) {
      new events.Rule(this, 'SweepSchedule', {
        description: 'Periodic sweep (safety net: missed webhooks, dead tick chains)',
        schedule: events.Schedule.rate(Duration.minutes(config.sweepRateMinutes)),
        targets: [new targets.LambdaFunction(sweepFn, { retryAttempts: 0 })],
      });
    }

    // ---------------------------------------------------------------- SPA deployment
    new s3deploy.BucketDeployment(this, 'DeploySite', {
      destinationBucket: siteBucket,
      sources: [
        // The local build writes its own config.json; the deployed one is generated below.
        // Source maps are never deployed (SEC-6), whatever the build emitted.
        s3deploy.Source.asset(props.webDistDir, { exclude: ['config.json', '*.map'] }),
        // Both empty = same origin: the API under /api, the WebSocket at wss://<site>/ws.
        s3deploy.Source.jsonData('config.json', { apiBaseUrl: '', wsUrl: '' }),
      ],
      // Short TTL for everything: safe without content-hashed file names, still absorbs bursts.
      cacheControl: [s3deploy.CacheControl.fromString('public, max-age=300')],
      distribution,
      distributionPaths: ['/*'],
      logGroup: new logs.LogGroup(this, 'DeploySiteLogs', {
        retention: logs.RetentionDays.TWO_WEEKS,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });

    // ---------------------------------------------------------------- alarms (SEC-6)
    // The topic always exists and every alarm notifies it; there is an e-mail subscription only when `alarmEmail`
    // is set (no address in the repository). Encryption: SNS-managed keys cannot be used here (CloudWatch and
    // Budgets could not publish to a topic encrypted with the AWS-managed key, and a customer-managed key costs
    // 1 USD/month), so the topic is protected by its policy: TLS only, and only CloudWatch alarms of this account
    // (grant of SnsAction) and this account's budget publish to it. The messages hold alarm names and texts, no customer data.
    const alarmTopic = new sns.Topic(this, 'AlarmTopic', { enforceSSL: true });
    if (config.alarmEmail) alarmTopic.addSubscription(new subscriptions.EmailSubscription(config.alarmEmail));
    const fiveMinutes = Duration.minutes(5);
    const oneHour = Duration.hours(1);
    interface AlarmOptions {
      threshold?: number;
      evaluationPeriods?: number;
      datapointsToAlarm?: number;
    }
    // Missing data is "not breaching" for all of them: a quiet system sends no data (counts only exist when something
    // happened), and the alarm must go back to OK and not sit in INSUFFICIENT_DATA. No OK notifications: the mail that
    // matters is the one saying something needs a person; the alarm closes by itself.
    const alarm = (id: string, description: string, metric: cloudwatch.IMetric, options: AlarmOptions = {}): cloudwatch.Alarm => {
      const created = new cloudwatch.Alarm(this, id, {
        alarmDescription: description,
        metric,
        threshold: options.threshold ?? 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        evaluationPeriods: options.evaluationPeriods ?? 1,
        datapointsToAlarm: options.datapointsToAlarm,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
      created.addAlarmAction(new cloudwatchActions.SnsAction(alarmTopic));
      return created;
    };
    alarm(
      'TickDlqNotEmptyAlarm',
      'A tick failed three times and was moved to the dead-letter queue.',
      tickDlq.metricApproximateNumberOfMessagesVisible({ period: fiveMinutes, statistic: 'Maximum' }),
    );
    for (const [name, fn] of Object.entries(functions)) {
      alarm(
        `${name.charAt(0).toUpperCase()}${name.slice(1)}ErrorsAlarm`,
        `The ${name} function failed (unhandled error, timeout or out of memory).`,
        fn.metricErrors({ period: fiveMinutes, statistic: 'Sum' }),
      );
    }
    const adminRefused = new logs.MetricFilter(this, 'AdminRefusedFilter', {
      logGroup: logGroups.http,
      filterPattern: logs.FilterPattern.stringValue('$.message', '=', ADMIN_REFUSED_MESSAGE),
      metricNamespace: 'MeetUp',
      metricName: 'AdminRequestsRefused',
      metricValue: '1',
      defaultValue: 0,
    });
    alarm(
      'AdminRefusedAlarm',
      'Five or more admin requests were answered 401/403 within five minutes (wrong or guessed admin key).',
      adminRefused.metric({ period: fiveMinutes, statistic: 'Sum' }),
      { threshold: 5 },
    );
    alarm(
      'ApiClientErrorsAlarm',
      'Many 4xx answers from the HTTP API within five minutes (refused, throttled or malformed requests).',
      httpApi.metricClientError({ period: fiveMinutes, statistic: 'Sum' }),
      { threshold: 200 },
    );

    // Events that need the operator's decision, counted from the application's log lines. One metric per event
    // (5 custom metrics in all), fed by a filter on each of the functions that may write the line. No default value:
    // the metric only has data when the line was written, so a quiet hour is "missing" (not breaching), not a 0 that
    // would bill and store a datapoint every minute.
    const operatorMetric = (metricName: string, lines: { prefixes: readonly string[] }[]): cloudwatch.Metric => {
      const patterns = lines.flatMap((line) => line.prefixes).map((prefix) => logs.FilterPattern.stringValue('$.message', '=', `${prefix}*`));
      for (const name of OPERATOR_LOG_FUNCTIONS) {
        new logs.MetricFilter(this, `${metricName}${name.charAt(0).toUpperCase()}${name.slice(1)}Filter`, {
          logGroup: logGroups[name],
          filterPattern: patterns.length === 1 ? patterns[0]! : logs.FilterPattern.any(...patterns),
          metricNamespace: 'MeetUp',
          metricName,
          metricValue: '1',
        });
      }
      return new cloudwatch.Metric({ namespace: 'MeetUp', metricName, statistic: 'Sum', period: oneHour });
    };
    alarm(
      'SignupLimitReachedAlarm',
      '【要対応】今日の新規アカウントの上限（maxSignupsPerDay）に達しました。上限に達した日は、新しい人はサインアップできません（既存の人は影響なし、日付が変わる 0 時 JST に戻ります）。' +
        '急に人が増えた正常な場合は、cdk deploy -c maxSignupsPerDay=<今より大きい数> で上げてください。不審な大量登録なら上げずに様子を見て、WAF のブロック状況を確認してください。',
      operatorMetric('SignupLimitReached', [OPERATOR_LOG_LINES.signupBrake]),
    );
    alarm(
      'FreeAiPoolExhaustedAlarm',
      '【要対応】無料プランの今月分 AI 時間（monthlyAiHoursCap）を使い切りました。月が替わるまで、無料プランのアカウントでは AI の要約が止まります（有料プランは影響なし）。' +
        '使い切りが想定内なら何もしなくて構いません。続けたい場合は cdk deploy -c monthlyAiHoursCap=<今より大きい時間> で上げてください（費用の上限も増えます）。',
      operatorMetric('FreeAiPoolExhausted', [OPERATOR_LOG_LINES.aiPool]),
    );
    alarm(
      'LiveBoardCapReachedAlarm',
      '【要対応】無料プランのアカウントが同時に持てるライブボードの総数（maxLiveAccountMeetings）に達しています。新しい会議にはボードが作られず待たされます（終わった会議の分が空けば自動で作られます）。' +
        '待ちが続くなら cdk deploy -c maxLiveAccountMeetings=<今より大きい数> で上げてください。上げる前に、1 つの会議が数を占めていないか確認してください。' +
        '3 時間ログが出なければ自動で OK に戻ります。',
      operatorMetric('LiveBoardCapReached', [OPERATOR_LOG_LINES.liveBoardCap]),
      { evaluationPeriods: 3, datapointsToAlarm: 1 },
    );
    const eraseFailed = operatorMetric('AccountEraseFailed', [OPERATOR_LOG_LINES.eraseFailed, OPERATOR_LOG_LINES.eraseLeftoverFailed]);
    alarm(
      'AccountEraseFailedAlarm',
      '【要確認】アカウントの削除（消去）が失敗しました。巡回（sweep）が毎分やり直すので、一時的な失敗なら自然に直ります。次のメール「AccountEraseStillFailingAlarm」が来ない限り、急ぐ必要はありません。' +
        'sweep 関数のログで "erasing an account failed" 等を探し、DynamoDB / KMS / SSM の権限や障害を確認してください。',
      eraseFailed,
    );
    alarm(
      'AccountEraseStillFailingAlarm',
      '【要対応】アカウントの削除が 3 時間続けて失敗しています。お客さまの削除依頼が果たせていない状態です。' +
        'sweep 関数のログ（"erasing an account failed" / "removing what is left of a deleted account failed"、orgId 付き）で原因を調べ、' +
        '直したら次の巡回で自動的に消去されます。管理 API（GET /api/admin/…）でそのアカウントの状態も確認できます。',
      eraseFailed,
      { evaluationPeriods: 3, datapointsToAlarm: 3 },
    );
    alarm(
      'BillingRefundNeededAlarm',
      '【要対応】支払いを受けたサブスクリプションを、このシステムがすぐに解約しました（同じアカウントの 2 つ目の申し込み、削除を予約したあとの支払い、削除・参加で手放したアカウントへの支払い）。お客さまには請求が残っています。' +
        'http / sweep 関数のログで "a subscription was paid for and cancelled at once" を探し（orgId 付き）、決済サービスのダッシュボードで、その顧客（metadata の account が orgId）の支払いを返金してください。自動では返金されません。',
      operatorMetric('BillingRefundNeeded', [OPERATOR_LOG_LINES.billingRefund]),
    );

    // Platform health. Thresholds are counts over 5 minutes and need 2 of 3 periods to breach, so a single burst does not mail.
    const sustained = { evaluationPeriods: 3, datapointsToAlarm: 2 };
    alarm(
      'HttpThrottledAlarm',
      '【要確認】http 関数の同時実行が上限（httpConcurrency）に達し、リクエストが拒否されています（5 分間に 5 件以上、15 分のうち 2 回）。' +
        '利用が増えているなら cdk deploy -c httpConcurrency=<今より大きい数> を検討してください（AWS アカウントの同時実行クォータの範囲内で）。攻撃なら WAF のブロックも確認してください。',
      functions.http.metricThrottles({ period: fiveMinutes, statistic: 'Sum' }),
      { threshold: 5, ...sustained },
    );
    alarm(
      'ApiServerErrorsAlarm',
      '【要確認】HTTP API が 5 分間に 10 件以上の 5xx を返しています（15 分のうち 2 回）。サーバー側の障害です。' +
        'http 関数のログ（level が error の行）と、http の ErrorsAlarm・DynamoDB のスロットリングの通知を合わせて確認してください。',
      httpApi.metricServerError({ period: fiveMinutes, statistic: 'Sum' }),
      { threshold: 10, ...sustained },
    );
    alarm(
      'DynamoThrottledAlarm',
      '【要確認】DynamoDB が読み書きを絞っています（スロットリング、5 分間に 5 件以上、15 分のうち 2 回）。オンデマンドの急な増加か、特定のキーへの集中が考えられます。' +
        '続くようなら会議の同時数と http / tick 関数のエラーを確認してください。',
      new cloudwatch.MathExpression({
        expression: 'reads + writes',
        usingMetrics: {
          reads: table.metric('ReadThrottleEvents', { period: fiveMinutes, statistic: 'Sum' }),
          writes: table.metric('WriteThrottleEvents', { period: fiveMinutes, statistic: 'Sum' }),
        },
        period: fiveMinutes,
      }),
      { threshold: 5, ...sustained },
    );

    // ---------------------------------------------------------------- cost guard
    // The budget alerts go to the alarm topic too (the one place the operator reads), unless that would mail the same
    // address twice. With only `alarmEmail` set the budget is created and notifies the topic alone.
    if (config.budgetEmail || config.alarmEmail) {
      alarmTopic.addToResourcePolicy(
        new iam.PolicyStatement({
          sid: 'AllowBudgetsToPublish',
          principals: [new iam.ServicePrincipal('budgets.amazonaws.com')],
          actions: ['sns:Publish'],
          resources: [alarmTopic.topicArn],
          conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
        }),
      );
      const subscribers = [
        ...(config.budgetEmail && config.budgetEmail !== config.alarmEmail ? [{ subscriptionType: 'EMAIL', address: config.budgetEmail }] : []),
        ...(config.alarmEmail ? [{ subscriptionType: 'SNS', address: alarmTopic.topicArn }] : []),
      ];
      new budgets.CfnBudget(this, 'MonthlyBudget', {
        budget: {
          budgetType: 'COST',
          timeUnit: 'MONTHLY',
          budgetLimit: { amount: config.budgetUsd, unit: 'USD' },
        },
        notificationsWithSubscribers: [
          {
            notification: {
              notificationType: 'ACTUAL',
              comparisonOperator: 'GREATER_THAN',
              threshold: 80,
              thresholdType: 'PERCENTAGE',
            },
            subscribers,
          },
          {
            notification: {
              notificationType: 'FORECASTED',
              comparisonOperator: 'GREATER_THAN',
              threshold: 100,
              thresholdType: 'PERCENTAGE',
            },
            subscribers,
          },
        ],
      });
    }

    // ---------------------------------------------------------------- outputs
    new CfnOutput(this, 'SiteUrl', { value: siteUrl, description: 'Board SPA, API and WebSocket (one origin)' });
    // No WebhookUrl output any more (second audit, N4): the webhook URL ends in a secret path that only
    // `POST /api/admin/webhook-arm` hands out; a stack output would publish it to everyone who can read the stack.
    new CfnOutput(this, 'WsUrl', { value: wsUrl, description: 'WebSocket endpoint used by the SPA (through CloudFront)' });
    new CfnOutput(this, 'DistributionDomainName', {
      value: distribution.distributionDomainName,
      description: 'CloudFront domain (target of the DNS record when a custom domain is used)',
    });
    new CfnOutput(this, 'TableName', { value: table.tableName });
    new CfnOutput(this, 'AlarmTopicArn', { value: alarmTopic.topicArn });
  }
}
