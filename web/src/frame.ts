/**
 * "Once, soon": runs a callback at the next animation frame, or after FRAME_FALLBACK_MS when no frame comes
 * (browsers pause animation frames in a hidden tab, and the board must keep up there too).
 */
import type { OneShotTimers } from './realtime.js';

export interface FrameApi {
  requestAnimationFrame(callback: () => void): number;
  cancelAnimationFrame(handle: number): void;
}

export type Frame = (callback: () => void) => void;

/** Longest wait for an animation frame before the timer takes over. */
export const FRAME_FALLBACK_MS = 100;

export function frameScheduler(frames: FrameApi, timers: OneShotTimers): Frame {
  return (callback) => {
    let done = false;
    let timer: unknown;
    let handle = 0;
    const run = (): void => {
      if (done) return;
      done = true;
      frames.cancelAnimationFrame(handle);
      timers.clearTimeout(timer);
      callback();
    };
    handle = frames.requestAnimationFrame(run);
    timer = timers.setTimeout(run, FRAME_FALLBACK_MS);
  };
}
