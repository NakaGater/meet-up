/** Second audit: text hygiene, byte budget, tombstone purge (N1), stamps (N7) and guarded options (N8). */
import { describe, expect, it } from 'vitest';
import {
  MAX_BOARD_BYTES,
  MAX_DETAIL,
  MAX_ITEMS,
  MAX_PURGE_PER_OP,
  MAX_RECONSIDER,
  MAX_TEXT,
  MAX_TOMBSTONES,
  applyAiResult,
  applyHumanOp,
  boardBytes,
  validateHumanOp,
  type BoardState,
} from './board.js';
import { T0, T1, card, meeting } from './fixture.test.helper.js';
import type { AiOp, AiResult, BoardItem, HumanOp } from './types.js';
import { toSnapshot } from './wire.js';

const cp = (...codes: number[]): string => String.fromCodePoint(...codes);
/** Zero-width space, right-to-left override, hangul filler, NUL, C1, DEL, object replacement. */
const JUNK = cp(0x200b, 0x202e, 0x3164, 0x00, 0x85, 0x7f, 0xfffc);
const EMPTY: BoardState = { items: [], itemCounter: 0, summary: '', summaryLocked: false, nextUp: '' };
const board = (...items: BoardItem[]): BoardState => ({ ...EMPTY, items, itemCounter: 5000 });
const ai = (state: BoardState, ops: unknown[], extra: Partial<AiResult> = {}, now = T1) =>
  applyAiResult(state, { ops: ops as AiOp[], ...extra }, { now });
const human = (state: BoardState, op: unknown, editor = 'Aki', now = T1) => applyHumanOp(state, op as HumanOp, { now, editor });
const reasons = (r: { skipped: Array<{ reason: string }> }) => r.skipped.map((s) => s.reason);
const ids = (items: BoardItem[]) => items.map((i) => i.id);
const at = (minute: number): string => `2026-12-15T00:${String(minute).padStart(2, '0')}:00.000Z`;

describe('text hygiene (N1)', () => {
  it('exposes the limits', () => {
    expect([MAX_BOARD_BYTES, MAX_TOMBSTONES, MAX_RECONSIDER, MAX_ITEMS, MAX_PURGE_PER_OP]).toEqual([600_000, 300, 300, 600, 25]);
  });

  it('strips invisible characters from everything the AI adds, keeping line feeds in detail only', () => {
    const r = ai(EMPTY, [
      { op: 'add', kind: 'issue', text: `${JUNK}見${JUNK}出\nし${JUNK}`, detail: `a${JUNK}\r\nb\tc`, owner: `田${JUNK}中`, due: `金\n曜`, axis: `x${JUNK}y`, speaker: `s\n${JUNK}p` },
      { op: 'add', kind: 'fact', text: JUNK },
      { op: 'add', kind: 'fact', text: ` ${JUNK} \n ` },
    ]);
    expect(r.changed).toHaveLength(1);
    expect(r.changed[0]).toMatchObject({ text: '見出し', detail: 'a\nbc', owner: '田中', due: '金曜', axis: 'xy', speaker: 'sp' });
    expect(reasons(r)).toEqual(['invalid', 'invalid']);
  });

  it('strips them from AI updates too: rationale keeps line feeds, the other fields do not', () => {
    const state = board(card({ id: 'i1', kind: 'issue', status: 'diverging', optionMode: 'any' }), card({ id: 'i2', kind: 'option', status: 'open', parentId: 'i1' }));
    const r = ai(state, [
      { op: 'update', id: 'i1', fields: { rationale: `r1${JUNK}\nr2`, text: `t1\nt2${JUNK}` }, reconsider: `again${JUNK}\nplease` },
      { op: 'update', id: 'i2', fields: { rejectedReason: `no\n${JUNK}way` } },
    ]);
    expect(r.changed[0]).toMatchObject({ rationale: 'r1\nr2', text: 't1t2', reconsider: 'againplease' });
    expect(r.changed[1]).toMatchObject({ rejectedReason: 'noway' });
  });

  it('measures the length after stripping: invisible padding neither pushes text out nor counts', () => {
    const padded = cp(0x200b).repeat(600) + 'a'.repeat(MAX_TEXT + 5);
    const r = ai(EMPTY, [{ op: 'add', kind: 'fact', text: padded, detail: cp(0x200d).repeat(3000) + 'd'.repeat(MAX_DETAIL + 5) }]);
    expect(r.changed[0]).toMatchObject({ text: 'a'.repeat(MAX_TEXT), detail: 'd'.repeat(MAX_DETAIL) });
  });

  it('cleans the summary (line feeds kept), the next step and the reconsider suggestion (capped)', () => {
    const state = board(card({ id: 'i1', kind: 'issue', status: 'diverging', optionMode: 'any' }));
    const r = ai(state, [{ op: 'update', id: 'i1', fields: {}, reconsider: `${JUNK}${'r'.repeat(MAX_RECONSIDER + 50)}` }], {
      summary: ` 一行目${JUNK}\r\n二行目 `,
      nextUp: ` 次${JUNK}\nへ `,
    });
    expect(r.state.summary).toBe('一行目\n二行目');
    expect(r.state.nextUp).toBe('次へ');
    expect(r.changed[0]!.reconsider).toBe('r'.repeat(MAX_RECONSIDER));
    expect(ai(state, [], { summary: `${JUNK}${cp(0x200b).repeat(MAX_DETAIL)}${'s'.repeat(MAX_DETAIL + 1)}` }).state.summary).toBe('s'.repeat(MAX_DETAIL));
    expect(ai(state, [], { nextUp: `${cp(0x200b).repeat(MAX_TEXT)}${'n'.repeat(MAX_TEXT + 1)}` }).state.nextUp).toBe('n'.repeat(MAX_TEXT));
    // A summary of nothing visible is no summary.
    expect(ai({ ...state, summary: 'old' }, [], { summary: JUNK })).toMatchObject({ summaryChanged: false, state: { summary: 'old' } });
  });

  it('validateHumanOp returns the cleaned strings and checks lengths after cleaning', () => {
    const z = cp(0x200b);
    expect(validateHumanOp({ op: 'add', kind: 'issue', text: `a${JUNK}\nb`, detail: `c${JUNK}\r\nd`, owner: `o${z}\n`, due: `d${z}\n`, axis: `x${z}\n`, speaker: `s${z}\n` })).toStrictEqual({
      op: 'add',
      kind: 'issue',
      text: 'ab',
      detail: 'c\nd',
      owner: 'o',
      due: 'd',
      axis: 'x',
      speaker: 's',
    });
    expect(validateHumanOp({ op: 'update', id: 'i1', baseVersion: 1, fields: { text: `a\n${z}b`, detail: `c\n${z}d`, rationale: `e\n${z}f`, rejectedReason: `g\n${z}h`, owner: `o${z}`, due: `d${z}`, axis: `x${z}`, speaker: `s${z}` } })).toStrictEqual({
      op: 'update',
      id: 'i1',
      baseVersion: 1,
      fields: { text: 'ab', detail: 'c\nd', rationale: 'e\nf', rejectedReason: 'gh', owner: 'o', due: 'd', axis: 'x', speaker: 's' },
    });
    expect(validateHumanOp({ op: 'set_summary', summary: `一${z}\n二` })).toStrictEqual({ op: 'set_summary', summary: '一\n二' });
    // 500 visible characters pass whatever invisible padding surrounds them; 501 do not.
    expect(validateHumanOp({ op: 'add', kind: 'fact', text: z.repeat(50) + 'a'.repeat(MAX_TEXT) })).toStrictEqual({ op: 'add', kind: 'fact', text: 'a'.repeat(MAX_TEXT) });
    expect(validateHumanOp({ op: 'add', kind: 'fact', text: z + 'a'.repeat(MAX_TEXT + 1) })).toBeUndefined();
    expect(validateHumanOp({ op: 'add', kind: 'fact', detail: '\n'.repeat(MAX_DETAIL) })).toBeDefined();
    expect(validateHumanOp({ op: 'add', kind: 'fact', detail: '\n'.repeat(MAX_DETAIL + 1) })).toBeUndefined();
  });

  it('stores what a human typed without the invisible characters, and refuses a text of nothing else', () => {
    const added = human(EMPTY, { op: 'add', kind: 'fact', text: `${JUNK}見え${JUNK}る`, detail: `一${JUNK}\n二` });
    expect(added.changed[0]).toMatchObject({ text: '見える', detail: '一\n二' });
    expect(human(EMPTY, { op: 'add', kind: 'fact', text: JUNK }).outcome).toEqual({ ok: false, reason: 'invalid' });
    const state = board(card({ id: 'i1' }));
    expect(human(state, { op: 'update', id: 'i1', baseVersion: 1, fields: { text: JUNK } }).outcome).toEqual({ ok: false, reason: 'invalid' });
    expect(human(state, { op: 'update', id: 'i1', baseVersion: 1, fields: { text: `i${JUNK}1` } }).outcome).toEqual({ ok: false, reason: 'noop' });
    expect(human(EMPTY, { op: 'set_summary', summary: `${JUNK}一\n二` }).state.summary).toBe('一\n二');
  });
});

describe('byte budget (N1)', () => {
  const blank = card({ id: 'i1', text: '', updatedBy: '' });

  it.each(['text', 'detail', 'rationale', 'rejectedReason', 'reconsider', 'owner', 'due', 'speaker', 'axis', 'confirmedBy', 'updatedBy'] as const)(
    'counts the UTF-8 bytes of %s',
    (field) => {
      expect(boardBytes([blank])).toBe(0);
      expect(boardBytes([{ ...blank, [field]: 'aあ🎉' }])).toBe(8);
    },
  );

  it('counts evidence, rejected evidence, chosen ids and every stamp name, over live and deleted items alike', () => {
    expect(boardBytes([{ ...blank, evidence: ['あ', 'b'] }])).toBe(4);
    expect(boardBytes([{ ...blank, rejectedEvidence: ['あ', 'b'] }])).toBe(4);
    expect(boardBytes([{ ...blank, chosen: ['i2', 'i30'] }])).toBe(5);
    expect(boardBytes([{ ...blank, reactions: { like: ['あ'], warn: ['b', 'cc'], question: [] } }])).toBe(6);
    expect(boardBytes([{ ...blank, text: 'ab' }, { ...blank, id: 'i2', text: 'cde', deleted: true }])).toBe(5);
    expect(boardBytes([])).toBe(0);
    // Ids, kinds, statuses, timestamps and positions are structure, not free text.
    expect(boardBytes([card({ id: 'i1', text: '', updatedBy: '', kind: 'link', from: 'i2', to: 'i3', linkType: 'leads', parentId: 'i9', status: '', pos: { x: 1, y: 2 } })])).toBe(0);
  });

  /** A board whose free text is exactly `bytes` bytes, in live items of at most 30,000 bytes each. */
  const filled = (bytes: number, deleted = false): BoardItem[] => {
    const items: BoardItem[] = [];
    for (let left = bytes, n = 1; left > 0; n += 1) {
      const size = Math.min(left, 30_000);
      items.push(card({ id: `i${n}`, text: '', updatedBy: '', detail: 'x'.repeat(size), deleted, updatedAt: at(n) }));
      left -= size;
    }
    return items;
  };

  it('lets a human fill the board exactly to the budget and not one byte further', () => {
    const state = board(...filled(MAX_BOARD_BYTES - 10));
    expect(boardBytes(state.items)).toBe(MAX_BOARD_BYTES - 10);
    const fits = human(state, { op: 'add', kind: 'fact', text: 'あああ' }, 'A');
    expect(fits.outcome.ok).toBe(true);
    expect(boardBytes(fits.state.items)).toBe(MAX_BOARD_BYTES);
    const over = human(state, { op: 'add', kind: 'fact', text: 'あああ' }, 'AB');
    expect(over).toEqual({ state, outcome: { ok: false, reason: 'full' }, changed: [], summaryChanged: false, purged: [] });
  });

  it('refuses a human update or stamp that would exceed the budget, and allows one that shrinks', () => {
    const state = board(...filled(MAX_BOARD_BYTES - 4), card({ id: 'i900', text: 'abc', updatedBy: 'A' }));
    expect(boardBytes(state.items)).toBe(MAX_BOARD_BYTES);
    expect(human(state, { op: 'update', id: 'i900', baseVersion: 1, fields: { text: 'abcd' } }, 'A').outcome).toEqual({ ok: false, reason: 'full' });
    expect(human(state, { op: 'react', id: 'i900', stamp: 'like', on: true }, 'A').outcome).toEqual({ ok: false, reason: 'full' });
    expect(human(state, { op: 'update', id: 'i900', baseVersion: 1, fields: { text: 'xyz' } }, 'A').outcome.ok).toBe(true);
    const shrunk = human(state, { op: 'update', id: 'i900', baseVersion: 1, fields: { text: 'ab' } }, 'A');
    expect(boardBytes(shrunk.state.items)).toBe(MAX_BOARD_BYTES - 1);
    expect(human(state, { op: 'move', id: 'i900', pos: { x: 1, y: 1 } }, 'someone else').outcome.ok).toBe(true);
  });

  it('skips AI ops that would exceed the budget as full, and applies the ones that fit', () => {
    const state = board(...filled(MAX_BOARD_BYTES - 12), card({ id: 'i900', text: 'abc', updatedBy: 'AI' }));
    expect(boardBytes(state.items)).toBe(MAX_BOARD_BYTES - 7);
    const r = ai(state, [
      { op: 'add', kind: 'fact', text: 'あああ', ref: 'N' },
      { op: 'update', id: 'N', fields: { text: 'never' } },
      { op: 'update', id: 'i900', fields: { text: 'abcdefghijk' } },
      { op: 'update', id: 'i900', fields: { text: 'abcdefghij' } },
      { op: 'add', kind: 'fact', text: 'a' },
      { op: 'update', id: 'i900', fields: { text: 'a' } },
      { op: 'add', kind: 'fact', text: 'bcdefgh' },
    ]);
    expect(reasons(r)).toEqual(['full', 'not_found', 'full', 'full']);
    expect(r.skipped.map((s) => s.index)).toEqual([0, 1, 2, 4]);
    expect(boardBytes(r.state.items)).toBe(MAX_BOARD_BYTES);
    expect(ids(r.changed)).toEqual(['i900', 'i5001']);
    expect(r.state.itemCounter).toBe(5001);
    expect(r.purged).toEqual([]);
  });

  it('binds the ref of an AI addition that did not fit to nothing: a later op cannot hit another card through it', () => {
    const state = board(...filled(MAX_BOARD_BYTES - 12), card({ id: 'i900', text: 'abc', updatedBy: 'AI' }));
    const r = ai(state, [
      { op: 'add', kind: 'fact', text: 'あああ', ref: 'N' },
      { op: 'add', kind: 'fact', text: 'a' },
      // (The card that did fit got the id the refused one would have had.)
      { op: 'update', id: 'N', fields: { text: 'b' } },
      { op: 'remove', id: 'N' },
    ]);
    expect(reasons(r)).toEqual(['full', 'not_found', 'not_found']);
    expect(r.changed).toMatchObject([{ id: 'i5001', text: 'a', deleted: false }]);
  });

  it('makes room by purging the oldest tombstones, only as many as needed', () => {
    const tombstones = [card({ id: 'i801', text: 'x'.repeat(40), updatedBy: '', deleted: true, updatedAt: at(3) }), card({ id: 'i802', text: 'y'.repeat(40), updatedBy: '', deleted: true, updatedAt: at(2) }), card({ id: 'i803', text: 'z'.repeat(40), updatedBy: '', deleted: true, updatedAt: at(4) })];
    const state = board(...filled(MAX_BOARD_BYTES - 120), ...tombstones);
    expect(boardBytes(state.items)).toBe(MAX_BOARD_BYTES);
    const one = human(state, { op: 'add', kind: 'fact', text: 'a'.repeat(39) }, 'A');
    expect(one.outcome.ok).toBe(true);
    expect(one.purged).toEqual(['i802']);
    expect(ids(one.state.items).filter((id) => ['i801', 'i802', 'i803'].includes(id))).toEqual(['i801', 'i803']);
    expect(boardBytes(one.state.items)).toBe(MAX_BOARD_BYTES);
    const two = ai(state, [{ op: 'add', kind: 'fact', text: 'a'.repeat(40) }]);
    expect(two.purged).toEqual(['i802', 'i801']);
    expect(reasons(two)).toEqual([]);
    expect(ids(two.changed)).toEqual(['i5001']);
    expect(boardBytes(two.state.items)).toBe(MAX_BOARD_BYTES - 80 + 42);
  });

  it('refuses an op that does not fit even then, but keeps what was purged for it: every attempt makes progress', () => {
    const tombstones = [card({ id: 'i801', text: 'x'.repeat(40), updatedBy: '', deleted: true, updatedAt: at(3) }), card({ id: 'i802', text: 'y'.repeat(40), updatedBy: '', deleted: true, updatedAt: at(2) })];
    const state = board(...filled(MAX_BOARD_BYTES - 80), ...tombstones);
    const refused = human(state, { op: 'add', kind: 'fact', text: 'a'.repeat(100) }, 'A');
    expect(refused.outcome).toEqual({ ok: false, reason: 'full' });
    expect(refused.changed).toEqual([]);
    expect(refused.summaryChanged).toBe(false);
    expect(refused.purged).toEqual(['i802', 'i801']);
    expect(refused.state).toEqual({ ...state, items: state.items.filter((i) => !i.deleted) });
    expect(refused.state.itemCounter).toBe(5000);
    // The same op is refused again, now with nothing left to purge and nothing changed.
    const again = human(refused.state, { op: 'add', kind: 'fact', text: 'a'.repeat(100) }, 'A');
    expect(again).toEqual({ state: refused.state, outcome: { ok: false, reason: 'full' }, changed: [], summaryChanged: false, purged: [] });
    // And a smaller one now fits.
    expect(human(refused.state, { op: 'add', kind: 'fact', text: 'a'.repeat(79) }, 'A').outcome.ok).toBe(true);

    const viaAi = ai(state, [
      { op: 'add', kind: 'fact', text: 'a'.repeat(100), ref: 'N' },
      { op: 'add', kind: 'fact', text: 'child', parentId: 'N' },
      { op: 'add', kind: 'fact', text: 'a'.repeat(70) },
    ]);
    expect(viaAi.skipped).toEqual([{ index: 0, reason: 'full' }]);
    expect(viaAi.purged).toEqual(['i802', 'i801']);
    // The ref of the refused add was never bound: the second add has no parent; the third fits the freed room.
    expect(viaAi.changed.map((i) => [i.id, i.text.length, i.parentId])).toEqual([
      ['i5001', 5, ''],
      ['i5002', 70, ''],
    ]);
    expect(viaAi.state.itemCounter).toBe(5002);
  });

  it('purges at most MAX_PURGE_PER_OP items per call, however much room is wanted', () => {
    const small = Array.from({ length: 60 }, (_, n) => card({ id: `i${n + 700}`, text: 'xx', updatedBy: '', deleted: true, updatedAt: at(n) }));
    const state = board(...filled(MAX_BOARD_BYTES - 120), ...small);
    expect(boardBytes(state.items)).toBe(MAX_BOARD_BYTES);
    const first = human(state, { op: 'add', kind: 'fact', text: 'a'.repeat(99) }, 'A');
    expect(first.outcome).toEqual({ ok: false, reason: 'full' });
    expect(first.purged).toEqual(small.slice(0, MAX_PURGE_PER_OP).map((i) => i.id));
    expect(first.state.items).toHaveLength(state.items.length - MAX_PURGE_PER_OP);
    const second = human(first.state, { op: 'add', kind: 'fact', text: 'a'.repeat(99) }, 'A');
    expect(second.outcome.ok).toBe(true);
    expect(second.purged).toEqual(small.slice(MAX_PURGE_PER_OP, 2 * MAX_PURGE_PER_OP).map((i) => i.id));
    expect(boardBytes(second.state.items)).toBe(MAX_BOARD_BYTES);
    // An op that needs exactly MAX_PURGE_PER_OP purges gets them and succeeds.
    const exact = human(state, { op: 'add', kind: 'fact', text: 'a'.repeat(2 * MAX_PURGE_PER_OP - 1) }, 'A');
    expect(exact.outcome.ok).toBe(true);
    expect(exact.purged).toHaveLength(MAX_PURGE_PER_OP);
    // One AI batch shares the same allowance between its ops.
    const batch = ai(state, [
      { op: 'add', kind: 'fact', text: 'a'.repeat(18) },
      { op: 'add', kind: 'fact', text: 'b'.repeat(98) },
      { op: 'add', kind: 'fact', text: 'c'.repeat(8) },
      { op: 'add', kind: 'fact', text: 'd' },
    ]);
    expect(batch.purged).toEqual(small.slice(0, MAX_PURGE_PER_OP).map((i) => i.id));
    expect(batch.skipped).toEqual([{ index: 1, reason: 'full' }]);
    expect(batch.changed.map((i) => i.text[0])).toEqual(['a', 'c', 'd']);
    expect(boardBytes(batch.state.items)).toBe(MAX_BOARD_BYTES - 50 + 20 + 10 + 3);
    // With the allowance used up, a later batch op that would need a purge is refused without one.
    const spent = ai(state, [
      { op: 'add', kind: 'fact', text: 'a'.repeat(48) },
      { op: 'add', kind: 'fact', text: 'b' },
    ]);
    expect(spent.purged).toHaveLength(MAX_PURGE_PER_OP);
    expect(spent.skipped).toEqual([{ index: 1, reason: 'full' }]);
  });

  it('keeps the worst-case snapshot below 3 MB (derived from the limits)', () => {
    // Every item with the largest structure it can have; the whole text budget spent on characters
    // that double in JSON; as many items as can be stored.
    const names = Array.from({ length: 20 }, () => '');
    const fat = (n: number, deleted: boolean): BoardItem =>
      card({
        id: `i${999_000_000 + n}`,
        kind: 'open_question',
        status: 'converging',
        text: '',
        updatedBy: '',
        parentId: 'i999999999',
        optionMode: 'xor',
        chosen: Array.from({ length: 10 }, () => ''),
        from: 'i999999999',
        to: 'i999999999',
        linkType: 'supports',
        evidence: ['', '', '', '', ''],
        rejectedEvidence: Array.from({ length: 20 }, () => ''),
        confidence: 'high',
        plannedMinutes: 600,
        revisits: 999_999_999,
        activeSeconds: 999_999_999,
        activeSince: T0,
        pos: { x: -99999.123456789, y: -99999.123456789 },
        reactions: { like: names, question: names, warn: names },
        origin: 'human',
        lockedFields: ['text', 'detail', 'status', 'owner', 'due', 'parentId', 'optionMode', 'axis', 'chosen', 'rationale', 'rejectedReason', 'speaker', 'plannedMinutes'],
        deleted,
        version: 999_999_999,
        order: 999_000_000 + n,
      });
    // (Purging may lag by one call's allowance: see MAX_PURGE_PER_OP.)
    const items = Array.from({ length: MAX_ITEMS + MAX_TOMBSTONES + MAX_PURGE_PER_OP }, (_, n) => fat(n, n >= MAX_ITEMS));
    const perItem = MAX_BOARD_BYTES / items.length;
    const stuffed = items.map((item) => ({ ...item, detail: '"'.repeat(perItem) }));
    expect(boardBytes(stuffed)).toBeGreaterThanOrEqual(MAX_BOARD_BYTES - items.length);
    const big = { ...meeting, title: '"'.repeat(200), summary: '"'.repeat(2000), nextUp: '"'.repeat(500) };
    const bytes = Buffer.byteLength(JSON.stringify(toSnapshot({ ...big, historyClearedAt: T0 }, stuffed, { aiPaused: 'budget', historyTruncated: true })));
    expect(bytes).toBeLessThan(3_000_000);
    // And the bound is not vacuous: the fixture is a real worst case, far above a megabyte.
    expect(bytes).toBeGreaterThan(1_500_000);
  });
});

describe('tombstone cap (N1)', () => {
  const tombstones = (count: number): BoardItem[] => Array.from({ length: count }, (_, n) => card({ id: `i${n + 1}`, deleted: true, updatedAt: at(n % 50) }));

  it('keeps MAX_TOMBSTONES tombstones untouched', () => {
    const state = board(...tombstones(MAX_TOMBSTONES - 1), card({ id: 'i900' }));
    const r = human(state, { op: 'delete', id: 'i900', baseVersion: 1 });
    expect(r.purged).toEqual([]);
    expect(r.state.items).toHaveLength(MAX_TOMBSTONES);
    expect(ids(r.changed)).toEqual(['i900']);
  });

  it('purges the oldest tombstone (by deletion time, then by order) when a human deletes one too many', () => {
    const state = board(...tombstones(MAX_TOMBSTONES), card({ id: 'i900' }));
    const r = human(state, { op: 'delete', id: 'i900', baseVersion: 1 });
    // i1, i51, i101, ... share the oldest time; the lowest order goes first.
    expect(r.purged).toEqual(['i1']);
    expect(r.state.items).toHaveLength(MAX_TOMBSTONES);
    expect(ids(r.changed)).toEqual(['i900']);
    expect(r.outcome).toMatchObject({ ok: true, item: { id: 'i900', deleted: true } });
    const again = human({ ...r.state }, { op: 'add', kind: 'fact', text: 'x' });
    expect(again.purged).toEqual([]);
  });

  it('goes by order among tombstones of the same time, wherever they stand in the list', () => {
    const state = board(...tombstones(MAX_TOMBSTONES).reverse(), card({ id: 'i900' }));
    expect(human(state, { op: 'delete', id: 'i900', baseVersion: 1 }).purged).toEqual(['i1']);
    const [first, ...rest] = tombstones(MAX_TOMBSTONES);
    const shuffled = board(...rest.slice(0, 100), first as BoardItem, ...rest.slice(100), card({ id: 'i900' }));
    expect(human(shuffled, { op: 'delete', id: 'i900', baseVersion: 1 }).purged).toEqual(['i1']);
  });

  it('takes the first in the list among tombstones that tie in both', () => {
    const [first, ...rest] = tombstones(MAX_TOMBSTONES);
    const twin = { ...(first as BoardItem), id: 'i800' };
    expect(human(board(twin, first as BoardItem, ...rest, card({ id: 'i900' })), { op: 'delete', id: 'i900', baseVersion: 1 }).purged).toEqual(['i800', 'i1']);
    expect(human(board(first as BoardItem, twin, ...rest, card({ id: 'i900' })), { op: 'delete', id: 'i900', baseVersion: 1 }).purged).toEqual(['i1', 'i800']);
  });

  it('goes by time before order', () => {
    const state = board(card({ id: 'i1', deleted: true, updatedAt: at(9) }), ...tombstones(MAX_TOMBSTONES).slice(1), card({ id: 'i777', deleted: true, updatedAt: '2026-12-14T23:59:59.000Z' }), card({ id: 'i900' }));
    const r = human(state, { op: 'delete', id: 'i900', baseVersion: 1 });
    expect(r.purged).toEqual(['i777', 'i51']);
  });

  it('purges for the AI too, and never reports a purged item as changed', () => {
    const state = board(...tombstones(MAX_TOMBSTONES), card({ id: 'i900' }), card({ id: 'i901' }));
    const r = ai(state, [{ op: 'remove', id: 'i900' }, { op: 'remove', id: 'i901' }, { op: 'add', kind: 'fact', text: 'new' }], {}, T1);
    expect(r.purged).toEqual(['i1', 'i51']);
    expect(ids(r.changed)).toEqual(['i900', 'i901', 'i5001']);
    expect(r.state.items.filter((i) => i.deleted)).toHaveLength(MAX_TOMBSTONES);
    expect(reasons(r)).toEqual([]);
  });

  it('drops an item from changed when the very op that tombstones it gets it purged', () => {
    // Every existing tombstone is newer than the deletion that happens "now" (a clock that went back).
    const later = Array.from({ length: MAX_TOMBSTONES }, (_, n) => card({ id: `i${n + 10}`, deleted: true, updatedAt: '2027-01-01T00:00:00.000Z' }));
    const state = board(card({ id: 'i1' }), card({ id: 'i2' }), ...later);
    const r = human(state, { op: 'delete', id: 'i1', baseVersion: 1 });
    expect(r.purged).toEqual(['i1']);
    expect(r.changed).toEqual([]);
    expect(r.outcome).toMatchObject({ ok: true, item: { id: 'i1', deleted: true } });
    expect(ids(r.state.items)).not.toContain('i1');
    const viaAi = ai(state, [{ op: 'remove', id: 'i1' }, { op: 'update', id: 'i2', fields: { text: 'kept' } }]);
    expect(viaAi.purged).toEqual(['i1']);
    expect(ids(viaAi.changed)).toEqual(['i2']);
  });

  it('takes a purged tombstone apart from the outside in: links, then descendants, the tombstone itself last', () => {
    const state = board(
      // Listed child-before-parent (re-parented cards): the whole group is only found by looking again.
      card({ id: 'i3', kind: 'pro', parentId: 'i4' }),
      card({ id: 'i4', kind: 'option', status: 'open', parentId: 'i5' }),
      card({ id: 'i5', kind: 'issue', status: 'diverging', optionMode: 'any', parentId: 'i6' }),
      card({ id: 'i6', kind: 'topic', status: 'done', deleted: true, updatedAt: '2026-12-01T00:00:00.000Z' }),
      card({ id: 'i7', kind: 'fact' }),
      card({ id: 'i8', kind: 'link', from: 'i3', to: 'i7', linkType: 'supports' }),
      card({ id: 'i9', kind: 'link', from: 'i7', to: 'i5', linkType: 'leads' }),
      card({ id: 'i10', kind: 'link', from: 'i7', to: 'i11', linkType: 'leads' }),
      card({ id: 'i11', kind: 'issue', status: 'decided', optionMode: 'any', chosen: ['i4'] }),
      ...Array.from({ length: MAX_TOMBSTONES }, (_, n) => card({ id: `i${n + 100}`, deleted: true, updatedAt: at(1) })),
    );
    const r = human(state, { op: 'add', kind: 'fact', text: 'x' });
    expect(r.purged).toEqual(['i8', 'i3', 'i4', 'i9', 'i5', 'i6']);
    expect(ids(r.state.items).filter((id) => Number(id.slice(1)) < 100)).toEqual(['i7', 'i10', 'i11']);
    // A stale `chosen` is left alone, like the one of a deleted option.
    expect(r.state.items.find((i) => i.id === 'i11')!.chosen).toEqual(['i4']);
    expect(r.state.items.filter((i) => i.deleted)).toHaveLength(MAX_TOMBSTONES);
  });

  it('takes a large hidden subtree apart over several calls, never leaving a card without its parent', () => {
    const hidden = Array.from({ length: 60 }, (_, n) => card({ id: `i${n + 10}`, kind: 'fact', parentId: 'i1' }));
    const state = board(
      card({ id: 'i1', kind: 'topic', status: 'done', deleted: true, updatedAt: '2026-12-01T00:00:00.000Z' }),
      ...hidden,
      ...Array.from({ length: MAX_TOMBSTONES }, (_, n) => card({ id: `i${n + 100}`, deleted: true, updatedAt: at(1) })),
    );
    const consistent = (items: BoardItem[]): boolean => items.every((i) => i.parentId === '' || items.some((p) => p.id === i.parentId));
    const first = human(state, { op: 'add', kind: 'fact', text: 'x' });
    expect(first.purged).toEqual(hidden.slice(0, MAX_PURGE_PER_OP).map((i) => i.id));
    expect(consistent(first.state.items)).toBe(true);
    const second = human(first.state, { op: 'add', kind: 'fact', text: 'y' });
    expect(second.purged).toEqual(hidden.slice(MAX_PURGE_PER_OP, 2 * MAX_PURGE_PER_OP).map((i) => i.id));
    const third = human(second.state, { op: 'add', kind: 'fact', text: 'z' });
    expect(third.purged).toEqual([...hidden.slice(2 * MAX_PURGE_PER_OP).map((i) => i.id), 'i1']);
    expect(consistent(third.state.items)).toBe(true);
    expect(third.state.items.filter((i) => i.deleted)).toHaveLength(MAX_TOMBSTONES);
    expect(human(third.state, { op: 'add', kind: 'fact', text: 'w' }).purged).toEqual([]);
  });

  it('forgets a purged card: the AI may add it again, and its id is gone for good', () => {
    const state = board(...tombstones(MAX_TOMBSTONES), card({ id: 'i900' }));
    const r = ai(state, [{ op: 'remove', id: 'i900' }, { op: 'add', kind: 'fact', text: 'i1' }, { op: 'add', kind: 'fact', text: 'i2' }]);
    expect(reasons(r)).toEqual(['duplicate']);
    expect(ids(r.changed)).toEqual(['i900', 'i5001']);
    expect(human(r.state, { op: 'restore', id: 'i1', baseVersion: 1 }).outcome).toEqual({ ok: false, reason: 'not_found' });
  });
});

describe('guarded options of a confirmed decision (N8)', () => {
  const decided = board(
    card({ id: 'i1', kind: 'issue', status: 'decided', optionMode: 'any', chosen: ['i2'], lockedFields: ['status', 'chosen', 'rationale'], confirmedBy: 'Aki' }),
    card({ id: 'i2', kind: 'option', status: 'open', parentId: 'i1' }),
    card({ id: 'i3', kind: 'option', status: 'open', parentId: 'i1' }),
    card({ id: 'i4', kind: 'issue', status: 'tentative', optionMode: 'any', chosen: ['i5'] }),
    card({ id: 'i5', kind: 'option', status: 'open', parentId: 'i4' }),
    card({ id: 'i6', kind: 'issue', status: 'diverging', optionMode: 'any' }),
  );

  it.each([
    [{ status: 'rejected' }],
    [{ status: 'withdrawn' }],
    [{ rejectedReason: 'the AI was told so' }],
    [{ text: 'something else entirely' }],
    [{ parentId: 'i6' }],
    [{ status: 'rejected', rejectedReason: 'r', text: 't', parentId: 'i6' }],
  ])('does not let the AI change %j on the chosen option of a decision a human locked', (fields) => {
    const r = ai(decided, [{ op: 'update', id: 'i2', fields }]);
    expect(reasons(r)).toEqual(['locked']);
    expect(r.state.items).toEqual(decided.items);
  });

  it('does not let the AI remove it either', () => {
    const r = ai(decided, [{ op: 'remove', id: 'i2' }]);
    expect(reasons(r)).toEqual(['locked']);
    expect(r.state.items).toEqual(decided.items);
  });

  it('still lets the AI add nuance and evidence to it', () => {
    const r = ai(decided, [{ op: 'update', id: 'i2', fields: { detail: 'more', status: 'rejected' }, evidence: ['e1'] }]);
    expect(reasons(r)).toEqual([]);
    expect(r.changed[0]).toMatchObject({ id: 'i2', detail: 'more', status: 'open', evidence: ['e1'] });
  });

  it('leaves the other options of that issue, and the options of undecided or unlocked issues, to the AI', () => {
    const r = ai(decided, [
      { op: 'update', id: 'i3', fields: { status: 'rejected', rejectedReason: 'r', text: 't' } },
      { op: 'update', id: 'i5', fields: { status: 'withdrawn', rejectedReason: 'r', text: 't', parentId: 'i6' } },
      { op: 'remove', id: 'i3' },
    ]);
    expect(reasons(r)).toEqual([]);
    expect(r.state.items.find((i) => i.id === 'i3')).toMatchObject({ status: 'rejected', rejectedReason: 'r', text: 't', deleted: true });
    expect(r.state.items.find((i) => i.id === 'i5')).toMatchObject({ status: 'withdrawn', rejectedReason: 'r', text: 't', parentId: 'i6' });
  });

  it('guards options only: another card whose id a locked issue lists is not affected', () => {
    const odd = board(card({ id: 'i1', kind: 'issue', status: 'decided', optionMode: 'any', chosen: ['i2'], lockedFields: ['status'] }), card({ id: 'i2', kind: 'fact' }));
    expect(ai(odd, [{ op: 'update', id: 'i2', fields: { text: 'changed' } }]).changed[0]!.text).toBe('changed');
    expect(reasons(ai(odd, [{ op: 'remove', id: 'i2' }]))).toEqual([]);
  });

  it('lets a human do all of it', () => {
    expect(human(decided, { op: 'update', id: 'i2', baseVersion: 1, fields: { status: 'rejected', rejectedReason: 'r', text: 't' } }).outcome.ok).toBe(true);
    expect(human(decided, { op: 'delete', id: 'i2', baseVersion: 1 }).outcome.ok).toBe(true);
  });
});
