// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { browserEnv, domEnv } from './env.js';

class Observer {
  static all: Observer[] = [];
  watched: Element[] = [];
  constructor(readonly callback: (entries: Array<{ target: Element }>) => void) {
    Observer.all.push(this);
  }
  observe(element: Element): void {
    this.watched.push(element);
  }
  unobserve(element: Element): void {
    this.watched = this.watched.filter((candidate) => candidate !== element);
  }
  fire(...elements: Element[]): void {
    this.callback(elements.map((target) => ({ target })));
  }
}

const box = (w: number, h: number): HTMLElement => {
  const element = document.createElement('div');
  Object.defineProperty(element, 'offsetWidth', { value: w });
  Object.defineProperty(element, 'offsetHeight', { value: h });
  return element;
};
const win = (extra: object = {}) => ({ ResizeObserver: Observer as unknown as typeof ResizeObserver, requestAnimationFrame: () => 0, cancelAnimationFrame: () => undefined, ...extra });

afterEach(() => {
  Observer.all = [];
  vi.unstubAllGlobals();
});

describe('domEnv', () => {
  it('reports the layout size of each watched element through one shared observer', () => {
    const env = domEnv(win());
    const a = box(224, 80);
    const b = box(300, 40);
    const seenA = vi.fn();
    const seenB = vi.fn();
    env.watchSize(a, seenA);
    env.watchSize(b, seenB);
    expect(Observer.all).toHaveLength(1);
    const observer = Observer.all[0] as Observer;
    expect(observer.watched).toEqual([a, b]);
    observer.fire(a, b);
    expect(seenA).toHaveBeenCalledWith({ w: 224, h: 80 });
    expect(seenB).toHaveBeenCalledWith({ w: 300, h: 40 });
  });
  it('stops reporting once stopped, and ignores elements it does not know', () => {
    const env = domEnv(win());
    const a = box(1, 2);
    const seen = vi.fn();
    const stop = env.watchSize(a, seen);
    const observer = Observer.all[0] as Observer;
    stop();
    expect(observer.watched).toEqual([]);
    observer.fire(a, box(3, 4));
    expect(seen).not.toHaveBeenCalled();
  });
  it('gives the top-left corner of an element on screen', () => {
    const element = box(1, 1);
    element.getBoundingClientRect = () => ({ left: 12, top: 34 }) as DOMRect;
    expect(domEnv(win()).origin(element)).toEqual({ x: 12, y: 34 });
  });
  it('schedules a frame and can cancel it', () => {
    const cancelAnimationFrame = vi.fn();
    const requestAnimationFrame = vi.fn(() => 7);
    const env = domEnv(win({ requestAnimationFrame, cancelAnimationFrame }));
    const callback = (): void => undefined;
    const cancel = env.frame(callback);
    expect(requestAnimationFrame).toHaveBeenCalledWith(callback);
    expect(cancelAnimationFrame).not.toHaveBeenCalled();
    cancel();
    expect(cancelAnimationFrame).toHaveBeenCalledWith(7);
  });
  it('captures the pointer on the element', () => {
    const element = box(1, 1);
    element.setPointerCapture = vi.fn();
    domEnv(win()).capture(element, 5);
    expect(element.setPointerCapture).toHaveBeenCalledWith(5);
  });
});

describe('browserEnv', () => {
  it('is one environment over the page, created on first use', () => {
    vi.stubGlobal('ResizeObserver', Observer);
    const env = browserEnv();
    expect(browserEnv()).toBe(env);
    const seen = vi.fn();
    const element = box(5, 6);
    env.watchSize(element, seen);
    (Observer.all[0] as Observer).fire(element);
    expect(seen).toHaveBeenCalledWith({ w: 5, h: 6 });
  });
});
