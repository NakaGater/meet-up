import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { beforeAll, describe, expect, it } from 'vitest';
import { configFromContext, type StackConfig } from '../lib/config.js';
import { ACCESS_LOG_FORMAT, CONTENT_SECURITY_POLICY, MeetUpStack, NOTION_FRAME_ANCESTORS, OPERATOR_LOG_FUNCTIONS, OPERATOR_LOG_LINES, OAUTH_ENCRYPT_ONLY_PROVIDERS, OAUTH_PATH, OAUTH_ROUTES, PERMISSIONS_POLICY, SELF_FRAMED_PAGES, UNFRAMED_PAGES, framableContentSecurityPolicy } from '../lib/meet-up-stack.js';
import { MeetUpWafStack, WAF_PATH_CLASSES } from '../lib/waf-stack.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const infraDir = path.resolve(here, '..');

/** Synthesize with fixture handlers/web and bundling switched off: no dependency on app code or esbuild. */
function synth(config: Partial<StackConfig> = {}, region = 'ap-northeast-1', webAclArn?: string): Template {
  const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const stack = new MeetUpStack(app, 'MeetUpStack', {
    env: { account: '111111111111', region },
    handlersDir: path.join(here, 'fixtures', 'handlers'),
    projectRoot: infraDir,
    webDistDir: path.join(here, 'fixtures', 'web'),
    config,
    webAclArn,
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

    it('survives stack deletion, cannot be deleted by accident and has point-in-time recovery on by default (SEC-8)', () => {
      template.hasResource('AWS::DynamoDB::Table', {
        DeletionPolicy: 'Retain',
        UpdateReplacePolicy: 'Retain',
        Properties: {
          DeletionProtectionEnabled: true,
          PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
        },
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

    it.each([
      ['http', 20],
      ['ws', 20],
      ['tick', 10],
      ['sweep', 1],
    ] as const)('%s has a reserved concurrency of %d (SEC-6)', (name, reserved) => {
      expect(fns[name].fn.Properties.ReservedConcurrentExecutions).toBe(reserved);
    });

    it('names for every function exactly the secrets it loads (SEC-8)', () => {
      const names = (name: keyof typeof fns) => fns[name].fn.Properties.Environment.Variables.SECRET_NAMES;
      expect(names('http')).toBe('admin-key,notion-token,origin-secret');
      expect(names('ws')).toBe('origin-secret');
      expect(names('tick')).toBe('notion-token');
      expect(names('sweep')).toBe('notion-token');
    });

    it('never receives a secret through its environment', () => {
      for (const { fn } of Object.values(fns)) {
        const env = fn.Properties.Environment.Variables as Record<string, unknown>;
        expect(JSON.stringify(env)).not.toContain('OriginSecret');
        expect(Object.keys(env).filter((key) => /KEY|TOKEN|PASSWORD/i.test(key))).toEqual([]);
      }
    });

    it('receives its wiring through environment variables', () => {
      for (const { fn } of Object.values(fns)) {
        const env = fn.Properties.Environment.Variables;
        expect(env.TABLE_NAME).toEqual({ Ref: expect.stringMatching(/^Table/) });
        expect(env.TICK_QUEUE_URL).toEqual({ Ref: expect.stringMatching(/^TickQueue/) });
        expect(env.SSM_PREFIX).toBe('/meet-up/');
        expect(env.LLM_PROVIDER).toBe('bedrock');
        expect(env.RETENTION_DAYS).toBe('90');
        expect(env.PRESENCE_ENABLED).toBe('true');
        expect(env.NOTION_RESULTS_ENABLED).toBe('true');
        expect(env.NOTION_EMBED_ENABLED).toBe('false');
        expect(env).not.toHaveProperty('LLM_MODEL');
        expect(env).not.toHaveProperty('LLM_TOOL_CHOICE');
        expect(env).not.toHaveProperty('LLM_FINAL_MODEL');
        expect(env).not.toHaveProperty('BEDROCK_REGION');
        // Pacing is the app's own default unless a context flag says otherwise.
        expect(env).not.toHaveProperty('POLL_INTERVAL_SECONDS');
        expect(env).not.toHaveProperty('SUMMARIZE_MIN_CHARS');
        expect(env).not.toHaveProperty('SUMMARIZE_MAX_WAIT_SECONDS');
        // No system-wide cap on metered AI hours unless one is given.
        expect(env).not.toHaveProperty('MONTHLY_AI_HOURS_CAP');
        // https management endpoint of the WebSocket API's `prod` stage
        expect(render(env.WS_ENDPOINT)).toBe(`https://\${WsApi}.${EXECUTE_API}/prod`);
        // https://<cloudfront domain>
        expect(render(env.PUBLIC_BASE_URL)).toBe('https://${Distribution.DomainName}');
      }
    });

    it('keeps function logs for two weeks, and the API access logs for 30 days', () => {
      const groups = template.findResources('AWS::Logs::LogGroup') as Record<string, Resource>;
      for (const { fn } of Object.values(fns)) {
        const groupId = fn.Properties.LoggingConfig.LogGroup.Ref as string;
        expect(groups[groupId]!.Properties.RetentionInDays).toBe(14);
      }
      const retention = Object.fromEntries(Object.entries(groups).map(([id, group]) => [id.replace(/[0-9A-F]{8}$/, ''), group.Properties.RetentionInDays]));
      expect(retention).toEqual({ HttpLogs: 14, WsLogs: 14, TickLogs: 14, SweepLogs: 14, DeploySiteLogs: 14, HttpAccessLogs: 30, WsAccessLogs: 30 });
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

    it('lets http, ws and tick (not sweep) push to and close WebSocket connections of the prod stage', () => {
      for (const name of ['http', 'ws', 'tick'] as const) {
        const statements = statementsFor(template, fns[name].fn).filter((s) =>
          asArray(s.Action).includes('execute-api:ManageConnections'),
        );
        expect(statements).toHaveLength(1);
        expect(render(statements[0]!.Resource)).toBe(
          'arn:${AWS::Partition}:execute-api:ap-northeast-1:111111111111:${WsApi}/prod/*/@connections/*',
        );
      }
      expect(serviceActions(statementsFor(template, fns.sweep.fn), 'execute-api')).toEqual([]);
    });

    it.each([
      ['http', ['admin-key', 'notion-token', 'origin-secret']],
      ['ws', ['origin-secret']],
      ['tick', ['notion-token']],
      ['sweep', ['notion-token']],
    ] as const)('lets %s read only the SSM parameters %j, by name, and decrypt them via the aws/ssm key only (SEC-8)', (name, secrets) => {
      const statements = statementsFor(template, fns[name].fn);
      // No GetParametersByPath / DescribeParameters: a function cannot even list what else is stored.
      expect(serviceActions(statements, 'ssm')).toEqual(['ssm:GetParameters']);
      const ssm = statements.find((s) => asArray(s.Action).includes('ssm:GetParameters'))!;
      expect(asArray(ssm.Resource).map(render)).toEqual(
        secrets.map((secret) => `arn:\${AWS::Partition}:ssm:ap-northeast-1:111111111111:parameter/meet-up/${secret}`),
      );

      // (The key of the orgs' connections is a statement of its own: see "the key of the orgs' connections".)
      const viaSsm = statements.filter((s) => asArray(s.Action).some((a) => a.startsWith('kms:')) && !asArray(s.Resource).some((r) => render(r).includes('ConnectionsKey')));
      expect(viaSsm).toHaveLength(1);
      const kms = viaSsm[0]!;
      expect(asArray(kms.Action)).toEqual(['kms:Decrypt']);
      const condition = kms.Condition as Record<string, Record<string, unknown>>;
      expect(render(condition.StringEquals!['kms:ViaService'])).toBe('ssm.${AWS::Region}.${AWS::URLSuffix}');
      expect(condition['ForAnyValue:StringEquals']).toEqual({ 'kms:ResourceAliases': 'alias/aws/ssm' });
    });

    describe("the key of the orgs' connections", () => {
      const KEY_ARN = '${ConnectionsKey.Arn}';
      const keyStatements = (name: keyof typeof fns): Statement[] =>
        statementsFor(template, fns[name].fn).filter((s) => asArray(s.Resource).some((r) => render(r) === KEY_ARN));
      const contextOf = (providers: string[]) => ({
        StringEquals: { 'kms:EncryptionContext:provider': providers },
        Null: { 'kms:EncryptionContext:orgId': 'false', 'kms:EncryptionContext:userId': 'false' },
        'ForAllValues:StringEquals': { 'kms:EncryptionContextKeys': ['orgId', 'userId', 'provider'] },
      });

      it('is one symmetric customer-managed key, rotated, and kept when the stack is deleted', () => {
        template.resourceCountIs('AWS::KMS::Key', 1);
        const [key] = Object.values(template.findResources('AWS::KMS::Key') as Record<string, Resource>);
        expect(key!.Properties.EnableKeyRotation).toBe(true);
        expect(key!.DeletionPolicy).toBe('Retain');
        expect(key!.UpdateReplacePolicy).toBe('Retain');
        // Symmetric encrypt/decrypt is the default: nothing says otherwise.
        expect(key!.Properties).not.toHaveProperty('KeySpec');
        expect(key!.Properties).not.toHaveProperty('KeyUsage');
        expect(key!.Properties.Description).toContain('connections');
      });

      it('has a key policy that names no function: access is given by the roles\' own policies only', () => {
        const [key] = Object.values(template.findResources('AWS::KMS::Key') as Record<string, Resource>);
        const statements = key!.Properties.KeyPolicy.Statement as Array<Statement & { Principal: unknown }>;
        expect(statements).toHaveLength(1);
        expect(render((statements[0]!.Principal as { AWS: unknown }).AWS)).toBe('arn:${AWS::Partition}:iam::111111111111:root');
      });

      it.each([
        ['http', ['notion']],
        ['tick', ['notion']],
        ['sweep', ['notion']],
      ] as const)('lets %s decrypt only with the context { orgId, provider } and only for the providers %j it calls', (name, providers) => {
        const decrypt = keyStatements(name).filter((s) => asArray(s.Action).includes('kms:Decrypt'));
        expect(decrypt).toHaveLength(1);
        expect(decrypt[0]!.Effect).toBe('Allow');
        expect(asArray(decrypt[0]!.Action)).toEqual(['kms:Decrypt']);
        expect(asArray(decrypt[0]!.Resource).map(render)).toEqual([KEY_ARN]);
        expect(decrypt[0]!.Condition).toEqual(contextOf([...providers]));
        expect(fns[name].fn.Properties.Environment.Variables.CONNECTIONS_KMS_ARN).toEqual({ 'Fn::GetAtt': [expect.stringMatching(/^ConnectionsKey/), 'Arn'] });
      });

      it('lets only http encrypt, under the same conditions', () => {
        const encrypt = keyStatements('http').filter((s) => asArray(s.Action).includes('kms:Encrypt'));
        expect(encrypt).toHaveLength(1);
        expect(asArray(encrypt[0]!.Action)).toEqual(['kms:Encrypt']);
        expect(asArray(encrypt[0]!.Resource).map(render)).toEqual([KEY_ARN]);
        expect(encrypt[0]!.Condition).toEqual(contextOf(['notion']));
        for (const name of ['ws', 'tick', 'sweep'] as const) {
          expect(serviceActions(statementsFor(template, fns[name].fn), 'kms')).not.toContain('kms:Encrypt');
        }
      });

      it('gives ws nothing: no statement on the key, and not even its ARN', () => {
        expect(keyStatements('ws')).toEqual([]);
        expect(serviceActions(statementsFor(template, fns.ws.fn), 'kms')).toEqual(['kms:Decrypt']);
        expect(fns.ws.fn.Properties.Environment.Variables).not.toHaveProperty('CONNECTIONS_KMS_ARN');
        expect(JSON.stringify(fns.ws.fn.Properties.Environment.Variables)).not.toContain('ConnectionsKey');
      });

      it('gives no function any other action on the key, and no KMS action on every key but the SSM decrypt', () => {
        const expected = { http: ['kms:Decrypt', 'kms:Decrypt', 'kms:Encrypt'], ws: ['kms:Decrypt'], tick: ['kms:Decrypt', 'kms:Decrypt'], sweep: ['kms:Decrypt', 'kms:Decrypt'] };
        for (const name of ['http', 'ws', 'tick', 'sweep'] as const) {
          expect(serviceActions(statementsFor(template, fns[name].fn), 'kms')).toEqual(expected[name]);
        }
      });
    });

    it('lets only tick invoke Bedrock, only Anthropic models, pinned to this account and the stack region (SEC-8)', () => {
      const tick = statementsFor(template, fns.tick.fn);
      expect(serviceActions(tick, 'bedrock')).toEqual(['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream']);
      expect(serviceActions(tick, 'bedrock-mantle')).toEqual(['bedrock-mantle:CreateInference']);
      const resources = tick
        .filter((s) => asArray(s.Action).some((a) => a.startsWith('bedrock')))
        .flatMap((s) => asArray(s.Resource).map(render));
      expect([...new Set(resources)].sort()).toEqual([
        'arn:${AWS::Partition}:bedrock-mantle:ap-northeast-1:${AWS::AccountId}:*anthropic.*',
        'arn:${AWS::Partition}:bedrock-mantle:ap-northeast-1::*anthropic.*',
        'arn:${AWS::Partition}:bedrock:ap-northeast-1:${AWS::AccountId}:inference-profile/*anthropic.*',
        'arn:${AWS::Partition}:bedrock:ap-northeast-1::foundation-model/anthropic.*',
      ]);
      // No region wildcard and no foreign account anywhere.
      for (const resource of resources) expect(resource).toMatch(/^arn:\$\{AWS::Partition\}:bedrock(-mantle)?:ap-northeast-1:(\$\{AWS::AccountId\})?:/);
      for (const name of ['http', 'ws', 'sweep'] as const) {
        const actions = actionsOf(statementsFor(template, fns[name].fn));
        expect(actions.filter((a) => a.startsWith('bedrock'))).toEqual([]);
      }
    });
  });

  describe('HTTP API', () => {
    it('routes the board API, the admin API and the webhook (and nothing else) to the http Lambda', () => {
      const apis = template.findResources('AWS::ApiGatewayV2::Api', { Properties: { ProtocolType: 'HTTP' } });
      expect(Object.keys(apis)).toHaveLength(1);
      const apiId = Object.keys(apis)[0]!;
      const routes = Object.values(template.findResources('AWS::ApiGatewayV2::Route') as Record<string, Resource>).filter(
        (r) => r.Properties.ApiId.Ref === apiId,
      );
      expect(routes.map((r) => r.Properties.RouteKey).sort()).toEqual([
        'ANY /api/admin/{proxy+}',
        'ANY /api/{proxy+}',
        'POST /webhooks/notion/{token}',
      ]);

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

    it('throttles per class of route: board API throttle, webhook 5/20, admin 1/5 (SEC-6)', () => {
      template.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
        StageName: '$default',
        AutoDeploy: true,
        DefaultRouteSettings: { ThrottlingRateLimit: 200, ThrottlingBurstLimit: 400 },
        RouteSettings: {
          'ANY /api/admin/{proxy+}': { ThrottlingRateLimit: 1, ThrottlingBurstLimit: 5 },
          'POST /webhooks/notion/{token}': { ThrottlingRateLimit: 5, ThrottlingBurstLimit: 20 },
        },
      });
    });

    it('creates the stage after the routes its per-route settings name', () => {
      const stages = template.findResources('AWS::ApiGatewayV2::Stage', { Properties: { StageName: '$default' } }) as Record<string, Resource>;
      const dependsOn = Object.values(stages)[0]!.DependsOn as string[];
      const routes = template.findResources('AWS::ApiGatewayV2::Route') as Record<string, Resource>;
      const keys = dependsOn.filter((id) => routes[id]).map((id) => routes[id]!.Properties.RouteKey).sort();
      expect(keys).toEqual(['ANY /api/admin/{proxy+}', 'POST /webhooks/notion/{token}']);
    });

    it('answers no CORS preflight itself (everything is same-origin)', () => {
      const api = Object.values(template.findResources('AWS::ApiGatewayV2::Api', { Properties: { ProtocolType: 'HTTP' } }) as Record<string, Resource>)[0]!;
      expect(api.Properties).not.toHaveProperty('CorsConfiguration');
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
        DefaultRouteSettings: { ThrottlingRateLimit: 50, ThrottlingBurstLimit: 100 },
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
      const apiOrigin = dist.Origins.find((o: any) => render(o.DomainName) === `\${HttpApi}.${EXECUTE_API}`)!;
      expect(apiOrigin.CustomOriginConfig.OriginProtocolPolicy).toBe('https-only');
      expect(apiOrigin.CustomOriginConfig.OriginSSLProtocols).toEqual(['TLSv1.2']);
      expect(apiOrigin).not.toHaveProperty('OriginPath');

      const behaviors = (dist.CacheBehaviors as any[]).filter((b) => b.PathPattern !== '/ws' && b.PathPattern !== '/demo.html');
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

    it('serves the WebSocket API on the same origin at /ws: stage as origin path, handshake headers only, never cached (SEC-6)', () => {
      const dist = distributionConfig(template);
      const wsOrigin = dist.Origins.find((o: any) => render(o.DomainName) === `\${WsApi}.${EXECUTE_API}`)!;
      expect(wsOrigin.OriginPath).toBe('/prod');
      expect(wsOrigin.CustomOriginConfig).toMatchObject({
        OriginProtocolPolicy: 'https-only',
        OriginSSLProtocols: ['TLSv1.2'],
        OriginReadTimeout: 60,
      });

      const behavior = (dist.CacheBehaviors as any[]).find((b) => b.PathPattern === '/ws')!;
      expect(behavior).toMatchObject({
        TargetOriginId: wsOrigin.Id,
        ViewerProtocolPolicy: 'https-only',
        CachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad', // Managed-CachingDisabled
        Compress: false,
      });
      expect([...behavior.AllowedMethods].sort()).toEqual(['GET', 'HEAD']);

      const policies = template.findResources('AWS::CloudFront::OriginRequestPolicy') as Record<string, Resource>;
      expect(Object.keys(policies)).toEqual([behavior.OriginRequestPolicyId.Ref]);
      expect(Object.values(policies)[0]!.Properties.OriginRequestPolicyConfig).toMatchObject({
        HeadersConfig: {
          HeaderBehavior: 'whitelist',
          Headers: [
            'Sec-WebSocket-Key',
            'Sec-WebSocket-Version',
            'Sec-WebSocket-Protocol',
            'Sec-WebSocket-Accept',
            'Sec-WebSocket-Extensions',
          ],
        },
        // Credentials never travel in the URL or in cookies.
        QueryStringsConfig: { QueryStringBehavior: 'none' },
        CookiesConfig: { CookieBehavior: 'none' },
      });
    });

    it('maps /ws to the root of the stage and drops the query string before the request leaves the edge', () => {
      const behavior = (distributionConfig(template).CacheBehaviors as any[]).find((b) => b.PathPattern === '/ws')!;
      expect(behavior.FunctionAssociations).toHaveLength(1);
      expect(behavior.FunctionAssociations[0].EventType).toBe('viewer-request');
      const functions = template.findResources('AWS::CloudFront::Function') as Record<string, Resource>;
      expect(Object.keys(functions)).toHaveLength(1);
      const { FunctionCode, FunctionConfig } = Object.values(functions)[0]!.Properties;
      expect(FunctionConfig.Runtime).toBe('cloudfront-js-2.0');
      // Run the function as CloudFront would.
      const handler = new Function(`${FunctionCode}; return handler;`)() as (event: unknown) => Record<string, unknown>;
      const request = { method: 'GET', uri: '/ws', querystring: { key: { value: 'secret' } }, headers: { host: { value: 'x' } } };
      expect(handler({ request })).toEqual({ method: 'GET', uri: '/', querystring: {}, headers: { host: { value: 'x' } } });
    });

    it('presents the origin secret to both APIs, as a NoEcho parameter that is in no template, and not to S3 (SEC-6)', () => {
      const parameters = template.findParameters('OriginSecret');
      expect(parameters.OriginSecret).toMatchObject({
        Type: 'String',
        NoEcho: true,
        MinLength: 32,
        AllowedPattern: '^[A-Za-z0-9_-]+$',
      });
      expect(parameters.OriginSecret).not.toHaveProperty('Default');

      const dist = distributionConfig(template);
      const custom = dist.Origins.filter((o: any) => o.CustomOriginConfig);
      expect(custom).toHaveLength(2);
      for (const origin of custom) {
        expect(origin.OriginCustomHeaders).toEqual([{ HeaderName: 'x-origin-verify', HeaderValue: { Ref: 'OriginSecret' } }]);
      }
      const s3Origin = dist.Origins.find((o: any) => o.S3OriginConfig)!;
      expect(s3Origin).not.toHaveProperty('OriginCustomHeaders');

      // The parameter is used for nothing else (not an output, not a Lambda variable).
      const uses = JSON.stringify(template.toJSON()).match(/\{"Ref":"OriginSecret"\}/g) ?? [];
      expect(uses).toHaveLength(2);
    });

    it('sends the security headers of SEC-6 with every response of every behaviour', () => {
      const dist = distributionConfig(template);
      const policies = template.findResources('AWS::CloudFront::ResponseHeadersPolicy') as Record<string, Resource>;
      expect(Object.keys(policies)).toHaveLength(3);
      const behaviors = [dist.DefaultCacheBehavior, ...(dist.CacheBehaviors as any[])];
      expect(behaviors).toHaveLength(5);
      for (const behavior of behaviors) {
        const policy = policies[behavior.ResponseHeadersPolicyId.Ref]!.Properties.ResponseHeadersPolicyConfig;
        // One page differs in one thing: the demo of the landing page is shown in a frame by the site itself (and by nobody else).
        const own = behavior.PathPattern === '/demo.html';
        expect(policy.SecurityHeadersConfig).toEqual({
          ContentSecurityPolicy: {
            ContentSecurityPolicy: `default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors ${own ? "'self'" : "'none'"}; base-uri 'none'; form-action 'none'`,
            Override: true,
          },
          StrictTransportSecurity: { AccessControlMaxAgeSec: 63072000, IncludeSubdomains: true, Override: true },
          ContentTypeOptions: { Override: true },
          ReferrerPolicy: { ReferrerPolicy: 'no-referrer', Override: true },
          FrameOptions: { FrameOption: own ? 'SAMEORIGIN' : 'DENY', Override: true },
        });
        const custom = policy.CustomHeadersConfig.Items as Array<{ Header: string; Value: string; Override: boolean }>;
        expect(custom.find((h) => h.Header === 'Permissions-Policy')).toEqual({
          Header: 'Permissions-Policy',
          Value: PERMISSIONS_POLICY,
          Override: true,
        });
        // No CORS headers at all.
        expect(policy).not.toHaveProperty('CorsConfig');
      }
      expect(CONTENT_SECURITY_POLICY).not.toMatch(/unsafe-inline|unsafe-eval|\*/);
      expect(PERMISSIONS_POLICY).toContain('camera=()');
      expect(PERMISSIONS_POLICY).toContain('microphone=()');
      expect(PERMISSIONS_POLICY).toContain('geolocation=()');
    });

    it('marks API, webhook and WebSocket answers as never to be stored; the static site stays cacheable', () => {
      const dist = distributionConfig(template);
      const policies = template.findResources('AWS::CloudFront::ResponseHeadersPolicy') as Record<string, Resource>;
      const cacheControl = (behavior: any) =>
        (policies[behavior.ResponseHeadersPolicyId.Ref]!.Properties.ResponseHeadersPolicyConfig.CustomHeadersConfig.Items as any[]).find(
          (h) => h.Header === 'Cache-Control',
        );
      const pages = (dist.CacheBehaviors as any[]).filter((b) => b.PathPattern.endsWith('.html'));
      expect(pages.map((b) => b.PathPattern)).toEqual(['/demo.html']);
      for (const behavior of (dist.CacheBehaviors as any[]).filter((b) => !pages.includes(b))) {
        expect(cacheControl(behavior)).toEqual({ Header: 'Cache-Control', Value: 'no-store', Override: true });
      }
      expect(cacheControl(dist.DefaultCacheBehavior)).toBeUndefined();
      expect(cacheControl(pages[0])).toBeUndefined();
    });

    it('lets the demo of the landing page be shown in a frame by the site itself and by no other origin; it is served like the rest of the site', () => {
      expect(SELF_FRAMED_PAGES).toEqual(['/demo.html']);
      for (const stack of [template, synth({ notionEmbed: true })]) {
        const dist = distributionConfig(stack);
        const policies = stack.findResources('AWS::CloudFront::ResponseHeadersPolicy') as Record<string, Resource>;
        const behavior = (dist.CacheBehaviors as any[]).find((b) => b.PathPattern === '/demo.html')!;
        const { SecurityHeadersConfig, CustomHeadersConfig, Comment } = policies[behavior.ResponseHeadersPolicyId.Ref]!.Properties.ResponseHeadersPolicyConfig;
        expect(Comment).toBe('meet-up: security headers (the demo of the landing page: framed by the site itself only)');
        expect(SecurityHeadersConfig.ContentSecurityPolicy.ContentSecurityPolicy).toBe(
          "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
        );
        expect(SecurityHeadersConfig.FrameOptions).toEqual({ FrameOption: 'SAMEORIGIN', Override: true });
        expect(CustomHeadersConfig.Items).toEqual([{ Header: 'Permissions-Policy', Value: PERMISSIONS_POLICY, Override: true }]);
        const { PathPattern: _path, ResponseHeadersPolicyId: _policy, ...served } = behavior;
        const { ResponseHeadersPolicyId: _sitePolicy, ...siteServed } = dist.DefaultCacheBehavior;
        expect(served).toEqual(siteServed);
      }
    });

    it('uses the CloudFront default certificate and no WAF unless configured', () => {
      const dist = distributionConfig(template);
      expect(dist).not.toHaveProperty('Aliases');
      expect(dist).not.toHaveProperty('ViewerCertificate');
      expect(dist).not.toHaveProperty('WebACLId');
      template.resourceCountIs('AWS::WAFv2::WebACL', 0);
    });

    it('does not rewrite error responses (API 403/404 answers must reach the client unchanged)', () => {
      expect(distributionConfig(template)).not.toHaveProperty('CustomErrorResponses');
    });

    it('deploys the built SPA plus a generated config.json that means "same origin" for the API and the WebSocket', () => {
      const deployments = Object.values(template.findResources('Custom::CDKBucketDeployment') as Record<string, Resource>);
      expect(deployments).toHaveLength(1);
      const props = deployments[0]!.Properties;
      expect(props.DestinationBucketName).toEqual({ Ref: expect.stringMatching(/^SiteBucket/) });
      expect(props.SourceObjectKeys).toHaveLength(2);
      expect(props.DistributionId).toEqual({ Ref: expect.stringMatching(/^Distribution/) });

      // Source.jsonData would replace deploy-time tokens through SourceMarkers. Neither source carries one:
      // config.json is the constant {"apiBaseUrl":"","wsUrl":""} (see the next test for its content).
      const markers = (props.SourceMarkers ?? [{}, {}]) as Array<Record<string, unknown>>;
      expect(markers.map((marker) => Object.values(marker))).toEqual([[], []]);
    });

    it('never deploys source maps (SEC-6)', () => {
      const [deployment] = Object.values(template.findResources('Custom::CDKBucketDeployment') as Record<string, Resource>);
      expect(deployment!.Properties.Exclude ?? []).toEqual([]);
      // The exclusion is applied when the asset is packaged: a *.map file in the build directory is not in the asset.
      const withMap = fs.mkdtempSync(path.join(os.tmpdir(), 'meet-up-web-'));
      fs.writeFileSync(path.join(withMap, 'index.html'), '<!doctype html>');
      fs.mkdirSync(path.join(withMap, 'assets'));
      fs.writeFileSync(path.join(withMap, 'assets', 'app.js'), '//');
      fs.writeFileSync(path.join(withMap, 'assets', 'app.js.map'), '{}');
      fs.writeFileSync(path.join(withMap, 'config.json'), '{"apiBaseUrl":"http://localhost"}');
      const app = new App({ context: { 'aws:cdk:bundling-stacks': [] }, outdir: fs.mkdtempSync(path.join(os.tmpdir(), 'meet-up-out-')) });
      new MeetUpStack(app, 'MeetUpStack', {
        env: { account: '111111111111', region: 'ap-northeast-1' },
        handlersDir: path.join(here, 'fixtures', 'handlers'),
        projectRoot: infraDir,
        webDistDir: withMap,
      });
      const out = app.synth().directory;
      const staged = fs
        .readdirSync(out, { recursive: true })
        .map(String)
        .filter((file) => !file.includes('node_modules'));
      expect(staged.some((file) => file.endsWith(path.join('assets', 'app.js')))).toBe(true);
      expect(staged.filter((file) => file.endsWith('.map'))).toEqual([]);
      // ... and neither is the config.json of a local build: the only one deployed is the generated "same origin" one.
      const configs = staged.filter((file) => file.endsWith('config.json'));
      expect(configs).toHaveLength(1);
      expect(JSON.parse(fs.readFileSync(path.join(out, configs[0]!), 'utf8'))).toEqual({ apiBaseUrl: '', wsUrl: '' });
    });
  });

  describe('alarms (SEC-6)', () => {
    const alarms = () => template.findResources('AWS::CloudWatch::Alarm') as Record<string, Resource>;
    const alarm = (prefix: string): Resource => {
      const found = Object.entries(alarms()).filter(([id]) => id.startsWith(prefix));
      expect(found).toHaveLength(1);
      return found[0]![1];
    };

    it('raises an alarm as soon as a tick lands in the dead-letter queue', () => {
      expect(alarm('TickDlqNotEmptyAlarm').Properties).toMatchObject({
        Namespace: 'AWS/SQS',
        MetricName: 'ApproximateNumberOfMessagesVisible',
        Dimensions: [{ Name: 'QueueName', Value: { 'Fn::GetAtt': [expect.stringMatching(/^TickDlq/), 'QueueName'] } }],
        Statistic: 'Maximum',
        Period: 300,
        EvaluationPeriods: 1,
        Threshold: 1,
        ComparisonOperator: 'GreaterThanOrEqualToThreshold',
        TreatMissingData: 'notBreaching',
      });
    });

    it.each(['http', 'ws', 'tick', 'sweep'] as const)('raises an alarm on any error of the %s function', (name) => {
      const id = `${name.charAt(0).toUpperCase()}${name.slice(1)}ErrorsAlarm`;
      expect(alarm(id).Properties).toMatchObject({
        Namespace: 'AWS/Lambda',
        MetricName: 'Errors',
        Dimensions: [{ Name: 'FunctionName', Value: { Ref: fns[name].id } }],
        Statistic: 'Sum',
        Period: 300,
        Threshold: 1,
        ComparisonOperator: 'GreaterThanOrEqualToThreshold',
        TreatMissingData: 'notBreaching',
      });
    });

    it('counts refused admin requests from the http log and raises an alarm on a spike', () => {
      const filters = Object.values(template.findResources('AWS::Logs::MetricFilter') as Record<string, Resource>).filter(
        (f) => f.Properties.MetricTransformations[0].MetricName === 'AdminRequestsRefused',
      );
      expect(filters).toHaveLength(1);
      expect(filters[0]!.Properties).toMatchObject({
        LogGroupName: { Ref: fns.http.fn.Properties.LoggingConfig.LogGroup.Ref },
        // The line src/handlers/http.ts writes (ADMIN_REFUSED).
        FilterPattern: '{ $.message = "admin request refused" }',
        MetricTransformations: [
          { MetricNamespace: 'MeetUp', MetricName: 'AdminRequestsRefused', MetricValue: '1', DefaultValue: 0 },
        ],
      });
      expect(alarm('AdminRefusedAlarm').Properties).toMatchObject({
        Namespace: 'MeetUp',
        MetricName: 'AdminRequestsRefused',
        Statistic: 'Sum',
        Period: 300,
        Threshold: 5,
        ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      });
    });

    it('raises an alarm on a burst of 4xx answers from the HTTP API', () => {
      expect(alarm('ApiClientErrorsAlarm').Properties).toMatchObject({
        Namespace: 'AWS/ApiGateway',
        MetricName: '4xx',
        Dimensions: [{ Name: 'ApiId', Value: { Ref: expect.stringMatching(/^HttpApi/) } }],
        Statistic: 'Sum',
        Period: 300,
        Threshold: 200,
      });
    });

    it('creates sixteen alarms; the topic exists without an e-mail address, every alarm notifies it, and nobody is subscribed', () => {
      expect(Object.keys(alarms())).toHaveLength(16);
      template.resourceCountIs('AWS::SNS::Topic', 1);
      template.resourceCountIs('AWS::SNS::Subscription', 0);
      const topicId = Object.keys(template.findResources('AWS::SNS::Topic'))[0]!;
      for (const { Properties } of Object.values(alarms())) expect(Properties.AlarmActions).toEqual([{ Ref: topicId }]);
      expect(Object.values(alarms()).every(({ Properties }) => !('OKActions' in Properties))).toBe(true);
    });

    describe('events that need the operator (metric filters on the application log)', () => {
      const filters = () => Object.values(template.findResources('AWS::Logs::MetricFilter') as Record<string, Resource>);
      const filtersOf = (metricName: string) => filters().filter((f) => f.Properties.MetricTransformations[0].MetricName === metricName);
      const repoRoot = path.resolve(infraDir, '..');

      it.each([
        ['SignupLimitReached', 'SignupLimitReachedAlarm', ['{ $.message = "the limit of new accounts per day is reached*" }'], 1, 1, 1],
        ['FreeAiPoolExhausted', 'FreeAiPoolExhaustedAlarm', ['{ $.message = "the monthly pool of AI time of the free plan is used up*" }'], 1, 1, 1],
        ['LiveBoardCapReached', 'LiveBoardCapReachedAlarm', ['{ $.message = "too many live boards of the accounts on the free plan*" }'], 3, 1, 1],
      ])('%s: filter on the http, tick and sweep logs, hourly sum, alarm %s', (metric, alarmId, patterns, evaluationPeriods, datapoints, threshold) => {
        expect(filtersOf(metric)).toHaveLength(3);
        for (const f of filtersOf(metric)) {
          expect(patterns).toContain(f.Properties.FilterPattern);
          expect(f.Properties.MetricTransformations).toEqual([{ MetricNamespace: 'MeetUp', MetricName: metric, MetricValue: '1' }]);
        }
        expect(new Set(filtersOf(metric).map((f) => JSON.stringify(f.Properties.LogGroupName))).size).toBe(3);
        const props = alarm(alarmId).Properties;
        expect(props).toMatchObject({
          Namespace: 'MeetUp',
          MetricName: metric,
          Statistic: 'Sum',
          Period: 3600,
          EvaluationPeriods: evaluationPeriods,
          Threshold: threshold,
          ComparisonOperator: 'GreaterThanOrEqualToThreshold',
          TreatMissingData: 'notBreaching',
        });
        if (datapoints !== evaluationPeriods) expect(props.DatapointsToAlarm).toBe(datapoints);
        expect(props.AlarmDescription).toMatch(/[ぁ-ん]/);
        expect(props.AlarmDescription).toContain('cdk deploy -c');
      });

      it('AccountEraseFailed: erase failures of the sweep, once an hour (1 of 1) and still failing three hours running (3 of 3)', () => {
        const patterns = [
          '{ ($.message = "erasing an account failed*") || ($.message = "removing the tokens of an erased account failed*") || ($.message = "removing what is left of a deleted account failed*") }',
        ];
        expect(filtersOf('AccountEraseFailed')).toHaveLength(3);
        for (const f of filtersOf('AccountEraseFailed')) expect(patterns).toContain(f.Properties.FilterPattern);
        const first = alarm('AccountEraseFailedAlarm').Properties;
        expect(first).toMatchObject({ MetricName: 'AccountEraseFailed', Period: 3600, EvaluationPeriods: 1, Threshold: 1, TreatMissingData: 'notBreaching' });
        const persistent = alarm('AccountEraseStillFailingAlarm').Properties;
        expect(persistent).toMatchObject({ MetricName: 'AccountEraseFailed', Period: 3600, EvaluationPeriods: 3, DatapointsToAlarm: 3, Threshold: 1, TreatMissingData: 'notBreaching' });
      });

      it('BillingRefundNeeded: a payment that was taken for a subscription the system cancelled at once, every time (1 of 1), with what the operator does about it', () => {
        expect(filtersOf('BillingRefundNeeded')).toHaveLength(3);
        for (const f of filtersOf('BillingRefundNeeded')) {
          expect(f.Properties.FilterPattern).toBe('{ $.message = "a subscription was paid for and cancelled at once*" }');
          expect(f.Properties.MetricTransformations).toEqual([{ MetricNamespace: 'MeetUp', MetricName: 'BillingRefundNeeded', MetricValue: '1' }]);
        }
        expect(new Set(filtersOf('BillingRefundNeeded').map((f) => JSON.stringify(f.Properties.LogGroupName))).size).toBe(3);
        const props = alarm('BillingRefundNeededAlarm').Properties;
        expect(props).toMatchObject({ Namespace: 'MeetUp', MetricName: 'BillingRefundNeeded', Statistic: 'Sum', Period: 3600, EvaluationPeriods: 1, Threshold: 1, ComparisonOperator: 'GreaterThanOrEqualToThreshold', TreatMissingData: 'notBreaching' });
        expect(props.AlarmDescription).toContain('返金');
        expect(props.AlarmDescription).toContain('orgId');
      });

      it('creates exactly the five operator metrics and one more (admin refused), so the custom-metric cost in docs/cost-model.json is true', () => {
        const names = new Set(filters().map((f) => f.Properties.MetricTransformations[0].MetricName));
        expect([...names].sort()).toEqual(['AccountEraseFailed', 'AdminRequestsRefused', 'BillingRefundNeeded', 'FreeAiPoolExhausted', 'LiveBoardCapReached', 'SignupLimitReached']);
        expect(OPERATOR_LOG_FUNCTIONS).toEqual(['http', 'tick', 'sweep']);
      });

      // A renamed or reworded log line must not silently kill an alarm: the text the filter looks for has to be in src/.
      it.each(Object.entries(OPERATOR_LOG_LINES))('%s: every filtered text is still written by %s', (_name, { source, prefixes }) => {
        const text = fs.readFileSync(path.join(repoRoot, source), 'utf8');
        for (const prefix of prefixes) expect(text, `${source} no longer contains the log text "${prefix}"`).toMatch(new RegExp(`['"\`]${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
      });
    });

    it('raises alarms on sustained platform trouble: http throttles, API 5xx and DynamoDB throttles (2 of 3 five-minute periods)', () => {
      expect(alarm('HttpThrottledAlarm').Properties).toMatchObject({
        Namespace: 'AWS/Lambda',
        MetricName: 'Throttles',
        Dimensions: [{ Name: 'FunctionName', Value: { Ref: fns.http.id } }],
        Statistic: 'Sum',
        Period: 300,
        Threshold: 5,
        EvaluationPeriods: 3,
        DatapointsToAlarm: 2,
        TreatMissingData: 'notBreaching',
      });
      expect(alarm('ApiServerErrorsAlarm').Properties).toMatchObject({
        Namespace: 'AWS/ApiGateway',
        MetricName: '5xx',
        Statistic: 'Sum',
        Period: 300,
        Threshold: 10,
        EvaluationPeriods: 3,
        DatapointsToAlarm: 2,
        TreatMissingData: 'notBreaching',
      });
      const dynamo = alarm('DynamoThrottledAlarm').Properties;
      expect(dynamo).toMatchObject({ Threshold: 5, EvaluationPeriods: 3, DatapointsToAlarm: 2, TreatMissingData: 'notBreaching' });
      expect(JSON.stringify(dynamo.Metrics)).toContain('ReadThrottleEvents');
      expect(JSON.stringify(dynamo.Metrics)).toContain('WriteThrottleEvents');
    });
  });

  describe('outputs', () => {
    it('exposes SiteUrl, WsUrl (same origin), DistributionDomainName and TableName, and no webhook URL (its path is a secret: N4)', () => {
      const outputs = template.findOutputs('*') as Record<string, { Value: unknown }>;
      expect(Object.keys(outputs).sort()).toEqual(['AlarmTopicArn', 'DistributionDomainName', 'SiteUrl', 'TableName', 'WsUrl']);
      expect(JSON.stringify(outputs)).not.toContain('webhooks');
      expect(render(outputs.SiteUrl!.Value)).toBe('https://${Distribution.DomainName}');
      expect(render(outputs.WsUrl!.Value)).toBe('wss://${Distribution.DomainName}/ws');
      expect(render(outputs.DistributionDomainName!.Value)).toBe('${Distribution.DomainName}');
      expect(render(outputs.TableName!.Value)).toBe('${Table}');
    });

    it('names the raw API Gateway endpoints in no output (they refuse requests without the origin secret anyway)', () => {
      const outputs = JSON.stringify(template.findOutputs('*'));
      expect(outputs).not.toContain('execute-api');
    });
  });

  it('creates no budget unless a notification e-mail (budgetEmail or alarmEmail) is configured', () => {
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

  it('pointInTimeRecovery=false turns PITR off; deletion protection stays', () => {
    synth({ pointInTimeRecovery: false }).hasResourceProperties('AWS::DynamoDB::Table', {
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: false },
      DeletionProtectionEnabled: true,
    });
  });

  it('presenceEnabled=false is passed to the functions', () => {
    for (const { fn } of Object.values(appFunctions(synth({ presenceEnabled: false })))) {
      expect(fn.Properties.Environment.Variables.PRESENCE_ENABLED).toBe('false');
    }
  });

  it('notionResults=false is passed to the functions', () => {
    for (const { fn } of Object.values(appFunctions(synth({ notionResults: false })))) {
      expect(fn.Properties.Environment.Variables.NOTION_RESULTS_ENABLED).toBe('false');
      expect(fn.Properties.Environment.Variables.NOTION_EMBED_ENABLED).toBe('false');
    }
  });

  describe('notionEmbed=true (ADR-18: the board inside the Notion page)', () => {
    const embedded = synth({ notionEmbed: true });
    const STRICT_CSP =
      "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
    const policyOf = (template: Template, behavior: any) =>
      (template.findResources('AWS::CloudFront::ResponseHeadersPolicy') as Record<string, Resource>)[behavior.ResponseHeadersPolicyId.Ref]!.Properties.ResponseHeadersPolicyConfig;

    it('is passed to the functions', () => {
      for (const { fn } of Object.values(appFunctions(embedded))) {
        expect(fn.Properties.Environment.Variables.NOTION_EMBED_ENABLED).toBe('true');
        expect(fn.Properties.Environment.Variables.NOTION_RESULTS_ENABLED).toBe('true');
      }
    });

    it('names exactly the Notion web app as the one origin that may frame the board', () => {
      expect(NOTION_FRAME_ANCESTORS).toEqual(['https://www.notion.so']);
      expect(framableContentSecurityPolicy(['https://a.example', 'https://b.example'])).toBe(
        "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors https://a.example https://b.example; base-uri 'none'; form-action 'none'",
      );
    });

    it('lets the pages of the site be framed by Notion only: frame-ancestors names it, X-Frame-Options is gone, every other header stays', () => {
      const site = policyOf(embedded, distributionConfig(embedded).DefaultCacheBehavior);
      expect(site.SecurityHeadersConfig).toEqual({
        ContentSecurityPolicy: {
          ContentSecurityPolicy:
            "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors https://www.notion.so; base-uri 'none'; form-action 'none'",
          Override: true,
        },
        StrictTransportSecurity: { AccessControlMaxAgeSec: 63072000, IncludeSubdomains: true, Override: true },
        ContentTypeOptions: { Override: true },
        ReferrerPolicy: { ReferrerPolicy: 'no-referrer', Override: true },
      });
      expect(site.CustomHeadersConfig.Items).toEqual([{ Header: 'Permissions-Policy', Value: PERMISSIONS_POLICY, Override: true }]);
    });

    it('lets nothing but the board be framed: the account screen and the pages a sign-in ends on keep DENY and frame-ancestors none (security review, L4)', () => {
      // Every page of the site but the board itself.
      const pages = fs.readdirSync(path.resolve(infraDir, '..', 'web')).filter((name) => name.endsWith('.html') && name !== 'index.html').map((name) => `/${name}`).sort();
      expect(pages).toEqual(['/account.html', '/connect-failed.html', '/connected.html', '/demo.html', '/privacy.html', '/terms.html', '/tokushoho.html', '/welcome.en.html', '/welcome.html']);
      // (The demo of the landing page is framed by the site itself, with or without the embedded board: see above.)
      expect([...UNFRAMED_PAGES, ...SELF_FRAMED_PAGES].sort()).toEqual(pages);
      const behaviors = distributionConfig(embedded).CacheBehaviors as any[];
      const site = distributionConfig(embedded).DefaultCacheBehavior;
      for (const page of UNFRAMED_PAGES) {
        const behavior = behaviors.find((b) => b.PathPattern === page)!;
        const { SecurityHeadersConfig, CustomHeadersConfig } = policyOf(embedded, behavior);
        expect(SecurityHeadersConfig.ContentSecurityPolicy.ContentSecurityPolicy).toBe(STRICT_CSP);
        expect(SecurityHeadersConfig.FrameOptions).toEqual({ FrameOption: 'DENY', Override: true });
        // Otherwise it is served like the rest of the site: from the bucket, cached, by GET and HEAD.
        expect(CustomHeadersConfig.Items).toEqual([{ Header: 'Permissions-Policy', Value: PERMISSIONS_POLICY, Override: true }]);
        const { PathPattern: _path, ResponseHeadersPolicyId: _policy, ...served } = behavior;
        const { ResponseHeadersPolicyId: _sitePolicy, ...siteServed } = site;
        expect(served).toEqual(siteServed);
      }
      // Without the embedded board every page is unframable by the site's own policy: no behaviour is added.
      expect((distributionConfig(synth()).CacheBehaviors as any[]).map((b) => b.PathPattern).sort()).toEqual(['/api/*', '/demo.html', '/webhooks/*', '/ws']);
    });

    it('keeps API, webhook and WebSocket answers unframable', () => {
      const behaviors = (distributionConfig(embedded).CacheBehaviors as any[]).filter((b) => !b.PathPattern.endsWith('.html'));
      expect(behaviors).toHaveLength(3);
      for (const behavior of behaviors) {
        const { SecurityHeadersConfig } = policyOf(embedded, behavior);
        expect(SecurityHeadersConfig.ContentSecurityPolicy.ContentSecurityPolicy).toBe(STRICT_CSP);
        expect(SecurityHeadersConfig.FrameOptions).toEqual({ FrameOption: 'DENY', Override: true });
      }
    });

    it('changes nothing else of the stack, and nothing at all while it is off', () => {
      const strip = (template: Template): string =>
        JSON.stringify(template.toJSON(), (key, value) => {
          if (key === 'SecurityHeadersConfig' || key === 'NOTION_EMBED_ENABLED') return undefined;
          // (The behaviours of the pages that stay unframable, and the policy they are served with.)
          if (key === 'CacheBehaviors') return (value as any[]).filter((b) => !UNFRAMED_PAGES.includes(b.PathPattern));
          if (value && typeof value === 'object' && !Array.isArray(value)) return Object.fromEntries(Object.entries(value).filter(([id]) => !id.startsWith('PageHeaders')));
          return value;
        });
      expect(strip(embedded)).toBe(strip(synth()));
      expect(synth({ notionEmbed: false }).toJSON()).toEqual(synth().toJSON());
      const site = policyOf(synth(), distributionConfig(synth()).DefaultCacheBehavior);
      expect(site.SecurityHeadersConfig.ContentSecurityPolicy.ContentSecurityPolicy).toBe(STRICT_CSP);
      expect(site.SecurityHeadersConfig.FrameOptions).toEqual({ FrameOption: 'DENY', Override: true });
    });
  });

  it('reserved concurrency is configurable per function, 0 meaning none', () => {
    const fns = appFunctions(synth({ httpConcurrency: 5, wsConcurrency: 0, tickConcurrency: 3, sweepConcurrency: 2 }));
    expect(fns.http.fn.Properties.ReservedConcurrentExecutions).toBe(5);
    expect(fns.ws.fn.Properties).not.toHaveProperty('ReservedConcurrentExecutions');
    expect(fns.tick.fn.Properties.ReservedConcurrentExecutions).toBe(3);
    expect(fns.sweep.fn.Properties.ReservedConcurrentExecutions).toBe(2);
  });

  it('the tick queue never delivers more messages at once than the tick function may run', () => {
    synth().hasResourceProperties('AWS::Lambda::EventSourceMapping', { ScalingConfig: { MaximumConcurrency: 10 } });
    synth({ tickConcurrency: 2 }).hasResourceProperties('AWS::Lambda::EventSourceMapping', { ScalingConfig: { MaximumConcurrency: 2 } });
    // SQS accepts 2 at the least: with a reservation of 1, or none, the mapping is left unlimited.
    for (const tickConcurrency of [1, 0]) {
      const mapping = Object.values(synth({ tickConcurrency }).findResources('AWS::Lambda::EventSourceMapping') as Record<string, Resource>)[0]!;
      expect(mapping.Properties).not.toHaveProperty('ScalingConfig');
    }
  });

  it('throttle classes of the webhook and admin routes are configurable', () => {
    synth({ webhookRateLimit: 2, webhookBurstLimit: 4, adminRateLimit: 0.5, adminBurstLimit: 3 }).hasResourceProperties(
      'AWS::ApiGatewayV2::Stage',
      {
        StageName: '$default',
        RouteSettings: {
          'ANY /api/admin/{proxy+}': { ThrottlingRateLimit: 0.5, ThrottlingBurstLimit: 3 },
          'POST /webhooks/notion/{token}': { ThrottlingRateLimit: 2, ThrottlingBurstLimit: 4 },
        },
      },
    );
  });

  it('alarmEmail subscribes that address to the (TLS-only) alarm topic; the topic and the output exist without it', () => {
    const template = synth({ alarmEmail: 'ops@example.com' });
    template.resourceCountIs('AWS::SNS::Topic', 1);
    template.resourceCountIs('AWS::SNS::Subscription', 1);
    template.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: 'ops@example.com' });
    const topicId = Object.keys(template.findResources('AWS::SNS::Topic'))[0]!;
    const alarms = Object.values(template.findResources('AWS::CloudWatch::Alarm') as Record<string, Resource>);
    expect(alarms).toHaveLength(16);
    for (const { Properties } of alarms) expect(Properties.AlarmActions).toEqual([{ Ref: topicId }]);
    const policy = Object.values(template.findResources('AWS::SNS::TopicPolicy') as Record<string, Resource>)[0]!;
    expect(JSON.stringify(policy.Properties.PolicyDocument)).toContain('"aws:SecureTransport":"false"');
    expect(Object.keys(template.findOutputs('*'))).toContain('AlarmTopicArn');
    // The address is in the template only as the subscription endpoint (and not in the alarms).
    expect(JSON.stringify(template.toJSON()).split('ops@example.com')).toHaveLength(2);
  });

  it('the budget notifies the alarm topic as well, but does not mail one address twice', () => {
    const both = synth({ alarmEmail: 'ops@example.com', budgetEmail: 'billing@example.com' });
    both.hasResourceProperties('AWS::Budgets::Budget', {
      NotificationsWithSubscribers: [
        { Notification: Match.objectLike({ NotificationType: 'ACTUAL' }), Subscribers: [{ SubscriptionType: 'EMAIL', Address: 'billing@example.com' }, { SubscriptionType: 'SNS', Address: Match.anyValue() }] },
        { Notification: Match.objectLike({ NotificationType: 'FORECASTED' }), Subscribers: [{ SubscriptionType: 'EMAIL', Address: 'billing@example.com' }, { SubscriptionType: 'SNS', Address: Match.anyValue() }] },
      ],
    });
    const policy = Object.values(both.findResources('AWS::SNS::TopicPolicy') as Record<string, Resource>)[0]!;
    expect(JSON.stringify(policy.Properties.PolicyDocument)).toContain('budgets.amazonaws.com');
    const same = synth({ alarmEmail: 'ops@example.com', budgetEmail: 'ops@example.com' });
    same.hasResourceProperties('AWS::Budgets::Budget', {
      NotificationsWithSubscribers: [
        { Notification: Match.objectLike({ NotificationType: 'ACTUAL' }), Subscribers: [{ SubscriptionType: 'SNS', Address: Match.anyValue() }] },
        { Notification: Match.objectLike({ NotificationType: 'FORECASTED' }), Subscribers: [{ SubscriptionType: 'SNS', Address: Match.anyValue() }] },
      ],
    });
    // Only alarmEmail: the budget exists and notifies the topic alone.
    synth({ alarmEmail: 'ops@example.com' }).resourceCountIs('AWS::Budgets::Budget', 1);
  });

  it('domainName + certificateArn put the site on a custom domain with TLS 1.2 as the minimum (SEC-6)', () => {
    const certificateArn = 'arn:aws:acm:us-east-1:111111111111:certificate/0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9';
    const template = synth({ domainName: 'board.example.com', certificateArn });
    const dist = distributionConfig(template);
    expect(dist.Aliases).toEqual(['board.example.com']);
    expect(dist.ViewerCertificate).toEqual({
      AcmCertificateArn: certificateArn,
      MinimumProtocolVersion: 'TLSv1.2_2021',
      SslSupportMethod: 'sni-only',
    });
    const outputs = template.findOutputs('*') as Record<string, { Value: unknown }>;
    expect(outputs.SiteUrl!.Value).toBe('https://board.example.com');
    expect(outputs.WsUrl!.Value).toBe('wss://board.example.com/ws');
    expect(render(outputs.DistributionDomainName!.Value)).toBe('${Distribution.DomainName}');
    for (const { fn } of Object.values(appFunctions(template))) {
      expect(fn.Properties.Environment.Variables.PUBLIC_BASE_URL).toBe('https://board.example.com');
    }
  });

  it('a web ACL is attached to the distribution when its ARN is given', () => {
    const arn = 'arn:aws:wafv2:us-east-1:111111111111:global/webacl/meet-up/abc';
    expect(distributionConfig(synth({ wafEnabled: true }, 'ap-northeast-1', arn)).WebACLId).toBe(arn);
  });

  describe('the WAF stack (second audit, N5)', () => {
    const app = new App();
    const stack = new MeetUpWafStack(app, 'Waf', {
      env: { account: '111111111111', region: 'us-east-1' },
      rateLimits: { general: 750, webhook: 400, signin: 30, ws: 200, admin: 20 },
    });
    const template = Template.fromStack(stack);
    const acl = (): Record<string, any> => Object.values(template.findResources('AWS::WAFv2::WebACL') as Record<string, Resource>)[0]!.Properties;
    const rule = (name: string): Record<string, any> => (acl().Rules as Array<Record<string, any>>).find((r) => r.Name === name)!;
    /** Third audit, I1: a rate rule answers 429 with the app's own error code and a Retry-After. */
    const tooMany = { Block: { CustomResponse: { ResponseCode: 429, CustomResponseBodyKey: 'rateLimited', ResponseHeaders: [{ Name: 'Retry-After', Value: '30' }] } } };
    const startsWith = (prefix: string) => ({
      ByteMatchStatement: {
        FieldToMatch: { UriPath: {} },
        PositionalConstraint: 'STARTS_WITH',
        SearchString: prefix,
        // Third audit, I2: compared after decoding and normalising, so `/api/%61dmin/` is the admin class.
        TextTransformations: [
          { Priority: 0, Type: 'URL_DECODE' },
          { Priority: 1, Type: 'NORMALIZE_PATH' },
        ],
      },
    });

    it('holds one CloudFront web ACL that allows by default', () => {
      template.resourceCountIs('AWS::WAFv2::WebACL', 1);
      expect(acl()).toMatchObject({ Scope: 'CLOUDFRONT', DefaultAction: { Allow: {} } });
      expect(stack.resolve(stack.webAclArn)).toEqual({ 'Fn::GetAtt': [expect.stringMatching(/^WebAcl/), 'Arn'] });
    });

    it('has seven rules with distinct priorities, in this order', () => {
      expect((acl().Rules as Array<Record<string, any>>).map((r) => [r.Priority, r.Name])).toEqual([
        [0, 'RateLimitAdminPerIp'],
        [1, 'RateLimitWebhookPerIp'],
        [2, 'RateLimitSigninPerIp'],
        [3, 'RateLimitWsPerIp'],
        [4, 'RateLimitPerIp'],
        [5, 'AWSManagedRulesKnownBadInputsRuleSet'],
        [6, 'AWSManagedRulesCommonRuleSet'],
      ]);
    });

    it('the webhook class holds only /webhooks/: it no longer matches the sign-in routes or /api/join', () => {
      expect(rule('RateLimitWebhookPerIp')).toMatchObject({
        Action: tooMany,
        Statement: { RateBasedStatement: { Limit: 400, AggregateKeyType: 'IP', EvaluationWindowSec: 300, ScopeDownStatement: startsWith('/webhooks/') } },
      });
      const text = JSON.stringify(rule('RateLimitWebhookPerIp'));
      expect(text).not.toContain('/oauth/');
      expect(text).not.toContain('/api/join');
    });

    it('the sign-in routes and the first step of joining have a rate rule of their own, with the configured limit (security review, M3)', () => {
      expect(rule('RateLimitSigninPerIp')).toMatchObject({
        Action: tooMany,
        Statement: {
          RateBasedStatement: {
            Limit: 30,
            AggregateKeyType: 'IP',
            EvaluationWindowSec: 300,
            ScopeDownStatement: { OrStatement: { Statements: [startsWith('/oauth/'), startsWith('/api/join')] } },
          },
        },
      });
    });

    it.each([
      ['RateLimitAdminPerIp', 20, '/api/admin/'],
      ['RateLimitWsPerIp', 200, '/ws'],
    ])('%s blocks an IP above %i requests per 5 minutes to %s', (name, limit, prefix) => {
      expect(rule(name)).toMatchObject({
        Action: tooMany,
        Statement: {
          RateBasedStatement: { Limit: limit, AggregateKeyType: 'IP', EvaluationWindowSec: 300, ScopeDownStatement: startsWith(prefix) },
        },
      });
    });

    it('the general rate limit covers exactly what the four classes do not', () => {
      expect(WAF_PATH_CLASSES).toEqual({ admin: ['/api/admin/'], webhook: ['/webhooks/'], signin: ['/oauth/', '/api/join'], ws: ['/ws'] });
      expect(rule('RateLimitPerIp')).toMatchObject({
        Action: tooMany,
        Statement: {
          RateBasedStatement: {
            Limit: 750,
            AggregateKeyType: 'IP',
            EvaluationWindowSec: 300,
            ScopeDownStatement: {
              NotStatement: { Statement: { OrStatement: { Statements: [startsWith('/api/admin/'), startsWith('/webhooks/'), startsWith('/oauth/'), startsWith('/api/join'), startsWith('/ws')] } } },
            },
          },
        },
      });
    });

    it('answers a rate-limited address like the app does: 429, JSON `rate_limited`, Retry-After (third audit, I1)', () => {
      expect(acl().CustomResponseBodies).toEqual({ rateLimited: { ContentType: 'APPLICATION_JSON', Content: '{"error":"rate_limited"}' } });
      expect(JSON.parse(acl().CustomResponseBodies.rateLimited.Content)).toEqual({ error: 'rate_limited' });
      const rateRules = (acl().Rules as Array<Record<string, any>>).filter((r) => r.Statement.RateBasedStatement);
      expect(rateRules).toHaveLength(5);
      for (const r of rateRules) expect([r.Name, r.Action]).toEqual([r.Name, tooMany]);
    });

    it('classes a path by what it means, not by how it was spelled: every prefix match decodes and normalises first (third audit, I2)', () => {
      const matches: Array<Record<string, any>> = [];
      const collect = (node: unknown): void => {
        if (typeof node !== 'object' || node === null) return;
        for (const [key, value] of Object.entries(node)) {
          if (key === 'ByteMatchStatement') matches.push(value as Record<string, any>);
          else collect(value);
        }
      };
      collect(acl().Rules);
      // Three classes, each once on its own and once in the negation of the general rule.
      expect(matches.map((m) => m.SearchString).sort()).toEqual(['/api/admin/', '/api/admin/', '/api/join', '/api/join', '/oauth/', '/oauth/', '/webhooks/', '/webhooks/', '/ws', '/ws']);
      for (const match of matches) {
        expect(match).toEqual(startsWith(match.SearchString).ByteMatchStatement);
        // No lower-casing: `/api/Admin/` is not an admin route anywhere behind the distribution.
        expect(match.TextTransformations.map((t: { Type: string }) => t.Type)).toEqual(['URL_DECODE', 'NORMALIZE_PATH']);
      }
    });

    it('blocks the known bad inputs, and only counts the common rule set (it would refuse the transcript ingest)', () => {
      expect(rule('AWSManagedRulesKnownBadInputsRuleSet')).toMatchObject({
        OverrideAction: { None: {} },
        Statement: { ManagedRuleGroupStatement: { VendorName: 'AWS', Name: 'AWSManagedRulesKnownBadInputsRuleSet' } },
      });
      expect(rule('AWSManagedRulesCommonRuleSet')).toMatchObject({
        OverrideAction: { Count: {} },
        Statement: { ManagedRuleGroupStatement: { VendorName: 'AWS', Name: 'AWSManagedRulesCommonRuleSet' } },
      });
      for (const name of ['AWSManagedRulesKnownBadInputsRuleSet', 'AWSManagedRulesCommonRuleSet']) expect(rule(name)).not.toHaveProperty('Action');
    });

    it('never samples requests (a sampled webhook request would record the secret path), and logs nowhere', () => {
      const configs = [acl().VisibilityConfig, ...(acl().Rules as Array<Record<string, any>>).map((r) => r.VisibilityConfig)];
      expect(configs).toHaveLength(8);
      for (const config of configs) expect(config).toMatchObject({ SampledRequestsEnabled: false, CloudWatchMetricsEnabled: true });
      expect(new Set(configs.map((c) => c.MetricName)).size).toBe(8);
      template.resourceCountIs('AWS::WAFv2::LoggingConfiguration', 0);
    });
  });

  describe('API Gateway access logs (second audit, N10e)', () => {
    const stages = (template: Template): Record<string, Record<string, any>> =>
      Object.fromEntries(
        Object.values(template.findResources('AWS::ApiGatewayV2::Stage') as Record<string, Resource>).map((stage) => [stage.Properties.StageName, stage]),
      );

    it('are on by default: both stages log JSON lines to their own 30-day log group', () => {
      const template = synth();
      const byName = stages(template);
      const groups = template.findResources('AWS::Logs::LogGroup') as Record<string, Resource>;
      for (const [stageName, groupName, format] of [
        ['$default', 'HttpAccessLogs', ACCESS_LOG_FORMAT.http],
        ['prod', 'WsAccessLogs', ACCESS_LOG_FORMAT.ws],
      ] as const) {
        const settings = byName[stageName]!.Properties.AccessLogSettings;
        expect(settings.Format).toBe(format);
        const groupId = settings.DestinationArn['Fn::GetAtt'][0] as string;
        expect(groupId).toMatch(new RegExp(`^${groupName}`));
        expect(groups[groupId]!.Properties.RetentionInDays).toBe(30);
      }
    });

    it('log time, source IP, route key, status and latency - never the path, the query string or a header', () => {
      expect(JSON.parse(ACCESS_LOG_FORMAT.http)).toEqual({
        time: '$context.requestTime',
        ip: '$context.identity.sourceIp',
        routeKey: '$context.routeKey',
        status: '$context.status',
        latencyMs: '$context.responseLatency',
      });
      expect(JSON.parse(ACCESS_LOG_FORMAT.ws)).toEqual({
        time: '$context.requestTime',
        ip: '$context.identity.sourceIp',
        routeKey: '$context.routeKey',
        status: '$context.status',
        latencyMs: '$context.integrationLatency',
      });
      for (const format of Object.values(ACCESS_LOG_FORMAT)) {
        expect(format).not.toMatch(/path|query|header|authoriz|body|domain/i);
      }
    });

    it('give API Gateway the role a WebSocket stage needs to write logs, kept when the stack goes', () => {
      const template = synth();
      const accounts = template.findResources('AWS::ApiGateway::Account') as Record<string, Resource>;
      expect(Object.keys(accounts)).toHaveLength(1);
      const [accountId, account] = Object.entries(accounts)[0]!;
      expect(account.DeletionPolicy).toBe('Retain');
      const roleId = account.Properties.CloudWatchRoleArn['Fn::GetAtt'][0] as string;
      const role = (template.findResources('AWS::IAM::Role') as Record<string, Resource>)[roleId]!;
      expect(role.DeletionPolicy).toBe('Retain');
      expect(role.Properties.AssumeRolePolicyDocument.Statement).toEqual([
        { Action: 'sts:AssumeRole', Effect: 'Allow', Principal: { Service: 'apigateway.amazonaws.com' } },
      ]);
      expect(role.Properties.ManagedPolicyArns.map(render)).toEqual([
        'arn:${AWS::Partition}:iam::aws:policy/service-role/AmazonAPIGatewayPushToCloudWatchLogs',
      ]);
      expect(stages(template).prod!.DependsOn).toContain(accountId);
    });

    it('are off with accessLogs=false: no access-log group, no account setting, no role', () => {
      const template = synth({ accessLogs: false });
      for (const stage of Object.values(stages(template))) expect(stage.Properties).not.toHaveProperty('AccessLogSettings');
      template.resourceCountIs('AWS::ApiGateway::Account', 0);
      const groups = Object.keys(template.findResources('AWS::Logs::LogGroup'));
      expect(groups.filter((id) => id.includes('AccessLogs'))).toEqual([]);
      expect(Object.keys(template.findResources('AWS::IAM::Role')).filter((id) => id.startsWith('ApiGatewayPushLogsRole'))).toEqual([]);
    });
  });

  it('bedrockRegion / bedrockRegions pin the Bedrock policy to those regions', () => {
    const resources = (config: Partial<StackConfig>): string[] => {
      const template = synth(config);
      return statementsFor(template, appFunctions(template).tick.fn)
        .filter((s) => asArray(s.Action).includes('bedrock:InvokeModel'))
        .flatMap((s) => asArray(s.Resource).map(render));
    };
    expect(resources({ bedrockRegion: 'us-west-2' })).toEqual([
      'arn:${AWS::Partition}:bedrock:us-west-2::foundation-model/anthropic.*',
      'arn:${AWS::Partition}:bedrock:us-west-2:${AWS::AccountId}:inference-profile/*anthropic.*',
    ]);
    expect(resources({ bedrockRegion: 'us-west-2', bedrockRegions: ['ap-northeast-1', 'ap-northeast-3'] })).toEqual([
      'arn:${AWS::Partition}:bedrock:ap-northeast-1::foundation-model/anthropic.*',
      'arn:${AWS::Partition}:bedrock:ap-northeast-3::foundation-model/anthropic.*',
      'arn:${AWS::Partition}:bedrock:ap-northeast-1:${AWS::AccountId}:inference-profile/*anthropic.*',
      'arn:${AWS::Partition}:bedrock:ap-northeast-3:${AWS::AccountId}:inference-profile/*anthropic.*',
    ]);
  });

  it('llmProvider=anthropic gives tick the API key parameter instead of any Bedrock permission', () => {
    const template = synth({ llmProvider: 'anthropic' });
    const fns = appFunctions(template);
    const tick = statementsFor(template, fns.tick.fn);
    expect(actionsOf(tick).filter((a) => a.startsWith('bedrock'))).toEqual([]);
    expect(fns.tick.fn.Properties.Environment.Variables.SECRET_NAMES).toBe('notion-token,anthropic-api-key');
    const ssm = tick.find((s) => asArray(s.Action).includes('ssm:GetParameters'))!;
    expect(asArray(ssm.Resource).map(render)).toEqual([
      'arn:${AWS::Partition}:ssm:ap-northeast-1:111111111111:parameter/meet-up/notion-token',
      'arn:${AWS::Partition}:ssm:ap-northeast-1:111111111111:parameter/meet-up/anthropic-api-key',
    ]);
    // Nobody else gets it.
    for (const name of ['http', 'ws', 'sweep'] as const) {
      expect(fns[name].fn.Properties.Environment.Variables.SECRET_NAMES).not.toContain('anthropic');
      expect(JSON.stringify(statementsFor(template, fns[name].fn))).not.toContain('anthropic-api-key');
    }
  });

  describe('Slack huddles', () => {
    const SLACK = { slackTeamId: 'T012ABCDE', slackAppId: 'A0XYZ9' };
    const SLACK_ROUTE = 'POST /webhooks/slack/events';
    const parameter = (name: string) => `arn:\${AWS::Partition}:ssm:ap-northeast-1:111111111111:parameter/meet-up/${name}`;
    const readable = (template: Template, fn: Resource): string[] =>
      asArray(statementsFor(template, fn).find((s) => asArray(s.Action).includes('ssm:GetParameters'))!.Resource).map(render);
    const routeKeys = (template: Template): string[] =>
      Object.values(template.findResources('AWS::ApiGatewayV2::Route') as Record<string, Resource>)
        .map((r) => r.Properties.RouteKey as string)
        .filter((key) => !key.startsWith('$'))
        .sort();

    it('are off by default: no route, no function names or may read a Slack secret, none is told a workspace', () => {
      const template = synth();
      const fns = appFunctions(template);
      expect(routeKeys(template)).toEqual(['ANY /api/admin/{proxy+}', 'ANY /api/{proxy+}', 'POST /webhooks/notion/{token}']);
      for (const { fn } of Object.values(fns)) {
        expect(JSON.stringify(fn.Properties.Environment.Variables)).not.toMatch(/slack/i);
        expect(JSON.stringify(statementsFor(template, fn))).not.toMatch(/slack/i);
      }
      expect(JSON.stringify(template.toJSON())).not.toMatch(/slack/i);
    });

    it('with a workspace and an app: the events route goes to the http Lambda, throttled like the Notion webhook with a bucket of its own', () => {
      const template = synth({ ...SLACK, webhookRateLimit: 3, webhookBurstLimit: 7 });
      const fns = appFunctions(template);
      expect(routeKeys(template)).toEqual(['ANY /api/admin/{proxy+}', 'ANY /api/{proxy+}', 'POST /webhooks/notion/{token}', SLACK_ROUTE]);
      const routes = template.findResources('AWS::ApiGatewayV2::Route') as Record<string, Resource>;
      const [routeId, route] = Object.entries(routes).find(([, r]) => r.Properties.RouteKey === SLACK_ROUTE)!;
      const integrationId = JSON.stringify(route.Properties.Target).match(/"Ref":"([^"]+)"/)![1]!;
      expect((template.findResources('AWS::ApiGatewayV2::Integration') as Record<string, Resource>)[integrationId]!.Properties).toMatchObject({
        IntegrationType: 'AWS_PROXY',
        PayloadFormatVersion: '2.0',
        IntegrationUri: { 'Fn::GetAtt': [fns.http.id, 'Arn'] },
      });
      // No authorizer could check a Slack signature: the function does, before anything else.
      expect(route.Properties.AuthorizationType).toBe('NONE');
      const stage = Object.values(template.findResources('AWS::ApiGatewayV2::Stage', { Properties: { StageName: '$default' } }) as Record<string, Resource>)[0]!;
      expect(stage.Properties.RouteSettings).toEqual({
        'ANY /api/admin/{proxy+}': { ThrottlingRateLimit: 1, ThrottlingBurstLimit: 5 },
        'POST /webhooks/notion/{token}': { ThrottlingRateLimit: 3, ThrottlingBurstLimit: 7 },
        [SLACK_ROUTE]: { ThrottlingRateLimit: 3, ThrottlingBurstLimit: 7 },
      });
      // Route settings may only name routes that exist.
      expect(stage.DependsOn).toContain(routeId);
    });

    it('gives http the signing secret and the bot token, tick the bot token, ws and sweep nothing (SEC-8)', () => {
      const template = synth(SLACK);
      const fns = appFunctions(template);
      const names = (name: keyof typeof fns) => fns[name].fn.Properties.Environment.Variables.SECRET_NAMES;
      expect(names('http')).toBe('admin-key,notion-token,origin-secret,slack-signing-secret,slack-bot-token');
      expect(names('tick')).toBe('notion-token,slack-bot-token');
      expect(names('ws')).toBe('origin-secret');
      expect(names('sweep')).toBe('notion-token');
      expect(readable(template, fns.http.fn)).toEqual(
        ['admin-key', 'notion-token', 'origin-secret', 'slack-signing-secret', 'slack-bot-token'].map(parameter),
      );
      expect(readable(template, fns.tick.fn)).toEqual(['notion-token', 'slack-bot-token'].map(parameter));
      // The secret that makes an event trusted is the http function's alone.
      expect(JSON.stringify(statementsFor(template, fns.tick.fn))).not.toContain('slack-signing-secret');
      for (const name of ['ws', 'sweep'] as const) expect(JSON.stringify(statementsFor(template, fns[name].fn))).not.toMatch(/slack/i);
    });

    it("lets http and tick (not sweep) use the orgs' Slack connections as well: decrypt, and for http encrypt, with provider slack", () => {
      const template = synth(SLACK);
      const fns = appFunctions(template);
      const providers = (name: keyof typeof fns, action: string): unknown[] =>
        statementsFor(template, fns[name].fn)
          .filter((s) => asArray(s.Action).includes(action) && render(s.Resource) === '${ConnectionsKey.Arn}')
          .map((s) => (s.Condition as Record<string, Record<string, unknown>>).StringEquals!['kms:EncryptionContext:provider']);
      expect(providers('http', 'kms:Decrypt')).toEqual([['notion', 'slack']]);
      expect(providers('http', 'kms:Encrypt')).toEqual([['notion', 'slack']]);
      expect(providers('tick', 'kms:Decrypt')).toEqual([['notion', 'slack']]);
      expect(providers('tick', 'kms:Encrypt')).toEqual([]);
      expect(providers('sweep', 'kms:Decrypt')).toEqual([['notion']]);
      expect(providers('ws', 'kms:Decrypt')).toEqual([]);
    });

    it('goes together with the Anthropic API key of the tick function', () => {
      const fns = appFunctions(synth({ ...SLACK, llmProvider: 'anthropic' }));
      expect(fns.tick.fn.Properties.Environment.Variables.SECRET_NAMES).toBe('notion-token,anthropic-api-key,slack-bot-token');
    });

    it('tells only the http function whose events count, and puts no Slack secret into any environment or the template', () => {
      const template = synth(SLACK);
      const fns = appFunctions(template);
      expect(fns.http.fn.Properties.Environment.Variables).toMatchObject({ SLACK_TEAM_ID: 'T012ABCDE', SLACK_APP_ID: 'A0XYZ9' });
      for (const name of ['ws', 'tick', 'sweep'] as const) {
        expect(Object.keys(fns[name].fn.Properties.Environment.Variables).filter((key) => key.startsWith('SLACK'))).toEqual([]);
      }
      for (const { fn } of Object.values(fns)) {
        const env = fn.Properties.Environment.Variables as Record<string, unknown>;
        expect(Object.keys(env).filter((key) => /KEY|TOKEN|PASSWORD|SIGNING/i.test(key))).toEqual([]);
      }
      // Parameters are read at run time: the stack neither creates nor resolves them.
      expect(Object.keys(template.findResources('AWS::SSM::Parameter'))).toEqual([]);
      expect(JSON.stringify(template.toJSON())).not.toMatch(/resolve:ssm|xoxb-/);
      expect(Object.keys(template.findParameters('*')).filter((id) => /slack/i.test(id))).toEqual([]);
    });

    it('keeps the tick function free of what only the http function needs, and the other way round', () => {
      const fns = appFunctions(synth({ ...SLACK, llmToolChoice: 'auto' }));
      expect(fns.tick.fn.Properties.Environment.Variables).toMatchObject({ LLM_TOOL_CHOICE: 'auto' });
      expect(fns.http.fn.Properties.Environment.Variables).not.toHaveProperty('LLM_TOOL_CHOICE');
    });

    it('cannot be half configured', () => {
      expect(() => synth({ slackTeamId: 'T012ABCDE' })).toThrow('slackTeamId and slackAppId must be given together');
      expect(() => synth({ slackAppId: 'A0XYZ9' })).toThrow('slackTeamId and slackAppId must be given together');
    });

    it('needs no change at the edge: /webhooks/* already reaches the API uncached with every viewer header, in the webhook class of the WAF', () => {
      const template = synth(SLACK);
      const distribution = Object.values(template.findResources('AWS::CloudFront::Distribution') as Record<string, Resource>)[0]!;
      const behavior = (distribution.Properties.DistributionConfig.CacheBehaviors as Array<Record<string, any>>).find((b) => b.PathPattern === '/webhooks/*')!;
      // CachingDisabled and AllViewerExceptHostHeader (AWS managed policies).
      expect(behavior.CachePolicyId).toBe('4135ea2d-6df8-44a3-9df3-4b5a84be39ad');
      expect(behavior.OriginRequestPolicyId).toBe('b689b0a8-53d0-40ab-baf2-68738e2966ac');
      expect(WAF_PATH_CLASSES.webhook.some((prefix) => '/webhooks/slack/events'.startsWith(prefix))).toBe(true);
    });
  });

  describe('paid subscriptions (Stripe)', () => {
    const PRICES = { stripePricePersonal: 'price_1Personal', stripePriceTeam: 'price_1Team', stripePriceBusiness: 'price_1Business' };
    const STRIPE_ROUTE = 'POST /webhooks/stripe';
    const parameter = (name: string) => `arn:\${AWS::Partition}:ssm:ap-northeast-1:111111111111:parameter/meet-up/${name}`;
    const readable = (template: Template, fn: Resource): string[] =>
      asArray(statementsFor(template, fn).find((s) => asArray(s.Action).includes('ssm:GetParameters'))!.Resource).map(render);
    const routeKeys = (template: Template): string[] =>
      Object.values(template.findResources('AWS::ApiGatewayV2::Route') as Record<string, Resource>)
        .map((r) => r.Properties.RouteKey as string)
        .filter((key) => !key.startsWith('$'))
        .sort();

    it('are off by default: no route, no function names or may read a Stripe secret, none is told a price', () => {
      const template = synth();
      expect(routeKeys(template)).toEqual(['ANY /api/admin/{proxy+}', 'ANY /api/{proxy+}', 'POST /webhooks/notion/{token}']);
      for (const { fn } of Object.values(appFunctions(template))) {
        expect(JSON.stringify(fn.Properties.Environment.Variables)).not.toMatch(/stripe/i);
        expect(JSON.stringify(statementsFor(template, fn))).not.toMatch(/stripe/i);
      }
      expect(JSON.stringify(template.toJSON())).not.toMatch(/stripe/i);
    });

    it('with the three prices: the webhook route goes to the http Lambda, unauthenticated, throttled like the Notion webhook with a bucket of its own', () => {
      const template = synth({ ...PRICES, webhookRateLimit: 3, webhookBurstLimit: 7 });
      const fns = appFunctions(template);
      expect(routeKeys(template)).toEqual(['ANY /api/admin/{proxy+}', 'ANY /api/{proxy+}', 'POST /webhooks/notion/{token}', STRIPE_ROUTE]);
      const routes = template.findResources('AWS::ApiGatewayV2::Route') as Record<string, Resource>;
      const [routeId, route] = Object.entries(routes).find(([, r]) => r.Properties.RouteKey === STRIPE_ROUTE)!;
      const integrationId = JSON.stringify(route.Properties.Target).match(/"Ref":"([^"]+)"/)![1]!;
      expect((template.findResources('AWS::ApiGatewayV2::Integration') as Record<string, Resource>)[integrationId]!.Properties).toMatchObject({
        IntegrationType: 'AWS_PROXY',
        PayloadFormatVersion: '2.0',
        IntegrationUri: { 'Fn::GetAtt': [fns.http.id, 'Arn'] },
      });
      // No authorizer could check a Stripe signature: the function does, before anything else.
      expect(route.Properties.AuthorizationType).toBe('NONE');
      const stage = Object.values(template.findResources('AWS::ApiGatewayV2::Stage', { Properties: { StageName: '$default' } }) as Record<string, Resource>)[0]!;
      expect(stage.Properties.RouteSettings).toEqual({
        'ANY /api/admin/{proxy+}': { ThrottlingRateLimit: 1, ThrottlingBurstLimit: 5 },
        'POST /webhooks/notion/{token}': { ThrottlingRateLimit: 3, ThrottlingBurstLimit: 7 },
        [STRIPE_ROUTE]: { ThrottlingRateLimit: 3, ThrottlingBurstLimit: 7 },
      });
      expect(stage.DependsOn).toContain(routeId);
    });

    it('gives the two functions that end a subscription (http, and sweep which erases accounts) the two secrets and the three prices; ws and tick nothing (SEC-8)', () => {
      const template = synth(PRICES);
      const fns = appFunctions(template);
      const names = (name: keyof typeof fns) => fns[name].fn.Properties.Environment.Variables.SECRET_NAMES;
      expect(names('http')).toBe('admin-key,notion-token,origin-secret,stripe-secret-key,stripe-webhook-secret');
      expect(names('sweep')).toBe('notion-token,stripe-secret-key,stripe-webhook-secret');
      expect(names('ws')).toBe('origin-secret');
      expect(names('tick')).toBe('notion-token');
      expect(readable(template, fns.http.fn)).toEqual(
        ['admin-key', 'notion-token', 'origin-secret', 'stripe-secret-key', 'stripe-webhook-secret'].map(parameter),
      );
      expect(readable(template, fns.sweep.fn)).toEqual(['notion-token', 'stripe-secret-key', 'stripe-webhook-secret'].map(parameter));
      const prices = { STRIPE_PRICE_PERSONAL: 'price_1Personal', STRIPE_PRICE_TEAM: 'price_1Team', STRIPE_PRICE_BUSINESS: 'price_1Business' };
      for (const name of ['http', 'sweep'] as const) {
        const env = fns[name].fn.Properties.Environment.Variables as Record<string, unknown>;
        expect(Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith('STRIPE')))).toEqual(prices);
      }
      for (const name of ['ws', 'tick'] as const) {
        expect(JSON.stringify(fns[name].fn.Properties.Environment.Variables)).not.toMatch(/stripe/i);
        expect(JSON.stringify(statementsFor(template, fns[name].fn))).not.toMatch(/stripe/i);
      }
      // Parameters are read at run time: the stack neither creates nor resolves them.
      expect(Object.keys(template.findResources('AWS::SSM::Parameter'))).toEqual([]);
      expect(JSON.stringify(template.toJSON())).not.toMatch(/resolve:ssm|sk_live|sk_test|whsec_/);
    });

    it('goes together with Slack huddles and the public Notion connection', () => {
      const fns = appFunctions(synth({ ...PRICES, slackTeamId: 'T012ABCDE', slackAppId: 'A0XYZ9' }));
      expect(fns.http.fn.Properties.Environment.Variables.SECRET_NAMES).toBe(
        'admin-key,notion-token,origin-secret,slack-signing-secret,slack-bot-token,stripe-secret-key,stripe-webhook-secret',
      );
    });

    it.each([
      [{ stripePricePersonal: 'price_1Personal' }],
      [{ stripePriceTeam: 'price_1Team' }],
      [{ stripePriceBusiness: 'price_1Business' }],
      [{ stripePricePersonal: 'price_1Personal', stripePriceTeam: 'price_1Team' }],
      [{ stripePricePersonal: 'price_1Personal', stripePriceBusiness: 'price_1Business' }],
      [{ stripePriceTeam: 'price_1Team', stripePriceBusiness: 'price_1Business' }],
    ])('cannot be half configured: %j is refused (a plan that could be shown but not sold)', (prices) => {
      expect(() => synth(prices)).toThrow('stripePricePersonal, stripePriceTeam and stripePriceBusiness must be given together');
    });

    it('needs no change at the edge: /webhooks/stripe is in the webhook class of the WAF', () => {
      expect(WAF_PATH_CLASSES.webhook.some((prefix) => '/webhooks/stripe'.startsWith(prefix))).toBe(true);
    });
  });

  describe('the public Notion connection (OAuth)', () => {
    const CLIENT_ID = '43ad872b-0000-4000-8000-000000000001';
    const WORKSPACE = 'aaaaaaaa-0000-4000-8000-00000000000a';
    // (With the public connection the operator's pool of AI hours and the brake on new accounts are required: see below.)
    const ON = { notionOAuthClientId: CLIENT_ID, notionWorkspaceId: WORKSPACE, monthlyAiHoursCap: 300, maxSignupsPerDay: 50 };
    const START = 'GET /oauth/notion/start';
    const CALLBACK = 'GET /oauth/notion/callback';
    const parameter = (name: string) => `arn:\${AWS::Partition}:ssm:ap-northeast-1:111111111111:parameter/meet-up/${name}`;
    const readable = (template: Template, fn: Resource): string[] =>
      asArray(statementsFor(template, fn).find((s) => asArray(s.Action).includes('ssm:GetParameters'))!.Resource).map(render);
    const routeKeys = (template: Template): string[] =>
      Object.values(template.findResources('AWS::ApiGatewayV2::Route') as Record<string, Resource>)
        .map((r) => r.Properties.RouteKey as string)
        .filter((key) => !key.startsWith('$'))
        .sort();
    const behaviors = (template: Template): Array<Record<string, any>> =>
      Object.values(template.findResources('AWS::CloudFront::Distribution') as Record<string, Resource>)[0]!.Properties.DistributionConfig.CacheBehaviors;
    const providers = (template: Template, fn: Resource, action: string): unknown[] =>
      statementsFor(template, fn)
        .filter((s) => asArray(s.Action).includes(action) && render(s.Resource) === '${ConnectionsKey.Arn}')
        .map((s) => (s.Condition as Record<string, Record<string, unknown>>).StringEquals!['kms:EncryptionContext:provider']);

    it('is off by default: no route, no path at the edge, no function names or may read its secret, nothing is told a client or a workspace', () => {
      const template = synth();
      expect(routeKeys(template)).toEqual(['ANY /api/admin/{proxy+}', 'ANY /api/{proxy+}', 'POST /webhooks/notion/{token}']);
      expect(behaviors(template).map((b) => b.PathPattern)).not.toContain(OAUTH_PATH);
      for (const { fn } of Object.values(appFunctions(template))) {
        expect(JSON.stringify(fn.Properties.Environment.Variables)).not.toMatch(/oauth|NOTION_WORKSPACE_ID/i);
        expect(JSON.stringify(statementsFor(template, fn))).not.toMatch(/oauth|notion-refresh/i);
      }
      expect(JSON.stringify(template.toJSON())).not.toMatch(/oauth/i);
    });

    it.each([
      ['no pool of AI hours for the free plan', { maxSignupsPerDay: 50 }],
      ['no brake on new accounts per day', { monthlyAiHoursCap: 300 }],
      ['neither', {}],
    ])('refuses to synthesize with a client id and %s: anybody could sign up and use the AI at the cost of the operator without a bound', (_what, caps) => {
      expect(() => synth({ notionOAuthClientId: CLIENT_ID, ...caps })).toThrow(
        'with "notionOAuthClientId" (anybody can sign up) both "monthlyAiHoursCap" and "maxSignupsPerDay" must be given',
      );
    });

    it('with a client id: the two install routes go to the http Lambda by GET alone, each with a throttle of its own class and a bucket of its own (security review, M3)', () => {
      const template = synth({ ...ON, webhookRateLimit: 3, webhookBurstLimit: 7, oauthRateLimit: 11, oauthBurstLimit: 13 });
      const fns = appFunctions(template);
      expect(OAUTH_ROUTES.map((route) => `GET ${route}`)).toEqual([START, CALLBACK]);
      expect(routeKeys(template)).toEqual(['ANY /api/admin/{proxy+}', 'ANY /api/{proxy+}', CALLBACK, START, 'POST /webhooks/notion/{token}']);
      const routes = template.findResources('AWS::ApiGatewayV2::Route') as Record<string, Resource>;
      const stage = Object.values(template.findResources('AWS::ApiGatewayV2::Stage', { Properties: { StageName: '$default' } }) as Record<string, Resource>)[0]!;
      for (const key of [START, CALLBACK]) {
        const [routeId, route] = Object.entries(routes).find(([, r]) => r.Properties.RouteKey === key)!;
        const integrationId = JSON.stringify(route.Properties.Target).match(/"Ref":"([^"]+)"/)![1]!;
        expect((template.findResources('AWS::ApiGatewayV2::Integration') as Record<string, Resource>)[integrationId]!.Properties).toMatchObject({
          IntegrationType: 'AWS_PROXY',
          // 2.0: the function is handed the cookies as a list, and returns the cookie to set as one.
          PayloadFormatVersion: '2.0',
          IntegrationUri: { 'Fn::GetAtt': [fns.http.id, 'Arn'] },
        });
        // A browser that follows a link carries no credential: the state and its cookie are checked by the function.
        expect(route.Properties.AuthorizationType).toBe('NONE');
        expect(stage.DependsOn).toContain(routeId);
      }
      expect(stage.Properties.RouteSettings).toEqual({
        'ANY /api/admin/{proxy+}': { ThrottlingRateLimit: 1, ThrottlingBurstLimit: 5 },
        'POST /webhooks/notion/{token}': { ThrottlingRateLimit: 3, ThrottlingBurstLimit: 7 },
        [START]: { ThrottlingRateLimit: 11, ThrottlingBurstLimit: 13 },
        [CALLBACK]: { ThrottlingRateLimit: 11, ThrottlingBurstLimit: 13 },
      });
      // By default: 20 requests a second (burst 40), ten times what the WAF lets ONE address send to them (600 per 5 minutes).
      const defaults = Object.values(synth(ON).findResources('AWS::ApiGatewayV2::Stage', { Properties: { StageName: '$default' } }) as Record<string, Resource>)[0]!;
      expect(defaults.Properties.RouteSettings[START]).toEqual({ ThrottlingRateLimit: 20, ThrottlingBurstLimit: 40 });
      expect(defaults.Properties.RouteSettings[CALLBACK]).toEqual({ ThrottlingRateLimit: 20, ThrottlingBurstLimit: 40 });
      expect(configFromContext(() => undefined)).toMatchObject({ oauthRateLimit: 20, oauthBurstLimit: 40, wafWebhookRateLimit: 600, wafSigninRateLimit: 60 });
    });

    it('sends /oauth/* to the API at the edge: never cached, with the query string and the cookie, HTTPS only', () => {
      const behavior = behaviors(synth(ON)).find((b) => b.PathPattern === OAUTH_PATH)!;
      const api = behaviors(synth(ON)).find((b) => b.PathPattern === '/api/*')!;
      expect(OAUTH_PATH).toBe('/oauth/*');
      // The same behaviour as the API's: CachingDisabled and AllViewerExceptHostHeader (AWS managed policies; the latter forwards cookies and query strings).
      expect(behavior).toEqual({ ...api, PathPattern: OAUTH_PATH });
      expect(behavior.CachePolicyId).toBe('4135ea2d-6df8-44a3-9df3-4b5a84be39ad');
      expect(behavior.OriginRequestPolicyId).toBe('b689b0a8-53d0-40ab-baf2-68738e2966ac');
      expect(behavior.ViewerProtocolPolicy).toBe('https-only');
      for (const route of OAUTH_ROUTES) expect(route.startsWith(OAUTH_PATH.slice(0, -1))).toBe(true);
    });

    it('gives the client secret to the http function alone (SEC-8), and tells it alone the client id and the own workspace', () => {
      const template = synth(ON);
      const fns = appFunctions(template);
      const names = (name: keyof typeof fns) => fns[name].fn.Properties.Environment.Variables.SECRET_NAMES;
      expect(names('http')).toBe('admin-key,notion-token,origin-secret,notion-oauth-client-secret');
      expect(names('tick')).toBe('notion-token');
      expect(names('ws')).toBe('origin-secret');
      expect(names('sweep')).toBe('notion-token');
      expect(readable(template, fns.http.fn)).toEqual(['admin-key', 'notion-token', 'origin-secret', 'notion-oauth-client-secret'].map(parameter));
      expect(fns.http.fn.Properties.Environment.Variables).toMatchObject({ NOTION_OAUTH_CLIENT_ID: CLIENT_ID, NOTION_WORKSPACE_ID: WORKSPACE });
      for (const name of ['ws', 'tick', 'sweep'] as const) {
        expect(JSON.stringify(statementsFor(template, fns[name].fn))).not.toMatch(/oauth/i);
        expect(Object.keys(fns[name].fn.Properties.Environment.Variables).filter((key) => /OAUTH|NOTION_WORKSPACE/.test(key))).toEqual([]);
      }
      // The secret is read at run time: it is in no environment and not in the template.
      for (const { fn } of Object.values(fns)) {
        expect(Object.keys(fn.Properties.Environment.Variables as Record<string, unknown>).filter((key) => /KEY|TOKEN|PASSWORD|SECRET(?!_NAMES)/i.test(key))).toEqual([]);
      }
      expect(Object.keys(template.findResources('AWS::SSM::Parameter'))).toEqual([]);
      expect(JSON.stringify(template.toJSON())).not.toMatch(/resolve:ssm/);
    });

    it('goes together with Slack huddles: each adds its own secrets to http', () => {
      const fns = appFunctions(synth({ ...ON, slackTeamId: 'T012ABCDE', slackAppId: 'A0XYZ9' }));
      expect(fns.http.fn.Properties.Environment.Variables.SECRET_NAMES).toBe('admin-key,notion-token,origin-secret,slack-signing-secret,slack-bot-token,notion-oauth-client-secret');
      expect(fns.http.fn.Properties.Environment.Variables).toMatchObject({ SLACK_TEAM_ID: 'T012ABCDE', NOTION_OAUTH_CLIENT_ID: CLIENT_ID });
    });

    it('lets http store a refresh token (encrypt, provider notion-refresh) and nobody read one', () => {
      const template = synth(ON);
      const fns = appFunctions(template);
      expect(OAUTH_ENCRYPT_ONLY_PROVIDERS).toEqual(['notion-refresh']);
      expect(providers(template, fns.http.fn, 'kms:Encrypt')).toEqual([['notion', 'notion-refresh']]);
      expect(providers(template, fns.http.fn, 'kms:Decrypt')).toEqual([['notion']]);
      expect(providers(template, fns.tick.fn, 'kms:Decrypt')).toEqual([['notion']]);
      expect(providers(template, fns.sweep.fn, 'kms:Decrypt')).toEqual([['notion']]);
      for (const name of ['tick', 'sweep', 'ws'] as const) expect(providers(template, fns[name].fn, 'kms:Encrypt')).toEqual([]);
      // Without the public connection nobody stores one either.
      const off = synth();
      expect(providers(off, appFunctions(off).http.fn, 'kms:Encrypt')).toEqual([['notion']]);
    });

    it('each of the two settings works on its own: the workspace alone names the workspace that is not to be connected, and opens nothing', () => {
      const template = synth({ notionWorkspaceId: WORKSPACE });
      const env = appFunctions(template).http.fn.Properties.Environment.Variables;
      expect(env.NOTION_WORKSPACE_ID).toBe(WORKSPACE);
      expect(env).not.toHaveProperty('NOTION_OAUTH_CLIENT_ID');
      expect(env.SECRET_NAMES).toBe('admin-key,notion-token,origin-secret');
      expect(routeKeys(template)).toEqual(['ANY /api/admin/{proxy+}', 'ANY /api/{proxy+}', 'POST /webhooks/notion/{token}']);
      expect(behaviors(template).map((b) => b.PathPattern)).not.toContain(OAUTH_PATH);
      const alone = appFunctions(synth({ ...ON, notionWorkspaceId: undefined })).http.fn.Properties.Environment.Variables;
      expect(alone.NOTION_OAUTH_CLIENT_ID).toBe(CLIENT_ID);
      expect(alone).not.toHaveProperty('NOTION_WORKSPACE_ID');
    });
  });

  it('the cap on live boards per org is passed to the functions when given', () => {
    for (const { fn } of Object.values(appFunctions(synth({ maxLiveMeetingsPerOrg: 25 })))) {
      expect(fn.Properties.Environment.Variables).toMatchObject({ MAX_LIVE_MEETINGS_PER_ORG: '25' });
    }
    expect(appFunctions(synth()).http.fn.Properties.Environment.Variables).not.toHaveProperty('MAX_LIVE_MEETINGS_PER_ORG');
  });

  it('the retention period is passed to the functions, 0 included', () => {
    for (const [retentionDays, expected] of [[30, '30'], [0, '0']] as const) {
      for (const { fn } of Object.values(appFunctions(synth({ retentionDays })))) {
        expect(fn.Properties.Environment.Variables.RETENTION_DAYS).toBe(expected);
      }
    }
  });

  it('the monthly cap on metered AI hours is passed to every function when given, and only then', () => {
    for (const { fn } of Object.values(appFunctions(synth({ monthlyAiHoursCap: 500 })))) {
      expect(fn.Properties.Environment.Variables.MONTHLY_AI_HOURS_CAP).toBe('500');
    }
    for (const { fn } of Object.values(appFunctions(synth({ pollIntervalSeconds: 30 })))) {
      expect(fn.Properties.Environment.Variables).not.toHaveProperty('MONTHLY_AI_HOURS_CAP');
    }
  });

  it('the brake on new accounts and the cap on live boards of all accounts are passed to every function when given, and only then', () => {
    for (const { fn } of Object.values(appFunctions(synth({ maxSignupsPerDay: 40, maxLiveAccountMeetings: 60 })))) {
      expect(fn.Properties.Environment.Variables).toMatchObject({ MAX_SIGNUPS_PER_DAY: '40', MAX_LIVE_ACCOUNT_MEETINGS: '60' });
    }
    const one = appFunctions(synth({ maxSignupsPerDay: 40 })).http.fn.Properties.Environment.Variables;
    expect(one.MAX_SIGNUPS_PER_DAY).toBe('40');
    expect(one).not.toHaveProperty('MAX_LIVE_ACCOUNT_MEETINGS');
    expect(appFunctions(synth({ maxLiveAccountMeetings: 60 })).http.fn.Properties.Environment.Variables).not.toHaveProperty('MAX_SIGNUPS_PER_DAY');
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

  it('S7: the caps on live huddle boards are passed to the functions when given, each on its own', () => {
    for (const { fn } of Object.values(appFunctions(synth({ maxLiveHuddles: 50, maxLiveHuddlesPerChannel: 2 })))) {
      expect(fn.Properties.Environment.Variables).toMatchObject({ MAX_LIVE_HUDDLES: '50', MAX_LIVE_HUDDLES_PER_CHANNEL: '2' });
    }
    const total = appFunctions(synth({ maxLiveHuddles: 7 })).http.fn.Properties.Environment.Variables;
    expect(total.MAX_LIVE_HUDDLES).toBe('7');
    expect(total).not.toHaveProperty('MAX_LIVE_HUDDLES_PER_CHANNEL');
    const channel = appFunctions(synth({ maxLiveHuddlesPerChannel: 1 })).http.fn.Properties.Environment.Variables;
    expect(channel.MAX_LIVE_HUDDLES_PER_CHANNEL).toBe('1');
    expect(channel).not.toHaveProperty('MAX_LIVE_HUDDLES');
    expect(appFunctions(synth()).http.fn.Properties.Environment.Variables).not.toHaveProperty('MAX_LIVE_HUDDLES');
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

  it('how the model is asked (llmToolChoice, llmFinalModel) reaches the tick function, and only it', () => {
    const fns = appFunctions(synth({ llmToolChoice: 'auto', llmFinalModel: 'anthropic.claude-sonnet-5' }));
    expect(fns.tick.fn.Properties.Environment.Variables).toMatchObject({ LLM_TOOL_CHOICE: 'auto', LLM_FINAL_MODEL: 'anthropic.claude-sonnet-5' });
    for (const name of ['http', 'ws', 'sweep'] as const) {
      expect(fns[name].fn.Properties.Environment.Variables).not.toHaveProperty('LLM_TOOL_CHOICE');
      expect(fns[name].fn.Properties.Environment.Variables).not.toHaveProperty('LLM_FINAL_MODEL');
    }
    const one = appFunctions(synth({ llmToolChoice: 'forced' })).tick.fn.Properties.Environment.Variables;
    expect(one.LLM_TOOL_CHOICE).toBe('forced');
    expect(one).not.toHaveProperty('LLM_FINAL_MODEL');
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

  it('the default budget limit is 25 USD (above the idle cost with WAF on)', () => {
    synth({ budgetEmail: 'ops@example.com' }).hasResourceProperties('AWS::Budgets::Budget', {
      Budget: Match.objectLike({ BudgetLimit: { Amount: 25, Unit: 'USD' } }),
    });
  });

  it('is region-agnostic: endpoints and ARNs follow the stack region', () => {
    const template = synth({}, 'us-west-2');
    const ssm = statementsFor(template, appFunctions(template).http.fn).find((s) =>
      asArray(s.Action).includes('ssm:GetParameters'),
    )!;
    expect(render(asArray(ssm.Resource)[0])).toBe('arn:${AWS::Partition}:ssm:us-west-2:111111111111:parameter/meet-up/admin-key');
    expect(JSON.stringify(template.toJSON())).not.toContain('ap-northeast-1');
  });
});

describe('configFromContext', () => {
  const from = (ctx: Record<string, unknown>) => configFromContext((k) => ctx[k]);

  it('uses the documented defaults when nothing is set', () => {
    expect(from({})).toEqual({
      pointInTimeRecovery: true,
      sweepEnabled: true,
      sweepRateMinutes: 1,
      llmProvider: 'bedrock',
      llmModel: undefined,
      llmToolChoice: undefined,
      llmFinalModel: undefined,
      bedrockRegion: undefined,
      budgetUsd: 25,
      budgetEmail: undefined,
      // Third audit, I1 / R1: the shared throttles are backstops; the per-IP WAF limits bind.
      httpRateLimit: 200,
      httpBurstLimit: 400,
      webhookRateLimit: 5,
      webhookBurstLimit: 20,
      adminRateLimit: 1,
      adminBurstLimit: 5,
      oauthRateLimit: 20,
      oauthBurstLimit: 40,
      wsRateLimit: 50,
      wsBurstLimit: 100,
      httpConcurrency: 20,
      wsConcurrency: 20,
      tickConcurrency: 10,
      sweepConcurrency: 1,
      presenceEnabled: true,
      // Notion: results are written back; the board is not embedded unless switched on (ADR-18).
      notionResults: true,
      notionEmbed: false,
      // Second audit, N5 / N10e: WAF and access logs are on unless switched off.
      wafEnabled: true,
      wafRateLimit: 3000,
      wafWebhookRateLimit: 600,
      wafSigninRateLimit: 60,
      wafWsRateLimit: 100,
      wafAdminRateLimit: 50,
      accessLogs: true,
      domainName: undefined,
      certificateArn: undefined,
      alarmEmail: undefined,
      bedrockRegions: undefined,
      // Slack huddles are off unless a workspace and an app are named.
      slackTeamId: undefined,
      slackAppId: undefined,
      // The public Notion connection is off unless its client id is given.
      // Paid subscriptions are off unless the three prices are given.
      stripePricePersonal: undefined,
      stripePriceTeam: undefined,
      stripePriceBusiness: undefined,
      notionOAuthClientId: undefined,
      notionWorkspaceId: undefined,
      retentionDays: 90,
      pollIntervalSeconds: undefined,
      summarizeMinChars: undefined,
      summarizeMaxWaitSeconds: undefined,
      maxLiveHuddles: undefined,
      maxLiveHuddlesPerChannel: undefined,
      maxLiveMeetingsPerOrg: undefined,
      monthlyAiHoursCap: undefined,
      maxSignupsPerDay: undefined,
      maxLiveAccountMeetings: undefined,
    });
  });

  it('reads the monthly cap on metered AI hours as a whole number from 1 to 1000000, ends included', () => {
    expect(from({ monthlyAiHoursCap: '500' }).monthlyAiHoursCap).toBe(500);
    expect(from({ monthlyAiHoursCap: 1 }).monthlyAiHoursCap).toBe(1);
    expect(from({ monthlyAiHoursCap: '1000000' }).monthlyAiHoursCap).toBe(1_000_000);
    expect(from({ monthlyAiHoursCap: '' }).monthlyAiHoursCap).toBeUndefined();
  });

  it('reads the brake on new accounts (1 to 100000) and the cap on live boards of all accounts (1 to 10000) as whole numbers, ends included', () => {
    expect(from({ maxSignupsPerDay: '1', maxLiveAccountMeetings: 1 })).toMatchObject({ maxSignupsPerDay: 1, maxLiveAccountMeetings: 1 });
    expect(from({ maxSignupsPerDay: 100000, maxLiveAccountMeetings: '10000' })).toMatchObject({ maxSignupsPerDay: 100_000, maxLiveAccountMeetings: 10_000 });
    expect(from({ maxSignupsPerDay: '', maxLiveAccountMeetings: '' })).toMatchObject({ maxSignupsPerDay: undefined, maxLiveAccountMeetings: undefined });
    for (const bad of [{ maxSignupsPerDay: 0 }, { maxSignupsPerDay: 100001 }, { maxSignupsPerDay: '1.5' }, { maxLiveAccountMeetings: 0 }, { maxLiveAccountMeetings: 10001 }]) {
      expect(() => from(bad)).toThrow(/must be a whole number from 1 to/);
    }
    expect(from({ oauthRateLimit: '30', oauthBurstLimit: 60 })).toMatchObject({ oauthRateLimit: 30, oauthBurstLimit: 60 });
  });

  it('S7: reads the caps on live huddle boards as whole numbers from 1 to 1000, ends included', () => {
    expect(from({ maxLiveHuddles: '50', maxLiveHuddlesPerChannel: 2 })).toMatchObject({ maxLiveHuddles: 50, maxLiveHuddlesPerChannel: 2 });
    expect(from({ maxLiveHuddles: '1', maxLiveHuddlesPerChannel: '1000' })).toMatchObject({ maxLiveHuddles: 1, maxLiveHuddlesPerChannel: 1000 });
    expect(from({ maxLiveHuddles: '1000', maxLiveHuddlesPerChannel: '1' })).toMatchObject({ maxLiveHuddles: 1000, maxLiveHuddlesPerChannel: 1 });
    expect(from({ maxLiveHuddles: '' }).maxLiveHuddles).toBeUndefined();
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

  it('parses the security flags', () => {
    const certificateArn = 'arn:aws:acm:us-east-1:111111111111:certificate/0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9';
    expect(
      from({
        pointInTimeRecovery: 'false',
        presenceEnabled: 'false',
        notionResults: 'false',
        notionEmbed: 'true',
        wafEnabled: 'false',
        wafRateLimit: '300',
        wafWebhookRateLimit: '10',
        wafSigninRateLimit: '15',
        wafWsRateLimit: 2_000_000_000,
        wafAdminRateLimit: '11',
        accessLogs: 'false',
        llmToolChoice: ' auto ',
        llmFinalModel: 'arn:aws:bedrock:us-west-2:111111111111:inference-profile/us.anthropic.claude-sonnet-5',
        httpConcurrency: '0',
        tickConcurrency: '4',
        webhookRateLimit: '2.5',
        adminBurstLimit: '3',
        alarmEmail: ' ops@example.com ',
        domainName: 'board.example.com',
        certificateArn,
        bedrockRegions: 'ap-northeast-1, ap-northeast-3,ap-northeast-1',
      }),
    ).toMatchObject({
      pointInTimeRecovery: false,
      presenceEnabled: false,
      notionResults: false,
      notionEmbed: true,
      wafEnabled: false,
      wafRateLimit: 300,
      wafWebhookRateLimit: 10,
      wafSigninRateLimit: 15,
      wafWsRateLimit: 2_000_000_000,
      wafAdminRateLimit: 11,
      accessLogs: false,
      llmToolChoice: 'auto',
      llmFinalModel: 'arn:aws:bedrock:us-west-2:111111111111:inference-profile/us.anthropic.claude-sonnet-5',
      httpConcurrency: 0,
      tickConcurrency: 4,
      webhookRateLimit: 2.5,
      adminBurstLimit: 3,
      alarmEmail: 'ops@example.com',
      domainName: 'board.example.com',
      certificateArn,
      bedrockRegions: ['ap-northeast-1', 'ap-northeast-3'],
    });
    expect(from({ bedrockRegions: ['us-west-2'] }).bedrockRegions).toEqual(['us-west-2']);
    expect(from({ bedrockRegions: ' , ' }).bedrockRegions).toBeUndefined();
  });

  it('wants domainName and certificateArn together', () => {
    const certificateArn = 'arn:aws:acm:us-east-1:111111111111:certificate/abc';
    expect(() => from({ domainName: 'board.example.com' })).toThrow('context "domainName" and "certificateArn" must be given together');
    expect(() => from({ certificateArn })).toThrow('must be given together');
  });

  it('takes the three Stripe price ids together or not at all', () => {
    const prices = { stripePricePersonal: 'price_1Personal', stripePriceTeam: ' price_1Team ', stripePriceBusiness: 'price_1Business' };
    expect(from(prices)).toMatchObject({ stripePricePersonal: 'price_1Personal', stripePriceTeam: 'price_1Team', stripePriceBusiness: 'price_1Business' });
    expect(from({ stripePricePersonal: '', stripePriceTeam: '', stripePriceBusiness: '' })).toMatchObject({
      stripePricePersonal: undefined,
      stripePriceTeam: undefined,
      stripePriceBusiness: undefined,
    });
    for (const missing of Object.keys(prices)) {
      expect(() => from({ ...prices, [missing]: '' })).toThrow(
        'context "stripePricePersonal", "stripePriceTeam" and "stripePriceBusiness" must be given together',
      );
    }
    for (const given of Object.keys(prices)) {
      expect(() => from({ [given]: 'price_1' })).toThrow('must be given together');
    }
  });

  it('takes the client id of the public Notion connection and the own workspace as UUIDs (with or without dashes), and the cap per org as a whole number from 1 to 1000', () => {
    const CLIENT_ID = '43ad872b-0000-4000-8000-000000000001';
    expect(from({ notionOAuthClientId: CLIENT_ID, notionWorkspaceId: 'AAAAAAAA00004000800000000000000A' })).toMatchObject({
      notionOAuthClientId: CLIENT_ID,
      notionWorkspaceId: 'AAAAAAAA00004000800000000000000A',
    });
    expect(from({ notionOAuthClientId: ` ${CLIENT_ID} `, notionWorkspaceId: '' })).toMatchObject({ notionOAuthClientId: CLIENT_ID, notionWorkspaceId: undefined });
    expect(from({ maxLiveMeetingsPerOrg: '1' }).maxLiveMeetingsPerOrg).toBe(1);
    expect(from({ maxLiveMeetingsPerOrg: 1000 }).maxLiveMeetingsPerOrg).toBe(1000);
    expect(from({ maxLiveMeetingsPerOrg: '' }).maxLiveMeetingsPerOrg).toBeUndefined();
  });

  it('wants slackTeamId and slackAppId together (there is no Slack for "any workspace" or "any app")', () => {
    expect(from({ slackTeamId: 'T012ABCDE', slackAppId: 'A0XYZ9' })).toMatchObject({ slackTeamId: 'T012ABCDE', slackAppId: 'A0XYZ9' });
    expect(() => from({ slackTeamId: 'T012ABCDE' })).toThrow('context "slackTeamId" and "slackAppId" must be given together');
    expect(() => from({ slackAppId: 'A0XYZ9' })).toThrow('must be given together');
    expect(from({ slackTeamId: '', slackAppId: '' })).toMatchObject({ slackTeamId: undefined, slackAppId: undefined });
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
    ['monthlyAiHoursCap', '0'],
    ['monthlyAiHoursCap', '1000001'],
    ['monthlyAiHoursCap', '2.5'],
    ['maxLiveHuddles', '0'],
    ['maxLiveHuddles', '1001'],
    ['maxLiveHuddlesPerChannel', '0'],
    ['maxLiveHuddlesPerChannel', '1001'],
    ['maxLiveHuddlesPerChannel', '1.5'],
    ['wafEnabled', 'on'],
    ['wafRateLimit', '9'],
    ['wafRateLimit', '2.5'],
    ['wafRateLimit', '2000000001'],
    ['wafWebhookRateLimit', '9'],
    ['wafSigninRateLimit', '9'],
    ['wafSigninRateLimit', 'often'],
    ['wafWsRateLimit', '0'],
    ['wafAdminRateLimit', '2000000001'],
    ['wafAdminRateLimit', 'many'],
    ['accessLogs', 'yes'],
    ['llmToolChoice', 'required'],
    ['llmToolChoice', 'AUTO'],
    ['llmFinalModel', 'claude haiku'],
    ['llmFinalModel', 'x"; rm -rf /'],
    ['llmFinalModel', '-leading-dash'],
    ['llmFinalModel', `a${'b'.repeat(256)}`],
    ['httpConcurrency', '-1'],
    ['tickConcurrency', '1.5'],
    ['adminRateLimit', '0'],
    ['webhookBurstLimit', '0.5'],
    ['alarmEmail', 'not-an-address'],
    ['alarmEmail', 'ops@example.com, other@example.com'],
    ['alarmEmail', 'ops@'],
    ['budgetEmail', 'a@b'],
    ['domainName', 'https://board.example.com'],
    ['domainName', 'Board.Example.com'],
    ['certificateArn', 'arn:aws:acm:ap-northeast-1:111111111111:certificate/abc'],
    ['bedrockRegion', 'us-west-2; rm -rf'],
    ['bedrockRegions', 'us-west-2,*'],
    ['notionOAuthClientId', 'my-client'],
    ['notionOAuthClientId', '43ad872b-0000-4000-8000-00000000000'],
    ['notionOAuthClientId', '43ad872b-0000-4000-8000-000000000001,x'],
    ['notionOAuthClientId', 'x43ad872b-0000-4000-8000-000000000001'],
    ['notionOAuthClientId', '*'],
    ['notionWorkspaceId', 'acme'],
    ['notionWorkspaceId', 'aaaaaaaa-0000-4000-8000-00000000000g'],
    ['maxLiveMeetingsPerOrg', '0'],
    ['maxLiveMeetingsPerOrg', '1001'],
    ['maxLiveMeetingsPerOrg', '2.5'],
    ['stripePricePersonal', 'prod_1Personal'],
    ['stripePriceTeam', 'price_'],
    ['stripePriceTeam', 'xprice_1'],
    ['stripePriceBusiness', 'price_1,price_2'],
    ['stripePriceBusiness', 'sk_live_abc'],
    ['slackTeamId', 'A012ABCDE'],
    ['slackTeamId', 't012abcde'],
    ['slackTeamId', 'T'],
    ['slackTeamId', `T${'0'.repeat(20)}`],
    ['slackTeamId', 'T012,T013'],
    ['slackTeamId', '*'],
    ['slackAppId', 'T012ABCDE'],
    ['slackAppId', 'A0-XYZ'],
    ['slackAppId', `A${'0'.repeat(20)}`],
  ])('rejects invalid %s=%j with a message naming the key', (key, value) => {
    expect(() => from({ [key]: value })).toThrow(new RegExp(`context "${key}"`));
  });
});
