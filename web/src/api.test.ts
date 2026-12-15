import { describe, expect, it } from 'vitest';
import { ApiError, createApi, type FetchLike } from './api.js';
import { makeItem, makeSnapshot } from './harness.test.kit.js';

function fakeFetch(status: number, body: unknown) {
  const calls: Array<{ url: string; init: Parameters<FetchLike>[1] }> = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return { status, json: async () => body };
  };
  return { calls, fetch };
}

describe('api', () => {
  it('fetches the snapshot of the meeting with the key as bearer token', async () => {
    const snapshot = makeSnapshot([makeItem({ id: 'i1' })]);
    const { calls, fetch } = fakeFetch(200, snapshot);
    const api = createApi(fetch, 'https://api.example', 'm 1', 'k1');

    expect(await api.getSnapshot()).toEqual(snapshot);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://api.example/api/meetings/m%201');
    expect(calls[0]?.init.method).toBe('GET');
    expect(calls[0]?.init.headers.authorization).toBe('Bearer k1');
    expect(calls[0]?.init.body).toBeUndefined();
  });

  it('rejects with the HTTP status when the snapshot is not available', async () => {
    const api = createApi(fakeFetch(404, {}).fetch, '', 'm1', 'bad');
    const error = await api.getSnapshot().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(404);
  });

  it('treats a 409 on the snapshot as an error', async () => {
    const api = createApi(fakeFetch(409, {}).fetch, '', 'm1', 'k1');
    await expect(api.getSnapshot()).rejects.toBeInstanceOf(ApiError);
  });

  it('fetches the transcript segments', async () => {
    const segments = [{ seq: 1, sourceId: 's1', speaker: '佐藤', text: 'こんにちは' }];
    const { calls, fetch } = fakeFetch(200, { segments });
    expect(await createApi(fetch, '', 'm1', 'k1').getTranscript()).toEqual(segments);
    expect(calls[0]?.url).toBe('/api/meetings/m1/transcript');
    expect(calls[0]?.init.method).toBe('GET');
  });

  it('rejects when the transcript is not available', async () => {
    await expect(createApi(fakeFetch(403, {}).fetch, '', 'm1', 'k1').getTranscript()).rejects.toBeInstanceOf(ApiError);
  });

  it('posts an op as JSON with the editor name and returns the outcome', async () => {
    const outcome = { ok: true, item: makeItem({ id: 'i1', version: 2 }) };
    const { calls, fetch } = fakeFetch(200, { outcome });
    const op = { op: 'update', id: 'i1', baseVersion: 1, fields: { text: '新' } } as const;

    expect(await createApi(fetch, '', 'm1', 'k1').sendOp('田中', op)).toEqual(outcome);
    expect(calls[0]?.url).toBe('/api/meetings/m1/ops');
    expect(calls[0]?.init.method).toBe('POST');
    expect(calls[0]?.init.headers).toEqual({ authorization: 'Bearer k1', 'content-type': 'application/json' });
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({ editor: '田中', op });
  });

  it('returns the conflict outcome of a 409', async () => {
    const outcome = { ok: false, reason: 'conflict', current: makeItem({ id: 'i1', version: 3 }) };
    const api = createApi(fakeFetch(409, { outcome }).fetch, '', 'm1', 'k1');
    expect(await api.sendOp('田中', { op: 'delete', id: 'i1', baseVersion: 1 })).toEqual(outcome);
  });

  it('asks the server to end the meeting, with the key as bearer token', async () => {
    const { calls, fetch } = fakeFetch(200, { ok: true });
    expect(await createApi(fetch, 'https://api.example', 'm1', 'k1').endMeeting()).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://api.example/api/meetings/m1/end');
    expect(calls[0]?.init.method).toBe('POST');
    expect(calls[0]?.init.headers.authorization).toBe('Bearer k1');
  });

  it.each([403, 404, 409, 500])('rejects when the server refuses to end the meeting (%i)', async (status) => {
    const error = await createApi(fakeFetch(status, {}).fetch, '', 'm1', 'view-key').endMeeting().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(status);
  });

  it('rejects an op the server refuses', async () => {
    const api = createApi(fakeFetch(403, { error: 'forbidden' }).fetch, '', 'm1', 'k1');
    const error = await api.sendOp('田中', { op: 'unlock_summary' }).catch((e: unknown) => e);
    expect((error as ApiError).status).toBe(403);
  });
});
