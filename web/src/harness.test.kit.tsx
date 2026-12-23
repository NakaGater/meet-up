/**
 * Test kit (not a test file, not mutated): renders board components — or the whole app — against the fake
 * backend, with deterministic timers.
 */
import { act, cleanup, render } from '@testing-library/preact';
import userEvent from '@testing-library/user-event';
import type { JSX } from 'preact';
import { afterAll, afterEach, expect } from 'vitest';
import type { BoardSnapshot } from '../../src/core/types.js';
import { createApi } from './api.js';
import { App } from './components/App.js';
import { useCtx, type Ctx, type MapViewProps, type Ui } from './components/ctx.js';
import type { Env } from './env.js';
import { createFakeBackend, FakeTimers, makeSnapshot, type FakeBackend } from './fakeBackend.kit.js';
import { connectRealtime } from './realtime.js';
import { createStore, type Store } from './store.js';
import { language } from './i18n/lang.js';

export * from './fakeBackend.kit.js';

/** Elements scrolled into view so far in this test (jsdom has no layout, so the call is recorded instead). */
export const revealed: Array<{ element: Element; options: unknown }> = [];
Element.prototype.scrollIntoView = function scrollIntoView(this: Element, options?: unknown): void {
  revealed.push({ element: this, options });
};

// Vitest globals are off, so testing-library cannot register its own cleanup.
afterEach(() => {
  cleanup();
  revealed.length = 0;
  delete document.documentElement.dataset.theme;
  // Tests read the board in Japanese unless they say otherwise (a test that switched must not leak into the next).
  language.set('ja');
});

// Preact schedules effects with a 35 ms fallback timer; let the last one fire before jsdom is torn down.
afterAll(() => new Promise<void>((resolve) => void setTimeout(resolve, 50)));

/** Kana, kanji and full-width punctuation. */
const JAPANESE = /[\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]/;

/**
 * Nothing on the page reads Japanese: its text and every name, tooltip, placeholder and value text. `content`
 * is what the test itself put there as words of the meeting (never translated); the language switch names
 * Japanese in Japanese.
 */
export function expectNoJapanese(container: Element = document.body, content: readonly string[] = []): void {
  const read = [container, ...container.querySelectorAll('*')].flatMap((element) => ['aria-label', 'title', 'placeholder', 'aria-valuetext', 'alt'].map((name) => element.getAttribute(name) ?? ''));
  const words = ['日本語', ...content].reduce((rest, known) => rest.replaceAll(known, ''), [container.textContent ?? '', ...read].join('\n'));
  const left = words.split('\n').filter((line) => JAPANESE.test(line));
  expect(left).toEqual([]);
}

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
  /** Runs against the backend before the store starts. */
  before?: (backend: FakeBackend) => void;
  /** Runs against the store after the board has loaded, before the first assertion. */
  prepare?: (store: Store, backend: FakeBackend) => void | Promise<void>;
}

export function makeStore(snapshot: BoardSnapshot, options: BoardOptions = {}): { store: Store; backend: FakeBackend; timers: FakeTimers } {
  const timers = new FakeTimers();
  const backend = createFakeBackend(snapshot, timers.now);
  options.before?.(backend);
  const dismissed = [...(options.dismissed ?? [])];
  const store = createStore({
    api: createApi((url, init) => backend.fetch(url, init), '', snapshot.meeting.id, 'k1', async () => {}),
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
    random: () => 0,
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

/** A `Ui` that records what the component asked the shell to do (as `name:argument`). */
export function fakeUi(over: Partial<Ui> = {}): Ui & { calls: string[] } {
  const calls: string[] = [];
  const log =
    (name: string) =>
    (argument: unknown = ''): void =>
      void calls.push(`${name}:${typeof argument === 'string' ? argument : ''}`);
  return {
    calls,
    view: 'outline',
    setView: log('setView'),
    theme: 'system',
    cycleTheme: log('cycleTheme'),
    dialog: '',
    openDialog: log('openDialog'),
    timelineOpen: false,
    toggleTimeline: log('toggleTimeline'),
    jump: log('jump'),
    copyMarkdown: log('copyMarkdown'),
    link: 'https://board.example/app/#/m/m1/k1',
    copyLink: log('copyLink'),
    navigate: log('navigate'),
    rename: log('rename'),
    ...over,
  };
}

export interface AppOptions {
  /** Default `#/m/m1/k1`. */
  hash?: string;
  /** Stored display name; '' = none yet (default 田中). */
  name?: string;
  phone?: boolean;
  dark?: boolean;
  /** Extra localStorage entries. */
  stored?: Record<string, string>;
  /** Runs before the app is rendered. */
  prepare?: (backend: FakeBackend) => void;
  /** The browser's languages; absent = the page is not told any (Japanese, no switch). */
  languages?: string[];
  /** Where the API is (default '': this site). */
  apiBaseUrl?: string;
  /** The map view to inject (default: a stub that shows the title). */
  MapView?: (props: MapViewProps) => JSX.Element;
}

export interface AppHarness {
  backend: FakeBackend;
  timers: FakeTimers;
  user: ReturnType<typeof userEvent.setup>;
  env: Env;
  storage: Map<string, string>;
  /** Texts written to the clipboard; set `clipboardFails` to make writing fail. */
  copied: string[];
  clipboardFails: boolean;
  advance(ms: number): Promise<void>;
  settle(): Promise<void>;
  unmount(): void;
}

export function StubMap({ ctx }: MapViewProps): JSX.Element {
  return <p>map of {ctx.model.meeting.title}</p>;
}

/** Renders the whole app against the fake backend and a fake browser environment. */
export async function renderApp(snapshot: BoardSnapshot = makeSnapshot(), options: AppOptions = {}): Promise<AppHarness> {
  const timers = new FakeTimers();
  const backend = createFakeBackend(snapshot, timers.now);
  options.prepare?.(backend);
  const storage = new Map<string, string>(Object.entries({ 'meetup.name': options.name ?? '田中', ...options.stored }));
  const listeners = new Set<() => void>();
  let hash = options.hash ?? '#/m/m1/k1';
  const harness: AppHarness = {
    backend,
    timers,
    user: userEvent.setup(),
    storage,
    copied: [],
    clipboardFails: false,
    env: {
      config: { apiBaseUrl: options.apiBaseUrl ?? '', wsUrl: 'wss://board.example/ws' },
      fetch: (url, init) => backend.fetch(url.slice((options.apiBaseUrl ?? '').length), init),
      WebSocket: backend.WebSocket,
      timers,
      storage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => void storage.set(key, value) },
      clipboard: {
        writeText: async (text) => {
          if (harness.clipboardFails) throw new Error('denied');
          harness.copied.push(text);
        },
      },
      location: {
        get hash() {
          return hash;
        },
        set hash(next: string) {
          hash = next;
          act(() => listeners.forEach((listener) => listener()));
        },
        get href() {
          return `https://board.example/app/${hash}`;
        },
      },
      now: timers.now,
      random: () => 0,
      onHashChange(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      ...(options.languages ? { languages: () => options.languages as string[] } : {}),
      prefersDark: () => options.dark === true,
      isPhone: () => options.phone === true,
    },
    advance: (ms) =>
      act(async () => {
        timers.advance(ms);
        for (let i = 0; i < 30; i++) await Promise.resolve();
      }),
    settle,
    unmount: () => undefined,
  };
  const view = render(<App env={harness.env} MapView={options.MapView ?? StubMap} />);
  harness.unmount = () => act(() => view.unmount());
  await settle();
  return harness;
}
