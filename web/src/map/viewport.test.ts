import { describe, expect, it } from 'vitest';
import { inside, prng } from './fixture.test.kit.js';
import type { Rect } from './layout.js';
import {
  COMPACT_BELOW, FIT_MAX_ZOOM, FIT_PADDING, FOCUS_MAX_ZOOM, FOCUS_MIN_ZOOM, IDENTITY, MAX_ZOOM, MIN_ZOOM, PLATE_BELOW, WHEEL_LINE_PX,
  WHEEL_PAGE_PX, WHEEL_ZOOM_RATE, ZOOM_STEP,
  applyWheel, centerOn, clampZoom, fit, focusOn, levelOfDetail, lookAt, normalizeWheel, panBy, pinchMove, pinchStart, screenToWorld,
  visibleRect, worldToScreen, zoomAt, zoomStep, zoomTo, type Viewport,
} from './viewport.js';

const SIZE = { w: 1200, h: 800 };
const close = (a: { x: number; y: number }, b: { x: number; y: number }): void => {
  expect(a.x).toBeCloseTo(b.x, 6);
  expect(a.y).toBeCloseTo(b.y, 6);
};
const wheel = (over: Partial<Parameters<typeof applyWheel>[1]>) => ({ deltaX: 0, deltaY: 0, deltaMode: 0, ctrlKey: false, metaKey: false, x: 0, y: 0, ...over });

describe('constants', () => {
  it('match the prototype', () => {
    expect([MIN_ZOOM, MAX_ZOOM, PLATE_BELOW, COMPACT_BELOW, FIT_PADDING, FIT_MAX_ZOOM]).toEqual([0.1, 2.5, 0.5, 0.75, 56, 1]);
    expect([FOCUS_MIN_ZOOM, FOCUS_MAX_ZOOM, WHEEL_LINE_PX, WHEEL_PAGE_PX, WHEEL_ZOOM_RATE, ZOOM_STEP]).toEqual([0.85, 1.1, 16, 800, 0.01, 1.25]);
    expect(IDENTITY).toEqual({ x: 0, y: 0, k: 1 });
  });
});

describe('coordinate conversion', () => {
  it('maps world to screen and back', () => {
    const vp = { x: 100, y: -40, k: 2 };
    expect(worldToScreen(vp, { x: 10, y: 20 })).toEqual({ x: 120, y: 0 });
    expect(screenToWorld(vp, { x: 120, y: 0 })).toEqual({ x: 10, y: 20 });
  });
  it('round-trips for random viewports', () => {
    const rnd = prng(7);
    for (let i = 0; i < 200; i++) {
      const vp = { x: rnd() * 2000 - 1000, y: rnd() * 2000 - 1000, k: MIN_ZOOM + rnd() * (MAX_ZOOM - MIN_ZOOM) };
      const p = { x: rnd() * 4000 - 2000, y: rnd() * 4000 - 2000 };
      close(screenToWorld(vp, worldToScreen(vp, p)), p);
    }
  });
  it('reports the visible part of the world', () => {
    expect(visibleRect({ x: 100, y: -40, k: 2 }, SIZE)).toEqual({ x: -50, y: 20, w: 600, h: 400 });
  });
});

describe('pan', () => {
  it('moves the content with the pointer and keeps the zoom', () => {
    expect(panBy({ x: 5, y: 6, k: 0.5 }, 10, -20)).toEqual({ x: 15, y: -14, k: 0.5 });
  });
  it('lookAt puts a world point at the top-left corner', () => {
    const vp = lookAt({ x: 9, y: 9, k: 2 }, { x: 30, y: -10 });
    expect(vp.k).toBe(2);
    close(screenToWorld(vp, { x: 0, y: 0 }), { x: 30, y: -10 });
  });
});

describe('zoom', () => {
  it('clamps', () => {
    expect([0.01, 0.1, 1, 2.5, 9].map((k) => clampZoom(k))).toEqual([MIN_ZOOM, 0.1, 1, 2.5, MAX_ZOOM]);
    expect(clampZoom(2, 1)).toBe(1);
    expect(clampZoom(0.01, 1)).toBe(MIN_ZOOM);
  });
  it('zoomAt multiplies the zoom', () => {
    expect(zoomAt({ x: 0, y: 0, k: 0.5 }, { x: 0, y: 0 }, 3).k).toBe(1.5);
    expect(zoomAt({ x: 10, y: 20, k: 1 }, { x: 110, y: 220 }, 2)).toEqual({ x: -90, y: -180, k: 2 });
  });
  it('zoomTo sets the zoom', () => {
    expect(zoomTo({ x: 10, y: 20, k: 2 }, { x: 110, y: 220 }, 1)).toEqual({ x: 60, y: 120, k: 1 });
  });
  it('keeps the world point under the cursor fixed, also when clamped', () => {
    const rnd = prng(11);
    for (let i = 0; i < 300; i++) {
      const vp = { x: rnd() * 2000 - 1000, y: rnd() * 2000 - 1000, k: MIN_ZOOM + rnd() * (MAX_ZOOM - MIN_ZOOM) };
      const p = { x: rnd() * SIZE.w, y: rnd() * SIZE.h };
      const next = zoomAt(vp, p, 0.02 + rnd() * 40);
      expect(next.k).toBeGreaterThanOrEqual(MIN_ZOOM);
      expect(next.k).toBeLessThanOrEqual(MAX_ZOOM);
      close(screenToWorld(next, p), screenToWorld(vp, p));
    }
    expect(zoomAt(IDENTITY, { x: 3, y: 4 }, 1000).k).toBe(MAX_ZOOM);
    expect(zoomAt(IDENTITY, { x: 3, y: 4 }, 0.0001).k).toBe(MIN_ZOOM);
  });
  it('steps in and out around the middle of the screen', () => {
    const vp = { x: 40, y: 10, k: 1 };
    const zoomedIn = zoomStep(vp, SIZE, 1), zoomedOut = zoomStep(vp, SIZE, -1), still = zoomStep(vp, SIZE, 0);
    expect(zoomedIn.k).toBe(ZOOM_STEP);
    expect(zoomedOut.k).toBe(1 / ZOOM_STEP);
    expect(still.k).toBe(1 / ZOOM_STEP);
    const mid = { x: 600, y: 400 };
    close(screenToWorld(zoomedIn, mid), screenToWorld(vp, mid));
    close(screenToWorld(zoomedOut, mid), screenToWorld(vp, mid));
  });
});

describe('fit', () => {
  it('scales content down to the padded screen and centres it', () => {
    const vp = fit({ x: 100, y: 50, w: 2176, h: 600 }, SIZE);
    expect(vp.k).toBe(0.5);
    expect(vp).toEqual({ x: 600 - 1188 * 0.5, y: 400 - 350 * 0.5, k: 0.5 });
  });
  it('is limited by the tighter axis', () => {
    expect(fit({ x: 0, y: 0, w: 100, h: 2752 }, SIZE).k).toBe(0.25);
    expect(fit({ x: 0, y: 0, w: 100, h: 2000 }, SIZE, 0).k).toBe(0.4);
  });
  it('does not magnify small content beyond the maximum given', () => {
    expect(fit({ x: 0, y: 0, w: 100, h: 100 }, SIZE).k).toBe(1);
    expect(fit({ x: 0, y: 0, w: 100, h: 100 }, SIZE, FIT_PADDING, 2).k).toBe(2);
    expect(fit({ x: 0, y: 0, w: 100, h: 100 }, SIZE, FIT_PADDING, 9).k).toBe(6.88);
  });
  it('never goes below the minimum zoom, even when the screen is smaller than the padding', () => {
    expect(fit({ x: 0, y: 0, w: 1e6, h: 10 }, SIZE).k).toBe(MIN_ZOOM);
    expect(fit({ x: 0, y: 0, w: 100, h: 100 }, { w: 50, h: 50 }).k).toBe(MIN_ZOOM);
  });
  it('centres a degenerate rectangle at the maximum zoom', () => {
    expect(fit({ x: 10, y: 20, w: 0, h: 0 }, SIZE)).toEqual({ x: 590, y: 380, k: 1 });
    expect(fit({ x: 10, y: 20, w: 0, h: 0 }, { w: 112, h: 112 })).toEqual({ x: 46, y: 36, k: 1 });
    expect(fit({ x: 10, y: 20, w: 0, h: 0 }, SIZE, FIT_PADDING, 2).k).toBe(2);
  });
  it('shows everything inside the padding for random content', () => {
    const rnd = prng(3);
    for (let i = 0; i < 300; i++) {
      const bounds: Rect = { x: rnd() * 4000 - 2000, y: rnd() * 4000 - 2000, w: 50 + rnd() * 6000, h: 50 + rnd() * 4000 };
      const pad = Math.floor(rnd() * 80);
      const vp = fit(bounds, SIZE, pad);
      const a = worldToScreen(vp, { x: bounds.x, y: bounds.y }), b = worldToScreen(vp, { x: bounds.x + bounds.w, y: bounds.y + bounds.h });
      const shown = { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y };
      expect(inside(shown, { x: pad - 1e-6, y: pad - 1e-6, w: SIZE.w - 2 * pad + 2e-6, h: SIZE.h - 2 * pad + 2e-6 })).toBe(true);
      close({ x: a.x + shown.w / 2, y: a.y + shown.h / 2 }, { x: 600, y: 400 });
      // as large as allowed: touches the padding on one axis unless capped at 100%
      if (vp.k < FIT_MAX_ZOOM) expect(Math.min(a.x - pad, a.y - pad)).toBeCloseTo(0, 6);
    }
  });
});

describe('centring', () => {
  const rect = { x: 1000, y: 2000, w: 224, h: 80 };
  it('centerOn keeps the zoom', () => {
    const vp = centerOn({ x: 1, y: 2, k: 0.5 }, rect, SIZE);
    expect(vp.k).toBe(0.5);
    close(screenToWorld(vp, { x: 600, y: 400 }), { x: 1112, y: 2040 });
  });
  it('focusOn brings the zoom into the readable range', () => {
    const zooms = (k: number): number => focusOn({ x: 0, y: 0, k }, rect, SIZE).k;
    expect([0.2, 0.85, 1, 1.1, 2].map(zooms)).toEqual([FOCUS_MIN_ZOOM, 0.85, 1, 1.1, FOCUS_MAX_ZOOM]);
    close(screenToWorld(focusOn({ x: 0, y: 0, k: 0.2 }, rect, SIZE), { x: 600, y: 400 }), { x: 1112, y: 2040 });
  });
});

describe('wheel', () => {
  it('normalises line and page deltas to pixels', () => {
    expect(normalizeWheel({ deltaX: 3, deltaY: -5, deltaMode: 0 })).toEqual({ dx: 3, dy: -5 });
    expect(normalizeWheel({ deltaX: 3, deltaY: -5, deltaMode: 1 })).toEqual({ dx: 48, dy: -80 });
    expect(normalizeWheel({ deltaX: 1, deltaY: -1, deltaMode: 2 })).toEqual({ dx: 800, dy: -800 });
    expect(normalizeWheel({ deltaX: 3, deltaY: -5, deltaMode: 7 })).toEqual({ dx: 3, dy: -5 });
  });
  it('pans on a plain wheel: content moves against the scroll direction', () => {
    expect(applyWheel({ x: 10, y: 10, k: 2 }, wheel({ deltaX: 30, deltaY: 50 }))).toEqual({ x: -20, y: -40, k: 2 });
    expect(applyWheel(IDENTITY, wheel({ deltaY: 3, deltaMode: 1 }))).toEqual({ x: 0, y: -48, k: 1 });
  });
  it('zooms around the pointer with ctrl or ⌘', () => {
    for (const mod of [{ ctrlKey: true }, { metaKey: true }]) {
      const vp = { x: 50, y: 60, k: 1 };
      const zoomIn = applyWheel(vp, wheel({ ...mod, deltaY: -50, x: 300, y: 200 }));
      expect(zoomIn.k).toBeCloseTo(Math.exp(0.5), 10);
      close(screenToWorld(zoomIn, { x: 300, y: 200 }), screenToWorld(vp, { x: 300, y: 200 }));
      const zoomOut = applyWheel(vp, wheel({ ...mod, deltaY: 50, deltaX: 999, x: 300, y: 200 }));
      expect(zoomOut.k).toBeCloseTo(Math.exp(-0.5), 10);
      expect(applyWheel(vp, wheel({ ...mod, deltaY: -2, deltaMode: 1 })).k).toBeCloseTo(Math.exp(0.32), 10);
    }
  });
});

describe('pinch', () => {
  const vp: Viewport = { x: 30, y: -20, k: 0.8 };
  it('does nothing while the fingers stay put', () => {
    const p = pinchStart(vp, { x: 100, y: 100 }, { x: 300, y: 100 });
    close(pinchMove(p, { x: 100, y: 100 }, { x: 300, y: 100 }), vp);
  });
  it('zooms by the ratio of finger distances and keeps the grabbed world point between the fingers', () => {
    const p = pinchStart(vp, { x: 100, y: 100 }, { x: 300, y: 100 });
    const world = screenToWorld(vp, { x: 200, y: 100 });
    const next = pinchMove(p, { x: 150, y: 250 }, { x: 150, y: 550 });
    expect(next.k).toBeCloseTo(1.2, 10);
    close(screenToWorld(next, { x: 150, y: 400 }), world);
  });
  it('pans when both fingers move together', () => {
    const p = pinchStart(vp, { x: 100, y: 100 }, { x: 100, y: 300 });
    const moved = pinchMove(p, { x: 140, y: 90 }, { x: 140, y: 290 });
    close(moved, { x: 70, y: -30 });
    expect(moved.k).toBeCloseTo(0.8, 10);
  });
  it('respects the zoom limits and survives coincident start pointers', () => {
    const p = pinchStart(vp, { x: 100, y: 100 }, { x: 101, y: 100 });
    expect(pinchMove(p, { x: 0, y: 0 }, { x: 900, y: 0 }).k).toBe(MAX_ZOOM);
    const zero = pinchStart(vp, { x: 100, y: 100 }, { x: 100, y: 100 });
    expect(pinchMove(zero, { x: 0, y: 0 }, { x: 50, y: 0 }).k).toBe(0.8);
    const tiny = pinchStart(vp, { x: 100, y: 100 }, { x: 100.5, y: 100 });
    expect(pinchMove(tiny, { x: 100, y: 100 }, { x: 101, y: 100 }).k).toBeCloseTo(1.6, 10);
  });
});

describe('levelOfDetail', () => {
  it('switches at the prototype thresholds', () => {
    expect([0.1, 0.49, 0.5, 0.74, 0.75, 1, 2.5].map(levelOfDetail)).toEqual(['plate', 'plate', 'compact', 'compact', 'full', 'full', 'full']);
  });
});
