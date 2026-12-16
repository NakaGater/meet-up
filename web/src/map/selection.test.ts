import { describe, expect, it } from 'vitest';
import { c, fixedSizes, makeView, randomBoard, t } from './fixture.test.kit.js';
import { layoutBoard, type CardRect, type Layout } from './layout.js';
import {
  CROSS_AXIS_WEIGHT, NONE, cardAt, cardsInMarquee, clear, marquee, navigate, press, prune, readingOrder, rectFromPoints, selectAll,
  selectOnly, toggle, type Direction,
} from './selection.js';

/** Layout stub with cards at explicit places: [id, x, y, w?, h?]. */
const cardsAt = (...specs: Array<[string, number, number, number?, number?]>): Layout => ({
  frames: [], issues: [], bounds: { x: 0, y: 0, w: 0, h: 0 },
  cards: new Map<string, CardRect>(specs.map(([id, x, y, w = 100, h = 50]) => [id, { x, y, w, h, pinned: false }])),
});
const ids = (s: ReadonlySet<string>): string[] => [...s];

describe('basic selection', () => {
  it('starts and clears empty', () => {
    expect(ids(NONE)).toEqual([]);
    expect(ids(clear())).toEqual([]);
  });
  it('selects a single card', () => {
    expect(ids(selectOnly('a'))).toEqual(['a']);
  });
  it('toggles membership without touching the original', () => {
    const one = selectOnly('a');
    expect(ids(toggle(one, 'b'))).toEqual(['a', 'b']);
    expect(ids(toggle(one, 'a'))).toEqual([]);
    expect(ids(one)).toEqual(['a']);
  });
  it('press: plain click selects only that card', () => {
    expect(ids(press(new Set(['a', 'b']), 'x', false))).toEqual(['x']);
  });
  it('press: plain click on a selected card keeps the group for dragging', () => {
    const group = new Set(['a', 'b']);
    expect(press(group, 'b', false)).toBe(group);
  });
  it('press: shift toggles', () => {
    expect(ids(press(new Set(['a', 'b']), 'x', true))).toEqual(['a', 'b', 'x']);
    expect(ids(press(new Set(['a', 'b']), 'a', true))).toEqual(['b']);
  });
  it('selects all cards of the layout and prunes vanished ones', () => {
    const l = cardsAt(['a', 0, 0], ['b', 200, 0]);
    expect(ids(selectAll(l))).toEqual(['a', 'b']);
    expect(ids(prune(new Set(['gone', 'b']), l))).toEqual(['b']);
  });
});

describe('marquee and hit test', () => {
  const l = cardsAt(['a', 0, 0], ['b', 200, 0], ['d', 0, 100], ['e', 50, 20]);
  it('normalises the dragged rectangle', () => {
    expect(rectFromPoints({ x: 10, y: 50 }, { x: -5, y: 20 })).toEqual({ x: -5, y: 20, w: 15, h: 30 });
    expect(rectFromPoints({ x: -5, y: 20 }, { x: 10, y: 50 })).toEqual({ x: -5, y: 20, w: 15, h: 30 });
  });
  it('finds the cards the marquee touches whatever the drag direction', () => {
    expect(cardsInMarquee(l, { x: 90, y: 40 }, { x: 210, y: 60 })).toEqual(['a', 'b', 'e']);
    expect(cardsInMarquee(l, { x: 210, y: 60 }, { x: 90, y: 40 })).toEqual(['a', 'b', 'e']);
    expect(cardsInMarquee(l, { x: 100, y: 0 }, { x: 150, y: 10 })).toEqual([]);
    expect(cardsInMarquee(l, { x: 400, y: 400 }, { x: 500, y: 500 })).toEqual([]);
  });
  it('replaces or extends the selection', () => {
    expect(ids(marquee(new Set(['d']), l, { x: 190, y: -10 }, { x: 400, y: 10 }, false))).toEqual(['b']);
    expect(ids(marquee(new Set(['d']), l, { x: 190, y: -10 }, { x: 400, y: 10 }, true))).toEqual(['d', 'b']);
  });
  it('hits the topmost card under a point, borders included', () => {
    expect(cardAt(l, { x: 10, y: 10 })).toBe('a');
    expect(cardAt(l, { x: 60, y: 30 })).toBe('e');
    expect(cardAt(l, { x: 300, y: 50 })).toBe('b');
    expect(cardAt(l, { x: 200, y: 0 })).toBe('b');
    expect(cardAt(l, { x: 199, y: 10 })).toBeUndefined();
    expect(cardAt(l, { x: 301, y: 10 })).toBeUndefined();
    expect(cardAt(l, { x: 250, y: -1 })).toBeUndefined();
    expect(cardAt(l, { x: 250, y: 51 })).toBeUndefined();
  });
  it('prefers pinned cards, which the layout draws on top', () => {
    const items = [t('t1'), c('fact', 'p', 't1', { pos: { x: 48, y: 24 } }), c('fact', 'f', 't1')];
    const layout = layoutBoard(makeView(items), fixedSizes(40));
    expect(cardAt(layout, { x: 60, y: 30 })).toBe('p');
  });
});

describe('reading order', () => {
  it('goes column by column, top to bottom, ties in layout order', () => {
    const l = cardsAt(['a', 200, 0], ['y', 0, 100], ['z', 0, 0], ['b', 200, 0], ['m', 200, -10]);
    expect(readingOrder(l)).toEqual(['z', 'y', 'm', 'a', 'b']);
    expect(readingOrder(cardsAt(['z', 200, 0], ['y', 200, 0]))).toEqual(['z', 'y']);
  });
});

describe('keyboard navigation', () => {
  //   a(0,0)    b(200,0)    e(400,10)
  //   d(0,100)  f(210,100)
  const l = cardsAt(['a', 0, 0], ['b', 200, 0], ['e', 400, 10], ['d', 0, 100], ['f', 210, 100]);
  const go = (from: string | undefined, dir: Direction): string | undefined => navigate(l, from, dir);

  it('uses the documented weight', () => {
    expect(CROSS_AXIS_WEIGHT).toBe(2.5);
  });
  it('starts at the first card in reading order when nothing (or something unknown) is current', () => {
    expect(go(undefined, 'right')).toBe('a');
    expect(go('nope', 'up')).toBe('a');
    expect(navigate(cardsAt(), undefined, 'down')).toBeUndefined();
  });
  it('moves to the nearest card in each direction', () => {
    expect(go('a', 'right')).toBe('b');
    expect(go('b', 'right')).toBe('e');
    expect(go('b', 'left')).toBe('a');
    expect(go('a', 'down')).toBe('d');
    expect(go('d', 'up')).toBe('a');
    expect(go('b', 'down')).toBe('f');
    expect(go('f', 'up')).toBe('b');
    expect(go('f', 'left')).toBe('d');
  });
  it('returns nothing at the edge of the board', () => {
    expect(go('a', 'left')).toBeUndefined();
    expect(go('a', 'up')).toBeUndefined();
    expect(go('e', 'right')).toBeUndefined();
    expect(go('d', 'down')).toBeUndefined();
  });
  it('needs the centre strictly in the direction: a card level with the current one is not "down"', () => {
    const row = cardsAt(['a', 0, 0], ['b', 200, 0]);
    expect(navigate(row, 'a', 'down')).toBeUndefined();
    expect(navigate(row, 'a', 'up')).toBeUndefined();
    expect(navigate(cardsAt(['a', 0, 0], ['b', 0, 100]), 'a', 'right')).toBeUndefined();
  });
  it('prefers a card straight ahead over a nearer one off to the side', () => {
    // going right from a: n is 150 away but 80 off axis (150 + 200 = 350); s is 300 away straight ahead.
    const board = cardsAt(['a', 0, 0], ['n', 150, 80], ['s', 300, 0]);
    expect(navigate(board, 'a', 'right')).toBe('s');
    // 150 + 2.5 × 56 = 290 < 300: now the side card is nearer.
    expect(navigate(cardsAt(['a', 0, 0], ['n', 150, 56], ['s', 300, 0]), 'a', 'right')).toBe('n');
    expect(navigate(cardsAt(['a', 0, 0], ['n', 56, 150], ['s', 0, 300]), 'a', 'down')).toBe('n');
    expect(navigate(cardsAt(['a', 0, 0], ['n', 80, 150], ['s', 0, 300]), 'a', 'down')).toBe('s');
  });
  it('measures between centres, so card sizes matter', () => {
    const board = cardsAt(['a', 0, 0, 100, 50], ['tall', 150, 0, 100, 250], ['s', 160, 0, 100, 50]);
    expect(navigate(board, 'a', 'right')).toBe('s');
  });
  it('resolves equal distances by reading order', () => {
    expect(navigate(cardsAt(['a', 0, 0], ['q', 200, 40], ['p', 200, -40]), 'a', 'right')).toBe('p');
    expect(navigate(cardsAt(['a', 0, 0], ['p', 200, -40], ['q', 200, 40]), 'a', 'right')).toBe('p');
    expect(navigate(cardsAt(['a', 0, 0], ['q', 200, -40], ['p', 200, 40]), 'a', 'right')).toBe('q');
  });
  it('walks a real layout: down a column, across options, and every card is reachable from the first', () => {
    const items = [t('t1'), c('issue', 'i1', 't1'), c('option', 'o1', 'i1'), c('option', 'o2', 'i1'), c('pro', 'p1', 'o1'), c('con', 'c1', 'o1'), c('fact', 'f1', 't1')];
    const layout = layoutBoard(makeView(items), fixedSizes(40));
    expect(navigate(layout, 'o1', 'down')).toBe('p1');
    expect(navigate(layout, 'p1', 'down')).toBe('c1');
    expect(navigate(layout, 'c1', 'down')).toBe('f1');
    expect(navigate(layout, 'o1', 'right')).toBe('o2');
    expect(navigate(layout, 'o2', 'left')).toBe('o1');
    for (let seed = 1; seed <= 15; seed++) {
      const board = randomBoard(seed);
      const big = layoutBoard(makeView(board.items), board.sizes);
      const seen = new Set<string>();
      const queue = [navigate(big, undefined, 'right')].filter((id) => id !== undefined);
      while (queue.length > 0) {
        const id = queue.pop() as string;
        if (seen.has(id)) continue;
        seen.add(id);
        for (const dir of ['left', 'right', 'up', 'down'] as const) {
          const next = navigate(big, id, dir);
          if (next !== undefined) { expect(next).not.toBe(id); queue.push(next); }
        }
      }
      expect(seen.size).toBe(big.cards.size);
    }
  });
});
