import { describe, expect, it } from 'vitest';
import { card } from './fixture.test.helper.js';
import { foldEvents, timeline } from './replay.js';
import type { BoardEvent, BoardItem } from './types.js';

const event = (revision: number, items: BoardItem[], meeting?: BoardEvent['meeting'], by = 'AI'): BoardEvent => ({
  revision,
  at: `T${revision}`,
  by,
  items,
  ...(meeting ? { meeting } : {}),
});
const issue = (id: string, status: BoardItem['status'], over: Partial<BoardItem> = {}) => card({ id, kind: 'issue', status, text: `q-${id}`, ...over });

describe('foldEvents', () => {
  const events = [
    event(1, [card({ id: 'i2', text: 'b' }), card({ id: 'i1', text: 'a' })], { title: '定例', summary: 's1' }),
    event(2, [card({ id: 'i1', text: 'a2', version: 2 })]),
    event(3, [card({ id: 'i3', text: 'c' }), card({ id: 'i2', text: 'b', deleted: true, version: 2 })], { summary: 's3', nextUp: 'n' }),
  ];

  it('is empty without events', () => {
    expect(foldEvents([])).toEqual({ items: [], meeting: {} });
  });

  it('replays every event onto an empty board, in board order', () => {
    expect(foldEvents(events)).toEqual({
      items: [card({ id: 'i1', text: 'a2', version: 2 }), card({ id: 'i2', text: 'b', deleted: true, version: 2 }), card({ id: 'i3', text: 'c' })],
      meeting: { title: '定例', summary: 's3', nextUp: 'n', revision: 3 },
    });
  });

  it('stops after the requested revision (inclusive)', () => {
    expect(foldEvents(events, 2)).toEqual({ items: [card({ id: 'i1', text: 'a2', version: 2 }), card({ id: 'i2', text: 'b' })], meeting: { title: '定例', summary: 's1', revision: 2 } });
    expect(foldEvents(events, 1).meeting).toEqual({ title: '定例', summary: 's1', revision: 1 });
    expect(foldEvents(events, 0)).toEqual({ items: [], meeting: {} });
  });

  it('applies events by revision whatever their order, without reordering the input', () => {
    const shuffled = [events[2]!, events[0]!, events[1]!];
    expect(foldEvents(shuffled)).toEqual(foldEvents(events));
    expect(foldEvents(shuffled, 2)).toEqual(foldEvents(events, 2));
    expect(shuffled.map((e) => e.revision)).toEqual([3, 1, 2]);
  });

  it('lets the revision of the event win over a revision inside its meeting fields', () => {
    expect(foldEvents([event(4, [], { revision: 99 })]).meeting).toEqual({ revision: 4 });
  });
});

describe('timeline', () => {
  it('is empty without events', () => {
    expect(timeline([])).toEqual([]);
  });

  it('marks tentative decisions, confirmations, reversals and topic changes', () => {
    const events = [
      event(1, [card({ id: 'i1', kind: 'topic', status: 'active', text: '議題1' }), issue('i2', 'diverging'), card({ id: 'i9', kind: 'fact' })]),
      event(2, [issue('i2', 'tentative')]),
      event(3, [issue('i2', 'tentative', { detail: 'edited' })]),
      event(4, [issue('i2', 'decided', { text: 'q-final' })], undefined, 'Aki'),
      event(5, [issue('i2', 'converging')], undefined, 'Bo'),
      event(6, [issue('i2', 'deferred'), card({ id: 'i1', kind: 'topic', status: 'done', text: '議題1' }), card({ id: 'i3', kind: 'topic', status: 'active', text: '議題2' })]),
      event(7, [issue('i2', 'tentative'), card({ id: 'i3', kind: 'topic', status: 'active', text: '議題2 改' })]),
      event(8, [issue('i2', 'tentative', { deleted: true })]),
      event(9, [issue('i2', 'tentative', { deleted: true, version: 9 }), issue('i4', 'decided', { deleted: true })]),
      event(10, [issue('i2', 'tentative'), card({ id: 'i3', kind: 'topic', status: 'active', text: '議題2', deleted: true })]),
      event(11, [card({ id: 'i3', kind: 'topic', status: 'active', text: '議題2' })]),
      event(12, [issue('i5', 'decided')]),
    ];
    expect(timeline(events)).toEqual([
      { at: 'T1', revision: 1, kind: 'topic', itemId: 'i1', text: '議題1', by: 'AI' },
      { at: 'T2', revision: 2, kind: 'tentative', itemId: 'i2', text: 'q-i2', by: 'AI' },
      { at: 'T4', revision: 4, kind: 'decided', itemId: 'i2', text: 'q-final', by: 'Aki' },
      { at: 'T5', revision: 5, kind: 'reverted', itemId: 'i2', text: 'q-i2', by: 'Bo' },
      { at: 'T6', revision: 6, kind: 'topic', itemId: 'i3', text: '議題2', by: 'AI' },
      { at: 'T7', revision: 7, kind: 'tentative', itemId: 'i2', text: 'q-i2', by: 'AI' },
      { at: 'T8', revision: 8, kind: 'reverted', itemId: 'i2', text: 'q-i2', by: 'AI' },
      { at: 'T10', revision: 10, kind: 'tentative', itemId: 'i2', text: 'q-i2', by: 'AI' },
      { at: 'T11', revision: 11, kind: 'topic', itemId: 'i3', text: '議題2', by: 'AI' },
      { at: 'T12', revision: 12, kind: 'decided', itemId: 'i5', text: 'q-i5', by: 'AI' },
    ]);
  });

  it('reads events by revision whatever their order', () => {
    const events = [event(2, [issue('i1', 'decided')]), event(1, [issue('i1', 'tentative')])];
    expect(timeline(events).map((t) => [t.revision, t.kind])).toEqual([
      [1, 'tentative'],
      [2, 'decided'],
    ]);
    expect(events.map((e) => e.revision)).toEqual([2, 1]);
  });

  it('compares each item with its own previous state within one event too', () => {
    const events = [event(1, [issue('i1', 'tentative'), issue('i2', 'diverging'), issue('i1', 'decided')])];
    expect(timeline(events).map((t) => [t.itemId, t.kind])).toEqual([
      ['i1', 'tentative'],
      ['i1', 'decided'],
    ]);
  });
});

describe('second audit: purged items and a partial log', () => {
  it('drops purged items from the folded board, after the items of that event were applied', () => {
    const events: BoardEvent[] = [
      event(1, [card({ id: 'i1' }), card({ id: 'i2' }), card({ id: 'i3' })]),
      { ...event(4, [card({ id: 'i2', deleted: true, version: 2 }), card({ id: 'i4' })]), removed: ['i1', 'i2', 'i99'] },
      event(7, [card({ id: 'i5' })]),
    ];
    expect(foldEvents(events).items.map((i) => i.id)).toEqual(['i3', 'i4', 'i5']);
    expect(foldEvents(events, 3).items.map((i) => i.id)).toEqual(['i1', 'i2', 'i3']);
    expect(foldEvents(events, 4).items.map((i) => i.id)).toEqual(['i3', 'i4']);
    expect(foldEvents(events).meeting).toEqual({ revision: 7 });
  });

  it('brings a purged id back only if a later event stores it again', () => {
    const events: BoardEvent[] = [event(1, [card({ id: 'i1' })]), { ...event(2, []), removed: ['i1'] }, event(3, [card({ id: 'i1', text: 'again' })])];
    expect(foldEvents(events, 2).items).toEqual([]);
    expect(foldEvents(events).items.map((i) => i.text)).toEqual(['again']);
  });

  it('forgets purged items in the timeline without a tick', () => {
    const events: BoardEvent[] = [
      event(1, [issue('i1', 'decided')]),
      { ...event(2, []), removed: ['i1'] },
      event(3, [issue('i1', 'decided')]),
      event(4, [issue('i1', 'decided', { version: 2 })]),
    ];
    expect(timeline(events).map((t) => [t.revision, t.kind])).toEqual([
      [1, 'decided'],
      [3, 'decided'],
    ]);
  });
});
