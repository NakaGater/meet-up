/**
 * The map's only contact with browser layout (a seam: tests inject a deterministic one, jsdom has no layout).
 */
import type { Point, Size } from '../../map/layout.js';

export interface MapEnv {
  /** Reports the element's layout size (CSS px, not affected by the canvas zoom) now and whenever it changes; returns "stop". */
  watchSize(element: HTMLElement, report: (size: Size) => void): () => void;
  /** Top-left corner of the element in client coordinates. */
  origin(element: Element): Point;
  /** Runs `callback` before the next paint; returns "cancel". */
  frame(callback: () => void): () => void;
  /** Keeps the pointer's events coming to `element` until the pointer is released. */
  capture(element: Element, pointerId: number): void;
}

type Win = Pick<typeof globalThis, 'ResizeObserver' | 'requestAnimationFrame' | 'cancelAnimationFrame'>;

/** The real thing: one shared ResizeObserver, getBoundingClientRect, requestAnimationFrame, pointer capture. */
export function domEnv(win: Win): MapEnv {
  const reports = new Map<Element, (size: Size) => void>();
  let observer: ResizeObserver | undefined;
  return {
    watchSize(element, report) {
      observer ??= new win.ResizeObserver((entries) => {
        for (const { target } of entries) reports.get(target)?.({ w: (target as HTMLElement).offsetWidth, h: (target as HTMLElement).offsetHeight });
      });
      const watching = observer;
      reports.set(element, report);
      watching.observe(element);
      return () => {
        reports.delete(element);
        watching.unobserve(element);
      };
    },
    origin(element) {
      const box = element.getBoundingClientRect();
      return { x: box.left, y: box.top };
    },
    frame(callback) {
      const handle = win.requestAnimationFrame(callback);
      return () => win.cancelAnimationFrame(handle);
    },
    capture: (element, pointerId) => element.setPointerCapture(pointerId),
  };
}

let shared: MapEnv | undefined;

/** The environment of the page (created on first use). */
export function browserEnv(): MapEnv {
  shared ??= domEnv(window);
  return shared;
}
