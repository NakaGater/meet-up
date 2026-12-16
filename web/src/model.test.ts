import { describe, expect, it } from 'vitest';
import type { BoardItem } from '../../src/core/types.js';
import { makeEvent, makeItem, makeSnapshot } from './fakeBackend.kit.js';
import { buildModel, decisionText, hueOf, initialOf, optionLetter, standing, viewOf, visibleCards, type BoardModel } from './model.js';
import { initialState, reduce, type Action, type AppState } from './state.js';

const NOW = '2026-12-15T00:30:00.000Z';
const state = (items: BoardItem[], actions: Action[] = [], meeting = {}): AppState =>
  actions.reduce(reduce, reduce(initialState('田中', []), { type: 'snapshot', snapshot: makeSnapshot(items, meeting) }));
const model = (items: BoardItem[], actions: Action[] = []): BoardModel => buildModel(state(items, actions), NOW) as BoardModel;

const board = (): BoardItem[] => [
  makeItem({ id: 't1', kind: 'topic', order: 1 }),
  makeItem({ id: 't2', kind: 'topic', order: 2 }),
  makeItem({ id: 'i3', kind: 'issue', parentId: 't2', status: 'decided', chosen: ['o6'], detail: '直接の決定', order: 3 }),
  makeItem({ id: 'i4', kind: 'issue', parentId: 't1', status: 'tentative', chosen: ['o7', 'o8'], order: 4 }),
  makeItem({ id: 'i5', kind: 'issue', status: 'diverging', order: 5 }),
  makeItem({ id: 'o6', kind: 'option', parentId: 'i3', text: '案A', order: 6 }),
  makeItem({ id: 'o7', kind: 'option', parentId: 'i4', text: '案B', order: 7 }),
  makeItem({ id: 'o8', kind: 'option', parentId: 'i4', text: '案C', order: 8 }),
  makeItem({ id: 'o9', kind: 'option', parentId: 'i4', text: '案D', status: 'rejected', order: 9 }),
  makeItem({ id: 'o10', kind: 'option', parentId: 'i4', text: '案E', status: 'withdrawn', order: 10 }),
  makeItem({ id: 'c11', kind: 'con', parentId: 'i5', order: 11 }),
  makeItem({ id: 'x12', kind: 'note', deleted: true, order: 12 }),
];

describe('buildModel', () => {
  it('is undefined until the board has loaded', () => {
    expect(buildModel(initialState('x', []), NOW)).toBeUndefined();
  });

  it('exposes the meeting, all items, the view, the user and the ui state', () => {
    const built = model(board(), [{ type: 'select', ids: ['o7', 'o8'] }, { type: 'edit', id: 'o7' }, { type: 'presence', message: { type: 'presence', peer: 'p2', name: '佐藤', cursor: null, selection: 'o7' }, at: 5 }]);
    expect(built.peers).toEqual([{ peer: 'p2', name: '佐藤', cursor: null, selection: 'o7', seenAt: 5 }]);
    expect(built.meeting.title).toBe('週次定例');
    expect(built.items).toHaveLength(12);
    expect(built.view.topics.map((topic) => topic.item.id)).toEqual(['t1', 't2']);
    expect(built.me).toBe('田中');
    expect([...built.selection]).toEqual(['o7', 'o8']);
    expect(built.editing).toBe('o7');
    expect(built.replaying).toBe(false);
    expect(built.now).toBe(NOW);
  });

  it('numbers topics by position and issues by creation order across the board', () => {
    const built = model(board());
    expect(['t1', 't2'].map(built.numberOf)).toEqual([1, 2]);
    expect(['i3', 'i4', 'i5'].map(built.numberOf)).toEqual([1, 2, 3]);
    expect(built.numberOf('o6')).toBe(0);
    expect(built.numberOf('nope')).toBe(0);
  });

  it('letters the options of each issue', () => {
    const built = model(board());
    expect(['o6', 'o7', 'o8', 'o9', 'o10'].map(built.letterOf)).toEqual(['A', 'A', 'B', 'C', 'D']);
    expect(built.letterOf('c11')).toBe('');
    expect(built.letterOf('i4')).toBe('');
  });

  it('skips non-option children when lettering', () => {
    const built = model([
      makeItem({ id: 'i1', kind: 'issue', order: 1 }),
      makeItem({ id: 'p2', kind: 'pro', parentId: 'i1', order: 2 }),
      makeItem({ id: 'o3', kind: 'option', parentId: 'i1', order: 3 }),
    ]);
    expect(built.letterOf('o3')).toBe('A');
    expect(built.letterOf('p2')).toBe('');
  });

  it('finds the visible node of a card', () => {
    const built = model(board());
    expect(built.node('i4')?.children.map((child) => child.item.id)).toEqual(['o7', 'o8', 'o9', 'o10']);
    expect(built.node('o7')?.item.text).toBe('案B');
    expect(built.node('x12')).toBeUndefined();
    expect(built.node('nope')).toBeUndefined();
  });

  it('derives the nudges, minus the ones this user dismissed', () => {
    const items = [makeItem({ id: 'i1', kind: 'issue', status: 'tentative' }), makeItem({ id: 'f2', kind: 'fact', confidence: 'low' })];
    expect(model(items).nudges.map((nudge) => nudge.id)).toEqual(['confirm_decision:i1', 'low_confidence:f2']);
    expect(model(items, [{ type: 'dismissed', ids: ['low_confidence:f2'] }]).nudges.map((nudge) => nudge.id)).toEqual(['confirm_decision:i1']);
  });

  it('marks unanswered concerns — also after the hint was dismissed', () => {
    const items = [
      makeItem({ id: 'i1', kind: 'issue', status: 'diverging' }),
      makeItem({ id: 'c2', kind: 'con', parentId: 'i1' }),
      makeItem({ id: 'c3', kind: 'con', parentId: 'i1', createdAt: '2026-12-15T00:29:00.000Z' }),
      makeItem({ id: 'f4', kind: 'fact', confidence: 'low' }),
    ];
    expect([...model(items).unanswered]).toEqual(['c2']);
    expect([...model(items, [{ type: 'dismissed', ids: ['unanswered_concern:c2'] }]).unanswered]).toEqual(['c2']);
  });

  it('uses the wall clock for time-based hints while live', () => {
    const topic = makeItem({ id: 't1', kind: 'topic', status: 'active', plannedMinutes: 10, activeSince: '2026-12-15T00:00:00.000Z' });
    expect(buildModel(state([topic]), '2026-12-15T00:09:00.000Z')?.nudges).toEqual([]);
    expect(buildModel(state([topic]), '2026-12-15T00:11:00.000Z')?.nudges.map((nudge) => nudge.kind)).toEqual(['over_time']);
  });

  it('shows the folded board at the time of the replayed event', () => {
    const past = makeItem({ id: 't1', kind: 'topic', status: 'active', plannedMinutes: 10, activeSince: '2026-12-15T00:00:00.000Z', text: '昔' });
    const events = [makeEvent(1, [past]), makeEvent(2, [makeItem({ id: 'n2', kind: 'note' })])];
    const replaying = buildModel(state([{ ...past, text: '今' }], [{ type: 'events', events }, { type: 'replay', revision: 1 }]), NOW) as BoardModel;
    expect(replaying.replaying).toBe(true);
    expect(replaying.now).toBe(events[0]?.at);
    expect(replaying.items.map((item) => item.text)).toEqual(['昔']);
    expect(replaying.nudges).toEqual([]);
  });

  it('falls back to the start of the meeting when the cursor is before the first event', () => {
    const replaying = buildModel(state([], [{ type: 'replay', revision: 0 }]), NOW) as BoardModel;
    expect(replaying.now).toBe('2026-12-15T00:00:00.000Z');
  });
});

describe('viewOf', () => {
  it('builds the view once per item list', () => {
    const items = board();
    expect(viewOf(items)).toBe(viewOf(items));
    expect(viewOf([...items])).not.toBe(viewOf(items));
    expect(viewOf(items).topics).toHaveLength(2);
  });
});

describe('optionLetter', () => {
  it('goes A…Z, then numbers', () => {
    expect([0, 1, 25, 26, 30].map(optionLetter)).toEqual(['A', 'B', 'Z', '27', '31']);
  });
});

describe('standing', () => {
  it('tells how an option stands in its issue', () => {
    const built = model(board());
    const of = (id: string) => standing(built, built.view.byId.get(id) as BoardItem);
    expect(of('o6')).toBe('chosen');
    expect(of('o7')).toBe('tentative');
    expect(of('o9')).toBe('rejected');
    expect(of('o10')).toBe('withdrawn');
    expect(of('c11')).toBe('open');
    expect(of('i5')).toBe('open');
  });
});

describe('decisionText', () => {
  it('names the chosen options, or the issue detail when there are none', () => {
    const built = model(board());
    const of = (id: string) => decisionText(built, built.view.byId.get(id) as BoardItem);
    expect(of('i4')).toBe('案B、案C');
    expect(of('i3')).toBe('案A');
    expect(decisionText(built, makeItem({ id: 'i3', kind: 'issue', chosen: [], detail: '直接の決定' }))).toBe('直接の決定');
    expect(decisionText(built, makeItem({ id: 'gone', kind: 'issue', chosen: ['o6'], detail: '見えない' }))).toBe('見えない');
  });
});

describe('avatar helpers', () => {
  it('derives a stable hue between 0 and 359 from the name', () => {
    expect(hueOf('田中')).toBe(hueOf('田中'));
    expect(hueOf('田中')).not.toBe(hueOf('佐藤'));
    expect(hueOf('')).toBe(0);
    expect(hueOf('a')).toBe(97);
    expect(hueOf('ab')).toBe((97 * 31 + 98) % 360);
    for (const name of ['田中', '佐藤 花子', 'x'.repeat(200), '😀']) {
      expect(hueOf(name)).toBeGreaterThanOrEqual(0);
      expect(hueOf(name)).toBeLessThan(360);
    }
  });
  it('takes the first character as the initial, "?" when unknown', () => {
    expect(initialOf('田中')).toBe('田');
    expect(initialOf('  sato')).toBe('s');
    expect(initialOf('😀笑')).toBe('😀');
    expect(initialOf('')).toBe('?');
    expect(initialOf('   ')).toBe('?');
  });
});

describe('visibleCards', () => {
  it('lists every visible card in reading order: topics with what hangs below them, then the rest; no links, nothing deleted', () => {
    const view = viewOf([
      makeItem({ id: 'n9', kind: 'note' }),
      makeItem({ id: 't1', kind: 'topic' }),
      makeItem({ id: 'i2', kind: 'issue', parentId: 't1' }),
      makeItem({ id: 'o3', kind: 'option', parentId: 'i2' }),
      makeItem({ id: 'f4', kind: 'fact', parentId: 't1', deleted: true }),
      makeItem({ id: 't5', kind: 'topic' }),
      makeItem({ id: 'l6', kind: 'link', from: 'o3', to: 'n9', linkType: 'supports' }),
    ]);
    expect(visibleCards(view).map((item) => item.id)).toEqual(['t1', 'i2', 'o3', 't5', 'n9']);
  });
});
