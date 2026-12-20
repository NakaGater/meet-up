import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { App } from 'aws-cdk-lib';
import { configFromContext } from '../lib/config.js';
import { MeetUpStack } from '../lib/meet-up-stack.js';
import { MeetUpWafStack } from '../lib/waf-stack.js';

const infraDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(infraDir, '..');

const app = new App();
const context = (key: string): unknown => app.node.tryGetContext(key);

let webDistDir = path.join(repoRoot, 'dist', 'web');
if (!fs.existsSync(path.join(webDistDir, 'index.html'))) {
  if (context('allowMissingWeb') === true || context('allowMissingWeb') === 'true') {
    webDistDir = path.join(infraDir, 'placeholder-web');
    console.warn('[meet-up] dist/web not built: deploying the placeholder page (-c allowMissingWeb=true).');
  } else {
    throw new Error(
      `${webDistDir}/index.html not found. Build the SPA first (repo root: "node scripts/build-web.mjs"), ` +
        'or pass "-c allowMissingWeb=true" to synthesize with a placeholder page.',
    );
  }
}

const config = configFromContext(context);
const account = process.env.CDK_DEFAULT_ACCOUNT;

// WAF (on by default, `-c wafEnabled=false` to opt out): a web ACL for CloudFront has to live in us-east-1,
// whatever the region of the main stack.
const waf = config.wafEnabled
  ? new MeetUpWafStack(app, 'MeetUpWafStack', {
      description: 'meet-up: WAF web ACL for the CloudFront distribution (us-east-1)',
      env: { account, region: 'us-east-1' },
      crossRegionReferences: true,
      rateLimits: {
        general: config.wafRateLimit,
        webhook: config.wafWebhookRateLimit,
        signin: config.wafSigninRateLimit,
        ws: config.wafWsRateLimit,
        admin: config.wafAdminRateLimit,
      },
    })
  : undefined;

new MeetUpStack(app, 'MeetUpStack', {
  description: 'meet-up: Notion AI Meeting Notes -> realtime structured meeting board',
  // Region-agnostic: follows the CLI/profile region, defaulting to Tokyo.
  env: {
    account,
    region: process.env.CDK_DEFAULT_REGION ?? 'ap-northeast-1',
  },
  crossRegionReferences: waf !== undefined,
  handlersDir: path.join(repoRoot, 'src', 'handlers'),
  projectRoot: repoRoot,
  webDistDir,
  config,
  webAclArn: waf?.webAclArn,
});
