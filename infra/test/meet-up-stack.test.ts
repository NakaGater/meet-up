import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { beforeAll, describe, expect, it } from 'vitest';
import { configFromContext, type StackConfig } from '../lib/config.js';
import { MeetUpStack } from '../lib/meet-up-stack.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const infraDir = path.resolve(here, '..');

/** Synthesize with fixture handlers/web and bundling switched off: no dependency on app code or esbuild. */
function synth(config: Partial<StackConfig> = {}, region = 'ap-northeast-1'): Template {
  const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const stack = new MeetUpStack(app, 'MeetUpStack', {
    env: { account: '111111111111', region },
    handlersDir: path.join(here, 'fixtures', 'handlers'),
    projectRoot: infraDir,
    webDistDir: path.join(here, 'fixtures', 'web'),
    config,
  });
  return Template.fromStack(stack);
}

type Resource = { Type: string; Properties: Record<string, any>; [k: string]: any };
type Statement = { Effect: string; Action: string | string[]; Resource: unknown; Condition?: unknown };

const asArray = <T>(v: T | T[]): T[] => (Array.isArray(v) ? v : [v]);

/**
 * Render a CloudFormation value as a readable string: Fn::Join is flattened, and references become
 * `${LogicalId}` / `${LogicalId.Attr}` (logical-id hash suffixes are stripped: `${WsApi}`).
 */
function render(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const v = value as Record<string, any>;
    if ('Fn::Join' in v) return (v['Fn::Join'][1] as unknown[]).map(render).join(v['Fn::Join'][0]);
    const strip = (id: string) => (id.startsWith('AWS::') ? id : id.replace(/[0-9A-F]{8}$/, ''));
    if ('Ref' in v) return `\${${strip(v.Ref)}}`;
    if ('Fn::GetAtt' in v) return `\${${strip(v['Fn::GetAtt'][0])}.${v['Fn::GetAtt'][1]}}`;
  }
  return JSON.stringify(value);
}
const EXECUTE_API = 'execute-api.${AWS::Region}.${AWS::URLSuffix}';

/** The four application Lambdas, keyed by the handler source they were built from. */
function appFunctions(template: Template): Record<'http' | 'ws' | 'tick' | 'sweep', { id: string; fn: Resource }> {
  const found: Record<string, { id: string; fn: Resource }> = {};
  for (const [id, fn] of Object.entries(template.findResources('AWS::Lambda::Function') as Record<string, Resource>)) {
    const match = /^(Http|Ws|Tick|Sweep)Fn/.exec(id);
    if (match) found[match[1]!.toLowerCase()] = { id, fn };
  }
  expect(Object.keys(found).sort()).toEqual(['http', 'sweep', 'tick', 'ws']);
  return found as ReturnType<typeof appFunctions>;
}

/** Every IAM statement attached (via managed-inline policies) to the execution role of a function. */
function statementsFor(template: Template, fn: Resource): Statement[] {
  const roleId = fn.Properties.Role['Fn::GetAtt'][0] as string;
  const policies = template.findResources('AWS::IAM::Policy') as Record<string, Resource>;
  return Object.values(policies)
    .filter((p) => (p.Properties.Roles as Array<{ Ref: string }>).some((r) => r.Ref === roleId))
    .flatMap((p) => p.Properties.PolicyDocument.Statement as Statement[]);
}

const actionsOf = (statements: Statement[]): string[] => statements.flatMap((s) => asArray(s.Action));
const serviceActions = (statements: Statement[], service: string): string[] =>
  actionsOf(statements).filter((a) => a.startsWith(`${service}:`)).sort();

describe('MeetUpStack (default configuration)', () => {
  let template: Template;
  let fns: ReturnType<typeof appFunctions>;
  beforeAll(() => {
    template = synth();
    fns = appFunctions(template);
  });

  describe('DynamoDB table', () => {
    it('is a single on-demand table keyed by string pk/sk with TTL on `ttl`', () => {
      template.resourceCountIs('AWS::DynamoDB::Table', 1);
      template.hasResourceProperties('AWS::DynamoDB::Table', {
        BillingMode: 'PAY_PER_REQUEST',
        KeySchema: [
          { AttributeName: 'pk', KeyType: 'HASH' },
          { AttributeName: 'sk', KeyType: 'RANGE' },
        ],
        AttributeDefinitions: Match.arrayWith([
          { AttributeName: 'pk', AttributeType: 'S' },
          { AttributeName: 'sk', AttributeType: 'S' },
        ]),
        TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
      });
    });

    it('survives stack deletion and has point-in-time recovery off by default', () => {
      template.hasResource('AWS::DynamoDB::Table', {
        DeletionPolicy: 'Retain',
        UpdateReplacePolicy: 'Retain',
        Properties: { PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: false } },
      });
    });
  });

  describe('tick queue', () => {
    it('redrives to an encrypted DLQ after 3 receives and outlives the tick Lambda timeout', () => {
      template.resourceCountIs('AWS::SQS::Queue', 2);
      const queues = Object.entries(template.findResources('AWS::SQS::Queue') as Record<string, Resource>);
      const [, main] = queues.find(([, q]) => q.Properties.RedrivePolicy)!;
      const [dlqId, dlq] = queues.find(([, q]) => !q.Properties.RedrivePolicy)!;

      expect(main.Properties.RedrivePolicy).toEqual({
        deadLetterTargetArn: { 'Fn::GetAtt': [dlqId, 'Arn'] },
        maxReceiveCount: 3,
      });
      expect(main.Properties.VisibilityTimeout).toBeGreaterThan(fns.tick.fn.Properties.Timeout);
      // Redeliveries must arrive after the app's tick lease (150 s), with a margin.
      expect(main.Properties.VisibilityTimeout).toBe(210);
      expect(main.Properties.SqsManagedSseEnabled).toBe(true);
      expect(dlq.Properties.SqsManagedSseEnabled).toBe(true);
    });

    it('feeds the tick Lambda one message at a time with partial-batch failure reporting', () => {
      template.resourceCountIs('AWS::Lambda::EventSourceMapping', 1);
      template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
        FunctionName: { Ref: fns.tick.id },
        BatchSize: 1,
        FunctionResponseTypes: ['ReportBatchItemFailures'],
        EventSourceArn: { 'Fn::GetAtt': [Match.stringLikeRegexp('^TickQueue'), 'Arn'] },
      });
    });
  });

  describe('Lambda functions', () => {
    it.each([
      ['http', 256, 15],
      ['ws', 256, 10],
      ['tick', 512, 180],
      ['sweep', 256, 30],
    ] as const)('%s runs on Node.js 22 / arm64 with %d MB and a %d s timeout', (name, memory, timeout) => {
      expect(fns[name].fn.Properties).toMatchObject({
        Runtime: 'nodejs22.x',
        Architectures: ['arm64'],
        Handler: 'index.handler',
        MemorySize: memory,
        Timeout: timeout,
      });
    });

    it('never reserves concurrency', () => {
      for (const { fn } of Object.values(fns)) expect(fn.Properties).not.toHaveProperty('ReservedConcurrentExecutions');
    });

    it('receives its wiring through environment variables', () => {
      for (const { fn } of Object.values(fns)) {
        const env = fn.Properties.Environment.Variables;
        expect(env.TABLE_NAME).toEqual({ Ref: expect.stringMatching(/^Table/) });
        expect(env.TICK_QUEUE_URL).toEqual({ Ref: expect.stringMatching(/^TickQueue/) });
        expect(env.SSM_PREFIX).toBe('/meet-up/');
        expect(env.LLM_PROVIDER).toBe('bedrock');
        expect(env.RETENTION_DAYS).toBe('90');
        expect(env).not.toHaveProperty('LLM_MODEL');
        expect(env).not.toHaveProperty('BEDROCK_REGION');
        // Pacing is the app's own default unless a context flag says otherwise.
        expect(env).not.toHaveProperty('POLL_INTERVAL_SECONDS');
        expect(env).not.toHaveProperty('SUMMARIZE_MIN_CHARS');
        expect(env).not.toHaveProperty('SUMMARIZE_MAX_WAIT_SECONDS');
        // https management endpoint of the WebSocket API's `prod` stage
        expect(render(env.WS_ENDPOINT)).toBe(`https://\${WsApi}.${EXECUTE_API}/prod`);
        // https://<cloudfront domain>
        expect(render(env.PUBLIC_BASE_URL)).toBe('https://${Distribution.DomainName}');
      }
    });

    it('keeps logs for two weeks', () => {
      const groups = Object.values(template.findResources('AWS::Logs::LogGroup') as Record<string, Resource>);
      for (const { fn } of Object.values(fns)) {
        const groupId = fn.Properties.LoggingConfig.LogGroup.Ref as string;
        expect(template.findResources('AWS::Logs::LogGroup')[groupId]!.Properties.RetentionInDays).toBe(14);
      }
      for (const group of groups) expect(group.Properties.RetentionInDays).toBe(14);
    });
  });

  describe('IAM least privilege', () => {
    it('contains no wildcard actions anywhere, and no service-wide wildcards', () => {
      const all = [
        ...Object.values(template.findResources('AWS::IAM::Policy') as Record<string, Resource>).flatMap(
          (p) => p.Properties.PolicyDocument.Statement as Statement[],
        ),
        ...Object.values(template.findResources('AWS::IAM::Role') as Record<string, Resource>).flatMap((r) =>
          ((r.Properties.Policies ?? []) as Array<{ PolicyDocument: { Statement: Statement[] } }>).flatMap(
            (p) => p.PolicyDocument.Statement,
          ),
        ),
      ].filter((s) => s.Effect === 'Allow');
      expect(all.length).toBeGreaterThan(0);
      for (const action of actionsOf(all)) {
        expect(action).not.toBe('*');
        expect(action).not.toMatch(/^[a-z0-9-]+:\*$/i);
      }
    });

    it('gives the application Lambdas only fully named actions on scoped resources', () => {
      for (const { fn } of Object.values(fns)) {
        const statements = statementsFor(template, fn);
        expect(statements.length).toBeGreaterThan(0);
        for (const s of statements) {
          expect(s.Effect).toBe('Allow');
          for (const action of asArray(s.Action)) expect(action).not.toContain('*');
          for (const resource of asArray(s.Resource)) expect(resource).not.toBe('*');
        }
      }
    });

    it('grants item-level table access (no Scan, no table administration) to every function', () => {
      for (const { fn } of Object.values(fns)) {
        const statements = statementsFor(template, fn);
        expect(serviceActions(statements, 'dynamodb')).toEqual([
          'dynamodb:BatchGetItem',
          'dynamodb:BatchWriteItem',
          'dynamodb:ConditionCheckItem',
          'dynamodb:DeleteItem',
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          'dynamodb:Query',
          'dynamodb:UpdateItem',
        ]);
        const ddb = statements.filter((s) => asArray(s.Action).some((a) => a.startsWith('dynamodb:')));
        for (const s of ddb) {
          expect(JSON.stringify(s.Resource)).toMatch(/"Fn::GetAtt":\["Table[A-Z0-9]+","Arn"\]/);
        }
      }
    });

    it('lets the sweep read the table and enqueue ticks (it repairs dead tick chains)', () => {
      const statements = statementsFor(template, fns.sweep.fn);
      expect(serviceActions(statements, 'dynamodb')).toEqual(expect.arrayContaining(['dynamodb:GetItem', 'dynamodb:Query']));
      expect(serviceActions(statements, 'sqs')).toContain('sqs:SendMessage');
      const env = fns.sweep.fn.Properties.Environment.Variables;
      expect(env.TICK_QUEUE_URL).toEqual({ Ref: expect.stringMatching(/^TickQueue/) });
      expect(env.TABLE_NAME).toEqual({ Ref: expect.stringMatching(/^Table/) });
    });

    it('lets http, tick and sweep enqueue ticks; ws cannot; only tick consumes', () => {
      const send = ['sqs:GetQueueAttributes', 'sqs:GetQueueUrl', 'sqs:SendMessage'];
      expect(serviceActions(statementsFor(template, fns.http.fn), 'sqs')).toEqual(send);
      expect(serviceActions(statementsFor(template, fns.sweep.fn), 'sqs')).toEqual(send);
      expect(serviceActions(statementsFor(template, fns.ws.fn), 'sqs')).toEqual([]);
      const tick = serviceActions(statementsFor(template, fns.tick.fn), 'sqs');
      expect(tick).toEqual(expect.arrayContaining(['sqs:SendMessage', 'sqs:ReceiveMessage', 'sqs:DeleteMessage']));
    });

    it('lets only http and tick push to WebSocket connections of the prod stage', () => {
      for (const name of ['http', 'tick'] as const) {
        const statements = statementsFor(template, fns[name].fn).filter((s) =>
          asArray(s.Action).includes('execute-api:ManageConnections'),
        );
        expect(statements).toHaveLength(1);
        expect(render(statements[0]!.Resource)).toBe(
          'arn:${AWS::Partition}:execute-api:ap-northeast-1:111111111111:${WsApi}/prod/*/@connections/*',
        );
      }
      for (const name of ['ws', 'sweep'] as const) {
        expect(serviceActions(statementsFor(template, fns[name].fn), 'execute-api')).toEqual([]);
      }
    });

    it('lets every function read (not write) SSM parameters under /meet-up/ and decrypt them via the aws/ssm key only', () => {
      for (const { fn } of Object.values(fns)) {
        const statements = statementsFor(template, fn);
        expect(serviceActions(statements, 'ssm')).toEqual([
          'ssm:GetParameter',
          'ssm:GetParameters',
          'ssm:GetParametersByPath',
        ]);
        const ssm = statements.find((s) => asArray(s.Action).includes('ssm:GetParametersByPath'))!;
        expect(asArray(ssm.Resource).map(render)).toEqual([
          'arn:${AWS::Partition}:ssm:ap-northeast-1:111111111111:parameter/meet-up',
          'arn:${AWS::Partition}:ssm:ap-northeast-1:111111111111:parameter/meet-up/*',
        ]);

        expect(serviceActions(statements, 'kms')).toEqual(['kms:Decrypt']);
        const kms = statements.find((s) => asArray(s.Action).includes('kms:Decrypt'))!;
        const condition = kms.Condition as Record<string, Record<string, unknown>>;
        expect(render(condition.StringEquals!['kms:ViaService'])).toBe('ssm.${AWS::Region}.${AWS::URLSuffix}');
        expect(condition['ForAnyValue:StringEquals']).toEqual({ 'kms:ResourceAliases': 'alias/aws/ssm' });
      }
    });

    it('lets only tick invoke Bedrock, and only Anthropic models / inference profiles', () => {
      const tick = statementsFor(template, fns.tick.fn);
      expect(serviceActions(tick, 'bedrock')).toEqual(['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream']);
      expect(serviceActions(tick, 'bedrock-mantle')).toEqual(['bedrock-mantle:CreateInference']);
      const bedrock = tick.filter((s) => asArray(s.Action).some((a) => a.startsWith('bedrock')));
      for (const s of bedrock) {
        for (const resource of asArray(s.Resource)) {
          expect(render(resource)).toMatch(/^arn:\$\{AWS::Partition\}:bedrock(-mantle)?:.*anthropic\.\*$/);
        }
      }
      for (const name of ['http', 'ws', 'sweep'] as const) {
        const actions = actionsOf(statementsFor(template, fns[name].fn));
        expect(actions.filter((a) => a.startsWith('bedrock'))).toEqual([]);
      }
    });
  });

  describe('HTTP API', () => {
    it('routes ANY /api/{proxy+} and POST /webhooks/notion (and nothing else) to the http Lambda', () => {
      const apis = template.findResources('AWS::ApiGatewayV2::Api', { Properties: { ProtocolType: 'HTTP' } });
      expect(Object.keys(apis)).toHaveLength(1);
      const apiId = Object.keys(apis)[0]!;
      const routes = Object.values(template.findResources('AWS::ApiGatewayV2::Route') as Record<string, Resource>).filter(
        (r) => r.Properties.ApiId.Ref === apiId,
      );
      expect(routes.map((r) => r.Properties.RouteKey).sort()).toEqual(['ANY /api/{proxy+}', 'POST /webhooks/notion']);

      const integrationsById = template.findResources('AWS::ApiGatewayV2::Integration') as Record<string, Resource>;
      for (const route of routes) {
        const integrationId = JSON.stringify(route.Properties.Target).match(/"Ref":"([^"]+)"/)![1]!;
        expect(integrationsById[integrationId]!.Properties).toMatchObject({
          IntegrationType: 'AWS_PROXY',
          PayloadFormatVersion: '2.0',
          IntegrationUri: { 'Fn::GetAtt': [fns.http.id, 'Arn'] },
        });
      }
    });

    it('throttles the default stage to cap abuse', () => {
      template.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
        StageName: '$default',
        AutoDeploy: true,
        DefaultRouteSettings: { ThrottlingRateLimit: 20, ThrottlingBurstLimit: 50 },
      });
    });
  });

  describe('WebSocket API', () => {
    it('routes $connect, $disconnect and $default to the ws Lambda on stage `prod`', () => {
      const apis = template.findResources('AWS::ApiGatewayV2::Api', { Properties: { ProtocolType: 'WEBSOCKET' } });
      expect(Object.keys(apis)).toHaveLength(1);
      const apiId = Object.keys(apis)[0]!;
      const routes = Object.values(template.findResources('AWS::ApiGatewayV2::Route') as Record<string, Resource>).filter(
        (r) => r.Properties.ApiId.Ref === apiId,
      );
      expect(routes.map((r) => r.Properties.RouteKey).sort()).toEqual(['$connect', '$default', '$disconnect']);

      const integrationsById = template.findResources('AWS::ApiGatewayV2::Integration') as Record<string, Resource>;
      for (const route of routes) {
        const integrationId = JSON.stringify(route.Properties.Target).match(/"Ref":"([^"]+)"/)![1]!;
        expect(JSON.stringify(integrationsById[integrationId]!.Properties.IntegrationUri)).toContain(
          `"Fn::GetAtt":["${fns.ws.id}","Arn"]`,
        );
      }
      template.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
        ApiId: { Ref: apiId },
        StageName: 'prod',
        AutoDeploy: true,
        DefaultRouteSettings: { ThrottlingRateLimit: 20, ThrottlingBurstLimit: 50 },
      });
    });
  });

  describe('sweep schedule', () => {
    it('invokes the sweep Lambda every minute', () => {
      template.resourceCountIs('AWS::Events::Rule', 1);
      template.hasResourceProperties('AWS::Events::Rule', {
        ScheduleExpression: 'rate(1 minute)',
        State: 'ENABLED',
        Targets: [Match.objectLike({ Arn: { 'Fn::GetAtt': [fns.sweep.id, 'Arn'] } })],
      });
    });
  });

  describe('web hosting', () => {
    it('keeps the site bucket private, encrypted and TLS-only', () => {
      template.resourceCountIs('AWS::S3::Bucket', 1);
      template.hasResourceProperties('AWS::S3::Bucket', {
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        BucketEncryption: Match.anyValue(),
      });
      const bucket = Object.values(template.findResources('AWS::S3::Bucket') as Record<string, Resource>)[0]!;
      expect(bucket.Properties).not.toHaveProperty('WebsiteConfiguration');
      expect(bucket.Properties).not.toHaveProperty('AccessControl');

      // The bucket policy never allows an anonymous principal: reads go to CloudFront (OAC) only.
      const policy = Object.values(template.findResources('AWS::S3::BucketPolicy') as Record<string, Resource>)[0]!;
      const statements = policy.Properties.PolicyDocument.Statement as Array<Statement & { Principal: any }>;
      for (const s of statements.filter((x) => x.Effect === 'Allow')) {
        expect(s.Principal).not.toBe('*');
        expect(s.Principal).not.toEqual({ AWS: '*' });
      }
      const read = statements.find((s) => s.Effect === 'Allow' && asArray(s.Action).includes('s3:GetObject'))!;
      expect(read.Principal).toEqual({ Service: 'cloudfront.amazonaws.com' });
      expect(JSON.stringify(read.Condition)).toMatch(/AWS:SourceArn.*distribution\//);
    });

    it('serves the SPA from S3 through an origin access control', () => {
      template.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1);
      template.hasResourceProperties('AWS::CloudFront::OriginAccessControl', {
        OriginAccessControlConfig: { OriginAccessControlOriginType: 's3', SigningBehavior: 'always', SigningProtocol: 'sigv4' },
      });
      const dist = distributionConfig(template);
      expect(dist.DefaultRootObject).toBe('index.html');
      expect(dist.PriceClass).toBe('PriceClass_200');
      expect(dist.Enabled).toBe(true);
      const s3Origin = dist.Origins.find((o: any) => o.S3OriginConfig)!;
      expect(s3Origin.OriginAccessControlId).toBeDefined();
      expect(dist.DefaultCacheBehavior).toMatchObject({
        TargetOriginId: s3Origin.Id,
        ViewerProtocolPolicy: 'redirect-to-https',
        Compress: true,
        CachePolicyId: '658327ea-f89d-4fab-a63d-7e88639e58f6', // Managed-CachingOptimized
      });
    });

    it('proxies /api/* and /webhooks/* to the HTTP API uncached, forwarding all viewer headers except Host', () => {
      const dist = distributionConfig(template);
      const apiOrigin = dist.Origins.find((o: any) => o.CustomOriginConfig)!;
      expect(render(apiOrigin.DomainName)).toBe(`\${HttpApi}.${EXECUTE_API}`);
      expect(apiOrigin.CustomOriginConfig.OriginProtocolPolicy).toBe('https-only');

      const behaviors = dist.CacheBehaviors as any[];
      expect(behaviors.map((b) => b.PathPattern).sort()).toEqual(['/api/*', '/webhooks/*']);
      for (const b of behaviors) {
        expect(b).toMatchObject({
          TargetOriginId: apiOrigin.Id,
          ViewerProtocolPolicy: 'https-only',
          CachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad', // Managed-CachingDisabled
          OriginRequestPolicyId: 'b689b0a8-53d0-40ab-baf2-68738e2966ac', // Managed-AllViewerExceptHostHeader
        });
        expect([...b.AllowedMethods].sort()).toEqual(['DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT']);
      }
    });

    it('does not rewrite error responses (API 403/404 answers must reach the client unchanged)', () => {
      expect(distributionConfig(template)).not.toHaveProperty('CustomErrorResponses');
    });

    it('deploys the built SPA plus a generated config.json pointing at same-origin API and the wss URL', () => {
      const deployments = Object.values(template.findResources('Custom::CDKBucketDeployment') as Record<string, Resource>);
      expect(deployments).toHaveLength(1);
      const props = deployments[0]!.Properties;
      expect(props.DestinationBucketName).toEqual({ Ref: expect.stringMatching(/^SiteBucket/) });
      expect(props.SourceObjectKeys).toHaveLength(2);
      expect(props.DistributionId).toEqual({ Ref: expect.stringMatching(/^Distribution/) });

      // Source.jsonData replaces deploy-time tokens through SourceMarkers.
      const markers = props.SourceMarkers as Array<Record<string, unknown>>;
      expect(Object.values(markers[0]!)).toEqual([]); // the static site asset has no tokens
      expect(Object.values(markers[1]!).map(render)).toEqual(['${WsApi}', '${AWS::Region}', '${AWS::URLSuffix}']);
    });
  });

  describe('outputs', () => {
    it('exposes SiteUrl, WebhookUrl, WsUrl and TableName', () => {
      const outputs = template.findOutputs('*') as Record<string, { Value: unknown }>;
      expect(Object.keys(outputs).sort()).toEqual(['SiteUrl', 'TableName', 'WebhookUrl', 'WsUrl']);
      expect(render(outputs.SiteUrl!.Value)).toBe('https://${Distribution.DomainName}');
      expect(render(outputs.WebhookUrl!.Value)).toBe('https://${Distribution.DomainName}/webhooks/notion');
      expect(render(outputs.WsUrl!.Value)).toBe(`wss://\${WsApi}.${EXECUTE_API}/prod`);
      expect(render(outputs.TableName!.Value)).toBe('${Table}');
    });
  });

  it('creates no budget unless a notification e-mail is configured', () => {
    template.resourceCountIs('AWS::Budgets::Budget', 0);
  });
});

function distributionConfig(template: Template): Record<string, any> {
  const dists = Object.values(template.findResources('AWS::CloudFront::Distribution') as Record<string, Resource>);
  expect(dists).toHaveLength(1);
  return dists[0]!.Properties.DistributionConfig;
}

describe('MeetUpStack configuration flags', () => {
  it('sweepEnabled=false removes the schedule but keeps the sweep Lambda', () => {
    const template = synth({ sweepEnabled: false });
    template.resourceCountIs('AWS::Events::Rule', 0);
    expect(appFunctions(template).sweep.fn.Properties.Timeout).toBe(30);
  });

  it('sweepRateMinutes changes the schedule rate', () => {
    synth({ sweepRateMinutes: 5 }).hasResourceProperties('AWS::Events::Rule', {
      ScheduleExpression: 'rate(5 minutes)',
    });
  });

  it('pointInTimeRecovery=true turns PITR on', () => {
    synth({ pointInTimeRecovery: true }).hasResourceProperties('AWS::DynamoDB::Table', {
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
    });
  });

  it('the retention period is passed to the functions, 0 included', () => {
    for (const [retentionDays, expected] of [[30, '30'], [0, '0']] as const) {
      for (const { fn } of Object.values(appFunctions(synth({ retentionDays })))) {
        expect(fn.Properties.Environment.Variables.RETENTION_DAYS).toBe(expected);
      }
    }
  });

  it('pacing settings are passed to the functions when given, each on its own', () => {
    const all = synth({ pollIntervalSeconds: 30, summarizeMinChars: 800, summarizeMaxWaitSeconds: 90 });
    for (const { fn } of Object.values(appFunctions(all))) {
      expect(fn.Properties.Environment.Variables).toMatchObject({
        POLL_INTERVAL_SECONDS: '30',
        SUMMARIZE_MIN_CHARS: '800',
        SUMMARIZE_MAX_WAIT_SECONDS: '90',
      });
    }
    const one = appFunctions(synth({ summarizeMaxWaitSeconds: 120 })).tick.fn.Properties.Environment.Variables;
    expect(one.SUMMARIZE_MAX_WAIT_SECONDS).toBe('120');
    expect(one).not.toHaveProperty('POLL_INTERVAL_SECONDS');
    expect(one).not.toHaveProperty('SUMMARIZE_MIN_CHARS');
  });

  it('LLM settings are passed to the functions when given', () => {
    const template = synth({ llmProvider: 'anthropic', llmModel: 'claude-haiku-5-5', bedrockRegion: 'us-west-2' });
    for (const { fn } of Object.values(appFunctions(template))) {
      expect(fn.Properties.Environment.Variables).toMatchObject({
        LLM_PROVIDER: 'anthropic',
        LLM_MODEL: 'claude-haiku-5-5',
        BEDROCK_REGION: 'us-west-2',
      });
    }
  });

  it('throttle limits are configurable', () => {
    synth({ httpRateLimit: 5, httpBurstLimit: 10 }).hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      StageName: '$default',
      DefaultRouteSettings: { ThrottlingRateLimit: 5, ThrottlingBurstLimit: 10 },
    });
  });

  it('budgetEmail creates a monthly cost budget with actual and forecast alerts to that address', () => {
    const template = synth({ budgetEmail: 'ops@example.com', budgetUsd: 25 });
    template.resourceCountIs('AWS::Budgets::Budget', 1);
    template.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: { BudgetType: 'COST', TimeUnit: 'MONTHLY', BudgetLimit: { Amount: 25, Unit: 'USD' } },
      NotificationsWithSubscribers: [
        {
          Notification: Match.objectLike({ NotificationType: 'ACTUAL', Threshold: 80 }),
          Subscribers: [{ SubscriptionType: 'EMAIL', Address: 'ops@example.com' }],
        },
        {
          Notification: Match.objectLike({ NotificationType: 'FORECASTED', Threshold: 100 }),
          Subscribers: [{ SubscriptionType: 'EMAIL', Address: 'ops@example.com' }],
        },
      ],
    });
  });

  it('the default budget limit is 10 USD', () => {
    synth({ budgetEmail: 'ops@example.com' }).hasResourceProperties('AWS::Budgets::Budget', {
      Budget: Match.objectLike({ BudgetLimit: { Amount: 10, Unit: 'USD' } }),
    });
  });

  it('is region-agnostic: endpoints and ARNs follow the stack region', () => {
    const template = synth({}, 'us-west-2');
    const ssm = statementsFor(template, appFunctions(template).http.fn).find((s) =>
      asArray(s.Action).includes('ssm:GetParameter'),
    )!;
    expect(render(asArray(ssm.Resource)[0])).toBe('arn:${AWS::Partition}:ssm:us-west-2:111111111111:parameter/meet-up');
    expect(JSON.stringify(template.toJSON())).not.toContain('ap-northeast-1');
  });
});

describe('configFromContext', () => {
  const from = (ctx: Record<string, unknown>) => configFromContext((k) => ctx[k]);

  it('uses the documented defaults when nothing is set', () => {
    expect(from({})).toEqual({
      pointInTimeRecovery: false,
      sweepEnabled: true,
      sweepRateMinutes: 1,
      llmProvider: 'bedrock',
      llmModel: undefined,
      bedrockRegion: undefined,
      budgetUsd: 10,
      budgetEmail: undefined,
      httpRateLimit: 20,
      httpBurstLimit: 50,
      wsRateLimit: 20,
      wsBurstLimit: 50,
      retentionDays: 90,
      pollIntervalSeconds: undefined,
      summarizeMinChars: undefined,
      summarizeMaxWaitSeconds: undefined,
    });
  });

  it('reads the pacing settings as whole numbers within their ranges, ends included', () => {
    expect(from({ pollIntervalSeconds: '30', summarizeMinChars: '800', summarizeMaxWaitSeconds: 90 })).toMatchObject({
      pollIntervalSeconds: 30,
      summarizeMinChars: 800,
      summarizeMaxWaitSeconds: 90,
    });
    expect(from({ pollIntervalSeconds: '5', summarizeMinChars: '1', summarizeMaxWaitSeconds: '1' })).toMatchObject({
      pollIntervalSeconds: 5,
      summarizeMinChars: 1,
      summarizeMaxWaitSeconds: 1,
    });
    expect(from({ pollIntervalSeconds: '900', summarizeMinChars: '3600', summarizeMaxWaitSeconds: '3600' })).toMatchObject({
      pollIntervalSeconds: 900,
      summarizeMinChars: 3600,
      summarizeMaxWaitSeconds: 3600,
    });
    expect(from({ pollIntervalSeconds: '', summarizeMinChars: null }).pollIntervalSeconds).toBeUndefined();
  });

  it('accepts a retention of 0 days (keep forever) and fractions of a day', () => {
    expect(from({ retentionDays: '0' }).retentionDays).toBe(0);
    expect(from({ retentionDays: 0 }).retentionDays).toBe(0);
    expect(from({ retentionDays: '30' }).retentionDays).toBe(30);
    expect(from({ retentionDays: '' }).retentionDays).toBe(90);
  });

  it('parses command-line strings (`-c key=value`)', () => {
    expect(
      from({
        pointInTimeRecovery: 'true',
        sweepEnabled: 'false',
        sweepRateMinutes: '5',
        llmProvider: 'anthropic',
        llmModel: ' claude-haiku-5-5 ',
        bedrockRegion: 'us-west-2',
        budgetUsd: '12.5',
        budgetEmail: 'a@example.com',
        httpRateLimit: '7.5',
        httpBurstLimit: '9',
      }),
    ).toMatchObject({
      pointInTimeRecovery: true,
      sweepEnabled: false,
      sweepRateMinutes: 5,
      llmProvider: 'anthropic',
      llmModel: 'claude-haiku-5-5',
      bedrockRegion: 'us-west-2',
      budgetUsd: 12.5,
      budgetEmail: 'a@example.com',
      httpRateLimit: 7.5,
      httpBurstLimit: 9,
    });
  });

  it('accepts real booleans/numbers from cdk.json and treats empty strings as unset', () => {
    expect(from({ sweepEnabled: false, budgetUsd: 3, budgetEmail: '', llmModel: '' })).toMatchObject({
      sweepEnabled: false,
      budgetUsd: 3,
      budgetEmail: undefined,
      llmModel: undefined,
    });
  });

  it.each([
    ['sweepEnabled', 'yes'],
    ['pointInTimeRecovery', 1],
    ['sweepRateMinutes', '0'],
    ['sweepRateMinutes', '1.5'],
    ['budgetUsd', '-1'],
    ['budgetUsd', 'abc'],
    ['httpBurstLimit', '2.5'],
    ['retentionDays', '-1'],
    ['retentionDays', 'forever'],
    ['pollIntervalSeconds', '4'],
    ['pollIntervalSeconds', '901'],
    ['pollIntervalSeconds', '30.5'],
    ['pollIntervalSeconds', 'fast'],
    ['summarizeMinChars', '0'],
    ['summarizeMinChars', '3601'],
    ['summarizeMaxWaitSeconds', '0'],
    ['summarizeMaxWaitSeconds', '3601'],
  ])('rejects invalid %s=%j with a message naming the key', (key, value) => {
    expect(() => from({ [key]: value })).toThrow(new RegExp(`context "${key}"`));
  });
});
