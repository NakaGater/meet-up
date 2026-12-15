import { describe, expect, it } from 'vitest';
import { createApi, createRelay, NOT_CONFIGURED, type ApiResponse, type Meeting } from './api.js';

interface Call {
  url: string;
  method: string | undefined;
  headers: unknown;
  body: unknown;
}

function fakeFetch(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), method: init?.method, headers: init?.headers, body: JSON.parse(String(init?.body)) };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { calls, fetchFn };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const settings = { apiBase: 'https://api.test', adminKey: 'admin-key' };
const created = { meetingId: 'm1', editUrl: 'https://board.test/#/m/m1/edit-key', viewUrl: 'https://board.test/#/m/m1/view-key' };
const meeting: Meeting = { ...created, editKey: 'edit-key' };

/** Client wired to the relay exactly as content script + background do, over a fake fetch. */
function wired(respond: (call: Call) => Response | Promise<Response>, config = settings) {
  const { calls, fetchFn } = fakeFetch(respond);
  return { calls, api: createApi(createRelay(fetchFn, async () => config)) };
}

describe('push API client over the relay', () => {
  it('creates a push meeting with the admin key and derives the edit key from the edit URL', async () => {
    const { api, calls } = wired(() => json(201, created));
    await expect(api.createMeeting('Weekly')).resolves.toEqual(meeting);
    expect(calls).toEqual([
      {
        url: 'https://api.test/api/meetings',
        method: 'POST',
        headers: { authorization: 'Bearer admin-key', 'content-type': 'application/json' },
        body: { title: 'Weekly' },
      },
    ]);
  });

  it('pushes segments with the edit key', async () => {
    const { api, calls } = wired(() => json(200, { accepted: 1 }));
    const segments = [{ sourceId: 's1', speaker: 'A', text: 'hello' }];
    await expect(api.pushSegments(meeting, segments)).resolves.toBeUndefined();
    expect(calls).toEqual([
      {
        url: 'https://api.test/api/meetings/m1/segments',
        method: 'POST',
        headers: { authorization: 'Bearer edit-key', 'content-type': 'application/json' },
        body: { segments },
      },
    ]);
  });

  it('ends the meeting with the edit key, tolerating a non-JSON response body', async () => {
    const { api, calls } = wired(() => new Response('', { status: 200 }));
    await expect(api.endMeeting(meeting)).resolves.toBeUndefined();
    expect(calls).toEqual([
      {
        url: 'https://api.test/api/meetings/m1/end',
        method: 'POST',
        headers: { authorization: 'Bearer edit-key', 'content-type': 'application/json' },
        body: {},
      },
    ]);
  });

  it('rejects with the HTTP status when the backend refuses', async () => {
    const { api } = wired(() => json(403, { error: 'nope' }));
    await expect(api.createMeeting('t')).rejects.toThrow(new Error('create meeting failed: HTTP 403'));
    await expect(api.pushSegments(meeting, [])).rejects.toThrow(new Error('push segments failed: HTTP 403'));
    await expect(api.endMeeting(meeting)).rejects.toThrow(new Error('end meeting failed: HTTP 403'));
  });

  it('treats 200 on create (and 201 elsewhere) as failure: only the documented status confirms a call', async () => {
    await expect(wired(() => json(200, created)).api.createMeeting('t')).rejects.toThrow('create meeting failed: HTTP 200');
    await expect(wired(() => json(201, {})).api.pushSegments(meeting, [])).rejects.toThrow('push segments failed: HTTP 201');
    await expect(wired(() => json(201, {})).api.endMeeting(meeting)).rejects.toThrow('end meeting failed: HTTP 201');
  });

  it('rejects with the network error when the request cannot be sent', async () => {
    const { api } = wired(() => {
      throw new TypeError('Failed to fetch');
    });
    await expect(api.pushSegments(meeting, [])).rejects.toThrow(new Error('push segments failed: TypeError: Failed to fetch'));
  });

  it.each([
    ['the body is not JSON', new Response('<html>', { status: 201 })],
    ['meetingId is missing', json(201, { ...created, meetingId: undefined })],
    ['editUrl is missing', json(201, { ...created, editUrl: 7 })],
    ['viewUrl is missing', json(201, { ...created, viewUrl: null })],
  ])('rejects a create response when %s', async (_case, response) => {
    const { api } = wired(() => response);
    await expect(api.createMeeting('t')).rejects.toThrow(new Error('create meeting failed: unexpected response'));
  });

  it.each([
    { apiBase: '', adminKey: 'k' },
    { apiBase: 'https://api.test', adminKey: '' },
  ])('does not send anything while unconfigured (%j)', async (config) => {
    const { api, calls } = wired(() => json(201, created), config);
    await expect(api.createMeeting('t')).rejects.toThrow(new Error(`create meeting failed: ${NOT_CONFIGURED}`));
    expect(NOT_CONFIGURED).toContain('extension options');
    expect(calls).toEqual([]);
  });
});

describe('createRelay', () => {
  it('returns status, parsed body and no error for any HTTP response', async () => {
    const { fetchFn } = fakeFetch(() => json(418, { teapot: true }));
    const relay = createRelay(fetchFn, async () => settings);
    await expect(relay({ path: '/x', body: {} })).resolves.toEqual<ApiResponse>({ status: 418, body: { teapot: true }, error: '' });
  });

  it('reports a null body when the response is not JSON', async () => {
    const { fetchFn } = fakeFetch(() => new Response('plain', { status: 200 }));
    const relay = createRelay(fetchFn, async () => settings);
    await expect(relay({ path: '/x', body: {} })).resolves.toEqual<ApiResponse>({ status: 200, body: null, error: '' });
  });

  it('reports status 0 with the reason when settings cannot be loaded or fetch fails', async () => {
    const { fetchFn } = fakeFetch(() => Promise.reject(new Error('offline')));
    await expect(createRelay(fetchFn, async () => settings)({ path: '/x', body: {} })).resolves.toEqual<ApiResponse>({
      status: 0,
      body: null,
      error: 'Error: offline',
    });
    const broken = createRelay(fetchFn, () => Promise.reject(new Error('storage gone')));
    await expect(broken({ path: '/x', body: {} })).resolves.toEqual<ApiResponse>({ status: 0, body: null, error: 'Error: storage gone' });
  });
});
