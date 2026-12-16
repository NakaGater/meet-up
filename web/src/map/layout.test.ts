import { describe, expect, it } from 'vitest';
import type { BoardItem } from '../../../src/core/types.js';
import { c, fixedSizes, inside, link, makeView, overlaps, prng, randomBoard, t } from './fixture.test.kit.js';
import {
  ARC_HEADROOM, BRACKET_BAND, BRACKET_RISE, CARD_W, COL_GAP, COL_PITCH, EMPTY_H, EMPTY_W, FOOTER_GAP, GRID, GRID_COLUMNS, GRID_GAP, ISSUE_GAP, ISSUE_PAD,
  MIN_COLUMNS, MIN_COLUMN_AREA_H, OPTION_GAP, STACK_GAP, TOPIC_GAP, TOPIC_HEADER_H, TOPIC_PAD, UNASSIGNED_ID,
  bottom, centerOf, intersects, layoutBoard, right, snap, unionRects,
  type Layout, type Rect,
} from './layout.js';

const lay = (items: BoardItem[], heights: Record<string, number> = {}, h = 40): Layout => layoutBoard(makeView(items), fixedSizes(h, heights));
const card = (l: Layout, id: string): Rect & { pinned: boolean } => {
  const r = l.cards.get(id);
  if (!r) throw new Error(`no card ${id}`);
  return r;
};
const issue = (l: Layout, id: string) => {
  const r = l.issues.find((i) => i.id === id);
  if (!r) throw new Error(`no issue ${id}`);
  return r;
};
const frame = (l: Layout, id: string) => {
  const r = l.frames.find((f) => f.id === id);
  if (!r) throw new Error(`no frame ${id}`);
  return r;
};

/** One topic, one xor issue with two options (the first with two stickies), two loose cards. */
const BOARD_A: BoardItem[] = [
  t('t1'), c('issue', 'i1', 't1', { optionMode: 'xor' }),
  c('option', 'o1', 'i1'), c('option', 'o2', 'i1'),
  c('pro', 'p1', 'o1'), c('con', 'c1', 'o1'),
  c('fact', 'f1', 't1'), c('risk', 'r1', 't1'),
];
const ISSUE_W_3 = 3 * CARD_W + 2 * COL_GAP + 2 * ISSUE_PAD;

describe('constants', () => {
  it('uses the prototype card width and an 8px grid for every spacing constant', () => {
    expect(GRID).toBe(8);
    expect(CARD_W).toBe(224);
    expect(COL_PITCH).toBe(CARD_W + COL_GAP);
    for (const v of [CARD_W, STACK_GAP, OPTION_GAP, COL_GAP, GRID_GAP, ISSUE_PAD, ISSUE_GAP, BRACKET_BAND, BRACKET_RISE, MIN_COLUMN_AREA_H, FOOTER_GAP, TOPIC_PAD, TOPIC_GAP, TOPIC_HEADER_H, ARC_HEADROOM]) {
      expect(v % GRID).toBe(0);
    }
    expect(MIN_COLUMNS).toBe(3);
  });
});

describe('geometry helpers', () => {
  it('snaps up to the grid', () => {
    expect([0, 1, 8, 9, 44].map(snap)).toEqual([0, 8, 8, 16, 48]);
  });
  it('gives edges and centre of a rectangle', () => {
    const r = { x: 10, y: 20, w: 30, h: 50 };
    expect(right(r)).toBe(40);
    expect(bottom(r)).toBe(70);
    expect(centerOf(r)).toEqual({ x: 25, y: 45 });
  });
  it('unions rectangles and returns undefined for none', () => {
    expect(unionRects([])).toBeUndefined();
    const only = { x: 1, y: 2, w: 3, h: 4 };
    expect(unionRects([only])).toEqual(only);
    expect(unionRects([only])).not.toBe(only);
    expect(unionRects([{ x: 0, y: 0, w: 10, h: 10 }, { x: -5, y: 4, w: 6, h: 20 }, { x: 30, y: -7, w: 2, h: 3 }])).toEqual({ x: -5, y: -7, w: 37, h: 31 });
    expect(unionRects([{ x: -5, y: -7, w: 2, h: 2 }, { x: 0, y: 0, w: 10, h: 10 }])).toEqual({ x: -5, y: -7, w: 15, h: 17 });
  });
  it('detects overlap of interiors only', () => {
    const a = { x: 0, y: 0, w: 10, h: 10 };
    expect(intersects(a, { x: 9, y: 9, w: 5, h: 5 })).toBe(true);
    expect(intersects(a, { x: -4, y: -4, w: 5, h: 5 })).toBe(true);
    expect(intersects(a, { x: 10, y: 0, w: 5, h: 5 })).toBe(false);
    expect(intersects(a, { x: -5, y: 0, w: 5, h: 5 })).toBe(false);
    expect(intersects(a, { x: 0, y: 10, w: 5, h: 5 })).toBe(false);
    expect(intersects(a, { x: 0, y: -5, w: 5, h: 5 })).toBe(false);
  });
});

describe('layoutBoard: basic geometry', () => {
  it('lays an empty board out as nothing with the default bounds', () => {
    const l = lay([]);
    expect(l.frames).toEqual([]);
    expect(l.issues).toEqual([]);
    expect(l.cards.size).toBe(0);
    expect(l.bounds).toEqual({ x: 0, y: 0, w: 400, h: 304 });
    expect([EMPTY_W, EMPTY_H]).toEqual([400, 304]);
  });

  it('places a topic frame, its issue, option columns with stickies beneath, and loose cards in a grid below', () => {
    const l = lay(BOARD_A, { i1: 30, p1: 44 });
    expect(l.frames).toEqual([{ id: 't1', x: 0, y: 0, w: 832, h: 384, header: { x: 0, y: -48, w: 832, h: 48 } }]);
    expect(l.issues).toEqual([{
      id: 'i1', frameId: 't1', x: 24, y: 24, w: 784, h: 256,
      header: { x: 24, y: 24, w: 784, h: 32 },
      colsTop: 104,
      bracket: { mode: 'xor', y: 80, xs: [160, 416] },
      footer: { x: 24, y: 280, w: 784, h: 0 },
    }]);
    expect([...l.cards]).toEqual([
      ['o1', { x: 48, y: 104, w: 224, h: 40, pinned: false }],
      ['p1', { x: 48, y: 160, w: 224, h: 44, pinned: false }],
      ['c1', { x: 48, y: 216, w: 224, h: 40, pinned: false }],
      ['o2', { x: 304, y: 104, w: 224, h: 40, pinned: false }],
      ['f1', { x: 48, y: 304, w: 224, h: 40, pinned: false }],
      ['r1', { x: 304, y: 304, w: 224, h: 40, pinned: false }],
    ]);
    expect(l.bounds).toEqual({ x: 0, y: -160, w: 832, h: 544 });
  });

  it('derives every distance from the exported constants', () => {
    const l = lay(BOARD_A, { i1: 32 });
    const f = frame(l, 't1'), i = issue(l, 'i1');
    expect(f.w).toBe(ISSUE_W_3 + 2 * TOPIC_PAD);
    expect(f.header).toEqual({ x: f.x, y: f.y - TOPIC_HEADER_H, w: f.w, h: TOPIC_HEADER_H });
    expect(i.x).toBe(f.x + TOPIC_PAD);
    expect(i.y).toBe(f.y + TOPIC_PAD);
    expect(i.w).toBe(ISSUE_W_3);
    expect(i.colsTop).toBe(bottom(i.header) + BRACKET_BAND);
    expect(i.bracket?.y).toBe(i.colsTop - BRACKET_RISE);
    expect(card(l, 'o1').x).toBe(i.x + ISSUE_PAD);
    expect(card(l, 'o2').x - card(l, 'o1').x).toBe(COL_PITCH);
    expect(card(l, 'p1').y).toBe(bottom(card(l, 'o1')) + OPTION_GAP);
    expect(card(l, 'c1').y).toBe(bottom(card(l, 'p1')) + STACK_GAP);
    expect(i.footer.y).toBe(bottom(card(l, 'c1')) + STACK_GAP + FOOTER_GAP);
    expect(card(l, 'f1').y).toBe(bottom(i) + ISSUE_GAP);
    expect(bottom(f)).toBe(bottom(card(l, 'f1')) + GRID_GAP + TOPIC_PAD);
    expect(l.bounds.y).toBe(f.y - ARC_HEADROOM);
  });

  it('asks the size lookup for cards at card width and for issue headers at issue width', () => {
    const calls: string[] = [];
    const footers: string[] = [];
    layoutBoard(makeView(BOARD_A), (id, kind, width) => { calls.push(`${id}:${kind}:${width}`); return 40; },
      { footer: (id, width) => { footers.push(`${id}:${width}`); return 0; } });
    expect(calls.sort()).toEqual(['c1:con:224', 'f1:fact:224', 'i1:issue:784', 'o1:option:224', 'o2:option:224', 'p1:pro:224', 'r1:risk:224']);
    expect(footers).toEqual(['i1:784']);
  });

  it('keeps the measured height on the card but advances by the snapped height', () => {
    const l = lay(BOARD_A, { o1: 41 });
    expect(card(l, 'o1').h).toBe(41);
    expect(card(l, 'p1').y).toBe(card(l, 'o1').y + 48 + OPTION_GAP);
  });

  it('treats unusable measurements as zero height', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -20]) {
      const l = lay(BOARD_A, { o1: bad, i1: bad });
      expect(card(l, 'o1').h).toBe(0);
      expect(card(l, 'p1').y).toBe(card(l, 'o1').y + OPTION_GAP);
      expect(issue(l, 'i1').header.h).toBe(0);
      const withFooter = layoutBoard(makeView(BOARD_A), fixedSizes(40), { footer: () => bad });
      expect(issue(withFooter, 'i1').footer.h).toBe(0);
    }
  });

  it('reserves the decision footer at the bottom of the issue and pushes later content down', () => {
    const plain = lay(BOARD_A);
    const l = layoutBoard(makeView(BOARD_A), fixedSizes(40), { footer: () => 50 });
    const i = issue(l, 'i1');
    expect(i.footer).toEqual({ x: i.x, y: issue(plain, 'i1').footer.y, w: i.w, h: 56 });
    expect(bottom(i)).toBe(bottom(i.footer));
    expect(i.h).toBe(issue(plain, 'i1').h + 56);
    expect(card(l, 'f1').y).toBe(card(plain, 'f1').y + 56);
    expect(card(l, 'o1')).toEqual(card(plain, 'o1'));
  });

  it('gives an issue without options a minimum column area', () => {
    const l = lay([t('t1'), c('issue', 'i1', 't1'), c('issue', 'i2', 't1')], { i1: 32, i2: 32 });
    const i1 = issue(l, 'i1'), i2 = issue(l, 'i2');
    expect(i1.h).toBe(32 + BRACKET_BAND + MIN_COLUMN_AREA_H + FOOTER_GAP);
    expect(i1.bracket).toBeNull();
    expect(i2.y).toBe(bottom(i1) + ISSUE_GAP);
    expect(i2.x).toBe(i1.x);
    expect(i2.h).toBe(i1.h);
    expect(i2.frameId).toBe('t1');
  });

  it('uses the tallest column, not the minimum area, once a column outgrows it', () => {
    const short = lay([t('t1'), c('issue', 'i1', 't1'), c('option', 'o1', 'i1')], { i1: 32, o1: 16 });
    expect(issue(short, 'i1').h).toBe(32 + BRACKET_BAND + MIN_COLUMN_AREA_H + FOOTER_GAP);
    const tall = lay([t('t1'), c('issue', 'i1', 't1'), c('option', 'o1', 'i1'), c('option', 'o2', 'i1')], { i1: 32, o1: 16, o2: 96 });
    expect(issue(tall, 'i1').h).toBe(32 + BRACKET_BAND + 96 + OPTION_GAP + FOOTER_GAP);
  });

  it('widens a topic to its widest issue and puts topics left to right with a gap', () => {
    const l = lay([
      t('t1'), t('t2'), t('t3'),
      c('issue', 'i1', 't1'), c('option', 'a', 'i1'), c('option', 'b', 'i1'), c('option', 'd', 'i1'), c('option', 'e', 'i1'),
      c('issue', 'i2', 't1'), c('option', 'f', 'i2'),
      c('issue', 'i3', 't2'), c('option', 'g', 'i3'),
    ]);
    const w4 = 4 * COL_PITCH - COL_GAP + 2 * ISSUE_PAD;
    expect(issue(l, 'i1').w).toBe(w4);
    expect(issue(l, 'i2').w).toBe(w4);
    expect(card(l, 'e').x).toBe(issue(l, 'i1').x + ISSUE_PAD + 3 * COL_PITCH);
    expect(l.frames.map((f) => f.id)).toEqual(['t1', 't2', 't3']);
    expect(frame(l, 't1').w).toBe(w4 + 2 * TOPIC_PAD);
    expect(frame(l, 't2').x).toBe(right(frame(l, 't1')) + TOPIC_GAP);
    expect(frame(l, 't2').w).toBe(ISSUE_W_3 + 2 * TOPIC_PAD);
    expect(frame(l, 't3').x).toBe(right(frame(l, 't2')) + TOPIC_GAP);
    expect(frame(l, 't3').h).toBe(2 * TOPIC_PAD);
    expect(issue(l, 'i3').x).toBe(frame(l, 't2').x + TOPIC_PAD);
    expect(card(l, 'g').x).toBe(issue(l, 'i3').x + ISSUE_PAD);
  });

  it('fills the loose-card grid row by row, wrapping at the column count, each row as tall as its tallest card', () => {
    const l = lay([t('t1'), c('fact', 'a', 't1'), c('risk', 'b', 't1'), c('open_question', 'd', 't1'), c('action_item', 'e', 't1'), c('parking', 'f', 't1'), c('note', 'g', 't1'), c('note', 'h', 't1')], { b: 100, e: 20 });
    const x0 = TOPIC_PAD + ISSUE_PAD;
    expect(['a', 'b', 'd', 'e', 'f', 'g', 'h'].map((id) => [card(l, id).x, card(l, id).y])).toEqual([
      [x0, 24], [x0 + COL_PITCH, 24], [x0 + 2 * COL_PITCH, 24],
      [x0, 24 + 104 + GRID_GAP], [x0 + COL_PITCH, 144], [x0 + 2 * COL_PITCH, 144],
      [x0, 144 + 40 + GRID_GAP],
    ]);
    expect(frame(l, 't1').h).toBe(200 + 40 + GRID_GAP + TOPIC_PAD);
  });

  it('keeps the loose grid three columns wide even when the topic widens for more options', () => {
    const l = lay([t('t1'), c('issue', 'i1', 't1'), c('option', 'o1', 'i1'), c('option', 'o2', 'i1'), c('option', 'o3', 'i1'), c('option', 'o4', 'i1'),
      c('fact', 'a', 't1'), c('fact', 'b', 't1'), c('fact', 'd', 't1'), c('fact', 'e', 't1'), c('fact', 'f', 't1')]);
    expect(GRID_COLUMNS).toBe(MIN_COLUMNS);
    expect(card(l, 'd')).toMatchObject({ x: card(l, 'o3').x, y: card(l, 'a').y });
    expect(card(l, 'e')).toMatchObject({ x: card(l, 'a').x, y: card(l, 'a').y + 40 + GRID_GAP });
    expect(card(l, 'f').x).toBe(card(l, 'o2').x);
  });

  it('puts cards that hang directly off an issue in a grid below its columns, inside the issue', () => {
    const l = lay([t('t1'), c('issue', 'i1', 't1'), c('pro', 'p0', 'i1'), c('option', 'o1', 'i1'), c('con', 'c0', 'i1'), c('fact', 'f0', 'i1'), c('risk', 'r0', 'i1'), c('pro', 'p1', 'o1')], { i1: 32, c0: 60 });
    const i = issue(l, 'i1');
    const top = bottom(card(l, 'p1')) + STACK_GAP;
    expect(card(l, 'p0')).toMatchObject({ x: i.x + ISSUE_PAD, y: top });
    expect(card(l, 'c0')).toMatchObject({ x: i.x + ISSUE_PAD + COL_PITCH, y: top });
    expect(card(l, 'f0')).toMatchObject({ x: i.x + ISSUE_PAD + 2 * COL_PITCH, y: top });
    expect(card(l, 'r0')).toMatchObject({ x: i.x + ISSUE_PAD, y: top + 64 + GRID_GAP });
    expect(i.footer.y).toBe(bottom(card(l, 'r0')) + GRID_GAP + FOOTER_GAP);
    expect(inside(card(l, 'r0'), i)).toBe(true);
  });

  it('stacks nested cards of an option in depth-first order', () => {
    const l = lay([t('t1'), c('issue', 'i1', 't1'), c('option', 'o1', 'i1'), c('pro', 'p1', 'o1'), c('con', 'c1', 'o1'), c('note', 'n1', 'p1')]);
    expect(['o1', 'p1', 'n1', 'c1'].map((id) => card(l, id).y)).toEqual([card(l, 'o1').y, card(l, 'o1').y + 56, card(l, 'o1').y + 104, card(l, 'o1').y + 152]);
    expect(new Set(['o1', 'p1', 'n1', 'c1'].map((id) => card(l, id).x)).size).toBe(1);
  });

  it('never lays out containers or links as cards, nor whatever hangs off a misplaced container', () => {
    const view = makeView([t('t1'), c('issue', 'i1', 't1'), c('option', 'o1', 'i1'), c('fact', 'f1', 't1'), link('l1', 'supports', 'f1', 'o1')]);
    const stray = makeView([c('issue', 'i9'), c('option', 'o9', 'i9'), t('t9'), c('fact', 'f9', 't9')]);
    view.topics[0]?.children[0]?.children[0]?.children.push(...stray.unassigned, ...stray.topics);
    view.topics[0]?.children[0]?.children.push(...stray.topics);
    view.unassigned.push({ item: link('l1', 'supports', 'f1', 'o1'), children: [] });
    const l = layoutBoard(view, fixedSizes(40));
    expect([...l.cards.keys()]).toEqual(['o1', 'f1']);
    expect(l.issues.map((i) => i.id)).toEqual(['i1']);
    expect(l.frames.map((f) => f.id)).toEqual(['t1']);
  });
});

describe('layoutBoard: 未分類 frame', () => {
  it('collects issues and cards without a topic in a frame after the last topic', () => {
    const l = lay([t('t1'), c('issue', 'i1'), c('option', 'o1', 'i1'), c('note', 'n1'), c('fact', 'f1')], { i1: 32 });
    expect(l.frames.map((f) => f.id)).toEqual(['t1', UNASSIGNED_ID]);
    const f = frame(l, UNASSIGNED_ID);
    expect(f.x).toBe(right(frame(l, 't1')) + TOPIC_GAP);
    expect(f.y).toBe(0);
    expect(issue(l, 'i1')).toMatchObject({ frameId: UNASSIGNED_ID, x: f.x + TOPIC_PAD, y: TOPIC_PAD });
    expect(card(l, 'n1')).toMatchObject({ x: f.x + TOPIC_PAD + ISSUE_PAD, y: bottom(issue(l, 'i1')) + ISSUE_GAP });
    expect(card(l, 'f1').x).toBe(card(l, 'n1').x + COL_PITCH);
    expect(UNASSIGNED_ID).toBe('*');
  });

  it('exists for a lone unassigned card and for a lone unassigned issue', () => {
    expect(lay([c('note', 'n1')]).frames.map((f) => f.id)).toEqual([UNASSIGNED_ID]);
    expect(lay([c('issue', 'i1')]).frames.map((f) => f.id)).toEqual([UNASSIGNED_ID]);
  });

  it('does not exist when nothing flows into it', () => {
    expect(lay([t('t1')]).frames.map((f) => f.id)).toEqual(['t1']);
    const l = lay([t('t1'), c('note', 'n1', '', { pos: { x: 5, y: 7 } })]);
    expect(l.frames.map((f) => f.id)).toEqual(['t1']);
    expect(card(l, 'n1')).toEqual({ x: 5, y: 7, w: CARD_W, h: 40, pinned: true });
  });
});

describe('layoutBoard: pinned cards', () => {
  it('places a pinned card exactly at its position with its measured height, after all flow cards', () => {
    const l = lay([t('t1'), c('fact', 'a', 't1', { pos: { x: -333, y: 1001 } }), c('fact', 'b', 't1')], { a: 45 });
    expect(card(l, 'a')).toEqual({ x: -333, y: 1001, w: CARD_W, h: 45, pinned: true });
    expect([...l.cards.keys()]).toEqual(['b', 'a']);
    expect(card(l, 'b')).toMatchObject({ x: TOPIC_PAD + ISSUE_PAD, y: TOPIC_PAD, pinned: false });
  });

  it('extends the bounds to pinned cards anywhere, and uses the card alone when nothing else exists', () => {
    const l = lay([t('t1'), c('fact', 'a', 't1', { pos: { x: -500, y: 2000 } })]);
    expect(l.bounds).toEqual({ x: -500, y: -ARC_HEADROOM, w: 500 + frame(l, 't1').w, h: ARC_HEADROOM + 2040 });
    expect(lay([c('note', 'n', '', { pos: { x: 16, y: 24 } })]).bounds).toEqual({ x: 16, y: 24, w: CARD_W, h: 40 });
  });

  it('gives a pinned option without flow stickies no column, so its neighbours close up', () => {
    const l = lay([t('t1'), c('issue', 'i1', 't1', { optionMode: 'any' }), c('option', 'o1', 'i1', { pos: { x: 900, y: 900 } }), c('option', 'o2', 'i1'), c('option', 'o3', 'i1'),
      c('pro', 'p1', 'o1', { pos: { x: 0, y: 0 } })]);
    expect(card(l, 'o2').x).toBe(issue(l, 'i1').x + ISSUE_PAD);
    expect(issue(l, 'i1').bracket).toEqual({ mode: 'any', y: issue(l, 'i1').colsTop - BRACKET_RISE, xs: [centerOf(card(l, 'o2')).x, centerOf(card(l, 'o3')).x] });
  });

  it('keeps the column of a pinned option that still has flow stickies, without bracketing it', () => {
    const l = lay([t('t1'), c('issue', 'i1', 't1', { optionMode: 'xor' }), c('option', 'o1', 'i1', { pos: { x: 900, y: 900 } }), c('option', 'o2', 'i1'), c('pro', 'p1', 'o1'), c('pro', 'p2', 'o1')]);
    const i = issue(l, 'i1');
    expect(card(l, 'p1')).toMatchObject({ x: i.x + ISSUE_PAD, y: i.colsTop });
    expect(card(l, 'p2').y).toBe(i.colsTop + 40 + STACK_GAP);
    expect(card(l, 'o2').x).toBe(i.x + ISSUE_PAD + COL_PITCH);
    expect(i.bracket).toBeNull();
  });

  it('brackets only issues with a mode and at least two flow options', () => {
    const two = [c('option', 'o1', 'i1'), c('option', 'o2', 'i1')];
    expect(issue(lay([t('t1'), c('issue', 'i1', 't1', { optionMode: '' }), ...two]), 'i1').bracket).toBeNull();
    expect(issue(lay([t('t1'), c('issue', 'i1', 't1', { optionMode: 'xor' }), c('option', 'o1', 'i1')]), 'i1').bracket).toBeNull();
    expect(issue(lay([t('t1'), c('issue', 'i1', 't1', { optionMode: 'any' }), ...two]), 'i1').bracket?.mode).toBe('any');
  });

  it('counts only flow columns when deciding the width of a topic', () => {
    const pos = { x: 0, y: -900 };
    const l = lay([t('t1'), c('issue', 'i1', 't1'), c('option', 'a', 'i1'), c('option', 'b', 'i1'), c('option', 'd', 'i1'), c('option', 'e', 'i1', { pos })]);
    expect(issue(l, 'i1').w).toBe(ISSUE_W_3);
  });
});

const SEEDS = Array.from({ length: 40 }, (_, k) => k + 1);
const run = (items: BoardItem[], sizes: ReturnType<typeof randomBoard>['sizes']): Layout =>
  layoutBoard(makeView(items), (id, kind, w) => sizes(id, kind, w) ?? 52);
const topicOf = (items: BoardItem[], id: string): string => {
  const byId = new Map(items.map((i) => [i.id, i]));
  let cur = byId.get(id);
  while (cur && cur.parentId !== '') cur = byId.get(cur.parentId);
  return cur?.kind === 'topic' ? cur.id : UNASSIGNED_ID;
};

describe('layoutBoard: invariants on random boards', () => {
  it('is deterministic', () => {
    for (const seed of SEEDS) {
      const { items, sizes } = randomBoard(seed, 0.15);
      const a = run(items, sizes), b = run(items, sizes);
      expect([...a.cards]).toEqual([...b.cards]);
      expect(a.frames).toEqual(b.frames);
      expect(a.issues).toEqual(b.issues);
      expect(a.bounds).toEqual(b.bounds);
    }
  });

  it('places every visible card exactly once, and never overlaps two flow cards', () => {
    let pairs = 0;
    for (const seed of SEEDS) {
      const { items, sizes } = randomBoard(seed, 0.15);
      const l = run(items, sizes);
      const expected = items.filter((i) => i.kind !== 'topic' && i.kind !== 'issue').map((i) => i.id).sort();
      expect([...l.cards.keys()].sort()).toEqual(expected);
      const flow = [...l.cards.values()].filter((r) => !r.pinned);
      for (let i = 0; i < flow.length; i++) for (let j = i + 1; j < flow.length; j++) {
        pairs++;
        expect(overlaps(flow[i] as Rect, flow[j] as Rect)).toBe(false);
      }
    }
    expect(pairs).toBeGreaterThan(1000);
  });

  it('keeps every card, frame, header and issue inside the bounds', () => {
    for (const seed of SEEDS) {
      const { items, sizes } = randomBoard(seed, 0.2);
      const l = run(items, sizes);
      for (const r of [...l.cards.values(), ...l.frames, ...l.frames.map((f) => f.header), ...l.issues]) expect(inside(r, l.bounds)).toBe(true);
    }
  });

  it('keeps flow cards inside their frame, issues inside their frame, and frames apart', () => {
    for (const seed of SEEDS) {
      const { items, sizes } = randomBoard(seed, 0.1);
      const l = run(items, sizes);
      for (const [id, r] of l.cards) if (!r.pinned) expect(inside(r, frame(l, topicOf(items, id)))).toBe(true);
      for (const i of l.issues) {
        expect(inside(i, frame(l, i.frameId))).toBe(true);
        expect(inside(i.header, i)).toBe(true);
        expect(inside(i.footer, i)).toBe(true);
      }
      l.frames.forEach((f, k) => { if (k > 0) expect(f.x).toBe(right(l.frames[k - 1] as Rect) + TOPIC_GAP); });
      for (let a = 0; a < l.issues.length; a++) for (let b = a + 1; b < l.issues.length; b++) expect(overlaps(l.issues[a] as Rect, l.issues[b] as Rect)).toBe(false);
    }
  });

  it('keeps flow cards of an option inside the issue, below its bracket band', () => {
    for (const seed of SEEDS) {
      const { items, sizes } = randomBoard(seed, 0.1);
      const l = run(items, sizes);
      const byId = new Map(items.map((i) => [i.id, i]));
      for (const [id, r] of l.cards) {
        if (r.pinned) continue;
        let cur = byId.get(id);
        while (cur && cur.kind !== 'issue' && cur.parentId !== '') cur = byId.get(cur.parentId);
        if (cur?.kind !== 'issue') continue;
        const i = issue(l, cur.id);
        expect(inside(r, i)).toBe(true);
        expect(r.y).toBeGreaterThanOrEqual(i.colsTop);
        expect(bottom(r)).toBeLessThanOrEqual(i.footer.y);
      }
    }
  });

  it('aligns every flow position to the 8px grid', () => {
    for (const seed of SEEDS) {
      const { items, sizes } = randomBoard(seed, 0.1);
      const l = run(items, sizes);
      const values = [...l.cards.values()].filter((r) => !r.pinned).flatMap((r) => [r.x, r.y])
        .concat(l.frames.flatMap((f) => [f.x, f.y, f.w, f.h]), l.issues.flatMap((i) => [i.x, i.y, i.w, i.h, i.colsTop, i.footer.y]));
      for (const v of values) expect(v % GRID).toBe(0);
    }
  });
});

describe('layoutBoard: stability', () => {
  const snapshot = (l: Layout): Map<string, Rect> => new Map([...l.cards].map(([id, r]) => [id, { ...r }]));

  it('a pinned card never influences any other rectangle', () => {
    let checked = 0;
    for (const seed of SEEDS) {
      const { items, sizes } = randomBoard(seed, 0.3);
      const removable = items.filter((i) => i.pos && i.kind !== 'option').map((i) => i.id);
      const withPins = run(items, sizes);
      const without = run(items.filter((i) => !removable.includes(i.id)), sizes);
      for (const [id, r] of without.cards) { expect(withPins.cards.get(id)).toEqual(r); checked++; }
      expect(withPins.frames).toEqual(without.frames);
      expect(withPins.issues).toEqual(without.issues);
    }
    expect(checked).toBeGreaterThan(200);
  });

  it('appending a sticky to a column only pushes later content of the same topic down', () => {
    let pushed = 0;
    for (const seed of SEEDS) {
      const { items, sizes } = randomBoard(seed);
      const options = items.filter((i) => i.kind === 'option' && topicOf(items, i.id) !== UNASSIGNED_ID);
      if (options.length === 0) continue;
      const target = options[Math.floor(prng(seed)() * options.length)] as BoardItem;
      const before = snapshot(run(items, sizes));
      const after = run([...items, c('con', 'new', target.id)], sizes);
      const added = card(after, 'new');
      for (const [id, old] of before) {
        const now = card(after, id);
        expect(now.x).toBe(old.x);
        if (topicOf(items, id) !== topicOf(items, target.id)) expect(now.y).toBe(old.y);
        else if (old.y < added.y) expect(now.y).toBe(old.y);
        else { expect(now.y).toBeGreaterThanOrEqual(old.y); pushed += now.y - old.y; }
      }
      const column = items.filter((i) => i.parentId === target.id).map((i) => bottom(card(after, i.id)));
      expect(added.y).toBeGreaterThanOrEqual(Math.max(bottom(card(after, target.id)), ...column));
      expect(added.x).toBe(card(after, target.id).x);
    }
    expect(pushed).toBeGreaterThan(0);
  });

  it('appending a loose card to a topic moves no existing card', () => {
    for (const seed of SEEDS) {
      const { items, sizes } = randomBoard(seed);
      const topics = items.filter((i) => i.kind === 'topic');
      if (topics.length === 0) continue;
      const before = run(items, sizes);
      const after = run([...items, c('fact', 'new', (topics[0] as BoardItem).id)], sizes);
      for (const [id, old] of before.cards) expect(card(after, id)).toEqual(old);
      expect(after.issues).toEqual(before.issues);
      expect(after.frames.map((f) => [f.x, f.w])).toEqual(before.frames.map((f) => [f.x, f.w]));
    }
  });

  it('appending an option column only pushes later content of its topic down and later topics to the right', () => {
    let shifted = 0;
    for (const seed of SEEDS) {
      const { items, sizes } = randomBoard(seed);
      const issues = items.filter((i) => i.kind === 'issue' && i.parentId !== '');
      if (issues.length === 0) continue;
      const target = issues[0] as BoardItem;
      const before = run(items, sizes);
      const after = run([...items, c('option', 'new', target.id)], sizes);
      const order = before.frames.map((f) => f.id);
      const shelf = items.filter((i) => i.parentId === target.id && i.kind !== 'option').map((i) => card(before, i.id).y);
      const targetBottom = Math.min(bottom(issue(before, target.id)), ...shelf);
      for (const [id, old] of before.cards) {
        const now = card(after, id), topic = topicOf(items, id);
        if (topic === target.parentId) {
          expect(now.x).toBe(old.x);
          if (old.y < targetBottom) expect(now.y).toBe(old.y); else expect(now.y).toBeGreaterThanOrEqual(old.y);
        } else {
          expect(now.y).toBe(old.y);
          if (order.indexOf(topic) < order.indexOf(target.parentId)) expect(now.x).toBe(old.x);
          else { expect([0, COL_PITCH]).toContain(now.x - old.x); shifted += now.x - old.x; }
        }
      }
    }
    expect(shifted).toBeGreaterThan(0);
  });

  it('appending a topic moves no card of an existing topic', () => {
    for (const seed of SEEDS) {
      const { items, sizes } = randomBoard(seed);
      const before = run(items, sizes);
      const after = run([...items, t('newtopic'), c('fact', 'new', 'newtopic')], sizes);
      for (const [id, old] of before.cards) if (topicOf(items, id) !== UNASSIGNED_ID) expect(card(after, id)).toEqual(old);
      expect(after.frames.filter((f) => f.id !== UNASSIGNED_ID && f.id !== 'newtopic')).toEqual(before.frames.filter((f) => f.id !== UNASSIGNED_ID));
    }
  });
});
