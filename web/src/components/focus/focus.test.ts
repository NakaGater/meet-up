import { describe, expect, it } from 'vitest';
import type { BoardItem } from '../../../../src/core/types.js';
import { makeItem, makeSnapshot, T0 } from '../../fakeBackend.kit.js';
import { buildModel, type BoardModel } from '../../model.js';
import { initialState } from '../../state.js';
import { activeTopic, focusIssue, lineage, liveIssue, nudgesWithin, topicOf } from './focus.js';

const at = (minute: number): string => new Date(Date.parse(T0) + minute * 60000).toISOString();
const model = (items: BoardItem[], dismissed: string[] = []): BoardModel =>
  buildModel({ ...initialState('田中', dismissed), phase: 'ready', board: makeSnapshot(items) }, at(1)) as BoardModel;
const topic = (id: string, status: BoardItem['status']): BoardItem => makeItem({ id, kind: 'topic', status });
const issue = (id: string, parentId: string, status: BoardItem['status'], minute: number): BoardItem => makeItem({ id, kind: 'issue', parentId, status, updatedAt: at(minute) });

describe('activeTopic', () => {
  it('is the last topic marked active, if any', () => {
    expect(activeTopic(model([topic('t1', 'active'), topic('t2', 'active'), topic('t3', 'pending')]))?.id).toBe('t2');
    expect(activeTopic(model([topic('t1', 'done')]))).toBeUndefined();
  });
});

describe('lineage / topicOf', () => {
  const m = model([topic('t1', 'active'), issue('i2', 't1', 'diverging', 0), makeItem({ id: 'o3', kind: 'option', parentId: 'i2' }), makeItem({ id: 'n4', kind: 'note' })]);
  it('walks from the card up to its topic', () => {
    expect(lineage(m, 'o3').map((item) => item.id)).toEqual(['o3', 'i2', 't1']);
    expect(lineage(m, 'nope')).toEqual([]);
    expect(topicOf(m, 'o3')?.id).toBe('t1');
    expect(topicOf(m, 't1')?.id).toBe('t1');
    expect(topicOf(m, 'n4')).toBeUndefined();
  });
});

describe('liveIssue', () => {
  it('is the most recently updated undecided issue of the active topic', () => {
    const m = model([
      topic('t1', 'done'),
      topic('t2', 'active'),
      issue('i3', 't1', 'diverging', 9),
      issue('i4', 't2', 'diverging', 2),
      issue('i5', 't2', 'converging', 5),
      issue('i6', 't2', 'tentative', 4),
      issue('i7', 't2', 'decided', 8),
      issue('i8', 't2', 'deferred', 7),
    ]);
    expect(liveIssue(m)?.id).toBe('i5');
  });
  it('prefers the later card when two were updated at the same moment', () => {
    expect(liveIssue(model([topic('t1', 'active'), issue('i2', 't1', 'diverging', 3), issue('i3', 't1', 'diverging', 3)]))?.id).toBe('i3');
  });
  it('falls back to undecided issues elsewhere, then to any issue', () => {
    expect(liveIssue(model([topic('t1', 'active'), topic('t2', 'done'), issue('i3', 't1', 'decided', 9), issue('i4', 't2', 'diverging', 1), issue('i5', '', 'converging', 2)]))?.id).toBe('i5');
    expect(liveIssue(model([topic('t1', 'active'), issue('i2', 't1', 'decided', 5), issue('i3', 't1', 'decided', 9), issue('i4', 't1', 'deferred', 1)]))?.id).toBe('i3');
  });
  it('without an active topic, looks at the issues that belong to no topic first', () => {
    expect(liveIssue(model([topic('t1', 'done'), issue('i2', 't1', 'diverging', 9), issue('i3', '', 'diverging', 1)]))?.id).toBe('i3');
  });
  it('is undefined on a board without issues, and ignores other kinds and deleted issues', () => {
    expect(liveIssue(model([topic('t1', 'active'), makeItem({ id: 'o2', kind: 'option', status: 'open', parentId: 't1' }), { ...issue('i3', 't1', 'diverging', 1), deleted: true }]))).toBeUndefined();
  });
});

describe('focusIssue', () => {
  const items = [topic('t1', 'active'), issue('i2', 't1', 'decided', 1), issue('i3', 't1', 'diverging', 2), makeItem({ id: 'o4', kind: 'option', parentId: 'i3' })];
  it('is the pinned issue while it exists, else the live one', () => {
    expect(focusIssue(model(items), 'i2')?.id).toBe('i2');
    expect(focusIssue(model(items), '')?.id).toBe('i3');
    expect(focusIssue(model(items), 'gone')?.id).toBe('i3');
    expect(focusIssue(model([topic('t1', 'active'), issue('i2', 't1', 'decided', 1), issue('i3', 't1', 'diverging', 2), makeItem({ id: 'o4', kind: 'option', parentId: 'i2' })]), 'o4')?.id).toBe('i3');
  });
});

describe('nudgesWithin', () => {
  const items = [
    topic('t1', 'active'),
    topic('t2', 'done'),
    issue('i3', 't1', 'tentative', 0),
    makeItem({ id: 'f4', kind: 'fact', parentId: 'i3', confidence: 'low' }),
    makeItem({ id: 'f5', kind: 'fact', parentId: 't2', confidence: 'low' }),
    makeItem({ id: 'f6', kind: 'fact', confidence: 'low' }),
  ];
  it('keeps the hints about the topic or anything below it', () => {
    const m = model(items);
    expect(nudgesWithin(m, topicOf(m, 't1')).map((nudge) => nudge.targetId)).toEqual(['i3', 'f4']);
    expect(nudgesWithin(m, topicOf(m, 't2')).map((nudge) => nudge.targetId)).toEqual(['f5']);
  });
  it('keeps every hint when there is no scope, minus the dismissed ones', () => {
    expect(nudgesWithin(model(items), undefined).map((nudge) => nudge.targetId).sort()).toEqual(['f4', 'f5', 'f6', 'i3']);
    expect(nudgesWithin(model(items, ['low_confidence:f6']), undefined)).toHaveLength(3);
  });
});
