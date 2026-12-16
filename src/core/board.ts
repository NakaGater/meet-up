/**
 * Board state transitions for the v2 discussion map (pure, immutable, never throw). Two writers exist:
 *  - the AI summarizer (`applyAiResult`): tolerant, never overwrites human edits, never confirms decisions;
 *  - humans (`applyHumanOp`): authoritative, optimistic-locked per item via `baseVersion`.
 * `result` / `op` are treated as hostile (any JSON shape); `state` and `ctx` are trusted server values.
 *
 * Decisions taken where the contract (docs-src/CONTRACT-V2.md) is silent or ambiguous:
 *  - Strings are trimmed, then truncated for the AI (text/nextUp MAX_TEXT; detail/rationale/rejectedReason/
 *    reconsider/summary MAX_DETAIL; owner/due/speaker/axis MAX_SHORT). Human input over a limit is rejected
 *    by `validateHumanOp` instead of being cut silently.
 *  - `applyHumanOp` validates its op with `validateHumanOp` itself, so it is safe on raw JSON ('invalid').
 *  - Kind-specific fields: optionMode/axis/chosen/rationale exist on issues only, rejectedReason on options,
 *    plannedMinutes on topics; links have no editable field at all (their text stays ''). On add such a
 *    field on another kind is ignored; on update it is an invalid value (AI: dropped, human: op rejected).
 *  - A new issue has optionMode 'any' unless told otherwise. Setting optionMode 'xor' while more than one
 *    option is chosen is invalid (clear `chosen` first). Fields of one update are validated in canonical
 *    order against the item as already patched, so `{optionMode:'any', chosen:'a,b'}` works in one op.
 *  - `chosen` is a comma-separated id list (blanks ignored, duplicates collapsed, '' = none), at most
 *    MAX_CHOSEN. Deleting / re-parenting an option later does not rewrite the issue's `chosen`; readers
 *    derive the option state from the tree (see view.ts `optionState`).
 *  - Parent kinds form a strict hierarchy (topic > issue > option > pro/con) and kinds never change, so an
 *    item can never become its own ancestor: a self / descendant parent always fails the kind rule.
 *  - Add: a value of '' means "not provided". The AI's invalid optional values are dropped (status
 *    falls back to the default, an unresolvable optional parent to ''); for humans any invalid provided value
 *    (including an unresolvable parent) rejects the add. Humans have no text-duplicate rule.
 *  - Link duplicates: for the AI tombstoned links count too (it must not resurrect a link a human deleted);
 *    for humans only live links count. Restoring a tombstoned link that now has a live twin is 'duplicate'.
 *  - A duplicate AI add still binds its `ref` to the existing item. Refs win over real ids. Ops beyond
 *    MAX_AI_OPS are ignored silently. A full board skips AI adds with 'full' (duplicates are still reported
 *    as 'duplicate').
 *  - AI skip reasons: 'invalid' | 'duplicate' | 'not_found' | 'locked' | 'noop' | 'full' | 'rejected' | 'limit'.
 *  - MAX_AI_REMOVES counts removes that actually tombstone something; skipped removes do not use the budget.
 *  - AI update on an issue whose status is locked: every requested field counts as locked, and evidence,
 *    confidence and `revisited` are ignored; only `reconsider` is applied.
 *  - The AI changes `confidence` only on AI-made items nobody confirmed. `revisited` / `reconsider` are
 *    ignored on non-issues. Evidence ids must be non-empty strings of at most MAX_SHORT characters.
 *  - The "rejected proposal" rule applies when the update changes the status to 'tentative'.
 *  - Human update of an issue's status to 'decided' counts as a confirmation (confirmedBy = editor,
 *    confidence 'high'); moving a decided issue to another status clears confirmedBy.
 *  - Human ops on an item check, in order: existence ('not_found'), `baseVersion` where the op carries one
 *    ('conflict' + `current`, also for tombstones), then: restore of a live item -> 'noop'; anything else on
 *    a tombstone -> 'not_found' (move / unpin / react included).
 *  - reject keeps existing locks; it only resets status/chosen/rationale.
 *    unpin of an unpinned item and a react that changes nothing -> 'noop'. move/unpin/react keep version,
 *    updatedAt and updatedBy.
 *  - Deleting a parent leaves the children stored untouched (they are hidden by derivation; restore brings
 *    them back). Topic time keeps running for a deleted active topic until its status changes.
 *  - `summaryChanged` is true when the summary text OR its lock flag changed; `nextUpChanged` likewise.
 *  - `changed` lists items in board order. `lockedFields` is kept in canonical field order.
 *  - A blank editor name is stored as 'anonymous'; editor names are truncated to MAX_SHORT.
 *
 * Second audit (docs-src/CONTRACT-V2.md, "Addendum: second audit"):
 *  - N1 text hygiene: every string a human or the AI supplies loses its control / format / invisible
 *    characters (`stripInvisible`) BEFORE any length check; only `detail`, `rationale` and the summary keep
 *    line feeds. `validateHumanOp` returns the cleaned strings.
 *  - N1 byte budget: the UTF-8 bytes of all free text of all STORED items (live and tombstoned) never exceed
 *    MAX_BOARD_BYTES (`boardBytes`). Decision: besides the fields the audit named (text, detail, rationale,
 *    rejectedReason, reconsider, owner, due, speaker, axis, reaction names) the budget also counts evidence,
 *    rejectedEvidence, chosen, confirmedBy and updatedBy: they hold up to 2,700 characters per item that
 *    would otherwise escape the bound of the snapshot size. An op that would exceed the budget is refused:
 *    humans get the outcome 'full', the AI the skip reason 'full'.
 *  - N1 counts: MAX_ITEMS bounds the LIVE items (a hidden child of a deleted card is live); tombstones have
 *    their own cap MAX_TOMBSTONES. Whenever an op leaves more tombstones than that, or more bytes than the
 *    budget, the OLDEST tombstone (by updatedAt, then order) is purged for real, again and again until both
 *    hold. Decisions:
 *     - A purged tombstone takes everything with it that would dangle: its descendants (hidden anyway, and
 *       no longer restorable without it) and the links from / to any of them. They go one item at a time,
 *       always one that nothing else hangs on, the tombstone itself last: whatever is stored is a
 *       consistent board at every step.
 *     - One apply call (one human op, one AI batch) purges at most MAX_PURGE_PER_OP items, so that a change
 *       and its purges always fit one storage transaction. Purging therefore may lag behind: a tombstone with
 *       a large hidden subtree is taken apart over several calls, and the tombstone count can exceed its cap
 *       by a few meanwhile (hidden subtrees consist of live items, of which there are at most MAX_ITEMS).
 *     - An op that does not fit the byte budget even after that is refused as 'full' - but the purge it
 *       triggered is kept (`purged` is not empty and `state` differs although nothing was applied; the caller
 *       stores it). So deleting cards always frees room in the end: every refused attempt makes progress.
 *     - The ids are reported in `purged`; such items are never part of `changed`. An issue's `chosen` may
 *       keep the id of a purged option, exactly as it may keep a deleted one. Restoring a tombstone onto a
 *       board with MAX_ITEMS live items is 'full', like an add.
 *  - N7 stamps: a full stamp list (MAX_REACTORS) evicts its oldest name instead of refusing the new one, so
 *    that nobody can block a stamp by filling it with made-up names.
 *  - N8: the AI may not undo a human-confirmed decision through its options. On an option listed in `chosen`
 *    of an issue whose status is locked it cannot change text, status, rejectedReason or parentId ('locked'),
 *    nor remove it. (Decision: text and parentId are guarded as well, since rewording or moving the chosen
 *    option rewrites the decision just the same.) `reconsider` is capped at MAX_RECONSIDER.
 *  - N10d: ids from clients must have the server's own format (`ID_PATTERN` = `i<n>`), so names like
 *    `__proto__` never reach an op or a presence message.
 */
import type { AiResult, ApplyOutcome, BoardItem, EditableField, HumanOp, ItemKind, ItemStatus, LinkType } from './types.js';
import { stripInvisible, utf8Bytes } from './text.js';
import { elapsedSeconds } from './view.js';

export interface BoardState {
  items: BoardItem[];
  itemCounter: number;
  summary: string;
  summaryLocked: boolean;
  nextUp: string;
}

export interface ApplyCtx {
  now: string;
  editor: string;
}

export const MAX_AI_OPS = 60;
/** AI remove ops applied per batch; further ones are skipped with 'limit'. */
export const MAX_AI_REMOVES = 5;
export const MAX_TEXT = 500;
export const MAX_DETAIL = 2000;
/** Limit for owner / due / speaker / axis / editor name / one evidence id. */
export const MAX_SHORT = 100;
/** Longest AI suggestion to reconsider a confirmed decision. */
export const MAX_RECONSIDER = 300;
/** Live (non-deleted) items per board. */
export const MAX_ITEMS = 600;
/** Tombstones kept per board; beyond it the oldest are purged for real. */
export const MAX_TOMBSTONES = 300;
/** UTF-8 bytes of free text over all stored items of a board (see `boardBytes`). */
export const MAX_BOARD_BYTES = 600_000;
/** Items purged for real by one apply call at most. */
export const MAX_PURGE_PER_OP = 25;
export const MAX_EVIDENCE = 5;
export const MAX_REJECTED_EVIDENCE = 20;
export const MAX_REACTORS = 20;
export const MAX_CHOSEN = 10;
/** Canvas coordinates must be finite and within ±MAX_COORD. */
export const MAX_COORD = 100000;
export const MAX_PLANNED_MINUTES = 600;
/** Id format accepted from clients: exactly what the server hands out (`i` + the item's order, no leading zero). */
export const ID_PATTERN = /^i[1-9][0-9]{0,8}$/;

const NO_STATUS: readonly ItemStatus[] = [''];
/** Status vocabulary per kind; the first entry is the default. */
const STATUSES: Record<ItemKind, readonly ItemStatus[]> = {
  topic: ['pending', 'active', 'done'],
  issue: ['diverging', 'converging', 'tentative', 'decided', 'deferred'],
  option: ['open', 'rejected', 'withdrawn'],
  pro: NO_STATUS,
  con: NO_STATUS,
  fact: NO_STATUS,
  risk: NO_STATUS,
  open_question: ['open', 'resolved'],
  action_item: ['todo', 'done'],
  parking: NO_STATUS,
  note: NO_STATUS,
  link: NO_STATUS,
};

const CARD_PARENTS: readonly ItemKind[] = ['topic', 'issue'];
/** Kinds an item of each kind may hang under (topics and links hang under nothing). */
const PARENTS: Partial<Record<ItemKind, readonly ItemKind[]>> = {
  issue: ['topic'],
  option: ['issue'],
  pro: ['option', 'issue'],
  con: ['option', 'issue'],
  fact: CARD_PARENTS,
  risk: CARD_PARENTS,
  open_question: CARD_PARENTS,
  action_item: CARD_PARENTS,
  parking: CARD_PARENTS,
  note: CARD_PARENTS,
};
const PARENT_REQUIRED: readonly ItemKind[] = ['option', 'pro', 'con'];

const FIELDS: readonly EditableField[] = [
  'text', 'detail', 'status', 'owner', 'due', 'parentId', 'optionMode', 'axis', 'chosen', 'rationale', 'rejectedReason', 'speaker', 'plannedMinutes',
];
const ADD_FIELDS: readonly EditableField[] = ['text', 'detail', 'status', 'owner', 'due', 'parentId', 'optionMode', 'axis', 'speaker', 'plannedMinutes'];
/** Fields that exist on one kind only. */
const FIELD_KIND: Partial<Record<EditableField, ItemKind>> = {
  optionMode: 'issue',
  axis: 'issue',
  chosen: 'issue',
  rationale: 'issue',
  rejectedReason: 'option',
  plannedMinutes: 'topic',
};
const FIELD_MAX: Partial<Record<EditableField, number>> = {
  text: MAX_TEXT,
  detail: MAX_DETAIL,
  rationale: MAX_DETAIL,
  rejectedReason: MAX_DETAIL,
};
/** Fields that keep their line feeds. */
const MULTILINE: readonly EditableField[] = ['detail', 'rationale'];
/** What the AI may not change on the chosen option of a human-confirmed decision. */
const GUARDED_FIELDS: readonly EditableField[] = ['text', 'status', 'rejectedReason', 'parentId'];
/** String-valued item fields counted by the byte budget. */
const BUDGET_TEXTS = ['text', 'detail', 'rationale', 'rejectedReason', 'reconsider', 'owner', 'due', 'speaker', 'axis', 'confirmedBy', 'updatedBy'] as const;
const LINK_TYPES: readonly string[] = ['opposes', 'supports', 'blocks', 'leads', 'answers'];
const STAMPS: readonly string[] = ['like', 'question', 'warn'];
const OPTION_MODES: readonly string[] = ['xor', 'any'];
const CONFIDENCES: readonly unknown[] = ['high', 'low'];

type Bag = Record<string, unknown>;
type Refs = ReadonlyMap<unknown, string>;
type Outcome = ApplyOutcome | { ok: true; summary: true };
type FailReason = Extract<ApplyOutcome, { ok: false }>['reason'];
type FieldValue = string | number | string[];
type Target = Pick<BoardItem, 'id' | 'kind' | 'optionMode' | 'chosen'>;
type LinkEnds = Pick<BoardItem, 'from' | 'to' | 'linkType'>;
export type AiSkipReason = 'invalid' | 'duplicate' | 'not_found' | 'locked' | 'noop' | 'full' | 'rejected' | 'limit';

interface Cx {
  items: readonly BoardItem[];
  refs: Refs;
  /** AI writer: lenient, and may never produce status 'decided'. */
  ai: boolean;
}

export interface AiApplyResult {
  state: BoardState;
  changed: BoardItem[];
  summaryChanged: boolean;
  nextUpChanged: boolean;
  skipped: Array<{ index: number; reason: AiSkipReason }>;
  /** Ids of the items that were purged for real (never part of `changed`). */
  purged: string[];
}

export interface HumanApplyResult {
  state: BoardState;
  outcome: Outcome;
  changed: BoardItem[];
  summaryChanged: boolean;
  /** Ids of the items that were purged for real (never part of `changed`). */
  purged: string[];
}

const NO_REFS: Refs = new Map();

function isBag(value: unknown): value is Bag {
  return typeof value === 'object' && value !== null;
}

function isKind(kind: unknown): kind is ItemKind {
  return typeof kind === 'string' && Object.hasOwn(STATUSES, kind);
}

function isField(field: unknown): field is EditableField {
  return FIELDS.includes(field as EditableField);
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

/** True when `status` belongs to the vocabulary of `kind` (false for an unknown kind). */
export function isValidStatus(kind: ItemKind, status: string): boolean {
  return isKind(kind) && STATUSES[kind].includes(status as ItemStatus);
}

/** Key used for AI duplicate detection: NFKC, lowercase, all whitespace removed. */
function normalize(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s/g, '');
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Trimmed id with batch refs resolved; a non-string is returned as is (it never equals an id). */
function resolve(refs: Refs, raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  const id = raw.trim();
  return refs.get(id) ?? id;
}

function fieldApplies(kind: ItemKind, field: EditableField): boolean {
  return kind !== 'link' && (FIELD_KIND[field] ?? kind) === kind;
}

/** Minutes of a time-box given as a decimal integer string; undefined when invalid. */
function parseMinutes(value: string): number | undefined {
  return /^\d{1,3}$/.test(value) && Number(value) <= MAX_PLANNED_MINUTES ? Number(value) : undefined;
}

/** Stored value for `field` of `target` (trimmed, truncated, validated against the board); undefined when invalid. */
function clean(cx: Cx, target: Target, field: EditableField, input: unknown): FieldValue | undefined {
  const raw = field === 'plannedMinutes' && typeof input === 'number' ? String(input) : input;
  if (typeof raw !== 'string' || !fieldApplies(target.kind, field)) return undefined;
  const value = stripInvisible(raw, MULTILINE.includes(field)).trim();
  switch (field) {
    case 'text':
      return value === '' ? undefined : value.slice(0, MAX_TEXT);
    case 'status':
      if (!isValidStatus(target.kind, value)) return undefined;
      return cx.ai && value === 'decided' ? 'tentative' : value;
    case 'parentId': {
      const id = resolve(cx.refs, value) as string;
      if (id === '') return PARENT_REQUIRED.includes(target.kind) ? undefined : '';
      return cx.items.some((i) => i.id === id && !i.deleted && PARENTS[target.kind]?.includes(i.kind)) ? id : undefined;
    }
    case 'optionMode':
      return value === 'any' || (value === 'xor' && target.chosen.length <= 1) ? value : undefined;
    case 'chosen': {
      const ids = [...new Set(value.split(',').map((id) => resolve(cx.refs, id) as string))].filter((id) => id !== '');
      const max = target.optionMode === 'xor' ? 1 : MAX_CHOSEN;
      const valid = ids.every((id) => cx.items.some((i) => i.id === id && i.kind === 'option' && !i.deleted && i.parentId === target.id));
      return ids.length <= max && valid ? ids : undefined;
    }
    case 'plannedMinutes':
      return parseMinutes(value);
    default:
      return value.slice(0, FIELD_MAX[field] ?? MAX_SHORT);
  }
}

interface Draft extends LinkEnds {
  kind: ItemKind;
  values: Bag;
}

/** Validated content of an add op; undefined when the op is invalid. */
function draft(cx: Cx, op: Bag): Draft | undefined {
  const kind = op.kind;
  if (!isKind(kind)) return undefined;
  if (kind === 'link') {
    const from = resolve(cx.refs, op.from) as string;
    const to = resolve(cx.refs, op.to) as string;
    const linkType = op.linkType as LinkType;
    const isEnd = (id: string): boolean => cx.items.some((i) => i.id === id && !i.deleted && i.kind !== 'link');
    const valid = isEnd(from) && isEnd(to) && from !== to && LINK_TYPES.includes(linkType);
    return valid ? { kind, from, to, linkType, values: {} } : undefined;
  }
  const values: Bag = {};
  // Stryker disable next-line StringLiteral,ArrayDeclaration: placeholders; id and optionMode are only read for `chosen`, which is not an add field, and any `chosen` of at most one entry behaves the same
  const target: Target = { id: '', kind, optionMode: '', chosen: [] };
  for (const field of ADD_FIELDS) {
    const raw = op[field];
    if (raw === undefined || raw === '' || !fieldApplies(kind, field)) continue;
    const value = clean(cx, target, field, raw);
    if (value !== undefined) values[field] = value;
    else if (!cx.ai) return undefined;
  }
  if (values.text === undefined || (values.parentId === undefined && PARENT_REQUIRED.includes(kind))) return undefined;
  return { kind, from: '', to: '', linkType: '', values };
}

type Extra = Pick<BoardItem, 'origin' | 'lockedFields' | 'evidence' | 'confidence' | 'pos'>;

function newItem(counter: number, d: Draft, defaultStatus: ItemStatus, extra: Extra, by: string, now: string): BoardItem {
  const order = counter + 1;
  const status = (d.values.status as ItemStatus | undefined) ?? defaultStatus;
  return {
    id: `i${order}`,
    kind: d.kind,
    text: '',
    detail: '',
    owner: '',
    due: '',
    parentId: '',
    optionMode: d.kind === 'issue' ? 'any' : '',
    axis: '',
    chosen: [],
    rationale: '',
    rejectedReason: '',
    speaker: '',
    plannedMinutes: 0,
    ...d.values,
    status,
    from: d.from,
    to: d.to,
    linkType: d.linkType,
    confirmedBy: '',
    rejectedEvidence: [],
    reconsider: '',
    revisits: 0,
    activeSeconds: 0,
    activeSince: status === 'active' ? now : '',
    reactions: {},
    deleted: false,
    version: 1,
    createdAt: now,
    updatedAt: now,
    updatedBy: by,
    order,
    ...extra,
  };
}

/** New version of `item` with `patch` applied; keeps the topic clock in step with the status. */
function touch(item: BoardItem, patch: Partial<BoardItem>, by: string, now: string): BoardItem {
  const next = { ...item, ...patch, version: item.version + 1, updatedAt: now, updatedBy: by };
  const wasActive = item.status === 'active';
  if (wasActive === (next.status === 'active')) return next;
  if (wasActive) return { ...next, activeSeconds: item.activeSeconds + elapsedSeconds(item.activeSince, now), activeSince: '' };
  return { ...next, activeSince: now };
}

function replace(items: readonly BoardItem[], next: BoardItem): BoardItem[] {
  return items.map((i) => (i.id === next.id ? next : i));
}

/** UTF-8 bytes of the free text of one item (what the byte budget counts). */
function itemBytes(item: BoardItem): number {
  const lists = [item.evidence, item.rejectedEvidence, item.chosen, ...Object.values(item.reactions)];
  return [...BUDGET_TEXTS.map((field) => item[field]), ...lists.flat()].reduce((sum, value) => sum + utf8Bytes(value), 0);
}

/** UTF-8 bytes of the free text of all given items: what MAX_BOARD_BYTES bounds. */
export function boardBytes(items: readonly BoardItem[]): number {
  return items.reduce((sum, item) => sum + itemBytes(item), 0);
}

function liveCount(items: readonly BoardItem[]): number {
  return items.filter((i) => !i.deleted).length;
}

/** `id` plus everything that would dangle without it: its descendants and the links from / to any of them. */
function withDependents(items: readonly BoardItem[], id: string): Set<string> {
  const gone = new Set([id]);
  let size = 0;
  while (gone.size > size) {
    size = gone.size;
    for (const i of items) {
      if (gone.has(i.parentId) || gone.has(i.from) || gone.has(i.to)) gone.add(i.id);
    }
  }
  return gone;
}

interface Sized {
  items: BoardItem[];
  /** `boardBytes(items)`. */
  bytes: number;
}

type Settled = Sized & { purged: string[] };

/**
 * Purges until the board obeys its limits again, at most `capacity` items: while it holds more than
 * MAX_TOMBSTONES tombstones, or its bytes plus `extra` (room wanted on top) exceed MAX_BOARD_BYTES, one item
 * of the oldest tombstone's group goes - one that nothing else hangs on, the tombstone itself last.
 */
function settle(board: Sized, capacity: number, extra = 0): Settled {
  let { items, bytes } = board;
  const purged: string[] = [];
  while (purged.length < capacity) {
    const tombstones = items.filter((i) => i.deleted);
    if (tombstones.length <= MAX_TOMBSTONES && bytes + extra <= MAX_BOARD_BYTES) break;
    const oldest = tombstones.reduce<BoardItem | undefined>(
      (first, i) => (first && (first.updatedAt < i.updatedAt || (first.updatedAt === i.updatedAt && first.order <= i.order)) ? first : i),
      undefined,
    );
    if (!oldest) break;
    const group = withDependents(items, oldest.id);
    const needed = new Set(items.flatMap((i) => [i.parentId, i.from, i.to]));
    // (A group always has a free member: parents form a strict hierarchy, and nothing hangs on a link.)
    const victim = items.find((i) => group.has(i.id) && !needed.has(i.id)) ?? oldest;
    items = items.filter((i) => i !== victim);
    bytes -= itemBytes(victim);
    purged.push(victim.id);
  }
  return { items, bytes, purged };
}

/**
 * `board` with `next` stored in place of `prev` (appended when new), settled. When that does not fit the
 * byte budget: `fits` is false and the result is `board` itself, purged towards the room `next` needs.
 */
function admit(board: Sized, next: BoardItem, prev: BoardItem | undefined, capacity: number): Settled & { fits: boolean } {
  const extra = itemBytes(next) - (prev ? itemBytes(prev) : 0);
  const items = prev ? replace(board.items, next) : [...board.items, next];
  const settled = settle({ items, bytes: board.bytes + extra }, capacity);
  if (settled.bytes <= MAX_BOARD_BYTES) return { ...settled, fits: true };
  return { ...settle(board, capacity, extra), fits: false };
}

/** Existing link with the same (linkType, from, to); 'opposes' is unordered. */
function linkTwin(items: readonly BoardItem[], probe: LinkEnds, tombstones: boolean): BoardItem | undefined {
  return items.find(
    (i) =>
      i.kind === 'link' &&
      (tombstones || !i.deleted) &&
      i.linkType === probe.linkType &&
      ((i.from === probe.from && i.to === probe.to) || (i.linkType === 'opposes' && i.from === probe.to && i.to === probe.from)),
  );
}

/** Existing card (tombstones included) of the same kind, parent and normalized text. */
function textTwin(items: readonly BoardItem[], d: Draft): BoardItem | undefined {
  const key = normalize(d.values.text as string);
  const parentId = d.values.parentId ?? '';
  return items.find((i) => i.kind === d.kind && i.parentId === parentId && normalize(i.text) === key);
}

/** `current` plus the valid ids of `raw`, deduplicated, newest `max` kept. */
function mergeEvidence(current: readonly string[], raw: unknown, max: number): string[] {
  const added = Array.isArray(raw) ? raw.filter((id) => typeof id === 'string' && id !== '' && id.length <= MAX_SHORT) : [];
  return [...new Set([...current, ...added])].slice(-max);
}

/** An issue whose status a human locked: the AI may only suggest reconsidering it. */
function isFrozen(item: BoardItem): boolean {
  return item.kind === 'issue' && item.lockedFields.includes('status');
}

/** The chosen option of a human-confirmed decision (N8). */
function isGuarded(items: readonly BoardItem[], item: BoardItem): boolean {
  return item.kind === 'option' && items.some((i) => isFrozen(i) && i.chosen.includes(item.id));
}

/**
 * Compares requested field values with the item. The AI never touches locked fields, nor any field of a
 * frozen issue, nor the guarded fields of a guarded option.
 */
function diffFields(cx: Cx, item: BoardItem, fields: Bag): { patch: Bag; locked: boolean; invalid: boolean } {
  const patch: Bag = {};
  const frozen = isFrozen(item);
  const guarded = isGuarded(cx.items, item);
  let locked = false;
  let invalid = false;
  for (const field of FIELDS) {
    const raw = fields[field];
    if (raw === undefined) continue;
    if (cx.ai && (frozen || item.lockedFields.includes(field) || (guarded && GUARDED_FIELDS.includes(field)))) {
      locked = true;
      continue;
    }
    const value = clean(cx, { ...item, ...patch }, field, raw);
    if (value === undefined) invalid = true;
    else if (!same(value, item[field])) patch[field] = value;
  }
  return { patch, locked, invalid };
}

function aiUpdate(items: readonly BoardItem[], item: BoardItem, op: Bag, refs: Refs, now: string): BoardItem | AiSkipReason {
  const isIssue = item.kind === 'issue';
  const frozen = isFrozen(item);
  const { patch, locked } = diffFields({ items, refs, ai: true }, item, isBag(op.fields) ? op.fields : {});
  const evidence = frozen ? item.evidence : mergeEvidence(item.evidence, op.evidence, MAX_EVIDENCE);
  if (!same(evidence, item.evidence)) patch.evidence = evidence;
  if (!frozen) {
    const confidence = op.confidence;
    if (CONFIDENCES.includes(confidence) && confidence !== item.confidence && item.origin === 'ai' && item.confirmedBy === '') patch.confidence = confidence;
    if (isIssue && op.revisited === true) patch.revisits = item.revisits + 1;
  }
  if (isIssue && typeof op.reconsider === 'string') {
    const reconsider = stripInvisible(op.reconsider).trim().slice(0, MAX_RECONSIDER);
    if (reconsider !== item.reconsider) patch.reconsider = reconsider;
  }
  if (Object.keys(patch).length === 0) return locked ? 'locked' : 'noop';
  if (patch.status === 'tentative' && evidence.length > 0 && evidence.every((id) => item.rejectedEvidence.includes(id))) return 'rejected';
  return touch(item, patch as Partial<BoardItem>, 'AI', now);
}

interface Working extends Sized {
  itemCounter: number;
  /** Removes applied so far in this batch. */
  removes: number;
  /** Items this batch may still purge. */
  capacity: number;
}

/** The board after one AI op; `full` when the op itself did not fit (the board may still have been purged). */
type AiStep = Working & { id: string; purged: string[]; full: boolean };

/** Applies one AI op. Returns the next board plus the id of the changed item, or the skip reason. */
function applyAiOp(board: Working, op: unknown, refs: Map<unknown, string>, now: string): AiStep | AiSkipReason {
  if (!isBag(op)) return 'invalid';
  const { items, itemCounter, removes, capacity } = board;
  const store = (next: BoardItem, prev: BoardItem | undefined, removed: number): AiStep => {
    const { fits, ...fitted } = admit(board, next, prev, capacity);
    const rest = { capacity: capacity - fitted.purged.length, id: next.id, full: !fits };
    if (!fits) return { ...fitted, ...rest, itemCounter, removes };
    return { ...fitted, ...rest, itemCounter: Math.max(itemCounter, next.order), removes: removes + removed };
  };

  if (op.op === 'add') {
    const d = op.kind === 'note' ? undefined : draft({ items, refs, ai: true }, op);
    if (!d) return 'invalid';
    const twin = d.kind === 'link' ? linkTwin(items, d, true) : textTwin(items, d);
    if (!twin && liveCount(items) >= MAX_ITEMS) return 'full';
    const confidence = op.confidence === 'low' ? 'low' : 'high';
    const extra: Extra = { origin: 'ai', lockedFields: [], evidence: mergeEvidence([], op.evidence, MAX_EVIDENCE), confidence, pos: null };
    const item = twin ?? newItem(itemCounter, d, d.kind === 'topic' ? 'active' : STATUSES[d.kind][0]!, extra, 'AI', now);
    if (twin) {
      refs.set(op.ref, item.id);
      return 'duplicate';
    }
    const added = store(item, undefined, 0);
    // A ref is bound only to a card that exists.
    if (!added.full) refs.set(op.ref, item.id);
    return added;
  }

  if (op.op !== 'update' && op.op !== 'remove') return 'invalid';
  const id = resolve(refs, op.id) as string;
  const item = items.find((i) => i.id === id && !i.deleted);
  if (!item) return 'not_found';
  if (op.op === 'update') {
    const next = aiUpdate(items, item, op, refs, now);
    return typeof next === 'string' ? next : store(next, item, 0);
  }
  if (item.origin === 'human' || item.lockedFields.length > 0 || item.confirmedBy !== '' || isGuarded(items, item)) return 'locked';
  if (removes >= MAX_AI_REMOVES) return 'limit';
  return store(touch(item, { deleted: true }, 'AI', now), item, 1);
}

/**
 * Applies a summarizer result. Never throws, whatever the shape of `result`.
 * Skipped ops are reported with their index in `result.ops`.
 */
export function applyAiResult(state: BoardState, result: AiResult, ctx: { now: string }): AiApplyResult {
  const input: Bag = isBag(result) ? (result as unknown as Bag) : {};
  const ops: unknown[] = Array.isArray(input.ops) ? input.ops.slice(0, MAX_AI_OPS) : [];
  const refs = new Map<unknown, string>();
  const changedIds = new Set<string>();
  const purged: string[] = [];
  const skipped: AiApplyResult['skipped'] = [];
  let board: Working = { items: state.items, bytes: boardBytes(state.items), itemCounter: state.itemCounter, removes: 0, capacity: MAX_PURGE_PER_OP };

  ops.forEach((op, index) => {
    const next = applyAiOp(board, op, refs, ctx.now);
    if (typeof next === 'string') {
      skipped.push({ index, reason: next });
    } else {
      board = next;
      purged.push(...next.purged);
      if (next.full) skipped.push({ index, reason: 'full' });
      else changedIds.add(next.id);
    }
  });

  const summary = typeof input.summary === 'string' ? stripInvisible(input.summary, true).trim().slice(0, MAX_DETAIL) : '';
  const summaryChanged = !state.summaryLocked && summary !== '' && summary !== state.summary;
  const nextUp = typeof input.nextUp === 'string' ? stripInvisible(input.nextUp).trim().slice(0, MAX_TEXT) : state.nextUp;

  return {
    state: { ...state, items: board.items, itemCounter: board.itemCounter, summary: summaryChanged ? summary : state.summary, nextUp },
    // An item purged later in the batch is gone from the board, hence from `changed` too.
    changed: board.items.filter((i) => changedIds.has(i.id)),
    summaryChanged,
    nextUpChanged: nextUp !== state.nextUp,
    skipped,
    purged,
  };
}

function fail(state: BoardState, reason: FailReason, extra: { current?: BoardItem } = {}): HumanApplyResult {
  return { state, outcome: { ok: false, reason, ...extra }, changed: [], summaryChanged: false, purged: [] };
}

/**
 * Stores `item` in place of `prev` (appended when new) if the board has room for it; 'full' otherwise, with
 * whatever was purged towards making room.
 */
function stored(state: BoardState, item: BoardItem, prev: BoardItem | undefined): HumanApplyResult {
  const { items, purged, fits } = admit({ items: state.items, bytes: boardBytes(state.items) }, item, prev, MAX_PURGE_PER_OP);
  if (!fits) return { ...fail(state, 'full'), state: { ...state, items }, purged };
  return {
    state: { ...state, items, itemCounter: Math.max(state.itemCounter, item.order) },
    outcome: { ok: true, item },
    changed: purged.includes(item.id) ? [] : [item],
    summaryChanged: false,
    purged,
  };
}

function summarySet(state: BoardState, patch: Partial<BoardState>): HumanApplyResult {
  return { state: { ...state, ...patch }, outcome: { ok: true, summary: true }, changed: [], summaryChanged: true, purged: [] };
}

/** Applies one human edit (validated here with `validateHumanOp`). `ctx.editor` becomes `updatedBy` of the touched item. */
export function applyHumanOp(state: BoardState, input: HumanOp, ctx: ApplyCtx): HumanApplyResult {
  const op = validateHumanOp(input);
  if (!op) return fail(state, 'invalid');
  const { items } = state;
  const by = ctx.editor.trim().slice(0, MAX_SHORT) || 'anonymous';

  if (op.op === 'add') {
    const d = draft({ items, refs: NO_REFS, ai: false }, op as Bag);
    if (!d) return fail(state, 'invalid');
    if (liveCount(items) >= MAX_ITEMS) return fail(state, 'full');
    if (linkTwin(items, d, false)) return fail(state, 'duplicate');
    const lockedFields = FIELDS.filter((field) => d.values[field] !== undefined && d.values[field] !== '');
    const extra: Extra = { origin: 'human', lockedFields, evidence: [], confidence: 'high', pos: op.pos ?? null };
    const item = newItem(state.itemCounter, d, STATUSES[d.kind][0]!, extra, by, ctx.now);
    return stored(state, item, undefined);
  }

  if (op.op === 'set_summary') {
    const summary = op.summary.trim();
    if (summary === '') return fail(state, 'invalid');
    if (summary === state.summary && state.summaryLocked) return fail(state, 'noop');
    return summarySet(state, { summary, summaryLocked: true });
  }

  if (op.op === 'unlock_summary') {
    return state.summaryLocked ? summarySet(state, { summaryLocked: false }) : fail(state, 'noop');
  }

  const item = items.find((i) => i.id === op.id);
  if (!item) return fail(state, 'not_found');
  if ('baseVersion' in op && item.version !== op.baseVersion) return fail(state, 'conflict', { current: item });
  const put = (next: BoardItem): HumanApplyResult => stored(state, next, item);
  const store = (patch: Partial<BoardItem>): HumanApplyResult => put(touch(item, patch, by, ctx.now));
  const lock = (fields: readonly EditableField[]): EditableField[] => FIELDS.filter((field) => item.lockedFields.includes(field) || fields.includes(field));

  if (op.op === 'restore') {
    if (!item.deleted) return fail(state, 'noop');
    if (liveCount(items) >= MAX_ITEMS) return fail(state, 'full');
    return linkTwin(items, item, false) ? fail(state, 'duplicate') : store({ deleted: false });
  }
  if (item.deleted) return fail(state, 'not_found');

  switch (op.op) {
    case 'delete':
      return store({ deleted: true });
    case 'unlock': {
      const lockedFields = item.lockedFields.filter((field) => !op.fields.includes(field));
      return lockedFields.length === item.lockedFields.length ? fail(state, 'noop') : store({ lockedFields });
    }
    case 'update': {
      const { patch, invalid } = diffFields({ items, refs: NO_REFS, ai: false }, item, op.fields);
      if (invalid) return fail(state, 'invalid');
      const changedFields = Object.keys(patch) as EditableField[];
      if (changedFields.length === 0) return fail(state, 'noop');
      if (patch.status === 'decided') Object.assign(patch, { confirmedBy: by, confidence: 'high' });
      else if (patch.status !== undefined && item.status === 'decided') patch.confirmedBy = '';
      return store({ ...(patch as Partial<BoardItem>), lockedFields: lock(changedFields) });
    }
    case 'confirm':
      if (item.status === 'tentative') {
        return store({ status: 'decided', lockedFields: lock(['status', 'chosen', 'rationale']), confirmedBy: by, confidence: 'high', reconsider: '' });
      }
      return item.confidence === 'low' ? store({ confidence: 'high', confirmedBy: by }) : fail(state, 'noop');
    case 'reject':
      if (item.status === 'tentative') {
        const rejectedEvidence = mergeEvidence(item.rejectedEvidence, item.evidence, MAX_REJECTED_EVIDENCE);
        return store({ status: 'converging', chosen: [], rationale: '', rejectedEvidence });
      }
      return item.confidence === 'low' && item.origin === 'ai' ? store({ deleted: true }) : fail(state, 'noop');
    case 'dismiss_reconsider':
      return item.reconsider === '' ? fail(state, 'noop') : store({ reconsider: '' });
    case 'move':
      return put({ ...item, pos: op.pos });
    case 'unpin':
      return item.pos === null ? fail(state, 'noop') : put({ ...item, pos: null });
    default: {
      const names = item.reactions[op.stamp] ?? [];
      const has = names.includes(by);
      if (has === op.on) return fail(state, 'noop');
      // N7: a full list makes room by dropping its oldest name.
      const next = op.on ? [...names, by].slice(-MAX_REACTORS) : names.filter((name) => name !== by);
      return put({ ...item, reactions: { ...item.reactions, [op.stamp]: next } });
    }
  }
}

/* ---------- structural validation of untrusted JSON ---------- */

/** Returns the clean value, or undefined when the raw value is not acceptable. */
type Parse = (value: unknown) => unknown;
type Spec = Record<string, Parse>;

const when =
  (accept: (value: unknown) => boolean): Parse =>
  (value) =>
    accept(value) ? value : undefined;
/** A string without invisible characters (N1), at most `max` long after that; `multiline` keeps line feeds. */
const text =
  (max: number, multiline = false): Parse =>
  (value) => {
    if (typeof value !== 'string') return undefined;
    const clean = stripInvisible(value, multiline);
    return clean.length <= max ? clean : undefined;
  };
const oneOf = (list: readonly unknown[]): Parse => when((value) => list.includes(value));
const id = when(isId);
const short = text(MAX_SHORT);
const long = text(MAX_DETAIL, true);

function isCoord(value: unknown): boolean {
  return typeof value === 'number' && Math.abs(value) <= MAX_COORD;
}

const pos: Parse = (value) => (isBag(value) && isCoord(value.x) && isCoord(value.y) ? { x: value.x, y: value.y } : undefined);

/** Wire (string) form of each editable field. */
const WIRE: Record<EditableField, Parse> = {
  text: text(MAX_TEXT),
  detail: long,
  status: oneOf(Object.values(STATUSES).flat()),
  owner: short,
  due: short,
  parentId: when((value) => value === '' || isId(value)),
  optionMode: oneOf(OPTION_MODES),
  axis: short,
  chosen: when((value) => value === '' || (typeof value === 'string' && value.split(',').length <= MAX_CHOSEN && value.split(',').every(isId))),
  rationale: long,
  rejectedReason: text(MAX_DETAIL),
  speaker: short,
  plannedMinutes: when((value) => typeof value === 'string' && parseMinutes(value) !== undefined),
};

const fieldChanges: Parse = (value) => {
  if (!isBag(value)) return undefined;
  const clean: Bag = {};
  for (const key of Object.keys(value)) {
    const parsed = isField(key) ? WIRE[key](value[key]) : undefined;
    if (parsed === undefined) return undefined;
    clean[key] = parsed;
  }
  return clean;
};

const fieldList: Parse = (value) => (Array.isArray(value) && value.length <= FIELDS.length && value.every(isField) ? [...value] : undefined);

const TARGET: Spec = { id };
const VERSIONED: Spec = { id, baseVersion: when((value) => Number.isSafeInteger(value) && (value as number) >= 1) };

const OP_SPECS: Record<string, { required: Spec; optional?: Spec }> = {
    add: {
      required: { kind: when(isKind) },
      optional: {
        text: WIRE.text,
        detail: long,
        status: WIRE.status,
        owner: short,
        due: short,
        parentId: WIRE.parentId,
        optionMode: WIRE.optionMode,
        axis: short,
        speaker: short,
        plannedMinutes: when((value) => Number.isInteger(value) && parseMinutes(String(value)) !== undefined),
        from: id,
        to: id,
        linkType: oneOf(LINK_TYPES),
        pos,
      },
    },
    update: { required: { ...VERSIONED, fields: fieldChanges } },
    delete: { required: VERSIONED },
    restore: { required: VERSIONED },
    unlock: { required: { ...VERSIONED, fields: fieldList } },
    confirm: { required: VERSIONED },
    reject: { required: VERSIONED },
    dismiss_reconsider: { required: VERSIONED },
    move: { required: { ...TARGET, pos } },
    unpin: { required: TARGET },
    react: { required: { ...TARGET, stamp: oneOf(STAMPS), on: when((value) => typeof value === 'boolean') } },
    set_summary: { required: { summary: long } },
    unlock_summary: { required: {} },
};
const OPS: ReadonlyMap<unknown, { required: Spec; optional?: Spec }> = new Map(Object.entries(OP_SPECS));

/**
 * Strict structural validation of untrusted JSON. Returns a fresh op holding only known properties
 * (unknown top-level keys are stripped; an unknown key inside update `fields` rejects the op), or
 * undefined. Checked here: op name, id format, `baseVersion` (safe integer >= 1), enums (kind, status,
 * optionMode, linkType, stamp, field names), string lengths (over-long values are rejected, not cut),
 * `plannedMinutes` (integer 0..600; a decimal string inside update `fields`), finite `pos` within
 * ±MAX_COORD, `chosen` (at most MAX_CHOSEN well-formed ids). null is never accepted. Strings come back without invisible characters (N1). Board-dependent
 * checks (existence, parent rules, status per kind, empty text) are left to `applyHumanOp`.
 */
export function validateHumanOp(input: unknown): HumanOp | undefined {
  if (!isBag(input)) return undefined;
  const spec = OPS.get(input.op);
  if (!spec) return undefined;
  const op: Bag = { op: input.op };
  for (const [key, parse] of Object.entries(spec.required)) {
    const value = parse(input[key]);
    if (value === undefined) return undefined;
    op[key] = value;
  }
  for (const [key, parse] of Object.entries(spec.optional ?? {})) {
    if (input[key] === undefined) continue;
    const value = parse(input[key]);
    if (value === undefined) return undefined;
    op[key] = value;
  }
  return op as HumanOp;
}
