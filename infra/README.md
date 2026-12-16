# meet-up infrastructure (AWS CDK v2)

One stack, `MeetUpStack`, fully serverless and pay-per-use. Default region `ap-northeast-1`
(it follows `CDK_DEFAULT_REGION` / your AWS profile; nothing is region-specific).

| Resource | Notes |
|---|---|
| DynamoDB table | `pk`/`sk`, on-demand, TTL attribute `ttl`, **retained** on stack deletion, **deletion protection on**, **PITR on** (`-c pointInTimeRecovery=false`) |
| SQS tick queue + DLQ | SSE, visibility 210 s (> tick timeout 180 s and > the app tick lease of 150 s), `maxReceiveCount` 3 |
| 4 Lambdas (Node.js 22, arm64) | `http` 256 MB/15 s, `ws` 256 MB/10 s, `tick` 512 MB/180 s, `sweep` 256 MB/30 s; esbuild bundles of `../src/handlers/*.ts`; logs kept 2 weeks; reserved concurrency 20 / 20 / 10 / 1 |
| HTTP API | `ANY /api/{proxy+}`, `ANY /api/admin/{proxy+}`, `POST /webhooks/notion` -> `http`; one throttling class per route |
| WebSocket API | `$connect`, `$disconnect`, `$default` -> `ws`; stage `prod`; throttled |
| EventBridge rule | `rate(1 minute)` -> `sweep`: detects meetings a webhook missed and repairs dead tick chains (`-c sweepEnabled=false`, `-c sweepRateMinutes=5`) |
| S3 + CloudFront | private bucket (OAC); **one origin for everything**: `/api/*`, `/webhooks/*` -> HTTP API, `/ws` -> WebSocket API, the rest -> S3; security headers on every behaviour; `PriceClass_200` |
| CloudWatch alarms | DLQ not empty, errors of each Lambda, refused admin requests, 4xx burst; e-mail through SNS with `-c alarmEmail=you@example.com` |
| AWS Budgets | monthly cost budget, only with `-c budgetEmail=you@example.com` (`-c budgetUsd=10`) |
| AWS WAF (opt-in) | `-c wafEnabled=true`: second stack `MeetUpWafStack` in us-east-1 with one per-IP rate rule (about 6 USD/month) |

Outputs: `SiteUrl`, `WebhookUrl`, `WsUrl`, `DistributionDomainName`, `TableName` (and `AlarmTopicArn` with `alarmEmail`).
Stack parameter: `OriginSecret` (NoEcho; see "Origin secret").

Design notes

- **CloudFront price class**: `PriceClass_100` has no edge locations in Asia, so viewers in Japan would be
  served from the US. `PriceClass_200` is the cheapest class that includes Japan. Price classes only change
  where content is served from; at this traffic level CloudFront stays inside its always-free allowance.
- **No SPA error-page fallback**: CloudFront custom error responses are distribution-wide and would turn the
  API's own 403/404 JSON answers into `index.html`. The SPA uses hash routes (`/#/m/<id>/<key>`), so none is needed.
- **The key is never in a URL the server sees**: the board link carries it in the fragment, the API takes it
  in `Authorization`, and the WebSocket sends it in its first message (`{type:'auth',...}`) - not in the
  connect URL. CloudFront forwards no query string to the WebSocket API at all.

## Security posture (what the stack enforces)

| Property | How | Test |
|---|---|---|
| One origin, no CORS | SPA, `/api/*`, `/webhooks/*` and `/ws` are behaviours of one distribution; the deployed `config.json` is `{"apiBaseUrl":"","wsUrl":""}` (= same origin, WebSocket at `wss://<site>/ws`); no CORS configuration anywhere | `web hosting` |
| Raw API Gateway endpoints are useless | CloudFront adds `x-origin-verify: <origin secret>` to every origin request; the `http` Lambda answers 403 and the `ws` Lambda refuses `$connect` without it (constant-time compare) | `presents the origin secret...`, `src/handlers/*.test.ts` |
| Security headers on every behaviour | CSP `default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`, HSTS (2 years, subdomains), `nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, a minimal `Permissions-Policy`; API/webhook/WebSocket answers additionally `Cache-Control: no-store` | `sends the security headers...` |
| Throttling per class of route | board API 20 rps / burst 50, webhook 5 / 20, admin 1 / 5, WebSocket 20 / 50 (all configurable). A limit is shared by all callers of a route: it caps cost and brute force, it is not per client (that is what WAF is for) | `throttles per class of route` |
| Bounded concurrency | reserved concurrency http 20, ws 20, tick 10, sweep 1; the SQS mapping never delivers more than tick may run | `Lambda functions` |
| Least-privilege IAM | every function reads **only its own** SSM parameters by name (`ssm:GetParameters`, no listing by path): http `admin-key`, `notion-token`, `origin-secret`; ws `origin-secret`; tick `notion-token` (+ `anthropic-api-key` with `llmProvider=anthropic`); sweep `notion-token`. Decrypt only through the `aws/ssm` key. `sqs:SendMessage`: http, tick, sweep. `execute-api:ManageConnections`: http, ws, tick. Bedrock: tick only, Anthropic models only, this account, the configured region(s) only | `IAM least privilege` |
| Data protection | table: PITR, deletion protection, retained; bucket: private, TLS only; queues: SSE, TLS only | `DynamoDB table`, `tick queue` |
| No source maps deployed | `*.map` is excluded when the site asset is packaged, whatever the build emitted | `never deploys source maps` |
| Alarms | see the resource table | `alarms` |

**TLS versions.** With the default `*.cloudfront.net` certificate CloudFront fixes the viewer policy at
`TLSv1`: it cannot be raised. Give the site a custom domain (`-c domainName=... -c certificateArn=...`, an ACM
certificate in **us-east-1**) and the stack sets `TLSv1.2_2021`; then create the DNS record (ALIAS/CNAME) from
the domain to the `DistributionDomainName` output yourself. CloudFront talks to both API Gateway origins with
TLS 1.2 only.

**Trust boundary.** Everyone who can read the Notion page (or is given the link) can read and edit the board;
the remedies for a leaked link are key rotation and deletion (`POST /api/meetings/{id}/rotate-keys`,
`DELETE /api/meetings/{id}`).

### Origin secret

The value CloudFront sends in `x-origin-verify` has to be a plain string in the distribution's configuration at
deploy time, and the Lambdas have to know the same value. The stack takes it as the **NoEcho CloudFormation
parameter `OriginSecret`**, and the Lambdas read the **SSM SecureString `/meet-up/origin-secret`**; the operator
creates the value once and gives it to both (runbook step 2 and 4). Why this way:

- it is in no file: not in the synthesized template, not in `cdk.out`, not in git, not in a Lambda environment
  variable; CloudFormation never shows a NoEcho value (console, `describe-stacks`, change sets, events);
- an `{{resolve:ssm-secure:...}}` dynamic reference is not supported for CloudFront properties, and an
  `AWS::SSM::Parameter::Value<String>` parameter would need a plain (unencrypted) parameter whose resolved value
  CloudFormation displays;
- a secret generated by the stack (Secrets Manager `GenerateSecretString` + `{{resolve:secretsmanager:...}}`)
  would avoid the manual step, but costs 0.40 USD/month and needs the Secrets Manager SDK in the Lambdas (a new
  dependency). It is the natural next step if you want rotation without a redeploy.

`cdk deploy` remembers the parameter: only the first deployment (and a rotation) needs `--parameters`. Anyone
who may call `cloudfront:GetDistributionConfig` in the account can read the value - that is inherent to origin
custom headers. If the two values differ, every API request is answered 403 and no WebSocket connects (fail
closed); the smoke test below shows it at once. To rotate: write the new value to SSM, deploy with
`--parameters OriginSecret=<new>`, then force new Lambda containers (e.g. redeploy, or change any environment
variable); expect 403s during the few minutes in between.

### UNVERIFIED (could not be checked without an AWS account) - smoke-test after the first deploy

1. **WebSocket through CloudFront.** The stack follows the documented setup (WebSocket API as a custom origin,
   origin path = stage, the `Sec-WebSocket-*` handshake headers forwarded by an origin request policy, caching
   disabled) and rewrites `/ws` to `/` with a CloudFront Function, on the assumption that an API Gateway
   WebSocket endpoint accepts `wss://<api>/<stage>/` and may not accept a path below the stage. Test:

   ```sh
   npx wscat -c "wss://${SITE_URL#https://}/ws"        # must connect; then type:
   {"type":"auth","meetingId":"<id>","key":"<key>","name":"smoke"}      # -> {"type":"auth_ok",...}
   ```

   If the handshake fails with 403: check the origin secret first (step 3 below); otherwise remove the
   `functionAssociations` of the `/ws` behaviour in `lib/meet-up-stack.ts` and retry (the origin then
   receives `/prod/ws`).
2. **Idle WebSockets.** CloudFront may close a connection that is silent for longer than the origin read
   timeout (set to 60 s, the maximum without a quota increase); API Gateway closes after 10 idle minutes and
   after 2 hours in any case. Test: connect, authenticate, stay silent for 3 minutes, then edit the board from
   another tab - the patch must still arrive. If it does not, the SPA must send something (a presence message)
   at least every ~30 s and reconnect on close.
3. **Origin secret round trip.** `curl -s -o /dev/null -w '%{http_code}\n' "$SITE_URL/api/meetings/nope"` -> `404`
   (through CloudFront), while the raw endpoint (`aws apigatewayv2 get-apis`) answers `403` to the same path, and
   `npx wscat -c wss://<ws-api-id>.execute-api.<region>.amazonaws.com/prod` is refused.
4. **Per-route throttling.** `RouteSettings` of the `$default` stage name the admin and webhook routes
   (the stage depends on them). Confirm in the console (HTTP API -> Throttling) that the three classes show up;
   hammering `/api/admin/setup` must yield `429` after the burst.
5. **CSP and WebSocket.** `connect-src 'self'` covers `wss://` on the same host in current browsers (CSP Level 3);
   open the board in the browsers you support and check that the console shows no CSP violation.
6. **Bedrock ARNs.** The resource form for `bedrock-mantle:CreateInference` is unconfirmed (see runbook step 3).
   The policy is pinned to the configured region(s): if `llmModel` is a cross-region inference profile, list
   every destination region in `-c bedrockRegions=...`, or the first tick logs `AccessDenied`.
7. **Reserved concurrency in a new account.** Accounts with a small Lambda concurrency quota (new accounts:
   10) cannot reserve 51: the deployment fails with "decreases account's UnreservedConcurrentExecution below
   its minimum value". Request a quota increase, or deploy with
   `-c httpConcurrency=0 -c wsConcurrency=0 -c tickConcurrency=0 -c sweepConcurrency=0` (no reservation).
8. **Notion `PATCH /v1/blocks/{id}` for a callout** (key rotation rewrites the posted link in place) and
   `DELETE /v1/blocks/{id}` (meeting deletion) are implemented from the API reference, not exercised live.

## Context flags

| Flag | Default | Effect |
|---|---|---|
| `llmProvider` | `bedrock` | `LLM_PROVIDER` (`bedrock` or `anthropic`) |
| `llmModel` | unset | `LLM_MODEL` (app default: `anthropic.claude-haiku-5-5` / `claude-haiku-5-5`) |
| `bedrockRegion` | unset | `BEDROCK_REGION` (app default: the Lambda's region) |
| `sweepEnabled` / `sweepRateMinutes` | `true` / `1` | periodic sweep: Notion detection **and tick-chain recovery** (see below) |
| `pollIntervalSeconds` | unset (app default `15`) | `POLL_INTERVAL_SECONDS`: seconds between two polls of a live meeting. Whole number, 5–900 (900 s is the longest SQS delay) |
| `summarizeMinChars` | unset (app default `400`) | `SUMMARIZE_MIN_CHARS`: new transcript characters that trigger a summarizer call at once. Whole number, 1–3600 |
| `summarizeMaxWaitSeconds` | unset (app default `45`) | `SUMMARIZE_MAX_WAIT_SECONDS`: longest wait before a smaller backlog is summarized. Whole number, 1–3600 |
| `pointInTimeRecovery` | `true` | DynamoDB PITR (billed on table size; `false` to switch off) |
| `presenceEnabled` | `true` | `PRESENCE_ENABLED`: relay of cursors / selections between participants |
| `budgetUsd` / `budgetEmail` | `10` / unset | AWS Budgets alert at 80% actual and 100% forecast (recommended) |
| `alarmEmail` | unset | SNS e-mail for the CloudWatch alarms (confirm the subscription mail) |
| `httpRateLimit` / `httpBurstLimit` | `20` / `50` | throttling of the board API (`/api/*`) |
| `webhookRateLimit` / `webhookBurstLimit` | `5` / `20` | throttling of `POST /webhooks/notion` |
| `adminRateLimit` / `adminBurstLimit` | `1` / `5` | throttling of `/api/admin/*` |
| `wsRateLimit` / `wsBurstLimit` | `20` / `50` | WebSocket throttling (handshakes and messages) |
| `httpConcurrency` / `wsConcurrency` / `tickConcurrency` / `sweepConcurrency` | `20` / `20` / `10` / `1` | reserved concurrency per Lambda; `0` = none |
| `wafEnabled` / `wafRateLimit` | `false` / `1000` | AWS WAF web ACL on the distribution: blocks an IP above `wafRateLimit` requests per 5 minutes. **About 6 USD/month** (5 web ACL + 1 rule) plus 0.60 USD per million requests. Deploys `MeetUpWafStack` in us-east-1 (bootstrap that region too) |
| `domainName` + `certificateArn` | unset | custom domain with an ACM certificate from us-east-1; minimum TLS 1.2 (`TLSv1.2_2021`). Both or neither |
| `bedrockRegions` | unset (= `bedrockRegion`, else the stack region) | comma-separated regions the tick role may call Bedrock in |
| `allowMissingWeb` | `false` | synthesize with a placeholder page when `dist/web` is not built |

### Pacing (`pollIntervalSeconds`, `summarizeMinChars`, `summarizeMaxWaitSeconds`)

These three tune latency against cost without a code change, e.g.

```sh
npx cdk deploy -c pollIntervalSeconds=30 -c summarizeMinChars=800 -c summarizeMaxWaitSeconds=90
```

- A flag that is not given sets no environment variable: the app's default applies.
- `cdk synth`/`deploy` rejects a value outside the range. The Lambdas validate again at start-up
  (`tuningFromEnv` in `src/app/config.ts`): a variable edited by hand to something invalid is ignored with a
  logged warning (`invalid setting ignored, using the default`) and the default is used.
- What a setting costs or saves: `npm run cost -- --poll-interval 30 --summarize-min-chars 800 --summarize-max-wait 90`.

### Tick-chain recovery (needs the sweep)

Each live meeting is driven by one chain of delayed SQS messages. If a chain's message is lost (it failed three
times and went to `TickDlq`), nothing would poll that meeting any more. The sweep repairs this: on every run it
reads the index of live meetings (`pk = LIVE`) and, for each one whose last tick was claimed more than
`pollIntervalSeconds` + 300 s ago (`chainStaleSeconds`), sends the tick message again. A healthy chain is never
affected: the repeated message is only accepted once the previous tick's lease has run out, and duplicates collapse.

**With `-c sweepEnabled=false` this recovery is not available** (and neither is the detection of meetings whose
webhook was missed): a meeting whose chain died stays `live` and frozen until its data expires. Keep the sweep on
unless you accept that; `-c sweepRateMinutes=5` is the cheaper compromise (recovery then takes up to ~10 min).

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
   aws ssm put-parameter --type SecureString --name /meet-up/origin-secret --value "$(openssl rand -hex 32)"
   # only for -c llmProvider=anthropic:
   read -rs V && aws ssm put-parameter --type SecureString --name /meet-up/anthropic-api-key --value "$V"
   ```

   | Parameter | Read by | Rule |
   |---|---|---|
   | `/meet-up/notion-token` | http, tick, sweep | required |
   | `/meet-up/admin-key` | http | required, **at least 32 characters** (the function refuses to start otherwise). It never leaves the operator: the browser extension uses revocable push tokens (`POST /api/admin/push-tokens`) |
   | `/meet-up/origin-secret` | http, ws | required, at least 32 characters of `A-Z a-z 0-9 _ -`; the same value goes into the stack parameter `OriginSecret` |
   | `/meet-up/anthropic-api-key` | tick | only with `llmProvider=anthropic` |

   Lambdas read these once per container; after changing a value, redeploy or wait for containers to recycle.
   A missing, empty or too short value is a startup error that names the parameter (never the value).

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
   ORIGIN_SECRET=$(aws ssm get-parameter --with-decryption --name /meet-up/origin-secret --query Parameter.Value --output text)
   npx cdk deploy --parameters OriginSecret="$ORIGIN_SECRET" -c budgetEmail=you@example.com -c alarmEmail=you@example.com
   unset ORIGIN_SECRET
   ```

   Later deployments: plain `npx cdk deploy ...` (CloudFormation keeps the previous `OriginSecret`).
   With `-c wafEnabled=true` there are two stacks: `npx cdk deploy --all --parameters MeetUpStack:OriginSecret=...`
   (and `npx cdk bootstrap aws://<account>/us-east-1` once).
   Note the outputs `SiteUrl` and `WebhookUrl`, confirm the SNS/Budgets subscription e-mails, and run the smoke
   tests under "UNVERIFIED".

5. **Notion integration**
   - Create an internal integration at notion.so/profile/integrations with *read content*, *insert content*
     capabilities; its secret is `/meet-up/notion-token`. Share the pages/teamspaces that hold meeting notes
     with the integration.
   - In the integration's **Webhooks** tab add a subscription for `WebhookUrl`
     (`https://<cloudfront-domain>/webhooks/notion`), events `page.created` and `page.content_updated`.
   - Notion sends a one-time verification request. The app accepts it only inside a 10-minute window that
     the operator opens (there is no trust on first use). Open the window, let Notion send the request,
     then read the token back and paste it into Notion's "Verify" dialog:

     ```sh
     ADMIN=$(aws ssm get-parameter --with-decryption --name /meet-up/admin-key --query Parameter.Value --output text)
     curl -s -X POST -H "Authorization: Bearer $ADMIN" "$SITE_URL/api/admin/webhook-arm"
     # ... add the subscription in Notion now ...
     curl -s -H "Authorization: Bearer $ADMIN" "$SITE_URL/api/admin/setup"
     # -> {"verificationToken":"secret_...","webhookUrl":"https://.../webhooks/notion"}
     ```

     Arming again later allows the token to be replaced (e.g. after re-creating the subscription).

   - Start an AI Meeting Notes recording on a shared page: within about a minute a "ライブ議事ボード" callout
     with the board link appears on the page (one link: whoever has it can read and edit).
     Manual start: `POST $SITE_URL/api/meetings` with the admin key. Only the pages shared with the
     integration are ever processed - that sharing is the opt-in.

6. **Operate**: tick failures land in the `TickDlq` queue after 3 attempts (alarm `TickDlqNotEmptyAlarm`;
   the sweep then restarts that meeting's tick chain by itself; look for `tick chain silent` in the sweep log);
   each function logs to its own log group created by the stack (`MeetUpStack-HttpLogs...` etc., 2-week
   retention). `AdminRefusedAlarm` fires on 5 admin requests answered 401/403 within 5 minutes (the http
   function logs `admin request refused` for each): somebody is guessing the admin key, or a script uses an old
   one. To erase one meeting completely: `DELETE $SITE_URL/api/meetings/<id>` (meeting key or admin key).
   Restoring the table to a point in time (PITR) creates a NEW table: point `TABLE_NAME` at it or copy rows back.

7. **Destroy**

   ```sh
   npx cdk destroy
   ```

   The DynamoDB table is retained on purpose (meeting data) and protected against deletion. Delete it and
   the SSM parameters by hand if you really want everything gone:

   ```sh
   aws dynamodb update-table --table-name <TableName output> --no-deletion-protection-enabled
   aws dynamodb delete-table --table-name <TableName output>
   aws ssm delete-parameters --names /meet-up/notion-token /meet-up/admin-key /meet-up/origin-secret /meet-up/anthropic-api-key
   ```

   With WAF: `npx cdk destroy --all`.

## Cost model

```sh
cd infra && npm run cost            # table for the small / medium / large scenarios + idle
cd infra && npm run cost -- --json  # machine-readable
```

Numbers come from `../docs/cost-model.json` (unit prices with source and date, assumptions, scenarios);
the maths is in `lib/cost.ts` and is pinned by `test/cost.test.ts`.

Headline numbers of the v2 model (Tokyo, list prices, 60-minute meetings; `npm run cost` prints the breakdown):

| Scenario | per meeting (marginal) | month, list | month, after always-free allowances |
|---|---|---|---|
| idle (0 meetings) | - | $1.51 | $0.06 |
| small (20 meetings, 6 participants) | $0.110 | $3.72 | $2.11 |
| medium (100 meetings, 8 participants) | $0.124 | $13.98 | $11.63 |
| large (500 meetings, 10 participants) | $0.142 | $72.78 | $66.57 |

What changed against v1 (medium went from $0.050 to $0.124 per meeting): the LLM prompt of the discussion map
is about twice as large ($0.041 -> $0.082 per meeting; estimate from `docs/ux.html`, not measured); presence
(1 message/s per participant during 10% of the meeting, relayed to the others) adds about $0.03 per meeting
with 8 participants and grows with the square of the audience (`-c presenceEnabled=false` removes it); replay
events double the write units of a commit and triple the stored size; WebSocket frames now leave through
CloudFront; point-in-time recovery adds $0.228 per GB-month of table; 7 alarms + 1 custom metric add $1.00 per
month at list price (free within the first 10 + 10 of an account). Not in the model: WAF (opt-in, about
6 USD/month) and a custom domain.
