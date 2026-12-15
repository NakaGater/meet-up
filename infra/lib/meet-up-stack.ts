import * as path from 'node:path';
import {
  Aws,
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  type StackProps,
  aws_apigatewayv2 as apigwv2,
  aws_apigatewayv2_integrations as integrations,
  aws_budgets as budgets,
  aws_cloudfront as cloudfront,
  aws_cloudfront_origins as origins,
  aws_dynamodb as dynamodb,
  aws_events as events,
  aws_events_targets as targets,
  aws_iam as iam,
  aws_lambda as lambda,
  aws_lambda_event_sources as eventSources,
  aws_lambda_nodejs as nodejs,
  aws_logs as logs,
  aws_s3 as s3,
  aws_s3_deployment as s3deploy,
  aws_sqs as sqs,
} from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import { DEFAULT_CONFIG, type StackConfig } from './config.js';

export const SSM_PREFIX = '/meet-up/';
export const WS_STAGE_NAME = 'prod';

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
}

type FunctionName = 'http' | 'ws' | 'tick' | 'sweep';

const FUNCTION_SPECS: Record<FunctionName, { memoryMb: number; timeoutSeconds: number; description: string }> = {
  http: { memoryMb: 256, timeoutSeconds: 15, description: 'meet-up REST API + Notion webhook' },
  ws: { memoryMb: 256, timeoutSeconds: 10, description: 'meet-up WebSocket connect/disconnect' },
  // Must cover the slowest tick: one Claude call may take 2 x 60 s (client timeout, one retry), plus Notion.
  tick: { memoryMb: 512, timeoutSeconds: 180, description: 'meet-up per-meeting poll + summarize tick' },
  sweep: { memoryMb: 256, timeoutSeconds: 30, description: 'meet-up periodic sweep: Notion detection + tick chain repair' },
};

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

    // ---------------------------------------------------------------- APIs (created before the
    // Lambdas so their URLs can go into the environment; routes are attached further down)
    const httpApi = new apigwv2.HttpApi(this, 'HttpApi', {
      description: 'meet-up REST API + Notion webhook',
      createDefaultStage: false,
    });
    new apigwv2.HttpStage(this, 'HttpStage', {
      httpApi,
      stageName: '$default',
      autoDeploy: true,
      throttle: { rateLimit: config.httpRateLimit, burstLimit: config.httpBurstLimit },
    });

    const wsApi = new apigwv2.WebSocketApi(this, 'WsApi', {
      description: 'meet-up board push channel',
    });
    const wsHost = `${wsApi.apiId}.execute-api.${Aws.REGION}.${Aws.URL_SUFFIX}`;
    const wsUrl = `wss://${wsHost}/${WS_STAGE_NAME}`;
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

    const apiOrigin = new origins.HttpOrigin(`${httpApi.apiId}.execute-api.${Aws.REGION}.${Aws.URL_SUFFIX}`, {
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
    });
    // Same-origin API for the SPA: never cached, every viewer header except Host forwarded
    // (Authorization and X-Notion-Signature must reach the Lambda untouched).
    const apiBehavior: cloudfront.BehaviorOptions = {
      origin: apiOrigin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      compress: true,
    };
    const distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: 'meet-up SPA + same-origin API',
      // PriceClass_100 has no Asian edge locations (NA + Europe + Israel only), so Japanese viewers
      // would be served from the US. PriceClass_200 is the cheapest class with Japanese edges.
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      defaultRootObject: 'index.html',
      // No custom error responses on purpose: they are distribution-wide and would rewrite the
      // API's own 403/404 JSON answers into index.html. The SPA uses hash routing (/#/m/...),
      // so it never needs a path fallback.
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(siteBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
        compress: true,
      },
      additionalBehaviors: {
        '/api/*': apiBehavior,
        '/webhooks/*': apiBehavior,
      },
    });
    const siteUrl = `https://${distribution.distributionDomainName}`;

    // ---------------------------------------------------------------- Lambdas
    const environment: Record<string, string> = {
      TABLE_NAME: table.tableName,
      TICK_QUEUE_URL: tickQueue.queueUrl,
      WS_ENDPOINT: wsManagementEndpoint,
      PUBLIC_BASE_URL: siteUrl,
      SSM_PREFIX,
      LLM_PROVIDER: config.llmProvider,
      RETENTION_DAYS: String(config.retentionDays),
      ...(config.llmModel ? { LLM_MODEL: config.llmModel } : {}),
      ...(config.bedrockRegion ? { BEDROCK_REGION: config.bedrockRegion } : {}),
      // App pacing: only set when given, so the app's own defaults stay the single source of truth.
      ...(config.pollIntervalSeconds !== undefined ? { POLL_INTERVAL_SECONDS: String(config.pollIntervalSeconds) } : {}),
      ...(config.summarizeMinChars !== undefined ? { SUMMARIZE_MIN_CHARS: String(config.summarizeMinChars) } : {}),
      ...(config.summarizeMaxWaitSeconds !== undefined
        ? { SUMMARIZE_MAX_WAIT_SECONDS: String(config.summarizeMaxWaitSeconds) }
        : {}),
    };

    const makeFunction = (name: FunctionName): nodejs.NodejsFunction => {
      const spec = FUNCTION_SPECS[name];
      const construct = name.charAt(0).toUpperCase() + name.slice(1);
      const logGroup = new logs.LogGroup(this, `${construct}Logs`, {
        retention: logs.RetentionDays.TWO_WEEKS,
        removalPolicy: RemovalPolicy.DESTROY,
      });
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
        environment,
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
    for (const fn of allFns) {
      table.grant(fn, ...TABLE_RW_ACTIONS);
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'ReadConfigParameters',
          actions: ['ssm:GetParameter', 'ssm:GetParameters', 'ssm:GetParametersByPath'],
          resources: [
            // GetParametersByPath authorises against the path itself, GetParameter against each leaf.
            this.formatArn({ service: 'ssm', resource: 'parameter', resourceName: 'meet-up' }),
            this.formatArn({ service: 'ssm', resource: 'parameter', resourceName: 'meet-up/*' }),
          ],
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
    for (const fn of [httpFn, tickFn, sweepFn]) tickQueue.grantSendMessages(fn);
    for (const fn of [httpFn, tickFn]) {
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
    // wakes the tick chain). Both Bedrock endpoints are covered (bedrock-runtime InvokeModel
    // and the Messages-API "bedrock-mantle" endpoint), scoped to Anthropic models/inference profiles.
    tickFn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'InvokeClaudeOnBedrock',
        actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
        resources: [
          `arn:${Aws.PARTITION}:bedrock:*::foundation-model/anthropic.*`,
          `arn:${Aws.PARTITION}:bedrock:*:${Aws.ACCOUNT_ID}:inference-profile/*anthropic.*`,
        ],
      }),
    );
    tickFn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'InvokeClaudeOnBedrockMantle',
        actions: ['bedrock-mantle:CreateInference'],
        resources: [
          `arn:${Aws.PARTITION}:bedrock:*::foundation-model/anthropic.*`,
          `arn:${Aws.PARTITION}:bedrock-mantle:*:*:*anthropic.*`,
        ],
      }),
    );

    // ---------------------------------------------------------------- routes
    const httpIntegration = new integrations.HttpLambdaIntegration('HttpIntegration', httpFn);
    httpApi.addRoutes({ path: '/api/{proxy+}', methods: [apigwv2.HttpMethod.ANY], integration: httpIntegration });
    httpApi.addRoutes({
      path: '/webhooks/notion',
      methods: [apigwv2.HttpMethod.POST],
      integration: httpIntegration,
    });

    wsApi.addRoute('$connect', { integration: new integrations.WebSocketLambdaIntegration('WsConnect', wsFn) });
    wsApi.addRoute('$disconnect', { integration: new integrations.WebSocketLambdaIntegration('WsDisconnect', wsFn) });
    wsApi.addRoute('$default', { integration: new integrations.WebSocketLambdaIntegration('WsDefault', wsFn) });
    new apigwv2.WebSocketStage(this, 'WsStage', {
      webSocketApi: wsApi,
      stageName: WS_STAGE_NAME,
      autoDeploy: true,
      throttle: { rateLimit: config.wsRateLimit, burstLimit: config.wsBurstLimit },
    });

    // ---------------------------------------------------------------- async triggers
    tickFn.addEventSource(
      new eventSources.SqsEventSource(tickQueue, { batchSize: 1, reportBatchItemFailures: true }),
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
        s3deploy.Source.asset(props.webDistDir, { exclude: ['config.json'] }),
        // apiBaseUrl '' = same origin (CloudFront routes /api/* to the HTTP API).
        s3deploy.Source.jsonData('config.json', { apiBaseUrl: '', wsUrl }),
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

    // ---------------------------------------------------------------- cost guard
    if (config.budgetEmail) {
      const subscribers = [{ subscriptionType: 'EMAIL', address: config.budgetEmail }];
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
    new CfnOutput(this, 'SiteUrl', { value: siteUrl, description: 'Board SPA (CloudFront)' });
    new CfnOutput(this, 'WebhookUrl', {
      value: `${siteUrl}/webhooks/notion`,
      description: 'Register this URL as the Notion webhook subscription',
    });
    new CfnOutput(this, 'WsUrl', { value: wsUrl, description: 'WebSocket endpoint used by the SPA' });
    new CfnOutput(this, 'TableName', { value: table.tableName });
  }
}
