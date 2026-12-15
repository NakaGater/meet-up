import { beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_AI_OPS,
  MAX_DETAIL,
  MAX_SHORT,
  MAX_TEXT,
  applyAiResult,
  applyHumanOp,
  isValidStatus,
  validateHumanOp,
  type BoardState,
} from './board.js';
import type { AiOp, AiResult, BoardItem, HumanOp, ItemKind } from './types.js';

const T0 = '2026-12-15T00:00:00.000Z';
const T1 = '2026-12-15T00:01:00.000Z';
const EMPTY: BoardState = { items: [], itemCounter: 0, summary: '', summaryLocked: false };

const ai = (state: BoardState, ops: AiOp[], summary?: string, now = T1) => applyAiResult(state, { ops, summary }, { now });
const human = (state: BoardState, op: HumanOp, editor = 'Aki', now = T1) => applyHumanOp(state, op, { now, editor });
/** State after a list of AI ops applied at T0. */
const seeded = (...ops: AiOp[]): BoardState => ai(EMPTY, ops, undefined, T0).state;
const byId = (state: BoardState, id: string): BoardItem => {
  const item = state.items.find((i) => i.id === id);
  if (!item) throw new Error(`no item ${id}`);
  return item;
};
const deepFreeze = <T>(value: T): T => {
  if (typeof value === 'object' && value !== null) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
};

describe('limits', () => {
  it('exposes the documented limits', () => {
    expect([MAX_AI_OPS, MAX_TEXT, MAX_DETAIL, MAX_SHORT]).toEqual([40, 500, 2000, 100]);
  });
});

describe('isValidStatus', () => {
  const table: Record<ItemKind, string[]> = {
    topic: ['pending', 'active', 'done'],
    decision: ['decided'],
    open_question: ['open', 'resolved'],
    action_item: ['todo', 'done'],
  };
  const all = ['pending', 'active', 'done', 'decided', 'open', 'resolved', 'todo', ''];

  it.each(Object.entries(table))('accepts exactly the vocabulary of %s', (kind, valid) => {
    expect(all.filter((s) => isValidStatus(kind as ItemKind, s))).toEqual(all.filter((s) => valid.includes(s)));
  });

  it('is false for an unknown kind, including inherited object keys', () => {
    expect(isValidStatus('bogus' as ItemKind, 'done')).toBe(false);
    expect(isValidStatus('constructor' as ItemKind, 'done')).toBe(false);
  });
});

describe('applyAiResult: add', () => {
  it('creates a fully populated item', () => {
    const r = ai(EMPTY, [{ op: 'add', kind: 'topic', text: '  予算  ' }]);
    const item: BoardItem = {
      id: 'i1',
      kind: 'topic',
      text: '予算',
      detail: '',
      status: 'active',
      owner: '',
      due: '',
      topicId: '',
      origin: 'ai',
      lockedFields: [],
      deleted: false,
      version: 1,
      updatedAt: T1,
      updatedBy: 'AI',
      order: 1,
    };
    expect(r).toEqual({
      state: { items: [item], itemCounter: 1, summary: '', summaryLocked: false },
      changed: [item],
      summaryChanged: false,
      skipped: [],
    });
  });

  it.each([
    ['topic', 'active'],
    ['decision', 'decided'],
    ['open_question', 'open'],
    ['action_item', 'todo'],
  ] as const)('defaults the status of %s to %s when absent or empty', (kind, status) => {
    const r = ai(EMPTY, [
      { op: 'add', kind, text: 'a' },
      { op: 'add', kind, text: 'b', status: '' as never },
    ]);
    expect(r.state.items.map((i) => i.status)).toEqual([status, status]);
  });

  it('numbers ids and order from the item counter', () => {
    const r = ai({ ...EMPTY, itemCounter: 7 }, [
      { op: 'add', kind: 'decision', text: 'a' },
      { op: 'add', kind: 'decision', text: 'b' },
    ]);
    expect(r.state.items.map((i) => [i.id, i.order])).toEqual([
      ['i8', 8],
      ['i9', 9],
    ]);
    expect(r.state.itemCounter).toBe(9);
  });

  it('keeps provided fields, trimmed, and a valid explicit status', () => {
    const r = ai(EMPTY, [
      { op: 'add', kind: 'action_item', text: 'ship', detail: ' d ', status: ' done ' as never, owner: ' 田中 ', due: ' 金曜 ' },
    ]);
    expect(r.state.items[0]).toMatchObject({ detail: 'd', status: 'done', owner: '田中', due: '金曜' });
  });

  it('truncates long values to their limits', () => {
    const r = ai(EMPTY, [
      { op: 'add', kind: 'action_item', text: 'x'.repeat(600), detail: 'y'.repeat(2100), owner: 'o'.repeat(150), due: 'd'.repeat(150) },
    ]);
    const item = r.state.items[0]!;
    expect([item.text, item.detail, item.owner, item.due]).toEqual(['x'.repeat(500), 'y'.repeat(2000), 'o'.repeat(100), 'd'.repeat(100)]);
  });

  it('skips invalid adds without consuming ids', () => {
    const r = ai(EMPTY, [
      { op: 'add', kind: 'topic', text: '   ' },
      { op: 'add', kind: 'nope' as ItemKind, text: 'a' },
      { op: 'add', kind: 'decision', text: 'a', status: 'todo' },
      { op: 'add', kind: 'decision', text: 42 as never },
      { op: 'add', kind: 'decision', text: 'a', status: 7 as never },
      { op: 'add', kind: 'decision', text: 'ok' },
    ]);
    expect(r.skipped).toEqual([0, 1, 2, 3, 4].map((index) => ({ index, reason: 'invalid' })));
    expect(r.state.items.map((i) => i.id)).toEqual(['i1']);
  });

  it('treats non-string optional values as absent', () => {
    const r = ai(EMPTY, [{ op: 'add', kind: 'decision', text: 'a', detail: 5 as never, owner: {} as never, due: null as never, topicId: 9 as never }]);
    expect(r.state.items[0]).toMatchObject({ detail: '', owner: '', due: '', topicId: '' });
  });

  it('skips duplicates of the same kind ignoring width, case and whitespace', () => {
    const state = seeded({ op: 'add', kind: 'decision', text: 'ＡＰＩ を v2 に移行' });
    const r = ai(state, [
      { op: 'add', kind: 'decision', text: 'api をV2に 移行' },
      { op: 'add', kind: 'decision', text: 'apiを\tv2\nに移行' },
    ]);
    expect(r.skipped).toEqual([
      { index: 0, reason: 'duplicate' },
      { index: 1, reason: 'duplicate' },
    ]);
    expect(r.state).toEqual(state);
    expect(r.changed).toEqual([]);
  });

  it('allows the same text for a different kind and different texts for the same kind', () => {
    const state = seeded({ op: 'add', kind: 'decision', text: 'same' });
    const r = ai(state, [
      { op: 'add', kind: 'open_question', text: 'same' },
      { op: 'add', kind: 'decision', text: 'other' },
    ]);
    expect(r.skipped).toEqual([]);
    expect(r.state.items).toHaveLength(3);
  });

  it('treats tombstones and earlier adds of the same batch as duplicates', () => {
    const state = human(seeded({ op: 'add', kind: 'decision', text: 'gone' }), { op: 'delete', id: 'i1', baseVersion: 1 }).state;
    const r = ai(state, [
      { op: 'add', kind: 'decision', text: 'Gone' },
      { op: 'add', kind: 'decision', text: 'new' },
      { op: 'add', kind: 'decision', text: 'NEW' },
    ]);
    expect(r.skipped).toEqual([
      { index: 0, reason: 'duplicate' },
      { index: 2, reason: 'duplicate' },
    ]);
    expect(r.changed.map((i) => i.text)).toEqual(['new']);
  });

  it('folds case by lowercasing, so "ß" and "SS" stay distinct', () => {
    const state = seeded({ op: 'add', kind: 'decision', text: 'Maß' });
    expect(ai(state, [{ op: 'add', kind: 'decision', text: 'MASS' }]).skipped).toEqual([]);
  });

  it('compares duplicates on the truncated text', () => {
    const state = seeded({ op: 'add', kind: 'decision', text: 'x'.repeat(500) });
    expect(ai(state, [{ op: 'add', kind: 'decision', text: `${'x'.repeat(500)}tail` }]).skipped).toEqual([{ index: 0, reason: 'duplicate' }]);
  });

  describe('topicId', () => {
    it('resolves a ref of an earlier add in the batch and an existing topic id', () => {
      const r = ai(EMPTY, [
        { op: 'add', kind: 'topic', text: 'T', ref: 'r1' },
        { op: 'add', kind: 'decision', text: 'via ref', topicId: 'r1' },
        { op: 'add', kind: 'decision', text: 'via id', topicId: ' i1 ' },
      ]);
      expect(r.state.items.map((i) => i.topicId)).toEqual(['', 'i1', 'i1']);
    });

    it('prefers a batch ref over a real id with the same name', () => {
      const state = seeded({ op: 'add', kind: 'topic', text: 'first' });
      const r = ai(state, [
        { op: 'add', kind: 'topic', text: 'second', ref: 'i1' },
        { op: 'add', kind: 'decision', text: 'd', topicId: 'i1' },
      ]);
      expect(byId(r.state, 'i3').topicId).toBe('i2');
    });

    it('binds the ref of a duplicate add to the existing item', () => {
      const state = seeded({ op: 'add', kind: 'topic', text: 'Budget' });
      const r = ai(state, [
        { op: 'add', kind: 'topic', text: 'budget', ref: 'r1' },
        { op: 'add', kind: 'decision', text: 'd', topicId: 'r1' },
      ]);
      expect(byId(r.state, 'i2').topicId).toBe('i1');
    });

    it('falls back to no topic when the target is unknown, deleted or not a topic', () => {
      let state = seeded({ op: 'add', kind: 'topic', text: 'dead' }, { op: 'add', kind: 'decision', text: 'not a topic' });
      state = human(state, { op: 'delete', id: 'i1', baseVersion: 1 }).state;
      const r = ai(state, [
        { op: 'add', kind: 'action_item', text: 'a', topicId: 'zzz' },
        { op: 'add', kind: 'action_item', text: 'b', topicId: 'i1' },
        { op: 'add', kind: 'action_item', text: 'c', topicId: 'i2' },
      ]);
      expect(r.changed.map((i) => i.topicId)).toEqual(['', '', '']);
      expect(r.skipped).toEqual([]);
    });

    it('never nests a topic under another topic', () => {
      const r = ai(EMPTY, [
        { op: 'add', kind: 'topic', text: 'parent', ref: 'p' },
        { op: 'add', kind: 'topic', text: 'child', topicId: 'p' },
      ]);
      expect(byId(r.state, 'i2').topicId).toBe('');
    });

    it('ignores an empty ref', () => {
      const r = ai(EMPTY, [
        { op: 'add', kind: 'topic', text: 'T', ref: '' },
        { op: 'add', kind: 'decision', text: 'd', topicId: '' },
      ]);
      expect(byId(r.state, 'i2').topicId).toBe('');
    });
  });
});

describe('applyAiResult: update', () => {
  let base: BoardState;
  beforeEach(() => {
    base = seeded(
      { op: 'add', kind: 'topic', text: 'T' },
      { op: 'add', kind: 'action_item', text: 'task', detail: 'd', owner: 'o', due: 'x' },
      { op: 'add', kind: 'topic', text: 'T2' },
    );
  });

  it('applies changed fields and bumps the version', () => {
    const r = ai(base, [{ op: 'update', id: 'i2', fields: { text: ' new ', detail: 'd2', status: 'done', owner: 'o2', due: 'x2', topicId: 'i1' } }]);
    const expected = { ...byId(base, 'i2'), text: 'new', detail: 'd2', status: 'done', owner: 'o2', due: 'x2', topicId: 'i1', version: 2, updatedAt: T1, updatedBy: 'AI' };
    expect(r.changed).toEqual([expected]);
    expect(r.state.items).toEqual([byId(base, 'i1'), expected, byId(base, 'i3')]);
    expect(r.state.itemCounter).toBe(3);
    expect(r.skipped).toEqual([]);
  });

  it('skips unknown and deleted items as not_found', () => {
    const state = human(base, { op: 'delete', id: 'i2', baseVersion: 1 }).state;
    const r = ai(state, [
      { op: 'update', id: 'nope', fields: { text: 'a' } },
      { op: 'update', id: 'i2', fields: { text: 'a' } },
    ]);
    expect(r.skipped).toEqual([
      { index: 0, reason: 'not_found' },
      { index: 1, reason: 'not_found' },
    ]);
    expect(r.state).toEqual(state);
  });

  it('never overwrites locked fields but still applies the others', () => {
    const state = human(base, { op: 'update', id: 'i2', baseVersion: 1, fields: { text: 'human text' } }).state;
    const r = ai(state, [{ op: 'update', id: 'i2', fields: { text: 'ai text', owner: 'ai owner' } }]);
    expect(byId(r.state, 'i2')).toMatchObject({ text: 'human text', owner: 'ai owner', version: 3, updatedBy: 'AI' });
    expect(r.skipped).toEqual([]);
  });

  it("reports 'locked' when only locked fields were requested", () => {
    const state = human(base, { op: 'update', id: 'i2', baseVersion: 1, fields: { text: 'human text' } }).state;
    const r = ai(state, [{ op: 'update', id: 'i2', fields: { text: 'ai text', detail: 'd' } }]);
    expect(r.skipped).toEqual([{ index: 0, reason: 'locked' }]);
    expect(r.state).toEqual(state);
  });

  it("reports 'noop' when nothing changes and no requested field is locked", () => {
    const state = human(base, { op: 'update', id: 'i2', baseVersion: 1, fields: { text: 'human text' } }).state;
    const r = ai(state, [
      { op: 'update', id: 'i2', fields: { detail: ' d ', owner: 'o' } },
      { op: 'update', id: 'i2', fields: {} },
      { op: 'update', id: 'i2', fields: 'junk' as never },
      { op: 'update', id: 'i2' } as never,
    ]);
    expect(r.skipped).toEqual([0, 1, 2, 3].map((index) => ({ index, reason: 'noop' })));
    expect(r.changed).toEqual([]);
  });

  it('drops invalid values while keeping valid ones', () => {
    const r = ai(base, [
      {
        op: 'update',
        id: 'i2',
        fields: { text: '   ', status: 'active', topicId: 'missing', detail: 5 as never, owner: 'kept', kind: 'topic' } as never,
      },
    ]);
    expect(byId(r.state, 'i2')).toEqual({ ...byId(base, 'i2'), owner: 'kept', version: 2, updatedAt: T1 });
  });

  it("reports 'noop' when every value is invalid", () => {
    const r = ai(base, [{ op: 'update', id: 'i2', fields: { text: '', status: 'bogus' } }]);
    expect(r.skipped).toEqual([{ index: 0, reason: 'noop' }]);
  });

  it('truncates updated values', () => {
    const r = ai(base, [{ op: 'update', id: 'i2', fields: { text: 'x'.repeat(501), detail: 'y'.repeat(2001), owner: 'o'.repeat(101), due: 'd'.repeat(101) } }]);
    const item = byId(r.state, 'i2');
    expect([item.text.length, item.detail.length, item.owner.length, item.due.length]).toEqual([500, 2000, 100, 100]);
  });

  it('attaches to a topic by id or batch ref and detaches with an empty id', () => {
    const attached = ai(base, [
      { op: 'add', kind: 'topic', text: 'fresh', ref: 'r' },
      { op: 'update', id: 'i2', fields: { topicId: 'r' } },
    ]);
    expect(byId(attached.state, 'i2').topicId).toBe('i4');
    const detached = ai(attached.state, [{ op: 'update', id: 'i2', fields: { topicId: '' } }]);
    expect(byId(detached.state, 'i2').topicId).toBe('');
    expect(detached.skipped).toEqual([]);
  });

  it('rejects topic targets that are deleted, not topics, or would nest topics', () => {
    const state = human(base, { op: 'delete', id: 'i3', baseVersion: 1 }).state;
    const r = ai(state, [
      { op: 'update', id: 'i2', fields: { topicId: 'i3' } },
      { op: 'update', id: 'i2', fields: { topicId: 'i2' } },
      { op: 'update', id: 'i1', fields: { topicId: 'i1' } },
      { op: 'add', kind: 'topic', text: 'T4' },
      { op: 'update', id: 'i1', fields: { topicId: 'i4' } },
    ]);
    expect(r.skipped).toEqual([0, 1, 2, 4].map((index) => ({ index, reason: 'noop' })));
  });

  it('validates the status against the kind of the item', () => {
    const r = ai(base, [
      { op: 'update', id: 'i1', fields: { status: 'pending' } },
      { op: 'update', id: 'i2', fields: { status: 'pending' } },
    ]);
    expect(byId(r.state, 'i1').status).toBe('pending');
    expect(r.skipped).toEqual([{ index: 1, reason: 'noop' }]);
  });
});

describe('applyAiResult: remove', () => {
  let base: BoardState;
  beforeEach(() => {
    base = seeded({ op: 'add', kind: 'decision', text: 'a' }, { op: 'add', kind: 'decision', text: 'b' });
  });

  it('tombstones an untouched AI item', () => {
    const r = ai(base, [{ op: 'remove', id: 'i1' }]);
    const expected = { ...byId(base, 'i1'), deleted: true, version: 2, updatedAt: T1 };
    expect(r.changed).toEqual([expected]);
    expect(r.state.items).toEqual([expected, byId(base, 'i2')]);
  });

  it('skips unknown and already deleted items', () => {
    const state = ai(base, [{ op: 'remove', id: 'i1' }]).state;
    const r = ai(state, [
      { op: 'remove', id: 'i1' },
      { op: 'remove', id: 'zzz' },
    ]);
    expect(r.skipped).toEqual([
      { index: 0, reason: 'not_found' },
      { index: 1, reason: 'not_found' },
    ]);
    expect(r.state).toEqual(state);
  });

  it('refuses to remove human-created items and items with human edits', () => {
    let state = human(base, { op: 'add', kind: 'decision', text: 'mine' }).state;
    state = human(state, { op: 'update', id: 'i1', baseVersion: 1, fields: { detail: 'edited' } }).state;
    state = human(state, { op: 'unlock', id: 'i3', baseVersion: 1, fields: ['text'] }).state;
    const r = ai(state, [
      { op: 'remove', id: 'i3' },
      { op: 'remove', id: 'i1' },
    ]);
    expect(r.skipped).toEqual([
      { index: 0, reason: 'locked' },
      { index: 1, reason: 'locked' },
    ]);
    expect(r.state).toEqual(state);
  });
});

describe('applyAiResult: batch behaviour', () => {
  it('processes at most MAX_AI_OPS ops, in order', () => {
    const ops: AiOp[] = Array.from({ length: 45 }, (_, n) => ({ op: 'add', kind: 'decision', text: `d${n}` }));
    const r = ai(EMPTY, ops);
    expect(r.state.items.map((i) => i.text)).toEqual(Array.from({ length: 40 }, (_, n) => `d${n}`));
    expect(r.state.itemCounter).toBe(40);
    expect(r.skipped).toEqual([]);
  });

  it('lists every changed item once, in its final version, in board order', () => {
    const state = seeded({ op: 'add', kind: 'decision', text: 'a' }, { op: 'add', kind: 'decision', text: 'b' });
    const r = ai(state, [
      { op: 'update', id: 'i2', fields: { detail: 'x' } },
      { op: 'add', kind: 'decision', text: 'c' },
      { op: 'update', id: 'i1', fields: { detail: 'y' } },
      { op: 'update', id: 'i2', fields: { detail: 'z' } },
      { op: 'remove', id: 'i3' },
    ]);
    expect(r.changed.map((i) => [i.id, i.version, i.detail, i.deleted])).toEqual([
      ['i1', 2, 'y', false],
      ['i2', 3, 'z', false],
      ['i3', 2, '', true],
    ]);
    expect(r.changed).toEqual(r.state.items);
  });

  it('never throws on malformed input', () => {
    const state = seeded({ op: 'add', kind: 'decision', text: 'a' });
    const r = ai(state, [null, 'x', 5, { op: 'explode', id: 'i1' }, {}, { op: 'remove' }] as never);
    expect(r.skipped).toEqual([
      { index: 0, reason: 'invalid' },
      { index: 1, reason: 'invalid' },
      { index: 2, reason: 'invalid' },
      { index: 3, reason: 'invalid' },
      { index: 4, reason: 'invalid' },
      { index: 5, reason: 'not_found' },
    ]);
    expect(r.state).toEqual(state);
    for (const junk of [null, undefined, 'x', {}, { ops: 'nope' }, { ops: { length: 1 } }]) {
      expect(applyAiResult(state, junk as unknown as AiResult, { now: T1 })).toEqual({ state, changed: [], summaryChanged: false, skipped: [] });
    }
  });

  it('does not mutate its inputs', () => {
    const state = deepFreeze(seeded({ op: 'add', kind: 'topic', text: 'T' }, { op: 'add', kind: 'decision', text: 'a' }));
    const result = deepFreeze<AiResult>({
      summary: 's',
      ops: [
        { op: 'add', kind: 'decision', text: 'b', ref: 'r' },
        { op: 'update', id: 'i2', fields: { detail: 'x' } },
        { op: 'remove', id: 'i1' },
      ],
    });
    const r = applyAiResult(state, result, { now: T1 });
    expect(r.changed).toHaveLength(3);
    expect(r.state).not.toBe(state);
  });

  it('preserves additional properties of the state object', () => {
    const state = { ...EMPTY, extra: 'kept' };
    expect(ai(state, [{ op: 'add', kind: 'decision', text: 'a' }]).state).toMatchObject({ extra: 'kept' });
  });
});

describe('applyAiResult: summary', () => {
  it('sets a new trimmed summary', () => {
    const r = ai({ ...EMPTY, summary: 'old' }, [], '  new  ');
    expect(r.state.summary).toBe('new');
    expect(r.summaryChanged).toBe(true);
    expect(r.state.summaryLocked).toBe(false);
  });

  it('truncates the summary to MAX_DETAIL', () => {
    expect(ai(EMPTY, [], 's'.repeat(2500)).state.summary).toBe('s'.repeat(2000));
  });

  it.each([
    ['absent', undefined],
    ['blank', '   '],
    ['identical', ' old '],
    ['not a string', 12 as never],
  ])('keeps the current summary when the new one is %s', (_name, summary) => {
    const r = ai({ ...EMPTY, summary: 'old' }, [], summary);
    expect(r.state.summary).toBe('old');
    expect(r.summaryChanged).toBe(false);
  });

  it('never overwrites a human-locked summary', () => {
    const r = ai({ ...EMPTY, summary: 'human', summaryLocked: true }, [], 'ai');
    expect(r.state).toEqual({ ...EMPTY, summary: 'human', summaryLocked: true });
    expect(r.summaryChanged).toBe(false);
  });
});

describe('applyHumanOp: add', () => {
  it('creates a human item locking only its text when nothing else is provided', () => {
    const r = human({ ...EMPTY, itemCounter: 4 }, { op: 'add', kind: 'open_question', text: '  誰が担当?  ' });
    const item: BoardItem = {
      id: 'i5',
      kind: 'open_question',
      text: '誰が担当?',
      detail: '',
      status: 'open',
      owner: '',
      due: '',
      topicId: '',
      origin: 'human',
      lockedFields: ['text'],
      deleted: false,
      version: 1,
      updatedAt: T1,
      updatedBy: 'Aki',
      order: 5,
    };
    expect(r).toEqual({
      state: { items: [item], itemCounter: 5, summary: '', summaryLocked: false },
      outcome: { ok: true, item },
      changed: [item],
      summaryChanged: false,
    });
  });

  it('locks every provided non-empty field', () => {
    const state = seeded({ op: 'add', kind: 'topic', text: 'T' });
    const r = human(state, { op: 'add', kind: 'action_item', text: 'task', detail: 'd', status: 'done', owner: 'o', due: 'fri', topicId: 'i1' });
    expect(byId(r.state, 'i2')).toMatchObject({
      detail: 'd',
      status: 'done',
      owner: 'o',
      due: 'fri',
      topicId: 'i1',
      lockedFields: ['text', 'detail', 'status', 'owner', 'due', 'topicId'],
    });
  });

  it('does not lock blank values or an unresolvable topic', () => {
    const r = human(EMPTY, { op: 'add', kind: 'action_item', text: 'task', detail: '  ', owner: '', due: ' ', topicId: 'nope' });
    expect(r.changed[0]).toMatchObject({ topicId: '', lockedFields: ['text'], status: 'todo' });
  });

  it('allows duplicates', () => {
    const state = seeded({ op: 'add', kind: 'decision', text: 'same' });
    const r = human(state, { op: 'add', kind: 'decision', text: 'same' });
    expect(r.outcome.ok).toBe(true);
    expect(r.state.items).toHaveLength(2);
  });

  it('truncates long values', () => {
    const r = human(EMPTY, { op: 'add', kind: 'decision', text: 'x'.repeat(501), owner: 'o'.repeat(101) });
    expect(r.changed[0]).toMatchObject({ text: 'x'.repeat(500), owner: 'o'.repeat(100) });
  });

  it.each<[string, HumanOp]>([
    ['empty text', { op: 'add', kind: 'decision', text: '  ' }],
    ['a status of another kind', { op: 'add', kind: 'decision', text: 'a', status: 'todo' }],
    ['an unknown kind', { op: 'add', kind: 'bogus' as ItemKind, text: 'a' }],
  ])('rejects %s as invalid', (_name, op) => {
    expect(human(EMPTY, op)).toEqual({ state: EMPTY, outcome: { ok: false, reason: 'invalid' }, changed: [], summaryChanged: false });
  });

  it("records a trimmed, bounded editor name and falls back to 'anonymous'", () => {
    const op: HumanOp = { op: 'add', kind: 'decision', text: 'a' };
    expect(human(EMPTY, op, '  Aki  ').changed[0]!.updatedBy).toBe('Aki');
    expect(human(EMPTY, op, 'n'.repeat(120)).changed[0]!.updatedBy).toBe('n'.repeat(100));
    expect(human(EMPTY, op, '   ').changed[0]!.updatedBy).toBe('anonymous');
  });
});

describe('applyHumanOp: update', () => {
  let base: BoardState;
  beforeEach(() => {
    base = seeded(
      { op: 'add', kind: 'topic', text: 'T' },
      { op: 'add', kind: 'action_item', text: 'task', detail: 'd' },
      { op: 'add', kind: 'decision', text: 'dec' },
    );
  });

  it('applies changes, bumps the version and locks the changed fields', () => {
    const r = human(base, { op: 'update', id: 'i2', baseVersion: 1, fields: { topicId: 'i1', text: ' new ', detail: 'd' } });
    const item = { ...byId(base, 'i2'), text: 'new', topicId: 'i1', lockedFields: ['text', 'topicId'], version: 2, updatedAt: T1, updatedBy: 'Aki' };
    expect(r).toEqual({
      state: { ...base, items: [byId(base, 'i1'), item, byId(base, 'i3')] },
      outcome: { ok: true, item },
      changed: [item],
      summaryChanged: false,
    });
  });

  it('accumulates locks in canonical field order without duplicates', () => {
    let state = human(base, { op: 'update', id: 'i2', baseVersion: 1, fields: { due: 'fri' } }).state;
    state = human(state, { op: 'update', id: 'i2', baseVersion: 2, fields: { due: 'mon', status: 'done' } }).state;
    expect(byId(state, 'i2')).toMatchObject({ lockedFields: ['status', 'due'], version: 3, due: 'mon', status: 'done' });
  });

  it('may change fields that are already locked', () => {
    const state = human(base, { op: 'update', id: 'i2', baseVersion: 1, fields: { text: 'one' } }).state;
    const r = human(state, { op: 'update', id: 'i2', baseVersion: 2, fields: { text: 'two' } });
    expect(r.changed[0]).toMatchObject({ text: 'two', lockedFields: ['text'] });
  });

  it('reports a conflict with the current item on a stale version', () => {
    const r = human(base, { op: 'update', id: 'i2', baseVersion: 2, fields: { text: 'new' } });
    expect(r).toEqual({ state: base, outcome: { ok: false, reason: 'conflict', current: byId(base, 'i2') }, changed: [], summaryChanged: false });
  });

  it('reports not_found for unknown and deleted items', () => {
    const state = human(base, { op: 'delete', id: 'i2', baseVersion: 1 }).state;
    for (const id of ['nope', 'i2']) {
      const r = human(state, { op: 'update', id, baseVersion: 2, fields: { text: 'new' } });
      expect(r).toEqual({ state, outcome: { ok: false, reason: 'not_found' }, changed: [], summaryChanged: false });
    }
  });

  it('reports noop when nothing changes', () => {
    for (const fields of [{ text: ' task ', detail: 'd' }, {}]) {
      const r = human(base, { op: 'update', id: 'i2', baseVersion: 1, fields });
      expect(r).toEqual({ state: base, outcome: { ok: false, reason: 'noop' }, changed: [], summaryChanged: false });
    }
  });

  it.each([
    ['empty text', 'i2', { text: ' ', owner: 'valid' }],
    ['a status of another kind', 'i2', { status: 'decided' }],
    ['an unknown topic', 'i2', { topicId: 'zzz' }],
    ['a non-topic parent', 'i2', { topicId: 'i3' }],
    ['a parent for a topic', 'i1', { topicId: 'i1' }],
  ])('rejects %s as invalid without applying anything', (_name, id, fields) => {
    const r = human(base, { op: 'update', id, baseVersion: 1, fields });
    expect(r).toEqual({ state: base, outcome: { ok: false, reason: 'invalid' }, changed: [], summaryChanged: false });
  });

  it('keeps the item counter when an older item is edited', () => {
    expect(human(base, { op: 'update', id: 'i1', baseVersion: 1, fields: { text: 'T!' } }).state.itemCounter).toBe(3);
  });
});

describe('applyHumanOp: delete / restore', () => {
  let base: BoardState;
  beforeEach(() => {
    base = seeded({ op: 'add', kind: 'decision', text: 'a' }, { op: 'add', kind: 'decision', text: 'b' });
  });

  it('tombstones and restores an item', () => {
    const deleted = human(base, { op: 'delete', id: 'i1', baseVersion: 1 });
    const tomb = { ...byId(base, 'i1'), deleted: true, version: 2, updatedAt: T1, updatedBy: 'Aki' };
    expect(deleted).toEqual({
      state: { ...base, items: [tomb, byId(base, 'i2')] },
      outcome: { ok: true, item: tomb },
      changed: [tomb],
      summaryChanged: false,
    });
    const restored = human(deleted.state, { op: 'restore', id: 'i1', baseVersion: 2 }, 'Bo');
    expect(restored.changed).toEqual([{ ...tomb, deleted: false, version: 3, updatedBy: 'Bo' }]);
    expect(restored.outcome).toEqual({ ok: true, item: restored.changed[0] });
  });

  it('checks existence, then version, then state', () => {
    const state = human(base, { op: 'delete', id: 'i1', baseVersion: 1 }).state;
    expect(human(state, { op: 'delete', id: 'zzz', baseVersion: 1 }).outcome).toEqual({ ok: false, reason: 'not_found' });
    expect(human(state, { op: 'delete', id: 'i1', baseVersion: 1 }).outcome).toEqual({ ok: false, reason: 'conflict', current: byId(state, 'i1') });
    expect(human(state, { op: 'delete', id: 'i1', baseVersion: 2 }).outcome).toEqual({ ok: false, reason: 'not_found' });
    expect(human(state, { op: 'restore', id: 'zzz', baseVersion: 1 }).outcome).toEqual({ ok: false, reason: 'not_found' });
    expect(human(state, { op: 'restore', id: 'i1', baseVersion: 1 }).outcome).toEqual({ ok: false, reason: 'conflict', current: byId(state, 'i1') });
    expect(human(state, { op: 'restore', id: 'i2', baseVersion: 1 })).toEqual({ state, outcome: { ok: false, reason: 'noop' }, changed: [], summaryChanged: false });
  });
});

describe('applyHumanOp: unlock', () => {
  let base: BoardState;
  beforeEach(() => {
    base = human(seeded({ op: 'add', kind: 'action_item', text: 'task' }), {
      op: 'update',
      id: 'i1',
      baseVersion: 1,
      fields: { text: 'mine', owner: 'me', due: 'fri' },
    }).state;
  });

  it('gives the named fields back to the AI', () => {
    const r = human(base, { op: 'unlock', id: 'i1', baseVersion: 2, fields: ['owner', 'detail', 'text'] }, 'Bo');
    expect(r.changed).toEqual([{ ...byId(base, 'i1'), lockedFields: ['due'], version: 3, updatedBy: 'Bo' }]);
    const after = ai(r.state, [{ op: 'update', id: 'i1', fields: { text: 'ai', due: 'ai' } }]);
    expect(byId(after.state, 'i1')).toMatchObject({ text: 'ai', due: 'fri' });
  });

  it('reports noop when no named field was locked', () => {
    for (const fields of [['detail', 'status'] as const, [] as const]) {
      const r = human(base, { op: 'unlock', id: 'i1', baseVersion: 2, fields: [...fields] });
      expect(r).toEqual({ state: base, outcome: { ok: false, reason: 'noop' }, changed: [], summaryChanged: false });
    }
  });

  it('checks existence, version and tombstones', () => {
    expect(human(base, { op: 'unlock', id: 'zzz', baseVersion: 2, fields: ['text'] }).outcome).toEqual({ ok: false, reason: 'not_found' });
    expect(human(base, { op: 'unlock', id: 'i1', baseVersion: 1, fields: ['text'] }).outcome).toEqual({ ok: false, reason: 'conflict', current: byId(base, 'i1') });
    const deleted = human(base, { op: 'delete', id: 'i1', baseVersion: 2 }).state;
    expect(human(deleted, { op: 'unlock', id: 'i1', baseVersion: 3, fields: ['text'] }).outcome).toEqual({ ok: false, reason: 'not_found' });
  });
});

describe('applyHumanOp: summary', () => {
  let base: BoardState;
  beforeEach(() => {
    base = seeded({ op: 'add', kind: 'decision', text: 'a' });
  });

  it('sets and locks the summary', () => {
    const r = human({ ...base, summary: 'ai' }, { op: 'set_summary', summary: '  mine  ' });
    expect(r).toEqual({
      state: { ...base, summary: 'mine', summaryLocked: true },
      outcome: { ok: true, summary: true },
      changed: [],
      summaryChanged: true,
    });
  });

  it('truncates the summary to MAX_DETAIL', () => {
    expect(human(base, { op: 'set_summary', summary: 's'.repeat(2001) }).state.summary).toBe('s'.repeat(2000));
  });

  it('rejects a blank summary', () => {
    const r = human(base, { op: 'set_summary', summary: '   ' });
    expect(r).toEqual({ state: base, outcome: { ok: false, reason: 'invalid' }, changed: [], summaryChanged: false });
  });

  it('locks an unchanged summary, and is a noop only when it is already locked', () => {
    const state = { ...base, summary: 'same' };
    const locked = human(state, { op: 'set_summary', summary: 'same' });
    expect(locked.state.summaryLocked).toBe(true);
    expect(locked.summaryChanged).toBe(true);
    expect(human(locked.state, { op: 'set_summary', summary: 'same' })).toEqual({
      state: locked.state,
      outcome: { ok: false, reason: 'noop' },
      changed: [],
      summaryChanged: false,
    });
    expect(human(locked.state, { op: 'set_summary', summary: 'other' }).state).toMatchObject({ summary: 'other', summaryLocked: true });
  });

  it('unlocks the summary, keeping its text', () => {
    const state = { ...base, summary: 'mine', summaryLocked: true };
    expect(human(state, { op: 'unlock_summary' })).toEqual({
      state: { ...state, summaryLocked: false },
      outcome: { ok: true, summary: true },
      changed: [],
      summaryChanged: true,
    });
    expect(human(base, { op: 'unlock_summary' })).toEqual({ state: base, outcome: { ok: false, reason: 'noop' }, changed: [], summaryChanged: false });
  });
});

describe('applyHumanOp: purity', () => {
  it('does not mutate its inputs', () => {
    let state = seeded({ op: 'add', kind: 'topic', text: 'T' }, { op: 'add', kind: 'decision', text: 'a' });
    const ops: HumanOp[] = [
      { op: 'add', kind: 'decision', text: 'b', topicId: 'i1' },
      { op: 'update', id: 'i2', baseVersion: 1, fields: { text: 'c' } },
      { op: 'unlock', id: 'i2', baseVersion: 2, fields: ['text'] },
      { op: 'delete', id: 'i2', baseVersion: 3 },
      { op: 'restore', id: 'i2', baseVersion: 4 },
      { op: 'set_summary', summary: 's' },
      { op: 'unlock_summary' },
    ];
    for (const op of ops) {
      const r = human(deepFreeze(state), deepFreeze(op));
      expect(r.outcome.ok).toBe(true);
      state = r.state;
    }
    expect(byId(state, 'i2').version).toBe(5);
  });
});

describe('validateHumanOp', () => {
  it('accepts every well-formed op and strips unknown properties', () => {
    const ops: HumanOp[] = [
      { op: 'add', kind: 'topic', text: 'a' },
      { op: 'add', kind: 'action_item', text: '', detail: 'd', status: 'done', owner: 'o', due: 'x', topicId: 'i1' },
      { op: 'update', id: 'i1', baseVersion: 3, fields: { text: 'a', detail: '', status: 's', owner: 'o', due: 'd', topicId: '' } },
      { op: 'update', id: 'i1', baseVersion: 3, fields: {} },
      { op: 'delete', id: 'i1', baseVersion: 1 },
      { op: 'restore', id: 'i1', baseVersion: 1 },
      { op: 'unlock', id: 'i1', baseVersion: 1, fields: ['text', 'detail', 'status', 'owner', 'due', 'topicId'] },
      { op: 'unlock', id: 'i1', baseVersion: 1, fields: [] },
      { op: 'set_summary', summary: '' },
      { op: 'unlock_summary' },
    ];
    for (const op of ops) {
      expect(validateHumanOp({ ...op, evil: 1 })).toStrictEqual(op);
    }
  });

  it('returns copies, not references into the input', () => {
    const fields = { text: 'a' };
    const list = ['text'];
    expect((validateHumanOp({ op: 'update', id: 'i1', baseVersion: 1, fields }) as { fields: unknown }).fields).not.toBe(fields);
    expect((validateHumanOp({ op: 'unlock', id: 'i1', baseVersion: 1, fields: list }) as { fields: unknown }).fields).not.toBe(list);
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['a string', 'add'],
    ['a number', 1],
    ['an array', []],
    ['no op', { kind: 'topic', text: 'a' }],
    ['an unknown op', { op: 'explode', id: 'i1', baseVersion: 1 }],
    ['an unknown op that looks like an update', { op: 'explode', id: 'i1', baseVersion: 1, fields: { text: 'a' } }],
    ['add: unknown kind', { op: 'add', kind: 'bogus', text: 'a' }],
    ['add: inherited kind', { op: 'add', kind: 'toString', text: 'a' }],
    ['add: non-string kind', { op: 'add', kind: ['topic'], text: 'a' }],
    ['add: missing text', { op: 'add', kind: 'topic' }],
    ['add: non-string text', { op: 'add', kind: 'topic', text: 1 }],
    ['add: status of another kind', { op: 'add', kind: 'topic', text: 'a', status: 'todo' }],
    ['add: non-string status', { op: 'add', kind: 'topic', text: 'a', status: 1 }],
    ['add: null status', { op: 'add', kind: 'topic', text: 'a', status: null }],
    ['add: non-string detail', { op: 'add', kind: 'topic', text: 'a', detail: 1 }],
    ['add: non-string owner', { op: 'add', kind: 'topic', text: 'a', owner: null }],
    ['add: non-string due', { op: 'add', kind: 'topic', text: 'a', due: {} }],
    ['add: non-string topicId', { op: 'add', kind: 'topic', text: 'a', topicId: 3 }],
    ['update: missing id', { op: 'update', baseVersion: 1, fields: {} }],
    ['update: non-string id', { op: 'update', id: 1, baseVersion: 1, fields: {} }],
    ['update: missing baseVersion', { op: 'update', id: 'i1', fields: {} }],
    ['update: fractional baseVersion', { op: 'update', id: 'i1', baseVersion: 1.5, fields: {} }],
    ['update: string baseVersion', { op: 'update', id: 'i1', baseVersion: '1', fields: {} }],
    ['update: missing fields', { op: 'update', id: 'i1', baseVersion: 1 }],
    ['update: null fields', { op: 'update', id: 'i1', baseVersion: 1, fields: null }],
    ['update: string fields', { op: 'update', id: 'i1', baseVersion: 1, fields: 'text' }],
    ['update: unknown field', { op: 'update', id: 'i1', baseVersion: 1, fields: { kind: 'topic' } }],
    ['update: non-string value', { op: 'update', id: 'i1', baseVersion: 1, fields: { text: 1 } }],
    ['delete: missing baseVersion', { op: 'delete', id: 'i1' }],
    ['delete: non-string id', { op: 'delete', id: null, baseVersion: 1 }],
    ['restore: missing id', { op: 'restore', baseVersion: 1 }],
    ['unlock: missing fields', { op: 'unlock', id: 'i1', baseVersion: 1 }],
    ['unlock: fields not an array', { op: 'unlock', id: 'i1', baseVersion: 1, fields: { text: 'a' } }],
    ['unlock: unknown field', { op: 'unlock', id: 'i1', baseVersion: 1, fields: ['text', 'kind'] }],
    ['set_summary: missing summary', { op: 'set_summary' }],
    ['set_summary: non-string summary', { op: 'set_summary', summary: 1 }],
  ])('rejects %s', (_name, input) => {
    expect(validateHumanOp(input)).toBeUndefined();
  });
});
