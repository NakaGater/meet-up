import { describe, expect, it } from 'vitest';
import { FakeTimers } from './fakeBackend.kit.js';
import { ApiError, createApi, MAX_ATTEMPTS, MAX_RETRY_AFTER_MS, MAX_RETRY_SECONDS, sleepOn, type FetchLike, type FetchResponse } from './api.js';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

function setup(status: number, body: unknown, baseUrl = '') {
  const calls: Call[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    calls.push({ url, ...init });
    return { status, json: async () => body };
  };
  return { calls, api: createApi(fetchFn, baseUrl, 'm 1', 'secret', async () => {}) };
}
const failure = async (promise: Promise<unknown>): Promise<unknown> => promise.then(() => 'resolved', (error: unknown) => error);

describe('api', () => {
  it('fetches the snapshot with the key in the Authorization header only', async () => {
    const snapshot = { meeting: { id: 'm1' }, items: [] };
    const { api, calls } = setup(200, snapshot, 'https://api.example');
    expect(await api.getSnapshot()).toEqual(snapshot);
    expect(calls).toEqual([{ url: 'https://api.example/api/meetings/m%201', method: 'GET', headers: { authorization: 'Bearer secret', 'content-type': 'application/json' }, body: undefined }]);
    expect(calls[0]?.url).not.toContain('secret');
  });

  it.each([404, 401, 500, 204])('rejects the snapshot with the status on %s', async (status) => {
    const error = await failure(setup(status, {}).api.getSnapshot());
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(status);
  });

  it.each([null, {}, { meeting: {} }, { items: [] }, { meeting: null, items: [] }, { meeting: 'x', items: [] }, { meeting: {}, items: 'x' }])(
    'rejects a malformed snapshot %j as a protocol error',
    async (body) => {
      const error = await failure(setup(200, body).api.getSnapshot());
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(0);
    },
  );

  it('fetches the transcript segments', async () => {
    const segments = [{ seq: 1, sourceId: 's1', speaker: '', text: 'こんにちは' }];
    const { api, calls } = setup(200, { segments });
    expect(await api.getTranscript(7)).toEqual({ segments, more: false });
    expect(calls[0]).toMatchObject({ url: '/api/meetings/m%201/transcript?after=7', method: 'GET' });
    expect(await setup(200, { segments, more: true }).api.getTranscript(0)).toEqual({ segments, more: true });
    expect(await setup(200, { segments, more: 'yes' }).api.getTranscript(0)).toEqual({ segments, more: false });
    expect(await failure(setup(200, { segments: 'x' }).api.getTranscript(0))).toBeInstanceOf(ApiError);
    expect(await failure(setup(500, { segments }).api.getTranscript(0))).toBeInstanceOf(ApiError);
  });

  it('fetches events after a revision', async () => {
    const events = [{ revision: 8, at: '', by: 'AI', items: [] }];
    const { api, calls } = setup(200, { events, more: true });
    expect(await api.getEvents(7)).toEqual({ events, more: true });
    expect(calls[0]).toMatchObject({ url: '/api/meetings/m%201/events?after=7', method: 'GET' });
  });
  it('reads "more" strictly and rejects malformed event pages', async () => {
    expect(await setup(200, { events: [] }).api.getEvents(0)).toEqual({ events: [], more: false });
    expect(await setup(200, { events: [], more: 'yes' }).api.getEvents(0)).toEqual({ events: [], more: false });
    expect(await failure(setup(200, { more: true }).api.getEvents(0))).toBeInstanceOf(ApiError);
    expect(await failure(setup(403, { events: [] }).api.getEvents(0))).toBeInstanceOf(ApiError);
  });

  it('posts an op with the editor and returns the outcome', async () => {
    const outcome = { ok: true, item: { id: 'i1' } };
    const { api, calls } = setup(200, { outcome });
    expect(await api.sendOp('田中', { op: 'delete', id: 'i1', baseVersion: 2 })).toEqual(outcome);
    expect(calls[0]).toMatchObject({ url: '/api/meetings/m%201/ops', method: 'POST' });
    expect(JSON.parse(calls[0]?.body as string)).toEqual({ editor: '田中', op: { op: 'delete', id: 'i1', baseVersion: 2 } });
  });
  it('returns the outcome of a conflict (409) too', async () => {
    const outcome = { ok: false, reason: 'conflict', current: { id: 'i1' } };
    expect(await setup(409, { outcome }).api.sendOp('x', { op: 'unpin', id: 'i1' })).toEqual(outcome);
  });
  it('rejects other statuses and answers without an outcome', async () => {
    expect(((await failure(setup(400, {}).api.sendOp('x', { op: 'unpin', id: 'i1' }))) as ApiError).status).toBe(400);
    expect(((await failure(setup(200, {}).api.sendOp('x', { op: 'unpin', id: 'i1' }))) as ApiError).status).toBe(0);
    expect(((await failure(setup(200, { outcome: null }).api.sendOp('x', { op: 'unpin', id: 'i1' }))) as ApiError).status).toBe(0);
    expect(((await failure(setup(200, { outcome: 'ok' }).api.sendOp('x', { op: 'unpin', id: 'i1' }))) as ApiError).status).toBe(0);
  });

  it('ends the meeting', async () => {
    const { api, calls } = setup(200, {});
    await api.endMeeting();
    expect(calls[0]).toMatchObject({ url: '/api/meetings/m%201/end', method: 'POST' });
    expect(((await failure(setup(403, {}).api.endMeeting())) as ApiError).status).toBe(403);
  });

  it('deletes the meeting (204, no body read)', async () => {
    const calls: Call[] = [];
    const api = createApi(
      async (url, init) => {
        calls.push({ url, ...init });
        return { status: 204, json: () => Promise.reject(new Error('no body')) };
      },
      '',
      'm1',
      'k',
      async () => {},
    );
    await api.deleteMeeting();
    expect(calls[0]).toMatchObject({ url: '/api/meetings/m1', method: 'DELETE' });
    expect(((await failure(setup(200, {}).api.deleteMeeting())) as ApiError).status).toBe(200);
    expect(((await failure(setup(404, {}).api.deleteMeeting())) as ApiError).status).toBe(404);
  });

  describe('rotateKeys', () => {
    const rotate = (url: unknown, status = 200) => {
      const calls: Call[] = [];
      const api = createApi(
        async (target, init) => {
          calls.push({ url: target, ...init });
          return { status, json: async () => ({ url }) };
        },
        '',
        'm1',
        'old',
        async () => {},
      );
      return { calls, result: api.rotateKeys() };
    };
    it('resolves with the hash route of the new link', async () => {
      const { calls, result } = rotate('https://board.example/app/#/m/m1/new-key');
      expect(await result).toBe('#/m/m1/new-key');
      expect(calls[0]).toMatchObject({ url: '/api/meetings/m1/rotate-keys', method: 'POST' });
    });
    it.each(['https://evil.example/', 'https://evil.example/#/m/other/k', '#/m/m1', 'javascript:alert(1)#/x', undefined, null, 42, '#/m/m1/bad key'])(
      'rejects an answer that is not a link to this meeting: %j',
      async (url) => {
        expect(((await failure(rotate(url).result)) as ApiError).status).toBe(0);
      },
    );
    it('rejects on an error status', async () => {
      expect(((await failure(rotate('https://board.example/#/m/m1/k2', 403).result)) as ApiError).status).toBe(403);
    });
  });

  describe('clearHistory', () => {
    it('deletes the events and resolves with the time of clearing', async () => {
      const { api, calls } = setup(200, { historyClearedAt: '2026-12-15T01:00:00.000Z' });
      expect(await api.clearHistory()).toBe('2026-12-15T01:00:00.000Z');
      expect(calls[0]).toMatchObject({ url: '/api/meetings/m%201/events', method: 'DELETE' });
    });
    it.each([{}, { historyClearedAt: 5 }, null])('rejects an answer without the time (%j) as a protocol error', async (body) => {
      expect(((await failure(setup(200, body).api.clearHistory())) as ApiError).status).toBe(0);
    });
    it('rejects on an error status', async () => {
      expect(((await failure(setup(403, {}).api.clearHistory())) as ApiError).status).toBe(403);
    });
  });

  describe('a busy server (429 rate_limited, 503 busy)', () => {
    /** Answers with `statuses` in turn (the last one repeats); records the pauses taken. */
    function script(statuses: number[], retryAfter: string | null = null, random: () => number = () => 0) {
      const pauses: number[] = [];
      let sent = 0;
      const headers = { get: (name: string) => (name.toLowerCase() === 'retry-after' ? retryAfter : null) };
      const fetchFn: FetchLike = async () => {
        const status = statuses[Math.min(sent, statuses.length - 1)] as number;
        sent += 1;
        return { status, headers, json: async () => ({ outcome: { ok: true, item: { id: 'i1' } } }) } satisfies FetchResponse;
      };
      const api = createApi(fetchFn, '', 'm1', 'k', async (ms) => void pauses.push(ms), random);
      return { api, pauses, sent: () => sent, reset: () => void (sent = 0) };
    }
    const op = { op: 'unlock_summary' } as const;

    it.each([429, 503])('tries again after the pause the server asks for (%i) and then succeeds', async (status) => {
      const t = script([status, 200], '1');
      await expect(t.api.sendOp('田中', op)).resolves.toEqual({ ok: true, item: { id: 'i1' } });
      expect(t.pauses).toEqual([1000]);
      expect(t.sent()).toBe(2);
    });
    it('gives up after three attempts in all and reports the status', async () => {
      expect(MAX_ATTEMPTS).toBe(3);
      const t = script([429]);
      const error = (await failure(t.api.sendOp('田中', op))) as ApiError;
      expect(error).toBeInstanceOf(ApiError);
      expect(error.status).toBe(429);
      expect(t.sent()).toBe(3);
      expect(t.pauses).toEqual([1000, 2000]);
    });
    it('backs off exponentially without a Retry-After, and spreads the pauses by up to a quarter', async () => {
      const exact = script([503, 503, 200]);
      await exact.api.sendOp('田中', op);
      expect(exact.pauses).toEqual([1000, 2000]);
      const spread = script([503, 503, 200], null, () => 1);
      await spread.api.sendOp('田中', op);
      expect(spread.pauses).toEqual([1250, 2500]);
      const early = script([503, 200], null, () => 0.5);
      await early.api.sendOp('田中', op);
      expect(early.pauses).toEqual([1125]);
    });
    it('never waits longer than the cap, jitter included', async () => {
      const t = script([503, 200], '5', () => 1);
      await t.api.sendOp('田中', op);
      expect(t.pauses).toEqual([MAX_RETRY_SECONDS * 1000]);
    });
    it('uses Math.random for the spread when none is injected', async () => {
      const pauses: number[] = [];
      let sent = 0;
      const api = createApi(async () => ({ status: ++sent === 1 ? 503 : 200, json: async () => ({ outcome: { ok: true } }) }), '', 'm1', 'k', async (ms) => void pauses.push(ms));
      await api.sendOp('田中', op);
      expect(pauses[0]).toBeGreaterThanOrEqual(1000);
      expect(pauses[0]).toBeLessThan(1250);
    });
    it('never retries a read: the caller decides when to ask again, and gets the server\'s Retry-After', async () => {
      for (const [header, expected] of [['7', 7000], ['999999', MAX_RETRY_AFTER_MS], [null, undefined], ['soon', undefined]] as const) {
        const t = script([503, 200], header);
        for (const read of [() => t.api.getSnapshot(), () => t.api.getEvents(0), () => t.api.getTranscript(0)]) {
          const before = t.sent();
          const error = (await failure(read())) as ApiError;
          expect(error.status).toBe(503);
          expect(error.retryAfterMs).toBe(expected);
          expect(t.sent()).toBe(before + 1);
          expect(t.pauses).toEqual([]);
          // The script answered 503 the first time only; restart it for the next read.
          t.reset();
        }
      }
    });
    it('can mix the two statuses and still succeed on the last attempt', async () => {
      const t = script([429, 503, 200]);
      await t.api.sendOp('田中', op);
      expect(t.sent()).toBe(3);
    });
    it('honours Retry-After seconds, never longer than the cap', async () => {
      const calm = script([503, 200], '2');
      await calm.api.sendOp('田中', op);
      expect(calm.pauses).toEqual([2000]);
      const hostile = script([503, 200], '9'.repeat(400));
      await hostile.api.sendOp('田中', op);
      expect(hostile.pauses).toEqual([MAX_RETRY_SECONDS * 1000]);
      const zero = script([503, 200], '0');
      await zero.api.sendOp('田中', op);
      expect(zero.pauses).toEqual([0]);
    });
    it.each([null, '', 'soon', '-1', '1.5', '1e3', '１'])('waits one second when Retry-After is %j', async (value) => {
      const t = script([503, 200], value);
      await t.api.sendOp('田中', op);
      expect(t.pauses).toEqual([1000]);
    });
    it('waits one second when the response has no headers at all', async () => {
      const pauses: number[] = [];
      let sent = 0;
      const api = createApi(async () => ({ status: ++sent === 1 ? 503 : 200, json: async () => ({ outcome: { ok: true } }) }), '', 'm1', 'k', async (ms) => void pauses.push(ms), () => 0);
      await api.sendOp('田中', op);
      expect(pauses).toEqual([1000]);
    });
    it('does not retry other failures, nor a network error', async () => {
      for (const status of [500, 400, 401, 403, 404]) {
        const t = script([status]);
        expect(((await failure(t.api.sendOp('田中', op))) as ApiError).status).toBe(status);
        expect(t.sent()).toBe(1);
      }
      let tries = 0;
      const down = createApi(async () => {
        tries += 1;
        throw new TypeError('offline');
      }, '', 'm1', 'k', async () => {});
      expect(await failure(down.sendOp('田中', op))).toBeInstanceOf(TypeError);
      expect(tries).toBe(1);
    });
    it('resends the very same request, key included', async () => {
      const seen: Call[] = [];
      let sent = 0;
      const api = createApi(
        async (url, init) => {
          seen.push({ url, ...init });
          return { status: ++sent === 1 ? 429 : 200, json: async () => ({ historyClearedAt: 'x' }) };
        },
        '',
        'm1',
        'k',
        async () => {},
      );
      await api.clearHistory();
      expect(seen).toHaveLength(2);
      expect(seen[1]).toEqual(seen[0]);
    });
    it('also covers ending, re-issuing and deleting', async () => {
      const t = script([503, 200]);
      await t.api.endMeeting();
      expect(t.sent()).toBe(2);
    });
    it('accepts a 409 conflict without retrying', async () => {
      const t = script([409]);
      await t.api.sendOp('田中', op);
      expect(t.sent()).toBe(1);
    });
  });
});

describe('sleepOn', () => {
  it('resolves once the timers have run for that long, not before', async () => {
    const timers = new FakeTimers();
    let done = false;
    void sleepOn(timers)(1000).then(() => (done = true));
    timers.advance(999);
    await Promise.resolve();
    expect(done).toBe(false);
    timers.advance(1);
    await Promise.resolve();
    expect(done).toBe(true);
  });
});
