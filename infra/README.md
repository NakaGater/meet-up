# meet-up infrastructure (AWS CDK v2)

The main stack, `MeetUpStack`, fully serverless and pay-per-use, plus (by default) `MeetUpWafStack` in us-east-1. Default region `ap-northeast-1`
(it follows `CDK_DEFAULT_REGION` / your AWS profile; nothing is region-specific).

| Resource | Notes |
|---|---|
| DynamoDB table | `pk`/`sk`, on-demand, TTL attribute `ttl`, **retained** on stack deletion, **deletion protection on**, **PITR on** (`-c pointInTimeRecovery=false`) |
| KMS key (customer-managed) | symmetric, **rotation on**, **retained** on stack deletion; encrypts the access tokens of the orgs' Notion / Slack connections (ciphertext rows `TOK#<orgId>` of the table), always with the encryption context `{ orgId, provider }`. 1 USD/month |
| SQS tick queue + DLQ | SSE, visibility 210 s (> tick timeout 180 s and > the app tick lease of 150 s), `maxReceiveCount` 3 |
| 4 Lambdas (Node.js 22, arm64) | `http` 256 MB/15 s, `ws` 256 MB/10 s, `tick` 512 MB/180 s, `sweep` 256 MB/30 s; esbuild bundles of `../src/handlers/*.ts`; logs kept 2 weeks; reserved concurrency 20 / 20 / 10 / 1 |
| HTTP API | `ANY /api/{proxy+}`, `ANY /api/admin/{proxy+}`, `POST /webhooks/notion/{token}` -> `http` (the token is the secret of the webhook URL; any other path below `/webhooks` is a 404 from API Gateway itself); one throttling class per route; access logs (30 days) |
| WebSocket API | `$connect`, `$disconnect`, `$default` -> `ws`; stage `prod`; throttled; access logs (30 days) |
| EventBridge rule | `rate(1 minute)` -> `sweep`: detects meetings a webhook missed and repairs dead tick chains (`-c sweepEnabled=false`, `-c sweepRateMinutes=5`) |
| S3 + CloudFront | private bucket (OAC); **one origin for everything**: `/api/*`, `/webhooks/*` -> HTTP API, `/ws` -> WebSocket API, the rest -> S3; security headers on every behaviour; `PriceClass_200` |
| CloudWatch alarms | 16 alarms into one SNS topic (always created): DLQ not empty, errors of each Lambda, refused admin requests, 4xx burst; operator events from the app log (sign-up limit reached, free AI pool used up, free live-board cap reached, account erase failing / still failing, a payment to refund by hand); http throttles, API 5xx, DynamoDB throttles. Mail to you with `-c alarmEmail=you@example.com`; descriptions are Japanese (what happened, what to do) |
| AWS Budgets | monthly cost budget, only with `-c budgetEmail=you@example.com` and/or `-c alarmEmail=…` (`-c budgetUsd=25`); it also notifies the alarm topic |
| AWS WAF (**on by default**) | second stack `MeetUpWafStack` in us-east-1: per-IP rate limits per class of path + two AWS managed rule groups; **12 USD/month** + 0.60 USD per million requests; `-c wafEnabled=false` to opt out |

Outputs: `SiteUrl`, `WsUrl`, `DistributionDomainName`, `TableName` (and `AlarmTopicArn` with `alarmEmail`).
There is no `WebhookUrl` output: the webhook URL ends in a secret path that only `POST /api/admin/webhook-arm` hands out (runbook step 5).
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
| Security headers on every behaviour | CSP `default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`, HSTS (2 years, subdomains), `nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, a minimal `Permissions-Policy`; API/webhook/WebSocket answers additionally `Cache-Control: no-store`. Only with `-c notionEmbed=true`, and only for the static site: `frame-ancestors https://www.notion.so` and no `X-Frame-Options` (ADR-18) | `sends the security headers...`, `notionEmbed=true (ADR-18...)` |
| Throttling per class of route | board API 200 rps / burst 400, webhook 5 / 20, admin 1 / 5, WebSocket 50 / 100 (all configurable). A limit is shared by all callers of a route: a high backstop that caps cost, it is not per client (the per-IP WAF limits bind one address) | `throttles per class of route` |
| Bounded concurrency | reserved concurrency http 20, ws 20, tick 10, sweep 1; the SQS mapping never delivers more than tick may run | `Lambda functions` |
| Least-privilege IAM | every function reads **only its own** SSM parameters by name (`ssm:GetParameters`, no listing by path): http `admin-key`, `notion-token`, `origin-secret`; ws `origin-secret`; tick `notion-token` (+ `anthropic-api-key` with `llmProvider=anthropic`); sweep `notion-token`; with Slack huddles on, additionally http `slack-signing-secret`, `slack-bot-token` and tick `slack-bot-token`. Decrypt only through the `aws/ssm` key. `sqs:SendMessage`: http, tick, sweep. `execute-api:ManageConnections`: http, ws, tick. Bedrock: tick only, Anthropic models only, this account, the configured region(s) only. The key of the orgs' connections: `kms:Decrypt` for http, tick and sweep (ws has no statement on it and is not told its ARN, `CONNECTIONS_KMS_ARN`), `kms:Encrypt` for http only; both only with an encryption context of exactly the keys `orgId` and `provider`, and only for provider `notion` (plus `slack` for http and tick when Slack huddles are on). IAM cannot bind `orgId` to a caller (every function acts for every org): that a ciphertext is only ever usable as the token of the org it was stored for is enforced by KMS through the context | `IAM least privilege`, `the key of the orgs' connections` |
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
| `llmToolChoice` | unset (app default `forced`) | `LLM_TOOL_CHOICE` of the tick function: `forced` or `auto`. Larger models (with extended thinking) need `auto` |
| `llmFinalModel` | unset | `LLM_FINAL_MODEL` of the tick function: a separate (larger) model for the closing passes of a meeting. With Bedrock it must be callable in the configured region(s) |
| `bedrockRegion` | unset | `BEDROCK_REGION` (app default: the Lambda's region) |
| `sweepEnabled` / `sweepRateMinutes` | `true` / `1` | periodic sweep: Notion detection **and tick-chain recovery** (see below) |
| `pollIntervalSeconds` | unset (app default `15`) | `POLL_INTERVAL_SECONDS`: seconds between two polls of a live meeting. Whole number, 5–900 (900 s is the longest SQS delay) |
| `summarizeMinChars` | unset (app default `600`) | `SUMMARIZE_MIN_CHARS`: new transcript characters that trigger a summarizer call at once. Whole number, 1–3600 |
| `summarizeMaxWaitSeconds` | unset (app default `60`) | `SUMMARIZE_MAX_WAIT_SECONDS`: longest wait before a smaller backlog is summarized. Whole number, 1–3600 |
| `maxLiveHuddles` / `maxLiveHuddlesPerChannel` | unset (app default `20` / `3`) | `MAX_LIVE_HUDDLES` / `MAX_LIVE_HUDDLES_PER_CHANNEL`: boards of Slack huddles that may be live at once, in the deployment / in one channel. A huddle above either gets no board (one log line). Whole number, 1–1000 |
| `monthlyAiHoursCap` | unset (no cap); **required with `notionOAuthClientId`** | `MONTHLY_AI_HOURS_CAP`: the pool of the free plan. The most hours of AI time all accounts on the free plan together may use in one calendar month (Asia/Tokyo). When reached, every account on the free plan stops being summarized until the next month and one error line (`the system-wide monthly cap of AI time is reached: ...`) is logged; paid plans neither count nor stop. Whole number, 1–1000000 |
| `maxSignupsPerDay` | unset (no brake); **required with `notionOAuthClientId`** | `MAX_SIGNUPS_PER_DAY`: the most new accounts that may be made per day (Asia/Tokyo). Above it the first sign-in of a new person ends on the failure page (`connect-failed.html#signups`); people who have an account, or join one by invitation, are never stopped. One error line per day. Whole number, 1–100000. The stack refuses to synthesize with `notionOAuthClientId` unless this and `monthlyAiHoursCap` are both given |
| `maxLiveAccountMeetings` | unset (app default `100`) | `MAX_LIVE_ACCOUNT_MEETINGS`: live boards all accounts together (never the default org) may have at a time. 1 to 10000 |
| `pointInTimeRecovery` | `true` | DynamoDB PITR (billed on table size; `false` to switch off) |
| `presenceEnabled` | `true` | `PRESENCE_ENABLED`: relay of cursors / selections between participants |
| `notionResults` | `true` | `NOTION_RESULTS_ENABLED`: when a Notion meeting ends (and when its board is changed afterwards) its results (final summary, decisions, open issues, actions as to-dos) are written to the end of the meeting's Notion page, replacing the section written before. `false` writes nothing but the board link |
| `notionEmbed` | `false` (**off**) | The board inside the Notion page (ADR-18). One switch for two things that only work together: `NOTION_EMBED_ENABLED=true` (the app follows the board link with an `embed` block) and the response headers of the **static site only**: `frame-ancestors https://www.notion.so` instead of `'none'`, and no `X-Frame-Options`. API / webhook / WebSocket answers stay unframable. **Never verified on real Notion** (which origin frames an embed, the desktop app's origin, whether the URL fragment survives): keep it off until checked in a test workspace |
| `budgetUsd` / `budgetEmail` | `25` / unset | AWS Budgets alert at 80% actual and 100% forecast (recommended) |
| `alarmEmail` | unset | SNS e-mail for the CloudWatch alarms and the budget (confirm the subscription mail; a malformed address is refused). Unset: the topic and the alarms exist, nobody is subscribed |
| `httpRateLimit` / `httpBurstLimit` | `200` / `400` | throttling of the board API (`/api/*`), shared by all callers: a backstop sized by `httpConcurrency`; the per-IP WAF limit is what binds one client |
| `webhookRateLimit` / `webhookBurstLimit` | `5` / `20` | throttling of `POST /webhooks/notion/{token}` |
| `oauthRateLimit` / `oauthBurstLimit` | `20` / `40` | throttling of each of `GET /oauth/notion/start` and `GET /oauth/notion/callback` (shared by everybody who signs in; 100 times what WAF lets one IP send to `/oauth/*`, which is in the sign-in class together with `/api/join`) |
| `adminRateLimit` / `adminBurstLimit` | `1` / `5` | throttling of `/api/admin/*` |
| `wsRateLimit` / `wsBurstLimit` | `50` / `100` | WebSocket throttling (handshakes and messages), shared; the app closes a connection beyond 30 frames per 10 s |
| `httpConcurrency` / `wsConcurrency` / `tickConcurrency` / `sweepConcurrency` | `20` / `20` / `10` / `1` | reserved concurrency per Lambda; `0` = none |
| `wafEnabled` | `true` | AWS WAF web ACL on the distribution (see "AWS WAF" below). **12 USD/month** (5 web ACL + 7 rules) plus 0.60 USD per million requests. Deploys `MeetUpWafStack` in us-east-1 (bootstrap that region too). `false` = no web ACL, one stack |
| `wafRateLimit` / `wafWebhookRateLimit` / `wafSigninRateLimit` / `wafWsRateLimit` / `wafAdminRateLimit` | `3000` / `600` / `60` / `100` / `50` | requests per 5 minutes from one IP above which WAF answers that IP 429 (`{"error":"rate_limited"}`, `Retry-After: 30`); paths are URL-decoded and normalised before they are classed: everything else (board API, site) / `/webhooks/*` / `/oauth/*` and `/api/join` (sign-in) / WebSocket handshakes (`/ws`) / `/api/admin/*`. 10 to 2,000,000,000 |
| `accessLogs` | `true` | API Gateway access logs of the HTTP API and the WebSocket stage (see "Access logs" below); `false` to switch off |
| `slackTeamId` + `slackAppId` | unset (Slack huddles **off**) | the one Slack workspace (`T…`) and the one Slack app (`A…`) whose events are acted on. Both or neither. Only with them: the route `POST /webhooks/slack/events` (throttled like the Notion webhook, own bucket), `SLACK_TEAM_ID` / `SLACK_APP_ID` on the http function, and the Slack secrets named for and readable by http (`slack-signing-secret`, `slack-bot-token`) and tick (`slack-bot-token`). See "Slack huddles" in the runbook |
| `stripePricePersonal` + `stripePriceTeam` + `stripePriceBusiness` | unset (paid subscriptions **off**) | the Stripe Price (`price_…`) of each paid plan. All three or none. Only with them: the route `POST /webhooks/stripe` (throttled like the Notion webhook, own bucket), `STRIPE_PRICE_*` on the http and sweep functions, and the secrets `stripe-secret-key` and `stripe-webhook-secret` named for and readable by those two (SSM SecureString, created before the deployment). Steps: operator guide, "有料プラン（Stripe）を始める" |
| `notionOAuthClientId` | unset (Notion OAuth install **off**) | the OAuth client id of the public Notion connection. Only with it: the routes `GET /oauth/notion/start` and `GET /oauth/notion/callback` (throttled by `oauthRateLimit`), the CloudFront behaviour `/oauth/*`, `NOTION_OAUTH_CLIENT_ID` on the http function, the secret `notion-oauth-client-secret` named for and readable by http, and `kms:Encrypt` for the provider `notion-refresh` (http only; no function may decrypt it). See "Other Notion workspaces" in the runbook |
| `notionWorkspaceId` | unset | the id (UUID) of the deployment's own Notion workspace: an OAuth install of it is refused and its events at the connection webhook are ignored. Optional |
| `maxLiveMeetingsPerOrg` | unset (app default `10`) | `MAX_LIVE_MEETINGS_PER_ORG`: live boards one connected org (never the default org) may have at a time. 1 to 1000 |
| `domainName` + `certificateArn` | unset | custom domain with an ACM certificate from us-east-1; minimum TLS 1.2 (`TLSv1.2_2021`). Both or neither |
| `bedrockRegions` | unset (= `bedrockRegion`, else the stack region) | comma-separated regions the tick role may call Bedrock in |
| `allowMissingWeb` | `false` | synthesize with a placeholder page when `dist/web` is not built |

### AWS WAF (on by default)

API Gateway throttling is shared by all callers of a route: one address can use it all up. The web ACL in
front of CloudFront adds per-client limits and filters. Rules in order:

| # | Rule | Action |
|---|---|---|
| 0-3 | rate limit per IP for `/api/admin/*` (50 / 5 min), `/webhooks/*` (600), `/oauth/*` and `/api/join` (60), `/ws` handshakes (100) | block (429) |
| 4 | rate limit per IP for everything else (3000 / 5 min) | block (429) |
| 5 | `AWSManagedRulesKnownBadInputsRuleSet` (Log4j/JNDI strings, exploit probes) | **block** |
| 6 | `AWSManagedRulesCommonRuleSet` | **count only** |

The common rule set only counts because several of its rules match this API by design: `SizeRestrictions_BODY`
refuses bodies over 8 KB (the transcript ingest sends up to 256 KB), and the XSS / generic body rules match
ordinary meeting prose and quoted code. Its matches are CloudWatch metrics (`MeetUpAWSManagedRulesCommonRuleSet`);
switch single rules to block per deployment once you have looked at them. Several people behind one NAT
address share one rate limit: raise `wafRateLimit` / `wafWsRateLimit` for a large office.

Sampled requests and WAF logging are **off on purpose**: both record full request URIs, and the path of a
webhook request ends in a secret. Opting out (`-c wafEnabled=false`) saves 12 USD/month and leaves the
shared API Gateway throttles, reserved concurrency and the app's own limits (per-meeting write rate, LLM
budget, connection caps) as the only protection against a flood from a single address.

### Access logs (on by default)

Both API stages write one JSON line per request / route invocation to their own CloudWatch log group
(`HttpAccessLogs`, `WsAccessLogs`, kept 30 days): `time`, `ip`, `routeKey`, `status`, `latencyMs`. Never the
path or the query string - `routeKey` is the route's template (`POST /webhooks/notion/{token}`), so the
webhook secret cannot end up there. Notes:

- `ip` is the address API Gateway saw, i.e. a **CloudFront edge**, not the viewer (HTTP API access logs
  cannot log a header such as `X-Forwarded-For`). They still give per-route volume, status and latency over time.
- A WebSocket stage can only log through the role in the **region-wide API Gateway account settings**. The
  stack creates that role (`AmazonAPIGatewayPushToCloudWatchLogs`) and sets it (`AWS::ApiGateway::Account`);
  both are **retained** when the stack is deleted. If the account already uses its own role there, this
  replaces it with an equivalent one; deploy with `-c accessLogs=false` if that is not wanted.
- Cost: about 150 bytes per line at CloudWatch Logs ingestion prices (cents per month in every scenario).

### Pacing (`pollIntervalSeconds`, `summarizeMinChars`, `summarizeMaxWaitSeconds`)

These three tune latency against cost without a code change, e.g.

```sh
npx cdk deploy -c pollIntervalSeconds=30 -c summarizeMinChars=800 -c summarizeMaxWaitSeconds=120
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
   | `/meet-up/notion-oauth-client-secret` | http | only with `notionOAuthClientId`; used for `POST https://api.notion.com/v1/oauth/token` and nothing else |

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
   There are two stacks (WAF is on by default): `npx cdk deploy --all --parameters MeetUpStack:OriginSecret=...`
   (and `npx cdk bootstrap aws://<account>/us-east-1` once). With `-c wafEnabled=false` there is only `MeetUpStack`.
   Note the output `SiteUrl`, confirm the SNS/Budgets subscription e-mails, and run the smoke
   tests under "UNVERIFIED".

5. **Notion integration**
   - Create an internal integration at notion.so/profile/integrations with *read content*, *insert content*
     capabilities; its secret is `/meet-up/notion-token`. Share the pages/teamspaces that hold meeting notes
     with the integration.
   - Make the webhook URL. Its last path segment is a random secret: the app stores only its hash,
     answers 404 at every other path, and shows the URL **once**, in the answer to this call. Arming also
     opens the 10-minute window in which the one verification request of Notion is accepted (there is no
     trust on first use):

     ```sh
     ADMIN=$(aws ssm get-parameter --with-decryption --name /meet-up/admin-key --query Parameter.Value --output text)
     curl -s -X POST -H "Authorization: Bearer $ADMIN" "$SITE_URL/api/admin/webhook-arm"
     # -> {"webhookUrl":"https://<site>/webhooks/notion/<secret>","armedUntil":"..."}
     ```

   - In the integration's **Webhooks** tab add a subscription for that `webhookUrl`, events `page.created`
     and `page.content_updated`. Notion sends its verification request; read the token back and paste it
     into Notion's "Verify" dialog:

     ```sh
     curl -s -H "Authorization: Bearer $ADMIN" "$SITE_URL/api/admin/setup"
     # -> {"webhookPathConfigured":true,"verificationTokenStored":true,"verificationToken":"secret_..."}
     ```

     Treat the webhook URL like a password (it is in no log, stack output or later API answer). Arming
     again makes a NEW URL, kills the old one at once and forgets the stored verification token: do it
     only to re-create the subscription, and enter the new URL in Notion. From then on an event needs both
     the secret path and Notion's signature.

   - Start an AI Meeting Notes recording on a shared page: within about a minute a "ライブ議事ボード" callout
     with the board link appears on the page (one link: whoever has it can read and edit).
     Manual start: `POST $SITE_URL/api/meetings` with the admin key. Only the pages shared with the
     integration are ever processed - that sharing is the opt-in.

6. **Slack huddles (optional, off by default; UNVERIFIED against the real Slack)**
   Everything the code assumes about Slack's payloads is listed at the top of `src/adapters/slack-http.ts`
   (UNVERIFIED ASSUMPTIONS): check that list on the first real huddle.
   - Create a Slack app (api.slack.com/apps, "From scratch", internal to your workspace). Bot token scopes:
     `channels:history` (+ `groups:history` for private channels), `files:read`, `users:read`, `chat:write`.
     Install it to the workspace.
   - Store its two secrets (Basic Information → *Signing Secret*; OAuth & Permissions → *Bot User OAuth Token*):

     ```sh
     read -rs V && aws ssm put-parameter --type SecureString --name /meet-up/slack-signing-secret --value "$V"
     read -rs V && aws ssm put-parameter --type SecureString --name /meet-up/slack-bot-token --value "$V"
     ```

     | Parameter | Read by | Rule |
     |---|---|---|
     | `/meet-up/slack-signing-secret` | http | only with Slack on; every event must be signed with it (HMAC-SHA256 over the raw body, at most 5 minutes old), or it is answered 401 before anything is read, stored or sent |
     | `/meet-up/slack-bot-token` | http, tick | only with Slack on; used for `https://slack.com/api/` and nothing else |

   - Deploy with the workspace id and the app id (neither is a secret; both are required, there is no
     "any workspace"): `npx cdk deploy ... -c slackTeamId=T0123ABCD -c slackAppId=A0123ABCD`.
     Without them the route does not exist (404) and no function may read the Slack parameters.
   - Event Subscriptions: Request URL `$SITE_URL/webhooks/slack/events` (Slack's URL verification is
     answered only when it is signed), bot events `message.channels` (+ `message.groups`). Invite the bot to
     the channels whose huddles should get a board - that invitation is the opt-in.
   - Start a huddle in such a channel: the board link appears as a reply in the huddle thread (one link:
     whoever has it can read and edit; it is rewritten on key rotation and removed on deletion). The
     transcript is read from the huddle's AI notes while it runs and for a grace period after it ends;
     without AI notes the board simply has no AI content.
   - Load: Slack delivers EVERY message of the channels the bot is in. Each is verified and dropped (one
     short http invocation, no DynamoDB access); `webhookRateLimit` / `wafWebhookRateLimit` bound it
     (about 2 USD per million messages with WAF on: CloudFront, WAF and API Gateway requests). A message
     that trips the blocking WAF rule group (known exploit strings) is answered 403 and never reaches the
     function; a throttled or refused delivery is retried by Slack up to three times.

7. **Other Notion workspaces (optional, off by default; partly UNVERIFIED against the real Notion)**
   - Create a PUBLIC Notion connection with the same three capabilities; register the redirect URI
     `$SITE_URL/oauth/notion/callback` exactly. Store its client secret and deploy with its client id:

     ```sh
     read -rs V && aws ssm put-parameter --type SecureString --name /meet-up/notion-oauth-client-secret --value "$V"
     npx cdk deploy ... -c notionOAuthClientId=<client id> -c monthlyAiHoursCap=300 -c maxSignupsPerDay=50 [-c notionWorkspaceId=<uuid of your own workspace>]
     ```

     Without the client id the routes do not exist (404) and no function may read the secret.
   - Notion signs every subscription with its own token, so the connection has a webhook URL of its own:
     `curl -s -X POST -H "Authorization: Bearer $ADMIN" "$SITE_URL/api/admin/connection-webhook-arm"`,
     subscribe the public connection to it (`page.created`, `page.content_updated`) and paste
     `connection.verificationToken` of `GET /api/admin/setup` into Notion. Events at this URL are routed
     by their `workspace_id` to the org that connected the workspace; any other is ignored.
   - A member of the other workspace opens `$SITE_URL/oauth/notion/start`. Anyone who can authorise the
     connection for a workspace replaces that workspace's connection (no sign-in or org admin yet).
   - An OAuth connection may not query the workspace's meeting notes: such an org is detected by its
     webhook events and by its watched pages (at most 20; the sweep reads 16 per run, 4 per org, for at
     most 16 orgs, round robin). Watched pages and disconnecting are app-layer use cases without a route.
   - UNVERIFIED: that the connection's subscription delivers every connected workspace's events with a
     top-level `workspace_id`, and that meeting-note changes of an OAuth connection produce events.

8. **Operate**: tick failures land in the `TickDlq` queue after 3 attempts (alarm `TickDlqNotEmptyAlarm`;
   the sweep then restarts that meeting's tick chain by itself; look for `tick chain silent` in the sweep log);
   each function logs to its own log group created by the stack (`MeetUpStack-HttpLogs...` etc., 2-week
   retention). `AdminRefusedAlarm` fires on 5 admin requests answered 401/403 within 5 minutes (the http
   function logs `admin request refused` for each): somebody is guessing the admin key, or a script uses an old
   one. To erase one meeting completely: `DELETE $SITE_URL/api/meetings/<id>` (meeting key or admin key).
   Restoring the table to a point in time (PITR) creates a NEW table: point `TABLE_NAME` at it or copy rows back.

   **Alarms for the operator** (the topic `AlarmTopic`, output `AlarmTopicArn`; no OK mails, an alarm closes by itself):
   the application's own log lines are counted by metric filters (namespace `MeetUp`, on the http, tick and sweep
   log groups; the filter is `{ $.message = "<start of the line>*" }`, the lines are JSON). `SignupLimitReachedAlarm`
   (`maxSignupsPerDay` reached; one line a day), `FreeAiPoolExhaustedAlarm` (`monthlyAiHoursCap`; one line a month),
   `LiveBoardCapReachedAlarm` (`maxLiveAccountMeetings`; stays on until 3 quiet hours), `AccountEraseFailedAlarm`
   (one failure in an hour; the sweep retries every minute) and `AccountEraseStillFailingAlarm` (3 hours running).
   Platform: `HttpThrottledAlarm` (5 in 5 min, 2 of 3 periods), `ApiServerErrorsAlarm` (10 5xx), `DynamoThrottledAlarm`
   (5 throttle events). `infra/test` reads the log texts in `src/` and fails when one of them changes
   (`OPERATOR_LOG_LINES`): change the constant in `lib/meet-up-stack.ts` together with the text. Not alarmed:
   WAF blocks on the sign-in class (the web ACL is a separate us-east-1 stack and the alarm would need its own
   topic; a spike is also a stream of 4xx, see `ApiClientErrorsAlarm`), tick queue age (the DLQ alarm and the sweep's restart of silent chains cover it).
   The topic is not KMS-encrypted (CloudWatch cannot publish to a topic under the AWS-managed key; a customer-managed key is 1 USD/month): TLS only, and its policy lets the CloudWatch alarms and this account's budget publish; messages hold alarm names and texts, no customer data.

9. **Destroy**

   ```sh
   npx cdk destroy
   ```

   The DynamoDB table is retained on purpose (meeting data) and protected against deletion. The KMS key of
   the orgs' connections is retained as well (without it the stored tokens could never be read again; it
   goes on costing 1 USD/month until you schedule its deletion with `aws kms schedule-key-deletion`). Delete
   the table and the SSM parameters by hand if you really want everything gone:

   ```sh
   aws dynamodb update-table --table-name <TableName output> --no-deletion-protection-enabled
   aws dynamodb delete-table --table-name <TableName output>
   aws ssm delete-parameters --names /meet-up/notion-token /meet-up/admin-key /meet-up/origin-secret /meet-up/anthropic-api-key \
     /meet-up/slack-signing-secret /meet-up/slack-bot-token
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
| idle (0 meetings) | - | $16.61 | $13.66 |
| small (20 meetings, 6 participants) | $0.097 | $18.57 | $15.46 |
| medium (100 meetings, 8 participants) | $0.112 | $27.86 | $24.03 |
| large (500 meetings, 10 participants) | $0.130 | $81.98 | $74.33 |

Of every month, **$12.00 is AWS WAF** (web ACL $5 + 7 rules; on by default since the second security audit).
With `-c wafEnabled=false` the months are $4.61 / $6.56 / $15.85 / $69.92 at list price. API Gateway access
logs (also on by default) are the difference to the earlier numbers: under half a cent per meeting.

What changed against v1 (medium went from $0.050 to $0.126 per meeting): the LLM prompt of the discussion map
is about twice as large ($0.041 -> $0.082 per meeting; estimate from `docs/ux.html`, not measured); presence
(1 message/s per participant during 10% of the meeting, relayed to the others) adds about $0.03 per meeting
with 8 participants and grows with the square of the audience (`-c presenceEnabled=false` removes it); replay
events double the write units of a commit and triple the stored size; WebSocket frames now leave through
CloudFront; point-in-time recovery adds $0.228 per GB-month of table; 17 alarm metrics (16 alarms) + 6 custom metrics add $3.50 per
month at list price (they were 7 + 1 = $1.00; with an account's always-free 10 alarms + 10 metrics: $0.70, was $0). Not in the model: a custom domain.
