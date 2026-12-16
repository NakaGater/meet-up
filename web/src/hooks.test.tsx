// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/preact';
import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeTimers } from './fakeBackend.kit.js';
import { useKeyDown, useMount, useNow, useReveal, useRestoreFocus, useStoreState, type Readable } from './hooks.js';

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

describe('useReveal', () => {
  function List({ id }: { id: string | undefined }): JSX.Element {
    const ref = useReveal<HTMLUListElement>(id);
    return (
      <ul ref={ref}>
        <li data-id="a">A</li>
        <li data-id="b">B</li>
        <li>no id</li>
      </ul>
    );
  }
  it('scrolls the marked element into view when the id changes, and only then', () => {
    const calls: Array<[string, unknown]> = [];
    Element.prototype.scrollIntoView = function record(this: Element, options?: unknown): void {
      calls.push([this.textContent ?? '', options]);
    };
    const view = render(<List id="b" />);
    expect(calls).toEqual([['B', { block: 'nearest' }]]);
    view.rerender(<List id="b" />);
    expect(calls).toHaveLength(1);
    view.rerender(<List id="a" />);
    expect(calls.at(-1)).toEqual(['A', { block: 'nearest' }]);
    view.rerender(<List id={undefined} />);
    view.rerender(<List id="zzz" />);
    expect(calls).toHaveLength(2);
  });
});

describe('useKeyDown', () => {
  it('hears key presses anywhere on the page with the latest handler, until unmounted', () => {
    const heard: string[] = [];
    function Listener({ tag }: { tag: string }): JSX.Element {
      useKeyDown((event) => heard.push(`${tag}:${event.key}`));
      return <input aria-label="field" />;
    }
    const view = render(<Listener tag="one" />);
    fireEvent.keyDown(document.body, { key: 'a' });
    fireEvent.keyDown(screen.getByLabelText('field'), { key: 'b' });
    view.rerender(<Listener tag="two" />);
    fireEvent.keyDown(document.body, { key: 'c' });
    expect(heard).toEqual(['one:a', 'one:b', 'two:c']);
    act(() => view.unmount());
    fireEvent.keyDown(document.body, { key: 'd' });
    expect(heard).toHaveLength(3);
  });
});

describe('useRestoreFocus', () => {
  /** An "editor" that can be opened and closed from outside, a button to hand the focus back to, and another button. */
  function Host({ open, target = true }: { open: boolean; target?: boolean }): JSX.Element {
    const [ref, setRef] = useState<HTMLButtonElement | null>(null);
    useRestoreFocus(open, () => (target ? ref : null));
    return (
      <div>
        <button type="button" ref={setRef}>
          opener
        </button>
        <button type="button">elsewhere</button>
        {open && <input aria-label="editor" />}
      </div>
    );
  }
  const opener = (): HTMLElement => screen.getByRole('button', { name: 'opener' });

  it('hands the focus to the target when the editor that held it closes', () => {
    const view = render(<Host open />);
    screen.getByLabelText('editor').focus();
    view.rerender(<Host open={false} />);
    expect(document.activeElement).toBe(opener());
  });
  it('does nothing while open, nor on a page that has never had an editor, even with nothing focused', () => {
    const view = render(<Host open={false} />);
    expect(document.activeElement).toBe(document.body);
    view.rerender(<Host open />);
    expect(document.activeElement).toBe(document.body);
    view.rerender(<Host open />);
    expect(document.activeElement).toBe(document.body);
  });
  it('does nothing when it starts closed, even if the target already exists', () => {
    const button = document.createElement('button');
    document.body.append(button);
    function Closed(): JSX.Element {
      useRestoreFocus(false, () => button);
      return <p>idle</p>;
    }
    render(<Closed />);
    expect(document.activeElement).toBe(document.body);
    button.remove();
  });
  it('does nothing for an editor that is open from the start and has not taken the focus', () => {
    render(<Host open />);
    expect(document.activeElement).toBe(document.body);
  });
  it('leaves the focus where the user moved it', () => {
    const view = render(<Host open />);
    screen.getByRole('button', { name: 'elsewhere' }).focus();
    view.rerender(<Host open={false} />);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'elsewhere' }));
  });
  it('copes with a target that is gone', () => {
    const view = render(<Host open target={false} />);
    screen.getByLabelText('editor').focus();
    expect(() => view.rerender(<Host open={false} target={false} />)).not.toThrow();
    expect(document.activeElement).toBe(document.body);
  });
  it('works again for the next editor, and always asks for the latest target', () => {
    const view = render(<Host open />);
    screen.getByLabelText('editor').focus();
    view.rerender(<Host open={false} />);
    view.rerender(<Host open />);
    screen.getByLabelText('editor').focus();
    view.rerender(<Host open={false} />);
    expect(document.activeElement).toBe(opener());
  });
});
