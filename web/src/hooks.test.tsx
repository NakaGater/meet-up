// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/preact';
import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeTimers } from './fakeBackend.kit.js';
import { useMount, useNow, useStoreState, type Readable } from './hooks.js';

afterEach(cleanup);

function counter(initial = 0) {
  let value = initial;
  const listeners = new Set<() => void>();
  let subscriptions = 0;
  const store: Readable<number> = {
    getState: () => value,
    subscribe(listener) {
      subscriptions++;
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    store,
    set(next: number) {
      value = next;
      listeners.forEach((listener) => listener());
    },
    listeners,
    subscriptions: () => subscriptions,
  };
}

let renders = 0;
function Show({ store }: { store: Readable<number> }): JSX.Element {
  renders++;
  return <p>value {useStoreState(store)}</p>;
}

describe('useStoreState', () => {
  it('renders the current value and follows changes', () => {
    const source = counter(1);
    render(<Show store={source.store} />);
    expect(screen.getByText('value 1')).toBeTruthy();
    act(() => source.set(2));
    expect(screen.getByText('value 2')).toBeTruthy();
  });

  it('does not miss a change made between the first render and the subscription', () => {
    const source = counter(1);
    // A sibling that changes the store while the tree is being rendered: after Show has read the value,
    // before its effect subscribes.
    function Racer(): null {
      if (source.store.getState() === 1) source.set(2);
      return null;
    }
    render(
      <div>
        <Show store={source.store} />
        <Racer />
      </div>,
    );
    expect(screen.getByText('value 2')).toBeTruthy();
  });

  it('does not re-render when notified without a change', () => {
    const source = counter(1);
    render(<Show store={source.store} />);
    const before = renders;
    act(() => source.set(1));
    expect(renders).toBe(before);
  });

  it('unsubscribes on unmount', () => {
    const source = counter(1);
    const view = render(<Show store={source.store} />);
    expect(source.listeners.size).toBe(1);
    act(() => view.unmount());
    expect(source.listeners.size).toBe(0);
  });

  it('subscribes once, not on every render', () => {
    const source = counter(1);
    render(<Show store={source.store} />);
    act(() => source.set(2));
    act(() => source.set(3));
    expect(source.subscriptions()).toBe(1);
  });

  it('moves to another store when given one', () => {
    const first = counter(1);
    const second = counter(10);
    const view = render(<Show store={first.store} />);
    view.rerender(<Show store={second.store} />);
    expect(screen.getByText('value 10')).toBeTruthy();
    expect(first.listeners.size).toBe(0);
    act(() => second.set(11));
    expect(screen.getByText('value 11')).toBeTruthy();
  });
});

describe('useMount', () => {
  it('runs the effect once and its cleanup on unmount', () => {
    const log: string[] = [];
    function Probe(): JSX.Element {
      const [count, setCount] = useState(0);
      useMount(() => {
        log.push('mount');
        return () => log.push('unmount');
      });
      return <button onClick={() => setCount(count + 1)}>clicked {count}</button>;
    }
    const view = render(<Probe />);
    act(() => screen.getByRole('button').click());
    expect(screen.getByText('clicked 1')).toBeTruthy();
    expect(log).toEqual(['mount']);
    act(() => view.unmount());
    expect(log).toEqual(['mount', 'unmount']);
  });
});

describe('useNow', () => {
  function Clock({ clock }: { clock: { now(): number; timers: FakeTimers } }): JSX.Element {
    return <p>{useNow(clock, 1000)}</p>;
  }
  it('shows the clock and ticks at the given period until unmounted', () => {
    const timers = new FakeTimers(Date.parse('2026-12-15T00:00:00.000Z'));
    const view = render(<Clock clock={{ now: timers.now, timers }} />);
    expect(screen.getByText('2026-12-15T00:00:00.000Z')).toBeTruthy();
    act(() => timers.advance(999));
    expect(screen.getByText('2026-12-15T00:00:00.000Z')).toBeTruthy();
    act(() => timers.advance(1));
    expect(screen.getByText('2026-12-15T00:00:01.000Z')).toBeTruthy();
    act(() => timers.advance(2000));
    expect(screen.getByText('2026-12-15T00:00:03.000Z')).toBeTruthy();
    act(() => view.unmount());
    expect(timers.pending).toBe(0);
  });
});
