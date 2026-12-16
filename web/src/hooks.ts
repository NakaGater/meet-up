/** Preact hooks shared by the components. */
import type { RefObject } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Timers } from './store.js';

export interface Readable<T> {
  getState(): T;
  subscribe(listener: () => void): () => void;
}

// Stryker disable next-line ArrayDeclaration: equivalent — any constant dependency list means "run once".
const ONCE: unknown[] = [];

/** Runs `effect` once after the first render (its cleanup on unmount). */
export function useMount(effect: () => void | (() => void)): void {
  useEffect(effect, ONCE);
}

/**
 * Subscribes a component to a store, `useSyncExternalStore` style: the value is read from the store on every
 * render, and a change that happens between the first render and the subscription is caught by re-checking
 * right after subscribing — so no update is ever missed.
 */
export function useStoreState<T>(store: Readable<T>): T {
  const value = store.getState();
  const rendered = useRef(value);
  rendered.current = value;
  const [, rerender] = useState({});
  useLayoutEffect(() => {
    const check = (): void => {
      if (store.getState() !== rendered.current) rerender({});
    };
    const unsubscribe = store.subscribe(check);
    check();
    return unsubscribe;
  }, [store]);
  return value;
}

export interface Clock {
  now(): number;
  timers: Timers;
}

/** The current time as an ISO string; the component re-renders every `periodMs` (fixed at the first render). */
export function useNow(clock: Clock, periodMs: number): string {
  const [, tick] = useState({});
  useMount(() => {
    const handle = clock.timers.setInterval(() => tick({}), periodMs);
    return () => clock.timers.clearInterval(handle);
  });
  return new Date(clock.now()).toISOString();
}

/**
 * Returns a ref for a scrolling container: whenever `id` changes, the element inside it marked
 * `data-id={id}` is scrolled into view (only as far as needed). Nothing happens for `undefined`.
 */
export function useReveal<T extends HTMLElement>(id: string | undefined): RefObject<T | null> {
  const ref = useRef<T>(null);
  useEffect(() => {
    const marked = [...(ref.current as T).querySelectorAll('[data-id]')];
    marked.find((element) => element.getAttribute('data-id') === id)?.scrollIntoView({ block: 'nearest' });
  }, [id]);
  return ref;
}

/** Listens to key presses anywhere on the page for as long as the component is mounted (always with the latest handler). */
export function useKeyDown(handler: (event: KeyboardEvent) => void): void {
  const latest = useRef(handler);
  latest.current = handler;
  useMount(() => {
    const listen = (event: KeyboardEvent): void => latest.current(event);
    document.addEventListener('keydown', listen);
    return () => document.removeEventListener('keydown', listen);
  });
}

/**
 * Keyboard focus stays where the user is: when `open` turns false (an editor closed) and the page has lost
 * its focus (the editor held it and is gone), it goes to `target()`. Focus the user moved elsewhere is left alone.
 */
export function useRestoreFocus(open: boolean, target: () => HTMLElement | null | undefined): void {
  const was = useRef(open);
  const latest = useRef(target);
  latest.current = target;
  // Layout effect: focus moves in the same frame the editor disappears, with no moment on <body> in between.
  useLayoutEffect(() => {
    const closed = was.current && !open;
    was.current = open;
    const active = document.activeElement;
    if (closed && (active === null || active === document.body)) latest.current()?.focus();
  }, [open]);
}
