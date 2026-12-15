// @vitest-environment jsdom
import { act, screen } from '@testing-library/preact';
import { render } from 'preact';
import { afterEach, describe, expect, it } from 'vitest';
import type { Api } from '../api.js';
import type { Env } from '../env.js';
import { makeSnapshot } from '../harness.test.kit.js';
import type { Store, ViewState } from '../store.js';
import { BoardPage } from './Board.js';

/** A store the test moves by hand; like the real one it only notifies whoever is subscribed at that moment. */
function manualStore(): Store & { set(state: ViewState): void } {
  let state: ViewState = { connected: false, fresh: [] };
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next) {
      state = next;
      listeners.forEach((listener) => listener());
    },
    start() {},
    stop() {},
    refresh: async () => {},
    sendOp: async () => ({ status: 'ok' }),
  };
}

const env = {
  storage: { getItem: () => '田中', setItem() {} },
  clipboard: { writeText: async () => {} },
  location: { hash: '#/m/m1/k1', href: 'https://board.example/#/m/m1/k1' },
} as unknown as Env;

let container: HTMLElement;

/**
 * Renders the page and lets the store change before the page's effects have run - what happens in a
 * browser when the first API answer arrives within the frame of the first paint (a fast network).
 */
async function renderThenChangeBeforeEffects(change: ViewState): Promise<Store & { set(state: ViewState): void }> {
  const store = manualStore();
  container = document.body.appendChild(document.createElement('div'));
  await act(() => {
    render(<BoardPage env={env} api={{} as Api} store={store} />, container);
    store.set(change);
  });
  return store;
}

afterEach(() => {
  render(null, container);
  container.remove();
});

describe('board page: store changes between the first render and the page starting to listen', () => {
  it('shows a board that arrived in that gap', async () => {
    await renderThenChangeBeforeEffects({ board: makeSnapshot([], { title: '採用定例' }), connected: true, fresh: [] });
    expect(screen.getByRole('heading', { level: 1, name: '採用定例' })).toBeTruthy();
    expect(screen.getByText('接続中')).toBeTruthy();
    expect(screen.queryByText('読み込み中…')).toBeNull();
  });

  it('shows the not-found message when the refusal arrived in that gap', async () => {
    await renderThenChangeBeforeEffects({ loadError: 'notfound', connected: false, fresh: [] });
    expect(screen.getByRole('status').textContent).toBe('会議が見つからないか、リンクが無効です');
  });

  it('keeps following the store afterwards', async () => {
    const store = await renderThenChangeBeforeEffects({ board: makeSnapshot([], { title: '採用定例' }), connected: true, fresh: [] });
    await act(() => store.set({ board: makeSnapshot([], { title: '採用定例（改）' }), connected: false, fresh: [] }));
    expect(screen.getByRole('heading', { level: 1, name: '採用定例（改）' })).toBeTruthy();
    expect(screen.getByText('再接続中')).toBeTruthy();
  });
});
