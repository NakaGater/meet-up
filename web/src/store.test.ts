import { describe, expect, it } from 'vitest';
import type { BoardSnapshot, HumanOp } from '../../src/core/types.js';
import { ApiError, type Api, type OpOutcome } from './api.js';
import { FakeTimers, makeItem, makePatch, makeSnapshot } from './harness.test.kit.js';
import { createStore, type RealtimeHandlers } from './store.js';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

function setup(initial: BoardSnapshot = makeSnapshot([makeItem({ id: 'i1' })], { revision: 5 })) {
  const backend = {
    snapshot: initial as BoardSnapshot | Error,
    fetches: 0,
    ops: [] as Array<{ editor: string; op: HumanOp }>,
    outcome: { ok: true, summary: true } as OpOutcome | Error,
  };
  const api: Api = {
    async getSnapshot() {
      backend.fetches += 1;
      if (backend.snapshot instanceof Error) throw backend.snapshot;
      return backend.snapshot;
    },
    async getTranscript() {
      return [];
    },
    async sendOp(editor, op) {
      backend.ops.push({ editor, op });
      if (backend.outcome instanceof Error) throw backend.outcome;
      return backend.outcome;
    },
    async endMeeting() {},
  };
  const timers = new FakeTimers();
  const connections: Array<RealtimeHandlers & { closed: boolean }> = [];
  const store = createStore({
    api,
    timers,
    connect(handlers) {
      const connection = { ...handlers, closed: false };
      connections.push(connection);
      return { close: () => void (connection.closed = true) };
    },
  });
  let notifications = 0;
  const unsubscribe = store.subscribe(() => (notifications += 1));
  return { backend, timers, connections, store, unsubscribe, notifications: () => notifications };
}

async function started(initial?: BoardSnapshot) {
  const ctx = setup(initial);
  ctx.store.start();
  await flush();
  return { ...ctx, live: ctx.connections[0]! };
}

describe('store: loading', () => {
  it('starts empty and disconnected', () => {
    const { store, connections } = setup();
    expect(store.getState()).toEqual({ connected: false, fresh: [] });
    expect(connections).toHaveLength(0);
  });

  it('loads the snapshot, tells subscribers, then goes live', async () => {
    const { store, backend, connections, notifications } = await started();
    expect(store.getState().board).toEqual(backend.snapshot);
    expect(store.getState().loadError).toBeUndefined();
    expect(notifications()).toBeGreaterThan(0);
    expect(connections).toHaveLength(1);
  });

  it('stops telling a subscriber that unsubscribed', async () => {
    const ctx = setup();
    ctx.unsubscribe();
    ctx.store.start();
    await flush();
    expect(ctx.notifications()).toBe(0);
  });

  it('reports a missing meeting and does not go live', async () => {
    const ctx = setup();
    ctx.backend.snapshot = new ApiError(404);
    ctx.store.start();
    await flush();
    expect(ctx.store.getState().loadError).toBe('notfound');
    expect(ctx.store.getState().board).toBeUndefined();
    expect(ctx.connections).toHaveLength(0);
    expect(ctx.timers.pending).toBe(0);
  });

  it.each([new ApiError(500), new TypeError('offline'), Object.assign(new Error('not an ApiError'), { status: 404 })])(
    'reports other load failures as errors (%o)',
    async (failure) => {
      const ctx = setup();
      ctx.backend.snapshot = failure;
      ctx.store.start();
      await flush();
      expect(ctx.store.getState().loadError).toBe('error');
    },
  );

  it('recovers when a retry succeeds', async () => {
    const ctx = setup();
    const good = ctx.backend.snapshot;
    ctx.backend.snapshot = new TypeError('offline');
    ctx.store.start();
    await flush();
    ctx.backend.snapshot = good;
    await ctx.store.refresh();
    expect(ctx.store.getState()).toEqual({ board: good, loadError: undefined, connected: false, fresh: [] });
    expect(ctx.connections).toHaveLength(1);
  });

  it('keeps showing the board when a later refresh fails', async () => {
    const { store, backend } = await started();
    const board = store.getState().board;
    backend.snapshot = new ApiError(404);
    await store.refresh();
    expect(store.getState().board).toBe(board);
    expect(store.getState().loadError).toBeUndefined();
  });

  it('connects only once however often the snapshot is refreshed', async () => {
    const { store, connections, timers } = await started();
    await store.refresh();
    await store.refresh();
    expect(connections).toHaveLength(1);
    timers.advance(20000);
    await flush();
    expect(timers.pending).toBe(2);
  });

  it('ignores a snapshot older than the board', async () => {
    const { store, backend } = await started();
    backend.snapshot = makeSnapshot([], { revision: 4 });
    await store.refresh();
    expect(store.getState().board?.meeting.revision).toBe(5);
  });
});

describe('store: realtime', () => {
  it('tracks the connection status and refetches the snapshot on every (re)connect', async () => {
    const { store, live, backend } = await started();
    expect(backend.fetches).toBe(1);

    live.onStatus(true);
    await flush();
    expect(store.getState().connected).toBe(true);
    expect(backend.fetches).toBe(2);

    live.onStatus(false);
    await flush();
    expect(store.getState().connected).toBe(false);
    expect(backend.fetches).toBe(2);

    backend.snapshot = makeSnapshot([makeItem({ id: 'i1' }), makeItem({ id: 'i2' })], { revision: 8 });
    live.onStatus(true);
    await flush();
    expect(backend.fetches).toBe(3);
    expect(store.getState().board?.items).toHaveLength(2);
  });

  it('applies the next patch without refetching and marks its items as fresh', async () => {
    const { store, live, backend } = await started();
    live.onPatch(makePatch(6, [makeItem({ id: 'i1', version: 2, text: '更新後' }), makeItem({ id: 'i2' })]));
    await flush();
    expect(store.getState().board?.items.map((i) => i.text)).toEqual(['更新後', 'item i2']);
    expect(store.getState().board?.meeting.revision).toBe(6);
    expect(store.getState().fresh).toEqual(['i1', 'i2']);
    expect(backend.fetches).toBe(1);
  });

  it('ignores a stale patch entirely', async () => {
    const { store, live, timers, notifications } = await started();
    const before = store.getState();
    const count = notifications();
    live.onPatch(makePatch(5, [makeItem({ id: 'i1', version: 2, text: '古い' })]));
    expect(store.getState()).toBe(before);
    expect(notifications()).toBe(count);
    expect(timers.pending).toBe(2);
  });

  it('refetches the snapshot when a patch reveals a revision gap', async () => {
    const { store, live, backend } = await started();
    backend.snapshot = makeSnapshot([makeItem({ id: 'i1' }), makeItem({ id: 'i2' }), makeItem({ id: 'i3' })], { revision: 7 });
    live.onPatch(makePatch(7, [makeItem({ id: 'i3' })]));
    expect(store.getState().board?.items.map((i) => i.id)).toEqual(['i1', 'i3']);
    await flush();
    expect(backend.fetches).toBe(2);
    expect(store.getState().board?.items.map((i) => i.id)).toEqual(['i1', 'i2', 'i3']);
  });

  it('clears the fresh marks 4 seconds after the last patch', async () => {
    const { store, live, timers } = await started();
    live.onPatch(makePatch(6, [makeItem({ id: 'i1', version: 2 })]));
    timers.advance(3000);
    live.onPatch(makePatch(7, [makeItem({ id: 'i2' })]));
    expect(store.getState().fresh).toEqual(['i1', 'i2']);

    timers.advance(3999);
    expect(store.getState().fresh).toEqual(['i1', 'i2']);
    timers.advance(1);
    expect(store.getState().fresh).toEqual([]);
  });

  it('polls the snapshot every 20 seconds while disconnected', async () => {
    const { timers, backend } = await started();
    timers.advance(19999);
    await flush();
    expect(backend.fetches).toBe(1);
    timers.advance(1);
    await flush();
    expect(backend.fetches).toBe(2);
    for (const expected of [3, 4, 5, 6]) {
      timers.advance(20000);
      await flush();
      expect(backend.fetches).toBe(expected);
    }
  });

  it('still polls the snapshot while connected, but only every 60 seconds', async () => {
    const { live, timers, backend } = await started();
    live.onStatus(true);
    await flush();
    expect(backend.fetches).toBe(2);
    const fetchedAfter = async (ms: number): Promise<number> => {
      timers.advance(ms);
      await flush();
      return backend.fetches;
    };
    expect(await fetchedAfter(20000)).toBe(2);
    expect(await fetchedAfter(39999)).toBe(2);
    expect(await fetchedAfter(1)).toBe(3);
    expect(await fetchedAfter(59999)).toBe(3);
    expect(await fetchedAfter(1)).toBe(4);

    // Back to the fast poll as soon as the socket drops.
    live.onStatus(false);
    expect(await fetchedAfter(20000)).toBe(5);
    expect(await fetchedAfter(20000)).toBe(6);
  });

  it('closes the connection and cancels all timers when stopped', async () => {
    const { store, live, timers } = await started();
    live.onPatch(makePatch(6, [makeItem({ id: 'i1', version: 2 })]));
    expect(timers.pending).toBe(3);
    store.stop();
    expect(live.closed).toBe(true);
    expect(timers.pending).toBe(0);
  });

  it('does not go live when stopped before the snapshot arrived', async () => {
    const ctx = setup();
    ctx.store.start();
    ctx.store.stop();
    await flush();
    expect(ctx.connections).toHaveLength(0);
    expect(ctx.timers.pending).toBe(0);
  });
});

describe('store: sending ops', () => {
  const op: HumanOp = { op: 'update', id: 'i1', baseVersion: 1, fields: { text: '新' } };

  it('sends the op with the editor name and shows the returned item without refetching', async () => {
    const { store, backend } = await started();
    const item = makeItem({ id: 'i1', version: 2, text: '新' });
    backend.outcome = { ok: true, item };
    backend.snapshot = makeSnapshot([], { revision: 9 });

    expect(await store.sendOp('田中', op)).toEqual({ status: 'ok', item });
    expect(backend.ops).toEqual([{ editor: '田中', op }]);
    expect(store.getState().board?.items).toEqual([item]);
    expect(backend.fetches).toBe(1);
  });

  it('refetches the snapshot after an op that returns no item (summary)', async () => {
    const { store, backend } = await started();
    backend.snapshot = makeSnapshot([makeItem({ id: 'i1' })], { revision: 6, summary: '手書き', summaryLocked: true });
    expect(await store.sendOp('田中', { op: 'set_summary', summary: '手書き' })).toEqual({ status: 'ok' });
    expect(store.getState().board?.meeting.summary).toBe('手書き');
  });

  it('reports a conflict with the current item and shows that item', async () => {
    const { store, backend } = await started();
    const current = makeItem({ id: 'i1', version: 3, text: '他の人の版' });
    backend.outcome = { ok: false, reason: 'conflict', current };
    expect(await store.sendOp('田中', op)).toEqual({ status: 'conflict', current });
    expect(store.getState().board?.items).toEqual([current]);
    expect(backend.fetches).toBe(1);
  });

  it('treats a conflict without the current item as a failure', async () => {
    const { store, backend } = await started();
    backend.outcome = { ok: false, reason: 'conflict' };
    expect(await store.sendOp('田中', op)).toEqual({ status: 'failed' });
  });

  it('treats "nothing changed" as success', async () => {
    const { store, backend } = await started();
    const board = store.getState().board;
    backend.outcome = { ok: false, reason: 'noop' };
    expect(await store.sendOp('田中', op)).toEqual({ status: 'ok' });
    expect(store.getState().board).toBe(board);
    expect(backend.fetches).toBe(1);
  });

  it.each(['not_found', 'invalid', 'locked', 'duplicate'] as const)('reports a rejected op (%s) as failed', async (reason) => {
    const { store, backend } = await started();
    backend.outcome = { ok: false, reason, current: makeItem({ id: 'i1', version: 4 }) };
    expect(await store.sendOp('田中', op)).toEqual({ status: 'failed' });
    expect(store.getState().board?.items[0]?.version).toBe(4);
  });

  it('reports a request that could not be delivered as failed', async () => {
    const { store, backend } = await started();
    backend.outcome = new TypeError('offline');
    expect(await store.sendOp('田中', op)).toEqual({ status: 'failed' });
  });
});
