/**
 * Test kit (not a test file, not mutated): fake browser + fake backend the app is rendered against.
 */
import { act, cleanup, render } from '@testing-library/preact';
import userEvent from '@testing-library/user-event';
import { afterEach } from 'vitest';
import type { BoardItem, BoardPatch, BoardSnapshot, HumanOp, TranscriptSegment } from '../../src/core/types.js';
import type { OpOutcome } from './api.js';
import { App } from './components/App.js';
import type { SocketLike } from './realtime.js';
import type { Timers } from './store.js';

// Vitest globals are off, so testing-library cannot register its own cleanup.
afterEach(cleanup);

export function makeItem(partial: Partial<BoardItem> & { id: string }): BoardItem {
  return {
    kind: 'decision',
    text: `item ${partial.id}`,
    detail: '',
    status: 'decided',
    owner: '',
    due: '',
    topicId: '',
    origin: 'ai',
    lockedFields: [],
    deleted: false,
    version: 1,
    updatedAt: '2026-12-15T00:00:00.000Z',
    updatedBy: 'AI',
    order: Number(partial.id.replace(/\D/g, '')) || 0,
    ...partial,
  };
}

export function makeSnapshot(
  items: BoardItem[] = [],
  meeting: Partial<BoardSnapshot['meeting']> = {},
  access: BoardSnapshot['access'] = 'edit',
): BoardSnapshot {
  return {
    meeting: {
      id: 'm1',
      title: '週次定例',
      status: 'live',
      summary: '',
      summaryLocked: false,
      revision: 1,
      createdAt: '2026-12-15T00:00:00.000Z',
      endedAt: '',
      ...meeting,
    },
    items,
    access,
  };
}

export function makePatch(revision: number, items: BoardItem[] = [], meeting?: BoardPatch['meeting']): BoardPatch {
  return { type: 'patch', meetingId: 'm1', revision, items, meeting };
}

/** Deterministic timers: nothing fires until `advance` is called. */
export class FakeTimers implements Timers {
  private now = 0;
  private nextId = 1;
  private tasks: Array<{ id: number; at: number; fn: () => void; every?: number }> = [];

  setTimeout(fn: () => void, ms: number): unknown {
    return this.add(fn, ms);
  }
  setInterval(fn: () => void, ms: number): unknown {
    return this.add(fn, ms, ms);
  }
  clearTimeout(handle: unknown): void {
    this.tasks = this.tasks.filter((task) => task.id !== handle);
  }
  clearInterval(handle: unknown): void {
    this.clearTimeout(handle);
  }
  /** Number of timers/intervals still scheduled. */
  get pending(): number {
    return this.tasks.length;
  }
  advance(ms: number): void {
    const end = this.now + ms;
    for (;;) {
      const due = this.tasks.filter((task) => task.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.now = due.at;
      if (due.every) due.at += due.every;
      else this.clearTimeout(due.id);
      due.fn();
    }
    this.now = end;
  }
  private add(fn: () => void, ms: number, every?: number): number {
    const id = this.nextId++;
    this.tasks.push({ id, at: this.now + ms, fn, every });
    return id;
  }
}

export class FakeSocket implements SocketLike {
  closed = false;
  private listeners: Array<{ type: string; listener: (event: { data?: unknown }) => void }> = [];
  constructor(readonly url: string) {}
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    this.listeners.push({ type, listener });
  }
  close(): void {
    this.closed = true;
  }
  emit(type: 'open' | 'message' | 'close', data?: unknown): void {
    this.listeners.filter((entry) => entry.type === type).forEach((entry) => entry.listener({ data }));
  }
}

/** A socket constructor that records every socket it creates. */
export function socketRecorder(): { sockets: FakeSocket[]; Ctor: new (url: string) => FakeSocket } {
  const sockets: FakeSocket[] = [];
  class Recorded extends FakeSocket {
    constructor(url: string) {
      super(url);
      sockets.push(this);
    }
  }
  return { sockets, Ctor: Recorded };
}

export interface OpRequest {
  editor: string;
  op: HumanOp;
}

export interface FakeServer {
  /** Snapshot served by GET /api/meetings/m1. */
  snapshot: BoardSnapshot;
  /** HTTP status of the snapshot endpoint; 0 = network failure. */
  snapshotStatus: number;
  transcript: TranscriptSegment[];
  transcriptStatus: number;
  /** Decides the answer to POST /ops; default acknowledges with the op target at version+1. */
  onOp: (request: OpRequest) => { status: number; outcome?: OpOutcome } | Promise<{ status: number; outcome?: OpOutcome }>;
  /** HTTP status of POST /end; 0 = network failure. */
  endStatus: number;
  /** Every op request received, in order. */
  ops: OpRequest[];
  /** Every request received as `METHOD url`. */
  requests: string[];
  authHeaders: string[];
}

export interface Harness {
  server: FakeServer;
  timers: FakeTimers;
  sockets: FakeSocket[];
  storage: Map<string, string>;
  clipboard: { texts: string[]; fail: boolean };
  user: ReturnType<typeof userEvent.setup>;
  unmount(): void;
  /** Latest socket created by the app. */
  socket(): FakeSocket;
  /** Opens the latest socket (and lets the app react). */
  connect(): Promise<void>;
  /** Server pushes a patch over the latest socket. */
  push(patch: BoardPatch): Promise<void>;
  /** Drops the latest socket. */
  drop(): Promise<void>;
  advance(ms: number): Promise<void>;
  /** Lets pending promises settle. */
  settle(): Promise<void>;
  snapshotFetches(): number;
  /** True when every form submitted so far was handled by the app (no native submit that would reload the page). */
  submitsHandled(): boolean;
}

export interface HarnessOptions {
  hash?: string;
  snapshot?: BoardSnapshot;
  snapshotStatus?: number;
  editor?: string | null;
  apiBaseUrl?: string;
}

export const HREF = 'https://board.example/#/m/m1/k1';

export async function renderApp(options: HarnessOptions = {}): Promise<Harness> {
  const server: FakeServer = {
    snapshot: options.snapshot ?? makeSnapshot(),
    snapshotStatus: options.snapshotStatus ?? 200,
    transcript: [],
    transcriptStatus: 200,
    onOp: ({ op }) => {
      const target = server.snapshot.items.find((item) => 'id' in op && item.id === op.id);
      return target
        ? { status: 200, outcome: { ok: true, item: { ...target, version: target.version + 1 } } }
        : { status: 200, outcome: { ok: true, summary: true } };
    },
    endStatus: 200,
    ops: [],
    requests: [],
    authHeaders: [],
  };
  const timers = new FakeTimers();
  const { sockets, Ctor } = socketRecorder();
  const storage = new Map<string, string>();
  if (options.editor !== null) storage.set('meetup.editor', options.editor ?? '田中');
  const clipboard = { texts: [] as string[], fail: false };
  const base = options.apiBaseUrl ?? '';

  const respond = (status: number, body: unknown) => {
    if (status === 0) throw new TypeError('network down');
    return { status, json: async () => body };
  };

  const view = render(
    <App
      env={{
        config: { apiBaseUrl: base, wsUrl: 'wss://ws.example/live' },
        fetch: async (url, init) => {
          server.requests.push(`${init.method} ${url}`);
          server.authHeaders.push(init.headers.authorization ?? '');
          if (url === `${base}/api/meetings/m1` && init.method === 'GET') {
            return respond(server.snapshotStatus, structuredClone(server.snapshot));
          }
          if (url === `${base}/api/meetings/m1/transcript` && init.method === 'GET') {
            return respond(server.transcriptStatus, { segments: server.transcript });
          }
          if (url === `${base}/api/meetings/m1/ops` && init.method === 'POST') {
            const request = JSON.parse(init.body as string) as OpRequest;
            server.ops.push(request);
            const answer = await server.onOp(request);
            return respond(answer.status, { outcome: answer.outcome });
          }
          if (url === `${base}/api/meetings/m1/end` && init.method === 'POST') {
            return respond(server.endStatus, { ok: true });
          }
          return respond(404, {});
        },
        WebSocket: Ctor,
        timers,
        storage: {
          getItem: (key) => storage.get(key) ?? null,
          setItem: (key, value) => void storage.set(key, value),
        },
        clipboard: {
          writeText: async (text) => {
            if (clipboard.fail) throw new Error('denied');
            clipboard.texts.push(text);
          },
        },
        location: { hash: options.hash ?? '#/m/m1/k1', href: HREF },
      }}
    />,
  );

  const settle = (): Promise<void> => act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
  const socket = (): FakeSocket => sockets[sockets.length - 1] as FakeSocket;
  const emit = (type: 'open' | 'message' | 'close', data?: unknown): Promise<void> =>
    act(async () => {
      socket().emit(type, data);
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
  await settle();
  const submits: boolean[] = [];
  view.container.addEventListener('submit', (event) => submits.push(event.defaultPrevented));

  return {
    submitsHandled: () => submits.length > 0 && submits.every((prevented) => prevented),
    server,
    timers,
    sockets,
    storage,
    clipboard,
    user: userEvent.setup(),
    unmount: view.unmount,
    socket,
    connect: () => emit('open'),
    push: (patch) => emit('message', JSON.stringify(patch)),
    drop: () => emit('close'),
    advance: (ms) =>
      act(async () => {
        timers.advance(ms);
        for (let i = 0; i < 10; i++) await Promise.resolve();
      }),
    settle,
    snapshotFetches: () => server.requests.filter((request) => request === `GET ${base}/api/meetings/m1`).length,
  };
}
