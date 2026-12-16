# Notes for the map agent (web/src/components/map/**)

Working contract between the web shell (store, shared cards, CSS) and the map canvas view. Temporary file.

## Where the map mounts

Create `web/src/components/map/MapView.tsx` exporting

```tsx
import type { MapViewProps } from '../ctx.js';       // { ctx: Ctx }
export function MapView({ ctx }: MapViewProps): JSX.Element
```

`<App env={env} MapView={MapView} />` renders it inside `<main id="view">` (position: relative; overflow: hidden;
fill it with `position: absolute; inset: 0`). Until it exists the app mounts `components/MapPlaceholder.tsx`.
To switch over, change ONE import in `web/src/main.tsx` (and the same line in `web/dev/main.tsx`):
`import { MapPlaceholder as MapView } from './components/MapPlaceholder.js'` → `import { MapView } from './components/map/MapView.js'`.
`MapView` is re-rendered by its parent on every store change with a fresh `ctx`; you do not need to subscribe.

**Status:** the shell exists (`components/App.tsx`), and `web/src/main.tsx` and `web/dev/main.tsx` already import
`./components/map/MapView.js`. The shell also passes `ui` (`Ui` in ctx.ts: `jump(id)`, `openDialog`, …) to every view;
the map may ignore it. Dev harness: `node web/dev/build.mjs` → serve `dist/web-dev/` over http (module scripts do not
load from file://), e.g. `#/m/demo/k1/map`; query `?s=empty|ended|paused|notfound|noname&theme=dark`.

## `Ctx` (web/src/components/ctx.ts)

```ts
interface Ctx { store: Store; model: BoardModel; clock: { now(): number; timers: Timers } }
```

### `BoardModel` (web/src/model.ts) — read-only, rebuilt per state

```ts
meeting: BoardSnapshot['meeting'];
items: BoardItem[];                 // shown board incl. tombstones (live, or folded when replaying)
view: BoardView;                    // core buildView(items), memoised per item list → feed layoutBoard(view, …)
replaying: boolean;                 // true = past revision shown → READ-ONLY: hide every editing tool
now: string;                        // ISO: wall clock (15 s granularity) when live, event time when replaying
me: string;                         // my display name (reactions[stamp].includes(me))
selection: ReadonlySet<string>;     // selected ids (insertion order; first = primary)
editing: string;                    // id whose inline editor is open ('' none)
peers: Peer[];                      // { peer, name, cursor: {x,y}|null (canvas coords), selection, seenAt }
nudges: Nudge[];                    // core deriveNudges minus dismissed
unanswered: ReadonlySet<string>;    // con ids nobody answered
numberOf(id): number;               // 議題 n / 論点 n (0 unknown)
letterOf(id): string;               // option letter A, B, …
node(id): TreeNode | undefined;     // visible node + children
```

Helpers in model.ts: `standing(model, option)` → 'chosen' | 'tentative' | 'rejected' | 'withdrawn' | 'open';
`decisionText(model, issue)`; `hueOf(name)` (0–359, avatar / cursor colour: `style={{ '--h': hueOf(name) }}`);
`initialOf(name)`; `viewOf(items)`.

### `Store` (web/src/store.ts) — all methods safe at any time, never reject

```ts
getState(): AppState; subscribe(listener): () => void;
execute(op: HumanOp): Promise<ExecResult>;
//   ExecResult = { status: 'ok'; item? } | { status: 'conflict'; current } | { status: 'rejected'; reason }
//              | { status: 'readonly' } (replaying; nothing sent) | { status: 'failed' }
//   The answer is merged into the board, undo history is recorded (web/src/map/history.ts entryFor), and
//   conflicts / failures raise a role=alert notice by themselves — the caller only needs the result.
//   move:   execute({ op: 'move', id, pos })            unpin: execute({ op: 'unpin', id })
//   sticky: execute({ op: 'add', kind: 'note', text, pos })
//   link:   execute({ op: 'add', kind: 'link', from, to, linkType })   remove link: { op: 'delete', id, baseVersion }
undo(): Promise<void>; redo(): Promise<void>;           // getState().canUndo / canRedo
select(ids: string[]): void;                            // replaces the selection ([] clears); first = primary
startEdit(id: string): void; stopEdit(): void;          // inline editor (refused while replaying)
showEvidence(id: string): void;                         // select + open the transcript panel at the card's evidence
setCursor(cursor: { x: number; y: number } | null): void; // my pointer in CANVAS coords; throttled ≤ 1/s inside,
                                                        // sent with selection[0] only when changed. Call on every
                                                        // pointermove; call with null on pointerleave.
notify(text: string, tone?: 'info' | 'alert', undo?: boolean): void;   // toast
setPanel / togglePanel('inbox' | 'transcript'); replayTo(revision | null); pinFocus(id); dismissNudge(id); …
```

Selection contract: the inbox, the transcript ("cards citing this utterance") and the timeline change the selection
from outside. **When the primary selected id changes and its card is not fully visible, pan to it** (do not pan
when it is already in view, e.g. after a click on the map itself).

Hooks (web/src/hooks.ts): `useStoreState(store)` (useSyncExternalStore-style, misses no update), `useMount(effect)`,
`useNow(clock, periodMs)`. Keyboard (web/src/keys.ts): `isTyping(event)` (focus in input/textarea/select/
contenteditable → ignore shortcuts), `hasModifier(event)`. The shell owns the global keys M / F / O (views),
I / T (panels), D (theme), ? (help), Ctrl/⌘+Z and Shift+Ctrl/⌘+Z (undo / redo), Esc (close dialog / menu).
The map owns its own keys (N, C, L, 1, 0, +, -, arrows, Enter, Delete …) on its root element; skip them when
`isTyping(event) || hasModifier(event)`.

## Shared card components (web/src/components/cards/)

All take `{ item: BoardItem; ctx: Ctx }` and act through `ctx.store`; they render the same in every view.

- `Card.tsx` — `Card({ item, ctx, layout?: 'card' | 'row', onSelect?: (event: MouseEvent) => void })`
  `<article class="card" data-id data-kind data-layout data-origin data-confidence data-status data-standing
  data-selected aria-label="{種類}：{text}" tabindex="0">` with `.cb` inside. Use it for every non-issue,
  non-topic, non-link kind (option, pro, con, fact, risk, open_question, action_item, parking, note).
  Contains: kind icon + word (options: letter + seal 決定 / 仮決定 / 不採用 / 撤回), badges (要確認 dashed,
  確認済み, 未回答, lock = 編集済み, pin = 位置固定), text, detail, reason, low-confidence chip
  「この内容で合っていますか？ 合っている / 違う」, speaker chip, owner / due + done checkbox (action, open
  question), stamps (toggle buttons, all three once selected), time / evidence button 「根拠の発話を見る」,
  and — when selected and not replaying — the toolbar (role=toolbar 「カードの操作」: 編集 / AIに戻す (unlock) /
  自動配置に戻す (unpin) / 削除). While `model.editing === item.id` the inline editor (`EditForm`) replaces the
  content. Default interactions: click = `store.select([id])` (override with `onSelect`, e.g. shift-click),
  double-click = `store.startEdit(id)`, Enter on the focused card = select.
  The card has no width of its own: put it in your absolutely positioned wrapper (CARD_W) and measure the
  wrapper for `layoutBoard`'s size lookup (height changes with toolbar / editor / chip → use a ResizeObserver).
- `Issue.tsx` — `IssueHeader({ item, ctx, onSelect? })` (`<header class="ih">`: 論点 n, status chip, xor / any
  chip, 対立軸, badges, evidence, question `<h3 class="iq">`, reconsider note with 「提案を閉じる」, toolbar /
  inline editor) and `DecisionFooter({ item, ctx })` (`<div class="ifoot" data-status>`: 決定 / 仮決定, chosen
  text, 「◯◯が確定」, 理由, and for tentative the chip 「これは決定で合っていますか？ 確定 / まだ」; renders
  nothing for undecided issues). Place them at the top / bottom of your issue frame.
- `Topic.tsx` — `TopicHeader({ item, ctx, onSelect? })` (`<header class="th">`: number, `<h2 class="tti">`,
  state chip, `TopicTime`), `TopicTime({ item, ctx })` (`7:40 / 予定 8 分`, ticks, data-over).
- `parts.tsx` — `Avatar({ name })`, `Badges`, `Stamps`, `Evidence`, `ConfirmChip`, `CardToolbar` if you need
  the pieces separately (e.g. a floating selection bar: render `<CardToolbar item ctx />` yourself and hide the
  in-card one with CSS `.yourmap .card .cardbar { display: none }`).
- `EditForm.tsx` — the inline editor (fields per kind; one `update` op with only the changed fields).
- `../icons.tsx` — every icon as a ready element (`{BoltIcon}`, `{PinIcon}`, `{UndoIcon}` …; class `ic`).
- Words: `web/src/labels.ts` (KIND_LABEL, STATUS_LABELS, OPTION_MODE_LABEL, STAMP_LABEL, NUDGE_LABEL).

## CSS (web/styles.css) — tokens and classes

Tokens (light + `:root[data-theme="dark"]`): `--bg --canvas --surface --surface2 --raise --ink --ink2 --ink3
--line --line2 --dotc` · meaning colours `--issue --pro --con --dec --open --act --fact --park --note --live
--focus --on-accent` · `--sh1 --sh2 --sh3` · `--tint --note-bg --note-line` · `--r1 --r2 --r3` · `--font`.
Per-card accent `--k` is set from `data-kind`. State is styled from attributes, never from extra classes:
`.card[data-selected="true"]`, `[data-confidence="low"]` (dashed + hatch), `[data-standing="chosen|tentative|
rejected|withdrawn"]`, `[data-origin="human"]` (sticky-note yellow in `data-layout="card"`), `[data-status]`.
Generic classes you can reuse: `.btn` (+ `data-tone="primary|yes|ghost|danger"`), `.xbtn`, `.ic`, `.av`
(needs `--h`), `.bd` (+ `data-tone`), `.st[data-status]`, `.seal[data-standing]`, `.letter`, `.relc[data-mode]`,
`.axis`, `.tm`, `.sr` (screen-reader only), `.n` (count bubble), `.chip-q`, `.cardbar`, `.editform`.
Map-specific styles (canvas, frames, edges, minimap, tools, cursors, legend): add them at the END of
`web/styles.css` under a `/* ===== map ===== */` banner, prefixed `.map-…` (the prototype's map CSS is in
docs/prototype/style.css: `#map`, `.frame`, `.f-topic`, `.f-issue`, `.edge`, `.brk`, `.maptools`, `.zoomer`,
`#mini`, `.followb`, `.legend`, `.pcur`, `.iov`). No inline `<style>` and no `style="…"` strings (CSP
`style-src 'self'`): Preact `style={{ … }}` objects are fine (CSSOM).
`prefers-reduced-motion` is already handled globally (animations / transitions collapse to ~0).

## Testing kit

`web/src/harness.test.kit.tsx`: `renderBoard((ctx) => <MapView ctx={ctx} />, makeSnapshot(items), options?)`
→ `{ store, backend, timers, user, ops(), advance(ms), settle(), unmount(), container }` over the in-memory
backend `web/src/fakeBackend.kit.ts` (runs the real `applyHumanOp`, pushes patches, records `backend.ops`,
`backend.change(items)` simulates the AI, `backend.push(presenceMessage)` a peer). `makeItem`, `makeSnapshot`,
`makeEvent`, `FakeTimers` are re-exported from the harness. Dev fixture harness for screenshots: `web/dev/`
(`node web/dev/build.mjs` → `dist/web-dev/`, see Status above).
