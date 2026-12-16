import { describe, expect, it } from 'vitest';
import type { BoardItem, LinkType } from '../../../src/core/types.js';
import { c, fixedSizes, link, makeView, pathPoints, prng, randomBoard, strictlyInside, t } from './fixture.test.kit.js';
import {
  ANCHOR_INSET, ARC_BASE, ARC_FROM, ARC_MAX, ARC_SLOPE, ARC_STEP, ARC_TO, ARROW_GAP, BRACKET_DROP, BRACKET_RADIUS, CORNER_RADIUS,
  GUTTER_MIN_GAP, GUTTER_OFFSET, GUTTER_STEP, MAX_DEPTH, MIN_OVERLAP, PARALLEL_GAP, START_GAP, ZIG_AMPLITUDE, ZIG_MIN_SEGMENTS, ZIG_STEP,
  routeEdges, spread, xorBrackets, type EdgePath, type RouteMemo,
} from './edges.js';
import { ARC_HEADROOM, UNASSIGNED_ID, bottom, layoutBoard, right, type CardRect, type Layout, type Point, type Rect } from './layout.js';

/**
 * Topic t1: issue i1 (header 32) with o1 [p1, c1] and o2; loose f1, r1.  Topic t2: issue i2 with o3; loose f2.
 *   o1 (48,104)  o2 (304,104)      i1 = (24,24) 784×248, header 32 high
 *   p1 (48,160)
 *   c1 (48,208)
 *   f1 (48,296)  r1 (304,296)      t2 frame starts at x = 920, i2 at x = 944
 */
const BOARD: BoardItem[] = [
  t('t1'), c('issue', 'i1', 't1'), c('option', 'o1', 'i1'), c('option', 'o2', 'i1'), c('pro', 'p1', 'o1'), c('con', 'c1', 'o1'),
  c('fact', 'f1', 't1'), c('risk', 'r1', 't1'),
  t('t2'), c('issue', 'i2', 't2'), c('option', 'o3', 'i2'), c('fact', 'f2', 't2'),
];
const route = (links: BoardItem[], items: BoardItem[] = BOARD): { edges: EdgePath[]; layout: Layout } => {
  const view = makeView([...items, ...links]);
  const layout = layoutBoard(view, fixedSizes(40, { i1: 32, i2: 32 }));
  return { edges: routeEdges(view, layout), layout };
};
const one = (linkType: LinkType, from: string, to: string, items?: BoardItem[]): EdgePath => {
  const { edges } = route([link('l1', linkType, from, to)], items);
  expect(edges).toHaveLength(1);
  return edges[0] as EdgePath;
};
const cubicAt = (d: string, u: number): Point => {
  const [p0, p1, p2, p3] = pathPoints(d) as [Point, Point, Point, Point];
  const v = 1 - u;
  const mix = (k: 'x' | 'y'): number => v ** 3 * p0[k] + 3 * v * v * u * p1[k] + 3 * v * u * u * p2[k] + u ** 3 * p3[k];
  return { x: mix('x'), y: mix('y') };
};

describe('constants', () => {
  it('keep the documented relations', () => {
    expect([START_GAP, ARROW_GAP, PARALLEL_GAP, MIN_OVERLAP, ANCHOR_INSET, ZIG_STEP, ZIG_AMPLITUDE, ZIG_MIN_SEGMENTS]).toEqual([4, 6, 12, 24, 28, 7, 3.5, 4]);
    expect([GUTTER_MIN_GAP, GUTTER_OFFSET, GUTTER_STEP, CORNER_RADIUS, ARC_FROM, ARC_TO, ARC_BASE, ARC_SLOPE, ARC_STEP]).toEqual([48, 12, 6, 6, 0.8, 0.92, 80, 0.08, 24]);
    expect([BRACKET_DROP, BRACKET_RADIUS, MAX_DEPTH]).toEqual([12, 6, 8]);
    expect(ARC_MAX * 0.75 + ARROW_GAP).toBeCloseTo(ARC_HEADROOM, 9);
    expect(ZIG_AMPLITUDE).toBeLessThanOrEqual(START_GAP);
  });
  it('spreads parallel relations alternately around the first', () => {
    expect([0, 1, 2, 3, 4].map(spread).map((v) => v + 0)).toEqual([0, 12, -12, 24, -24]);
  });
});

describe('routeEdges: inside a topic', () => {
  it('joins side-by-side cards with a level connector between the facing sides', () => {
    expect(one('supports', 'o1', 'o2')).toEqual({
      id: 'l1', linkType: 'supports', from: 'o1', to: 'o2', crossTopic: false,
      d: 'M276,124 C287,124 287,124 298,124', labelPoint: { x: 287, y: 124 },
    });
  });

  it('runs right to left when the target is on the left', () => {
    expect(one('blocks', 'o2', 'o1').d).toBe('M300,124 C289,124 289,124 278,124');
  });

  it('joins stacked neighbours vertically, near the left of the column', () => {
    const up = one('supports', 'p1', 'o1');
    expect(up.d).toBe('M76,156 C76,153 76,153 76,150');
    expect(up.labelPoint).toEqual({ x: 76, y: 153 });
    expect(one('leads', 'o1', 'p1').d).toBe('M76,148 C76,151 76,151 76,154');
  });

  it('sits in the middle of a small overlap and uses centres when the overlap is too small', () => {
    const pin = (y: number, h: number): BoardItem[] => [c('note', 'a', '', { pos: { x: 0, y: 0 } }), c('note', 'b', '', { pos: { x: 400, y } }), c('issue', `h${h}`)];
    const mk = (y: number, hb: number): EdgePath => {
      const view = makeView([...pin(y, hb), link('l1', 'leads', 'a', 'b')]);
      const layout = layoutBoard(view, fixedSizes(100, { b: hb }));
      return routeEdges(view, layout)[0] as EdgePath;
    };
    // overlap 30 (> 24): level at 70 + 15
    expect(mk(70, 100).d).toBe('M228,85 C311,85 311,85 394,85');
    // overlap exactly 24: not level, centre to centre
    expect(mk(76, 100).d).toBe('M228,50 C311,50 311,126 394,126');
    // large overlap: inset from its top
    expect(mk(10, 200).d).toBe('M228,38 C311,38 311,38 394,38');
    expect(mk(-150, 200).d).toBe('M228,25 C311,25 311,25 394,25');
  });

  it('curves between the facing sides of diagonal cards, centre to centre', () => {
    const e = one('supports', 'o2', 'f1');
    expect(e.d).toBe('M416,148 C416,219 160,219 160,290');
    expect(e.labelPoint).toEqual({ x: 288, y: 219 });
    expect(cubicAt(e.d, 0.5)).toEqual(e.labelPoint);
  });

  it('prefers a vertical connector when both gaps are equal', () => {
    const items = [c('note', 'a', '', { pos: { x: 0, y: 0 } }), c('note', 'b', '', { pos: { x: 274, y: 90 } })];
    expect(one('leads', 'a', 'b', items).d).toBe('M112,44 C112,64 386,64 386,84');
  });

  it('treats a target exactly level with the source as "after" it', () => {
    const items = [c('note', 'a', '', { pos: { x: 0, y: 0 } }), c('note', 'b', '', { pos: { x: 0, y: 0 } })];
    expect(one('leads', 'a', 'b', items).d).toBe('M28,44 C28,19 28,19 28,-6');
  });

  it('draws 対立 as a zigzag between the same two points', () => {
    const e = one('opposes', 'o1', 'o2');
    expect(e.d).toBe('M276,124 L281.5,127.5 L287,120.5 L292.5,127.5 L298,124');
    expect(e.labelPoint).toEqual({ x: 287, y: 124 });
  });

  it('zigzags with one bend per step on longer lines, perpendicular to the line', () => {
    const e = one('opposes', 'o2', 'f1'); // (416,148) → (160,290): length ≈ 292.7 → 42 segments
    const pts = pathPoints(e.d);
    expect(pts).toHaveLength(43);
    expect(pts[0]).toEqual({ x: 416, y: 148 });
    expect(pts.at(-1)).toEqual({ x: 160, y: 290 });
    const length = Math.hypot(256, 142);
    pts.slice(1, -1).forEach((p, i) => {
      const f = (i + 1) / 42, onLine = { x: 416 - 256 * f, y: 148 + 142 * f };
      const side = ((p.x - onLine.x) * -142 + (p.y - onLine.y) * -256) / length;
      expect(side).toBeCloseTo(i % 2 === 0 ? ZIG_AMPLITUDE : -ZIG_AMPLITUDE, 0);
      expect(Math.hypot(p.x - onLine.x, p.y - onLine.y)).toBeCloseTo(ZIG_AMPLITUDE, 0);
    });
  });

  it('survives a zero-length zigzag', () => {
    const items = [c('note', 'a', '', { pos: { x: 0, y: 0 } }), c('note', 'b', '', { pos: { x: 234, y: 0 } })];
    expect(one('opposes', 'a', 'b', items).d).toBe('M228,20 L228,20 L228,20 L228,20 L228,20');
  });

  it('joins distant cards of one column through the gutter on the left', () => {
    const e = one('opposes', 'c1', 'o1');
    expect(e.d).toBe('M44,228 L42,228 Q36,228 36,222 L36,130 Q36,124 42,124 L42,124');
    expect(e.labelPoint).toEqual({ x: 36, y: 176 });
    expect(one('supports', 'o1', 'c1').d).toBe('M44,124 L42,124 Q36,124 36,130 L36,222 Q36,228 42,228 L42,228');
  });

  it('uses the gutter from exactly the minimum distance, anchored near the top of tall cards', () => {
    const items = (gap: number): BoardItem[] => [c('note', 'a', '', { pos: { x: 0, y: 0 } }), c('note', 'b', '', { pos: { x: 0, y: 100 + gap } })];
    const mk = (gap: number): string => {
      const view = makeView([...items(gap), link('l1', 'leads', 'a', 'b')]);
      return (routeEdges(view, layoutBoard(view, fixedSizes(100)))[0] as EdgePath).d;
    };
    expect(mk(GUTTER_MIN_GAP)).toBe('M-4,28 L-6,28 Q-12,28 -12,34 L-12,170 Q-12,176 -6,176 L-6,176');
    expect(mk(GUTTER_MIN_GAP - 1)).toBe('M28,104 C28,122.5 28,122.5 28,141');
  });

  it('does not use the gutter for cards in different columns', () => {
    const items = [c('note', 'a', '', { pos: { x: 0, y: 0 } }), c('note', 'b', '', { pos: { x: 8, y: 300 } })];
    expect(one('leads', 'a', 'b', items).d).toBe('M36,44 C36,169 36,169 36,294');
  });

  it('attaches an issue at its outline for a card outside it', () => {
    expect(one('blocks', 'f1', 'i1').d).toBe('M76,292 C76,285 76,285 76,278');
  });

  it('attaches an issue at its header for a card inside it', () => {
    expect(one('answers', 'o1', 'i1').d).toBe('M76,100 C76,81 76,81 76,62');
    expect(one('answers', 'i1', 'o1').d).toBe('M76,60 C76,79 76,79 76,98');
  });

  it('joins stacked issues of a topic outline to outline', () => {
    const items = [t('t1'), c('issue', 'i1', 't1'), c('issue', 'i2', 't1')];
    // i1 = (24,24) 784×160, i2 starts at y = 208
    expect(one('leads', 'i1', 'i2', items).d).toBe('M52,188 C52,195 52,195 52,202');
  });

  it('draws a direct connector when an end is pinned, even across topics', () => {
    const items = BOARD.map((i) => (i.id === 'f2' ? { ...i, pos: { x: 1000, y: 600 } } : i));
    const e = one('leads', 'f1', 'f2', items);
    expect(e.crossTopic).toBe(false);
    expect(e.d.startsWith('M276,')).toBe(true);
    const back = one('leads', 'f2', 'f1', items);
    expect(back.crossTopic).toBe(false);
    expect(back.d.startsWith('M996,')).toBe(true);
  });

  it('draws a direct connector to cards without a topic', () => {
    const e = one('leads', 'f2', 'n', [...BOARD, c('note', 'n')]);
    expect(e.crossTopic).toBe(false);
    expect(pathPoints(e.d)).toHaveLength(4);
    expect(pathPoints(e.d).every((p) => p.y > 0)).toBe(true);
    expect(one('leads', 'n', 'f2', [...BOARD, c('note', 'n')]).crossTopic).toBe(false);
  });
});

describe('routeEdges: parallel relations', () => {
  it('offsets later relations between the same pair, whatever their direction, without moving earlier ones', () => {
    const { edges } = route([link('l1', 'supports', 'o1', 'o2'), link('l2', 'blocks', 'o2', 'o1'), link('l3', 'leads', 'o1', 'o2'), link('l4', 'supports', 'o1', 'p1')]);
    expect(edges.map((e) => e.d)).toEqual([
      'M276,124 C287,124 287,124 298,124',
      'M300,136 C289,136 289,136 278,136',
      'M276,112 C287,112 287,112 298,112',
      'M76,148 C76,151 76,151 76,154',
    ]);
    expect(edges.map((e) => e.labelPoint.y)).toEqual([124, 136, 112, 151]);
  });

  it('offsets centre-to-centre connectors too', () => {
    const { edges } = route([link('l1', 'supports', 'o2', 'f1'), link('l2', 'blocks', 'o2', 'f1')]);
    expect(edges.map((e) => e.d)).toEqual(['M416,148 C416,219 160,219 160,290', 'M428,148 C428,219 172,219 172,290']);
  });

  it('moves later gutter lines further out', () => {
    const { edges } = route([link('l1', 'opposes', 'c1', 'o1'), link('l2', 'blocks', 'o1', 'c1')]);
    expect(edges[1]?.d).toBe('M44,124 L36,124 Q30,124 30,130 L30,222 Q30,228 36,228 L42,228');
    expect(edges[1]?.labelPoint).toEqual({ x: 30, y: 176 });
  });
});

describe('routeEdges: across topics', () => {
  it('arcs over the frames from the source topic to the target issue', () => {
    const e = one('leads', 'f1', 'o3');
    expect(e.crossTopic).toBe(true);
    expect(e.d).toBe('M665.6,0 C665.6,-160 1665.3,-160 1665.3,-6');
    expect(e.labelPoint.x).toBeCloseTo(1165.44, 6);
    expect(e.labelPoint.y).toBeCloseTo(-120.7308, 6);
  });

  it('starts from the source issue when the source is in one, and arcs backwards as well', () => {
    const e = one('leads', 'o3', 'p1');
    // i2: x 944, w 784 → 0.8 → 1571.2; i1: x 24, w 784 → 0.92 → 745.28
    expect(e.d).toBe('M1571.2,0 C1571.2,-146.1 745.3,-146.1 745.3,-6');
    expect(e.crossTopic).toBe(true);
  });

  it('arcs between issues and between topics themselves', () => {
    expect(one('leads', 'i1', 'i2').d).toBe('M651.2,0 C651.2,-161.1 1665.3,-161.1 1665.3,-6');
    // frames: t1 (0, 832 wide), t2 (920, 832 wide)
    expect(one('leads', 't1', 't2').d).toBe('M665.6,0 C665.6,-161.6 1685.4,-161.6 1685.4,-6');
  });

  it('puts the label on the arc', () => {
    for (const [from, to] of [['f1', 'o3'], ['o3', 'p1'], ['t2', 't1'], ['r1', 'f2']] as const) {
      const e = one('leads', from, to);
      const mid = cubicAt(e.d, 0.5);
      expect(e.labelPoint.x).toBeCloseTo(mid.x, 0);
      expect(e.labelPoint.y).toBeCloseTo(mid.y, 0);
    }
  });

  it('spreads parallel arcs between the same containers and keeps opposite directions apart', () => {
    const { edges } = route([link('l1', 'leads', 'f1', 'o3'), link('l2', 'blocks', 'r1', 'o3'), link('l3', 'leads', 'o3', 'f1'), link('l4', 'leads', 'f1', 'f2')]);
    expect(edges.map((e) => e.d)).toEqual([
      'M665.6,0 C665.6,-160 1665.3,-160 1665.3,-6',
      'M653.6,0 C653.6,-184 1653.3,-184 1653.3,-6',
      'M1571.2,0 C1571.2,-144.5 765.4,-144.5 765.4,-6',
      'M665.6,0 C665.6,-161.6 1685.4,-161.6 1685.4,-6',
    ]);
  });

  it('caps the height of long arcs so they stay inside the headroom of the layout', () => {
    const many = [t('a'), c('fact', 'fa', 'a'), t('b'), t('d'), t('e'), c('fact', 'fe', 'e')];
    const { edges, layout } = route([link('l1', 'leads', 'fa', 'fe'), link('l2', 'leads', 'fe', 'fa')], many);
    for (const e of edges) {
      const pts = pathPoints(e.d);
      expect(pts[1]?.y).toBeCloseTo(-ARC_MAX, 1);
      expect(pts[2]?.y).toBeCloseTo(-ARC_MAX, 1);
      for (let u = 0; u <= 1; u += 0.05) expect(cubicAt(e.d, u).y).toBeGreaterThanOrEqual(layout.bounds.y);
    }
  });

  it('follows frames that do not start at the same height', () => {
    const view = makeView([...BOARD, link('l1', 'leads', 'f1', 'f2')]);
    const layout = layoutBoard(view, fixedSizes(40));
    const shifted = { ...layout, frames: layout.frames.map((f) => (f.id === 't2' ? { ...f, y: 50 } : { ...f, y: 10 })) };
    const e = routeEdges(view, shifted)[0] as EdgePath;
    expect(e.d).toBe('M665.6,10 C665.6,-151.6 1685.4,-111.6 1685.4,44');
    expect(e.labelPoint.y).toBeCloseTo((10 + 3 * -151.5872 + 3 * -111.5872 + 44) / 8, 6);
  });

  it('finds the topic of deeply nested cards up to the depth limit only', () => {
    const chain = (n: number): BoardItem[] => Array.from({ length: n }, (_, k) => c('note', `n${k + 1}`, k === 0 ? 't1' : `n${k}`));
    const items = [t('t1'), ...chain(MAX_DEPTH), t('t2'), c('fact', 'x', 't2')];
    expect(one('leads', `n${MAX_DEPTH - 1}`, 'x', items).crossTopic).toBe(true);
    expect(one('leads', `n${MAX_DEPTH}`, 'x', items).crossTopic).toBe(false);
  });

  it('uses the nearest issue of a card, and terminates on corrupt parent cycles', () => {
    const view = makeView([...BOARD, link('l1', 'leads', 'f2', 'p1')]);
    const layout = layoutBoard(view, fixedSizes(40, { i1: 32, i2: 32 }));
    const p1 = view.byId.get('p1') as BoardItem, o1 = view.byId.get('o1') as BoardItem;
    view.byId.set('o1', { ...o1, parentId: 'p1' });
    const e = routeEdges(view, layout)[0] as EdgePath;
    expect(e.crossTopic).toBe(false);
    expect(p1.parentId).toBe('o1');
  });
});

describe('routeEdges: what is drawn', () => {
  it('skips relations whose ends are not laid out, self relations and untyped ones, keeping the order of the rest', () => {
    const { edges } = route([
      link('l1', 'supports', 'o1', 'ghost'), link('l2', 'supports', 'ghost', 'o1'), link('l3', 'supports', 'o1', 'o1'),
      link('l4', '', 'o1', 'o2'), link('l5', 'answers', 'p1', 'c1'), link('l6', 'blocks', 'o1', 'o2'),
    ]);
    expect(edges.map((e) => [e.id, e.linkType, e.from, e.to])).toEqual([['l5', 'answers', 'p1', 'c1'], ['l6', 'blocks', 'o1', 'o2']]);
    expect(edges[1]?.d).toBe('M276,124 C287,124 287,124 298,124');
  });

  it('returns nothing for a board without relations', () => {
    expect(route([]).edges).toEqual([]);
  });

  it('never runs through its two cards, stays finite, and arcs exactly between different topics (random boards)', () => {
    let direct = 0, arcs = 0;
    const types: LinkType[] = ['opposes', 'supports', 'blocks', 'leads', 'answers'];
    for (let seed = 1; seed <= 40; seed++) {
      const { items, sizes } = randomBoard(seed, 0.1);
      const rnd = prng(seed * 7919);
      const cards = items.filter((i) => i.kind !== 'topic' && i.kind !== 'issue');
      if (cards.length < 2) continue;
      const links: BoardItem[] = [];
      for (let k = 0; k < 30; k++) {
        const a = cards[Math.floor(rnd() * cards.length)] as BoardItem, b = cards[Math.floor(rnd() * cards.length)] as BoardItem;
        if (a.id !== b.id) links.push(link(`l${k}`, types[k % types.length] as LinkType, a.id, b.id));
      }
      const view = makeView([...items, ...links]);
      const layout = layoutBoard(view, sizes);
      const edges = routeEdges(view, layout);
      expect(edges.map((e) => e.id)).toEqual(links.map((l) => l.id));
      const topic = (id: string): string => {
        let cur = view.byId.get(id);
        while (cur && cur.parentId !== '') cur = view.byId.get(cur.parentId);
        return cur?.kind === 'topic' ? cur.id : UNASSIGNED_ID;
      };
      const lanes = new Map<string, number>();
      for (const e of edges) {
        const a = layout.cards.get(e.from) as CardRect, b = layout.cards.get(e.to) as CardRect;
        const pts = pathPoints(e.d);
        expect(e.d).not.toMatch(/NaN|Infinity/);
        expect(pts.length).toBeGreaterThanOrEqual(4);
        expect(Number.isFinite(e.labelPoint.x) && Number.isFinite(e.labelPoint.y)).toBe(true);
        const ta = topic(e.from), tb = topic(e.to);
        expect(e.crossTopic).toBe(ta !== tb && ta !== UNASSIGNED_ID && tb !== UNASSIGNED_ID && !a.pinned && !b.pinned);
        if (e.crossTopic) {
          arcs++;
          const curve = Array.from({ length: 21 }, (_, k) => cubicAt(e.d, k / 20));
          for (const p of [...curve, e.labelPoint]) {
            expect(p.y).toBeGreaterThanOrEqual(layout.bounds.y);
            expect(p.y).toBeLessThanOrEqual(0);
            expect(p.x).toBeGreaterThanOrEqual(layout.bounds.x);
            expect(p.x).toBeLessThanOrEqual(right(layout.bounds));
          }
          continue;
        }
        const key = [e.from, e.to].sort().join('|'), lane = lanes.get(key) ?? 0;
        lanes.set(key, lane + 1);
        const gapX = Math.max(a.x, b.x) - Math.min(right(a), right(b)), gapY = Math.max(a.y, b.y) - Math.min(bottom(a), bottom(b));
        // cards that overlap or nearly touch (possible with pinned cards) have no room for a connector
        if (lane > 0 || Math.max(gapX, gapY) < 8) continue;
        direct++;
        for (const p of pts) {
          expect(strictlyInside(p, a)).toBe(false);
          expect(strictlyInside(p, b)).toBe(false);
        }
        const start = pts[0] as Point, end = pts.at(-1) as Point;
        const outside = (p: Point, r: Rect): number => Math.max(r.x - p.x, p.x - right(r), r.y - p.y, p.y - bottom(r));
        expect(outside(start, a)).toBeCloseTo(START_GAP, 6);
        expect(outside(end, b)).toBeCloseTo(ARROW_GAP, 6);
      }
    }
    expect(direct).toBeGreaterThan(150);
    expect(arcs).toBeGreaterThan(150);
  });
});

/** A random board with relations of every type between random cards (some of them parallel). */
function boardWithRelations(seed: number): { view: ReturnType<typeof makeView>; layout: Layout } {
  const { items, sizes } = randomBoard(seed, 0.1);
  const rnd = prng(seed * 31);
  const cards = items.filter((i) => i.kind !== 'topic' && i.kind !== 'issue');
  const types: LinkType[] = ['opposes', 'supports', 'blocks', 'leads', 'answers'];
  const links: BoardItem[] = [];
  for (let k = 0; k < 40 && cards.length > 1; k++) {
    const a = cards[Math.floor(rnd() * cards.length)] as BoardItem, b = cards[Math.floor(rnd() * cards.length)] as BoardItem;
    if (a.id !== b.id) links.push(link(`l${k}`, types[k % types.length] as LinkType, a.id, b.id));
  }
  const view = makeView([...items, ...links]);
  return { view, layout: layoutBoard(view, sizes) };
}
const AREA: Rect = { x: 300, y: 100, w: 500, h: 400 };

describe('routeEdges: saving work on a big board', () => {
  it('draws every relation the same with or without an area, when the area is everything', () => {
    for (let seed = 1; seed <= 15; seed++) {
      const { view, layout } = boardWithRelations(seed);
      expect(routeEdges(view, layout, { reach: { x: -1e6, y: -1e6, w: 2e6, h: 2e6 } })).toEqual(routeEdges(view, layout));
    }
  });

  it('never leaves a relation undrawn that passes through the area (random boards, random areas)', () => {
    let skipped = 0, drawn = 0;
    for (let seed = 1; seed <= 30; seed++) {
      const { view, layout } = boardWithRelations(seed);
      const rnd = prng(seed * 101);
      const full = routeEdges(view, layout);
      const reach: Rect = { x: -400 + rnd() * 2400, y: -400 + rnd() * 1600, w: 100 + rnd() * 600, h: 100 + rnd() * 500 };
      const some = routeEdges(view, layout, { reach });
      expect(some.map((edge) => edge.id)).toEqual(full.map((edge) => edge.id));
      some.forEach((edge, index) => {
        const whole = full[index] as EdgePath;
        const passes = pathPoints(whole.d).some((point) => point.x >= reach.x && point.x <= reach.x + reach.w && point.y >= reach.y && point.y <= reach.y + reach.h);
        if (edge.d === '') skipped++;
        else drawn++;
        if (passes) expect(edge.d).toBe(whole.d);
        if (edge.d !== '') expect(edge).toEqual(whole);
        else expect(edge).toMatchObject({ id: whole.id, from: whole.from, to: whole.to, linkType: whole.linkType, crossTopic: whole.crossTopic });
      });
    }
    expect(skipped).toBeGreaterThan(100);
    expect(drawn).toBeGreaterThan(100);
  });

  it('draws a relation for any area its path touches, however many parallel relations lean out of the way', () => {
    const view = makeView([...BOARD, ...Array.from({ length: 150 }, (_, index) => link(`l${index}`, 'supports', 'f1', 'f2'))]);
    const layout = layoutBoard(view, fixedSizes(40, { i1: 32, i2: 32 }));
    const edges = routeEdges(view, layout);
    const bounds = layout.bounds;
    let farthest = 0;
    for (const edge of edges) {
      const points = pathPoints(edge.d);
      // the start, the end and the middle of a path lie on it (the other points are only where it bends towards)
      for (const point of [points[0], edge.labelPoint, points.at(-1)] as Point[]) {
        const reach: Rect = { x: point.x - 1, y: point.y - 1, w: 2, h: 2 };
        expect(routeEdges(view, layout, { reach }).find((candidate) => candidate.id === edge.id)?.d).toBe(edge.d);
        farthest = Math.max(farthest, bounds.x - point.x, bounds.y - point.y);
      }
    }
    expect(farthest).toBeGreaterThan(0);
  });

  it('draws the relations it was told to keep, wherever they are', () => {
    const { view, layout } = boardWithRelations(3);
    const far: Rect = { x: 1e6, y: 1e6, w: 10, h: 10 };
    const none = routeEdges(view, layout, { reach: far });
    expect(none.every((edge) => edge.d === '')).toBe(true);
    const kept = routeEdges(view, layout, { reach: far, keep: new Set([none[2]?.id as string]) });
    expect(kept.map((edge) => edge.d !== '')).toEqual(none.map((_, index) => index === 2));
    expect(kept[2]).toEqual(routeEdges(view, layout)[2]);
  });

  it('draws only the relations between topics when asked to (zoomed far out nothing else shows)', () => {
    let arcs = 0, others = 0;
    for (let seed = 1; seed <= 15; seed++) {
      const { view, layout } = boardWithRelations(seed);
      const full = routeEdges(view, layout);
      routeEdges(view, layout, { arcsOnly: true }).forEach((edge, index) => {
        const whole = full[index] as EdgePath;
        expect(edge.crossTopic).toBe(whole.crossTopic);
        if (whole.crossTopic) arcs++;
        else others++;
        expect(edge.d).toBe(whole.crossTopic ? whole.d : '');
      });
    }
    expect(arcs).toBeGreaterThan(20);
    expect(others).toBeGreaterThan(20);
  });

  it('gives the same paths with a memo as without, however the board changes, and makes again only what moved', () => {
    const memo = new Map<string, RouteMemo>();
    const { view, layout } = boardWithRelations(5);
    expect(routeEdges(view, layout, { memo })).toEqual(routeEdges(view, layout));
    const remembered = new Map([...memo].map(([id, entry]) => [id, entry.geometry]));
    expect(remembered.size).toBeGreaterThan(5);
    // the same board again: every path is the one remembered
    expect(routeEdges(view, layout, { memo })).toEqual(routeEdges(view, layout));
    for (const [id, entry] of memo) expect(entry.geometry).toBe(remembered.get(id));
    // one card moves: only the relations of that card are made again
    const moved = [...layout.cards.keys()].find((id) => view.links.some((l) => l.from === id)) as string;
    const shifted: Layout = { ...layout, cards: new Map(layout.cards).set(moved, { ...(layout.cards.get(moved) as CardRect), x: 9000, y: 9000, pinned: true }) };
    expect(routeEdges(view, shifted, { memo })).toEqual(routeEdges(view, shifted));
    for (const [id, entry] of memo) {
      const link = view.links.find((l) => l.id === id) as BoardItem;
      expect(entry.geometry === remembered.get(id)).toBe(link.from !== moved && link.to !== moved);
    }
  });

  it.each([1, 2, 3, 4])('never serves a path made for another board: the memo follows cards that grow, relations that change type, and parallel relations (seed %i)', (seed) => {
    const memo = new Map<string, RouteMemo>();
    const { items, sizes } = randomBoard(seed, 0.1);
    const board = boardWithRelations(seed);
    routeEdges(board.view, board.layout, { memo });
    const retyped = board.view.links.map((l, index) => ({ ...l, linkType: (['supports', 'opposes', 'leads', 'blocks', 'answers'] as const)[index % 5] as LinkType }));
    const parallel = board.view.links.slice(0, 6).map((l, index) => link(`p${index}`, 'supports', l.from, l.to));
    const boards = [
      { view: board.view, layout: layoutBoard(board.view, (id, kind, width) => sizes(id, kind, width) + 37) },
      { view: makeView([...items, ...retyped]), layout: board.layout },
      { view: makeView([...items, ...parallel, ...board.view.links]), layout: board.layout },
    ];
    for (const next of boards) {
      expect(routeEdges(next.view, next.layout, { memo })).toEqual(routeEdges(next.view, next.layout));
      expect(routeEdges(next.view, next.layout, { memo })).toEqual(routeEdges(next.view, next.layout));
    }
  });

  it('forgets the paths of relations that are gone or undrawn, and never lets the memo make the area ineffective', () => {
    const memo = new Map<string, RouteMemo>();
    const { view, layout } = boardWithRelations(7);
    const full = routeEdges(view, layout, { memo });
    expect(memo.size).toBe(full.length);
    const far: Rect = { x: 1e6, y: 1e6, w: 10, h: 10 };
    expect(routeEdges(view, layout, { memo, reach: far }).every((edge, index) => edge.d === (full[index] as EdgePath).d)).toBe(true);
    // paths that are already made stay (they are right); edges made for the first time far away are not made at all
    const cold = new Map<string, RouteMemo>();
    expect(routeEdges(view, layout, { memo: cold, reach: far }).every((edge) => edge.d === '')).toBe(true);
    expect(cold.size).toBe(0);
    const fewer = { ...view, links: view.links.slice(0, 3) };
    routeEdges(fewer, layout, { memo });
    expect(memo.size).toBeLessThanOrEqual(3);
  });
});

describe('xorBrackets', () => {
  const brackets = (items: BoardItem[]) => xorBrackets(layoutBoard(makeView(items), fixedSizes(40, { i1: 32, i2: 32 })));

  it('draws a line over two options with a leg and a mark for each', () => {
    const [b] = brackets([t('t1'), c('issue', 'i1', 't1', { optionMode: 'xor' }), c('option', 'o1', 'i1'), c('option', 'o2', 'i1')]);
    // option centres 160 and 416; bracket line at colsTop − 24 = 80
    expect(b).toEqual({
      issueId: 'i1', mode: 'xor',
      d: 'M160,92 V86 Q160,80 166,80 H410 Q416,80 416,86 V92',
      marks: [{ x: 160, y: 92 }, { x: 416, y: 92 }],
      labelPoint: { x: 288, y: 80 },
    });
  });

  it('adds a leg for every option in between', () => {
    const [b] = brackets([t('t1'), c('issue', 'i1', 't1', { optionMode: 'any' }), c('option', 'o1', 'i1'), c('option', 'o2', 'i1'), c('option', 'o3', 'i1'), c('option', 'o4', 'i1')]);
    expect(b?.mode).toBe('any');
    expect(b?.d).toBe('M160,92 V86 Q160,80 166,80 H922 Q928,80 928,86 V92 M416,80 V92 M672,80 V92');
    expect(b?.marks).toEqual([{ x: 160, y: 92 }, { x: 416, y: 92 }, { x: 672, y: 92 }, { x: 928, y: 92 }]);
    expect(b?.labelPoint).toEqual({ x: 544, y: 80 });
  });

  it('gives one bracket per bracketed issue and none otherwise', () => {
    const out = brackets([
      t('t1'), c('issue', 'i1', 't1', { optionMode: 'xor' }), c('option', 'o1', 'i1'),
      c('issue', 'i2', 't1', { optionMode: 'any' }), c('option', 'o2', 'i2'), c('option', 'o3', 'i2'),
      c('issue', 'i3', 't1'), c('option', 'o4', 'i3'), c('option', 'o5', 'i3'),
    ]);
    expect(out.map((b) => [b.issueId, b.mode])).toEqual([['i2', 'any']]);
    expect(brackets([])).toEqual([]);
  });
});
