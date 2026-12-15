# meet-up infrastructure (AWS CDK v2)

One stack, `MeetUpStack`, fully serverless and pay-per-use. Default region `ap-northeast-1`
(it follows `CDK_DEFAULT_REGION` / your AWS profile; nothing is region-specific).

| Resource | Notes |
|---|---|
| DynamoDB table | `pk`/`sk`, on-demand, TTL attribute `ttl`, **retained** on stack deletion, PITR off (`-c pointInTimeRecovery=true`) |
| SQS tick queue + DLQ | SSE, visibility 210 s (> tick timeout 180 s and > the app tick lease of 150 s), `maxReceiveCount` 3 |
| 4 Lambdas (Node.js 22, arm64) | `http` 256 MB/15 s, `ws` 256 MB/10 s, `tick` 512 MB/180 s, `sweep` 256 MB/30 s; esbuild bundles of `../src/handlers/*.ts`; logs kept 2 weeks |
| HTTP API | `ANY /api/{proxy+}`, `POST /webhooks/notion` -> `http`; throttled (20 rps, burst 50) |
| WebSocket API | `$connect`, `$disconnect`, `$default` -> `ws`; stage `prod`; throttled |
| EventBridge rule | `rate(1 minute)` -> `sweep` (`-c sweepEnabled=false`, `-c sweepRateMinutes=5`) |
| S3 + CloudFront | private bucket (OAC); `/api/*` and `/webhooks/*` proxied uncached to the HTTP API, so the SPA is same-origin; `PriceClass_200` |
| AWS Budgets | monthly cost budget, only with `-c budgetEmail=you@example.com` (`-c budgetUsd=10`) |

Outputs: `SiteUrl`, `WebhookUrl`, `WsUrl`, `TableName`.

Design notes

- **CloudFront price class**: `PriceClass_100` has no edge locations in Asia, so viewers in Japan would be
  served from the US. `PriceClass_200` is the cheapest class that includes Japan. Price classes only change
  where content is served from; at this traffic level CloudFront stays inside its always-free allowance.
- **No SPA error-page fallback**: CloudFront custom error responses are distribution-wide and would turn the
  API's own 403/404 JSON answers into `index.html`. The SPA uses hash routes (`/#/m/<id>/<key>`), so none is needed.
- **WebSocket** traffic goes straight to the API Gateway `wss://` URL (written to `config.json` at deploy time).
- **IAM**: every function gets item-level DynamoDB actions on the one table and read-only access to SSM
  parameters under `/meet-up/` (decrypt only through the `aws/ssm` key). `sqs:SendMessage`: http, tick, sweep.
  `execute-api:ManageConnections`: http, tick. Bedrock (Anthropic models only): tick.
  If you encrypt the parameters with your own KMS key, grant `kms:Decrypt` on it yourself.

## Context flags

| Flag | Default | Effect |
|---|---|---|
| `llmProvider` | `bedrock` | `LLM_PROVIDER` (`bedrock` or `anthropic`) |
| `llmModel` | unset | `LLM_MODEL` (app default: `anthropic.claude-haiku-5-5` / `claude-haiku-5-5`) |
| `bedrockRegion` | unset | `BEDROCK_REGION` (app default: the Lambda's region) |
| `sweepEnabled` / `sweepRateMinutes` | `true` / `1` | periodic Notion sweep |
| `pointInTimeRecovery` | `false` | DynamoDB PITR |
| `budgetUsd` / `budgetEmail` | `10` / unset | AWS Budgets alert at 80% actual and 100% forecast |
| `httpRateLimit` / `httpBurstLimit` | `20` / `50` | HTTP API throttling |
| `wsRateLimit` / `wsBurstLimit` | `20` / `50` | WebSocket throttling |
| `allowMissingWeb` | `false` | synthesize with a placeholder page when `dist/web` is not built |

## Tests (offline, no AWS account)

```sh
cd infra
npm ci
npm test            # stack assertions + cost-model tests (no bundling, no app code needed)
npm run typecheck
```

## Synthesize

Order matters: the SPA must be built before `cdk synth`, because the stack uploads `../dist/web`.

```sh
npm ci                          # repo root: app dependencies (bundled into the Lambdas by esbuild)
node scripts/build-web.mjs      # repo root: writes dist/web
cd infra && npm ci
npx cdk synth                   # bundles ../src/handlers/{http,ws,tick,sweep}.ts with the local esbuild
```

`npx cdk synth -c allowMissingWeb=true` works without the web build (placeholder page).
Synth needs no credentials. Bundling uses the locally installed `esbuild` (no Docker).

## Deploy runbook

1. **Credentials and bootstrap** (once per account/region)

   ```sh
   export AWS_PROFILE=...  AWS_REGION=ap-northeast-1
   cd infra && npx cdk bootstrap
   ```

2. **Secrets** in SSM Parameter Store, as `SecureString` with the default `aws/ssm` key.
   Enter values interactively so they do not end up in shell history:

   ```sh
   read -rs V && aws ssm put-parameter --type SecureString --name /meet-up/notion-token --value "$V"   # Notion integration secret
   aws ssm put-parameter --type SecureString --name /meet-up/admin-key --value "$(openssl rand -hex 32)"
   # only for -c llmProvider=anthropic:
   read -rs V && aws ssm put-parameter --type SecureString --name /meet-up/anthropic-api-key --value "$V"
   ```

   Lambdas read these once per container; after changing a value, redeploy or wait for containers to recycle.

3. **Bedrock model access** (default provider): in the Bedrock console of the region the tick Lambda calls
   (`bedrockRegion`, else the stack region), make sure *Claude Haiku 5.5* (`anthropic.claude-haiku-5-5`) is
   available to the account under "Model access". The app calls the Bedrock Messages endpoint
   (`bedrock-mantle`); the tick role allows `bedrock-mantle:CreateInference` and `bedrock:InvokeModel*` on
   Anthropic models. The `bedrock-mantle` resource ARN pattern in the policy could not be checked against a
   live account: if the first tick logs `AccessDenied`, compare the ARN in the error with the
   `InvokeClaudeOnBedrockMantle` statement in `lib/meet-up-stack.ts`.

4. **Build and deploy**

   ```sh
   (cd .. && npm ci && node scripts/build-web.mjs)
   npx cdk deploy -c budgetEmail=you@example.com
   ```

   Note the outputs `SiteUrl` and `WebhookUrl`.

5. **Notion integration**
   - Create an internal integration at notion.so/profile/integrations with *read content*, *insert content*
     capabilities; its secret is `/meet-up/notion-token`. Share the pages/teamspaces that hold meeting notes
     with the integration.
   - In the integration's **Webhooks** tab add a subscription for `WebhookUrl`
     (`https://<cloudfront-domain>/webhooks/notion`), events `page.created` and `page.content_updated`.
   - Notion sends a one-time verification request; the app stores the token (trust on first use). Read it back
     and paste it into Notion's "Verify" dialog:

     ```sh
     ADMIN=$(aws ssm get-parameter --with-decryption --name /meet-up/admin-key --query Parameter.Value --output text)
     curl -s -H "Authorization: Bearer $ADMIN" "$SITE_URL/api/admin/setup"
     # -> {"verificationToken":"secret_...","webhookUrl":"https://.../webhooks/notion"}
     ```

   - Start an AI Meeting Notes recording on a shared page: within about a minute a "ライブ議事ボード" callout
     with the board link appears on the page. Manual start: `POST $SITE_URL/api/meetings` with the admin key.

6. **Operate**: tick failures land in the `TickDlq` queue after 3 attempts; each function logs to its own
   log group created by the stack (`MeetUpStack-HttpLogs...` etc., 2-week retention).

7. **Destroy**

   ```sh
   npx cdk destroy
   ```

   The DynamoDB table is retained on purpose (meeting data). Delete it and the SSM parameters by hand if you
   really want everything gone:

   ```sh
   aws dynamodb delete-table --table-name <TableName output>
   aws ssm delete-parameters --names /meet-up/notion-token /meet-up/admin-key /meet-up/anthropic-api-key
   ```

## Cost model

```sh
cd infra && npm run cost            # table for the small / medium / large scenarios + idle
cd infra && npm run cost -- --json  # machine-readable
```

Numbers come from `../docs/cost-model.json` (unit prices with source and date, assumptions, scenarios);
the maths is in `lib/cost.ts` and is pinned by `test/cost.test.ts`.
