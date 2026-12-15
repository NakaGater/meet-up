/**
 * Board state transitions (pure, immutable). Two writers exist:
 *  - the AI summarizer (`applyAiResult`): tolerant, never throws, never overwrites human edits;
 *  - humans (`applyHumanOp`): authoritative, optimistic-locked per item via `baseVersion`.
 *
 * Decisions taken where the design brief is silent or ambiguous:
 *  - All string values are trimmed, then truncated (text MAX_TEXT, detail MAX_DETAIL, owner/due MAX_SHORT).
 *  - Topics cannot be nested: a `topicId` is valid only on non-topic items and only when it names an
 *    existing, non-deleted topic (or is '' = detached). This subsumes the "not self" rule.
 *  - On add (AI and human) an unresolvable `topicId` becomes ''; a status of ''/absent means "default for
 *    the kind"; any other status that is invalid for the kind rejects the add ('invalid').
 *  - AI add that is a duplicate still binds its `ref` to the existing item, so later ops in the batch can
 *    attach children to the already existing topic.
 *  - Batch `ref`s are resolved for `topicId` values only (add and update), and win over real ids.
 *  - AI ops beyond MAX_AI_OPS are ignored silently (not reported in `skipped`).
 *  - AI skip reasons: 'invalid' | 'duplicate' | 'not_found' | 'locked' | 'noop'.
 *  - AI update: an invalid value only drops that field; human update: any invalid value rejects the whole
 *    op with 'invalid' (a person deserves explicit feedback and atomic edits).
 *  - Human ops on an item check, in order: existence ('not_found'), `baseVersion` ('conflict' + `current`,
 *    also for tombstones so the client learns about the deletion), then op-specific rules: update / delete /
 *    unlock of a tombstone -> 'not_found'; restore of a live item -> 'noop'.
 *  - Deleting a topic leaves its children's `topicId` untouched (restore brings the grouping back).
 *  - `summaryChanged` is true when the summary text OR its lock flag changed (both are client-visible).
 *    set_summary with the identical text on an already locked summary is 'noop'; unlock_summary on an
 *    unlocked summary is 'noop'.
 *  - `changed` lists items in board order. `lockedFields` is kept in canonical field order.
 *  - A blank editor name is stored as 'anonymous'; editor names are truncated to MAX_SHORT.
 */
import type { AiResult, ApplyOutcome, BoardItem, EditableField, HumanOp, ItemKind, ItemStatus } from './types.js';

export interface BoardState {
  items: BoardItem[];
  itemCounter: number;
  summary: string;
  summaryLocked: boolean;
}

export interface ApplyCtx {
  now: string;
  editor: string;
}

export const MAX_AI_OPS = 40;
export const MAX_TEXT = 500;
export const MAX_DETAIL = 2000;
/** Limit for owner / due / editor name. */
export const MAX_SHORT = 100;

const STATUSES: Record<ItemKind, readonly string[]> = {
  topic: ['pending', 'active', 'done'],
  decision: ['decided'],
  open_question: ['open', 'resolved'],
  action_item: ['todo', 'done'],
};

const DEFAULT_STATUS: Record<ItemKind, ItemStatus> = {
  topic: 'active',
  decision: 'decided',
  open_question: 'open',
  action_item: 'todo',
};

const FIELDS: readonly EditableField[] = ['text', 'detail', 'status', 'owner', 'due', 'topicId'];
const OPTIONAL_TEXT_FIELDS = ['detail', 'owner', 'due', 'topicId'] as const;

type Bag = Record<string, unknown>;
type Fields = Partial<Record<EditableField, string>>;
type Refs = ReadonlyMap<string, string>;
type Outcome = ApplyOutcome | { ok: true; summary: true };
type FailReason = Extract<ApplyOutcome, { ok: false }>['reason'];

export interface AiApplyResult {
  state: BoardState;
  changed: BoardItem[];
  summaryChanged: boolean;
  skipped: Array<{ index: number; reason: string }>;
}

export interface HumanApplyResult {
  state: BoardState;
  outcome: Outcome;
  changed: BoardItem[];
  summaryChanged: boolean;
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

/** True when `status` belongs to the vocabulary of `kind` (false for an unknown kind). */
export function isValidStatus(kind: ItemKind, status: string): boolean {
  return isKind(kind) && STATUSES[kind].includes(status);
}

/** Key used for AI duplicate detection: NFKC, lowercase, all whitespace removed. */
function normalize(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s/g, '');
}

/** Trimmed, truncated and validated value for `field` of an item of `kind`; undefined when invalid. */
function clean(items: readonly BoardItem[], kind: ItemKind, field: EditableField, raw: unknown, refs: Refs): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  switch (field) {
    case 'text':
      return value === '' ? undefined : value.slice(0, MAX_TEXT);
    case 'detail':
      return value.slice(0, MAX_DETAIL);
    case 'status':
      return isValidStatus(kind, value) ? value : undefined;
    case 'topicId': {
      const id = refs.get(value) ?? value;
      if (id === '') return '';
      const attachable = kind !== 'topic' && items.some((i) => i.id === id && i.kind === 'topic' && !i.deleted);
      return attachable ? id : undefined;
    }
    default:
      return value.slice(0, MAX_SHORT);
  }
}

/** Validated field values of an add op ('' = not provided); undefined when the op is invalid. */
function draft(items: readonly BoardItem[], op: Bag, refs: Refs): (Record<EditableField, string> & { kind: ItemKind }) | undefined {
  const kind = op.kind;
  if (!isKind(kind)) return undefined;
  const text = clean(items, kind, 'text', op.text, refs);
  const status = op.status ? clean(items, kind, 'status', op.status, refs) : '';
  if (text === undefined || status === undefined) return undefined;
  const optional = (field: EditableField): string => clean(items, kind, field, op[field], refs) ?? '';
  return { kind, text, status, detail: optional('detail'), owner: optional('owner'), due: optional('due'), topicId: optional('topicId') };
}

function newItem(
  counter: number,
  values: Record<EditableField, string> & { kind: ItemKind },
  origin: BoardItem['origin'],
  lockedFields: EditableField[],
  by: string,
  now: string,
): BoardItem {
  const order = counter + 1;
  return {
    id: `i${order}`,
    kind: values.kind,
    text: values.text,
    detail: values.detail,
    status: (values.status || DEFAULT_STATUS[values.kind]) as ItemStatus,
    owner: values.owner,
    due: values.due,
    topicId: values.topicId,
    origin,
    lockedFields,
    deleted: false,
    version: 1,
    updatedAt: now,
    updatedBy: by,
    order,
  };
}

/** New version of `item` with `patch` applied. */
function touch(item: BoardItem, patch: Partial<BoardItem>, by: string, now: string): BoardItem {
  return { ...item, ...patch, version: item.version + 1, updatedAt: now, updatedBy: by };
}

function replace(items: readonly BoardItem[], next: BoardItem): BoardItem[] {
  return items.map((i) => (i.id === next.id ? next : i));
}

/** Compares requested field values with the item. With `respectLocks`, human-locked fields are not touched. */
function diffFields(
  items: readonly BoardItem[],
  item: BoardItem,
  fields: Bag,
  refs: Refs,
  respectLocks: boolean,
): { patch: Fields; locked: boolean; invalid: boolean } {
  const patch: Fields = {};
  let locked = false;
  let invalid = false;
  for (const field of FIELDS) {
    const raw = fields[field];
    if (raw === undefined) continue;
    if (respectLocks && item.lockedFields.includes(field)) {
      locked = true;
      continue;
    }
    const value = clean(items, item.kind, field, raw, refs);
    if (value === undefined) invalid = true;
    else if (value !== item[field]) patch[field] = value;
  }
  return { patch, locked, invalid };
}

interface Working {
  items: BoardItem[];
  itemCounter: number;
}

/** Applies one AI op. Returns the next board plus the id of the changed item, or the skip reason. */
function applyAiOp(board: Working, op: unknown, refs: Map<string, string>, now: string): (Working & { id: string }) | string {
  if (!isBag(op)) return 'invalid';
  const { items, itemCounter } = board;

  if (op.op === 'add') {
    const values = draft(items, op, refs);
    if (!values) return 'invalid';
    const key = normalize(values.text);
    const twin = items.find((i) => i.kind === values.kind && normalize(i.text) === key);
    const item = twin ?? newItem(itemCounter, values, 'ai', [], 'AI', now);
    if (op.ref) refs.set(String(op.ref), item.id);
    if (twin) return 'duplicate';
    return { items: [...items, item], itemCounter: item.order, id: item.id };
  }

  const item = items.find((i) => i.id === op.id && !i.deleted);

  if (op.op === 'update') {
    if (!item) return 'not_found';
    const { patch, locked } = diffFields(items, item, isBag(op.fields) ? op.fields : {}, refs, true);
    if (Object.keys(patch).length === 0) return locked ? 'locked' : 'noop';
    return { items: replace(items, touch(item, patch as Partial<BoardItem>, 'AI', now)), itemCounter, id: item.id };
  }

  if (op.op === 'remove') {
    if (!item) return 'not_found';
    if (item.origin === 'human' || item.lockedFields.length > 0) return 'locked';
    return { items: replace(items, touch(item, { deleted: true }, 'AI', now)), itemCounter, id: item.id };
  }

  return 'invalid';
}

/**
 * Applies a summarizer result. Never throws, whatever the shape of `result`.
 * Skipped ops are reported with their index in `result.ops`.
 */
export function applyAiResult(state: BoardState, result: AiResult, ctx: { now: string }): AiApplyResult {
  const input: Bag = isBag(result) ? (result as unknown as Bag) : {};
  const ops: unknown[] = Array.isArray(input.ops) ? input.ops.slice(0, MAX_AI_OPS) : [];
  const refs = new Map<string, string>();
  const changedIds = new Set<string>();
  const skipped: AiApplyResult['skipped'] = [];
  let board: Working = { items: state.items, itemCounter: state.itemCounter };

  ops.forEach((op, index) => {
    const next = applyAiOp(board, op, refs, ctx.now);
    if (typeof next === 'string') {
      skipped.push({ index, reason: next });
    } else {
      board = { items: next.items, itemCounter: next.itemCounter };
      changedIds.add(next.id);
    }
  });

  const summary = typeof input.summary === 'string' ? input.summary.trim().slice(0, MAX_DETAIL) : '';
  const summaryChanged = !state.summaryLocked && summary !== '' && summary !== state.summary;

  return {
    state: { ...state, ...board, summary: summaryChanged ? summary : state.summary },
    changed: board.items.filter((i) => changedIds.has(i.id)),
    summaryChanged,
    skipped,
  };
}

function fail(state: BoardState, reason: FailReason, extra: { current?: BoardItem } = {}): HumanApplyResult {
  return { state, outcome: { ok: false, reason, ...extra }, changed: [], summaryChanged: false };
}

function stored(state: BoardState, items: BoardItem[], item: BoardItem): HumanApplyResult {
  return { state: { ...state, items, itemCounter: Math.max(state.itemCounter, item.order) }, outcome: { ok: true, item }, changed: [item], summaryChanged: false };
}

function summarySet(state: BoardState, patch: Partial<BoardState>): HumanApplyResult {
  return { state: { ...state, ...patch }, outcome: { ok: true, summary: true }, changed: [], summaryChanged: true };
}

/** Applies one human edit. `ctx.editor` becomes `updatedBy` of the touched item. */
export function applyHumanOp(state: BoardState, op: HumanOp, ctx: ApplyCtx): HumanApplyResult {
  const { items } = state;
  const by = ctx.editor.trim().slice(0, MAX_SHORT) || 'anonymous';

  if (op.op === 'add') {
    const values = draft(items, op as Bag, NO_REFS);
    if (!values) return fail(state, 'invalid');
    const lockedFields = FIELDS.filter((field) => values[field] !== '');
    const item = newItem(state.itemCounter, values, 'human', lockedFields, by, ctx.now);
    return stored(state, [...items, item], item);
  }

  if (op.op === 'set_summary') {
    const summary = op.summary.trim().slice(0, MAX_DETAIL);
    if (summary === '') return fail(state, 'invalid');
    if (summary === state.summary && state.summaryLocked) return fail(state, 'noop');
    return summarySet(state, { summary, summaryLocked: true });
  }

  if (op.op === 'unlock_summary') {
    return state.summaryLocked ? summarySet(state, { summaryLocked: false }) : fail(state, 'noop');
  }

  const item = items.find((i) => i.id === op.id);
  if (!item) return fail(state, 'not_found');
  if (item.version !== op.baseVersion) return fail(state, 'conflict', { current: item });
  const store = (patch: Partial<BoardItem>): HumanApplyResult => {
    const next = touch(item, patch, by, ctx.now);
    return stored(state, replace(items, next), next);
  };

  if (op.op === 'restore') return item.deleted ? store({ deleted: false }) : fail(state, 'noop');
  if (item.deleted) return fail(state, 'not_found');
  if (op.op === 'delete') return store({ deleted: true });

  if (op.op === 'unlock') {
    const lockedFields = item.lockedFields.filter((field) => !op.fields.includes(field));
    return lockedFields.length === item.lockedFields.length ? fail(state, 'noop') : store({ lockedFields });
  }

  const { patch, invalid } = diffFields(items, item, op.fields, NO_REFS, false);
  if (invalid) return fail(state, 'invalid');
  if (Object.keys(patch).length === 0) return fail(state, 'noop');
  const lockedFields = FIELDS.filter((field) => item.lockedFields.includes(field) || field in patch);
  return store({ ...(patch as Partial<BoardItem>), lockedFields });
}

function validateAdd(input: Bag): HumanOp | undefined {
  const { kind, text, status } = input;
  if (!isKind(kind) || typeof text !== 'string') return undefined;
  if (status !== undefined && !isValidStatus(kind, status as string)) return undefined;
  const op: Extract<HumanOp, { op: 'add' }> = { op: 'add', kind, text };
  if (status !== undefined) op.status = status as ItemStatus;
  for (const field of OPTIONAL_TEXT_FIELDS) {
    const value = input[field];
    if (value === undefined) continue;
    if (typeof value !== 'string') return undefined;
    op[field] = value;
  }
  return op;
}

/**
 * Structural validation of untrusted JSON. Returns a clean op holding only known properties, or
 * undefined. Semantic checks (empty text, unknown ids, lengths) are left to `applyHumanOp`.
 * An add status must already be valid for the kind; update `fields` may only hold editable fields
 * with string values; `baseVersion` must be an integer.
 */
export function validateHumanOp(input: unknown): HumanOp | undefined {
  if (!isBag(input)) return undefined;
  if (input.op === 'add') return validateAdd(input);
  if (input.op === 'set_summary') {
    return typeof input.summary === 'string' ? { op: 'set_summary', summary: input.summary } : undefined;
  }
  if (input.op === 'unlock_summary') return { op: 'unlock_summary' };

  const { id, baseVersion, fields } = input;
  if (typeof id !== 'string' || !Number.isInteger(baseVersion)) return undefined;
  const target = { id, baseVersion: baseVersion as number };
  if (input.op === 'delete') return { op: 'delete', ...target };
  if (input.op === 'restore') return { op: 'restore', ...target };
  if (input.op === 'unlock') {
    return Array.isArray(fields) && fields.every(isField) ? { op: 'unlock', ...target, fields: [...fields] } : undefined;
  }
  if (input.op === 'update' && isBag(fields)) {
    const valid = Object.entries(fields).every(([key, value]) => isField(key) && typeof value === 'string');
    return valid ? { op: 'update', ...target, fields: { ...fields } as Fields } : undefined;
  }
  return undefined;
}
