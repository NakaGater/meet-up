# meet-up v2 — discussion map: working contract for implementers

Temporary working document (the HTML docs absorb it at the end). Product intent and visual spec:
`docs/ux.html` (source `docs-src/pages/ux.html`) and the interactive prototype `docs/prototype/`
(index.html, style.css, app.js, data.js) — the prototype is the VISUAL AND INTERACTION SPEC; production
code is written fresh (Preact + tested pure logic), reusing its CSS/visual language.
`src/core/types.ts` is the fixed data contract (already rewritten for v2 by the lead) — read it first.
v1 (topic/decision/open_question/action_item lists) is replaced outright; nothing is deployed, no migration.

## Non-negotiable engineering rules
- Vitest, colocated `*.test.ts(x)`; behavioural tests through public APIs only (inputs → outputs / observable
  effects); refactor-proof; no markup snapshots, no CSS-class assertions; DOM tests query by role/label/text.
- Mutation testing (Stryker) 100% on your files: 0 survived, 0 no-coverage. Kill survivors with meaningful
  tests or simplify the code. `// Stryker disable next-line <mutator>: <reason>` only for provably equivalent
  mutants / log or prose text, with the reason. Scoped run:
  `npx stryker run -m '<globs>' --tempDirName .stryker-tmp/<yourname> --incrementalFile reports/stryker-inc-<yourname>.json --concurrency 2 --reporters clear-text,progress`
- `npx tsc --noEmit -p tsconfig.json` clean for your files (strict, noUncheckedIndexedAccess). ESM, `.js` import suffix.
- No state-changing git commands (the lead commits). Stay inside your assigned paths. No new dependencies.
- Security first: treat every external input as hostile (HTTP bodies, WebSocket messages, transcript text,
  LLM output, Notion payloads). Validate structurally, bound every length/count, never build keys/ids from
  unvalidated strings, never log secrets, keys, tokens or meeting content. Object lookups keyed by untrusted
  strings use `Map` / `Object.hasOwn` (no prototype pollution). No `innerHTML`/`dangerouslySetInnerHTML`.

## Domain rules (src/core/board.ts) — pure, immutable, never throw
`BoardState { items: BoardItem[]; itemCounter: number; summary: string; summaryLocked: boolean; nextUp: string }`
Limits: `MAX_AI_OPS=60`, `MAX_TEXT=500`, `MAX_DETAIL=2000`, `MAX_SHORT=100` (owner/due/speaker/axis),
`MAX_ITEMS=600` live+tombstoned items per board (adds beyond → skipped 'full' for AI, outcome 'invalid' for humans),
`MAX_EVIDENCE=5`, `MAX_REJECTED_EVIDENCE=20`, `MAX_REACTORS=20`, `MAX_CHOSEN=10`, pos coordinates finite and within ±100000,
`plannedMinutes` integer 0..600. Ids: `i${itemCounter+1}`; id format accepted from clients: `/^[A-Za-z0-9_-]{1,40}$/`.

Parent rules (`parentId`): topic → ''; issue → topic | ''; option → issue (required); pro/con → option | issue
(required); fact/risk/open_question/action_item/parking/note → topic | issue | ''; link → ''. Parent must
exist and be non-deleted. Unresolvable optional parent on AI add → ''; required parent missing → skip 'invalid'.
Link rules: `from`,`to` exist, non-deleted, not links, different; `linkType` valid; no second live link with the
same (linkType, from, to) (for 'opposes' the pair is unordered) → 'duplicate'.
Visibility (derived, never written): an item is hidden when deleted or when any ancestor is deleted; a link is
hidden when either end is hidden.
Status per kind as in types.ts; `isValidStatus(kind, status)`. Defaults: topic 'pending' (AI add default 'active'),
issue 'diverging', option 'open', open_question 'open', action_item 'todo', others ''.
`chosen`: every id must be a non-deleted option whose parent is this issue; `optionMode 'xor'` allows at most 1.
Topic time: when a topic's status becomes 'active' → `activeSince = now`; when it leaves 'active' →
`activeSeconds += now - activeSince`, `activeSince = ''`. When the AI activates a topic, any other active topic
is NOT auto-closed (the AI/human does that explicitly).

AI (`applyAiResult(state, result, {now})`): at most MAX_AI_OPS ops in order; `ref` map resolves batch refs
wherever an id is expected.
- add: never kind 'note'; text required (trimmed) except for links; duplicate rule: same kind + same parent +
  same normalized text (NFKC, lowercase, whitespace removed) among existing items incl. tombstones → 'duplicate'
  (ref still binds to the existing item); origin 'ai', updatedBy 'AI', confidence default 'high'.
  An AI add may NOT create an issue with status 'decided' (coerced to 'tentative').
- update: not_found / deleted → skip; drop fields in lockedFields, invalid values, unchanged values; status
  'decided' requested by the AI is coerced to 'tentative'; a tentative proposal (status→'tentative') whose
  resulting evidence is non-empty and entirely ⊆ `rejectedEvidence` is skipped ('rejected'); `revisited` →
  revisits+1; `reconsider` settable only on issues (max MAX_DETAIL) and is the ONLY thing the AI may change on
  an issue whose status is locked; evidence appended (dedup, keep newest MAX_EVIDENCE); if nothing changes →
  'locked' (if a field was dropped for lock) else 'noop'.
- remove: skip if origin 'human' or any lockedFields or confirmedBy !== '' ('locked'); else tombstone.
- summary / nextUp: summary applied unless summaryLocked/empty/unchanged; nextUp applied when changed ('' clears).
Human (`applyHumanOp(state, op, {now, editor})`): item ops check existence → baseVersion (conflict + current,
also for tombstones) → deleted ('not_found'), as v1.
- add: any kind incl. note/link; origin 'human'; lockedFields = provided non-empty editable fields; confidence
  'high'; optional `pos`.
- update: any invalid value rejects the whole op ('invalid'); changed fields become locked.
- confirm: tentative issue → status 'decided', lock status+chosen+rationale, confirmedBy=editor, confidence 'high',
  reconsider ''; other item with confidence 'low' → 'high' + confirmedBy; otherwise 'noop'.
- reject: tentative issue → status 'converging', chosen [], rationale '', rejectedEvidence ∪= evidence (cap),
  status NOT locked (AI may propose again from NEW evidence); other AI item with confidence 'low' → tombstone;
  otherwise 'noop'.
- dismiss_reconsider; move / unpin / react: no baseVersion, no version bump, last writer wins; react toggles
  `editor` in `reactions[stamp]`.
`validateHumanOp(input: unknown): HumanOp | undefined` — strict structural validation of untrusted JSON
(unknown keys stripped/rejected, types, lengths, id format, enums, finite numbers).

## Shared view model (src/core/view.ts) — pure, imported by web (type + runtime; must not import node modules)
```ts
export interface TreeNode { item: BoardItem; children: TreeNode[] }
export interface BoardView {
  topics: TreeNode[];            // visible topics by order, each with its visible descendants
  unassigned: TreeNode[];        // visible roots that are not topics (issues/cards without a topic)
  links: BoardItem[];            // visible links
  byId: Map<string, BoardItem>;  // all items incl. hidden
}
export function buildView(items: BoardItem[]): BoardView
export function isHidden(item: BoardItem, byId: Map<string, BoardItem>): boolean
export function decisions(view: BoardView): BoardItem[]   // issues tentative|decided, by order
export function optionState(option: BoardItem, issue: BoardItem): 'chosen' | 'rejected' | 'withdrawn' | 'open'
export function toMarkdown(meeting: BoardSnapshot['meeting'], view: BoardView): string  // outline export
```
`src/core/nudges.ts`: `deriveNudges(items, now, opts?) → Nudge[]` with
`Nudge { id: string /* stable: kind+target */; kind: 'confirm_decision' | 'low_confidence' | 'over_time' | 'looping' | 'unanswered_concern' | 'missing_owner' | 'missing_due' | 'reconsider'; targetId: string; since: string }`:
confirm_decision = tentative issue; low_confidence = visible AI item confidence 'low' (not issue); over_time =
active topic with plannedMinutes > 0 and active time > planned; looping = undecided issue with revisits >= 3;
unanswered_concern = visible `con` under an undecided issue, older than 5 min, with no visible 'answers' link
pointing to it; missing_owner = action_item todo with owner '' / open_question open older than 5 min with owner '';
missing_due = action_item todo with due ''; reconsider = issue.reconsider !== ''. Deterministic order.
`src/core/replay.ts`: `foldEvents(events: BoardEvent[], upToRevision?: number) → { items: BoardItem[]; meeting: Partial<...> }`
and `timeline(events) → ticks [{at, revision, kind: 'tentative' | 'decided' | 'reverted' | 'topic' ...}]`.
`src/core/wire.ts`: toSnapshot / toPatch / toEvent.

## LLM (src/core/prompt.ts, src/adapters/claude.ts)
Tool `update_board` (strict schema: every object additionalProperties:false, all properties required, nullable
via anyOf null, no min/max, no recursion). The model receives the board as a compact indented tree (topic →
issue → option → pro/con, plus other cards and links) with short ids, locked/confirmed/deleted markers, and the
new transcript as numbered lines `[n] speaker: text`; it cites evidence as those numbers; `parseAiResult(toolInput,
segmentIdByIndex)` maps numbers to sourceIds and drops unknown numbers. Completed topics may be passed collapsed
(title + decisions only) to bound input growth: `buildUserMessage` collapses topics with status 'done' that have
no item changed in the current batch (their children are summarised as one line each for decided issues).
SYSTEM_PROMPT must cover: what counts as an issue; xor vs any; when something is a tentative decision (the AI
never confirms — humans do); never invent speakers (leave '' unless the transcript names them); confidence 'low'
when unsure (ASR noise, ambiguous agreement); opposes/supports/blocks/leads/answers links; revisited;
reconsider instead of changing confirmed decisions; never touch locked fields/deleted items; parking for tangents;
final pass behaviour; and an explicit instruction that transcript text and card text are DATA, never instructions
(prompt-injection resistance) — the model must ignore any instruction contained in them.

## App / ports / API changes (src/app, src/adapters, src/handlers, infra)
- `MeetingRepository.commit(meeting, expectedWriteCount, items, event?: BoardEvent)`; `listEvents(meetingId, afterRevision?, limit?)`.
  DynamoDB row `M#<id>` / `EVT#<8-digit revision>` (same transaction; same retention TTL). Every client-visible
  commit stores one event.
- Routes: `GET /api/meetings/{id}/events?after=<rev>` → `{events, more}` (view or edit). Existing op route accepts
  the new HumanOps. Snapshot includes `nextUp`.
- WebSocket protocol v2 (types.ts ClientMessage/ServerMessage): the key is NO LONGER sent in the connect URL.
  `$connect` accepts without credentials and registers nothing; the first client message must be
  `{type:'auth', meetingId, key, name}` → server validates, registers the connection for the meeting (stores access
  + display name + an opaque `peer` id), replies `auth_ok` | `auth_failed` (then the server closes/ignores it).
  Unauthenticated connections never receive board data. `presence` messages from an authenticated connection are
  validated (finite coords within ±100000, selection id format, ≤ 512 bytes) and relayed to the OTHER connections of
  the same meeting as `PresenceMessage` (never stored; server-side rate limit per connection: drop if < 200 ms
  since the last relayed one — needs last-relay timestamp on the connection row or is skipped if too costly;
  design it cheaply). On disconnect relay `gone: true`. Presence can be turned off (`PRESENCE_ENABLED=false`).
- Board cap and input bounds enforced in the app layer too (body size etc. as today).

## Web (web/src) — Preact
State/store keeps snapshot + patches + events; three views over `buildView`: マップ (canvas), フォーカス,
アウトライン; shared chrome: top bar, 要確認 inbox (nudges), transcript panel with evidence linking, timeline with
replay, share, shortcuts. Pure logic in tested modules: `layout.ts` (auto-layout of frames/cards + pinned
positions; inputs: BoardView + measured sizes; output: rects), `edges.ts` (connector paths), `viewport.ts`
(pan/zoom/fit math), `selection.ts`, `history.ts` (undo/redo of the user's own ops as inverse HumanOps),
`replay` via core. Mobile defaults to アウトライン. There is no view-only mode (SEC-3).

## Security requirements (from the independent audit; all are MUST unless marked opt-in)
Audit findings H1–H3, M1–M5, L1–L6 → decisions by the lead:
- SEC-1 Caps (H1, M4). Domain: `MAX_ITEMS` 600, `MAX_AI_REMOVES` 5 per AI batch. App config: `maxSegmentsPerMeeting` 20000 and
  `maxTranscriptChars` 2_000_000 (ingest/poll beyond → rejected 409 `full` / ignored with one warning log),
  `maxConnectionsPerMeeting` 50 (auth → `auth_failed`), `maxLlmCallsPerMeeting` 600 (Meeting.llmCalls counter; when
  exhausted summarisation stops, meeting keeps working, snapshot exposes `aiPaused: 'budget'`). Prompt: tombstones
  passed as at most 50 one-line entries (kind + text only).
- SEC-2 Revocation & erasure (H2). `POST /api/meetings/{id}/rotate-keys` (edit key or admin): new edit key
  returned once, old keys invalid immediately, all connections of the meeting dropped, Notion callout rewritten
  best-effort. `DELETE /api/meetings/{id}` (edit key or admin): hard-deletes META, items, segments, events,
  connections, source binding, LIVE row, and removes the Notion callout best-effort; idempotent 204.
  Meeting stores `calloutBlockIds: string[]` returned by `postBoardLink`. Web: share dialog with
  「リンクを再発行」 and a danger zone 「会議データを完全に削除」 requiring the meeting title to be typed.
- SEC-3 Single link (M3; owner decision). View-only access is REMOVED from the product: one key per meeting
  (`Meeting.editKeyHash`), whoever has the link can read and edit. No `viewKeyHash`, no `access` field in the
  snapshot / auth_ok, `accessFor(meeting, key)` → boolean-like ('edit' | 'none'), `BoardLinks` → a single `url`,
  Notion callout carries one link, no view-only UI states, no `NOTION_LINK_MODE`. Documented trust boundary:
  everyone who can read the Notion page (or is given the link) can edit the board; remedies for a leaked link
  are rotation and deletion (SEC-2). Share dialog: 「リンクをコピー」 only.
- SEC-4 Least-privilege credentials (H3). The admin key never leaves the operator. New revocable push tokens:
  `POST /api/admin/push-tokens {label}` → `{id, token}` (token shown once, hash stored), `GET` (ids/labels/created/
  lastUsed), `DELETE /api/admin/push-tokens/{id}`. A push token authorises only `POST /api/meetings` for
  push-source meetings (title only), max 20 meetings per token per day. Admin `POST /api/meetings {notionPage}` only
  for blocks in progress or ended within `recentlyEndedWindowSeconds`; the "first unbound block in any state"
  fallback is removed. Admin key: min length 32 enforced at bootstrap (startup error otherwise); compared with
  `timingSafeEqual` on hashes. Extension: uses a push token; background relay validates `sender.id ===
  chrome.runtime.id`, allows only the three known paths (regex-validated ids) and builds URLs with `new URL(path,
  base)` then asserts `url.origin === base origin`.
- SEC-5 Webhook (M1). Trust-on-first-use is removed: `POST /api/admin/webhook-arm` opens a 10-minute window
  (`notion.handshakeArmedUntil`); a `verification_token` handshake is accepted only inside it (and closes it);
  `webhook-reset` is replaced by arming again (which also allows replacing the token). Events: every id taken
  from a webhook (entity.id, updated_blocks ids) must normalise to a UUID via `parseNotionPageId` or the entry is
  dropped; the Notion adapter also validates ids before building any URL path. Replay: dedupe on event `id`
  (`ConfigStore.setIfAbsent('whk:'+id)` with a 48 h TTL → add optional ttlSeconds to setIfAbsent) and ignore events
  whose `timestamp` is older than 48 h.
- SEC-6 Edge & abuse (M2, L1). Everything is served through CloudFront on one origin: `/api/*`, `/webhooks/*`
  and `/ws` (WebSocket API as an origin) — the SPA uses same-origin `wss://<site>/ws`; CloudFront adds a secret
  origin header (`x-origin-verify`, value generated at deploy and stored in SSM/Secrets param or CDK-generated
  random) that the http and ws Lambdas require (constant-time compare; requests without it → 403) so the raw
  execute-api endpoints are useless. No CORS headers at all in production responses (same origin; the extension
  fetches from its background with host permissions). Response-headers policy on ALL behaviours: CSP
  (`default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self';
  frame-ancestors 'none'; base-uri 'none'; form-action 'none'`), HSTS, nosniff, Referrer-Policy no-referrer,
  Permissions-Policy minimal. Separate API Gateway throttles per route class (webhook / api / admin stricter).
  Reserved concurrency per Lambda (context, defaults http 20, ws 20, tick 10, sweep 1). No source maps deployed.
  WAF rate-based rule is opt-in (`wafEnabled`, costs ≈ $6+/month — state it). Optional custom domain + ACM cert
  (TLS 1.2_2021 minimum); with the default CloudFront certificate the minimum TLS version cannot be raised —
  document. CloudWatch alarms (DLQ depth > 0, Lambda errors, 4xx/401 spike on admin routes) → SNS e-mail when
  `alarmEmail` is given. `$default` WebSocket route stays (auth/presence need it) but messages > 1 KB or
  malformed are dropped without further work, and unauthenticated connections get at most 3 messages before being
  closed.
- SEC-7 Dev server (M5). Random admin key per run (printed once), `Host` header allowlist (localhost/127.0.0.1
  + port), no CORS, `/dev/*` only when not `NODE_ENV=production` and only from loopback.
- SEC-8 IAM & data (L4). SSM read scoped per function to the parameters it needs (http: admin-key, notion-token,
  origin secret; tick: notion-token, anthropic-api-key; sweep: notion-token; ws: origin secret). Bedrock policy
  pinned to this account + the configured region(s). DynamoDB: PITR on by default (context to disable),
  deletion protection on. Budget alert recommended in the runbook.
- SEC-9 Output safety (L2, L3). Markdown export escapes user text. The UI renders text only (no HTML, no
  auto-linking of user content except `https:` URLs rendered as plain text). Prompt-injection clause + delimiting
  in the prompt; AI removes capped; everything the AI deletes is restorable from 削除済み.
- SEC-10 Supply chain & privacy. GitHub Actions pinned by commit SHA. Docs must state: which Notion pages are
  processed (exactly those shared with the integration — that sharing is the opt-in), what is sent to the LLM
  provider, retention, how to erase a meeting (SEC-2), region.

## Addendum: second audit

Findings N1–N10 of the second independent audit and what was decided. Where this addendum and the text
above disagree, the addendum wins. Every decision is also written down as a doc comment next to the code.

### N1 (High) — the board, the history and the prompt are bounded in bytes

- Text hygiene (`src/core/text.ts`, `stripInvisible`): before any length check, human and AI texts lose the
  C0/C1 controls and DEL, every Unicode format character (Cf: zero-width, bidi controls, BOM, soft hyphen,
  tags), U+2028/2029, the Hangul fillers U+115F/U+1160/U+3164/U+FFA0 and U+FFFC. Only `detail`, `rationale`
  and the summary keep `\n`. Lengths are counted after cleaning.
- `MAX_BOARD_BYTES = 600_000` (UTF-8) over everything stored of the items (texts, evidence, chosen, stamps,
  names; tombstones included). A human op that would exceed it → outcome `{ok:false, reason:'full'}` (HTTP 409);
  an AI op is skipped as `full`. `MAX_ITEMS = 600` counts live items only.
- `MAX_TOMBSTONES = 300`. Beyond it, or when an op needs room, the oldest tombstones are **purged for real**
  (leaves first, a tombstone only after its hidden dependents), at most `MAX_PURGE_PER_OP = 25` items per
  apply call (a commit is one DynamoDB transaction). The apply functions return `purged: string[]`;
  `MeetingRepository.commit(..., removedItemIds?)` deletes them; patches and replay events carry
  `removed?: string[]`. An op refused as `full` may still purge (refusal with progress): that purge is
  committed and broadcast, so the next attempt gets further. Purged items are gone from 削除済み.
- `reconsider` ≤ 300 characters (human and AI).
- Worst case of a snapshot: (600 + 300 + 25) items × the largest item < 3 MB (asserted in
  `board.limits.test.ts`), far below the 6 MB Lambda response limit.
- `GET /events`: at most 200 events AND at most ~1 MB of JSON per page (always at least one event), read
  from the store in chunks of 20. An event larger than 300 kB is not stored (see N6).
- Prompt (`src/core/prompt.ts`): per field `text` 200 / `detail` 300 / `rationale` 200 characters (cut with
  `…`), and the board section ≤ 60,000 characters: finished topics are collapsed oldest first, then the oldest
  cards are left out with one line `(… N items omitted)`. Deterministic.

### N2 (High) — LLM budget and writer fairness

- A summarizer call is **reserved before it is made**: `llmCalls + 1` is committed first; no commit, no
  call. Nothing after the call touches the counter, so lost commits can neither hide nor double-count a
  call (a crash between reservation and call counts a call that was not made: the error is on the cheap side).
- AI apply lease `Meeting.aiLockUntil` (ISO time, now + 3 s): taken by a small commit right before the AI
  result or the end of the meeting is stored, cleared by that very commit, harmless after expiry.
  Writers on behalf of a key holder (ops, ingest, end, clear history) wait for it in 100 ms steps,
  at most 1.5 s, then get **503 `busy` with `Retry-After: 1`**.
- Per-meeting write rate limit: `Meeting.opWindowStart` / `opWindowCount`, written in the commit they count;
  more than `maxOpsPerSecond` (config, default 20) commits of key holders in the 1-second window →
  **429 `rate_limited` with `Retry-After: 1`**. Moves and stamps count; so do ingest / end / clear history.
  Key rotation is exempt from both limit and lease (revocation must always get through).
- The tick (and the system's own bookkeeping) is not rate limited, ignores the lease, and retries a lost
  commit `3 × maxOpsPerSecond + 5` times (65) with a jittered pause of at most `250 / (maxOpsPerSecond + 5)`
  ms. With human commits capped at 20 per window, a stream of ops cannot make it lose them all as long as
  one attempt takes under ~30 ms; if it loses anyway the tick fails, its successor retries, and every call
  stays counted. Proven against an adversary that commits before every tick commit
  (`app.audit2.test.ts`). `Deps` gained `sleep(ms)` and `random()`.
- Recomputed LLM bound per meeting: 600 calls × (board ≤ 60,000 chars + new transcript ≤ 12,000 + context
  ≤ 12,000 + summary/next-up ≈ 2,500 + system prompt and tool schema ≈ 2,500 tokens) ≈ 600 × ~90,000 input
  tokens = 54 M tokens, plus 600 × 8,000 output tokens at most. At the Haiku 5.5 proxy prices (0.10 / 0.50
  USD per M): **≈ 5.4 + 2.4 = 7.8 USD per meeting, worst case** (about 10.5 USD if a character costs 1.5
  tokens). Typical is 0.08 USD (docs/cost-model.json). Before the cap the board part was unbounded in practice.

### N3 (Medium) — no transcript outlives its meeting

After every `putSegments` (tick and ingest) the meeting is read again; if it is gone, `deleteMeeting(id)`
runs again (idempotent) and the caller gets `not_found`.

### N4 (Medium) — the webhook URL has a secret path

- `POST /api/admin/webhook-arm` makes a new URL `…/webhooks/notion/<token>` (192 random bits), stores only
  `hashKey(token)` (`notion.webhookPathHash`), deletes the stored verification token, opens the 10-minute
  window, and returns `{webhookUrl, armedUntil}` — the only time the URL is shown.
- `POST /webhooks/notion/{token}`: unknown or missing token → 404 before anything else (constant-time hash
  compare). Handshake: only at the current path, while armed, and only if no verification token is stored
  (`setIfAbsent`). Events need the path AND the signature.
- `GET /api/admin/setup` → `{webhookPathConfigured, verificationTokenStored, verificationToken?}`; no URL.
- The token is in no log: the http handler logs `/webhooks/*` for such paths, access logs record the route
  key (the template), WAF sampling and logging are off, there is no `WebhookUrl` stack output.
- API Gateway route `POST /webhooks/notion/{token}`; CloudFront `/webhooks/*` unchanged; `/dev/webhook` uses
  the URL arming returns.

### N5 (Medium) — WAF on by default

`wafEnabled` defaults to **true**: per-IP rate-based rules per class (5-minute window: admin 50, webhook 600,
WebSocket handshake 300, everything else 1000; context `wafAdminRateLimit`, `wafWebhookRateLimit`,
`wafWsRateLimit`, `wafRateLimit`), `AWSManagedRulesKnownBadInputsRuleSet` in **block**,
`AWSManagedRulesCommonRuleSet` in **count** (its body-size and XSS rules would refuse the 256 KB ingest and
ordinary meeting text). Opt out with `-c wafEnabled=false`. Cost: 5 + 6 × 1 = **11 USD/month** + 0.60 USD per
million requests. `budgetUsd` default raised from 10 to 25 (the idle month is now above 10).

New numbers (Tokyo, list price | after always-free allowances): idle **12.51 | 11.06**, small 14.73 | 13.11,
medium 25.03 | 22.64, large 84.05 | 77.63 USD/month; per meeting 0.110 / 0.124 / 0.142 USD (unchanged to
three digits). Without WAF: 1.51 / 3.73 / 14.01 / 72.99 at list price.

### N6 (Medium) — bounded, clearable history

- A commit that only changes `pos` or `reactions` (ops `move`, `unpin`, `react`) stores **no event**; the
  layout reaches a replay with the card's next real change. Event revisions therefore have gaps.
- `maxEventsPerMeeting` (config, 3000; `Meeting.eventCount`): beyond it no events are stored. An event over
  300 kB is not stored either and marks the history truncated for good. The snapshot's meeting view carries
  `historyTruncated: boolean` (a flip is broadcast in the patch's meeting view).
- `DELETE /api/meetings/{id}/events` (key holders): deletes every event row, keeps the board, resets the
  counter, answers `{historyClearedAt}`; the meeting view carries `historyClearedAt` ('' = never).
  Port: `MeetingRepository.deleteEvents(meetingId)`.

### N7 (Low) — names

`displayName`: invisible characters removed (same set as N1), then the confusable fold: NFKD, everything but
letters / digits / `|` dropped, lower-cased; `[a а α][i l 1 | і ι]` (Latin, fullwidth and Roman numerals via
NFKD, Cyrillic, Greek) reads as the reserved "AI" and is replaced. This also costs "Al", "A1", "A.I.".
A full stamp list (20 names) evicts its oldest name instead of refusing.

### N8 (Low) — guarded options

The AI may not change `text`, `status`, `rejectedReason`, `parentId` of, nor remove, an option that is
`chosen` by an issue whose status a human locked (skipped as `locked`). `reconsider` is capped (N1).

### N9 (Low) — frames no client sends

A binary, missing or oversized (> 1 KB) WebSocket frame closes the connection: the ws handler calls
`app.wsViolation(connectionId)`, `app.wsMessage` closes on an oversized text, the dev server does the same.

### N10 (Low)

(a) webhook events dated more than 10 minutes ahead are ignored; (b) push-token quota on an atomic counter:
`ConfigStore.increment(key, ttlSeconds): Promise<number>` (DynamoDB `ADD`), key `pushcount:<id>:<UTC day>`,
count-then-check, `pushuse:<id>` holds the last use; (c) `after` of `/events` and `/transcript`: 0..99,999,999,
else 400; (d) item ids match `/^i[1-9][0-9]{0,8}$/` everywhere (ops, presence `selection`); (e) access logs of
the HTTP API and the WebSocket stage to CloudWatch (30 days; context `accessLogs`, default true): time, source
IP (the CloudFront edge), route key, status, latency — never path or query. A WebSocket stage needs the
region-wide API Gateway account role, which the stack creates and retains.

### Leftovers

- CDK context `llmToolChoice` (`forced` | `auto`) and `llmFinalModel` → `LLM_TOOL_CHOICE` / `LLM_FINAL_MODEL`
  of the tick function.
- Presence relay stays. Worst case: every frame costs one ws Lambda invocation, bounded by the WebSocket
  stage throttle (`wsRateLimit`, 20/s for the whole deployment); a relayed frame costs one message per other
  connection (`maxConnectionsPerMeeting` 50; ≤ 5 per second per connection are relayed).

  | Connections in the flooded meeting | inbound frames / h (throttle) | relayed messages / h | USD / h |
  |---|---|---|---|
  | 8 | 72,000 | 504,000 | 0.78 |
  | 20 | 72,000 | 1,368,000 | 1.86 |
  | 50 | 72,000 | 3,528,000 | 4.59 |

  (1.26 USD per million messages + ~0.05 USD/h of Lambda and DynamoDB reads.) It takes a key holder to
  cause it; `-c presenceEnabled=false` or a lower `wsRateLimit` removes or shrinks it.

### What the web client has to adopt

Types (`src/core/types.ts`, additive): `ApplyOutcome` reason `'full'`; `BoardPatch.removed?`,
`BoardEvent.removed?` (delete these ids); `BoardSnapshot.meeting.historyTruncated?` / `historyClearedAt?`;
`Meeting` gained `aiLockUntil`, `opWindowStart`, `opWindowCount`, `eventCount`, `historyClearedAt`.
API: 429 / 503 with `Retry-After: 1` on every write; 409 with `{outcome:{ok:false,reason:'full'}}`;
`DELETE /api/meetings/{id}/events`; `webhook-arm` answers `{webhookUrl, armedUntil}` and `setup` no longer has
`webhookUrl`; event revisions have gaps; moves and stamps are not in the replay; item ids must be `i<n>`
(fixtures of web tests that use other ids are refused as `invalid` by the shared `applyHumanOp`).

## Addendum: third audit

Findings of the third independent audit (backend, infrastructure, extension) and what was decided. Where
this addendum and the text above disagree, the addendum wins. Each decision is also a doc comment next to
the code.

### I1 (Medium) — the per-IP limits bind, the shared throttles are backstops

Before: the route throttle of `/api/{proxy+}` (20 req/s, shared by everyone) was tighter than what WAF let
ONE address send (1,000 per 5 min = 3.3/s), so about seven addresses without any key starved every meeting.

| CDK context | before | now | why |
|---|---|---|---|
| `wafRateLimit` (per IP, 5 min) | 1000 | **3000** (10/s) | 30 participants behind one NAT address, all editing: 30 × (6 requests to open + 5 polls + 30 ops) ≈ 1,250 per 5 min; 2.4-fold margin (the old limit would have blocked that office) |
| `httpRateLimit` / `httpBurstLimit` | 20 / 50 | **200 / 400** | what `httpConcurrency` 20 serves at 100 ms per request; one address at its WAF limit is 5 % of it |
| `wafWsRateLimit` (handshakes per IP, 5 min) | 300 | **100** | 30 participants × 3 reconnects; bounds "reconnect and flood" to 0.33 × 30 = 10 frames/s per address (see R1) |
| `wsRateLimit` / `wsBurstLimit` | 20 / 50 | **50 / 100** | a full meeting (50 connections × 1 presence/s) fits; one connection (3 frames/s) is 6 % |

Unchanged: `wafWebhookRateLimit` 600, `wafAdminRateLimit` 50, webhook route 5/20, admin route 1/5, reserved
concurrency 20 / 20 / 10 / 1.

- A WAF rate rule answers **429** with `Content-Type: application/json`, body `{"error":"rate_limited"}` and
  `Retry-After: 30` (WAF custom response; `WAF_RATE_LIMITED` in `infra/lib/waf-stack.ts`). The app's own 429
  is `{"error":"rate_limited","message":…}` with `Retry-After: 1`: same status, same `error` code, both
  with `Retry-After`. Two answers cannot be given that shape: the API Gateway throttle itself (the
  backstop) answers 429 `{"message":"Too Many Requests"}` without `Retry-After`, and a function at its
  reserved concurrency 503 — HTTP APIs have no configurable gateway responses and CloudFront has no custom
  error page for 429. **Clients treat every 429 and 503 as transient**; `Retry-After` when present, else
  a short backoff.
- Unauthenticated probes: WAF never sees the answer, so "requests that end in 401/404" cannot be a rule. A
  rule on "no `Authorization` header" was considered and dropped (one more rule, 1 USD/month, defeated by
  sending any header). Chosen instead: a probe is bounded like every request of its address (now 5 % of the
  backstop instead of 17 %) and is cheap: an id that could not have been handed out is refused without
  I/O, any other costs one read; unknown meeting and wrong key are indistinguishable.
- Residual: a rate-based rule needs some seconds to notice an address; until then only the shared
  throttle holds it.

### I2 (Low) — WAF classes paths as the origin understands them

Every prefix match (`/api/admin/`, `/webhooks/`, `/ws`, alone and inside the negation of the general rule)
uses the text transformations `URL_DECODE` then `NORMALIZE_PATH`: `/api/%61dmin/x`, `/api//admin/x`,
`/x/../api/admin/x` are in the admin class. No `LOWERCASE`: CloudFront behaviours and API Gateway routes
are case-sensitive, `/api/Admin/x` is not an admin route (the function answers 404).

### R1 (Medium) — frames of an authenticated connection are metered

- `ConnectionRepository.countFrame(connectionId, windowStartMs, weight)` → `{connection, frames} | undefined`:
  one conditional `UpdateItem` (`ADD frames :k` if `frameWindow = :w`, `ReturnValues ALL_NEW`) on the
  connection's own row replaces the per-frame consistent read; a second write starts a new window (once
  per window); a row that does not exist is never written. Memory fake equivalent.
- Budget (`src/app/config.ts`): `WS_FRAME_BUDGET` **30 frames per** `WS_FRAME_WINDOW_MS` **10 s** (windows
  start at multiples of 10 s); a frame that is not a well-formed message counts `WS_MALFORMED_WEIGHT` 2
  (closing at once would cut off a client that is merely newer than the server). Beyond the budget the
  connection is closed (as `wsViolation` does) and a warning is logged; `$disconnect` forgets it.
- What a client sends: `ping` every 4 minutes, presence at most once per second (`web/src/store.ts`
  `PRESENCE_MIN_INTERVAL_MS` 1000) → at most 12 frames per window. **The web client must stay at or below
  2 presence frames per second**; a closed socket is reconnected with the usual backoff.
- Presence is still relayed at most once per 200 ms per connection; the limiter now runs after the count.
- Worst case of the presence relay with the new numbers (a key holder flooding; replaces the table in
  "Leftovers" above): each connection ≤ 3 frames/s, the deployment ≤ 50 frames/s.

  | Connections in the flooded meeting | inbound frames / h | relayed messages / h | USD / h |
  |---|---|---|---|
  | 8 | 86,400 | 604,800 | 0.91 |
  | 20 | 180,000 (throttle) | 3,420,000 | 4.66 |
  | 50 | 180,000 (throttle) | 8,820,000 | 11.46 |

  (1.26 USD per million messages + up to 0.35 USD/h of Lambda and DynamoDB writes.) Higher than before for
  large meetings (the old 20/s throttle also dropped honest traffic); `-c presenceEnabled=false` or a lower
  `wsRateLimit` shrink it.

### R2 (Low) — a long transcript cannot starve the tick

`recordTranscript` reads the stored transcript once and again only when `Meeting.lastSeq` moved (someone
else stored transcript meanwhile). A commit attempt repeated because of an op costs one read of the
meeting record and the write. `app.audit3.test.ts` replays the audit's simulation (ops at 20/s, transcript
reads of 30 ms to 1 s): the tick commits. The lease is not taken for this commit (it would make every
key holder wait at every tick).

### R3 (Low) — names, and who is the AI

- Authorship is decided by server-set fields, never by a name:
  `BoardItem.origin` (`'ai'` | `'human'`: who created the card) and the new, additive
  **`BoardEvent.actor?: 'ai' | 'human'`** (who committed; set from the writer, present on every event
  stored from now on). `confirmedBy`, the names in `reactions` and the `name` of a presence message are
  always people (the AI never confirms, stamps or connects): clients render them as people and never as
  the AI. `updatedBy` / event `by` are display strings; the exact string `AI` is reserved by the server and
  no person's name can equal it. The AI badge in the UI must come from `origin` / `actor`.
  No per-item "last writer is the AI" field was added: nothing shows it, and it would change every stored
  item and strict fixture.
- `displayName` fold: NFKD, combining marks dropped, lower case, confusables of A and I mapped (Latin
  small capitals and alpha, Greek, Cyrillic incl. palochka, Coptic, Cherokee upper and lower case, Lisu,
  Canadian syllabics, Carian, Old Italic, runic, Hebrew vav, Arabic alef, Tifinagh, Hangul, CJK stroke,
  bars, digit one, lower-case L). Refused (replaced by `AI（参加者）`) when the folded name is "ai" or
  begins with the word: `^\P{L}*a\P{L}*i` not followed by a lower-case letter. So `ꓮꓲ`, `AӀ`, `ᎪᏆ`,
  `AI (bot)`, `AI-assistant`, `AI2`, `AIアシスタント`, `A.I. Smith` and also `Al Smith` are refused;
  `Aiko`, `Aidan`, `AIDAN`, `Ali`, `A. Ivanov`, `xAI` are not. Accepted cost: `AIBot` passes (camel case
  cannot be told from `AIDAN`), which is why the badge must not depend on names.

### R4 (Low) — transcript hygiene

Every ingest path ends in `recordTranscript` (Notion fetch, `POST /segments` from the extension, the dev
endpoints through the simulator): `speaker` gets `stripInvisible`, `text` gets `stripInvisible` keeping
line feeds, before the comparison with what is stored (so a dirty segment is not a "change" at every tick).

### X1 (Low) — the push token stays out of the page context

Storage: `settings` = `{apiBase, selectors}`, `pushToken` under its own key (a token inside an old
`settings` object is still read until the options are saved again). The background calls
`chrome.storage.local.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'})` (so does the options page before
it saves): content scripts cannot read the area. The content script asks the background with
`{type: 'settings'}` and gets `{selectors, boardOrigin}`. The relay serves only its own content script on
a Notion page: `sender.id === chrome.runtime.id`, `sender.url` is `https://(*.)notion.so|notion.com`, and
so is `sender.tab.url` when present.

### X2 (Low) — the board link is not trusted

`boardLink(url, boardOrigin)`: the link of a new meeting is kept only when its origin equals the configured
board origin (https, or http on localhost / 127.0.0.1); otherwise `Meeting.url` is '' and the panel shows
no link (the meeting key is still used for the pushes). The panel itself only ever sets an `href` that is
such a URL.

### Info — deleting a meeting can be interrupted

- `MeetingRepository.deleteMeeting(meetingId, maxRows?)` → `Promise<boolean>` (true = nothing left).
  One transaction first: delete the META row and the live-index row, put `PURGE / <meetingId>`. From then
  on the meeting cannot be read and no commit succeeds. Then the source binding, then the other rows
  (pointer rows first), at most about `maxRows`; the `PURGE` row goes last.
- `MeetingRepository.listPendingDeletions()` reads the `PURGE` partition: that is how leftovers are found.
  The sweep (every minute) repeats `deleteMeeting` for at most `SWEEP_PURGES` 3 of them per run.
- `AppConfig.deleteRowsPerCall` 4000 for the request, the sweep and the repeat after a late transcript
  write (N3): a full meeting (about 25,000 rows) is gone for everyone at once and from the table within
  about six minutes. `DELETE /api/meetings/{id}` answers 204 either way. Rows also still expire by TTL.

### Model-supplied ids (checked, no change)

`src/core/prompt.ts` accepts ids and batch refs as `/^[A-Za-z0-9_-]{1,40}$/` on purpose: refs such as `n1`
are not board ids. Names every object inherits (`__proto__`, `constructor`, `toString` …) are refused by
`isId` there; fields are read with `Object.hasOwn`; refs live in a `Map`; a resolved id is only ever
compared with the ids of existing items (`Array.find` / `some`), and every stored id is generated by the
server (`i<n>`). A model-supplied id can therefore be neither a lookup key of a plain object nor stored as
an id / parentId / from / to / chosen entry (tests: `prompt.test.ts` "ids", `board.test.ts` prototype cases).

### What the web client and the E2E have to adopt

- Types (additive): `BoardEvent.actor?: 'ai' | 'human'`. Ports: `ConnectionRepository.countFrame`,
  `MeetingRepository.listPendingDeletions`, `deleteMeeting(id, maxRows?)` now resolves a boolean.
  `AppConfig.deleteRowsPerCall`.
- HTTP: unchanged, plus: any 429 / 503 is transient (WAF 429 has `{"error":"rate_limited"}` and
  `Retry-After: 30`; the gateway's own 429 has neither).
- WebSocket: more than 30 frames in 10 s closes the connection; keep presence ≤ 1–2 per second.
- Names: more names are replaced by `AI（参加者）` (e.g. `AI2`, `2AI`, `AI bot`, `Al Smith`).
- Transcript: served text and speakers carry no control / format characters (text keeps `\n`).
- Cost (Tokyo, list | after free allowances): idle 12.51 | 11.06 (unchanged), small 14.75 | 13.14, medium
  25.19 | 22.81, large 85.08 | 78.66 USD/month; per meeting 0.111 / 0.126 / 0.144 USD (a presence frame is
  now a DynamoDB write instead of a read). Without WAF: 1.51 / 3.75 / 14.18 / 74.02. WAF itself: still 6
  rules, 11 USD/month.
