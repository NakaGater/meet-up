import { describe, expect, it } from 'vitest';
import { ApiError, createApi, type FetchLike } from './api.js';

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
  return { calls, api: createApi(fetchFn, baseUrl, 'm 1', 'secret') };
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
});
