import { describe, expect, it } from 'vitest';
import { inside, prng } from './fixture.test.kit.js';
import { COMFORT_MARGIN, FOLLOW_QUIET_MS, followDecision, type FollowInput } from './follow.js';
import type { Rect } from './layout.js';

const VIEW: Rect = { x: 0, y: 0, w: 1000, h: 500 }; // comfort margin = 40
const decide = (over: Partial<FollowInput>) => followDecision({ view: VIEW, changed: undefined, busy: false, lastManualAt: undefined, now: 100_000, ...over });
const OFF: Rect = { x: 1200, y: 100, w: 224, h: 80 };

describe('followDecision', () => {
  it('uses the documented thresholds', () => {
    expect(FOLLOW_QUIET_MS).toBe(5000);
    expect(COMFORT_MARGIN).toBe(0.08);
  });

  it('does nothing when nothing changed', () => {
    expect(decide({})).toEqual({ action: 'none' });
  });

  it('does not move while the user is dragging or editing', () => {
    expect(decide({ changed: OFF, busy: true })).toEqual({ action: 'none' });
  });

  it('leaves the canvas alone shortly after a manual pan, and follows again afterwards', () => {
    expect(decide({ changed: OFF, lastManualAt: 100_000 - 4999 }).action).toBe('none');
    expect(decide({ changed: OFF, lastManualAt: 100_000 }).action).toBe('none');
    expect(decide({ changed: OFF, lastManualAt: 100_000 - 5000 }).action).toBe('pan');
    expect(decide({ changed: OFF, lastManualAt: 0 }).action).toBe('pan');
    expect(decide({ changed: OFF, lastManualAt: undefined }).action).toBe('pan');
  });

  it('does not move when the change is already comfortably visible', () => {
    expect(decide({ changed: { x: 300, y: 200, w: 224, h: 80 } })).toEqual({ action: 'none' });
    expect(decide({ changed: { x: 40, y: 40, w: 920, h: 420 } })).toEqual({ action: 'none' });
  });

  it('pans just enough to bring a change at the edge into comfortable view', () => {
    expect(decide({ changed: { x: 39, y: 200, w: 100, h: 80 } })).toEqual({ action: 'pan', target: { x: -1, y: 0, w: 1000, h: 500 } });
    expect(decide({ changed: { x: 300, y: 39, w: 100, h: 80 } })).toEqual({ action: 'pan', target: { x: 0, y: -1, w: 1000, h: 500 } });
    expect(decide({ changed: { x: 861, y: 200, w: 100, h: 80 } })).toEqual({ action: 'pan', target: { x: 1, y: 0, w: 1000, h: 500 } });
    expect(decide({ changed: { x: 300, y: 381, w: 100, h: 80 } })).toEqual({ action: 'pan', target: { x: 0, y: 1, w: 1000, h: 500 } });
  });

  it('pans to a change that is off screen, keeping the view size', () => {
    expect(decide({ changed: OFF })).toEqual({ action: 'pan', target: { x: 464, y: 0, w: 1000, h: 500 } });
    expect(decide({ changed: { x: -700, y: -300, w: 224, h: 80 } })).toEqual({ action: 'pan', target: { x: -740, y: -340, w: 1000, h: 500 } });
  });

  it('scales the comfort margin with the shorter side of the view', () => {
    const view = { x: 0, y: 0, w: 400, h: 2000 }; // margin 32
    expect(decide({ view, changed: { x: 32, y: 32, w: 100, h: 100 } })).toEqual({ action: 'none' });
    expect(decide({ view, changed: { x: 31, y: 32, w: 100, h: 100 } })).toEqual({ action: 'pan', target: { x: -1, y: 0, w: 400, h: 2000 } });
    const wide = { x: 0, y: 0, w: 2000, h: 400 };
    expect(decide({ view: wide, changed: { x: 32, y: 31, w: 100, h: 100 } })).toEqual({ action: 'pan', target: { x: 0, y: -1, w: 2000, h: 400 } });
  });

  it('asks for a fit when the change cannot be shown comfortably at the current zoom', () => {
    const wide = { x: 100, y: 100, w: 921, h: 80 };
    expect(decide({ changed: wide })).toEqual({ action: 'fit', target: wide });
    const tall = { x: 100, y: 100, w: 100, h: 421 };
    expect(decide({ changed: tall })).toEqual({ action: 'fit', target: tall });
    expect(decide({ changed: { x: 1500, y: 100, w: 920, h: 420 } })).toEqual({ action: 'pan', target: { x: 1460, y: 60, w: 1000, h: 500 } });
  });

  it('after a pan the change is comfortably visible and a second decision is "none"', () => {
    const rnd = prng(9);
    let pans = 0;
    for (let i = 0; i < 400; i++) {
      const view = { x: rnd() * 2000 - 1000, y: rnd() * 2000 - 1000, w: 300 + rnd() * 1500, h: 300 + rnd() * 900 };
      const changed = { x: rnd() * 5000 - 2500, y: rnd() * 4000 - 2000, w: 50 + rnd() * 600, h: 20 + rnd() * 400 };
      const d = decide({ view, changed });
      if (d.action !== 'pan') continue;
      pans++;
      const margin = COMFORT_MARGIN * Math.min(view.w, view.h) - 1e-6;
      expect(inside({ x: changed.x - margin, y: changed.y - margin, w: changed.w + 2 * margin, h: changed.h + 2 * margin }, d.target)).toBe(true);
      expect([d.target.w, d.target.h]).toEqual([view.w, view.h]);
      expect(decide({ view: d.target, changed }).action).toBe('none');
    }
    expect(pans).toBeGreaterThan(100);
  });
});
