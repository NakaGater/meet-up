/**
 * Test kit (not a test file, not mutated): renders board components — or the whole app — against the fake
 * backend, with deterministic timers.
 */
import { act, cleanup, render } from '@testing-library/preact';
import userEvent from '@testing-library/user-event';
import type { JSX } from 'preact';
import { afterEach } from 'vitest';
import type { BoardSnapshot } from '../../src/core/types.js';
import { createApi } from './api.js';
import { useCtx, type Ctx } from './components/ctx.js';
import { createFakeBackend, FakeTimers, makeSnapshot, type FakeBackend } from './fakeBackend.kit.js';
import { connectRealtime } from './realtime.js';
import { createStore, type Store } from './store.js';

export * from './fakeBackend.kit.js';

// Vitest globals are off, so testing-library cannot register its own cleanup.
afterEach(cleanup);

export const settle = (): Promise<void> =>
  act(async () => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
  });

export interface BoardHarness {
  store: Store;
  backend: FakeBackend;
  timers: FakeTimers;
  user: ReturnType<typeof userEvent.setup>;
  /** Ops received by the server so far (without the editor). */
  ops(): unknown[];
  advance(ms: number): Promise<void>;
  settle(): Promise<void>;
  unmount(): void;
  container: HTMLElement;
}

export interface BoardOptions {
  name?: string;
  dismissed?: string[];
  /** Runs against the store after the board has loaded, before the first assertion. */
  prepare?: (store: Store, backend: FakeBackend) => void | Promise<void>;
}

export function makeStore(snapshot: BoardSnapshot, options: BoardOptions = {}): { store: Store; backend: FakeBackend; timers: FakeTimers } {
  const timers = new FakeTimers();
  const backend = createFakeBackend(snapshot, timers.now);
  const dismissed = [...(options.dismissed ?? [])];
  const store = createStore({
    api: createApi((url, init) => backend.fetch(url, init), '', snapshot.meeting.id, 'k1'),
    timers,
    now: timers.now,
    name: options.name ?? '田中',
    dismissed,
    onDismiss: (id) => {
      dismissed.push(id);
      return [...dismissed];
    },
    connect: (handlers, name) =>
      connectRealtime({ url: 'wss://board.example/ws', WebSocket: backend.WebSocket, timers, credentials: () => ({ meetingId: snapshot.meeting.id, key: 'k1', name: name() }), ...handlers }),
  });
  return { store, backend, timers };
}

function Host({ store, timers, ui }: { store: Store; timers: FakeTimers; ui: (ctx: Ctx) => JSX.Element }): JSX.Element {
  const ctx = useCtx(store, { now: timers.now, timers });
  return ctx ? ui(ctx) : <p>loading</p>;
}

/** Renders `ui` with a live `Ctx` over a started store. */
export async function renderBoard(ui: (ctx: Ctx) => JSX.Element, snapshot: BoardSnapshot = makeSnapshot(), options: BoardOptions = {}): Promise<BoardHarness> {
  const { store, backend, timers } = makeStore(snapshot, options);
  store.start();
  await settle();
  await options.prepare?.(store, backend);
  const view = render(<Host store={store} timers={timers} ui={ui} />);
  await settle();
  return {
    store,
    backend,
    timers,
    user: userEvent.setup(),
    ops: () => backend.ops.map((request) => request.op),
    advance: (ms) =>
      act(async () => {
        timers.advance(ms);
        for (let i = 0; i < 30; i++) await Promise.resolve();
      }),
    settle,
    unmount: () => act(() => view.unmount()),
    container: view.container as HTMLElement,
  };
}
