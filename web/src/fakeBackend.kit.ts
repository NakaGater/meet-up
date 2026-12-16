/**
 * In-memory stand-in for the server (not mutated, not part of the production bundle): used by the tests
 * and by the dev fixture harness (web/dev). Ops run through the real domain rules (`applyHumanOp`), every
 * change bumps the revision, stores an event and is pushed as a patch to the authenticated sockets.
 */
import { applyHumanOp } from '../../src/core/board.js';
import type { BoardEvent, BoardItem, BoardPatch, BoardSnapshot, HumanOp, ItemKind, PresenceMessage, TranscriptSegment } from '../../src/core/types.js';
import type { FetchLike, FetchResponse, OpOutcome } from './api.js';
import type { SocketLike } from './realtime.js';
import type { Timers } from './store.js';

export const T0 = '2026-12-15T00:00:00.000Z';
export const T0_MS = Date.parse(T0);

export function makeItem(partial: Partial<BoardItem> & { id: string; kind: ItemKind }): BoardItem {
  return {
    text: `item ${partial.id}`,
    detail: '',
    status: '',
    owner: '',
    due: '',
    parentId: '',
    optionMode: '',
    axis: '',
    chosen: [],
    rationale: '',
    rejectedReason: '',
    speaker: '',
    plannedMinutes: 0,
    from: '',
    to: '',
    linkType: '',
    evidence: [],
    confidence: 'high',
    confirmedBy: '',
    rejectedEvidence: [],
    reconsider: '',
    revisits: 0,
    activeSeconds: 0,
    activeSince: '',
    pos: null,
    reactions: {},
    origin: 'ai',
    lockedFields: [],
    deleted: false,
    version: 1,
    createdAt: T0,
    updatedAt: T0,
    updatedBy: 'AI',
    order: Number(partial.id.replace(/\D/g, '')) || 0,
    ...partial,
  };
}

export function makeSnapshot(items: BoardItem[] = [], meeting: Partial<BoardSnapshot['meeting']> = {}): BoardSnapshot {
  return {
    meeting: { id: 'm1', title: '週次定例', status: 'live', summary: '', summaryLocked: false, nextUp: '', aiPaused: '', revision: 1, createdAt: T0, endedAt: '', ...meeting },
    items,
  };
}

export function makePatch(revision: number, items: BoardItem[] = [], meeting?: BoardPatch['meeting']): BoardPatch {
  return { type: 'patch', meetingId: 'm1', revision, items, ...(meeting ? { meeting } : {}) };
}

export function makeEvent(revision: number, items: BoardItem[], extra: Partial<BoardEvent> = {}): BoardEvent {
  return { revision, at: new Date(T0_MS + revision * 60000).toISOString(), by: 'AI', items, ...extra };
}

/** Deterministic timers and clock: nothing fires until `advance` is called. */
export class FakeTimers implements Timers {
  private elapsed = 0;
  private nextId = 1;
  private tasks: Array<{ id: number; at: number; fn: () => void; every?: number }> = [];
  constructor(private readonly epoch: number = T0_MS) {}

  now = (): number => this.epoch + this.elapsed;
  setTimeout = (fn: () => void, ms: number): unknown => this.add(fn, ms);
  setInterval = (fn: () => void, ms: number): unknown => this.add(fn, ms, ms);
  clearTimeout = (handle: unknown): void => {
    this.tasks = this.tasks.filter((task) => task.id !== handle);
  };
  clearInterval = (handle: unknown): void => this.clearTimeout(handle);
  /** Number of timers/intervals still scheduled. */
  get pending(): number {
    return this.tasks.length;
  }
  advance(ms: number): void {
    const end = this.elapsed + ms;
    for (;;) {
      const due = this.tasks.filter((task) => task.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.elapsed = due.at;
      if (due.every) due.at += due.every;
      else this.clearTimeout(due.id);
      due.fn();
    }
    this.elapsed = end;
  }
  private add(fn: () => void, ms: number, every?: number): number {
    const id = this.nextId++;
    this.tasks.push({ id, at: this.elapsed + Math.max(0, ms), fn, ...(every ? { every } : {}) });
    return id;
  }
}

export class FakeSocket implements SocketLike {
  closed = false;
  /** Parsed messages the client sent. */
  sent: Array<Record<string, unknown>> = [];
  private listeners: Array<{ type: string; listener: (event: { data?: unknown }) => void }> = [];
  constructor(readonly url: string) {}
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    this.listeners.push({ type, listener });
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
    this.onSend?.(this);
  }
  close(): void {
    this.closed = true;
  }
  onSend?: (socket: FakeSocket) => void;
  emit(type: 'open' | 'message' | 'close', data?: unknown): void {
    this.listeners.filter((entry) => entry.type === type).forEach((entry) => entry.listener({ data: typeof data === 'object' ? JSON.stringify(data) : data }));
  }
  presence(): Array<Record<string, unknown>> {
    return this.sent.filter((message) => message.type === 'presence');
  }
}

export interface OpRequest {
  editor: string;
  op: HumanOp;
}

export interface FakeBackend {
  snapshot: BoardSnapshot;
  transcript: TranscriptSegment[];
  transcriptPageSize: number;
  events: BoardEvent[];
  /** Events served per page. */
  pageSize: number;
  /** Forced HTTP status per endpoint name ('snapshot' | 'transcript' | 'events' | 'ops' | 'end' | 'rotate' | 'delete' | 'clear'); 0 = network failure. */
  fail: Partial<Record<string, number>>;
  /** Overrides the answer to POST /ops. */
  onOp?: (request: OpRequest) => { status: number; outcome?: OpOutcome } | undefined;
  /** What auth answers: 'ok' or a failure reason. */
  auth: 'ok' | 'invalid' | 'full';
  /** When false, sockets stay silent until `open(socket)` is called. */
  autoOpen: boolean;
  ops: OpRequest[];
  /** Every request received as `METHOD path`. */
  requests: string[];
  authHeaders: string[];
  sockets: FakeSocket[];
  newKey: string;
  rotateUrl?: string;
  fetch: FetchLike;
  WebSocket: new (url: string) => FakeSocket;
  socket(): FakeSocket;
  /** Completes the handshake of a socket by hand (autoOpen = false). */
  open(socket?: FakeSocket): void;
  /** Server-side change (e.g. the AI): bumps the revision, stores the event, pushes the patch. */
  change(items: BoardItem[], meeting?: BoardPatch['meeting'], by?: string, removed?: string[]): BoardPatch;
  /** Same, but nothing is pushed (a lost patch). */
  changeSilently(items: BoardItem[], meeting?: BoardPatch['meeting']): BoardPatch;
  push(message: BoardPatch | PresenceMessage | Record<string, unknown>): void;
  count(request: string): number;
}

export function createFakeBackend(initial: BoardSnapshot = makeSnapshot(), now: () => number = () => T0_MS, baseUrl = ''): FakeBackend {
  const prefix = `${baseUrl}/api/meetings/${initial.meeting.id}`;
  let counter = Math.max(0, ...initial.items.map((item) => Number(item.id.replace(/\D/g, '')) || 0));
  const respond = (status: number | undefined, fallback: number, body: unknown): FetchResponse => {
    if (status === 0) throw new TypeError('network down');
    return { status: status ?? fallback, json: async () => (status === undefined || status === fallback ? body : {}) };
  };
  const apply = (items: BoardItem[], meeting: BoardPatch['meeting'] | undefined, by: string, silent: boolean, removed?: string[]): BoardPatch => {
    const byId = new Map(backend.snapshot.items.map((item) => [item.id, item]));
    for (const item of items) byId.set(item.id, item);
    for (const id of removed ?? []) byId.delete(id);
    const revision = backend.snapshot.meeting.revision + 1;
    backend.snapshot = { meeting: { ...backend.snapshot.meeting, ...meeting, revision }, items: [...byId.values()] };
    const patch: BoardPatch = { type: 'patch', meetingId: initial.meeting.id, revision, items, ...(meeting ? { meeting } : {}), ...(removed ? { removed } : {}) };
    backend.events.push({ revision, at: new Date(now()).toISOString(), by, items, ...(meeting ? { meeting } : {}), ...(removed ? { removed } : {}) });
    if (!silent) backend.push(patch);
    return patch;
  };
  const handshake = (socket: FakeSocket): void => {
    const auth = socket.sent.find((message) => message.type === 'auth');
    if (!auth || socket.closed) return;
    if (backend.auth !== 'ok' || auth.key !== backend.key) socket.emit('message', { type: 'auth_failed', reason: backend.auth === 'full' ? 'full' : 'invalid' });
    else socket.emit('message', { type: 'auth_ok', peer: `self${backend.sockets.indexOf(socket)}` });
  };
  class Socket extends FakeSocket {
    constructor(url: string) {
      super(url);
      backend.sockets.push(this);
      queueMicrotask(() => {
        if (backend.autoOpen) backend.open(this);
      });
    }
  }
  const backend: FakeBackend & { key: string } = {
    key: 'k1',
    snapshot: initial,
    transcript: [],
    transcriptPageSize: 500,
    events: [],
    pageSize: 100,
    fail: {},
    auth: 'ok',
    autoOpen: true,
    ops: [],
    requests: [],
    authHeaders: [],
    sockets: [],
    newKey: 'k2',
    WebSocket: Socket,
    socket: () => backend.sockets.at(-1) as FakeSocket,
    open(socket = backend.socket()) {
      socket.emit('open');
      handshake(socket);
    },
    change: (items, meeting, by = 'AI', removed) => apply(items, meeting, by, false, removed),
    changeSilently: (items, meeting) => apply(items, meeting, 'AI', true),
    push(message) {
      for (const socket of backend.sockets) if (!socket.closed) socket.emit('message', message);
    },
    count: (request) => backend.requests.filter((entry) => entry === request).length,
    async fetch(url, init) {
      const path = url.startsWith(prefix) ? url.slice(prefix.length) : `!${url}`;
      backend.requests.push(`${init.method} ${path}`);
      backend.authHeaders.push(init.headers.authorization ?? '');
      const route = `${init.method} ${path.split('?')[0]}`;
      if (init.headers.authorization !== `Bearer ${backend.key}`) return respond(undefined, 404, {});
      if (route === 'GET ') return respond(backend.fail.snapshot, 200, structuredClone(backend.snapshot));
      if (route === 'GET /transcript') {
        const after = Number(new URLSearchParams(path.split('?')[1]).get('after'));
        const rest = backend.transcript.filter((segment) => segment.seq > after);
        return respond(backend.fail.transcript, 200, { segments: rest.slice(0, backend.transcriptPageSize), more: rest.length > backend.transcriptPageSize });
      }
      if (route === 'GET /events') {
        const after = Number(new URLSearchParams(path.split('?')[1]).get('after'));
        const rest = backend.events.filter((event) => event.revision > after);
        return respond(backend.fail.events, 200, { events: rest.slice(0, backend.pageSize), more: rest.length > backend.pageSize });
      }
      if (route === 'POST /ops') {
        const request = JSON.parse(init.body as string) as OpRequest;
        backend.ops.push(request);
        const forced = backend.onOp?.(request);
        if (forced) return respond(undefined, forced.status, { outcome: forced.outcome });
        if (backend.fail.ops !== undefined) return respond(backend.fail.ops, 200, {});
        const { meeting, items } = backend.snapshot;
        const state = { items, itemCounter: counter, summary: meeting.summary, summaryLocked: meeting.summaryLocked, nextUp: meeting.nextUp };
        const result = applyHumanOp(state, request.op, { now: new Date(now()).toISOString(), editor: request.editor });
        counter = result.state.itemCounter;
        if (result.changed.length > 0 || result.summaryChanged) {
          apply(result.changed, result.summaryChanged ? { summary: result.state.summary, summaryLocked: result.state.summaryLocked } : undefined, request.editor, false);
        }
        const conflict = !result.outcome.ok && result.outcome.reason === 'conflict';
        return respond(undefined, conflict ? 409 : 200, { outcome: result.outcome });
      }
      if (route === 'POST /end') return respond(backend.fail.end, 200, { ok: true });
      if (route === 'POST /rotate-keys') {
        const answer = respond(backend.fail.rotate, 200, { url: backend.rotateUrl ?? `https://board.example/#/m/${initial.meeting.id}/${backend.newKey}` });
        if (answer.status === 200) backend.key = backend.newKey;
        return answer;
      }
      if (route === 'DELETE ') return respond(backend.fail.delete, 204, {});
      if (route === 'DELETE /events') {
        if (backend.fail.clear !== undefined) return respond(backend.fail.clear, 200, {});
        const historyClearedAt = new Date(now()).toISOString();
        backend.events = [];
        const revision = backend.snapshot.meeting.revision + 1;
        backend.snapshot = { ...backend.snapshot, meeting: { ...backend.snapshot.meeting, historyClearedAt, historyTruncated: false, revision } };
        backend.push({ type: 'patch', meetingId: initial.meeting.id, revision, items: [], meeting: { historyClearedAt, historyTruncated: false } });
        return respond(undefined, 200, { historyClearedAt });
      }
      return respond(undefined, 404, {});
    },
  };
  return backend;
}
