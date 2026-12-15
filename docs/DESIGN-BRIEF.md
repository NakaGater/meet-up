# meet-up — Design brief (working contract for implementers; the HTML docs in docs/ are generated from and supersede this)

## Goal
Notion AI Meeting Notes が開始されたことを自動検知 → 文字起こしをリアルタイムに要約・構造化 → 共有可能・編集可能な Web ボードを配信。AWS サーバーレス・最小コスト。

## Verified external facts
- Notion block `type: "meeting_notes"` (Notion-Version >= 2026-03-11; older: `"transcription"`, same payload). Payload: `title?: RichText[]`, `status?: transcription_not_started|transcription_paused|transcription_in_progress|transcription_failed|summary_in_progress|notes_ready`, `children?: {summary_block_id?, notes_block_id?, transcript_block_id?}`, `recording?: {start_time?, end_time?}`, `calendar_event?`.
- Transcript: `GET /v1/blocks/{transcript_block_id}/children` (paginated: `start_cursor`, `page_size`<=100, response `results`, `has_more`, `next_cursor`). Child types unverified (assume any block with `<type>.rich_text[].plain_text`). No speaker fields. UNKNOWN whether children fill while recording -> system must work either way (and supports push ingestion as an alternative source).
- `POST /v1/blocks/meeting_notes/query` body `{sort?, limit}` -> `{results: Block[], has_more}` (shape of sort unverified; send `{limit}` only and sort client-side by last_edited_time).
- Webhook payload: `{id, timestamp, type, entity:{id,type}, data, workspace_id, subscription_id, integration_id, attempt_number, api_version}`. Relevant types: `page.created`, `page.content_updated` (`data.updated_blocks:[{id,type}]`). Handshake: one POST with body `{"verification_token":"secret_..."}`. Signature header `X-Notion-Signature: sha256=<hex>` = HMAC-SHA256(raw body, verification_token).
- Append blocks: `PATCH /v1/blocks/{block_id}/children` body `{children:[...], position?:{type:"after_block",after_block:{id}}}`. Notion-Version header to send: `2026-12-01`. Rate limit ~3 rps, 429 with `Retry-After`.
- Claude: model `claude-haiku-5-5` ($0.10/$0.50 per MTok in/out), Bedrock id `anthropic.claude-haiku-5-5`. Do NOT send temperature/top_p/top_k/budget_tokens/prefill. Use strict tool use (`tools:[{name, description, strict:true, input_schema}]`, `tool_choice:{type:'tool',name}`), read content blocks by `type` (first block may be `thinking`). Handle `stop_reason` `refusal` and `max_tokens`. `@anthropic-ai/sdk` (`new Anthropic()`), `@anthropic-ai/bedrock-sdk` (`new AnthropicBedrockMantle({awsRegion})` or `AnthropicBedrock`); both expose `messages.create`.

## Architecture (hexagonal)
- `src/core/**` pure domain (no I/O). `types.ts`, `ports.ts` are fixed contracts — do not change without telling the lead.
- `src/app/**` use cases depending only on ports.
- `src/adapters/**` AWS (DynamoDB single table, API GW WebSocket management, SQS, SSM), Notion HTTP (plain `fetch`, no SDK), Claude summarizer.
- `src/handlers/**` Lambda entrypoints (thin).
- `src/local/**` in-memory adapters + local dev server (node:http + ws) + Notion simulator + deterministic fake summarizer => whole system runs offline for E2E.
- `web/src/**` Preact SPA. `infra/` AWS CDK. `extension/` optional Chrome MV3 extension (push source). `e2e/` Playwright.

AWS: CloudFront+S3 (SPA) / API Gateway HTTP API -> `http` Lambda / API Gateway WebSocket -> `ws` Lambda / SQS delay queue -> `tick` Lambda (self-rescheduling poll loop per live meeting) / EventBridge rate(1 min) -> `sweep` Lambda / DynamoDB on-demand single table / SSM Parameter Store SecureString for secrets / Bedrock (or Anthropic API) for Claude.

## Core API (src/core) — pure functions
`board.ts`
```ts
export interface BoardState { items: BoardItem[]; itemCounter: number; summary: string; summaryLocked: boolean }
export interface ApplyCtx { now: string; editor: string }
export const MAX_AI_OPS = 40; export const MAX_TEXT = 500; export const MAX_DETAIL = 2000; export const MAX_SHORT = 100; // owner/due
// AI: never throws. Rules: process at most MAX_AI_OPS ops in order.
//  add: trim text; skip if empty/invalid kind/invalid status for kind; skip 'duplicate' if any existing item (incl. tombstones) of the same kind has the same normalized text (NFKC, lowercase, whitespace removed); default status per kind (topic:'active', decision:'decided', open_question:'open', action_item:'todo'); topicId resolved via batch `ref` map or existing non-deleted topic id, else ''. New id = `i${itemCounter+1}`, order = itemCounter+1, version 1, origin 'ai', updatedBy 'AI'.
//  update: skip not_found / deleted item; drop fields that are in lockedFields; drop invalid values (empty text, status invalid for kind, topicId not an existing non-deleted topic or ''/self); drop fields whose value is unchanged; if nothing remains -> skipped ('locked' if any field was dropped for lock, else 'noop'); else version+1, updatedBy 'AI'.
//  remove: skip not_found/already deleted; skip 'locked' if origin==='human' or lockedFields non-empty; else deleted=true, version+1.
//  summary: applied only if !summaryLocked, non-empty after trim, different from current; truncated to MAX_DETAIL.
//  Texts truncated to limits. Returns the new state, the list of changed items (final versions, each once), and whether summary changed.
export function applyAiResult(state: BoardState, result: AiResult, ctx: {now: string}): { state: BoardState; changed: BoardItem[]; summaryChanged: boolean; skipped: Array<{index: number; reason: string}> }
// Human: add (origin 'human', lockedFields = all provided non-empty editable fields incl. 'text'; duplicates allowed), update (baseVersion must equal current version else {ok:false,reason:'conflict',current}; deleted item -> 'not_found'; validated like AI; changed fields are added to lockedFields; no change -> 'noop'), delete (tombstone), restore (undelete), unlock (remove from lockedFields; 'noop' if none removed), set_summary (sets summary + summaryLocked=true; 'invalid' if empty), unlock_summary.
export function applyHumanOp(state: BoardState, op: HumanOp, ctx: ApplyCtx): { state: BoardState; outcome: ApplyOutcome | {ok:true; summary:true} ; changed: BoardItem[]; summaryChanged: boolean }
export function isValidStatus(kind: ItemKind, status: string): boolean
export function validateHumanOp(input: unknown): HumanOp | undefined   // structural validation of untrusted JSON
```
`transcript.ts`
```ts
// Diff source transcript against stored segments. A source segment is new/changed when no stored segment with the same sourceId has identical text+speaker (latest seq per sourceId wins). Empty-text source segments ignored. Assign seq = lastSeq+1.. in source order.
export function diffTranscript(stored: TranscriptSegment[], source: SourceTranscript['segments'], lastSeq: number): TranscriptSegment[]
// Latest version of each sourceId only, ordered by seq.
export function currentSegments(stored: TranscriptSegment[]): TranscriptSegment[]
export interface SummarizePolicy { minChars: number; maxWaitSeconds: number }
// pending = current segments with seq > summarizedSeq. true if final&&pending non-empty, or chars>=minChars, or (pending non-empty && (lastSummarizedAt==='' ? since lastTranscript... : now-lastSummarizedAt >= maxWaitSeconds)). Exact rule: elapsed measured from lastSummarizedAt, or from meeting.createdAt when never summarized.
export function shouldSummarize(args: {pendingChars: number; final: boolean; now: string; lastSummarizedAt: string; createdAt: string}, policy: SummarizePolicy): boolean
export interface LifecyclePolicy { maxDurationSeconds: number; idleTimeoutSeconds: number }
// 'end' if source ended, or now-createdAt >= maxDuration, or now-lastTranscriptAt >= idleTimeout; else 'continue'
export function lifecycleDecision(args: {sourceState: 'in_progress'|'ended'; now: string; createdAt: string; lastTranscriptAt: string}, policy: LifecyclePolicy): 'continue' | 'end'
```
`notion.ts`
```ts
export function parseMeetingBlock(block: unknown, pageId: string): DetectedMeetingBlock | undefined  // accepts type meeting_notes or transcription; pageId falls back to block.parent.page_id when '' is passed
export function parseTranscriptBlocks(blocks: unknown[]): SourceTranscript['segments'] // sourceId = block.id; text = joined rich_text plain_text of block[block.type]; speaker: if text matches /^([^:：]{1,40})[:：]\s*(.+)$/s then speaker=group1,text=group2 else ''
export type WebhookAction = { kind: 'verification'; token: string } | { kind: 'page_changed'; pageId: string } | { kind: 'ignore' }
export function parseWebhook(body: unknown): WebhookAction  // page.created / page.content_updated with entity.type==='page' -> page_changed
export function verifySignature(rawBody: string, signatureHeader: string | undefined, token: string): boolean // constant-time
export function parseNotionPageId(urlOrId: string): string | undefined // 32-hex (with or without dashes) from id or notion URL; returns dashed lowercase uuid
export function boardLinkBlocks(url: string): unknown[] // Notion callout block(s) "📋 ライブ議事ボード" with link
```
`prompt.ts`
```ts
export const SYSTEM_PROMPT: string  // Japanese-meeting-aware instructions; stable (cacheable)
export const BOARD_TOOL: { name: 'update_board'; description: string; strict: true; input_schema: object } // JSON schema for AiResult (additionalProperties:false, all props required w/ '' defaults as needed by strict mode)
export function buildUserMessage(input: SummarizerInput): string // compact: board items as JSON lines (id, kind, status, text, detail, owner, due, topicId, locked fields, deleted), context, new transcript
export function parseAiResult(toolInput: unknown): AiResult // tolerant validation; drops malformed ops; never throws
```
`auth.ts`
```ts
export function hashKey(key: string): string // sha256 hex
export function accessFor(meeting: Meeting, key: string | undefined): 'edit' | 'view' | 'none' // constant-time compare of hashes
```
`wire.ts`: `toSnapshot(meeting, items, access): BoardSnapshot`, `toPatch(meeting, changedItems, meetingChanged: boolean): BoardPatch`.

## App layer (src/app) — `createApp(deps: Deps, config: AppConfig)` returning use cases
Deps = { meetings: MeetingRepository; connections: ConnectionRepository; broadcaster: Broadcaster; scheduler: TickScheduler; notion: NotionGateway; summarizer: Summarizer; config: ConfigStore; clock: Clock; ids: IdGenerator; log: Logger }
AppConfig = { publicBaseUrl: string; adminKey: string; pollIntervalSeconds (15); summarize: SummarizePolicy ({minChars: 400, maxWaitSeconds: 45}); lifecycle: LifecyclePolicy ({maxDurationSeconds: 14400, idleTimeoutSeconds: 1800}); recentlyEndedWindowSeconds (1800); contextSegments (3) }
Use cases:
- `handleWebhook(rawBody, signatureHeader)`: handshake -> `config.setIfAbsent('notion.verificationToken', token)` (trust on first use) -> 200. Otherwise require stored token + valid signature (else 401). page_changed -> `detectPage(pageId)`.
- `detectPage(pageId)`: `notion.findMeetingBlocks`; for each block -> `ensureMeetingForBlock`.
- `sweep()`: `notion.listRecentMeetingBlocks(20)` -> ensure for each.
- `ensureMeetingForBlock(block)`: if `findMeetingIdBySource('notion:'+blockId)` exists -> nothing. If state 'in_progress', or 'ended' with lastActivityAt within recentlyEndedWindow -> create meeting (random id, editKey, viewKey; store hashes), `createMeeting(m, sourceKey)` (false -> someone else won; stop), `notion.postBoardLink(pageId, blockId, editUrl)` (failure logged, not fatal), `scheduleTick(id, 0)`. 'not_started' -> nothing.
- `createMeetingManually({notionPage?: string, title?: string})` (admin): notion page -> detect blocks regardless of state window (must find one else 404) ; no notionPage -> push-source meeting. Returns {meetingId, editUrl, viewUrl}.
- `tick(meetingId)`: see below.
- `getSnapshot(meetingId, key)`, `getTranscript(meetingId, key)`, `applyOp(meetingId, key, editor, op)` (edit access; optimistic retry up to 5 on commit failure; broadcast patch on change; returns outcome), `ingestSegments(meetingId, key, segments[{sourceId, speaker, text}])` (edit access; diff+store; push-source only), `endMeeting(meetingId, key)`, `connect(meetingId, key, connectionId)` (view or edit), `disconnect(connectionId)`, `setupInfo(adminKey)`.
- URL format: `${publicBaseUrl}/#/m/${meetingId}/${key}`.
Tick algorithm: load meeting; missing/ended -> return. If source notion: fetchTranscript (error -> log, reschedule, return); diffTranscript; putSegments; commit bookkeeping (lastSeq, lastTranscriptAt if new segments, title if changed [title change is client-visible -> revision+1 + broadcast]). decision = lifecycleDecision(...). final = decision==='end'. If shouldSummarize: summarizer.summarize (error -> log; do not advance; if final still end the meeting) -> applyAiResult on FRESH state with commit retry (up to 5) -> summarizedSeq = max pending seq, lastSummarizedAt = now; revision+1 only if something visible changed; broadcast patch. If final: status 'ended', endedAt, revision+1, broadcast; no reschedule. Else scheduleTick(pollIntervalSeconds). Broadcast = for each connection `send`; false -> removeConnection.

## HTTP API (single router `src/app/http.ts`: `route(app, req:{method, path, query, headers(lowercased), body:string}) -> {status, headers, body}`), JSON, CORS `*`
- `POST /webhooks/notion`
- `GET /api/meetings/{id}` (Authorization: Bearer <key>) -> BoardSnapshot | 404 (also for bad key: do not reveal existence)
- `GET /api/meetings/{id}/transcript` -> {segments}
- `POST /api/meetings/{id}/ops` body {editor: string, op: HumanOp} -> 200 {outcome} | 409 {outcome} on conflict | 400 invalid | 403 view-only key
- `POST /api/meetings/{id}/segments` body {segments:[...]} -> 200 {accepted:n}
- `POST /api/meetings/{id}/end` -> 200
- `POST /api/meetings` (Bearer adminKey) body {notionPage?, title?} -> 201 {meetingId, editUrl, viewUrl}
- `GET /api/admin/setup` (Bearer adminKey) -> {verificationToken?: string, webhookUrl}
- `OPTIONS *` -> 204. Unknown -> 404.
WebSocket: connect URL `wss://.../?meetingId=..&key=..`; server pushes `BoardPatch` JSON. Client reconnects with backoff and refetches snapshot on reconnect or revision gap.

## DynamoDB single table (pk, sk)
`M#<id>` / `META` meeting; `M#<id>` / `ITEM#<itemId>`; `M#<id>` / `SEG#<seq 8-digit zero padded>`; `M#<id>` / `CONN#<connId>`; `CONN#<connId>` / `META` {meetingId}; `SRC#<sourceKey>` / `META` {meetingId}; `CFG#<key>` / `META` {value}. TTL attribute `ttl` (epoch seconds) on CONN rows (24h). commit = TransactWriteItems (META with condition writeCount = :expected, plus item Puts). createMeeting = transaction with attribute_not_exists on SRC row.

## Testing rules (non-negotiable)
- Vitest. Tests colocated `*.test.ts(x)`. Tests assert observable behaviour through public APIs only (inputs -> outputs / effects on fakes); never spy on private helpers or assert call order of internals unless that order IS the behaviour. They must survive refactoring.
- Mutation testing: Stryker (`npx stryker run -m 'src/core/board.ts'` to scope). Target: 100% mutation score for your files. Every surviving mutant must be killed by a meaningful behavioural test, or the code simplified so the mutant cannot exist. `// Stryker disable next-line <mutator>: <reason>` only for provably equivalent mutants, with the reason.
- `npx tsc --noEmit -p tsconfig.json` must pass (strict, noUncheckedIndexedAccess). ESM, import local files with `.js` suffix.
- Do not run git commands that change state (no commit/add/checkout/stash); the lead commits. Do not edit files outside your assigned paths; do not change package.json (ask the lead in your final report if a dependency is missing — or install with `npm i` only if truly required and report it).

## Addendum (post-review changes)
New `Meeting` fields: `tickSeq` (0), `tickClaimedAt` (''), `endRequested` (false), `summarizeFailures` (0), `lastSummarizeAttemptAt` (''), `sourceEndedAt` (''). New `AppConfig`: `tickLeaseSeconds` 150, `maxSummarizeFailures` 3, `maxCharsPerSummarize` 12000, `lifecycle.settleSeconds` 60, `lifecycle.endGraceSeconds` 900. Where this addendum contradicts the text above, the addendum wins.

- **A. One tick chain + lease.** `TickScheduler.scheduleTick(meetingId, delaySeconds, seq)`, SQS body `{meetingId, seq}`, `app.tick(meetingId, seq)`. A tick first claims (`core/transcript.ts tickClaim`): `seq === tickSeq` -> commit `tickSeq+1`, `tickClaimedAt=now`; `seq === tickSeq-1` and `now - tickClaimedAt >= tickLeaseSeconds` -> re-claim (redelivery of a crashed attempt; `tickSeq` kept); anything else (and any tick for an ended/unknown meeting) is dropped silently. A lost claim commit is re-evaluated on fresh state. The successor is scheduled with the meeting's current `tickSeq`; meeting creation and `endMeeting` start/wake the chain with the current `tickSeq`, so duplicates collapse. Ingest does not schedule (push meetings get their chain at creation). Additionally an AI result (or a failure) for a batch that another tick digested meanwhile (`summarizedSeq >= batch end`) is discarded, so transcript is never applied twice.
- **B. A tick never breaks the chain.** After a successful claim any error of the tick's work (incl. `busy`) is logged (`tick failed`) and the successor is still scheduled after `pollIntervalSeconds`. Only a failed claim (`busy`) or a failed `scheduleTick` rejects -> SQS redelivers -> accepted via the lease rule.
- **C. `endMeeting` is asynchronous.** It sets `endRequested` (idempotent) and schedules a tick with delay 0; the tick treats `endRequested` as "final pass now". Returns immediately; no-op for an ended meeting. The http Lambda never calls Notion/LLM for it.
- **D. Summarizer backoff, skip, batches.** Failure: `summarizeFailures+1`, `lastSummarizeAttemptAt=now`; next attempt not before `min(maxWaitSeconds * 2^failures, 600)` s (`summarizeRetryDue`). After `maxSummarizeFailures` consecutive failures the batch is skipped (`summarizedSeq` moved past it, error logged with `fromSeq`/`toSeq`, counter reset). Success resets the counter. One call digests at most `maxCharsPerSummarize` chars of the oldest pending segments (`takeBatch`, at least one segment); one call per tick, the final pass makes up to 5 calls (ignoring the backoff), stops at the first failure and ends the meeting regardless. `SummarizerInput.final` is true only for the call that covers everything still pending.
- **E. Late transcripts.** `lifecycleDecision` now takes `sourceState: 'in_progress'|'ended'|'unknown'`, `sourceEndedAt`, `hasTranscript`, `foundNewSegments`: (1) max duration always ends; (2) draining (`sourceEndedAt` set): end when read as 'ended' this tick AND a transcript is stored AND nothing new this tick AND `>= settleSeconds`, or after `endGraceSeconds`; (3) source 'in_progress' -> continue (no idle timeout); (4) otherwise (push meetings, unreadable Notion) the idle timeout. `sourceEndedAt` is set when the source is first seen 'ended' and cleared if it records again.
- **F. Webhook token rotation.** `ConfigStore.delete(key)`; `app.resetWebhook(adminKey)`; `POST /api/admin/webhook-reset` (Bearer adminKey) -> `{ok:true}`; the next handshake is stored again.
- **G. Detection.** `parseWebhook` -> `{kind:'page_changed', pageId, blockIds}` (ids of `data.updated_blocks` of type 'block', max 20). `DetectedMeetingBlock.parentId`. `findMeetingBlocks(pageId, blockIds?)` = page children + the page itself as a block (404/400 ignored) + each hinted block not found yet (errors ignored), de-duplicated. `postBoardLink(parentId, blockId, url)`: the app passes `blockId` itself for a full-page note (`blockId === pageId`; appended without `position`), else `parentId || pageId`; the gateway rejects ''. `detectPage(pageId, blockIds?)`.
- **H. Growing blocks.** `parseTranscriptBlocks` emits one segment per chunk, `sourceId = <blockId>:<index>`: every line is a chunk, speaker detected per line; a line is additionally cut after a run of `。．！？!?` once the chunk holds >= 200 chars before it. Cuts depend only on preceding text, so appended text never changes earlier chunks.
- **I. Timeouts.** Claude clients `{timeout: 60_000, maxRetries: 1}`. Notion requests carry `signal` (`abortAfter` option, default `AbortSignal.timeout`, 10 s); Retry-After capped at 5 s.
- **J. Retention.** `RETENTION_DAYS` (default 90, 0 = forever; `adapters/dynamo.ts retentionSeconds`). `ttl` on META/ITEM/SRC = meeting `createdAt` + retention (so a meeting's rows expire together even after late edits), on SEG = write time + retention; CONN rows keep 24 h. CDK context `retentionDays`.
- **K. Web client.** The safety poll runs every 20 s while disconnected and every 60 s while connected.
- **L. Infra.** Bedrock grants on tick only (unchanged); `RETENTION_DAYS` env; tick Lambda timeout 180 s (Claude worst case 2 x 60 s), queue visibility 210 s (must exceed the 150 s tick lease).

## Addendum 2 (closing the last functional gaps; where it contradicts the text above, this wins)

- **M. The final pass always closes the board.** `runTick` (src/app/app.ts): when a meeting ends (source drained, end requested, idle timeout or max duration), at least one transcript segment is stored and nothing is pending when the final pass starts, the summarizer gets one *closing call*: `summarize({meetingTitle, summary, items, contextSegments: <last contextSegments segments>, newSegments: [], final: true})`. Its result is applied on fresh state in the same commit that sets `status: 'ended'`, so clients get one patch (closed topics + final summary + end). A failing closing call is logged (`closing summarizer call failed`) and the meeting ends with the board as it is; it does not touch `summarizeFailures`. No closing call when: the meeting has no transcript at all; the final pass had pending transcript (then its last batch already carries `final: true`); the final pass failed or ran out of its 5 calls; another final pass ended the meeting meanwhile (result discarded). `shouldSummarize` is unchanged (still false without pending text). `SYSTEM_PROMPT` has a section "The final pass": digest new transcript, mark still-active topics done unless clearly unfinished (pending topics stay pending), rewrite the summary as the outcome, invent nothing. `DemoSummarizer` on `final`: closes every active topic (unless its status is human-locked) and writes `会議は終了しました。決定事項 n 件、未決事項 n 件、未完了のアクションアイテム n 件。…`, also with no new lines.
- **N. Both links in Notion.** `core/ports.ts`: `interface BoardLinks { editUrl: string; viewUrl: string }`; `NotionGateway.postBoardLink(parentId: string, blockId: string, links: BoardLinks): Promise<void>`; `core/notion.ts boardLinkBlocks(links: BoardLinks): unknown[]` = one callout (📋, blue background) with rich text `ライブ議事ボード\n編集できるリンク（参加者向け）: <editUrl link>\n閲覧専用リンク: <viewUrl link>`. Posted for auto-detected and manually bound Notion meetings alike. `FakeNotion.boardLinks` entries are `{pageId, parentId, blockId, editUrl, viewUrl}` (also what `GET /dev/state` returns).
- **O. Web UI.** (a) Toolbar button `会議を終了` for edit access while the meeting is `live` → inline confirmation `role="group"` named `会議の終了の確認` (text `会議を終了しますか？AIが最終まとめを行い、記録を締めます。`, buttons `終了する` / `キャンセル`; no `window.confirm`) → `Api.endMeeting(): Promise<void>` = `POST /api/meetings/{id}/end` → notice `終了をリクエストしました。まもなく最終まとめが反映されます`, or `終了をリクエストできませんでした。もう一度お試しください。` on failure. Not rendered for view access or an ended meeting. (b) `web/src/components/Deleted.tsx`: one region `削除済み` per board, only while something is deleted; toggle button `削除済み (n)` (`aria-expanded`), collapsed by default; lists tombstones of all kinds in board order (`state.ts deletedItems`), each a list item named by its text with its kind label; with edit access a `復元` button sends `{op: 'restore', id, baseVersion: <current version>}`; success notice `「…」を復元しました`; conflict / failure use the same notices as other one-click ops (the conflicting current version is merged, so a retry uses it). Viewers see the list without the button.
- **P. Deploy-time tuning.** `src/app/config.ts`: `TUNING_LIMITS` and `tuningFromEnv(env, log): Pick<AppConfig, 'pollIntervalSeconds' | 'summarize'>`, used by `handlers/bootstrap.ts`. Env: `POLL_INTERVAL_SECONDS` (5–900; 900 = SQS max delay; default 15), `SUMMARIZE_MIN_CHARS` (1–3600; default 400), `SUMMARIZE_MAX_WAIT_SECONDS` (1–3600; default 45). Whole numbers; unset/empty = default; anything else = default plus a warning `invalid setting ignored, using the default` with `{name, value, min, max, default}`. CDK context `pollIntervalSeconds`, `summarizeMinChars`, `summarizeMaxWaitSeconds` (same ranges, rejected at synth when invalid) set the env variables on all four Lambdas only when given. Cost model: `infra/lib/cost.ts` `Tuning`, `DEFAULT_TUNING`, `summarizeIntervalSeconds(tuning, speechCharsPerMinute = 300)` (= min(maxWait, minChars / chars-per-second), rounded up to a whole number of polls), `withTuning(model, tuning)`; CLI `npm run cost -- --poll-interval 30 --summarize-min-chars 800 --summarize-max-wait 90`.
- **Q. Self-healing tick chains.** `MeetingRepository.listLiveMeetingIds(): Promise<string[]>`. DynamoDB: row `LIVE` / `<meetingId>` (`ttl` like the meeting), put in the `createMeeting` transaction, deleted in every `commit` transaction of a meeting whose status is `ended` (so with the one that ends it); read with a consistent `Query pk = LIVE`. Memory fake: the meetings with status `live`. `AppConfig.chainStaleSeconds` (default 300). `core/transcript.ts chainRecovery({tickSeq, tickClaimedAt, createdAt, now}, staleSeconds): number | undefined`: undefined while `now - (tickClaimedAt || createdAt) < staleSeconds`; else `tickSeq` when never claimed, else `tickSeq - 1` (accepted by `tickClaim` as a reclaim only once the lease ran out). `app.sweep()` now first, for each listed meeting that is still `live`, calls it with `staleSeconds = pollIntervalSeconds + chainStaleSeconds` (decision: the poll interval is added so that a slow but healthy chain, e.g. a 900 s poll, is never taken for dead) and on a number logs a warning `tick chain silent, sending its tick again` `{meetingId, seq}` and `scheduleTick(meetingId, 0, seq)`; then the Notion detection as before (so repairs do not depend on Notion). A repair for a chain that is alive after all is dropped or collapses like any duplicate (tests: no extra tick, no extra summarization). Worst-case recovery with defaults: 15 + 300 s + one sweep period. IAM unchanged (sweep already had table access and `sqs:SendMessage`). With `-c sweepEnabled=false` there is no recovery. Local server: `POST /dev/chain/kill {meetingId}` → `{dropped}` (loses the queued tick), `POST /dev/sweep` → `{created}`.
- **R. E2E.** G1 checks both posted links; G3 takes the view URL from Notion; G4 restores from `削除済み`; G5 asserts `3/3 完了` + final summary on the ended board and ends a meeting through the button; G7 = chain recovery. New screenshots `board-end-confirm.png`, `board-deleted.png` (all regenerated).
- **S. Comments** no longer refer to `docs/design.html` / this brief (they point to docs/spec.html and docs/architecture.html).
