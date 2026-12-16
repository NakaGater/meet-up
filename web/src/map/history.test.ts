import { describe, expect, it } from 'vitest';
import type { BoardItem, HumanOp } from '../../../src/core/types.js';
import { c } from './fixture.test.kit.js';
import {
  DEFAULT_HISTORY_LIMIT, UNRESOLVED_VERSION, canRedo, canUndo, createHistory, entryFor, inverseOf, nextRedo, nextUndo, record, settleRedo,
  settleUndo, type History,
} from './history.js';

const card = (extra: Partial<BoardItem> = {}): BoardItem => c('issue', 'a', 't1', { text: 'old', version: 4, ...extra });
const move = (n: number): HumanOp => ({ op: 'move', id: 'a', pos: { x: n, y: n } });
const back = (n: number): HumanOp => ({ op: 'move', id: 'a', pos: { x: -n, y: -n } });
const versions = (map: Record<string, number>) => (id: string): number | undefined => (Object.hasOwn(map, id) ? map[id] : undefined);
const none = versions({});

describe('inverseOf', () => {
  it('reverts an update to the previous values of exactly the changed fields', () => {
    const before = card({ detail: 'd', status: 'converging', chosen: ['o1', 'o2'], plannedMinutes: 15, owner: 'x' });
    expect(inverseOf({ op: 'update', id: 'a', baseVersion: 4, fields: { text: 'new', chosen: 'o3', plannedMinutes: '30', status: 'tentative' } }, before))
      .toEqual({ op: 'update', id: 'a', baseVersion: UNRESOLVED_VERSION, fields: { text: 'old', chosen: 'o1,o2', plannedMinutes: '15', status: 'converging' } });
    expect(inverseOf({ op: 'update', id: 'a', baseVersion: 4, fields: { chosen: 'o3' } }, card()))
      .toEqual({ op: 'update', id: 'a', baseVersion: UNRESOLVED_VERSION, fields: { chosen: '' } });
  });
  it('cannot revert an update without the previous item or without fields', () => {
    expect(inverseOf({ op: 'update', id: 'a', baseVersion: 4, fields: { text: 'new' } }, undefined)).toBeUndefined();
    expect(inverseOf({ op: 'update', id: 'a', baseVersion: 4, fields: {} }, card())).toBeUndefined();
  });
  it('pairs add with delete of the created card', () => {
    expect(inverseOf({ op: 'add', kind: 'note', text: 'x' }, undefined, card({ id: 'i9' }))).toEqual({ op: 'delete', id: 'i9', baseVersion: UNRESOLVED_VERSION });
    expect(inverseOf({ op: 'add', kind: 'note', text: 'x' }, undefined)).toBeUndefined();
  });
  it('pairs delete with restore', () => {
    expect(inverseOf({ op: 'delete', id: 'a', baseVersion: 4 }, card())).toEqual({ op: 'restore', id: 'a', baseVersion: UNRESOLVED_VERSION });
    expect(inverseOf({ op: 'restore', id: 'a', baseVersion: 5 }, undefined)).toEqual({ op: 'delete', id: 'a', baseVersion: UNRESOLVED_VERSION });
  });
  it('moves back to the previous pin, or unpins a card that was in the flow', () => {
    const pos = { x: 3, y: 4 };
    const before = card({ pos });
    const inverse = inverseOf(move(9), before);
    expect(inverse).toEqual({ op: 'move', id: 'a', pos: { x: 3, y: 4 } });
    expect((inverse as { pos: unknown }).pos).not.toBe(pos);
    expect(inverseOf(move(9), card())).toEqual({ op: 'unpin', id: 'a' });
    expect(inverseOf(move(9), undefined)).toBeUndefined();
  });
  it('re-pins after an unpin, and has nothing to revert when the card was not pinned', () => {
    const pos = { x: 3, y: 4 };
    const inverse = inverseOf({ op: 'unpin', id: 'a' }, card({ pos }));
    expect(inverse).toEqual({ op: 'move', id: 'a', pos: { x: 3, y: 4 } });
    expect((inverse as { pos: unknown }).pos).not.toBe(pos);
    expect(inverseOf({ op: 'unpin', id: 'a' }, card())).toBeUndefined();
    expect(inverseOf({ op: 'unpin', id: 'a' }, undefined)).toBeUndefined();
  });
  it('flips a stamp', () => {
    expect(inverseOf({ op: 'react', id: 'a', stamp: 'warn', on: true }, undefined)).toEqual({ op: 'react', id: 'a', stamp: 'warn', on: false });
    expect(inverseOf({ op: 'react', id: 'a', stamp: 'like', on: false }, card())).toEqual({ op: 'react', id: 'a', stamp: 'like', on: true });
  });
  it('treats confirmations and the other one-way ops as not undoable', () => {
    const oneWay: HumanOp[] = [
      { op: 'confirm', id: 'a', baseVersion: 4 }, { op: 'reject', id: 'a', baseVersion: 4 }, { op: 'dismiss_reconsider', id: 'a', baseVersion: 4 },
      { op: 'unlock', id: 'a', baseVersion: 4, fields: ['text'] }, { op: 'set_summary', summary: 's' }, { op: 'unlock_summary' },
    ];
    for (const op of oneWay) {
      expect(inverseOf(op, card(), card())).toBeUndefined();
      expect(entryFor(op, card(), card())).toBeUndefined();
    }
  });
});

describe('entryFor', () => {
  it('pairs the op itself with its inverse', () => {
    expect(entryFor(move(9), card())).toEqual({ redo: move(9), undo: { op: 'unpin', id: 'a' } });
    const del: HumanOp = { op: 'delete', id: 'a', baseVersion: 4 };
    expect(entryFor(del, card())).toEqual({ redo: del, undo: { op: 'restore', id: 'a', baseVersion: UNRESOLVED_VERSION } });
  });
  it('redoes an add by restoring the same card', () => {
    expect(entryFor({ op: 'add', kind: 'note', text: 'x' }, undefined, card({ id: 'i9' }))).toEqual({
      redo: { op: 'restore', id: 'i9', baseVersion: UNRESOLVED_VERSION },
      undo: { op: 'delete', id: 'i9', baseVersion: UNRESOLVED_VERSION },
    });
  });
});

describe('history stack', () => {
  const filled = (n: number, limit?: number): History => {
    let h = createHistory(limit);
    for (let i = 1; i <= n; i++) h = record(h, move(i), back(i));
    return h;
  };

  it('starts empty with the default depth', () => {
    const h = createHistory();
    expect(DEFAULT_HISTORY_LIMIT).toBe(100);
    expect(h).toEqual({ past: [], future: [], limit: 100 });
    expect(canUndo(h)).toBe(false);
    expect(canRedo(h)).toBe(false);
    expect(nextUndo(h, none)).toBeUndefined();
    expect(nextRedo(h, none)).toBeUndefined();
    expect(settleUndo(h, true)).toBe(h);
    expect(settleRedo(h, true)).toBe(h);
  });

  it('undoes the latest operation first and makes it redoable', () => {
    let h = filled(2);
    expect(canUndo(h)).toBe(true);
    expect(canRedo(h)).toBe(false);
    expect(nextUndo(h, none)).toEqual(back(2));
    h = settleUndo(h, true);
    expect(nextUndo(h, none)).toEqual(back(1));
    expect(canRedo(h)).toBe(true);
    expect(nextRedo(h, none)).toEqual(move(2));
    h = settleUndo(h, true);
    expect(canUndo(h)).toBe(false);
    expect(nextRedo(h, none)).toEqual(move(1));
    h = settleRedo(h, true);
    expect(nextRedo(h, none)).toEqual(move(2));
    expect(nextUndo(h, none)).toEqual(back(1));
    h = settleRedo(h, true);
    expect(canRedo(h)).toBe(false);
    expect(nextUndo(h, none)).toEqual(back(2));
    expect(h.limit).toBe(100);
  });

  it('does not mutate the history it is given', () => {
    const h = filled(2);
    const copy = structuredClone(h);
    settleUndo(h, true);
    settleUndo(h, false);
    record(h, move(3), back(3));
    const undone = settleUndo(h, true), undoneCopy = structuredClone(undone);
    settleRedo(undone, true);
    settleRedo(undone, false);
    expect(h).toEqual(copy);
    expect(undone).toEqual(undoneCopy);
  });

  it('clears the redo stack when a new operation is recorded', () => {
    let h = settleUndo(filled(2), true);
    h = record(h, move(7), back(7));
    expect(canRedo(h)).toBe(false);
    expect(nextUndo(h, none)).toEqual(back(7));
    expect(h.past).toHaveLength(2);
  });

  it('keeps only the newest operations within its depth', () => {
    const h = filled(5, 3);
    expect(h.limit).toBe(3);
    expect(h.past.map((e) => e.undo)).toEqual([back(3), back(4), back(5)]);
    expect(filled(3, 3).past).toHaveLength(3);
    expect(filled(2, 3).past).toHaveLength(2);
    expect(record(h, move(6), back(6)).limit).toBe(3);
    expect(filled(150).past).toHaveLength(DEFAULT_HISTORY_LIMIT);
  });

  it('drops an undo that failed on execution', () => {
    let h = settleUndo(filled(2), false);
    expect(canRedo(h)).toBe(false);
    expect(nextUndo(h, none)).toEqual(back(1));
    h = settleUndo(h, true);
    expect(h.future.map((e) => e.redo)).toEqual([move(1)]);
    expect(settleUndo(settleUndo(settleUndo(filled(3), true), false), true).future.map((e) => e.redo)).toEqual([move(3), move(1)]);
  });

  it('drops a redo that failed on execution', () => {
    let h = settleUndo(settleUndo(filled(2), true), true);
    h = settleRedo(h, false);
    expect(canUndo(h)).toBe(false);
    expect(nextRedo(h, none)).toEqual(move(2));
    h = settleRedo(h, true);
    expect(h.past.map((e) => e.undo)).toEqual([back(2)]);
    expect(canRedo(h)).toBe(false);
  });

  it('fills in the version current at execution time for versioned ops', () => {
    const entry = entryFor({ op: 'update', id: 'a', baseVersion: 4, fields: { text: 'new' } }, card());
    let h = record(createHistory(), entry?.redo as HumanOp, entry?.undo as HumanOp);
    expect(nextUndo(h, versions({ a: 9 }))).toEqual({ op: 'update', id: 'a', baseVersion: 9, fields: { text: 'old' } });
    expect(h.past[0]?.undo).toMatchObject({ baseVersion: UNRESOLVED_VERSION });
    h = settleUndo(h, true);
    expect(nextRedo(h, versions({ a: 10 }))).toEqual({ op: 'update', id: 'a', baseVersion: 10, fields: { text: 'new' } });
    expect(nextRedo(h, versions({ a: 0 }))).toMatchObject({ baseVersion: 0 });
  });

  it('has no op to send when the target of a versioned op is gone', () => {
    let h = record(createHistory(), { op: 'delete', id: 'a', baseVersion: 4 }, { op: 'restore', id: 'a', baseVersion: UNRESOLVED_VERSION });
    expect(nextUndo(h, versions({ b: 1 }))).toBeUndefined();
    expect(canUndo(h)).toBe(true);
    h = settleUndo(h, false);
    expect(h).toEqual(createHistory());
  });
});
