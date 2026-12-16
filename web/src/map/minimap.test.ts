import { describe, expect, it } from 'vitest';
import { inside, randomBoard, makeView, prng } from './fixture.test.kit.js';
import { layoutBoard, type FrameRect, type Layout, type Rect } from './layout.js';
import { MINIMAP_PAD, minimapModel, minimapPointToWorld } from './minimap.js';
import { centerOn, visibleRect } from './viewport.js';

const frameAt = (id: string, x: number, y: number, w: number, h: number): FrameRect => ({ id, x, y, w, h, header: { x, y: y - 48, w, h: 48 } });
const board = (bounds: Rect, frames: FrameRect[] = []): Layout => ({ frames, issues: [], cards: new Map(), bounds });
const MAP = { w: 200, h: 100 };
const SCREEN = { w: 1000, h: 500 };

describe('minimapModel', () => {
  it('scales the padded board to the limiting axis and centres it on the other', () => {
    // padded board: 1000 × 1000 at (60, -140) → scale 0.1, 100px wide, centred in 200px
    const m = minimapModel(board({ x: 100, y: -100, w: 920, h: 920 }, [frameAt('t', 100, 0, 500, 300)]), { x: 0, y: 0, k: 1 }, SCREEN, MAP);
    expect(MINIMAP_PAD).toBe(40);
    expect(m.scale).toBeCloseTo(0.1, 12);
    expect(m.origin.x).toBeCloseTo(-440, 9);
    expect(m.origin.y).toBeCloseTo(-140, 9);
    expect(m.frames).toHaveLength(1);
    const f = m.frames[0] as Rect;
    expect([f.x, f.y, f.w, f.h].map((v) => Math.round(v * 1e6) / 1e6)).toEqual([54, 14, 50, 30]);
    expect([m.viewport.x, m.viewport.y, m.viewport.w, m.viewport.h].map((v) => Math.round(v * 1e6) / 1e6)).toEqual([44, 14, 100, 50]);
  });

  it('centres vertically when the width is the limit', () => {
    // padded: 4000 × 1000 → scale 0.05 → 50px tall in 100px
    const m = minimapModel(board({ x: 0, y: 0, w: 3920, h: 920 }), { x: 0, y: 0, k: 1 }, SCREEN, MAP);
    expect(m.scale).toBeCloseTo(0.05, 12);
    expect(m.origin.x).toBeCloseTo(-40, 9);
    expect(m.origin.y).toBeCloseTo(-540, 9);
  });

  it('draws the viewport rectangle where the screen looks, sized by the zoom', () => {
    const l = board({ x: 0, y: 0, w: 1920, h: 920 });
    const m = minimapModel(l, { x: -500, y: -250, k: 2 }, SCREEN, MAP);
    // visible world: (250,125) 500×250; scale 0.1; origin (-40,-40)
    expect([m.viewport.x, m.viewport.y, m.viewport.w, m.viewport.h].map((v) => Math.round(v * 1e6) / 1e6)).toEqual([29, 16.5, 50, 25]);
  });

  it('keeps every frame inside the minimap and converts points back to the world, for random boards', () => {
    const rnd = prng(5);
    for (let seed = 1; seed <= 25; seed++) {
      const { items, sizes } = randomBoard(seed, 0.1);
      const l = layoutBoard(makeView(items), sizes);
      const vp = { x: rnd() * 800 - 400, y: rnd() * 800 - 400, k: 0.2 + rnd() * 2 };
      const m = minimapModel(l, vp, SCREEN, MAP);
      expect(m.frames).toHaveLength(l.frames.length);
      for (const f of m.frames) expect(inside(f, { x: -1e-9, y: -1e-9, w: MAP.w + 2e-9, h: MAP.h + 2e-9 })).toBe(true);
      // the padded bounds touch the minimap on the limiting axis
      const tl = minimapPointToWorld(m, { x: 0, y: 0 }), br = minimapPointToWorld(m, { x: MAP.w, y: MAP.h });
      expect(Math.min(l.bounds.x - MINIMAP_PAD - tl.x, l.bounds.y - MINIMAP_PAD - tl.y)).toBeCloseTo(0, 6);
      expect((tl.x + br.x) / 2).toBeCloseTo(l.bounds.x + l.bounds.w / 2, 6);
      expect((tl.y + br.y) / 2).toBeCloseTo(l.bounds.y + l.bounds.h / 2, 6);
      // clicking the middle of the viewport rectangle and centring there changes nothing
      const mid = minimapPointToWorld(m, { x: m.viewport.x + m.viewport.w / 2, y: m.viewport.y + m.viewport.h / 2 });
      const again = centerOn(vp, { x: mid.x, y: mid.y, w: 0, h: 0 }, SCREEN);
      expect(again.x).toBeCloseTo(vp.x, 6);
      expect(again.y).toBeCloseTo(vp.y, 6);
      const seen = visibleRect(vp, SCREEN);
      expect(m.viewport.w).toBeCloseTo(seen.w * m.scale, 9);
      expect(m.viewport.h).toBeCloseTo(seen.h * m.scale, 9);
    }
  });
});

describe('minimapPointToWorld', () => {
  it('inverts the projection', () => {
    expect(minimapPointToWorld({ scale: 0.1, origin: { x: -440, y: -140 } }, { x: 54, y: 14 })).toEqual({ x: 100, y: 0 });
  });
});
