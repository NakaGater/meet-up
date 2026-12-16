import { describe, expect, it } from 'vitest';
import type { ItemKind } from '../../../../src/core/types.js';
import { buildView } from '../../../../src/core/view.js';
import { makeItem } from '../../fakeBackend.kit.js';
import { layoutBoard, UNASSIGNED_ID } from '../../map/layout.js';
import { allowedParent, containerAt, dropParent, holds, withoutCards } from './parents.js';

const KINDS: ItemKind[] = ['topic', 'issue', 'option', 'pro', 'con', 'fact', 'risk', 'open_question', 'action_item', 'parking', 'note', 'link'];

describe('allowedParent (the contract’s parent rules)', () => {
  const allowed = (kind: ItemKind): string[] => ['', ...KINDS].filter((parent) => allowedParent(kind, parent as ItemKind | ''));
  it('a topic and a link never have a parent', () => {
    expect(allowed('topic')).toEqual([]);
    expect(allowed('link')).toEqual([]);
  });
  it('an issue hangs below a topic or nothing', () => expect(allowed('issue')).toEqual(['', 'topic']));
  it('an option needs an issue', () => expect(allowed('option')).toEqual(['issue']));
  it.each(['pro', 'con'] as ItemKind[])('a %s needs an option or an issue', (kind) => expect(allowed(kind)).toEqual(['issue', 'option']));
  it.each(['fact', 'risk', 'open_question', 'action_item', 'parking', 'note'] as ItemKind[])('a %s hangs below a topic, an issue or nothing', (kind) =>
    expect(allowed(kind)).toEqual(['', 'topic', 'issue']),
  );
});

describe('holds', () => {
  const rect = { x: 10, y: 20, w: 30, h: 40 };
  it('includes the edges', () => {
    expect(holds(rect, { x: 10, y: 20 })).toBe(true);
    expect(holds(rect, { x: 40, y: 60 })).toBe(true);
  });
  it.each([
    [9, 30],
    [41, 30],
    [20, 19],
    [20, 61],
  ])('excludes (%d, %d)', (x, y) => expect(holds(rect, { x, y })).toBe(false));
});

/** Two topics; t1 holds issue q1 with options a (pro p1) and b, and a loose fact f1; t2 holds issue q2 (option c) and a note. */
const items = [
  makeItem({ id: 't1', kind: 'topic', order: 1 }),
  makeItem({ id: 'q1', kind: 'issue', parentId: 't1', order: 2 }),
  makeItem({ id: 'a', kind: 'option', parentId: 'q1', order: 3 }),
  makeItem({ id: 'p1', kind: 'pro', parentId: 'a', order: 4 }),
  makeItem({ id: 'b', kind: 'option', parentId: 'q1', order: 5 }),
  makeItem({ id: 'f1', kind: 'fact', parentId: 't1', order: 6 }),
  makeItem({ id: 't2', kind: 'topic', order: 7 }),
  makeItem({ id: 'q2', kind: 'issue', parentId: 't2', order: 8 }),
  makeItem({ id: 'c', kind: 'option', parentId: 'q2', order: 9 }),
  makeItem({ id: 'n1', kind: 'note', parentId: 't2', order: 10 }),
  makeItem({ id: 'loose', kind: 'risk', order: 11 }),
];
const view = buildView(items);
const layout = layoutBoard(view, () => 80);
const inside = (id: string): { x: number; y: number } => {
  const rect = layout.cards.get(id) ?? layout.issues.find((issue) => issue.id === id) ?? layout.frames.find((frame) => frame.id === id);
  return { x: (rect?.x ?? 0) + 5, y: (rect?.y ?? 0) + 5 };
};
const issueGap = (id: string): { x: number; y: number } => {
  const issue = layout.issues.find((candidate) => candidate.id === id);
  return { x: (issue?.x ?? 0) + (issue?.w ?? 0) - 5, y: (issue?.y ?? 0) + 5 };
};
const topicGap = (id: string): { x: number; y: number } => {
  const frame = layout.frames.find((candidate) => candidate.id === id);
  return { x: (frame?.x ?? 0) + 5, y: (frame?.y ?? 0) + 5 };
};
const item = (id: string) => items.find((candidate) => candidate.id === id) as (typeof items)[number];

describe('containerAt', () => {
  it('is the option card under the point', () => expect(containerAt(view, layout, inside('b'))).toBe('b'));
  it('is the issue when the card under the point is not an option', () => expect(containerAt(view, layout, inside('p1'))).toBe('q1'));
  it('is the issue frame around the point', () => expect(containerAt(view, layout, issueGap('q2'))).toBe('q2'));
  it('is the topic frame outside its issues', () => expect(containerAt(view, layout, topicGap('t2'))).toBe('t2'));
  it('is nothing on the open canvas', () => expect(containerAt(view, layout, { x: -500, y: -500 })).toBe(''));
  it('is nothing in the frame of cards without a topic', () => {
    expect(layout.frames.at(-1)?.id).toBe(UNASSIGNED_ID);
    expect(containerAt(view, layout, topicGap(UNASSIGNED_ID))).toBe('');
  });
});

describe('withoutCards', () => {
  it('drops the given cards and keeps everything else', () => {
    const rest = withoutCards(layout, ['a', 'p1']);
    expect([...rest.cards.keys()]).toEqual([...layout.cards.keys()].filter((id) => id !== 'a' && id !== 'p1'));
    expect(rest.issues).toBe(layout.issues);
    expect(layout.cards.has('a')).toBe(true);
  });
});

describe('dropParent', () => {
  const drop = (id: string, at: { x: number; y: number }) => dropParent(view, withoutCards(layout, [id]), item(id), at);
  it('attaches an argument to the option it is dropped on', () => expect(drop('p1', inside('b'))).toEqual({ parentId: 'b', attach: true }));
  it('keeps the parent when dropped on its own option', () => expect(drop('p1', inside('a'))).toBeUndefined());
  it('keeps the parent when dropped elsewhere inside its own issue or topic', () => {
    expect(drop('p1', issueGap('q1'))).toBeUndefined();
    expect(drop('p1', topicGap('t1'))).toBeUndefined();
  });
  it('moves an argument to another issue', () => expect(drop('p1', issueGap('q2'))).toEqual({ parentId: 'q2', attach: false }));
  it('does not put an argument directly into a topic or onto the open canvas', () => {
    expect(drop('p1', topicGap('t2'))).toBeUndefined();
    expect(drop('p1', { x: -500, y: -500 })).toBeUndefined();
  });
  it('moves an option to another issue, never onto another option', () => {
    expect(drop('a', issueGap('q2'))).toEqual({ parentId: 'q2', attach: false });
    expect(drop('a', inside('c'))).toBeUndefined();
  });
  it('moves a loose card to another topic, into an issue, or out of every frame', () => {
    expect(drop('f1', topicGap('t2'))).toEqual({ parentId: 't2', attach: false });
    expect(drop('f1', issueGap('q1'))).toEqual({ parentId: 'q1', attach: false });
    expect(drop('f1', { x: -500, y: -500 })).toEqual({ parentId: '', attach: false });
  });
  it('does not put a loose card onto an option', () => expect(drop('f1', inside('c'))).toBeUndefined());
  it('keeps a card without a parent as it is on the open canvas', () => expect(drop('loose', { x: -500, y: -500 })).toBeUndefined());
  it('gives a card without a parent the topic it is dropped into', () => expect(drop('loose', topicGap('t1'))).toEqual({ parentId: 't1', attach: false }));
  it('never loops on corrupt data whose parents form a cycle', () => {
    const cyclic = buildView([makeItem({ id: 'x', kind: 'fact', parentId: 'y' }), makeItem({ id: 'y', kind: 'fact', parentId: 'x' }), ...items]);
    expect(dropParent(cyclic, layout, cyclic.byId.get('x') as (typeof items)[number], topicGap('t2'))).toEqual({ parentId: 't2', attach: false });
  });
  it('treats an unknown parent as the end of the chain', () => {
    const orphan = makeItem({ id: 'z', kind: 'fact', parentId: 'gone' });
    expect(dropParent(view, layout, orphan, topicGap('t2'))).toEqual({ parentId: 't2', attach: false });
    expect(dropParent(view, layout, orphan, { x: -500, y: -500 })).toEqual({ parentId: '', attach: false });
  });
});
