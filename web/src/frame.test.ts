import { describe, expect, it } from 'vitest';
import { FakeTimers } from './fakeBackend.kit.js';
import { FRAME_FALLBACK_MS, frameScheduler } from './frame.js';

function setup(autoFire = false) {
  const timers = new FakeTimers();
  const callbacks = new Map<number, () => void>();
  const cancelled: number[] = [];
  let next = 1;
  const frames = {
    requestAnimationFrame(callback: () => void): number {
      const handle = next++;
      callbacks.set(handle, callback);
      if (autoFire) callback();
      return handle;
    },
    cancelAnimationFrame(handle: number): void {
      cancelled.push(handle);
      callbacks.delete(handle);
    },
  };
  const frame = frameScheduler(frames, timers);
  const paint = (): void => [...callbacks.values()].forEach((callback) => callback());
  return { timers, frame, paint, cancelled, callbacks };
}

describe('frameScheduler', () => {
  it('runs the callback once even when cancelling the frame or the timer does not work', () => {
    const timers = new FakeTimers();
    const pending: Array<() => void> = [];
    const frame = frameScheduler({ requestAnimationFrame: (callback) => pending.push(callback), cancelAnimationFrame: () => undefined }, { setTimeout: timers.setTimeout, clearTimeout: () => undefined });
    let ran = 0;
    frame(() => ran++);
    pending.forEach((callback) => callback());
    timers.advance(FRAME_FALLBACK_MS);
    pending.forEach((callback) => callback());
    expect(ran).toBe(1);
  });

  it('runs the callback once, at the animation frame', () => {
    const t = setup();
    let ran = 0;
    t.frame(() => ran++);
    expect(ran).toBe(0);
    t.paint();
    expect(ran).toBe(1);
    t.timers.advance(FRAME_FALLBACK_MS * 3);
    expect(ran).toBe(1);
    expect(t.timers.pending).toBe(0);
  });

  it('runs it after the fallback time when no frame comes (a hidden tab), and gives the frame back', () => {
    const t = setup();
    let ran = 0;
    t.frame(() => ran++);
    t.timers.advance(FRAME_FALLBACK_MS - 1);
    expect(ran).toBe(0);
    t.timers.advance(1);
    expect(ran).toBe(1);
    expect(t.cancelled).toEqual([1]);
    t.paint();
    expect(ran).toBe(1);
  });

  it('cancels the timer when the frame comes first, and survives a frame that fires at once', () => {
    const t = setup();
    t.frame(() => undefined);
    t.paint();
    expect(t.timers.pending).toBe(0);
    let ran = 0;
    setup(true).frame(() => ran++);
    expect(ran).toBe(1);
    expect(FRAME_FALLBACK_MS).toBe(100);
  });
});
