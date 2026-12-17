import { describe, expect, it } from 'vitest';
import type { BoardItem, BoardSnapshot } from '../../src/core/types.js';
import { createApi } from './api.js';
import { createFakeBackend, FakeTimers, makeEvent, makeItem, makePatch, makeSnapshot, T0_MS } from './fakeBackend.kit.js';
import { REFRESH_MIN_MS } from './backoff.js';
import { connectRealtime } from './realtime.js';
import { REORDER_MS } from './reorder.js';
import {
  ALERT_MS,
  createStore,
  DISCONNECTED_POLL_MS,
  HEARTBEAT_MS,
  HOUSEKEEPING_MS,
  MAX_EVENT_PAGES,
  MAX_TRANSCRIPT_PAGES,
  NOTICE_MS,
  PEER_TTL_MS,
  POLL_MS,
  PRESENCE_MIN_INTERVAL_MS,
  TEXT,
  TRANSCRIPT_MIN_MS,
  TRANSCRIPT_POLL_MS,
} from './store.js';

const settle = async (): Promise<void> => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};
const action = (id: string, over: Partial<BoardItem> = {}) => makeItem({ id, kind: 'action_item', status: 'todo', ...over });

function setup(snapshot: BoardSnapshot = makeSnapshot([action('i1')]), dismissed: string[] = []) {
  const timers = new FakeTimers();
  const backend = createFakeBackend(snapshot, timers.now);
  const dismissedLog: string[] = [];
  const store = createStore({
    api: createApi((url, init) => backend.fetch(url, init), '', 'm1', 'k1', async () => {}),
    timers,
    now: timers.now,
    name: '田中',
    dismissed,
    onDismiss: (id) => {
      dismissedLog.push(id);
      return [...dismissedLog];
    },
    connect: (handlers, name) =>
      connectRealtime({ url: 'wss://board.example/ws', WebSocket: backend.WebSocket, timers, credentials: () => ({ meetingId: 'm1', key: 'k1', name: name() }), ...handlers }),
    random: () => 0,
  });
  let notifications = 0;
  store.subscribe(() => notifications++);
  const board = (): BoardSnapshot => store.getState().board as BoardSnapshot;
  const item = (id: string): BoardItem => board().items.find((entry) => entry.id === id) as BoardItem;
  const start = async (): Promise<void> => {
    store.start();
    await settle();
  };
  const advance = async (ms: number): Promise<void> => {
    timers.advance(ms);
    await settle();
  };
  const notices = (): string[] => store.getState().notices.map((notice) => `${notice.tone}:${notice.text}`);
  return { timers, backend, store, board, item, start, advance, notices, dismissedLog, notifications: () => notifications };
}

describe('loading', () => {
  it('loads the snapshot, then connects and authenticates', async () => {
    const { store, backend, start } = setup();
    expect(store.getState().phase).toBe('loading');
    expect(backend.sockets).toHaveLength(0);
    await start();
    expect(store.getState().phase).toBe('ready');
    expect(store.getState().board?.meeting.title).toBe('週次定例');
    expect(backend.sockets).toHaveLength(1);
    expect(backend.socket().sent[0]).toEqual({ type: 'auth', meetingId: 'm1', key: 'k1', name: '田中' });
    expect(store.getState().connected).toBe(true);
  });

  it.each([404, 410])('reports "not found" on %s and never connects or polls', async (status) => {
    const { store, backend, start, advance, timers } = setup();
    backend.fail.snapshot = status;
    await start();
    expect(store.getState().phase).toBe('notfound');
    await advance(POLL_MS * 3);
    expect(backend.sockets).toHaveLength(0);
    expect(backend.count('GET ')).toBe(1);
    expect(timers.pending).toBe(0);
  });

  it.each([500, 0])('reports a load error on %s; refresh() retries', async (status) => {
    const { store, backend, start } = setup();
    backend.fail.snapshot = status;
    await start();
    expect(store.getState().phase).toBe('error');
    expect(backend.sockets).toHaveLength(0);
    delete backend.fail.snapshot;
    await store.refresh();
    expect(store.getState().phase).toBe('ready');
    await settle();
    expect(backend.sockets).toHaveLength(1);
  });

  it('keeps showing the board when a later refresh fails', async () => {
    const { store, backend, start } = setup();
    await start();
    backend.fail.snapshot = 500;
    await store.refresh();
    expect(store.getState().phase).toBe('ready');
    expect(store.getState().board).toBeDefined();
  });

  it('turns into "not found" when the link stops working later (rotated or deleted), and shuts down', async () => {
    const { store, backend, start, advance, timers } = setup();
    await start();
    backend.fail.snapshot = 404;
    await store.refresh();
    expect(store.getState().phase).toBe('notfound');
    expect(backend.socket().closed).toBe(true);
    await advance(POLL_MS * 2);
    expect(timers.pending).toBe(0);
  });

  it('notifies subscribers on change and stops after unsubscribe', async () => {
    const { store, start } = setup();
    let calls = 0;
    const unsubscribe = store.subscribe(() => calls++);
    await start();
    expect(calls).toBeGreaterThan(0);
    const before = calls;
    unsubscribe();
    store.select(['i1']);
    expect(calls).toBe(before);
  });

  it('does not notify when nothing changed', async () => {
    const { store, backend, start, notifications } = setup();
    await start();
    const before = notifications();
    backend.push(makePatch(1, [action('i9')]));
    expect(notifications()).toBe(before);
  });

  it('stop() closes the socket, cancels every timer and ignores answers that arrive later', async () => {
    const { store, backend, start, timers } = setup();
    await start();
    store.setCursor({ x: 1, y: 1 });
    store.setCursor({ x: 2, y: 2 });
    backend.snapshot = makeSnapshot([], { revision: 50 });
    const late = store.refresh();
    store.stop();
    await late;
    expect(store.getState().board?.meeting.revision).toBe(1);
    expect(backend.socket().closed).toBe(true);
    expect(timers.pending).toBe(0);
  });

  it('ignores a failure that arrives after stop()', async () => {
    const { store, backend, start } = setup();
    await start();
    backend.fail.snapshot = 404;
    const late = store.refresh();
    store.stop();
    await late;
    expect(store.getState().phase).toBe('ready');
  });
});

describe('realtime', () => {
  it('applies pushed patches', async () => {
    const { backend, start, item, advance } = setup();
    await start();
    backend.change([action('i1', { text: '更新', version: 2 })]);
    expect(item('i1').text).toBe('更新');
    // Only the reconnect refresh (spaced one second after the first request) — the patch itself asks for nothing.
    expect(backend.count('GET ')).toBe(1);
    await advance(REFRESH_MIN_MS);
    expect(backend.count('GET ')).toBe(2);
    await advance(POLL_MS - REFRESH_MIN_MS - 1);
    expect(backend.count('GET ')).toBe(2);
  });

  it('waits for a missing revision, and re-reads the board only when it does not come', async () => {
    const { backend, start, board, advance } = setup();
    await start();
    await advance(REFRESH_MIN_MS);
    const before = backend.count('GET ');
    backend.changeSilently([action('i2')]);
    backend.change([action('i3')]);
    expect(board().items.map((entry) => entry.id)).toEqual(['i1']);
    await advance(REORDER_MS - 1);
    expect(backend.count('GET ')).toBe(before);
    await advance(1 + REFRESH_MIN_MS);
    expect(board().items.map((entry) => entry.id).sort()).toEqual(['i1', 'i2', 'i3']);
    expect(backend.count('GET ')).toBe(before + 1);
  });

  it('applies patches that arrive out of order, in order, without asking the server', async () => {
    const { backend, start, board, advance } = setup();
    await start();
    await advance(REFRESH_MIN_MS);
    const before = backend.count('GET ');
    const second = backend.changeSilently([action('i2')]);
    const third = backend.changeSilently([action('i3')]);
    backend.push(third);
    expect(board().meeting.revision).toBe(1);
    backend.push(second);
    expect(board().items.map((entry) => entry.id)).toEqual(['i1', 'i2', 'i3']);
    expect(board().meeting.revision).toBe(3);
    await advance(POLL_MS - REFRESH_MIN_MS - 1);
    expect(backend.count('GET ')).toBe(before);
  });

  it('ignores patches until the first snapshot has arrived', async () => {
    const { store, backend } = setup();
    backend.fail.snapshot = 500;
    store.start();
    await settle();
    expect(store.getState().board).toBeUndefined();
  });

  it('re-fetches the snapshot on every (re)connect', async () => {
    const { store, backend, start, advance } = setup();
    await start();
    backend.changeSilently([action('i2')]);
    backend.socket().emit('close');
    await settle();
    expect(store.getState().connected).toBe(false);
    expect(backend.socket().presence()).toHaveLength(1);
    await advance(1000);
    expect(backend.sockets).toHaveLength(2);
    expect(store.getState().connected).toBe(true);
    await advance(REFRESH_MIN_MS);
    expect(store.getState().board?.items).toHaveLength(2);
  });

  it('polls every 60 s while connected', async () => {
    const { backend, start, advance } = setup();
    await start();
    await advance(REFRESH_MIN_MS);
    const before = backend.count('GET ');
    await advance(POLL_MS - REFRESH_MIN_MS - 1);
    expect(backend.count('GET ')).toBe(before);
    backend.changeSilently([action('i2')]);
    await advance(1);
    expect(backend.count('GET ')).toBe(before + 1);
    await advance(POLL_MS);
    expect(backend.count('GET ')).toBe(before + 2);
  });

  it('polls every 15 s while disconnected', async () => {
    const { backend, start, advance, store } = setup();
    backend.autoOpen = false;
    await start();
    expect(store.getState().connected).toBe(false);
    const before = backend.count('GET ');
    await advance(DISCONNECTED_POLL_MS);
    expect(backend.count('GET ')).toBe(before + 1);
    for (let poll = 0; poll < 3; poll++) await advance(DISCONNECTED_POLL_MS);
    expect(backend.count('GET ')).toBe(before + 4);
    // a lost connection is made up for by polling more often than while it is up
    expect(DISCONNECTED_POLL_MS).toBeLessThan(POLL_MS);
  });

  it('keeps working by polling when the meeting is full', async () => {
    const { store, backend, start, advance, notices } = setup();
    backend.auth = 'full';
    await start();
    expect(store.getState().phase).toBe('ready');
    expect(store.getState().realtime).toBe('full');
    expect(store.getState().connected).toBe(false);
    expect(notices()).toEqual([`info:${TEXT.full}`]);
    backend.changeSilently([action('i2')]);
    await advance(DISCONNECTED_POLL_MS);
    expect(store.getState().board?.items).toHaveLength(2);
    expect(backend.sockets).toHaveLength(1);
  });

  it('setName re-authenticates under the new name', async () => {
    const { store, backend, start } = setup();
    await start();
    store.setName('山田');
    expect(store.getState().name).toBe('山田');
    await settle();
    expect(backend.sockets).toHaveLength(2);
    expect(backend.socket().sent[0]).toMatchObject({ type: 'auth', name: '山田' });
    expect(store.getState().connected).toBe(true);
  });

  it('setName before the first connection just changes the name', () => {
    const { store } = setup();
    expect(() => store.setName('山田')).not.toThrow();
    expect(store.getState().name).toBe('山田');
  });
});

describe('presence', () => {
  it('announces itself once authenticated', async () => {
    const { backend, start } = setup();
    await start();
    expect(backend.socket().presence()).toEqual([{ type: 'presence', cursor: null, selection: '' }]);
  });

  it('sends changes at most once a second, latest values win, and nothing when unchanged', async () => {
    const { store, backend, start, advance } = setup();
    await start();
    const sent = () => backend.socket().presence().slice(1);
    store.setCursor({ x: 1, y: 2 });
    expect(sent()).toEqual([]);
    store.setCursor({ x: 3, y: 4 });
    store.select(['i1', 'i2']);
    await advance(PRESENCE_MIN_INTERVAL_MS - 1);
    expect(sent()).toEqual([]);
    await advance(1);
    expect(sent()).toEqual([{ type: 'presence', cursor: { x: 3, y: 4 }, selection: 'i1' }]);
    await advance(PRESENCE_MIN_INTERVAL_MS);
    store.setCursor({ x: 3, y: 4 });
    store.select(['i1']);
    await advance(PRESENCE_MIN_INTERVAL_MS * 3);
    expect(sent()).toHaveLength(1);
    store.setCursor(null);
    expect(sent()).toEqual([
      { type: 'presence', cursor: { x: 3, y: 4 }, selection: 'i1' },
      { type: 'presence', cursor: null, selection: 'i1' },
    ]);
  });

  it('sends nothing while disconnected and announces again after reconnecting', async () => {
    const { store, backend, start, advance } = setup();
    await start();
    backend.autoOpen = false;
    backend.socket().emit('close');
    store.setCursor({ x: 9, y: 9 });
    await advance(1000);
    expect(backend.sockets).toHaveLength(2);
    expect(backend.socket().presence()).toEqual([]);
    backend.open();
    await advance(PRESENCE_MIN_INTERVAL_MS);
    expect(backend.socket().presence()).toEqual([{ type: 'presence', cursor: { x: 9, y: 9 }, selection: '' }]);
  });

  it('tracks the other participants and introduces itself to newcomers once', async () => {
    const { store, backend, start, advance } = setup();
    await start();
    await advance(PRESENCE_MIN_INTERVAL_MS);
    backend.push({ type: 'presence', peer: 'p2', name: '佐藤', cursor: { x: 5, y: 6 }, selection: 'i1' });
    expect(store.presence.getState()).toEqual([{ peer: 'p2', name: '佐藤', cursor: { x: 5, y: 6 }, selection: 'i1', seenAt: store.presence.getState()[0]?.seenAt }]);
    expect(backend.socket().presence()).toHaveLength(2);
    await advance(PRESENCE_MIN_INTERVAL_MS);
    backend.push({ type: 'presence', peer: 'p2', name: '佐藤', cursor: null, selection: '' });
    await advance(PRESENCE_MIN_INTERVAL_MS);
    expect(backend.socket().presence()).toHaveLength(2);
    backend.push({ type: 'presence', peer: 'p2', name: '佐藤', cursor: null, selection: '', gone: true });
    expect(store.presence.getState()).toEqual([]);
    await advance(PRESENCE_MIN_INTERVAL_MS);
    expect(backend.socket().presence()).toHaveLength(2);
    backend.push({ type: 'presence', peer: 'p3', name: '鈴木', cursor: null, selection: '', gone: true });
    await advance(PRESENCE_MIN_INTERVAL_MS);
    expect(backend.socket().presence()).toHaveLength(2);
    backend.push({ type: 'presence', peer: 'p4', name: '高橋', cursor: null, selection: '' });
    backend.push({ type: 'presence', peer: 'p5', name: '伊藤', cursor: null, selection: '' });
    expect(backend.socket().presence()).toHaveLength(3);
    await advance(PRESENCE_MIN_INTERVAL_MS);
    expect(backend.socket().presence()).toHaveLength(4);
    backend.push({ type: 'presence', peer: 'p6', name: '渡辺', cursor: null, selection: '' });
    await advance(PRESENCE_MIN_INTERVAL_MS);
    expect(backend.socket().presence()).toHaveLength(5);
  });

  it('accepts a cursor before the board is there and announces it once connected', async () => {
    const { store, backend, start } = setup();
    expect(() => store.setCursor({ x: 7, y: 8 })).not.toThrow();
    await start();
    expect(backend.socket().presence()).toEqual([{ type: 'presence', cursor: { x: 7, y: 8 }, selection: '' }]);
  });

  it('announces itself again after a reconnect even when nothing changed', async () => {
    const { backend, start, advance } = setup();
    await start();
    backend.socket().emit('close');
    await advance(1000);
    expect(backend.sockets).toHaveLength(2);
    expect(backend.socket().presence()).toEqual([{ type: 'presence', cursor: null, selection: '' }]);
  });

  it('stamps peers with the local clock and expires the silent ones', async () => {
    const { store, backend, start, advance, timers } = setup();
    await start();
    await advance(5000);
    backend.push({ type: 'presence', peer: 'p2', name: '佐藤', cursor: null, selection: '' });
    expect(store.presence.getState()[0]?.seenAt).toBe(timers.now());
    await advance(PEER_TTL_MS - 5000);
    backend.push({ type: 'presence', peer: 'p3', name: '鈴木', cursor: null, selection: '' });
    expect(store.presence.getState().map((peer) => peer.peer)).toEqual(['p2', 'p3']);
    await advance(HOUSEKEEPING_MS);
    expect(store.presence.getState().map((peer) => peer.peer)).toEqual(['p3']);
  });

  it('keeps a peer that was heard from exactly at the cut-off', async () => {
    const { store, backend, start, advance } = setup();
    await start();
    await advance(HOUSEKEEPING_MS);
    backend.push({ type: 'presence', peer: 'p2', name: '佐藤', cursor: null, selection: '' });
    await advance(PEER_TTL_MS);
    expect(store.presence.getState()).toHaveLength(1);
    await advance(HOUSEKEEPING_MS);
    expect(store.presence.getState()).toHaveLength(0);
  });

  it('sends a heartbeat when nothing was sent for a minute', async () => {
    const { backend, start, advance } = setup();
    await start();
    await advance(HEARTBEAT_MS - HOUSEKEEPING_MS);
    expect(backend.socket().presence()).toHaveLength(1);
    await advance(HOUSEKEEPING_MS);
    expect(backend.socket().presence()).toHaveLength(2);
    expect(backend.socket().presence()[1]).toEqual({ type: 'presence', cursor: null, selection: '' });
    await advance(HOUSEKEEPING_MS);
    expect(backend.socket().presence()).toHaveLength(2);
    expect([HEARTBEAT_MS, HOUSEKEEPING_MS]).toEqual([60000, 30000]);
  });
});

describe('execute', () => {
  it('sends the op with the display name and folds the answer in', async () => {
    const { store, backend, start, item } = setup();
    await start();
    const result = await store.execute({ op: 'update', id: 'i1', baseVersion: 1, fields: { text: '新しい文言' } });
    expect(backend.ops).toEqual([{ editor: '田中', op: { op: 'update', id: 'i1', baseVersion: 1, fields: { text: '新しい文言' } } }]);
    expect(result).toMatchObject({ status: 'ok', item: { id: 'i1', text: '新しい文言', version: 2 } });
    expect(item('i1').text).toBe('新しい文言');
    expect(store.getState().notices).toEqual([]);
  });

  it('folds the answer in even when the patch never arrives', async () => {
    const { store, backend, start, item } = setup();
    backend.autoOpen = false;
    await start();
    await store.execute({ op: 'update', id: 'i1', baseVersion: 1, fields: { owner: '佐藤' } });
    expect(item('i1').owner).toBe('佐藤');
  });

  it('adds a card', async () => {
    const { store, start, board } = setup();
    await start();
    const result = await store.execute({ op: 'add', kind: 'note', text: 'メモ' });
    expect(result.status).toBe('ok');
    expect(board().items.map((entry) => entry.text)).toContain('メモ');
  });

  it('surfaces a conflict: alert, their version merged, result carries it', async () => {
    const { store, backend, start, item, notices } = setup();
    await start();
    backend.changeSilently([action('i1', { text: '他の人の編集', version: 2 })]);
    const result = await store.execute({ op: 'update', id: 'i1', baseVersion: 1, fields: { text: '自分の編集' } });
    expect(result).toMatchObject({ status: 'conflict', current: { text: '他の人の編集', version: 2 } });
    expect(item('i1').text).toBe('他の人の編集');
    expect(notices()).toEqual([`alert:${TEXT.conflict}`]);
  });

  it('treats a no-op as success without a message', async () => {
    const { store, start, notices } = setup();
    await start();
    expect(await store.execute({ op: 'confirm', id: 'i1', baseVersion: 1 })).toEqual({ status: 'ok' });
    expect(notices()).toEqual([]);
  });

  it.each([
    ['not_found', TEXT.not_found],
    ['duplicate', TEXT.duplicate],
    ['invalid', TEXT.rejected],
    ['locked', TEXT.rejected],
  ] as const)('reports a refused op (%s)', async (reason, text) => {
    const { store, backend, start, notices } = setup();
    await start();
    backend.onOp = () => ({ status: 200, outcome: { ok: false, reason } });
    expect(await store.execute({ op: 'delete', id: 'i1', baseVersion: 1 })).toEqual({ status: 'rejected', reason });
    expect(notices()).toEqual([`alert:${text}`]);
  });

  it('merges the current item of a refusal', async () => {
    const { store, backend, start, item } = setup();
    await start();
    backend.onOp = () => ({ status: 200, outcome: { ok: false, reason: 'not_found', current: action('i1', { deleted: true, version: 5 }) } });
    expect(await store.execute({ op: 'delete', id: 'i1', baseVersion: 1 })).toEqual({ status: 'rejected', reason: 'not_found' });
    expect(item('i1').deleted).toBe(true);
  });

  it('treats a conflict without the current item as a refusal', async () => {
    const { store, backend, start, notices } = setup();
    await start();
    backend.onOp = () => ({ status: 409, outcome: { ok: false, reason: 'conflict' } });
    expect(await store.execute({ op: 'delete', id: 'i1', baseVersion: 1 })).toEqual({ status: 'rejected', reason: 'conflict' });
    expect(notices()).toEqual([`alert:${TEXT.rejected}`]);
  });

  it.each([500, 0, 400])('reports a failed request (%s)', async (status) => {
    const { store, backend, start, notices } = setup();
    await start();
    backend.fail.ops = status;
    expect(await store.execute({ op: 'delete', id: 'i1', baseVersion: 1 })).toEqual({ status: 'failed' });
    expect(notices()).toEqual([`alert:${TEXT.failed}`]);
  });

  it('re-fetches the snapshot after a summary op', async () => {
    const { store, backend, start, board } = setup();
    backend.autoOpen = false;
    await start();
    const before = backend.count('GET ');
    expect(await store.execute({ op: 'set_summary', summary: 'まとめ' })).toEqual({ status: 'ok' });
    expect(backend.count('GET ')).toBe(before + 1);
    expect(board().meeting.summary).toBe('まとめ');
  });

  it('works (and never rejects) before the board has loaded', async () => {
    const { store, backend } = setup();
    expect((await store.execute({ op: 'update', id: 'i1', baseVersion: 1, fields: { text: 'x' } })).status).toBe('ok');
    expect(store.getState().board).toBeUndefined();
    backend.fail.ops = 0;
    expect(await store.execute({ op: 'unpin', id: 'i1' })).toEqual({ status: 'failed' });
  });

  it('sends nothing while replaying the past', async () => {
    const { store, backend, start, notices } = setup();
    await start();
    store.replayTo(1);
    expect(await store.execute({ op: 'delete', id: 'i1', baseVersion: 1 })).toEqual({ status: 'readonly' });
    expect(backend.ops).toEqual([]);
    expect(notices()).toEqual([`info:${TEXT.readonly}`]);
  });
});

describe('undo / redo', () => {
  it('undoes and redoes the user\'s own edit with the then-current version', async () => {
    const { store, backend, start, item, notices } = setup();
    await start();
    expect([store.getState().canUndo, store.getState().canRedo]).toEqual([false, false]);
    await store.execute({ op: 'update', id: 'i1', baseVersion: 1, fields: { text: '変更後' } });
    expect([store.getState().canUndo, store.getState().canRedo]).toEqual([true, false]);
    await store.undo();
    expect(backend.ops[1]?.op).toEqual({ op: 'update', id: 'i1', baseVersion: 2, fields: { text: 'item i1' } });
    expect(item('i1').text).toBe('item i1');
    expect([store.getState().canUndo, store.getState().canRedo]).toEqual([false, true]);
    expect(notices()).toEqual([`info:${TEXT.undone}`]);
    await store.redo();
    expect(backend.ops[2]?.op).toEqual({ op: 'update', id: 'i1', baseVersion: 3, fields: { text: '変更後' } });
    expect(item('i1').text).toBe('変更後');
    expect([store.getState().canUndo, store.getState().canRedo]).toEqual([true, false]);
    expect(notices()).toEqual([`info:${TEXT.undone}`, `info:${TEXT.redone}`]);
  });

  it('undoing an add deletes the card; redoing restores it', async () => {
    const { store, start, board } = setup();
    await start();
    await store.execute({ op: 'add', kind: 'note', text: 'メモ' });
    const added = board().items.find((entry) => entry.text === 'メモ') as BoardItem;
    await store.undo();
    expect(board().items.find((entry) => entry.id === added.id)?.deleted).toBe(true);
    await store.redo();
    expect(board().items.find((entry) => entry.id === added.id)?.deleted).toBe(false);
  });

  it('does nothing when there is nothing to undo or redo', async () => {
    const { store, backend, start, notices } = setup();
    await start();
    await store.undo();
    await store.redo();
    expect(backend.ops).toEqual([]);
    expect(notices()).toEqual([]);
  });

  it('does not record ops that cannot be undone, nor failed ones', async () => {
    const { store, backend, start } = setup(makeSnapshot([makeItem({ id: 'i1', kind: 'fact', confidence: 'low' })]));
    await start();
    await store.execute({ op: 'confirm', id: 'i1', baseVersion: 1 });
    expect(store.getState().canUndo).toBe(false);
    backend.fail.ops = 500;
    await store.execute({ op: 'update', id: 'i1', baseVersion: 2, fields: { text: 'x' } });
    expect(store.getState().canUndo).toBe(false);
  });

  it('drops an entry whose undo fails or whose card is gone, without a success message', async () => {
    const { store, backend, start, notices } = setup(makeSnapshot([action('i1'), action('i2')]));
    await start();
    await store.execute({ op: 'update', id: 'i1', baseVersion: 1, fields: { text: 'a' } });
    await store.execute({ op: 'update', id: 'i2', baseVersion: 1, fields: { text: 'b' } });
    backend.fail.ops = 500;
    await store.undo();
    expect(notices()).toEqual([`alert:${TEXT.failed}`]);
    expect([store.getState().canUndo, store.getState().canRedo]).toEqual([true, false]);
    delete backend.fail.ops;
    backend.snapshot = makeSnapshot([action('i2', { version: 2, text: 'b' })], { revision: 30 });
    await store.refresh();
    const sent = backend.ops.length;
    await store.undo();
    expect(backend.ops).toHaveLength(sent);
    expect([store.getState().canUndo, store.getState().canRedo]).toEqual([false, false]);
  });

  it('a new edit clears the redo stack', async () => {
    const { store, start } = setup();
    await start();
    await store.execute({ op: 'update', id: 'i1', baseVersion: 1, fields: { text: 'a' } });
    await store.undo();
    expect(store.getState().canRedo).toBe(true);
    await store.execute({ op: 'update', id: 'i1', baseVersion: 3, fields: { text: 'b' } });
    expect(store.getState().canRedo).toBe(false);
  });

  it('the undo itself is not recorded as a new edit', async () => {
    const { store, start } = setup();
    await start();
    await store.execute({ op: 'update', id: 'i1', baseVersion: 1, fields: { text: 'a' } });
    await store.undo();
    expect(store.getState().canUndo).toBe(false);
  });
});

describe('ui state', () => {
  it('selects, edits, pins and toggles panels', async () => {
    const { store, start } = setup();
    await start();
    store.select(['i1']);
    expect(store.getState().selection).toEqual(['i1']);
    store.startEdit('i1');
    expect(store.getState().editing).toBe('i1');
    store.stopEdit();
    expect(store.getState().editing).toBe('');
    store.pinFocus('i1');
    expect(store.getState().focusPin).toBe('i1');
    store.setPanel('inbox');
    expect(store.getState().panel).toBe('inbox');
    store.togglePanel('inbox');
    expect(store.getState().panel).toBe('');
    store.togglePanel('transcript');
    expect(store.getState().panel).toBe('transcript');
    store.togglePanel('inbox');
    expect(store.getState().panel).toBe('inbox');
  });

  it('showEvidence selects the card and opens the transcript', async () => {
    const { store, start, backend, advance } = setup();
    await start();
    await advance(PRESENCE_MIN_INTERVAL_MS);
    store.showEvidence('i1');
    expect(store.getState().selection).toEqual(['i1']);
    expect(store.getState().panel).toBe('transcript');
    expect(backend.socket().presence().at(-1)).toEqual({ type: 'presence', cursor: null, selection: 'i1' });
  });

  it('dismisses nudges through the persistence hook', () => {
    const { store, dismissedLog } = setup(makeSnapshot(), ['old']);
    expect(store.getState().dismissed).toEqual(['old']);
    store.dismissNudge('looping:i1');
    store.dismissNudge('over_time:i2');
    expect(dismissedLog).toEqual(['looping:i1', 'over_time:i2']);
    expect(store.getState().dismissed).toEqual(['looping:i1', 'over_time:i2']);
  });
});

describe('notices', () => {
  it('numbers notices and expires them: info after 5 s, alerts after 10 s', async () => {
    const { store, advance } = setup();
    store.notify('お知らせ');
    store.notify('警告', 'alert');
    store.notify('取り消せます', 'info', true);
    expect(store.getState().notices).toEqual([
      { id: 1, tone: 'info', text: 'お知らせ', undo: false },
      { id: 2, tone: 'alert', text: '警告', undo: false },
      { id: 3, tone: 'info', text: '取り消せます', undo: true },
    ]);
    await advance(NOTICE_MS - 1);
    expect(store.getState().notices).toHaveLength(3);
    await advance(1);
    expect(store.getState().notices.map((notice) => notice.id)).toEqual([2]);
    await advance(ALERT_MS - NOTICE_MS - 1);
    expect(store.getState().notices).toHaveLength(1);
    await advance(1);
    expect(store.getState().notices).toEqual([]);
    expect([NOTICE_MS, ALERT_MS]).toEqual([5000, 10000]);
  });
  it('closes a notice by hand', () => {
    const { store } = setup();
    store.notify('a');
    store.notify('b');
    store.closeNotice(1);
    expect(store.getState().notices.map((notice) => notice.text)).toEqual(['b']);
  });
});

describe('hostile presence from another client', () => {
  it('keeps only a selection that looks like a card id, and a bounded name', async () => {
    const { store, backend, start } = setup();
    await start();
    backend.push({ type: 'presence', peer: 'a', name: 'x'.repeat(5000), cursor: null, selection: '<script>' });
    backend.push({ type: 'presence', peer: 'b', name: '佐藤', cursor: { x: 1, y: 2 }, selection: 'i7' });
    backend.push({ type: 'presence', peer: '__proto__', name: 'c', cursor: null, selection: '__proto__' });
    await settle();
    expect(store.presence.getState().map((peer) => [peer.peer, [...peer.name].length, peer.selection])).toEqual([
      ['a', 100, ''],
      ['b', 2, 'i7'],
      ['__proto__', 1, ''],
    ]);
  });
});

describe('refusals the user can act on', () => {
  const edit = { op: 'update', id: 'i1', baseVersion: 1, fields: { text: 'x' } } as const;
  it.each([429, 503])('says the server is busy after %i answered every attempt, and reports a failure', async (status) => {
    const { store, backend, start, notices } = setup();
    await start();
    backend.fail.ops = status;
    expect(await store.execute(edit)).toEqual({ status: 'failed' });
    expect(backend.count('POST /ops')).toBe(3);
    expect(notices()).toEqual([`alert:${TEXT.busy}`]);
    expect(TEXT.busy).toContain('少し待って');
  });
  it('still calls any other failure a failure', async () => {
    const { store, backend, start, notices } = setup();
    await start();
    backend.fail.ops = 500;
    await store.execute(edit);
    expect(backend.count('POST /ops')).toBe(1);
    expect(notices()).toEqual([`alert:${TEXT.failed}`]);
  });
  it('recovers when a retry gets through', async () => {
    const { store, backend, start, item } = setup();
    await start();
    let answers = 0;
    const real = backend.fetch;
    backend.fetch = async (url, init) => (init.method === 'POST' && url.endsWith('/ops') && ++answers === 1 ? { status: 429, json: async () => ({}) } : real(url, init));
    expect(await store.execute(edit)).toMatchObject({ status: 'ok' });
    expect(item('i1').text).toBe('x');
  });
  it('tells that the board is full (409 full), keeping the refusal reason for callers', async () => {
    const { store, backend, start, notices } = setup();
    await start();
    backend.onOp = () => ({ status: 409, outcome: { ok: false, reason: 'full' } });
    expect(await store.execute({ op: 'add', kind: 'note', text: 'あ' })).toEqual({ status: 'rejected', reason: 'full' });
    expect(notices()).toEqual([`alert:${TEXT.board_full}`]);
    expect(TEXT.board_full).toContain('ボードが上限に達しました');
  });
  it.each([
    ['not_found', TEXT.not_found],
    ['duplicate', TEXT.duplicate],
    ['invalid', TEXT.rejected],
    ['locked', TEXT.rejected],
  ])('words the refusal %s', async (reason, text) => {
    const { store, backend, start, notices } = setup();
    await start();
    backend.onOp = () => ({ status: 200, outcome: { ok: false, reason } as never });
    await store.execute(edit);
    expect(notices()).toEqual([`alert:${text}`]);
  });
  it('words a refusal of the server with a name of Object.prototype as the generic one', async () => {
    const { store, backend, start, notices } = setup();
    await start();
    backend.onOp = () => ({ status: 200, outcome: { ok: false, reason: 'constructor' } as never });
    await store.execute(edit);
    expect(notices()).toEqual([`alert:${TEXT.rejected}`]);
  });
});

describe('summary ops', () => {
  it('edits the summary, which locks it, and hands it back', async () => {
    const { store, backend, start, board } = setup();
    await start();
    expect(await store.execute({ op: 'set_summary', summary: '人が書いた要約' })).toEqual({ status: 'ok' });
    expect(backend.ops.at(-1)).toEqual({ editor: '田中', op: { op: 'set_summary', summary: '人が書いた要約' } });
    expect(board().meeting).toMatchObject({ summary: '人が書いた要約', summaryLocked: true });
    expect(await store.execute({ op: 'unlock_summary' })).toEqual({ status: 'ok' });
    expect(board().meeting.summaryLocked).toBe(false);
    expect(board().meeting.summary).toBe('人が書いた要約');
  });
  it('is not undoable (summary ops record no history)', async () => {
    const { store, start } = setup();
    await start();
    await store.execute({ op: 'set_summary', summary: 'x' });
    expect(store.getState().canUndo).toBe(false);
  });
});

describe('purged items', () => {
  it('drops the ids a patch lists as removed', async () => {
    const { backend, start, board } = setup(makeSnapshot([action('i1'), action('i2')]));
    await start();
    backend.change([], undefined, 'AI', ['i2']);
    await settle();
    expect(board().items.map((item) => item.id)).toEqual(['i1']);
  });
});

describe('clearing the history', () => {
  it('deletes it on the server, empties the loaded events and says when', async () => {
    const { store, backend, start, board, notices } = setup();
    backend.events = [makeEvent(1, []), makeEvent(2, [])];
    await start();
    await store.loadEvents();
    expect(store.getState().events).toHaveLength(2);
    expect(await store.clearHistory()).toBe(true);
    expect(backend.count('DELETE /events')).toBe(1);
    expect(store.getState().events).toEqual([]);
    expect(board().meeting.historyClearedAt).toBe(new Date(T0_MS).toISOString());
    expect(notices()).toEqual([]);
  });
  it('takes the answer in by itself, even where no live push arrives', async () => {
    const { store, backend, start, board } = setup();
    backend.autoOpen = false;
    backend.events = [makeEvent(1, [])];
    await start();
    await store.loadEvents();
    await store.clearHistory();
    expect(board().meeting.historyClearedAt).toBe(new Date(T0_MS).toISOString());
    expect(store.getState().events).toEqual([]);
  });
  it('shows the board of the present again when a past was on screen', async () => {
    const { store, backend, start } = setup();
    backend.events = [makeEvent(1, []), makeEvent(2, [])];
    await start();
    await store.loadEvents();
    store.replayTo(1);
    await store.clearHistory();
    expect(store.getState().replayAt).toBeNull();
  });
  it('keeps everything and says so when it fails', async () => {
    const { store, backend, start, board, notices } = setup();
    backend.events = [makeEvent(1, [])];
    await start();
    await store.loadEvents();
    backend.fail.clear = 500;
    expect(await store.clearHistory()).toBe(false);
    expect(store.getState().events).toHaveLength(1);
    expect(board().meeting.historyClearedAt).toBeUndefined();
    expect(notices()).toEqual([`alert:${TEXT.failed}`]);
  });
  it('says the server is busy when it stays rate limited', async () => {
    const { store, backend, start, notices } = setup();
    await start();
    backend.fail.clear = 429;
    expect(await store.clearHistory()).toBe(false);
    expect(notices()).toEqual([`alert:${TEXT.busy}`]);
  });
  it('is heard by the others through the patch, which empties their history and loads it afresh', async () => {
    const { store, backend, start } = setup();
    backend.events = [makeEvent(1, [])];
    await start();
    await store.loadEvents();
    expect(store.getState().events).toHaveLength(1);
    backend.events = [];
    backend.change([action('i2')], { historyClearedAt: 'T9' });
    await settle();
    expect(store.getState().events.map((event) => event.revision)).toEqual([2]);
  });
});

describe('events and revision gaps', () => {
  const fetches = (backend: { requests: string[] }): number => backend.requests.filter((request) => request.startsWith('GET /events')).length;
  it('asks once for a revision that stores no event (a move, a stamp), not again on every poll', async () => {
    const { store, backend, start, advance } = setup();
    await start();
    await store.loadEvents();
    expect(fetches(backend)).toBe(1);
    // A layout-only commit bumps the revision but stores no event.
    backend.changeSilently([action('i1', { pos: { x: 1, y: 1 }, version: 2 })]);
    backend.events.pop();
    await advance(POLL_MS);
    expect(fetches(backend)).toBe(2);
    await advance(POLL_MS * 3);
    expect(fetches(backend)).toBe(2);
  });
  it('fetches for a revision beyond what the last fetch covered', async () => {
    const { store, backend, start } = setup();
    await start();
    await store.loadEvents();
    backend.change([action('i2')]);
    await settle();
    expect(store.getState().events.map((event) => event.revision)).toEqual([2]);
    expect(fetches(backend)).toBe(2);
  });
  it('fetches again when a revision arrived while a fetch was under way', async () => {
    const { store, backend, start } = setup();
    await start();
    const loading = store.loadEvents();
    backend.change([action('i2')]);
    backend.change([action('i3')]);
    await loading;
    await settle();
    expect(store.getState().events.map((event) => event.revision)).toEqual([2, 3]);
  });
  it('keeps events with gaps as they are', async () => {
    const { store, backend, start } = setup();
    backend.events = [makeEvent(1, []), makeEvent(4, []), makeEvent(9, [])];
    await start();
    await store.loadEvents();
    expect(store.getState().events.map((event) => event.revision)).toEqual([1, 4, 9]);
  });
});

describe('events', () => {
  it('does not load events until asked', async () => {
    const { backend, start } = setup();
    await start();
    backend.change([action('i2')]);
    await settle();
    expect(backend.requests.filter((request) => request.includes('/events'))).toEqual([]);
  });

  it('loads all pages, then only what is new', async () => {
    const { store, backend, start } = setup();
    backend.events = [1, 2, 3, 4, 5].map((revision) => makeEvent(revision, []));
    backend.pageSize = 2;
    await start();
    const loading = store.loadEvents();
    expect(store.getState().eventsStatus).toBe('loading');
    await loading;
    expect(store.getState().eventsStatus).toBe('ready');
    expect(store.getState().events.map((event) => event.revision)).toEqual([1, 2, 3, 4, 5]);
    expect(backend.requests.filter((request) => request.includes('/events'))).toEqual(['GET /events?after=0', 'GET /events?after=2', 'GET /events?after=4']);
    await store.loadEvents();
    expect(backend.requests.at(-1)).toBe('GET /events?after=5');
  });

  it('shares one request between concurrent callers', async () => {
    const { store, backend, start } = setup();
    await start();
    await Promise.all([store.loadEvents(), store.loadEvents()]);
    expect(backend.requests.filter((request) => request.includes('/events'))).toHaveLength(1);
  });

  it('follows new revisions once loaded (patch, reconnect snapshot)', async () => {
    const { store, backend, start } = setup();
    await start();
    await store.loadEvents();
    backend.change([action('i2')]);
    await settle();
    expect(store.getState().events.map((event) => event.revision)).toEqual([2]);
    backend.changeSilently([action('i3')]);
    await store.refresh();
    await settle();
    expect(store.getState().events.map((event) => event.revision)).toEqual([2, 3]);
    const requests = backend.requests.length;
    backend.push(makePatch(3));
    await store.refresh();
    await settle();
    expect(backend.requests.slice(requests)).toEqual(['GET ']);
  });

  it('catches a revision that arrives while a load is under way', async () => {
    const { store, backend, start } = setup();
    backend.events = [makeEvent(1, [])];
    await start();
    const loading = store.loadEvents();
    backend.change([action('i2')]);
    await loading;
    await settle();
    expect(store.getState().events.map((event) => event.revision)).toEqual([1, 2]);
  });

  it('does not loop when the server has no event for the latest revision', async () => {
    const { store, backend, start } = setup(makeSnapshot([], { revision: 7 }));
    await start();
    await store.loadEvents();
    await settle();
    expect(backend.requests.filter((request) => request.includes('/events'))).toEqual(['GET /events?after=0']);
  });

  it('stops paging when a page claims more but is empty, and after the page limit', async () => {
    const { store, backend, start } = setup();
    await start();
    const api = backend.fetch;
    let calls = 0;
    backend.fetch = async (url, init) => {
      if (!url.includes('/events')) return api(url, init);
      calls++;
      return { status: 200, json: async () => ({ events: [], more: true }) };
    };
    const store2 = setupWith(backend);
    await store2.loadEvents();
    expect(calls).toBe(1);
    calls = 0;
    let revision = 0;
    backend.fetch = async (url, init) => {
      if (!url.includes('/events')) return api(url, init);
      calls++;
      return { status: 200, json: async () => ({ events: [makeEvent(++revision, [])], more: true }) };
    };
    const store3 = setupWith(backend);
    await store3.loadEvents();
    expect(calls).toBe(MAX_EVENT_PAGES);
    expect(store.getState().events).toEqual([]);
  });

  it('reports a failed first load and recovers on the next try', async () => {
    const { store, backend, start } = setup();
    backend.events = [makeEvent(1, [])];
    await start();
    backend.fail.events = 500;
    await store.loadEvents();
    expect(store.getState().eventsStatus).toBe('error');
    delete backend.fail.events;
    await store.loadEvents();
    expect(store.getState().eventsStatus).toBe('ready');
  });

  it('keeps showing loaded events when a later load fails', async () => {
    const { store, backend, start } = setup();
    backend.events = [makeEvent(1, [])];
    await start();
    await store.loadEvents();
    backend.fail.events = 0;
    await store.loadEvents();
    expect(store.getState().eventsStatus).toBe('ready');
    expect(store.getState().events).toHaveLength(1);
  });

  it('moves the replay cursor', async () => {
    const { store, start } = setup();
    await start();
    store.replayTo(3);
    expect(store.getState().replayAt).toBe(3);
    store.replayTo(null);
    expect(store.getState().replayAt).toBeNull();
  });
});

function setupWith(backend: ReturnType<typeof createFakeBackend>) {
  const timers = new FakeTimers();
  return createStore({
    api: createApi((url, init) => backend.fetch(url, init), '', 'm1', 'k1', async () => {}),
    timers,
    now: timers.now,
    name: 'x',
    dismissed: [],
    onDismiss: () => [],
    connect: () => ({ send: () => false, reconnect: () => undefined, retry: () => undefined, close: () => undefined }),
  });
}

describe('transcript', () => {
  it('loads the segments on demand, sharing concurrent requests', async () => {
    const { store, backend, start } = setup();
    backend.transcript = [{ seq: 1, sourceId: 's1', speaker: '', text: 'こんにちは' }];
    await start();
    expect(backend.count('GET /transcript?after=0')).toBe(0);
    const loading = store.loadTranscript();
    void store.loadTranscript();
    expect(store.getState().transcriptStatus).toBe('loading');
    await loading;
    expect(store.getState().transcriptStatus).toBe('ready');
    expect(store.getState().transcript).toEqual(backend.transcript);
    expect(backend.count('GET /transcript?after=0')).toBe(1);
    backend.transcript = [...backend.transcript, { seq: 2, sourceId: 's2', speaker: '', text: '次' }];
    await store.loadTranscript();
    expect(store.getState().transcript).toHaveLength(2);
  });

  it('loads page by page until the server has no more, and later only what is new', async () => {
    const { store, backend, start } = setup();
    const segment = (seq: number) => ({ seq, sourceId: `s${seq}`, speaker: '', text: `発話 ${seq}` });
    backend.transcript = [1, 2, 3, 4, 5].map(segment);
    backend.transcriptPageSize = 2;
    await start();
    await store.loadTranscript();
    expect(store.getState().transcript.map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(backend.requests.filter((request) => request.startsWith('GET /transcript'))).toEqual(['GET /transcript?after=0', 'GET /transcript?after=2', 'GET /transcript?after=4']);
    backend.transcript = [...backend.transcript, segment(6)];
    await store.loadTranscript();
    expect(store.getState().transcript.map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(backend.requests.at(-1)).toBe('GET /transcript?after=5');
  });

  it('stops after MAX_TRANSCRIPT_PAGES pages per load, and when a page makes no progress', async () => {
    const { store, backend, start } = setup();
    backend.transcript = Array.from({ length: MAX_TRANSCRIPT_PAGES + 3 }, (_, index) => ({ seq: index + 1, sourceId: `s${index}`, speaker: '', text: 'x' }));
    backend.transcriptPageSize = 1;
    await start();
    await store.loadTranscript();
    expect(store.getState().transcript).toHaveLength(MAX_TRANSCRIPT_PAGES);
    const stuck = setup();
    await stuck.start();
    const original = stuck.backend.fetch;
    let calls = 0;
    stuck.backend.fetch = async (url, init) => {
      if (!url.includes('/transcript')) return original(url, init);
      calls += 1;
      return { status: 200, json: async () => ({ segments: [], more: true }) };
    };
    const store2 = setupWith(stuck.backend);
    await store2.loadTranscript();
    expect(calls).toBe(1);
    expect(store2.getState().transcriptStatus).toBe('ready');
  });

  it('reports a failed first load; a failed reload keeps what was loaded', async () => {
    const { store, backend, start } = setup();
    await start();
    backend.fail.transcript = 500;
    await store.loadTranscript();
    expect(store.getState().transcriptStatus).toBe('error');
    delete backend.fail.transcript;
    await store.loadTranscript();
    expect(store.getState().transcriptStatus).toBe('ready');
    backend.fail.transcript = 0;
    await store.loadTranscript();
    expect(store.getState().transcriptStatus).toBe('ready');
  });
});

describe('meeting actions', () => {
  it('ends the meeting', async () => {
    const { store, backend, start, notices } = setup();
    await start();
    expect(await store.endMeeting()).toBe(true);
    expect(backend.count('POST /end')).toBe(1);
    expect(notices()).toEqual([]);
    backend.fail.end = 500;
    expect(await store.endMeeting()).toBe(false);
    expect(notices()).toEqual([`alert:${TEXT.failed}`]);
  });

  it('rotates the key and hands back the new route', async () => {
    const { store, backend, start, notices } = setup();
    await start();
    expect(await store.rotateKeys()).toBe('#/m/m1/k2');
    backend.fail.rotate = 403;
    expect(await store.rotateKeys()).toBeUndefined();
    expect(notices()).toEqual([`alert:${TEXT.failed}`]);
  });

  it('deletes the meeting and shuts down', async () => {
    const { store, backend, start, timers } = setup();
    await start();
    expect(await store.deleteMeeting()).toBe(true);
    expect(backend.count('DELETE ')).toBe(1);
    expect(store.getState().phase).toBe('deleted');
    expect(backend.socket().closed).toBe(true);
    timers.advance(NOTICE_MS + ALERT_MS);
    expect(timers.pending).toBe(0);
  });

  it('stays on the board when deleting fails', async () => {
    const { store, backend, start, notices } = setup();
    await start();
    backend.fail.delete = 500;
    expect(await store.deleteMeeting()).toBe(false);
    expect(store.getState().phase).toBe('ready');
    expect(backend.socket().closed).toBe(false);
    expect(notices()).toEqual([`alert:${TEXT.failed}`]);
  });
});

describe('following the transcript', () => {
  const said = (seq: number) => ({ seq, sourceId: `s${seq}`, speaker: '', text: `発話 ${seq}` });
  const fetches = (backend: ReturnType<typeof createFakeBackend>): string[] => backend.requests.filter((request) => request.startsWith('GET /transcript'));
  /** A started store with the transcript open and loaded (utterance 1 is there). */
  async function opened() {
    const h = setup();
    h.backend.transcript = [said(1)];
    await h.start();
    h.store.setPanel('transcript');
    await h.store.loadTranscript();
    return h;
  }
  /** What was said grows by one utterance; the board moves on. */
  const talk = (h: Awaited<ReturnType<typeof opened>>, seq: number): void => {
    h.backend.transcript = [...h.backend.transcript, said(seq)];
    h.backend.change([action('i1', { text: `v${seq}` })]);
  };
  const seqs = (h: Awaited<ReturnType<typeof opened>>): number[] => h.store.getState().transcript.map((segment) => segment.seq);
  /** Seconds (since now) at which requests were received, probing every second. */
  async function requestTimes(h: Awaited<ReturnType<typeof opened>>, seconds: number): Promise<number[]> {
    const times: number[] = [];
    let seen = fetches(h.backend).length;
    for (let second = 1; second <= seconds; second++) {
      await h.advance(1000);
      const now = fetches(h.backend).length;
      for (; seen < now; seen++) times.push(second);
    }
    return times;
  }

  it('fetches the new lines when the board moves on, once the spacing since the last request has passed', async () => {
    const h = await opened();
    await h.advance(TRANSCRIPT_MIN_MS);
    talk(h, 2);
    await settle();
    expect(fetches(h.backend)).toEqual(['GET /transcript?after=0', 'GET /transcript?after=1']);
    expect(seqs(h)).toEqual([1, 2]);
    await h.advance(TRANSCRIPT_POLL_MS - 1);
    expect(fetches(h.backend)).toHaveLength(2);
  });

  it('fetches at once on a board change when the transcript was opened but its first load has not happened yet', async () => {
    const h = setup();
    h.backend.transcript = [said(1)];
    await h.start();
    h.store.setPanel('transcript');
    h.backend.change([action('i1', { text: 'x' })]);
    await settle();
    expect(fetches(h.backend)).toEqual(['GET /transcript?after=0']);
    expect(seqs(h)).toEqual([1]);
  });

  it('copes with the panel being opened before the board has loaded', async () => {
    const h = setup();
    h.backend.transcript = [said(1)];
    h.store.setPanel('transcript');
    await h.start();
    await h.advance(TRANSCRIPT_POLL_MS);
    expect(fetches(h.backend)).toEqual(['GET /transcript?after=0']);
  });

  it('leaves no timer behind when the panel is closed, whether it was polling or waiting for its turn', async () => {
    const h = setup();
    await h.start();
    await h.advance(1000);
    const baseline = h.timers.pending;
    h.store.setPanel('transcript');
    await h.store.loadTranscript();
    expect(h.timers.pending).toBeGreaterThan(baseline);
    h.store.setPanel('');
    expect(h.timers.pending).toBe(baseline);
    h.store.setPanel('transcript');
    await h.store.loadTranscript();
    await h.advance(1000);
    talk(h, 2);
    await settle();
    expect(h.timers.pending).toBeGreaterThan(baseline + 1);
    h.store.setPanel('');
    expect(h.timers.pending).toBe(baseline);
  });

  it('waits out the spacing: several board changes within it make one request, at the earliest 10 s after the last one began', async () => {
    const h = await opened();
    await h.advance(3000);
    talk(h, 2);
    await h.advance(2000);
    talk(h, 3);
    await settle();
    expect(fetches(h.backend)).toHaveLength(1);
    await h.advance(TRANSCRIPT_MIN_MS - 5000 - 1);
    expect(fetches(h.backend)).toHaveLength(1);
    await h.advance(1);
    expect(fetches(h.backend)).toEqual(['GET /transcript?after=0', 'GET /transcript?after=1']);
    expect(seqs(h)).toEqual([1, 2, 3]);
  });

  it('counts a manual fetch for the spacing too', async () => {
    const h = await opened();
    await h.advance(TRANSCRIPT_MIN_MS - 1000);
    await h.store.loadTranscript();
    talk(h, 2);
    await h.advance(TRANSCRIPT_MIN_MS - 1);
    expect(fetches(h.backend)).toHaveLength(2);
    await h.advance(1);
    expect(fetches(h.backend)).toHaveLength(3);
  });

  it('does not react to the board while the transcript is closed, and does not poll', async () => {
    const h = await opened();
    h.store.setPanel('inbox');
    await h.advance(TRANSCRIPT_MIN_MS);
    talk(h, 2);
    await h.advance(TRANSCRIPT_POLL_MS * 3);
    expect(fetches(h.backend)).toHaveLength(1);
    expect(seqs(h)).toEqual([1]);
  });

  it('polls slowly while open: 30 s after the last request, again and again', async () => {
    const h = await opened();
    h.backend.transcript = [said(1), said(2)];
    await h.advance(TRANSCRIPT_POLL_MS - 1);
    expect(fetches(h.backend)).toHaveLength(1);
    await h.advance(1);
    expect(fetches(h.backend)).toHaveLength(2);
    expect(seqs(h)).toEqual([1, 2]);
    await h.advance(TRANSCRIPT_POLL_MS - 1);
    expect(fetches(h.backend)).toHaveLength(2);
    await h.advance(1);
    expect(fetches(h.backend)).toHaveLength(3);
  });

  it('a request caused by the board restarts the poll', async () => {
    const h = await opened();
    await h.advance(TRANSCRIPT_POLL_MS - 1000);
    talk(h, 2);
    await settle();
    expect(fetches(h.backend)).toHaveLength(2);
    await h.advance(TRANSCRIPT_POLL_MS - 1);
    expect(fetches(h.backend)).toHaveLength(2);
    await h.advance(1);
    expect(fetches(h.backend)).toHaveLength(3);
  });

  it('starts polling again when the transcript is reopened, but not before', async () => {
    const h = await opened();
    h.store.setPanel('');
    await h.advance(TRANSCRIPT_POLL_MS * 2);
    h.store.setPanel('transcript');
    await h.advance(TRANSCRIPT_POLL_MS - 1);
    expect(fetches(h.backend)).toHaveLength(1);
    await h.advance(1);
    expect(fetches(h.backend)).toHaveLength(2);
  });

  it('counts the poll from the end of a slow request, even when the transcript was closed and reopened meanwhile', async () => {
    const h = await opened();
    await h.advance(TRANSCRIPT_MIN_MS);
    let release = (): void => undefined;
    const real = h.backend.fetch;
    h.backend.fetch = async (url, init) => {
      if (url.includes('/transcript')) await new Promise<void>((resolve) => (release = resolve));
      return real(url, init);
    };
    void h.store.loadTranscript();
    await settle();
    h.store.setPanel('');
    h.store.setPanel('transcript');
    await h.advance(20_000);
    h.backend.fetch = real;
    release();
    await settle();
    // 20 s after reopening the request ended: the next one is due 30 s after that, not 30 s after the reopening.
    expect(await requestTimes(h, 29)).toEqual([]);
    expect(await requestTimes(h, 1)).toEqual([1]);
  });

  it('is quiet while the past is replayed, and goes on afterwards', async () => {
    const h = await opened();
    h.store.replayTo(1);
    await h.advance(TRANSCRIPT_MIN_MS);
    talk(h, 2);
    await h.advance(TRANSCRIPT_POLL_MS * 2);
    expect(fetches(h.backend)).toHaveLength(1);
    h.store.replayTo(null);
    await h.advance(TRANSCRIPT_POLL_MS);
    expect(fetches(h.backend)).toHaveLength(2);
    expect(seqs(h)).toEqual([1, 2]);
  });

  it('does not start a request when the replay began while one was waiting for its turn', async () => {
    const h = await opened();
    await h.advance(1000);
    talk(h, 2);
    h.store.replayTo(1);
    await h.advance(TRANSCRIPT_MIN_MS * 2);
    expect(fetches(h.backend)).toHaveLength(1);
  });

  it('never has two requests under way, and shares one with the 更新 button', async () => {
    const h = await opened();
    await h.advance(TRANSCRIPT_MIN_MS);
    let release = (): void => undefined;
    let underWay = 0;
    let started = 0;
    const real = h.backend.fetch;
    h.backend.fetch = async (url, init) => {
      if (url.includes('/transcript')) {
        underWay++;
        started++;
        await new Promise<void>((resolve) => (release = resolve));
        underWay--;
      }
      return real(url, init);
    };
    talk(h, 2);
    await settle();
    void h.store.loadTranscript();
    talk(h, 3);
    await h.advance(TRANSCRIPT_MIN_MS * 2);
    expect([underWay, started]).toEqual([1, 1]);
    release();
    await settle();
    expect(seqs(h)).toEqual([1, 2, 3]);
    // The change that came meanwhile gets its own request, after the first one ended.
    expect([underWay, started]).toEqual([1, 2]);
  });

  it('drops a request that was wanted while another was under way when the panel is closed before that one ends', async () => {
    const h = await opened();
    await h.advance(TRANSCRIPT_MIN_MS);
    let release = (): void => undefined;
    let started = 0;
    const real = h.backend.fetch;
    h.backend.fetch = async (url, init) => {
      if (url.includes('/transcript')) {
        started++;
        await new Promise<void>((resolve) => (release = resolve));
      }
      return real(url, init);
    };
    talk(h, 2);
    await settle();
    talk(h, 3);
    await settle();
    h.store.setPanel('inbox');
    release();
    await h.advance(TRANSCRIPT_POLL_MS * 2);
    expect(started).toBe(1);
  });

  it('does not duplicate or reorder lines when a manual and an automatic fetch overlap', async () => {
    const h = await opened();
    await h.advance(TRANSCRIPT_MIN_MS);
    h.backend.transcript = [said(1), said(2), said(3)];
    const manual = h.store.loadTranscript();
    h.backend.change([action('i1', { text: 'x' })]);
    await manual;
    await h.advance(TRANSCRIPT_MIN_MS);
    h.backend.transcript = [said(1), said(2), said(3), said(4)];
    await h.store.loadTranscript();
    expect(seqs(h)).toEqual([1, 2, 3, 4]);
  });

  it('fetches once more after the meeting ended, and then stops', async () => {
    const h = await opened();
    await h.advance(TRANSCRIPT_MIN_MS);
    h.backend.transcript = [said(1), said(2)];
    h.backend.change([], { status: 'ended', endedAt: new Date(h.timers.now()).toISOString() });
    await settle();
    expect(seqs(h)).toEqual([1, 2]);
    expect(fetches(h.backend)).toHaveLength(2);
    h.backend.transcript = [said(1), said(2), said(3)];
    h.backend.change([action('i1', { text: 'later' })]);
    await h.advance(TRANSCRIPT_POLL_MS * 3);
    expect(fetches(h.backend)).toHaveLength(2);
  });

  it('waits for the spacing before the final fetch, unless the panel was closed meanwhile', async () => {
    const h = await opened();
    h.backend.change([], { status: 'ended', endedAt: new Date(h.timers.now()).toISOString() });
    await h.advance(TRANSCRIPT_MIN_MS - 1);
    expect(fetches(h.backend)).toHaveLength(1);
    await h.advance(1);
    expect(fetches(h.backend)).toHaveLength(2);
    const other = await opened();
    other.backend.change([], { status: 'ended', endedAt: new Date(other.timers.now()).toISOString() });
    other.store.setPanel('inbox');
    await other.advance(TRANSCRIPT_POLL_MS * 2);
    expect(fetches(other.backend)).toHaveLength(1);
  });

  it('does not wait for the final fetch when the replay began meanwhile', async () => {
    const h = await opened();
    h.backend.change([], { status: 'ended', endedAt: new Date(h.timers.now()).toISOString() });
    h.store.replayTo(1);
    await h.advance(TRANSCRIPT_POLL_MS * 2);
    expect(fetches(h.backend)).toHaveLength(1);
  });

  it('does nothing automatic for a meeting that is over when opened', async () => {
    const h = setup(makeSnapshot([action('i1')], { status: 'ended' }));
    h.backend.transcript = [said(1)];
    await h.start();
    h.store.setPanel('transcript');
    await h.store.loadTranscript();
    await h.advance(TRANSCRIPT_POLL_MS * 3);
    expect(fetches(h.backend)).toHaveLength(1);
  });

  it('stays out of the way once stopped', async () => {
    const h = await opened();
    await h.advance(1000);
    talk(h, 2);
    h.store.stop();
    expect(h.timers.pending).toBe(0);
    await h.advance(TRANSCRIPT_POLL_MS * 3);
    expect(fetches(h.backend)).toHaveLength(1);
  });

  it('is silent when an automatic fetch fails, keeps what it has, and backs off: five times 10 s, then 16 s, then 30 s', async () => {
    const h = await opened();
    h.backend.fail.transcript = 500;
    const times: number[] = [];
    let seen = fetches(h.backend).length;
    for (let second = 1; second <= 120; second++) {
      h.backend.change([action('i1', { text: `v${second}` })]);
      await h.advance(1000);
      for (; seen < fetches(h.backend).length; seen++) times.push(second);
    }
    expect(times.slice(0, 7)).toEqual([10, 20, 30, 40, 50, 66, 96]);
    expect(h.store.getState().transcriptStatus).toBe('ready');
    expect(h.store.getState().phase).toBe('ready');
    expect(h.notices()).toEqual([]);
    expect(seqs(h)).toEqual([1]);
  });

  it('recovers by itself once the server answers again, and the backoff starts over', async () => {
    const h = await opened();
    h.backend.fail.transcript = 500;
    await h.advance(TRANSCRIPT_POLL_MS);
    await h.advance(TRANSCRIPT_POLL_MS);
    delete h.backend.fail.transcript;
    h.backend.transcript = [said(1), said(2)];
    await h.advance(TRANSCRIPT_POLL_MS);
    expect(seqs(h)).toEqual([1, 2]);
    h.backend.fail.transcript = 500;
    talk(h, 3);
    await h.advance(TRANSCRIPT_MIN_MS);
    delete h.backend.fail.transcript;
    const before = fetches(h.backend).length;
    expect(await requestTimes(h, 12)).toEqual([]);
    h.backend.change([action('i1', { text: 'again' })]);
    await settle();
    expect(fetches(h.backend)).toHaveLength(before + 1);
  });

  it('a first load that failed is retried automatically, silently apart from the existing note', async () => {
    const h = setup();
    h.backend.transcript = [said(1)];
    h.backend.fail.transcript = 500;
    await h.start();
    h.store.setPanel('transcript');
    await h.store.loadTranscript();
    expect(h.store.getState().transcriptStatus).toBe('error');
    delete h.backend.fail.transcript;
    await h.advance(TRANSCRIPT_POLL_MS);
    expect(h.store.getState().transcriptStatus).toBe('ready');
    expect(seqs(h)).toEqual([1]);
  });

  it.each([401, 403, 404, 410, 0])('treats a %s answer like any other failure: no new behaviour, the board stays', async (status) => {
    const h = await opened();
    h.backend.fail.transcript = status;
    await h.advance(TRANSCRIPT_POLL_MS);
    expect(fetches(h.backend)).toHaveLength(2);
    expect(h.store.getState().phase).toBe('ready');
    expect(h.store.getState().access).toBe('ok');
    expect(h.store.getState().transcriptStatus).toBe('ready');
  });

  it('never retries a read in a tight loop: requests are at least 10 s apart over a long outage', async () => {
    const h = await opened();
    h.backend.fail.transcript = 500;
    const all: number[] = [];
    let seen = 0;
    for (let second = 1; second <= 300; second++) {
      h.backend.change([action('i1', { text: `v${second}` })]);
      await h.advance(1000);
      for (; seen < fetches(h.backend).length - 1; seen++) all.push(second);
    }
    expect(all.length).toBeLessThanOrEqual(15);
  });
});
