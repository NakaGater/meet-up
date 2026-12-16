import { describe, expect, it } from 'vitest';
import {
  ID_PATTERN,
  MAX_AI_OPS,
  MAX_AI_REMOVES,
  MAX_CHOSEN,
  MAX_COORD,
  MAX_DETAIL,
  MAX_EVIDENCE,
  MAX_ITEMS,
  MAX_PLANNED_MINUTES,
  MAX_REACTORS,
  MAX_REJECTED_EVIDENCE,
  MAX_SHORT,
  MAX_TEXT,
  applyAiResult,
  applyHumanOp,
  isValidStatus,
  validateHumanOp,
  type BoardState,
} from './board.js';
import { T0, T1, card, deepFreeze } from './fixture.test.helper.js';
import type { AiOp, AiResult, BoardItem, EditableField, HumanOp, ItemKind } from './types.js';

const T2 = '2026-12-15T00:03:30.500Z';
const EMPTY: BoardState = { items: [], itemCounter: 0, summary: '', summaryLocked: false, nextUp: '' };
const KINDS: ItemKind[] = ['topic', 'issue', 'option', 'pro', 'con', 'fact', 'risk', 'open_question', 'action_item', 'parking', 'note', 'link'];

const ai = (state: BoardState, ops: unknown[], extra: Partial<AiResult> = {}, now = T1) =>
  applyAiResult(state, { ops: ops as AiOp[], ...extra }, { now });
const human = (state: BoardState, op: unknown, editor = 'Aki', now = T1) => applyHumanOp(state, op as HumanOp, { now, editor });
const board = (...items: BoardItem[]): BoardState => ({ ...EMPTY, items, itemCounter: 100 });
const byId = (state: BoardState, id: string): BoardItem => {
  const item = state.items.find((i) => i.id === id);
  if (!item) throw new Error(`no item ${id}`);
  return item;
};
const reasons = (r: { skipped: Array<{ reason: string }> }) => r.skipped.map((s) => s.reason);

/** t: topic, s: issue under t, a/b: options of s, f: fact under t, x: other issue with option y, dt/ds: deleted topic / issue. */
const BASE = board(
  card({ id: 'i11', kind: 'topic', status: 'pending' }),
  card({ id: 'i12', kind: 'issue', status: 'diverging', optionMode: 'any', parentId: 'i11' }),
  card({ id: 'i13', kind: 'option', status: 'open', parentId: 'i12' }),
  card({ id: 'i14', kind: 'option', status: 'open', parentId: 'i12' }),
  card({ id: 'i15', kind: 'fact', parentId: 'i11' }),
  card({ id: 'i16', kind: 'issue', status: 'diverging', optionMode: 'any' }),
  card({ id: 'i17', kind: 'option', status: 'open', parentId: 'i16' }),
  card({ id: 'i18', kind: 'topic', status: 'pending', deleted: true }),
  card({ id: 'i19', kind: 'issue', status: 'diverging', optionMode: 'any', deleted: true }),
);
const withItem = (state: BoardState, id: string, patch: Partial<BoardItem>): BoardState => ({
  ...state,
  items: state.items.map((i) => (i.id === id ? { ...i, ...patch } : i)),
});

describe('limits', () => {
  it('exposes the documented limits', () => {
    expect([MAX_AI_OPS, MAX_AI_REMOVES, MAX_TEXT, MAX_DETAIL, MAX_SHORT, MAX_ITEMS]).toEqual([60, 5, 500, 2000, 100, 600]);
    expect([MAX_EVIDENCE, MAX_REJECTED_EVIDENCE, MAX_REACTORS, MAX_CHOSEN, MAX_COORD, MAX_PLANNED_MINUTES]).toEqual([5, 20, 20, 10, 100000, 600]);
  });

  it('accepts exactly the ids the server hands out (N10d)', () => {
    const ok = ['i1', 'i9', 'i10', 'i600', 'i123456789'];
    const bad = ['', 'i', 'i0', 'i01', 'i1234567890', 'I1', 'a', 'x1', '1', 'i1a', 'i-1', 'i1 ', ' i1', 'i1\n', '\ni1', 'ii1', 'i1.5', 'i１', '__proto__', 'constructor', 'toString', 'A_b-9'];
    expect(ok.filter((id) => ID_PATTERN.test(id))).toEqual(ok);
    expect(bad.filter((id) => ID_PATTERN.test(id))).toEqual([]);
  });
});

describe('isValidStatus', () => {
  const table: Partial<Record<ItemKind, string[]>> = {
    topic: ['pending', 'active', 'done'],
    issue: ['diverging', 'converging', 'tentative', 'decided', 'deferred'],
    option: ['open', 'rejected', 'withdrawn'],
    open_question: ['open', 'resolved'],
    action_item: ['todo', 'done'],
  };
  const all = ['', 'pending', 'active', 'done', 'diverging', 'converging', 'tentative', 'decided', 'deferred', 'open', 'rejected', 'withdrawn', 'resolved', 'todo'];

  it.each(KINDS)('accepts exactly the vocabulary of %s', (kind) => {
    expect(all.filter((s) => isValidStatus(kind, s)).sort()).toEqual([...(table[kind] ?? [''])].sort());
  });

  it('is false for an unknown kind, including inherited object keys', () => {
    expect(isValidStatus('bogus' as ItemKind, '')).toBe(false);
    expect(isValidStatus('constructor' as ItemKind, '')).toBe(false);
    expect(isValidStatus(7 as never, '')).toBe(false);
  });
});

describe('applyAiResult: add', () => {
  it('creates a fully populated item', () => {
    const r = ai(EMPTY, [{ op: 'add', kind: 'topic', text: '  予算  ' }]);
    const item = card({ id: 'i1', kind: 'topic', text: '予算', status: 'active', activeSince: T1, createdAt: T1, updatedAt: T1 });
    expect(r).toEqual({
      state: { items: [item], itemCounter: 1, summary: '', summaryLocked: false, nextUp: '' },
      changed: [item],
      summaryChanged: false,
      nextUpChanged: false,
      skipped: [],
      purged: [],
    });
  });

  it.each([
    ['topic', 'active', ''],
    ['issue', 'diverging', 'any'],
    ['option', 'open', ''],
    ['pro', '', ''],
    ['con', '', ''],
    ['fact', '', ''],
    ['risk', '', ''],
    ['open_question', 'open', ''],
    ['action_item', 'todo', ''],
    ['parking', '', ''],
  ] as const)('defaults a new %s to status "%s" and option mode "%s"', (kind, status, optionMode) => {
    const r = ai(BASE, [
      { op: 'add', kind, text: 'i70', parentId: 'i12' },
      { op: 'add', kind, text: 'q', parentId: 'i12', status: '' },
      { op: 'add', kind, text: 'r', parentId: 'i12', status: null },
      { op: 'add', kind, text: 'u', parentId: 'i12', status: 'bogus' },
    ]);
    expect(r.skipped).toEqual([]);
    expect(r.changed.map((i) => [i.status, i.optionMode])).toEqual(Array(4).fill([status, optionMode]));
  });

  it('starts the clock of a topic only when it is created active', () => {
    const r = ai(EMPTY, [
      { op: 'add', kind: 'topic', text: 'i13' },
      { op: 'add', kind: 'topic', text: 'i14', status: 'pending' },
      { op: 'add', kind: 'topic', text: 'c', status: 'done' },
    ]);
    expect(r.changed.map((i) => [i.status, i.activeSince, i.activeSeconds])).toEqual([
      ['active', T1, 0],
      ['pending', '', 0],
      ['done', '', 0],
    ]);
  });

  it('numbers ids and order from the item counter', () => {
    const r = ai({ ...EMPTY, itemCounter: 7 }, [
      { op: 'add', kind: 'fact', text: 'i13' },
      { op: 'add', kind: 'fact', text: 'i14' },
    ]);
    expect(r.state.items.map((i) => [i.id, i.order])).toEqual([
      ['i8', 8],
      ['i9', 9],
    ]);
    expect(r.state.itemCounter).toBe(9);
  });

  it('keeps provided fields, trimmed', () => {
    const r = ai(BASE, [
      { op: 'add', kind: 'action_item', text: 'ship', detail: ' d ', status: ' done ', owner: ' 田中 ', due: ' 金曜 ', speaker: ' 佐藤 ', parentId: ' i11 ' },
      { op: 'add', kind: 'issue', text: 'which', optionMode: 'xor', axis: ' 商機 vs 品質 ', status: 'converging' },
      { op: 'add', kind: 'topic', text: 'timed', plannedMinutes: 30 },
      { op: 'add', kind: 'topic', text: 'timed2', plannedMinutes: ' 600 ' },
      { op: 'add', kind: 'topic', text: 'untimed', plannedMinutes: 0 },
    ]);
    expect(r.changed[0]).toMatchObject({ detail: 'd', status: 'done', owner: '田中', due: '金曜', speaker: '佐藤', parentId: 'i11' });
    expect(r.changed[1]).toMatchObject({ optionMode: 'xor', axis: '商機 vs 品質', status: 'converging' });
    expect(r.changed.slice(2).map((i) => i.plannedMinutes)).toEqual([30, 600, 0]);
  });

  it('truncates long values to their limits', () => {
    const r = ai(EMPTY, [
      { op: 'add', kind: 'issue', text: 'x'.repeat(600), detail: 'y'.repeat(2100), owner: 'o'.repeat(150), due: 'd'.repeat(150), speaker: 's'.repeat(150), axis: 'a'.repeat(150) },
    ]);
    const item = r.state.items[0]!;
    expect([item.text, item.detail, item.owner, item.due, item.speaker, item.axis]).toEqual([
      'x'.repeat(500),
      'y'.repeat(2000),
      'o'.repeat(100),
      'd'.repeat(100),
      's'.repeat(100),
      'a'.repeat(100),
    ]);
  });

  it('skips invalid adds without consuming ids', () => {
    const r = ai(EMPTY, [
      { op: 'add', kind: 'topic', text: '   ' },
      { op: 'add', kind: 'topic' },
      { op: 'add', kind: 'i999', text: 'i13' },
      { op: 'add', kind: 'constructor', text: 'i13' },
      { op: 'add', kind: ['fact'], text: 'i13' },
      { op: 'add', kind: 'note', text: 'i13' },
      { op: 'add', kind: 'fact', text: 42 },
      { op: 'add', text: 'i13' },
      null,
      'add',
      7,
      { op: 'add', kind: 'fact', text: 'ok' },
    ]);
    expect(r.skipped).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((index) => ({ index, reason: 'invalid' })));
    expect(r.state.items.map((i) => i.id)).toEqual(['i1']);
  });

  it('drops invalid optional values and fields that do not exist on the kind', () => {
    const r = ai(BASE, [
      { op: 'add', kind: 'topic', text: 'i13', plannedMinutes: 601 },
      { op: 'add', kind: 'topic', text: 'i14', plannedMinutes: 1.5 },
      { op: 'add', kind: 'topic', text: 'c', plannedMinutes: -1 },
      { op: 'add', kind: 'topic', text: 'd', plannedMinutes: '1000' },
      { op: 'add', kind: 'topic', text: 'e', plannedMinutes: [5] },
      { op: 'add', kind: 'topic', text: 'i15', plannedMinutes: 'x5' },
      { op: 'add', kind: 'topic', text: 'i62', plannedMinutes: '5x' },
      { op: 'add', kind: 'issue', text: 'g', plannedMinutes: 5, optionMode: 'both', detail: 7 },
      { op: 'add', kind: 'fact', text: 'h', optionMode: 'xor', axis: 'ax', plannedMinutes: 5, owner: {} },
      { op: 'add', kind: 'option', text: 'i', parentId: 'i12', rejectedReason: 'no', rationale: 'r', chosen: 'i13' },
    ]);
    expect(r.skipped).toEqual([]);
    expect(r.changed.map((i) => [i.plannedMinutes, i.optionMode, i.axis, i.detail, i.owner, i.rejectedReason, i.rationale, i.chosen])).toEqual([
      ...Array(7).fill([0, '', '', '', '', '', '', []]),
      [0, 'any', '', '', '', '', '', []],
      [0, '', '', '', '', '', '', []],
      [0, '', '', '', '', '', '', []],
    ]);
  });

  it('never creates a decided issue: the AI only proposes', () => {
    const r = ai(EMPTY, [
      { op: 'add', kind: 'issue', text: 'i13', status: 'decided' },
      { op: 'add', kind: 'issue', text: 'i14', status: ' decided ' },
      { op: 'add', kind: 'issue', text: 'c', status: 'tentative' },
    ]);
    expect(r.changed.map((i) => i.status)).toEqual(['tentative', 'tentative', 'tentative']);
  });

  const PARENT_CASES: Array<[ItemKind, Record<string, string | undefined>]> = [
    ['topic', { i11: '', i12: '', i13: '', i15: '', i18: '', i999: '' }],
    ['issue', { i11: 'i11', i12: '', i13: '', i15: '', i18: '', i16: '', i999: '' }],
    ['option', { i12: 'i12', i11: undefined, i13: undefined, i15: undefined, i19: undefined, i999: undefined }],
    ['pro', { i12: 'i12', i13: 'i13', i11: undefined, i15: undefined, i19: undefined }],
    ['con', { i12: 'i12', i13: 'i13', i11: undefined, i15: undefined, i19: undefined }],
    ['fact', { i11: 'i11', i12: 'i12', i13: '', i15: '', i18: '', i19: '', i999: '' }],
    ['risk', { i11: 'i11', i12: 'i12', i13: '', i15: '' }],
    ['open_question', { i11: 'i11', i12: 'i12', i13: '', i15: '' }],
    ['action_item', { i11: 'i11', i12: 'i12', i13: '', i15: '' }],
    ['parking', { i11: 'i11', i12: 'i12', i13: '', i15: '' }],
  ];

  it.each(PARENT_CASES)('applies the parent rules to a new %s', (kind, cases) => {
    const parents = Object.keys(cases);
    const r = ai(BASE, [...parents.map((parentId) => ({ op: 'add', kind, text: `under ${parentId}`, parentId })), { op: 'add', kind, text: 'no parent' }]);
    const expected = [...Object.values(cases), ['option', 'pro', 'con'].includes(kind) ? undefined : ''];
    expect(r.changed.map((i) => i.parentId)).toEqual(expected.filter((p) => p !== undefined));
    expect(r.skipped).toEqual(expected.flatMap((p, index) => (p === undefined ? [{ index, reason: 'invalid' }] : [])));
  });

  it('resolves batch refs for parents, and refs win over real ids', () => {
    const r = ai(BASE, [
      { op: 'add', kind: 'topic', text: 'new topic', ref: 'T' },
      { op: 'add', kind: 'issue', text: 'new issue', ref: 'i12', parentId: 'T' },
      { op: 'add', kind: 'option', text: 'new option', parentId: ' i12 ' },
    ]);
    expect(r.changed.map((i) => [i.id, i.parentId])).toEqual([
      ['i101', ''],
      ['i102', 'i101'],
      ['i103', 'i102'],
    ]);
  });

  it('ignores refs that are not strings', () => {
    const r = ai(BASE, [
      { op: 'add', kind: 'topic', text: 'new topic', ref: 7 },
      { op: 'add', kind: 'issue', text: 'new issue', parentId: '7' },
    ]);
    expect(r.changed[1]!.parentId).toBe('');
  });

  it('skips an add that duplicates an existing card of the same kind and parent, tombstones included', () => {
    const state = board(card({ id: 'i11', kind: 'topic', status: 'active' }), card({ id: 'i61', kind: 'fact', text: 'ＡＢＣ　予算 1', parentId: 'i11' }), card({ id: 'i62', kind: 'fact', text: 'gone', deleted: true }));
    const r = ai(state, [
      { op: 'add', kind: 'fact', text: ' abc 予算\t1 ', parentId: 'i11' },
      { op: 'add', kind: 'fact', text: 'G ON\nE' },
      { op: 'add', kind: 'fact', text: 'abc予算1' },
      { op: 'add', kind: 'risk', text: 'abc予算1', parentId: 'i11' },
      { op: 'add', kind: 'fact', text: 'abc予算12', parentId: 'i11' },
      { op: 'add', kind: 'fact', text: 'fresh' },
      { op: 'add', kind: 'fact', text: 'fresh' },
      { op: 'add', kind: 'fact', text: 'straße' },
      { op: 'add', kind: 'fact', text: 'STRASSE' },
    ]);
    expect(r.skipped).toEqual([
      { index: 0, reason: 'duplicate' },
      { index: 1, reason: 'duplicate' },
      { index: 6, reason: 'duplicate' },
    ]);
    expect(r.changed.map((i) => i.id)).toEqual(['i101', 'i102', 'i103', 'i104', 'i105', 'i106']);
    expect(r.state.itemCounter).toBe(106);
  });

  it('binds the ref of a duplicate add to the existing card', () => {
    const r = ai(BASE, [
      { op: 'add', kind: 'issue', text: 'I12', parentId: 'i11', ref: 'again' },
      { op: 'add', kind: 'option', text: 'c', parentId: 'again' },
    ]);
    expect(reasons(r)).toEqual(['duplicate']);
    expect(r.changed.map((i) => i.parentId)).toEqual(['i12']);
  });

  it('stores cleaned evidence (newest five) and the confidence', () => {
    const r = ai(EMPTY, [
      { op: 'add', kind: 'fact', text: 'i13', evidence: ['e1', 'e2', 'e1', 7, '', 'x'.repeat(101), 'x'.repeat(100), 'e3', 'e4', 'e5'], confidence: 'low' },
      { op: 'add', kind: 'fact', text: 'i14', evidence: 'e1', confidence: 'medium' },
      { op: 'add', kind: 'fact', text: 'c' },
    ]);
    expect(r.changed.map((i) => [i.evidence, i.confidence])).toEqual([
      [['e2', 'x'.repeat(100), 'e3', 'e4', 'e5'], 'low'],
      [[], 'high'],
      [[], 'high'],
    ]);
  });

  it('refuses adds once MAX_ITEMS live items exist, but still reports duplicates; tombstones do not count (N1)', () => {
    const live = Array.from({ length: MAX_ITEMS }, (_, n) => card({ id: `i${n + 1}` }));
    const tombstones = Array.from({ length: 10 }, (_, n) => card({ id: `i${n + 1001}`, deleted: true }));
    const full: BoardState = { ...EMPTY, items: [...live, ...tombstones], itemCounter: 2000 };
    const r = ai(full, [
      { op: 'add', kind: 'fact', text: 'new' },
      { op: 'add', kind: 'fact', text: 'I5' },
    ]);
    expect(reasons(r)).toEqual(['full', 'duplicate']);
    expect(r.state.items).toHaveLength(MAX_ITEMS + 10);
    const almost = ai({ ...full, items: [...live.slice(1), ...tombstones] }, [
      { op: 'add', kind: 'fact', text: 'new' },
      { op: 'add', kind: 'fact', text: 'newer' },
    ]);
    expect(reasons(almost)).toEqual(['full']);
    expect(almost.state.items).toHaveLength(MAX_ITEMS + 10);
    expect(almost.purged).toEqual([]);
  });

  it('applies at most MAX_AI_OPS ops', () => {
    const ops = Array.from({ length: MAX_AI_OPS + 1 }, (_, n) => ({ op: 'add', kind: 'fact', text: `f${n}` }));
    expect(ai(EMPTY, ops).state.items).toHaveLength(MAX_AI_OPS);
  });
});

describe('applyAiResult: links', () => {
  it('adds a link between two live cards', () => {
    const r = ai(BASE, [{ op: 'add', kind: 'link', from: ' i13 ', to: 'i14', linkType: 'opposes', text: 'ignored', parentId: 'i11', status: 'open', evidence: ['e1'], confidence: 'low' }]);
    expect(r.changed).toEqual([
      card({ id: 'i101', kind: 'link', text: '', from: 'i13', to: 'i14', linkType: 'opposes', evidence: ['e1'], confidence: 'low', createdAt: T1, updatedAt: T1, order: 101 }),
    ]);
  });

  it.each(['opposes', 'supports', 'blocks', 'leads', 'answers'])('accepts link type %s', (linkType) => {
    expect(ai(BASE, [{ op: 'add', kind: 'link', from: 'i13', to: 'i14', linkType }]).changed[0]!.linkType).toBe(linkType);
  });

  it('resolves refs for both ends', () => {
    const r = ai(BASE, [
      { op: 'add', kind: 'fact', text: 'i70', ref: 'P' },
      { op: 'add', kind: 'fact', text: 'q', ref: 'Q' },
      { op: 'add', kind: 'link', from: 'P', to: 'Q', linkType: 'leads' },
    ]);
    expect(r.changed[2]).toMatchObject({ from: 'i101', to: 'i102' });
  });

  it('rejects links with a missing, deleted, identical or link end, or an unknown type', () => {
    const state = board(...BASE.items, card({ id: 'i20', kind: 'link', from: 'i13', to: 'i14', linkType: 'leads' }));
    const r = ai(state, [
      { op: 'add', kind: 'link', from: 'i13', to: 'i999', linkType: 'leads' },
      { op: 'add', kind: 'link', from: 'i999', to: 'i13', linkType: 'leads' },
      { op: 'add', kind: 'link', from: 'i13', to: 'i19', linkType: 'leads' },
      { op: 'add', kind: 'link', from: 'i18', to: 'i13', linkType: 'leads' },
      { op: 'add', kind: 'link', from: 'i13', to: 'i13', linkType: 'leads' },
      { op: 'add', kind: 'link', from: 'i13', to: 'i20', linkType: 'leads' },
      { op: 'add', kind: 'link', from: 'i20', to: 'i13', linkType: 'leads' },
      { op: 'add', kind: 'link', from: 'i13', to: 'i15', linkType: 'likes' },
      { op: 'add', kind: 'link', from: 'i13', to: 'i15' },
      { op: 'add', kind: 'link', from: 7, to: 'i15', linkType: 'leads' },
      { op: 'add', kind: 'link', to: 'i15', linkType: 'leads' },
    ]);
    expect(reasons(r)).toEqual(Array(11).fill('invalid'));
  });

  it('skips a second link of the same type between the same cards; only "opposes" ignores the direction', () => {
    const r = ai(BASE, [
      { op: 'add', kind: 'link', from: 'i13', to: 'i14', linkType: 'opposes', ref: 'L' },
      { op: 'add', kind: 'link', from: 'i13', to: 'i15', linkType: 'supports' },
      { op: 'add', kind: 'link', from: 'i13', to: 'i14', linkType: 'opposes' },
      { op: 'add', kind: 'link', from: 'i14', to: 'i13', linkType: 'opposes' },
      { op: 'add', kind: 'link', from: 'i13', to: 'i15', linkType: 'supports' },
      { op: 'add', kind: 'link', from: 'i15', to: 'i13', linkType: 'supports' },
      { op: 'add', kind: 'link', from: 'i13', to: 'i15', linkType: 'blocks' },
      { op: 'add', kind: 'link', from: 'i13', to: 'i17', linkType: 'supports' },
      { op: 'add', kind: 'link', from: 'i14', to: 'i15', linkType: 'supports' },
      { op: 'add', kind: 'link', from: 'i14', to: 'i17', linkType: 'opposes' },
      { op: 'add', kind: 'link', from: 'i13', to: 'i17', linkType: 'opposes' },
      { op: 'add', kind: 'link', from: 'i15', to: 'i13', linkType: 'opposes' },
    ]);
    expect(r.skipped).toEqual([2, 3, 4].map((index) => ({ index, reason: 'duplicate' })));
  });

  it('does not resurrect a link a human deleted', () => {
    const state = board(...BASE.items, card({ id: 'i20', kind: 'link', from: 'i13', to: 'i14', linkType: 'leads', deleted: true }));
    expect(reasons(ai(state, [{ op: 'add', kind: 'link', from: 'i13', to: 'i14', linkType: 'leads' }]))).toEqual(['duplicate']);
  });

  it('never treats a card as the twin of a link', () => {
    const state = board(...BASE.items, card({ id: 'i71', kind: 'fact', from: 'i13', to: 'i14', linkType: 'leads' }));
    expect(reasons(ai(state, [{ op: 'add', kind: 'link', from: 'i13', to: 'i14', linkType: 'leads' }]))).toEqual([]);
  });
});

describe('applyAiResult: update', () => {
  it('changes fields and stamps the new version', () => {
    const r = ai(BASE, [{ op: 'update', id: ' i15 ', fields: { text: ' new ', detail: 'more', owner: 'o', due: 'd', speaker: 'sp' } }], {}, T2);
    const next = { ...byId(BASE, 'i15'), text: 'new', detail: 'more', owner: 'o', due: 'd', speaker: 'sp', version: 2, updatedAt: T2, updatedBy: 'AI' };
    expect(r.changed).toEqual([next]);
    expect(byId(r.state, 'i15')).toEqual(next);
    expect(r.skipped).toEqual([]);
  });

  it('reports unknown and deleted targets, and unknown ops', () => {
    const r = ai(BASE, [
      { op: 'update', id: 'i999', fields: { text: 'i16' } },
      { op: 'update', id: 'i18', fields: { text: 'i16' } },
      { op: 'update', fields: { text: 'i16' } },
      { op: 'update', id: 7, fields: { text: 'i16' } },
      { op: 'rename', id: 'i15', fields: { text: 'i16' } },
      { id: 'i15', fields: { text: 'i16' } },
      { op: 'rename', id: 'i999' },
    ]);
    expect(reasons(r)).toEqual(['not_found', 'not_found', 'not_found', 'not_found', 'invalid', 'invalid', 'invalid']);
    expect(r.state.items).toEqual(BASE.items);
  });

  it('targets an item added earlier in the batch through its ref', () => {
    const r = ai(BASE, [
      { op: 'add', kind: 'fact', text: 'i70', ref: 'P' },
      { op: 'update', id: 'P', fields: { text: 'p2' } },
    ]);
    expect(r.changed.map((i) => [i.id, i.text, i.version])).toEqual([['i101', 'p2', 2]]);
  });

  it('drops invalid and unchanged values; nothing left is a no-op', () => {
    const r = ai(BASE, [
      { op: 'update', id: 'i15', fields: { text: '  ', detail: 7, status: 'open', rationale: 'r', bogus: 'i16' } },
      { op: 'update', id: 'i15', fields: { text: 'i15', detail: '', owner: ' ' } },
      { op: 'update', id: 'i15', fields: 'text' },
      { op: 'update', id: 'i15' },
      { op: 'update', id: 'i15', fields: { text: '', owner: 'me' } },
    ]);
    expect(reasons(r)).toEqual(['noop', 'noop', 'noop', 'noop']);
    expect(r.changed).toEqual([{ ...byId(BASE, 'i15'), owner: 'me', version: 2, updatedAt: T1 }]);
  });

  it('never overwrites fields a human locked', () => {
    const state = withItem(BASE, 'i15', { lockedFields: ['text', 'owner'] });
    const r = ai(state, [
      { op: 'update', id: 'i15', fields: { text: 'ai', owner: 'ai' } },
      { op: 'update', id: 'i15', fields: { text: 'ai', detail: '' } },
      { op: 'update', id: 'i15', fields: { text: 'ai', detail: 'ok' } },
    ]);
    expect(reasons(r)).toEqual(['locked', 'locked']);
    expect(byId(r.state, 'i15')).toMatchObject({ text: 'i15', owner: '', detail: 'ok', version: 2 });
  });

  it('applies kind-specific fields only to their kind and truncates them', () => {
    const r = ai(BASE, [
      { op: 'update', id: 'i12', fields: { rationale: 'r'.repeat(2100), axis: 'x'.repeat(150), optionMode: 'xor' } },
      { op: 'update', id: 'i13', fields: { rejectedReason: 'n'.repeat(2100), status: 'rejected' } },
      { op: 'update', id: 'i11', fields: { plannedMinutes: '45' } },
      { op: 'update', id: 'i11', fields: { optionMode: 'xor', axis: 'i16', chosen: '', rationale: 'r', rejectedReason: 'n' } },
      { op: 'update', id: 'i12', fields: { plannedMinutes: '5', rejectedReason: 'n' } },
      { op: 'update', id: 'i13', fields: { plannedMinutes: '5', rationale: 'r', axis: 'i16', optionMode: 'any' } },
      { op: 'update', id: 'i11', fields: { plannedMinutes: '601' } },
      { op: 'update', id: 'i11', fields: { plannedMinutes: '45' } },
      { op: 'update', id: 'i12', fields: { optionMode: 'either' } },
    ]);
    expect(reasons(r)).toEqual(Array(6).fill('noop'));
    expect(byId(r.state, 'i12')).toMatchObject({ rationale: 'r'.repeat(2000), axis: 'x'.repeat(100), optionMode: 'xor', plannedMinutes: 0, rejectedReason: '' });
    expect(byId(r.state, 'i13')).toMatchObject({ rejectedReason: 'n'.repeat(2000), status: 'rejected', version: 2 });
    expect(byId(r.state, 'i11')).toMatchObject({ plannedMinutes: 45, version: 2 });
  });

  it('cannot change anything on a link', () => {
    const state = board(...BASE.items, card({ id: 'i20', kind: 'link', text: '', from: 'i13', to: 'i14', linkType: 'leads' }));
    const r = ai(state, [{ op: 'update', id: 'i20', fields: { text: 'label', detail: 'd', status: '', parentId: '' } }]);
    expect(reasons(r)).toEqual(['noop']);
  });

  it('proposes a decision as tentative, never as decided', () => {
    const r = ai(BASE, [{ op: 'update', id: 'i12', fields: { status: 'decided', chosen: 'i13', rationale: 'cheaper' } }]);
    expect(byId(r.state, 'i12')).toMatchObject({ status: 'tentative', chosen: ['i13'], rationale: 'cheaper', confirmedBy: '', lockedFields: [] });
    expect(reasons(ai(r.state, [{ op: 'update', id: 'i12', fields: { status: 'decided' } }]))).toEqual(['noop']);
  });

  it('accepts as chosen only live options of that issue', () => {
    const state = board(...BASE.items, card({ id: 'i998', kind: 'option', status: 'open', parentId: 'i12', deleted: true }), card({ id: 'i70', kind: 'pro', parentId: 'i12' }));
    const r = ai(state, [
      { op: 'update', id: 'i12', fields: { chosen: 'i17' } },
      { op: 'update', id: 'i12', fields: { chosen: 'i998' } },
      { op: 'update', id: 'i12', fields: { chosen: 'i70' } },
      { op: 'update', id: 'i12', fields: { chosen: 'i13,i999' } },
      { op: 'update', id: 'i12', fields: { chosen: ' b , a,, b ' } },
      { op: 'update', id: 'i12', fields: { chosen: 'i14,i13' } },
      { op: 'update', id: 'i12', fields: { chosen: 'i13,i14' } },
    ]);
    expect(reasons(r)).toEqual(['noop', 'noop', 'noop', 'noop', 'noop']);
    expect(byId(r.state, 'i12')).toMatchObject({ chosen: ['i13', 'i14'], version: 3 });
    expect(byId(ai(r.state, [{ op: 'update', id: 'i12', fields: { chosen: ' ' } }]).state, 'i12').chosen).toEqual([]);
  });

  it('resolves refs inside chosen', () => {
    const r = ai(BASE, [
      { op: 'add', kind: 'option', text: 'c', parentId: 'i12', ref: 'C' },
      { op: 'update', id: 'i12', fields: { chosen: 'i13, C' } },
    ]);
    expect(byId(r.state, 'i12').chosen).toEqual(['i13', 'i101']);
  });

  it('limits the number of chosen options: one for exclusive issues, MAX_CHOSEN otherwise', () => {
    const options = Array.from({ length: 11 }, (_, n) => card({ id: `o${n}`, kind: 'option', status: 'open', parentId: 'i12' }));
    const state = board(...BASE.items, ...options);
    const ids = options.map((o) => o.id);
    const r = ai(state, [
      { op: 'update', id: 'i12', fields: { chosen: ids.join(',') } },
      { op: 'update', id: 'i12', fields: { chosen: ids.slice(0, 10).join(',') } },
      { op: 'update', id: 'i12', fields: { optionMode: 'xor' } },
      { op: 'update', id: 'i12', fields: { chosen: 'i13' } },
      { op: 'update', id: 'i12', fields: { optionMode: 'xor' } },
      { op: 'update', id: 'i12', fields: { chosen: 'i13,i14' } },
      { op: 'update', id: 'i12', fields: { optionMode: 'any', chosen: 'i13,i14' } },
      { op: 'update', id: 'i12', fields: { optionMode: 'xor', chosen: 'i13' } },
    ]);
    expect(reasons(r)).toEqual(['noop', 'noop', 'noop']);
    expect(r.skipped.map((s) => s.index)).toEqual([0, 2, 5]);
    expect(byId(r.state, 'i12')).toMatchObject({ optionMode: 'any', chosen: ['i13'], version: 6 });
  });

  it('moves cards only to parents their kind allows, and never into a loop', () => {
    const r = ai(BASE, [
      { op: 'update', id: 'i15', fields: { parentId: 'i12' } },
      { op: 'update', id: 'i16', fields: { parentId: 'i11' } },
      { op: 'update', id: 'i17', fields: { parentId: 'i12' } },
      { op: 'update', id: 'i15', fields: { parentId: 'i15' } },
      { op: 'update', id: 'i12', fields: { parentId: 'i12' } },
      { op: 'update', id: 'i12', fields: { parentId: 'i13' } },
      { op: 'update', id: 'i11', fields: { parentId: 'i12' } },
      { op: 'update', id: 'i13', fields: { parentId: 'i13' } },
      { op: 'update', id: 'i13', fields: { parentId: '' } },
      { op: 'update', id: 'i13', fields: { parentId: 'i19' } },
      { op: 'update', id: 'i15', fields: { parentId: 'i18' } },
      { op: 'update', id: 'i15', fields: { parentId: 'i999' } },
    ]);
    expect(reasons(r)).toEqual(Array(9).fill('noop'));
    expect(r.state.items.map((i) => [i.id, i.parentId])).toEqual([
      ['i11', ''],
      ['i12', 'i11'],
      ['i13', 'i12'],
      ['i14', 'i12'],
      ['i15', 'i12'],
      ['i16', 'i11'],
      ['i17', 'i12'],
      ['i18', ''],
      ['i19', ''],
    ]);
    expect(byId(ai(r.state, [{ op: 'update', id: 'i15', fields: { parentId: '' } }]).state, 'i15').parentId).toBe('');
  });

  it('appends evidence, deduplicated, keeping the newest five', () => {
    const state = withItem(BASE, 'i15', { evidence: ['e1', 'e2', 'e3'] });
    const r = ai(state, [
      { op: 'update', id: 'i15', fields: {}, evidence: ['e2', 'e1'] },
      { op: 'update', id: 'i15', fields: {}, evidence: 'e9' },
      { op: 'update', id: 'i15', fields: {}, evidence: ['e3', 'e4', 5, '', 'e5', 'e6'] },
    ]);
    expect(reasons(r)).toEqual(['noop', 'noop']);
    expect(byId(r.state, 'i15')).toMatchObject({ evidence: ['e2', 'e3', 'e4', 'e5', 'e6'], version: 2 });
  });

  it('changes the confidence only of AI-made, unconfirmed items', () => {
    const state = board(card({ id: 'i41' }), card({ id: 'i32', origin: 'human' }), card({ id: 'i43', confirmedBy: 'Aki' }), card({ id: 'i24', confidence: 'low' }));
    const r = ai(state, [
      { op: 'update', id: 'i41', fields: {}, confidence: 'low' },
      { op: 'update', id: 'i32', fields: {}, confidence: 'low' },
      { op: 'update', id: 'i43', fields: {}, confidence: 'low' },
      { op: 'update', id: 'i24', fields: {}, confidence: 'high' },
      { op: 'update', id: 'i24', fields: {}, confidence: 'high' },
      { op: 'update', id: 'i41', fields: {}, confidence: 'unsure' },
    ]);
    expect(reasons(r)).toEqual(['noop', 'noop', 'noop', 'noop']);
    expect(r.state.items.map((i) => [i.confidence, i.version])).toEqual([
      ['low', 2],
      ['high', 1],
      ['high', 1],
      ['high', 2],
    ]);
  });

  it('counts a return to an issue, on issues only', () => {
    const r = ai(BASE, [
      { op: 'update', id: 'i12', fields: {}, revisited: true },
      { op: 'update', id: 'i12', fields: {}, revisited: true },
      { op: 'update', id: 'i12', fields: {}, revisited: 'yes' },
      { op: 'update', id: 'i12', fields: {}, revisited: false },
      { op: 'update', id: 'i15', fields: {}, revisited: true },
    ]);
    expect(reasons(r)).toEqual(['noop', 'noop', 'noop']);
    expect(byId(r.state, 'i12')).toMatchObject({ revisits: 2, version: 3 });
  });

  it('records a reconsider suggestion on issues only', () => {
    const r = ai(BASE, [
      { op: 'update', id: 'i12', fields: {}, reconsider: `  ${'r'.repeat(310)} ` },
      { op: 'update', id: 'i15', fields: {}, reconsider: 'think again' },
      { op: 'update', id: 'i16', fields: {}, reconsider: 7 },
      { op: 'update', id: 'i16', fields: {}, reconsider: ' ' },
    ]);
    expect(reasons(r)).toEqual(['noop', 'noop', 'noop']);
    expect(byId(r.state, 'i12').reconsider).toBe('r'.repeat(300));
    expect(byId(ai(r.state, [{ op: 'update', id: 'i12', fields: {}, reconsider: '' }]).state, 'i12').reconsider).toBe('');
  });

  it('may only suggest reconsidering an issue whose status a human locked', () => {
    const state = withItem(BASE, 'i12', { status: 'decided', lockedFields: ['status'], confirmedBy: 'Aki', evidence: ['e1'] });
    const r = ai(state, [
      { op: 'update', id: 'i12', fields: { text: 'rewritten', chosen: 'i13' }, evidence: ['e2'], confidence: 'low', revisited: true },
      { op: 'update', id: 'i12', fields: {}, evidence: ['e2'], confidence: 'low', revisited: true },
      { op: 'update', id: 'i12', fields: { text: 'rewritten' }, evidence: ['e2'], revisited: true, reconsider: '前提が変わった' },
    ]);
    expect(reasons(r)).toEqual(['locked', 'noop']);
    expect(byId(r.state, 'i12')).toEqual({ ...byId(state, 'i12'), reconsider: '前提が変わった', version: 2, updatedAt: T1 });
  });

  it('is not frozen by a locked status on other kinds, nor by other locked fields on an issue', () => {
    const state = withItem(withItem(BASE, 'i13', { lockedFields: ['status'] }), 'i12', { lockedFields: ['text'] });
    const r = ai(state, [
      { op: 'update', id: 'i13', fields: { text: 'A2' }, evidence: ['e1'] },
      { op: 'update', id: 'i12', fields: { detail: 'd' }, evidence: ['e1'], revisited: true },
    ]);
    expect(byId(r.state, 'i13')).toMatchObject({ text: 'A2', evidence: ['e1'] });
    expect(byId(r.state, 'i12')).toMatchObject({ detail: 'd', evidence: ['e1'], revisits: 1 });
  });

  it('does not re-propose a tentative decision from evidence a human already rejected', () => {
    const state = withItem(BASE, 'i12', { status: 'converging', evidence: ['e1'], rejectedEvidence: ['e1', 'e2'] });
    const r = ai(state, [
      { op: 'update', id: 'i12', fields: { status: 'tentative', chosen: 'i13' } },
      { op: 'update', id: 'i12', fields: { status: 'tentative', chosen: 'i13' }, evidence: ['e2'] },
      { op: 'update', id: 'i12', fields: { status: 'decided' } },
    ]);
    expect(reasons(r)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(r.state.items).toEqual(state.items);
    const fresh = ai(state, [{ op: 'update', id: 'i12', fields: { status: 'tentative', chosen: 'i13' }, evidence: ['e3'] }]);
    expect(byId(fresh.state, 'i12')).toMatchObject({ status: 'tentative', chosen: ['i13'], evidence: ['e1', 'e3'] });
  });

  it('applies the rejected-evidence rule only to new tentative proposals that carry evidence', () => {
    const rejected = withItem(BASE, 'i12', { status: 'converging', evidence: ['e1'], rejectedEvidence: ['e1'] });
    expect(byId(ai(rejected, [{ op: 'update', id: 'i12', fields: { status: 'deferred' } }]).state, 'i12').status).toBe('deferred');
    expect(byId(ai(withItem(rejected, 'i12', { status: 'tentative' }), [{ op: 'update', id: 'i12', fields: { status: 'tentative', detail: 'd' } }]).state, 'i12').detail).toBe('d');
    const noEvidence = withItem(BASE, 'i12', { rejectedEvidence: ['e1'] });
    expect(byId(ai(noEvidence, [{ op: 'update', id: 'i12', fields: { status: 'tentative' } }]).state, 'i12').status).toBe('tentative');
  });

  it('keeps the active time of topics', () => {
    const state = board(card({ id: 'i81', kind: 'topic', status: 'active', activeSince: T0, activeSeconds: 10 }), card({ id: 'i82', kind: 'topic', status: 'pending', activeSeconds: 7 }));
    const r = ai(
      state,
      [
        { op: 'update', id: 'i81', fields: { status: 'done' } },
        { op: 'update', id: 'i82', fields: { status: 'active' } },
      ],
      {},
      T2,
    );
    expect(r.state.items.map((i) => [i.status, i.activeSeconds, i.activeSince])).toEqual([
      ['done', 220, ''],
      ['active', 7, T2],
    ]);
  });

  it('leaves the clock alone when the active state does not change, and other topics active', () => {
    const state = board(card({ id: 'i81', kind: 'topic', status: 'active', activeSince: T0, activeSeconds: 10 }), card({ id: 'i82', kind: 'topic', status: 'pending' }), card({ id: 'i83', kind: 'topic', status: 'done', activeSeconds: 5 }));
    const r = ai(state, [
      { op: 'update', id: 'i81', fields: { text: 'renamed' } },
      { op: 'update', id: 'i82', fields: { status: 'active' } },
      { op: 'update', id: 'i83', fields: { status: 'pending' } },
    ]);
    expect(r.state.items.map((i) => [i.status, i.activeSeconds, i.activeSince])).toEqual([
      ['active', 10, T0],
      ['active', 0, T1],
      ['pending', 5, ''],
    ]);
  });

  it.each([
    ['', T1],
    ['garbage', T1],
    [T1, T0],
    [T1, 'garbage'],
    [T1, T1],
  ])('adds no active time when the clock is unusable (since "%s", now "%s")', (activeSince, now) => {
    const state = board(card({ id: 'i81', kind: 'topic', status: 'active', activeSince, activeSeconds: 10 }));
    const r = ai(state, [{ op: 'update', id: 'i81', fields: { status: 'done' } }], {}, now);
    expect(byId(r.state, 'i81')).toMatchObject({ activeSeconds: 10, activeSince: '' });
  });

  it('counts whole seconds only', () => {
    const state = board(card({ id: 'i81', kind: 'topic', status: 'active', activeSince: T0 }));
    const r = ai(state, [{ op: 'update', id: 'i81', fields: { status: 'done' } }], {}, '2026-12-15T00:00:01.999Z');
    expect(byId(r.state, 'i81').activeSeconds).toBe(1);
  });
});

describe('applyAiResult: remove', () => {
  it('tombstones an untouched AI item', () => {
    const r = ai(BASE, [{ op: 'remove', id: 'i15' }], {}, T2);
    expect(r.changed).toEqual([{ ...byId(BASE, 'i15'), deleted: true, version: 2, updatedAt: T2 }]);
    expect(reasons(ai(r.state, [{ op: 'remove', id: 'i15' }]))).toEqual(['not_found']);
  });

  it('never removes what a human made, edited or confirmed', () => {
    const state = board(card({ id: 'i31', origin: 'human' }), card({ id: 'i22', lockedFields: ['text'] }), card({ id: 'i43', confirmedBy: 'Aki' }));
    const r = ai(state, [
      { op: 'remove', id: 'i31' },
      { op: 'remove', id: 'i22' },
      { op: 'remove', id: 'i43' },
      { op: 'remove', id: 'i999' },
    ]);
    expect(reasons(r)).toEqual(['locked', 'locked', 'locked', 'not_found']);
    expect(r.state.items).toEqual(state.items);
  });

  it('removes at most MAX_AI_REMOVES items per batch; skipped removes do not count', () => {
    const state = board(card({ id: 'i30', origin: 'human' }), ...Array.from({ length: 7 }, (_, n) => card({ id: `i${n + 1}` })));
    const r = ai(state, [{ op: 'remove', id: 'i30' }, { op: 'remove', id: 'i999' }, ...state.items.slice(1).map((i) => ({ op: 'remove', id: i.id })), { op: 'update', id: 'i7', fields: { text: 'still editable' } }]);
    expect(r.skipped).toEqual([
      { index: 0, reason: 'locked' },
      { index: 1, reason: 'not_found' },
      { index: 7, reason: 'limit' },
      { index: 8, reason: 'limit' },
    ]);
    expect(r.state.items.filter((i) => i.deleted).map((i) => i.id)).toEqual(['i1', 'i2', 'i3', 'i4', 'i5']);
    expect(byId(r.state, 'i7').text).toBe('still editable');
    expect(reasons(ai(r.state, [{ op: 'remove', id: 'i6' }]))).toEqual([]);
  });
});

describe('applyAiResult: summary and next-up', () => {
  it('replaces the summary unless it is locked, empty or unchanged', () => {
    const state = { ...EMPTY, summary: 'old' };
    expect(ai(state, [], { summary: `  ${'n'.repeat(2100)}  ` })).toMatchObject({ state: { summary: 'n'.repeat(2000) }, summaryChanged: true });
    expect(ai(state, [], { summary: ' old ' })).toMatchObject({ state: { summary: 'old' }, summaryChanged: false });
    expect(ai(state, [], { summary: '  ' })).toMatchObject({ state: { summary: 'old' }, summaryChanged: false });
    expect(ai(state, [])).toMatchObject({ state: { summary: 'old' }, summaryChanged: false });
    expect(ai(state, [], { summary: 7 as never })).toMatchObject({ state: { summary: 'old' }, summaryChanged: false });
    expect(ai({ ...state, summaryLocked: true }, [], { summary: 'new' })).toMatchObject({ state: { summary: 'old', summaryLocked: true }, summaryChanged: false });
  });

  it('replaces the next-up suggestion when it changed; an empty one clears it', () => {
    const state = { ...EMPTY, nextUp: 'old' };
    expect(ai(state, [], { nextUp: `  ${'n'.repeat(600)}  ` })).toMatchObject({ state: { nextUp: 'n'.repeat(500) }, nextUpChanged: true });
    expect(ai(state, [], { nextUp: ' old ' })).toMatchObject({ state: { nextUp: 'old' }, nextUpChanged: false });
    expect(ai(state, [], { nextUp: ' ' })).toMatchObject({ state: { nextUp: '' }, nextUpChanged: true });
    expect(ai(state, [])).toMatchObject({ state: { nextUp: 'old' }, nextUpChanged: false });
    expect(ai(state, [], { nextUp: 7 as never })).toMatchObject({ state: { nextUp: 'old' }, nextUpChanged: false });
  });
});

describe('applyAiResult: robustness', () => {
  it.each([null, undefined, 42, 'i16', [], { ops: 'no' }, { ops: { length: 3 } }, { summary: {}, nextUp: [] }])('treats the malformed result %j as empty', (result) => {
    expect(applyAiResult(BASE, result as never, { now: T1 })).toEqual({ state: BASE, changed: [], summaryChanged: false, nextUpChanged: false, skipped: [], purged: [] });
  });

  it('survives hostile ops, including prototype keys used as ids, kinds, refs and fields', () => {
    const hostile = JSON.parse(
      `[{"op":"add","kind":"__proto__","text":"x"},{"op":"add","kind":"fact","text":"x","ref":"__proto__","parentId":"constructor"},
        {"op":"update","id":"__proto__","fields":{"__proto__":{"text":"polluted"},"constructor":"x","text":"renamed"}},
        {"op":"update","id":"i12","fields":{"chosen":"__proto__,constructor","parentId":"toString"}},
        {"op":"remove","id":"constructor"},{"op":"add","kind":"link","from":"__proto__","to":"constructor","linkType":"toString"},
        {"op":"update","id":"i15","fields":null,"evidence":{"length":2},"reconsider":{}},{"op":"update","id":["i15"],"fields":[]},
        {"op":"add","kind":"topic","text":"t2","plannedMinutes":1e999,"evidence":[[1],{"a":1},null]}]`,
    );
    const r = ai(BASE, hostile);
    expect(reasons(r)).toEqual(['invalid', 'noop', 'not_found', 'invalid', 'noop', 'not_found']);
    expect(r.changed.map((i) => [i.id, i.text, i.parentId, i.plannedMinutes, i.evidence])).toEqual([
      ['i101', 'renamed', '', 0, []],
      ['i102', 't2', '', 0, []],
    ]);
    expect(({} as { text?: string }).text).toBeUndefined();
  });

  it('does not modify its input', () => {
    const state = deepFreeze(structuredClone(BASE));
    const result = deepFreeze({
      ops: [
        { op: 'add', kind: 'fact', text: 'n', evidence: ['e'] },
        { op: 'update', id: 'i12', fields: { chosen: 'i13' }, evidence: ['e'] },
        { op: 'remove', id: 'i15' },
      ] as AiOp[],
      summary: 'i12',
    });
    expect(applyAiResult(state, result, { now: T1 }).changed).toHaveLength(3);
  });

  it('lists changed items once, in board order', () => {
    const r = ai(BASE, [
      { op: 'update', id: 'i15', fields: { text: 'i62' } },
      { op: 'add', kind: 'fact', text: 'n' },
      { op: 'update', id: 'i11', fields: { text: 'i82' } },
      { op: 'update', id: 'i15', fields: { text: 'f3' } },
    ]);
    expect(r.changed.map((i) => [i.id, i.version])).toEqual([
      ['i11', 2],
      ['i15', 3],
      ['i101', 1],
    ]);
  });
});

describe('applyHumanOp: add', () => {
  it('creates a human item with the provided fields locked', () => {
    const r = human(EMPTY, { op: 'add', kind: 'action_item', text: ' ship ', owner: '田中', detail: '  ', due: '' }, ' Aki ');
    const item = card({ id: 'i1', kind: 'action_item', text: 'ship', owner: '田中', status: 'todo', origin: 'human', lockedFields: ['text', 'owner'], createdAt: T1, updatedAt: T1, updatedBy: 'Aki' });
    expect(r).toEqual({
      state: { ...EMPTY, items: [item], itemCounter: 1 },
      outcome: { ok: true, item },
      changed: [item],
      summaryChanged: false,
      purged: [],
    });
  });

  it('locks every provided field in canonical order, and pins the position when given', () => {
    const topic = human(BASE, { op: 'add', kind: 'topic', plannedMinutes: 0, speaker: 'i12', due: 'd', status: 'pending', detail: 'i16', text: 'i11' }).changed[0]!;
    expect(topic).toMatchObject({ lockedFields: ['text', 'detail', 'status', 'due', 'speaker', 'plannedMinutes'], pos: null, status: 'pending', activeSince: '' });
    const issue = human(BASE, { op: 'add', kind: 'issue', text: 'q', parentId: 'i11', optionMode: 'xor', axis: 'ax', pos: { x: 1.5, y: -2 } }).changed[0]!;
    expect(issue).toMatchObject({ lockedFields: ['text', 'parentId', 'optionMode', 'axis'], pos: { x: 1.5, y: -2 }, optionMode: 'xor', status: 'diverging', confidence: 'high', evidence: [] });
  });

  it('defaults a new topic to pending and starts the clock of an active one', () => {
    expect(human(EMPTY, { op: 'add', kind: 'topic', text: 'i11' }).changed[0]).toMatchObject({ status: 'pending', activeSince: '', lockedFields: ['text'] });
    expect(human(EMPTY, { op: 'add', kind: 'topic', text: 'i11', status: '' }).changed[0]).toMatchObject({ status: 'pending', lockedFields: ['text'] });
    expect(human(EMPTY, { op: 'add', kind: 'topic', text: 'i11', status: 'active' }).changed[0]).toMatchObject({ status: 'active', activeSince: T1 });
  });

  it('lets humans add notes and decided issues, without a duplicate rule', () => {
    const r = human(BASE, { op: 'add', kind: 'note', text: 'i15', parentId: 'i11' });
    expect(r.changed[0]).toMatchObject({ kind: 'note', parentId: 'i11', status: '' });
    expect(human(BASE, { op: 'add', kind: 'fact', text: 'i15', parentId: 'i11' }).outcome.ok).toBe(true);
    expect(human(BASE, { op: 'add', kind: 'issue', text: 'q', status: 'decided' }).changed[0]!.status).toBe('decided');
  });

  it('ignores fields that do not exist on the kind', () => {
    const r = human(BASE, { op: 'add', kind: 'fact', text: 'n', optionMode: 'xor', axis: 'ax', plannedMinutes: 5 });
    expect(r.changed[0]).toMatchObject({ optionMode: '', axis: '', plannedMinutes: 0, lockedFields: ['text'] });
  });

  it.each([
    [{ op: 'add', kind: 'fact' }],
    [{ op: 'add', kind: 'fact', text: '  ' }],
    [{ op: 'add', kind: 'fact', text: 'i16', status: 'todo' }],
    [{ op: 'add', kind: 'fact', text: 'i16', parentId: 'i999' }],
    [{ op: 'add', kind: 'fact', text: 'i16', parentId: 'i13' }],
    [{ op: 'add', kind: 'fact', text: 'i16', parentId: 'i18' }],
    [{ op: 'add', kind: 'topic', text: 'i16', parentId: 'i11' }],
    [{ op: 'add', kind: 'option', text: 'i16' }],
    [{ op: 'add', kind: 'option', text: 'i16', parentId: 'i11' }],
    [{ op: 'add', kind: 'fact', text: 'x'.repeat(501) }],
    [{ op: 'add', kind: 'link', from: 'i13', to: 'i13', linkType: 'leads' }],
    [{ op: 'add', kind: 'link', from: 'i13', to: 'i14' }],
    [{ op: 'bogus' }],
    [null],
  ])('rejects the invalid add %j', (op) => {
    expect(human(BASE, op)).toEqual({ state: BASE, outcome: { ok: false, reason: 'invalid' }, changed: [], summaryChanged: false, purged: [] });
  });

  it('refuses to add once MAX_ITEMS live items exist, with the outcome full; tombstones do not count (N1)', () => {
    const live = Array.from({ length: MAX_ITEMS }, (_, n) => card({ id: `i${n + 1}` }));
    const tombstone = card({ id: 'i1001', deleted: true });
    const full = { ...EMPTY, items: [...live, tombstone], itemCounter: 2000 };
    expect(human(full, { op: 'add', kind: 'fact', text: 'x' })).toEqual({ state: full, outcome: { ok: false, reason: 'full' }, changed: [], summaryChanged: false, purged: [] });
    const almost = human({ ...full, items: [...live.slice(1), tombstone] }, { op: 'add', kind: 'fact', text: 'x' });
    expect(almost.outcome.ok).toBe(true);
    expect(almost.state.items).toHaveLength(MAX_ITEMS + 1);
  });

  it('refuses to restore a tombstone onto a board with MAX_ITEMS live items (N1)', () => {
    const live = Array.from({ length: MAX_ITEMS }, (_, n) => card({ id: `i${n + 1}` }));
    const tombstone = card({ id: 'i1001', deleted: true });
    const restore = { op: 'restore', id: 'i1001', baseVersion: 1 };
    expect(human({ ...EMPTY, items: [...live, tombstone] }, restore).outcome).toEqual({ ok: false, reason: 'full' });
    expect(human({ ...EMPTY, items: [...live.slice(1), tombstone] }, restore).outcome.ok).toBe(true);
    // A live item is reported as such first.
    expect(human({ ...EMPTY, items: live }, { op: 'restore', id: 'i1', baseVersion: 1 }).outcome).toEqual({ ok: false, reason: 'noop' });
  });

  it('adds links, refusing a second live one', () => {
    const first = human(BASE, { op: 'add', kind: 'link', from: 'i13', to: 'i14', linkType: 'opposes', text: 'ignored', pos: { x: 1, y: 2 } });
    expect(first.changed[0]).toMatchObject({ kind: 'link', from: 'i13', to: 'i14', linkType: 'opposes', text: '', lockedFields: [], origin: 'human', status: '' });
    expect(human(first.state, { op: 'add', kind: 'link', from: 'i14', to: 'i13', linkType: 'opposes' }).outcome).toEqual({ ok: false, reason: 'duplicate' });
    expect(human(first.state, { op: 'add', kind: 'link', from: 'i14', to: 'i13', linkType: 'supports' }).outcome.ok).toBe(true);
    const deleted = withItem(first.state, 'i101', { deleted: true });
    expect(human(deleted, { op: 'add', kind: 'link', from: 'i13', to: 'i14', linkType: 'opposes' }).outcome.ok).toBe(true);
  });

  it('names a blank editor "anonymous" and truncates long names', () => {
    expect(human(EMPTY, { op: 'add', kind: 'fact', text: 'i16' }, '  ').changed[0]!.updatedBy).toBe('anonymous');
    expect(human(EMPTY, { op: 'add', kind: 'fact', text: 'i16' }, 'n'.repeat(150)).changed[0]!.updatedBy).toBe('n'.repeat(100));
  });
});

describe('applyHumanOp: item ops', () => {
  const TARGETED: HumanOp[] = [
    { op: 'update', id: 'i15', baseVersion: 1, fields: { text: 'i16' } },
    { op: 'delete', id: 'i15', baseVersion: 1 },
    { op: 'restore', id: 'i15', baseVersion: 1 },
    { op: 'unlock', id: 'i15', baseVersion: 1, fields: ['text'] },
    { op: 'confirm', id: 'i15', baseVersion: 1 },
    { op: 'reject', id: 'i15', baseVersion: 1 },
    { op: 'dismiss_reconsider', id: 'i15', baseVersion: 1 },
    { op: 'move', id: 'i15', pos: { x: 1, y: 1 } },
    { op: 'unpin', id: 'i15' },
    { op: 'react', id: 'i15', stamp: 'like', on: true },
  ];

  it.each(TARGETED)('reports an unknown item for $op', (op) => {
    expect(human(BASE, { ...op, id: 'i999' })).toEqual({ state: BASE, outcome: { ok: false, reason: 'not_found' }, changed: [], summaryChanged: false, purged: [] });
  });

  it.each(TARGETED.slice(0, 7))('reports a conflict with the current item for a stale $op, also on tombstones', (op) => {
    expect(human(BASE, { ...op, baseVersion: 2 }).outcome).toEqual({ ok: false, reason: 'conflict', current: byId(BASE, 'i15') });
    const gone = withItem(BASE, 'i15', { deleted: true, version: 3 });
    expect(human(gone, op).outcome).toEqual({ ok: false, reason: 'conflict', current: byId(gone, 'i15') });
  });

  it.each(TARGETED.filter((op) => op.op !== 'restore'))('treats a tombstone as missing for $op', (op) => {
    expect(human(withItem(BASE, 'i15', { deleted: true }), op).outcome).toEqual({ ok: false, reason: 'not_found' });
  });

  it('deletes and restores', () => {
    const deleted = human(BASE, { op: 'delete', id: 'i15', baseVersion: 1 }, 'Aki', T2);
    expect(deleted.changed).toEqual([{ ...byId(BASE, 'i15'), deleted: true, version: 2, updatedAt: T2, updatedBy: 'Aki' }]);
    expect(deleted.state.itemCounter).toBe(100);
    const restored = human(deleted.state, { op: 'restore', id: 'i15', baseVersion: 2 });
    expect(restored.outcome).toEqual({ ok: true, item: { ...byId(BASE, 'i15'), version: 3, updatedAt: T1, updatedBy: 'Aki' } });
    expect(human(BASE, { op: 'restore', id: 'i15', baseVersion: 1 }).outcome).toEqual({ ok: false, reason: 'noop' });
  });

  it('does not restore a link that would duplicate a live one', () => {
    const state = board(...BASE.items, card({ id: 'i21', kind: 'link', from: 'i13', to: 'i14', linkType: 'leads', deleted: true }), card({ id: 'i22', kind: 'link', from: 'i13', to: 'i14', linkType: 'leads' }));
    expect(human(state, { op: 'restore', id: 'i21', baseVersion: 1 }).outcome).toEqual({ ok: false, reason: 'duplicate' });
    expect(human(withItem(state, 'i22', { deleted: true }), { op: 'restore', id: 'i21', baseVersion: 1 }).outcome.ok).toBe(true);
  });

  it('never raises the item counter above what the board already used', () => {
    const state = { ...BASE, itemCounter: 3, items: [card({ id: 'i9' })] };
    expect(human(state, { op: 'delete', id: 'i9', baseVersion: 1 }).state.itemCounter).toBe(9);
  });

  it('updates fields and locks exactly the changed ones', () => {
    const state = withItem(BASE, 'i15', { lockedFields: ['speaker'] });
    const r = human(state, { op: 'update', id: 'i15', baseVersion: 1, fields: { text: 'i15', owner: ' me ', detail: 'd' } }, 'Aki', T2);
    const next = { ...byId(state, 'i15'), owner: 'me', detail: 'd', lockedFields: ['detail', 'owner', 'speaker'], version: 2, updatedAt: T2, updatedBy: 'Aki' };
    expect(r.outcome).toEqual({ ok: true, item: next });
    expect(byId(r.state, 'i15')).toEqual(next);
  });

  it('overrides locks and may decide directly', () => {
    const state = withItem(BASE, 'i12', { lockedFields: ['status'], confidence: 'low' });
    const r = human(state, { op: 'update', id: 'i12', baseVersion: 1, fields: { status: 'decided', chosen: 'i13,i14' } });
    expect(r.changed[0]).toMatchObject({ status: 'decided', chosen: ['i13', 'i14'], confirmedBy: 'Aki', confidence: 'high', lockedFields: ['status', 'chosen'] });
    const reopened = human(r.state, { op: 'update', id: 'i12', baseVersion: 2, fields: { status: 'converging' } }, 'Bo');
    expect(reopened.changed[0]).toMatchObject({ status: 'converging', confirmedBy: '', chosen: ['i13', 'i14'] });
  });

  it('keeps who confirmed an item when unrelated fields or other statuses change', () => {
    const state = withItem(withItem(BASE, 'i12', { status: 'decided', confirmedBy: 'Aki' }), 'i13', { confirmedBy: 'Aki' });
    expect(human(state, { op: 'update', id: 'i12', baseVersion: 1, fields: { text: 'q2' } }).changed[0]!.confirmedBy).toBe('Aki');
    expect(human(state, { op: 'update', id: 'i13', baseVersion: 1, fields: { status: 'rejected' } }).changed[0]).toMatchObject({ confirmedBy: 'Aki', confidence: 'high' });
    const low = withItem(BASE, 'i12', { confidence: 'low' });
    expect(human(low, { op: 'update', id: 'i12', baseVersion: 1, fields: { status: 'tentative' } }).changed[0]).toMatchObject({ confirmedBy: '', confidence: 'low' });
  });

  it.each([
    [{ text: ' ' }],
    [{ status: 'todo' }],
    [{ parentId: 'i13' }],
    [{ rationale: 'r' }],
    [{ owner: 'ok', plannedMinutes: '5' }],
    [{ bogus: 'i16' }],
  ])('rejects the whole update when a value is invalid: %j', (fields) => {
    expect(human(BASE, { op: 'update', id: 'i15', baseVersion: 1, fields })).toEqual({ state: BASE, outcome: { ok: false, reason: 'invalid' }, changed: [], summaryChanged: false, purged: [] });
  });

  it('reports an update that changes nothing', () => {
    expect(human(BASE, { op: 'update', id: 'i15', baseVersion: 1, fields: { text: ' i15 ', parentId: 'i11' } }).outcome).toEqual({ ok: false, reason: 'noop' });
    expect(human(BASE, { op: 'update', id: 'i15', baseVersion: 1, fields: {} }).outcome).toEqual({ ok: false, reason: 'noop' });
  });

  it('keeps the topic clock on human status changes', () => {
    const r = human(BASE, { op: 'update', id: 'i11', baseVersion: 1, fields: { status: 'active', plannedMinutes: '15' } });
    expect(r.changed[0]).toMatchObject({ status: 'active', activeSince: T1, plannedMinutes: 15 });
    const done = human(r.state, { op: 'update', id: 'i11', baseVersion: 2, fields: { status: 'done' } }, 'Aki', T2);
    expect(done.changed[0]).toMatchObject({ status: 'done', activeSince: '', activeSeconds: 150 });
  });

  it('unlocks fields for the AI', () => {
    const state = withItem(BASE, 'i15', { lockedFields: ['text', 'owner', 'due'] });
    const r = human(state, { op: 'unlock', id: 'i15', baseVersion: 1, fields: ['owner', 'detail'] });
    expect(r.changed[0]).toMatchObject({ lockedFields: ['text', 'due'], version: 2 });
    expect(human(state, { op: 'unlock', id: 'i15', baseVersion: 1, fields: ['detail'] }).outcome).toEqual({ ok: false, reason: 'noop' });
    expect(human(state, { op: 'unlock', id: 'i15', baseVersion: 1, fields: [] }).outcome).toEqual({ ok: false, reason: 'noop' });
  });

  it('confirms a tentative decision: decided, locked, attributed', () => {
    const state = withItem(BASE, 'i12', { status: 'tentative', chosen: ['i13'], rationale: 'r', confidence: 'low', reconsider: 'hmm', lockedFields: ['text'] });
    const r = human(state, { op: 'confirm', id: 'i12', baseVersion: 1 }, 'Aki', T2);
    expect(r.changed).toEqual([
      { ...byId(state, 'i12'), status: 'decided', lockedFields: ['text', 'status', 'chosen', 'rationale'], confirmedBy: 'Aki', confidence: 'high', reconsider: '', version: 2, updatedAt: T2, updatedBy: 'Aki' },
    ]);
    expect(reasons(ai(r.state, [{ op: 'update', id: 'i12', fields: { status: 'diverging', chosen: '' } }]))).toEqual(['locked']);
    expect(reasons(ai(r.state, [{ op: 'remove', id: 'i12' }]))).toEqual(['locked']);
  });

  it('confirms a low-confidence item, and has nothing to confirm otherwise', () => {
    const state = withItem(withItem(BASE, 'i15', { confidence: 'low' }), 'i16', { confidence: 'low' });
    expect(human(state, { op: 'confirm', id: 'i15', baseVersion: 1 }).changed[0]).toEqual({ ...byId(BASE, 'i15'), confidence: 'high', confirmedBy: 'Aki', version: 2, updatedAt: T1, updatedBy: 'Aki' });
    expect(human(state, { op: 'confirm', id: 'i16', baseVersion: 1 }).changed[0]).toMatchObject({ status: 'diverging', confidence: 'high', confirmedBy: 'Aki', lockedFields: [] });
    expect(human(state, { op: 'confirm', id: 'i13', baseVersion: 1 }).outcome).toEqual({ ok: false, reason: 'noop' });
  });

  it('rejects a tentative decision back to converging and remembers its evidence', () => {
    const state = withItem(BASE, 'i12', { status: 'tentative', chosen: ['i13'], rationale: 'r', evidence: ['e2', 'e3'], rejectedEvidence: ['e1', 'e2'], confidence: 'low', lockedFields: ['text'] });
    const r = human(state, { op: 'reject', id: 'i12', baseVersion: 1 }, 'Aki', T2);
    expect(r.changed).toEqual([
      { ...byId(state, 'i12'), status: 'converging', chosen: [], rationale: '', rejectedEvidence: ['e1', 'e2', 'e3'], version: 2, updatedAt: T2, updatedBy: 'Aki' },
    ]);
    expect(reasons(ai(r.state, [{ op: 'update', id: 'i12', fields: { status: 'tentative' } }]))).toEqual(['rejected']);
    expect(reasons(ai(r.state, [{ op: 'update', id: 'i12', fields: { status: 'tentative' }, evidence: ['e4'] }]))).toEqual([]);
  });

  it('remembers at most MAX_REJECTED_EVIDENCE rejected ids, newest kept', () => {
    const old = Array.from({ length: 20 }, (_, n) => `e${n}`);
    const state = withItem(BASE, 'i12', { status: 'tentative', evidence: ['n1', 'n2'], rejectedEvidence: old });
    expect(human(state, { op: 'reject', id: 'i12', baseVersion: 1 }).changed[0]!.rejectedEvidence).toEqual([...old.slice(2), 'n1', 'n2']);
  });

  it('rejects a low-confidence AI item by removing it, and nothing else', () => {
    const state = board(card({ id: 'i21', confidence: 'low' }), card({ id: 'i32', confidence: 'low', origin: 'human' }), card({ id: 'i53' }));
    expect(human(state, { op: 'reject', id: 'i21', baseVersion: 1 }).changed[0]).toEqual({ ...byId(state, 'i21'), deleted: true, version: 2, updatedAt: T1, updatedBy: 'Aki' });
    expect(human(state, { op: 'reject', id: 'i32', baseVersion: 1 }).outcome).toEqual({ ok: false, reason: 'noop' });
    expect(human(state, { op: 'reject', id: 'i53', baseVersion: 1 }).outcome).toEqual({ ok: false, reason: 'noop' });
  });

  it('dismisses a reconsider suggestion', () => {
    const state = withItem(BASE, 'i12', { reconsider: 'again?' });
    expect(human(state, { op: 'dismiss_reconsider', id: 'i12', baseVersion: 1 }).changed[0]).toMatchObject({ reconsider: '', version: 2 });
    expect(human(BASE, { op: 'dismiss_reconsider', id: 'i12', baseVersion: 1 }).outcome).toEqual({ ok: false, reason: 'noop' });
  });

  it('pins and unpins a position without touching the version', () => {
    const state = withItem(BASE, 'i15', { version: 7 });
    const moved = human(state, { op: 'move', id: 'i15', pos: { x: 10, y: -20.5 } }, 'Bo', T2);
    expect(moved.changed).toEqual([{ ...byId(state, 'i15'), pos: { x: 10, y: -20.5 } }]);
    expect(byId(moved.state, 'i15').pos).toEqual({ x: 10, y: -20.5 });
    const unpinned = human(moved.state, { op: 'unpin', id: 'i15' }, 'Bo', T2);
    expect(unpinned.outcome).toEqual({ ok: true, item: byId(state, 'i15') });
    expect(human(state, { op: 'unpin', id: 'i15' }).outcome).toEqual({ ok: false, reason: 'noop' });
  });

  it('toggles the editor’s stamp without touching the version', () => {
    const state = withItem(BASE, 'i15', { reactions: { like: ['Bo'], warn: ['Cy'] } });
    const on = human(state, { op: 'react', id: 'i15', stamp: 'like', on: true }, 'Aki', T2);
    expect(on.changed).toEqual([{ ...byId(state, 'i15'), reactions: { like: ['Bo', 'Aki'], warn: ['Cy'] } }]);
    expect(human(on.state, { op: 'react', id: 'i15', stamp: 'like', on: true }).outcome).toEqual({ ok: false, reason: 'noop' });
    const off = human(on.state, { op: 'react', id: 'i15', stamp: 'like', on: false }, 'Bo');
    expect(off.changed[0]!.reactions).toEqual({ like: ['Aki'], warn: ['Cy'] });
    expect(human(state, { op: 'react', id: 'i15', stamp: 'question', on: false }).outcome).toEqual({ ok: false, reason: 'noop' });
    expect(human(state, { op: 'react', id: 'i15', stamp: 'question', on: true }).changed[0]!.reactions).toEqual({ like: ['Bo'], warn: ['Cy'], question: ['Aki'] });
  });

  it('keeps at most MAX_REACTORS names per stamp: a full list drops its oldest name for the new one (N7)', () => {
    const names = Array.from({ length: MAX_REACTORS }, (_, n) => `p${n}`);
    const state = withItem(BASE, 'i15', { reactions: { like: names } });
    const added = human(state, { op: 'react', id: 'i15', stamp: 'like', on: true });
    expect(added.outcome.ok).toBe(true);
    expect(added.changed[0]!.reactions.like).toEqual([...names.slice(1), 'Aki']);
    expect(human(state, { op: 'react', id: 'i15', stamp: 'like', on: false }, 'p3').changed[0]!.reactions.like).toHaveLength(19);
    const room = withItem(BASE, 'i15', { reactions: { like: names.slice(1) } });
    expect(human(room, { op: 'react', id: 'i15', stamp: 'like', on: true }).changed[0]!.reactions.like).toEqual([...names.slice(1), 'Aki']);
  });

  it('does not modify its input', () => {
    const state = deepFreeze(withItem(structuredClone(BASE), 'i12', { status: 'tentative', evidence: ['e'], reactions: { like: ['Bo'] } }));
    const ops: HumanOp[] = [
      { op: 'add', kind: 'fact', text: 'i16' },
      { op: 'update', id: 'i12', baseVersion: 1, fields: { text: 'i16' } },
      { op: 'confirm', id: 'i12', baseVersion: 1 },
      { op: 'reject', id: 'i12', baseVersion: 1 },
      { op: 'react', id: 'i12', stamp: 'like', on: true },
      { op: 'unlock', id: 'i12', baseVersion: 1, fields: ['text'] },
    ];
    for (const op of ops) expect(() => human(state, deepFreeze(op))).not.toThrow();
  });
});

describe('applyHumanOp: summary', () => {
  it('sets and locks the summary', () => {
    const r = human({ ...EMPTY, summary: 'old' }, { op: 'set_summary', summary: '  new  ' });
    expect(r).toEqual({ state: { ...EMPTY, summary: 'new', summaryLocked: true }, outcome: { ok: true, summary: true }, changed: [], summaryChanged: true, purged: [] });
  });

  it('locks an unchanged summary, and reports a repeat as a no-op', () => {
    const state = { ...EMPTY, summary: 'same' };
    expect(human(state, { op: 'set_summary', summary: 'same' }).state.summaryLocked).toBe(true);
    expect(human({ ...state, summaryLocked: true }, { op: 'set_summary', summary: 'same' }).outcome).toEqual({ ok: false, reason: 'noop' });
    expect(human({ ...state, summaryLocked: true }, { op: 'set_summary', summary: 'other' }).state.summary).toBe('other');
  });

  it('rejects an empty or over-long summary', () => {
    expect(human(EMPTY, { op: 'set_summary', summary: '   ' }).outcome).toEqual({ ok: false, reason: 'invalid' });
    expect(human(EMPTY, { op: 'set_summary', summary: 'x'.repeat(2001) }).outcome).toEqual({ ok: false, reason: 'invalid' });
  });

  it('unlocks the summary', () => {
    const r = human({ ...EMPTY, summary: 'i12', summaryLocked: true }, { op: 'unlock_summary' });
    expect(r).toEqual({ state: { ...EMPTY, summary: 'i12', summaryLocked: false }, outcome: { ok: true, summary: true }, changed: [], summaryChanged: true, purged: [] });
    expect(human(EMPTY, { op: 'unlock_summary' }).outcome).toEqual({ ok: false, reason: 'noop' });
  });
});

describe('validateHumanOp', () => {
  const VALID: HumanOp[] = [
    { op: 'add', kind: 'fact' },
    { op: 'add', kind: 'note', text: '' },
    {
      op: 'add',
      kind: 'issue',
      text: 't'.repeat(500),
      detail: 'd'.repeat(2000),
      status: 'tentative',
      owner: 'o'.repeat(100),
      due: 'd'.repeat(100),
      parentId: 'i1',
      optionMode: 'xor',
      axis: 'a'.repeat(100),
      speaker: 's'.repeat(100),
      plannedMinutes: 600,
      from: 'i13',
      to: 'i123456789',
      linkType: 'answers',
      pos: { x: -100000, y: 100000 },
    },
    { op: 'add', kind: 'link', parentId: '', plannedMinutes: 0, status: '', optionMode: 'any', pos: { x: 0, y: 0.5 } },
    { op: 'update', id: 'i1', baseVersion: 1, fields: {} },
    {
      op: 'update',
      id: 'i999999999',
      baseVersion: Number.MAX_SAFE_INTEGER,
      fields: {
        text: 't'.repeat(500),
        detail: 'd'.repeat(2000),
        status: 'done',
        owner: 'o'.repeat(100),
        due: 'd'.repeat(100),
        parentId: '',
        optionMode: 'any',
        axis: 'a'.repeat(100),
        chosen: Array(10).fill('i123456789').join(','),
        rationale: 'r'.repeat(2000),
        rejectedReason: 'r'.repeat(2000),
        speaker: 's'.repeat(100),
        plannedMinutes: '600',
      },
    },
    { op: 'update', id: 'i1', baseVersion: 2, fields: { chosen: '', parentId: 'i2', plannedMinutes: '0', text: '' } },
    { op: 'update', id: 'i1', baseVersion: 2, fields: { chosen: 'i3' } },
    { op: 'delete', id: 'i1', baseVersion: 1 },
    { op: 'restore', id: 'i1', baseVersion: 1 },
    { op: 'unlock', id: 'i1', baseVersion: 1, fields: [] },
    { op: 'unlock', id: 'i1', baseVersion: 1, fields: ['text', 'detail', 'status', 'owner', 'due', 'parentId', 'optionMode', 'axis', 'chosen', 'rationale', 'rejectedReason', 'speaker', 'plannedMinutes'] },
    { op: 'confirm', id: 'i1', baseVersion: 1 },
    { op: 'reject', id: 'i1', baseVersion: 1 },
    { op: 'dismiss_reconsider', id: 'i1', baseVersion: 1 },
    { op: 'move', id: 'i1', pos: { x: 1, y: 2 } },
    { op: 'unpin', id: 'i1' },
    { op: 'react', id: 'i1', stamp: 'like', on: true },
    { op: 'react', id: 'i1', stamp: 'question', on: false },
    { op: 'react', id: 'i1', stamp: 'warn', on: false },
    { op: 'set_summary', summary: 's'.repeat(2000) },
    { op: 'set_summary', summary: '' },
    { op: 'unlock_summary' },
  ];

  it.each(VALID)('accepts a well-formed $op and returns an equal, fresh op', (op) => {
    const input = structuredClone(op);
    const out = validateHumanOp(input);
    expect(out).toStrictEqual(op);
    expect(out).not.toBe(input);
  });

  it.each(KINDS)('accepts adding a %s', (kind) => {
    expect(validateHumanOp({ op: 'add', kind })).toStrictEqual({ op: 'add', kind });
  });

  it.each(['', 'pending', 'active', 'done', 'diverging', 'converging', 'tentative', 'decided', 'deferred', 'open', 'rejected', 'withdrawn', 'resolved', 'todo'])('accepts the status "%s"', (status) => {
    expect(validateHumanOp({ op: 'update', id: 'i1', baseVersion: 1, fields: { status } })).toBeDefined();
  });

  it.each(['opposes', 'supports', 'blocks', 'leads', 'answers'])('accepts the link type %s', (linkType) => {
    expect(validateHumanOp({ op: 'add', kind: 'link', linkType })).toBeDefined();
  });

  it('strips unknown top-level properties and returns fresh nested values', () => {
    const fields = { text: 'i16' };
    const pos = { x: 1, y: 2, z: 3 };
    const list: EditableField[] = ['text'];
    const update = validateHumanOp({ op: 'update', id: 'i1', baseVersion: 1, fields, extra: 1, kind: 'fact' }) as Extract<HumanOp, { op: 'update' }>;
    expect(update).toStrictEqual({ op: 'update', id: 'i1', baseVersion: 1, fields: { text: 'i16' } });
    expect(update.fields).not.toBe(fields);
    const move = validateHumanOp({ op: 'move', id: 'i1', pos, baseVersion: 1 }) as Extract<HumanOp, { op: 'move' }>;
    expect(move).toStrictEqual({ op: 'move', id: 'i1', pos: { x: 1, y: 2 } });
    const unlock = validateHumanOp({ op: 'unlock', id: 'i1', baseVersion: 1, fields: list }) as Extract<HumanOp, { op: 'unlock' }>;
    expect(unlock.fields).toEqual(list);
    expect(unlock.fields).not.toBe(list);
    expect(validateHumanOp({ op: 'add', kind: 'fact', id: 'i1', evidence: ['e'], confidence: 'low', chosen: 'i13', text: undefined })).toStrictEqual({ op: 'add', kind: 'fact' });
    expect(validateHumanOp({ op: 'unlock_summary', summary: 'i16' })).toStrictEqual({ op: 'unlock_summary' });
  });

  const add = (extra: object) => ({ op: 'add', kind: 'issue', ...extra });
  const update = (fields: unknown) => ({ op: 'update', id: 'i1', baseVersion: 1, fields });
  const INVALID: unknown[] = [
    null,
    undefined,
    'add',
    42,
    [],
    [{ op: 'unlock_summary' }],
    {},
    { op: 'bogus' },
    { op: 'constructor' },
    { op: '__proto__' },
    { op: ['add'], kind: 'fact' },
    { op: 'add' },
    { op: 'add', kind: 'bogus' },
    { op: 'add', kind: 'toString' },
    { op: 'add', kind: ['fact'] },
    { op: 'add', kind: null },
    add({ text: 7 }),
    add({ text: null }),
    add({ text: 'x'.repeat(501) }),
    add({ detail: 'x'.repeat(2001) }),
    add({ detail: {} }),
    add({ status: 'bogus' }),
    add({ status: 1 }),
    add({ owner: 'x'.repeat(101) }),
    add({ due: 'x'.repeat(101) }),
    add({ axis: 'x'.repeat(101) }),
    add({ speaker: 'x'.repeat(101) }),
    add({ speaker: ['i16'] }),
    add({ parentId: 'a b' }),
    add({ parentId: 'x'.repeat(41) }),
    add({ parentId: 7 }),
    add({ optionMode: '' }),
    add({ optionMode: 'both' }),
    add({ plannedMinutes: '5' }),
    add({ plannedMinutes: 601 }),
    add({ plannedMinutes: -1 }),
    add({ plannedMinutes: 1.5 }),
    add({ plannedMinutes: Number.NaN }),
    add({ plannedMinutes: [5] }),
    add({ from: '' }),
    add({ from: 'a.b' }),
    add({ to: 7 }),
    add({ to: '__proto__!' }),
    add({ linkType: 'likes' }),
    add({ linkType: '' }),
    add({ pos: null }),
    add({ pos: 'here' }),
    add({ pos: { x: 1 } }),
    add({ pos: { x: '1', y: 2 } }),
    add({ pos: { x: 1, y: Number.NaN } }),
    add({ pos: { x: Number.POSITIVE_INFINITY, y: 1 } }),
    add({ pos: { x: 1, y: Number.NEGATIVE_INFINITY } }),
    add({ pos: { x: 100000.5, y: 1 } }),
    add({ pos: { x: 1, y: -100001 } }),
    { op: 'update', id: 'i1', baseVersion: 1 },
    { op: 'update', baseVersion: 1, fields: {} },
    { op: 'update', id: 'i1', fields: {} },
    { op: 'update', id: '', baseVersion: 1, fields: {} },
    { op: 'update', id: 'a b', baseVersion: 1, fields: {} },
    { op: 'update', id: 'x'.repeat(41), baseVersion: 1, fields: {} },
    { op: 'update', id: 7, baseVersion: 1, fields: {} },
    { op: 'update', id: ['i1'], baseVersion: 1, fields: {} },
    { op: 'update', id: 'i1', baseVersion: 0, fields: {} },
    { op: 'update', id: 'i1', baseVersion: 1.5, fields: {} },
    { op: 'update', id: 'i1', baseVersion: '1', fields: {} },
    { op: 'update', id: 'i1', baseVersion: 2 ** 53, fields: {} },
    { op: 'update', id: 'i1', baseVersion: Number.NaN, fields: {} },
    update(null),
    update('text'),
    update(['text']),
    update({ bogus: 'i16' }),
    update({ text: 'ok', constructor: 'i16' }),
    update(JSON.parse('{"__proto__":"x"}')),
    update({ text: 7 }),
    update({ text: 'x'.repeat(501) }),
    update({ detail: 'x'.repeat(2001) }),
    update({ rationale: 'x'.repeat(2001) }),
    update({ rejectedReason: 'x'.repeat(2001) }),
    update({ owner: 'x'.repeat(101) }),
    update({ due: 'x'.repeat(101) }),
    update({ axis: 'x'.repeat(101) }),
    update({ speaker: 'x'.repeat(101) }),
    update({ status: 'bogus' }),
    update({ status: null }),
    update({ parentId: 'a/b' }),
    update({ parentId: null }),
    update({ optionMode: '' }),
    update({ chosen: 'i13,' }),
    update({ chosen: 'a' }),
    update({ chosen: 'i13,__proto__' }),
    update({ chosen: ',' }),
    update({ chosen: 'i13, i14' }),
    update({ chosen: Array(11).fill('i13').join(',') }),
    update({ chosen: `${'i1,'.repeat(205)}i1` }),
    update({ chosen: ['i13'] }),
    update({ chosen: 7 }),
    update({ plannedMinutes: 5 }),
    update({ plannedMinutes: '601' }),
    update({ plannedMinutes: '1000' }),
    update({ plannedMinutes: '-1' }),
    update({ plannedMinutes: '1.5' }),
    update({ plannedMinutes: ' 5' }),
    update({ plannedMinutes: '' }),
    { op: 'delete', id: 'i1' },
    { op: 'delete', id: '__proto__', baseVersion: 1 },
    { op: 'delete', id: 'constructor', baseVersion: 1 },
    { op: 'delete', id: 'a1', baseVersion: 1 },
    { op: 'move', id: 'i0', pos: { x: 1, y: 1 } },
    { op: 'restore', id: 'i1', baseVersion: -1 },
    { op: 'confirm', id: 'i 1', baseVersion: 1 },
    { op: 'reject', baseVersion: 1 },
    { op: 'dismiss_reconsider', id: 'i1' },
    { op: 'unlock', id: 'i1', baseVersion: 1 },
    { op: 'unlock', id: 'i1', baseVersion: 1, fields: 'text' },
    { op: 'unlock', id: 'i1', baseVersion: 1, fields: { 0: 'text', length: 1 } },
    { op: 'unlock', id: 'i1', baseVersion: 1, fields: ['text', 'bogus'] },
    { op: 'unlock', id: 'i1', baseVersion: 1, fields: ['pos'] },
    { op: 'unlock', id: 'i1', baseVersion: 1, fields: Array(14).fill('text') },
    { op: 'move', id: 'i1' },
    { op: 'move', id: 'i1', pos: { x: 1, y: 1e6 } },
    { op: 'move', pos: { x: 1, y: 1 } },
    { op: 'unpin' },
    { op: 'unpin', id: 'a b' },
    { op: 'react', id: 'i1', stamp: 'love', on: true },
    { op: 'react', id: 'i1', stamp: '__proto__', on: true },
    { op: 'react', id: 'i1', stamp: 'like' },
    { op: 'react', id: 'i1', stamp: 'like', on: 1 },
    { op: 'react', stamp: 'like', on: true },
    { op: 'set_summary' },
    { op: 'set_summary', summary: 7 },
    { op: 'set_summary', summary: 'x'.repeat(2001) },
  ];

  it.each(INVALID.map((input) => [input]))('rejects %j', (input) => {
    expect(validateHumanOp(input)).toBeUndefined();
  });
});
