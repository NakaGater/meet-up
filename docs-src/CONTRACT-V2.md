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
`replay` via core. Mobile defaults to アウトライン. View-only access hides all editing affordances.
