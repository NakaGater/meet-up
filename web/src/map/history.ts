/**
 * Undo/redo of the user's own operations (pure). Every entry is a pair of HumanOps: the op that re-applies the
 * change and the op that reverts it. Ops that carry a `baseVersion` are stored without a meaningful one; the
 * then-current version is filled in when the op is about to be sent (`nextUndo` / `nextRedo`).
 */
import type { BoardItem, EditableField, FieldChanges, HumanOp } from '../../../src/core/types.js';

export interface HistoryEntry { redo: HumanOp; undo: HumanOp }
export interface History {
  /** Oldest first; the last entry is undone next. */
  readonly past: readonly HistoryEntry[];
  /** The last entry is redone next. */
  readonly future: readonly HistoryEntry[];
  readonly limit: number;
}
/** Current version of an item, or undefined when the item is not on the board. */
export type VersionResolver = (id: string) => number | undefined;

export const DEFAULT_HISTORY_LIMIT = 100;
/** Placeholder stored in `baseVersion` until the op is resolved for execution. */
export const UNRESOLVED_VERSION = 0;

export function createHistory(limit: number = DEFAULT_HISTORY_LIMIT): History {
  return { past: [], future: [], limit };
}

export function canUndo(history: History): boolean { return history.past.length > 0; }
export function canRedo(history: History): boolean { return history.future.length > 0; }

/** Wire form of a field's current value (as `update` expects it). */
function fieldValue(item: BoardItem, field: EditableField): string {
  const value = item[field];
  return Array.isArray(value) ? value.join(',') : String(value);
}

/**
 * The op that reverts `op`, given the item as it was `before` the op (and, for `add`, the item it created).
 * undefined = not undoable: confirm / reject / unlock / dismiss_reconsider / summary ops, an op whose previous
 * state is unknown, or one that changed nothing.
 */
export function inverseOf(op: HumanOp, before: BoardItem | undefined, created?: BoardItem): HumanOp | undefined {
  switch (op.op) {
    case 'add':
      return created && { op: 'delete', id: created.id, baseVersion: UNRESOLVED_VERSION };
    case 'delete':
      return { op: 'restore', id: op.id, baseVersion: UNRESOLVED_VERSION };
    case 'restore':
      return { op: 'delete', id: op.id, baseVersion: UNRESOLVED_VERSION };
    case 'react':
      return { op: 'react', id: op.id, stamp: op.stamp, on: !op.on };
    case 'update': {
      if (!before) return undefined;
      const fields: FieldChanges = {};
      for (const field of Object.keys(op.fields) as EditableField[]) fields[field] = fieldValue(before, field);
      return Object.keys(fields).length > 0 ? { op: 'update', id: op.id, baseVersion: UNRESOLVED_VERSION, fields } : undefined;
    }
    case 'move':
      if (!before) return undefined;
      return before.pos ? { op: 'move', id: op.id, pos: { x: before.pos.x, y: before.pos.y } } : { op: 'unpin', id: op.id };
    case 'unpin':
      return before?.pos ? { op: 'move', id: op.id, pos: { x: before.pos.x, y: before.pos.y } } : undefined;
    default:
      return undefined;
  }
}

/**
 * History entry for an executed op, or undefined when it is not undoable. Redoing an `add` restores the same
 * card (re-adding would create a second one under a new id).
 */
export function entryFor(op: HumanOp, before: BoardItem | undefined, created?: BoardItem): HistoryEntry | undefined {
  const undo = inverseOf(op, before, created);
  if (!undo) return undefined;
  // the inverse of the inverse of an add (a delete) is exactly that restore
  return { redo: op.op === 'add' ? (inverseOf(undo, undefined) as HumanOp) : op, undo };
}

/** Records a new user operation: bounded depth (oldest dropped), and the redo stack is cleared. */
export function record(history: History, doOp: HumanOp, inverse: HumanOp): History {
  const past = [...history.past, { redo: doOp, undo: inverse }];
  return { past: past.slice(Math.max(past.length - history.limit, 0)), future: [], limit: history.limit };
}

/** Fills in the current version; undefined when the op needs one and the item is gone. */
function resolve(op: HumanOp | undefined, versionOf: VersionResolver): HumanOp | undefined {
  if (!op || !('baseVersion' in op)) return op;
  const version = versionOf(op.id);
  return version === undefined ? undefined : { ...op, baseVersion: version };
}

/**
 * The op to send for the next undo, with its `baseVersion` resolved. undefined when there is nothing to undo or
 * the target item no longer exists — in the latter case settle with `ok = false` to drop the entry.
 */
export function nextUndo(history: History, versionOf: VersionResolver): HumanOp | undefined {
  return resolve(history.past.at(-1)?.undo, versionOf);
}

export function nextRedo(history: History, versionOf: VersionResolver): HumanOp | undefined {
  return resolve(history.future.at(-1)?.redo, versionOf);
}

/** After the undo op was executed: on success the entry becomes redoable, on failure it is dropped. */
export function settleUndo(history: History, ok: boolean): History {
  const entry = history.past.at(-1);
  if (!entry) return history;
  return { past: history.past.slice(0, -1), future: ok ? [...history.future, entry] : history.future, limit: history.limit };
}

/** After the redo op was executed: on success the entry is undoable again, on failure it is dropped. */
export function settleRedo(history: History, ok: boolean): History {
  const entry = history.future.at(-1);
  if (!entry) return history;
  return { past: ok ? [...history.past, entry] : history.past, future: history.future.slice(0, -1), limit: history.limit };
}
