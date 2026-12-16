import { describe, expect, it } from 'vitest';
import {
  FORBIDDEN_REQUEST,
  FOREIGN_SENDER,
  NOT_CONFIGURED,
  UNSAFE_BASE,
  apiUrl,
  bearerFor,
  createApi,
  createRelay,
  type ApiResponse,
  type Meeting,
} from './api.js';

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
const OWN_ID = 'this-extension-id';
const self = { id: OWN_ID };
const settings = { apiBase: 'https://board.test', pushToken: 'push-token' };
const created = { meetingId: 'm1', url: 'https://board.test/#/m/m1/meeting-key' };
const meeting: Meeting = { ...created, key: 'meeting-key' };

/** Client wired to the relay exactly as content script + background do, over a fake fetch. */
function wired(respond: (call: Call) => Response | Promise<Response>, config = settings) {
  const { calls, fetchFn } = fakeFetch(respond);
  const relay = createRelay(fetchFn, async () => config, OWN_ID);
  return { calls, relay, api: createApi((request) => relay(request, self)) };
}

describe('push API client over the relay', () => {
  it('creates a push meeting with the push token and derives the meeting key from the board link', async () => {
    const { api, calls } = wired(() => json(201, created));
    await expect(api.createMeeting('Weekly')).resolves.toEqual(meeting);
    expect(calls).toEqual([
      {
        url: 'https://board.test/api/meetings',
        method: 'POST',
        headers: { authorization: 'Bearer push-token', 'content-type': 'application/json' },
        body: { title: 'Weekly' },
      },
    ]);
  });

  it('pushes segments with the meeting key', async () => {
    const { api, calls } = wired(() => json(200, { accepted: 1 }));
    const segments = [{ sourceId: 's1', speaker: 'A', text: 'hello' }];
    await expect(api.pushSegments(meeting, segments)).resolves.toBeUndefined();
    expect(calls).toEqual([
      {
        url: 'https://board.test/api/meetings/m1/segments',
        method: 'POST',
        headers: { authorization: 'Bearer meeting-key', 'content-type': 'application/json' },
        body: { segments },
      },
    ]);
  });

  it('ends the meeting with the meeting key, tolerating a non-JSON response body', async () => {
    const { api, calls } = wired(() => new Response('', { status: 200 }));
    await expect(api.endMeeting(meeting)).resolves.toBeUndefined();
    expect(calls).toEqual([
      {
        url: 'https://board.test/api/meetings/m1/end',
        method: 'POST',
        headers: { authorization: 'Bearer meeting-key', 'content-type': 'application/json' },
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
    ['the board link is missing', json(201, { ...created, url: 7 })],
  ])('rejects a create response when %s', async (_case, response) => {
    const { api } = wired(() => response);
    await expect(api.createMeeting('t')).rejects.toThrow(new Error('create meeting failed: unexpected response'));
  });

  it.each([
    { apiBase: '', pushToken: 'k' },
    { apiBase: 'https://board.test', pushToken: '' },
  ])('does not send anything while unconfigured (%j)', async (config) => {
    const { api, calls } = wired(() => json(201, created), config);
    await expect(api.createMeeting('t')).rejects.toThrow(new Error(`create meeting failed: ${NOT_CONFIGURED}`));
    expect(NOT_CONFIGURED).toContain('extension options');
    expect(calls).toEqual([]);
  });
});

describe('createRelay', () => {
  const create = { path: '/api/meetings', body: { title: 't' } };

  it('returns status, parsed body and no error for any HTTP response', async () => {
    const { relay } = wired(() => json(418, { teapot: true }));
    await expect(relay(create, self)).resolves.toEqual<ApiResponse>({ status: 418, body: { teapot: true }, error: '' });
  });

  it('reports a null body when the response is not JSON', async () => {
    const { relay } = wired(() => new Response('plain', { status: 200 }));
    await expect(relay(create, self)).resolves.toEqual<ApiResponse>({ status: 200, body: null, error: '' });
  });

  it('reports status 0 with the reason when settings cannot be loaded or fetch fails', async () => {
    const { fetchFn } = fakeFetch(() => Promise.reject(new Error('offline')));
    await expect(createRelay(fetchFn, async () => settings, OWN_ID)(create, self)).resolves.toEqual<ApiResponse>({
      status: 0,
      body: null,
      error: 'Error: offline',
    });
    const broken = createRelay(fetchFn, () => Promise.reject(new Error('storage gone')), OWN_ID);
    await expect(broken(create, self)).resolves.toEqual<ApiResponse>({ status: 0, body: null, error: 'Error: storage gone' });
  });
});

describe('createRelay: what it refuses (SEC-4)', () => {
  const create = { path: '/api/meetings', body: { title: 't' } };
  const refusal = (error: string): ApiResponse => ({ status: 0, body: null, error });

  it.each([
    ['another extension', { id: 'another-extension-id' }],
    ['a sender without an id (a web page)', {}],
    ['no sender', undefined],
  ])('serves nothing to %s, and does not even read the settings', async (_who, sender) => {
    const { calls, fetchFn } = fakeFetch(() => json(201, created));
    let settingsRead = 0;
    const relay = createRelay(
      fetchFn,
      async () => {
        settingsRead++;
        return settings;
      },
      OWN_ID,
    );
    await expect(relay(create, sender)).resolves.toEqual(refusal(FOREIGN_SENDER));
    expect(calls).toEqual([]);
    expect(settingsRead).toBe(0);
  });

  it.each([
    '/api/admin/push-tokens',
    '/api/admin/setup',
    '/api/meetings/m1',
    '/api/meetings/m1/ops',
    '/api/meetings/m1/rotate-keys',
    '/api/meetings/m1/segments/x',
    '/x/api/meetings/m1/segments',
    '/api/meetings/m1/segments?x=1',
    '/api/meetings/../admin/segments',
    '/api/meetings/a%2Fb/end',
    '/api/meetings//end',
    `/api/meetings/${'x'.repeat(65)}/end`,
    '/api/meetings/',
    '/api/meetings?x=1',
    'api/meetings',
    '//evil.example/api/meetings',
    'https://evil.example/api/meetings',
    '',
  ])('refuses to relay %j even with a meeting key', async (path) => {
    const { relay, calls } = wired(() => json(200, {}));
    await expect(relay({ path, token: 'meeting-key', body: {} }, self)).resolves.toEqual(refusal(FORBIDDEN_REQUEST));
    expect(calls).toEqual([]);
  });

  it.each([undefined, null, 'string', 5, {}, { path: 7 }, { path: ['/api/meetings'] }])('refuses the malformed message %j', async (message) => {
    const { relay, calls } = wired(() => json(200, {}));
    await expect(relay(message, self)).resolves.toEqual(refusal(FORBIDDEN_REQUEST));
    expect(calls).toEqual([]);
  });

  it.each([undefined, '', 5, 'has space', 'a/b', 'x'.repeat(201)])(
    'refuses a per-meeting call with the token %j: the push token is never sent in its place',
    async (token) => {
      const { relay, calls } = wired(() => json(200, {}));
      await expect(relay({ path: '/api/meetings/m1/segments', token, body: {} }, self)).resolves.toEqual(refusal(FORBIDDEN_REQUEST));
      await expect(relay({ path: '/api/meetings/m1/end', token, body: {} }, self)).resolves.toEqual(refusal(FORBIDDEN_REQUEST));
      expect(calls).toEqual([]);
    },
  );

  it('refuses a path that is not a string even if it would read like an allowed one', async () => {
    const { relay, calls } = wired(() => json(200, {}));
    const message = { path: ['/api/meetings/m1/end'], token: 'meeting-key', body: {} };
    await expect(relay(message, self)).resolves.toEqual(refusal(FORBIDDEN_REQUEST));
    expect(calls).toEqual([]);
  });

  it('says why it refused', () => {
    for (const reason of [FOREIGN_SENDER, FORBIDDEN_REQUEST, UNSAFE_BASE]) expect(reason).toMatch(/^refused: \S/);
  });

  it('creates meetings with the push token only, whatever token the message carries', async () => {
    const { relay, calls } = wired(() => json(201, created));
    await relay({ path: '/api/meetings', token: 'something-else', body: {} }, self);
    expect(calls.map((call) => call.headers)).toEqual([{ authorization: 'Bearer push-token', 'content-type': 'application/json' }]);
  });

  it('accepts meeting ids and keys of every allowed character and length', async () => {
    const { relay, calls } = wired(() => json(200, {}));
    const longId = `Az09_-${'i'.repeat(58)}`;
    const longKey = `Az09_-${'k'.repeat(194)}`;
    await relay({ path: `/api/meetings/${longId}/segments`, token: longKey, body: {} }, self);
    await relay({ path: '/api/meetings/a/end', token: 'k', body: {} }, self);
    expect(calls.map((call) => call.url)).toEqual([`https://board.test/api/meetings/${longId}/segments`, 'https://board.test/api/meetings/a/end']);
    expect(calls[0]?.headers).toEqual({ authorization: `Bearer ${longKey}`, 'content-type': 'application/json' });
  });

  it('refuses to send the push token to a board URL that is not https', async () => {
    const { relay, calls } = wired(() => json(201, created), { apiBase: 'http://board.example.com', pushToken: 'push-token' });
    await expect(relay(create, self)).resolves.toEqual(refusal(UNSAFE_BASE));
    expect(calls).toEqual([]);
  });

  it('stays on the configured origin even when the board URL carries a path', async () => {
    const { relay, calls } = wired(() => json(201, created), { apiBase: 'https://board.test/some/path', pushToken: 'push-token' });
    await relay(create, self);
    expect(calls.map((call) => call.url)).toEqual(['https://board.test/api/meetings']);
  });
});

describe('bearerFor', () => {
  it('gives the push token to "create meeting" and the meeting key to the per-meeting calls', () => {
    expect(bearerFor({ path: '/api/meetings' }, 'pt')).toBe('pt');
    expect(bearerFor({ path: '/api/meetings/m1/segments', token: 'k' }, 'pt')).toBe('k');
    expect(bearerFor({ path: '/api/meetings/m1/end', token: 'k' }, 'pt')).toBe('k');
  });

  it('gives nothing to anything else', () => {
    expect(bearerFor({ path: '/api/meetings/m1/other', token: 'k' }, 'pt')).toBeUndefined();
    expect(bearerFor({ path: '/api/meetings/m1/end' }, 'pt')).toBeUndefined();
    expect(bearerFor({}, 'pt')).toBeUndefined();
  });
});

describe('apiUrl', () => {
  it('resolves a path on the board origin', () => {
    expect(apiUrl('https://board.test', '/api/meetings')?.href).toBe('https://board.test/api/meetings');
    expect(apiUrl('http://localhost:8787', '/api/meetings/m1/end')?.href).toBe('http://localhost:8787/api/meetings/m1/end');
  });

  it.each(['//evil.example/api/meetings', 'https://evil.example/api/meetings', '\\\\evil.example/api', 'https://board.test:444/api'])(
    'refuses %j: the result would leave the board origin',
    (path) => {
      expect(apiUrl('https://board.test', path)).toBeUndefined();
    },
  );

  it('refuses a base the token must not be sent to', () => {
    expect(apiUrl('http://board.example.com', '/api/meetings')).toBeUndefined();
    expect(apiUrl('', '/api/meetings')).toBeUndefined();
  });
});
