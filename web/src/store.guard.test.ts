/** A peer's message stream, a refusing proxy and a busy server must not lock anybody out or drain the shared API quota. */
import { describe, expect, it } from 'vitest';
import type { BoardPatch, BoardSnapshot, PresenceMessage } from '../../src/core/types.js';
import { ApiError, createApi, type FetchResponse } from './api.js';
import { REFRESH_MAX_MS, REFRESH_MIN_MS } from './backoff.js';
import { createFakeBackend, FakeTimers, makeItem, makePatch, makeSnapshot } from './fakeBackend.kit.js';
import { MAX_PEERS } from './presence.js';
import { connectRealtime } from './realtime.js';
import { REORDER_MAX, REORDER_MS } from './reorder.js';
import { ACCESS_ATTEMPTS, AUTH_RECONNECTS, createStore, DISCONNECTED_POLL_MS, GAP_QUIET_MS, MAX_BATCH, POLL_MS, TEXT } from './store.js';

const settle = async (): Promise<void> => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};
const note = (id: string) => makeItem({ id, kind: 'note' });

interface Options {
  frame?: (run: () => void) => void;
  random?: () => number;
  snapshot?: BoardSnapshot;
}

function setup(options: Options = {}) {
  const timers = new FakeTimers();
  const backend = createFakeBackend(options.snapshot ?? makeSnapshot([note('i1')]), timers.now);
  /** The local time of every snapshot request, and what to answer instead of the real thing. */
  const gets: number[] = [];
  const answers: Array<{ status: number; retryAfter?: string }> = [];
  const realFetch = backend.fetch;
  let hold: Promise<void> | undefined;
  backend.fetch = async (url, init) => {
    if (init.method === 'GET' && url.endsWith('/m1')) {
      gets.push(timers.now() - timers.now() + elapsed());
      await hold;
      const forced = answers.shift();
      if (forced) {
        return { status: forced.status, json: async () => ({}), headers: { get: (name: string) => (name === 'retry-after' ? (forced.retryAfter ?? null) : null) } } satisfies FetchResponse;
      }
    }
    return realFetch(url, init);
  };
  const start = timers.now();
  const elapsed = (): number => timers.now() - start;
  const store = createStore({
    api: createApi((url, init) => backend.fetch(url, init), '', 'm1', 'k1', async () => {}),
    timers,
    now: timers.now,
    name: '田中',
    dismissed: [],
    onDismiss: () => [],
    connect: (handlers, name) =>
      connectRealtime({ url: 'wss://board.example/ws', WebSocket: backend.WebSocket, timers, credentials: () => ({ meetingId: 'm1', key: 'k1', name: name() }), ...handlers }),
    random: options.random ?? (() => 0),
    ...(options.frame && { frame: options.frame }),
  });
  let commits = 0;
  store.subscribe(() => commits++);
  const advance = async (ms: number): Promise<void> => {
    timers.advance(ms);
    await settle();
  };
  /** Advances in steps, letting answers arrive between them (as time passes in a browser). */
  const run = async (ms: number, step = 10): Promise<void> => {
    for (let spent = 0; spent < ms; spent += step) await advance(step);
  };
  const board = (): BoardSnapshot => store.getState().board as BoardSnapshot;
  return {
    store,
    backend,
    timers,
    gets,
    answers,
    advance,
    run,
    board,
    commits: () => commits,
    holdSnapshots: (): (() => void) => {
      let release = (): void => undefined;
      hold = new Promise<void>((resolve) => (release = resolve));
      return () => {
        release();
        hold = undefined;
      };
    },
    start: async (): Promise<void> => {
      store.start();
      await settle();
    },
  };
}

describe('out-of-order patches (the network gives no delivery order)', () => {
  it('applies adjacent patches that arrive swapped, in order, with no snapshot request at all: 18 patches a second for 10 s', async () => {
    const t = setup();
    await t.start();
    await t.run(REFRESH_MIN_MS);
    const baseline = t.gets.length;
    // Pairs are delivered swapped: 3 then 2, 5 then 4, …
    for (let n = 0; n < 180; n += 2) {
      const first = t.backend.changeSilently([note(`n${n}`)]);
      const second = t.backend.changeSilently([note(`n${n + 1}`)]);
      t.backend.push(second);
      t.backend.push(first);
      await t.run(2 * 55);
    }
    expect(t.board().meeting.revision).toBe(181);
    expect(t.board().items).toHaveLength(181);
    expect(t.gets.length).toBe(baseline);
  });

  it('holds a patch ahead of its turn and applies the whole run once the missing one arrives', async () => {
    const t = setup();
    await t.start();
    const patches = [2, 3, 4].map((n) => t.backend.changeSilently([note(`n${n}`)]));
    t.backend.push(patches[2] as BoardPatch);
    t.backend.push(patches[1] as BoardPatch);
    expect(t.board().meeting.revision).toBe(1);
    t.backend.push(patches[0] as BoardPatch);
    expect(t.board().meeting.revision).toBe(4);
    expect(t.board().items.map((item) => item.id)).toEqual(['i1', 'n2', 'n3', 'n4']);
  });

  it('drops patches it already has, patches of another meeting and revisions that are no whole number', async () => {
    const t = setup();
    await t.start();
    t.backend.push(makePatch(1, [note('old')]));
    t.backend.push({ ...makePatch(2, [note('alien')]), meetingId: 'other' });
    for (const revision of [2.5, Infinity, -1, Number.NaN]) t.backend.push(makePatch(revision, [note('odd')]));
    await t.run(REORDER_MS * 3);
    expect(t.board().items.map((item) => item.id)).toEqual(['i1']);
    // Only the refresh that follows the connection (no patch asked for one).
    expect(t.gets).toHaveLength(2);
  });

  it('re-reads the board when a missing revision does not come within the window, and applies what it held on top', async () => {
    const t = setup();
    await t.start();
    await t.run(REFRESH_MIN_MS);
    t.backend.changeSilently([note('lost')]);
    t.backend.change([note('n3')]);
    const before = t.gets.length;
    await t.run(REORDER_MS - 10);
    expect(t.gets.length).toBe(before);
    await t.run(REFRESH_MIN_MS * 2);
    expect(t.gets.length).toBe(before + 1);
    expect(t.board().items.map((item) => item.id).sort()).toEqual(['i1', 'lost', 'n3']);
  });

  it('applies held patches that continue from the snapshot it just read', async () => {
    const t = setup();
    await t.start();
    await t.run(REFRESH_MIN_MS);
    t.backend.changeSilently([note('a')]);
    t.backend.changeSilently([note('b')]);
    const third = t.backend.changeSilently([note('c')]);
    t.backend.push(third);
    // The snapshot the server gives next already holds revisions 2 and 3; the held 4 continues from it.
    t.backend.snapshot = { ...t.backend.snapshot, meeting: { ...t.backend.snapshot.meeting, revision: 3 }, items: t.backend.snapshot.items.filter((item) => item.id !== 'c') };
    await t.run(REORDER_MS + REFRESH_MIN_MS * 2);
    expect(t.board().meeting.revision).toBe(4);
    expect(t.board().items.map((item) => item.id).sort()).toEqual(['a', 'b', 'c', 'i1']);
  });

  it('holds at most REORDER_MAX patches: more means too much is missing, and the board is re-read', async () => {
    const t = setup();
    await t.start();
    await t.run(REFRESH_MIN_MS * 3);
    const before = t.gets.length;
    for (let n = 0; n < REORDER_MAX; n++) t.backend.push(makePatch(10 + n, []));
    await t.run(10);
    expect(t.gets.length).toBe(before);
    t.backend.push(makePatch(10 + REORDER_MAX, []));
    // No waiting for the window: the board is re-read at once (nothing was asked for lately).
    await t.run(50);
    expect(t.gets.length).toBe(before + 1);
    // A repeat of a held revision needs no room.
    const t2 = setup();
    await t2.start();
    await t2.run(REFRESH_MIN_MS);
    const before2 = t2.gets.length;
    for (let n = 0; n < REORDER_MAX; n++) t2.backend.push(makePatch(10 + n, []));
    t2.backend.push(makePatch(10, []));
    await t2.run(10);
    expect(t2.gets.length).toBe(before2);
  });
});

describe('the reorder window follows the gaps', () => {
  /** A board that has been quiet for a while, so only the gap logic decides when a request goes out. */
  async function quiet() {
    const t = setup();
    await t.start();
    await t.run(REFRESH_MIN_MS * 3);
    return { ...t, base: t.gets.length };
  }

  it('does not ask the server when the gap fills in time', async () => {
    const t = await quiet();
    t.backend.changeSilently([note('a')]);
    const third = t.backend.changeSilently([note('b')]);
    t.backend.push(third);
    await t.run(200);
    t.backend.push(makePatch(2, [note('a')]));
    await t.run(REFRESH_MIN_MS * 3);
    expect(t.board().meeting.revision).toBe(3);
    expect(t.gets.length).toBe(t.base);
  });

  it('forgets what it held once a snapshot has answered, so a stale patch cannot be applied later', async () => {
    const t = await quiet();
    t.backend.push(makePatch(5, []));
    await t.run(REORDER_MS + REFRESH_MIN_MS);
    expect(t.gets.length).toBe(t.base + 1);
    for (const revision of [2, 3, 4]) t.backend.push(makePatch(revision, []));
    await t.run(100);
    expect(t.board().meeting.revision).toBe(4);
  });

  it('gives the next gap a full window of its own once the board has moved on', async () => {
    const t = await quiet();
    t.backend.push(makePatch(5, []));
    await t.run(300);
    // Revision 2 arrives: the board moves to 2, and what is held (5) still waits for 3 and 4.
    t.backend.push(makePatch(2, []));
    await t.run(300);
    expect(t.gets.length).toBe(t.base);
    await t.run(60);
    expect(t.gets.length).toBe(t.base);
    await t.run(REORDER_MS);
    expect(t.gets.length).toBe(t.base + 1);
  });

  it('does not restart the window for every patch that keeps the gap open', async () => {
    const t = await quiet();
    t.backend.push(makePatch(5, []));
    await t.run(300);
    t.backend.push(makePatch(6, []));
    await t.run(150);
    expect(t.gets.length).toBe(t.base + 1);
  });

  it('starts the backoff over only after a full quiet minute (not a moment earlier)', async () => {
    const t = setup();
    await t.start();
    await t.run(REFRESH_MIN_MS);
    t.backend.push(makePatch(100, []));
    await t.run(REORDER_MS + REFRESH_MIN_MS);
    const first = t.gets.length;
    // The second gap is signalled exactly GAP_QUIET_MS after the first, right after a poll has just read the board.
    // The first gap was signalled at 1.4 s (1 s + the window); the second is signalled at 61.4 s.
    const signalled = REORDER_MS + REFRESH_MIN_MS * 2;
    expect(first).toBe(3);
    await t.run(GAP_QUIET_MS + REFRESH_MIN_MS - signalled);
    t.backend.push(makePatch(200, []));
    await t.run(REORDER_MS + 3000);
    const second = t.gets.at(-1) as number;
    // The poll started at 60 s; with the backoff not started over, the next request is two seconds after it (not one).
    expect(t.gets.at(-2)).toBe(60000);
    expect(second).toBe(62000);
  });
});

describe('snapshot requests are bounded whatever the peers send', () => {
  /** A hostile stream: 18 patches a second, each one far ahead of the board, so nothing ever fills the gap. */
  const hostile = async (t: ReturnType<typeof setup>, seconds: number): Promise<void> => {
    for (let tick = 0; tick < seconds * 18; tick++) {
      t.backend.push(makePatch(1000 + tick * 3, []));
      await t.advance(1000 / 18);
    }
  };

  it('makes at most 4 snapshot requests in the first 10 s (the unbounded client made 84), spaced 1 s, 2 s, 4 s apart', async () => {
    const t = setup();
    await t.start();
    const first = t.gets.length;
    await hostile(t, 10);
    const starts = t.gets.slice(first);
    expect(starts.length).toBeLessThanOrEqual(4);
    expect(starts.length).toBeGreaterThanOrEqual(3);
    const gaps = starts.slice(1).map((at, i) => at - (starts[i] as number));
    gaps.forEach((gap, i) => expect(gap).toBeGreaterThanOrEqual(Math.min(REFRESH_MAX_MS, REFRESH_MIN_MS * 2 ** i) - 60));
  });

  it('makes at most 6 snapshot requests in any minute (and about 2 a minute once the backoff is at its cap), at the worst jitter too', async () => {
    for (const random of [() => 0, () => 0.999]) {
      const t = setup({ random });
      await t.start();
      await hostile(t, 150);
      const times = t.gets.slice(1);
      // Sliding one-minute window over every request.
      const worst = Math.max(...times.map((from) => times.filter((at) => at >= from && at < from + 60000).length));
      expect(worst).toBeLessThanOrEqual(6);
      const late = times.filter((at) => at >= 90000);
      expect(late.length).toBeLessThanOrEqual(3);
      expect(late.length).toBeGreaterThanOrEqual(1);
    }
  });

  it('starts the backoff over after a quiet minute', async () => {
    const t = setup();
    await t.start();
    await hostile(t, 12);
    const busy = t.gets.length;
    expect(busy).toBeGreaterThanOrEqual(4);
    await t.run(GAP_QUIET_MS + POLL_MS);
    const mark = t.gets.length;
    await hostile(t, 3);
    // First gap after the quiet: one request after about a second, the next two seconds later.
    expect(t.gets.length - mark).toBeGreaterThanOrEqual(2);
  });

  it('never has two requests in flight: signals meanwhile become one follow-up', async () => {
    const t = setup();
    await t.start();
    await t.run(REFRESH_MIN_MS);
    const before = t.gets.length;
    const release = t.holdSnapshots();
    const first = t.store.refresh();
    const second = t.store.refresh();
    t.backend.push(makePatch(500, []));
    await t.run(REORDER_MS + 50);
    expect(t.gets.length).toBe(before + 1);
    release();
    await first;
    await second;
    await t.run(REFRESH_MIN_MS * 2);
    // Everything asked for during the first request shares at most two more (the user's, and the gap's later one).
    expect(t.gets.length - before).toBeLessThanOrEqual(3);
    expect(t.gets.length - before).toBeGreaterThanOrEqual(2);
  });

  it('answers every refresh() call, even one made while another is running', async () => {
    const t = setup();
    await t.start();
    const release = t.holdSnapshots();
    const done: string[] = [];
    void t.store.refresh().then(() => done.push('a'));
    void t.store.refresh().then(() => done.push('b'));
    await settle();
    expect(done).toEqual([]);
    release();
    await settle();
    await t.run(10);
    expect(done.sort()).toEqual(['a', 'b']);
  });

  it('releases whoever waits for a snapshot when the session ends', async () => {
    const t = setup();
    await t.start();
    t.holdSnapshots();
    let done = false;
    void t.store.refresh();
    void t.store.refresh().then(() => (done = true));
    await settle();
    t.store.stop();
    await settle();
    expect(done).toBe(true);
  });

  it('a user-initiated refresh is not held back by the spacing', async () => {
    const t = setup();
    await t.start();
    const before = t.gets.length;
    await t.store.refresh();
    expect(t.gets.length).toBe(before + 1);
  });
});

describe('the connection and the requests around it', () => {
  it('forgets the peers when the connection drops, and does not read the board just because it dropped', async () => {
    const t = setup();
    await t.start();
    await t.run(REFRESH_MIN_MS * 3);
    t.backend.push({ type: 'presence', peer: 'p2', name: '佐藤', cursor: null, selection: '' });
    expect(t.store.presence.getState()).toHaveLength(1);
    t.backend.autoOpen = false;
    const before = t.gets.length;
    t.backend.socket().emit('close');
    expect(t.store.presence.getState()).toEqual([]);
    await t.run(5000);
    expect(t.store.getState().connected).toBe(false);
    expect(t.gets.length).toBe(before);
  });

  it('forgets the peers on every reconnect too: they announce themselves again', async () => {
    const t = setup();
    await t.start();
    t.backend.push({ type: 'presence', peer: 'p2', name: '佐藤', cursor: null, selection: '' });
    t.store.setName('山田');
    await t.run(10);
    expect(t.store.getState().connected).toBe(true);
    expect(t.store.presence.getState()).toEqual([]);
  });

  it('the disconnected poll keeps its distance after a failure (it is a background read, not a user action)', async () => {
    const t = setup();
    t.backend.autoOpen = false;
    await t.start();
    t.answers.push({ status: 503, retryAfter: '40' });
    await t.run(DISCONNECTED_POLL_MS + 100);
    const failedAt = t.gets.length;
    expect(failedAt).toBe(2);
    // The polls at 30 s and 45 s fall inside the 40 s the server asked for.
    await t.run(DISCONNECTED_POLL_MS * 2);
    expect(t.gets.length).toBe(failedAt);
    await t.run(10000);
    expect(t.gets.length).toBe(failedAt + 1);
  });

  it('a one-off reconnect after a refused handshake is not repeated while the connection is down again', async () => {
    const t = setup();
    t.backend.auth = 'invalid';
    await t.start();
    await t.run(10);
    t.backend.auth = 'ok';
    await t.run(REFRESH_MIN_MS * 3);
    expect(t.backend.sockets).toHaveLength(2);
    // The new connection drops and the next ones never answer: only the automatic attempts open sockets.
    t.backend.autoOpen = false;
    t.backend.socket().emit('close');
    await t.run(DISCONNECTED_POLL_MS * 4);
    expect(t.backend.sockets).toHaveLength(3);
  });

  it('stopping cancels a pending wait for a missing patch', async () => {
    const t = setup();
    await t.start();
    await t.run(REFRESH_MIN_MS);
    t.backend.push(makePatch(50, []));
    t.store.stop();
    expect(t.timers.pending).toBe(0);
  });
});

describe('a refused key is not a missing meeting', () => {
  it.each([401, 403])('keeps the board and retries quietly on %i, then recovers', async (status) => {
    const t = setup();
    await t.start();
    await t.run(REFRESH_MIN_MS);
    t.answers.push({ status }, { status });
    void t.store.refresh();
    await t.run(10);
    expect(t.store.getState().access).toBe('retrying');
    expect(t.store.getState().phase).toBe('ready');
    expect(t.board().items).toHaveLength(1);
    await t.run(REFRESH_MIN_MS * 6);
    expect(t.store.getState().access).toBe('ok');
    expect(t.store.getState().phase).toBe('ready');
  });

  it('shows the access error after the retries, never the not-found screen, and offers a way to try again', async () => {
    const t = setup();
    t.answers.push(...Array.from({ length: ACCESS_ATTEMPTS }, () => ({ status: 403 })));
    t.store.start();
    await t.run(REFRESH_MAX_MS * 3);
    expect(t.store.getState().access).toBe('denied');
    expect(t.store.getState().phase).toBe('loading');
    expect(t.store.getState().board).toBeUndefined();
    expect(t.gets).toHaveLength(ACCESS_ATTEMPTS);
    // The retries are spaced and bounded: nothing more happens by itself.
    await t.run(REFRESH_MAX_MS * 4);
    expect(t.gets).toHaveLength(ACCESS_ATTEMPTS);
    // Try again (the proxy is fine now).
    void t.store.refresh();
    await t.run(10);
    expect(t.store.getState().access).toBe('ok');
    expect(t.store.getState().phase).toBe('ready');
    expect(t.board().items).toHaveLength(1);
  });

  it('spaces the retries with exponential backoff', async () => {
    const t = setup();
    t.answers.push(...Array.from({ length: ACCESS_ATTEMPTS }, () => ({ status: 401 })));
    t.store.start();
    await t.run(REFRESH_MAX_MS * 3, 50);
    const gaps = t.gets.slice(1).map((at, i) => at - (t.gets[i] as number));
    expect(gaps).toHaveLength(ACCESS_ATTEMPTS - 1);
    gaps.forEach((gap, i) => {
      expect(gap).toBeGreaterThanOrEqual(REFRESH_MIN_MS * 2 ** i);
      expect(gap).toBeLessThanOrEqual(REFRESH_MIN_MS * 2 ** i + 100);
    });
  });

  it.each([404, 410])('only %i means the meeting is gone: no retries, no polling', async (status) => {
    const t = setup();
    await t.start();
    t.answers.push({ status });
    void t.store.refresh();
    await t.run(10);
    expect(t.store.getState().phase).toBe('notfound');
    await t.run(POLL_MS * 2);
    expect(t.gets).toHaveLength(2);
    expect(t.timers.pending).toBe(0);
  });

  it('after the retries ran out, a retry starts a fresh round: retrying at once, and a full set of attempts', async () => {
    const t = setup();
    t.answers.push(...Array.from({ length: ACCESS_ATTEMPTS * 2 }, () => ({ status: 403 })));
    t.store.start();
    await t.run(REFRESH_MAX_MS * 3);
    expect(t.store.getState().access).toBe('denied');
    expect(t.gets).toHaveLength(ACCESS_ATTEMPTS);
    const done = t.store.refresh();
    expect(t.store.getState().access).toBe('retrying');
    await done;
    await t.run(REFRESH_MAX_MS * 3);
    expect(t.store.getState().access).toBe('denied');
    expect(t.gets).toHaveLength(ACCESS_ATTEMPTS * 2);
  });

  it('a refused first load shows the retry state, not "not found"', async () => {
    const t = setup();
    t.answers.push({ status: 403 });
    t.store.start();
    await t.run(10);
    expect(t.store.getState()).toMatchObject({ phase: 'loading', access: 'retrying' });
  });

  it('a refused WebSocket handshake is checked over HTTP and then reconnected, a few times at most', async () => {
    const t = setup();
    t.backend.auth = 'invalid';
    await t.start();
    await t.run(10);
    expect(t.store.getState().access).toBe('retrying');
    expect(t.store.getState().phase).toBe('ready');
    t.backend.auth = 'ok';
    await t.run(REFRESH_MIN_MS * 3);
    expect(t.backend.sockets.length).toBe(2);
    expect(t.store.getState().connected).toBe(true);
    expect(t.store.getState().access).toBe('ok');
    // The reconnect was a one-off: later reads do not open more sockets.
    await t.run(POLL_MS * 2);
    expect(t.backend.sockets.length).toBe(2);
  });

  it('gives up on a handshake that keeps being refused while the link works: polling carries on, and the user is told', async () => {
    const t = setup();
    t.backend.auth = 'invalid';
    await t.start();
    for (let step = 0; step < 1000 && t.store.getState().realtime !== 'full'; step++) await t.advance(100);
    expect(t.backend.sockets).toHaveLength(1 + AUTH_RECONNECTS);
    expect(t.store.getState()).toMatchObject({ realtime: 'full', connected: false, access: 'ok', phase: 'ready' });
    expect(t.store.getState().notices.map((notice) => notice.text)).toEqual([TEXT.unlive]);
    t.backend.changeSilently([note('polled')]);
    await t.run(DISCONNECTED_POLL_MS + 10);
    expect(t.board().items.map((item) => item.id)).toContain('polled');
  });

  it('a refused handshake for a meeting that is gone ends in "not found"', async () => {
    const t = setup();
    t.backend.auth = 'invalid';
    await t.start();
    t.answers.push({ status: 404 });
    await t.run(REFRESH_MIN_MS * 3);
    expect(t.store.getState().phase).toBe('notfound');
  });
});

describe('a busy server (429 / 503) is waited out, not hammered', () => {
  it('honours Retry-After on a background read: nothing is asked before it has passed (up to a minute)', async () => {
    const t = setup();
    await t.start();
    await t.run(REFRESH_MIN_MS);
    const before = t.gets.length;
    // The poll at 60 s is answered 429 and asks for 55 s.
    t.answers.push({ status: 429, retryAfter: '55' });
    await t.run(POLL_MS);
    expect(t.gets.length).toBe(before + 1);
    // A peer's gap, a reconnect: whatever asks again meanwhile has to wait.
    t.backend.changeSilently([note('late')]);
    t.backend.push(makePatch(900, []));
    await t.run(50000);
    expect(t.gets.length).toBe(before + 1);
    expect(t.board().items).toHaveLength(1);
    await t.run(5000);
    expect(t.gets[before + 1]).toBeGreaterThanOrEqual(115000);
    expect(t.gets[before + 1]).toBeLessThan(115100);
    expect(t.board().items).toHaveLength(2);
    expect(t.store.getState().access).toBe('ok');
    expect(t.store.getState().phase).toBe('ready');
  });

  it('never waits longer than a minute for a server that asks for more', async () => {
    const t = setup();
    await t.start();
    await t.run(REFRESH_MIN_MS);
    const before = t.gets.length;
    t.answers.push({ status: 503, retryAfter: '86400' });
    await t.run(POLL_MS);
    t.backend.push(makePatch(900, []));
    await t.run(59000);
    expect(t.gets.length).toBeGreaterThan(before + 1);
  });

  it('does not retry a failed background read by itself: it waits for the next poll', async () => {
    const t = setup();
    await t.start();
    await t.run(REFRESH_MIN_MS);
    const before = t.gets.length;
    t.answers.push({ status: 503 });
    await t.run(POLL_MS - REFRESH_MIN_MS);
    expect(t.gets.length).toBe(before + 1);
    await t.run(POLL_MS - 1000);
    expect(t.gets.length).toBe(before + 1);
    await t.run(1000 + 10);
    expect(t.gets.length).toBe(before + 2);
  });

  it('a failed first load becomes the error state with a retry that is not delayed', async () => {
    const t = setup();
    t.answers.push({ status: 503, retryAfter: '30' });
    t.store.start();
    await t.run(10);
    expect(t.store.getState()).toMatchObject({ phase: 'error', access: 'ok' });
    await t.store.refresh();
    expect(t.store.getState().phase).toBe('ready');
  });

  it('a failed read after a refusal ends the refusal state', async () => {
    const t = setup();
    await t.start();
    t.answers.push({ status: 403 }, { status: 503 });
    void t.store.refresh();
    await t.run(10);
    expect(t.store.getState().access).toBe('retrying');
    await t.run(REFRESH_MIN_MS * 3);
    expect(t.store.getState().access).toBe('ok');
  });

  it('ApiError carries the server pause', () => {
    expect(new ApiError(429, 5000).retryAfterMs).toBe(5000);
    expect(new ApiError(429).retryAfterMs).toBeUndefined();
  });
});

describe('incoming messages are committed once per frame', () => {
  function framed() {
    const frames: Array<() => void> = [];
    const t = setup({ frame: (run) => void frames.push(run) });
    const fire = (): void => {
      const due = frames.splice(0);
      due.forEach((run) => run());
    };
    return { ...t, frames, fire };
  }
  const presence = (peer: string, over: Partial<PresenceMessage> = {}): PresenceMessage => ({ type: 'presence', peer, name: peer, cursor: null, selection: '', ...over });

  it('reduces many patches and presence messages to one board notification and one presence notification', async () => {
    const t = framed();
    await t.start();
    t.fire();
    const peers: number[] = [];
    let seen = 0;
    t.store.presence.subscribe(() => peers.push(++seen));
    const before = t.commits();
    for (let n = 0; n < 20; n++) t.backend.change([note(`n${n}`)]);
    for (let n = 0; n < 20; n++) t.backend.push(presence('p1', { cursor: { x: n, y: n } }));
    t.backend.push(presence('p2'));
    expect(t.commits()).toBe(before);
    expect(t.frames).toHaveLength(1);
    t.fire();
    expect(t.commits()).toBe(before + 1);
    expect(t.board().items).toHaveLength(21);
    expect(peers).toHaveLength(1);
    expect(t.store.presence.getState().map((peer) => [peer.peer, peer.cursor])).toEqual([
      ['p1', { x: 19, y: 19 }],
      ['p2', null],
    ]);
    expect(t.frames).toHaveLength(0);
  });

  it('applies patches that arrive in different frames, and out of order across them', async () => {
    const t = framed();
    await t.start();
    t.fire();
    const second = t.backend.changeSilently([note('a')]);
    const third = t.backend.changeSilently([note('b')]);
    t.backend.push(third);
    t.fire();
    expect(t.board().meeting.revision).toBe(1);
    t.backend.push(second);
    t.fire();
    expect(t.board().meeting.revision).toBe(3);
  });

  it('a presence-only frame does not touch the board state', async () => {
    const t = framed();
    await t.start();
    t.fire();
    const before = t.commits();
    const state = t.store.getState();
    for (let n = 0; n < 50; n++) t.backend.push(presence(`p${n % 5}`, { cursor: { x: n, y: n } }));
    t.fire();
    expect(t.commits()).toBe(before);
    expect(t.store.getState()).toBe(state);
  });

  it('tracks at most as many peers as the server allows connections, whatever is sent', async () => {
    const t = framed();
    await t.start();
    t.fire();
    for (let n = 0; n < MAX_PEERS * 3; n++) t.backend.push(presence(`p${n}`));
    t.fire();
    expect(t.store.presence.getState()).toHaveLength(MAX_PEERS);
    // Known peers stay current; one that leaves makes room.
    t.backend.push(presence('p0', { cursor: { x: 1, y: 1 } }));
    t.backend.push(presence('p1', { gone: true }));
    t.backend.push(presence('newcomer'));
    t.fire();
    expect(t.store.presence.getState()).toHaveLength(MAX_PEERS);
    expect(t.store.presence.getState().find((peer) => peer.peer === 'p0')?.cursor).toEqual({ x: 1, y: 1 });
    expect(t.store.presence.getState().some((peer) => peer.peer === 'p1')).toBe(false);
    expect(t.store.presence.getState().some((peer) => peer.peer === 'newcomer')).toBe(true);
  });

  it('collects at most MAX_BATCH patches in a frame: a flood means data was lost, so the board is re-read', async () => {
    const t = framed();
    await t.start();
    t.fire();
    await t.run(REFRESH_MIN_MS);
    const before = t.gets.length;
    for (let n = 0; n < MAX_BATCH + 50; n++) t.backend.push(makePatch(2 + n, []));
    t.fire();
    await t.run(REFRESH_MIN_MS * 2);
    expect(t.board().meeting.revision).toBe(1 + MAX_BATCH);
    expect(t.gets.length).toBe(before + 1);
    // An in-order run longer than the reorder window never needs the server.
    const calm = framed();
    await calm.start();
    calm.fire();
    await calm.run(REFRESH_MIN_MS);
    const baseline = calm.gets.length;
    for (let n = 0; n < REORDER_MAX * 2; n++) calm.backend.push(makePatch(2 + n, []));
    calm.fire();
    await calm.run(REFRESH_MIN_MS * 3);
    expect(calm.board().meeting.revision).toBe(1 + REORDER_MAX * 2);
    expect(calm.gets.length).toBe(baseline);
  });

  it('introduces itself to a newcomer found in a batch (once)', async () => {
    const t = framed();
    await t.start();
    t.fire();
    const sent = (): number => t.backend.socket().presence().length;
    const before = sent();
    t.backend.push(presence('p2'));
    t.backend.push(presence('p3'));
    t.fire();
    await t.run(1100);
    expect(sent()).toBe(before + 1);
  });

  it('stops committing once the session has ended', async () => {
    const t = framed();
    await t.start();
    t.fire();
    t.backend.change([note('late')]);
    t.store.stop();
    const before = t.commits();
    t.fire();
    expect(t.commits()).toBe(before);
  });
});
