import { createHmac } from 'node:crypto';
import type { APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { describe, expect, it } from 'vitest';
import { createApp } from '../app/app.js';
import { MAX_BODY_BYTES, defaultConfig } from '../app/config.js';
import type { NotionOAuthClient } from '../core/ports.js';
import { ADMIN_REFUSED, ORIGIN_HEADER, cameThroughCloudFront, loggablePath, lowerCaseHeaders, makeHttpHandler } from './http.js';
import { ADMIN_KEY, ORIGIN_SECRET, PAGE, createWorld, httpEvent, notionMeeting, type World } from '../local/lambda-world.test.helper.js';

/** The HTTP Lambda on the real application and in-memory ports; `call` plays one API Gateway request. */
function setup(overrides: Parameters<typeof createWorld>[0] = {}, originSecret = ORIGIN_SECRET) {
  const w = createWorld(overrides);
  const run = makeHttpHandler(w.appOf, w.log, async () => originSecret);
  const call = async (...args: Parameters<typeof httpEvent>): Promise<APIGatewayProxyStructuredResultV2 & { json: any }> => {
    const result = (await run(httpEvent(...args))) as APIGatewayProxyStructuredResultV2;
    return { ...result, json: result.body ? JSON.parse(result.body) : undefined };
  };
  return { w, run, call };
}

const keyOf = (url: string): string => url.slice(url.lastIndexOf('/') + 1);
const note = (text: string) => ({ op: { op: 'add', kind: 'note', text }, editor: 'Ann' });

/** An admin creates a push meeting through the Lambda. */
async function createMeeting(call: ReturnType<typeof setup>['call'], title = 'Standup') {
  const created = await call('POST', '/api/meetings', { key: ADMIN_KEY, body: JSON.stringify({ title }) });
  expect(created.statusCode).toBe(201);
  return { id: created.json.meetingId as string, key: keyOf(created.json.url), url: created.json.url as string };
}

describe('http handler: origin check (SEC-6)', () => {
  const forbidden = { statusCode: 403, headers: { 'content-type': 'application/json; charset=utf-8' }, body: '{"error":"forbidden"}' };

  it.each([
    ['no header at all', {}],
    ['a wrong secret', { [ORIGIN_HEADER]: `${ORIGIN_SECRET}x` }],
    ['a prefix of the secret', { [ORIGIN_HEADER]: ORIGIN_SECRET.slice(0, -1) }],
    ['an empty header', { [ORIGIN_HEADER]: '' }],
    ['the secret in other headers', { 'x-origin': ORIGIN_SECRET, authorization: `Bearer ${ORIGIN_SECRET}` }],
  ])('answers 403 to a request with %s, before the request is looked at: not even a valid admin request does anything', async (_case, headers) => {
    const { w, call } = setup();
    const result = await call('POST', '/api/meetings', { key: ADMIN_KEY, headers, direct: true, body: '{"title":"sneaky"}' });
    expect({ statusCode: result.statusCode, headers: result.headers, body: result.body }).toEqual(forbidden);
    expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
    expect(w.scheduler.ticks).toEqual([]);
  });

  it('answers 403 to requests without headers, and to anything when no origin secret is configured', async () => {
    const { call } = setup();
    expect((await call('GET', '/api/meetings/m1', { headers: null })).statusCode).toBe(403);
    const unconfigured = setup({}, '');
    expect((await unconfigured.call('GET', '/api/meetings/m1', { headers: { [ORIGIN_HEADER]: '' } })).statusCode).toBe(403);
    expect((await unconfigured.call('GET', '/api/meetings/m1', { direct: true })).statusCode).toBe(403);
  });

  it('refuses before the route is resolved: an unknown path is 403 without the header, 404 with it', async () => {
    const { call } = setup();
    expect((await call('GET', '/nothing/here', { direct: true })).statusCode).toBe(403);
    expect((await call('GET', '/nothing/here')).statusCode).toBe(404);
  });

  it('accepts the origin header in any letter case', async () => {
    const { call } = setup();
    const result = await call('GET', '/api/meetings/m1', { direct: true, headers: { 'X-ORIGIN-VERIFY': ORIGIN_SECRET } });
    expect(result.statusCode).toBe(404);
  });

  it('adds no CORS headers to any answer', async () => {
    const { call } = setup();
    for (const result of [await call('GET', '/api/meetings/m1'), await call('GET', '/api/meetings/m1', { direct: true }), await call('OPTIONS', '/api/meetings')]) {
      expect(Object.keys(result.headers ?? {}).filter((name) => name.toLowerCase().startsWith('access-control'))).toEqual([]);
    }
  });
});

describe('http handler: a meeting from creation to edits', () => {
  it('creates a meeting, serves its snapshot, applies an op and replays it', async () => {
    const { w, call } = setup();
    const created = await call('POST', '/api/meetings', { key: ADMIN_KEY, body: JSON.stringify({ title: '週次定例' }) });
    expect(created.statusCode).toBe(201);
    expect(created.headers).toEqual({
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    const key = keyOf(created.json.url);
    const id = created.json.meetingId as string;
    expect(created.json.url).toBe(`https://board.example/#/m/${id}/${key}`);
    // The meeting's tick chain was started.
    expect(w.scheduler.ticks).toEqual([{ meetingId: id, delaySeconds: 0, seq: 0 }]);

    const snapshot = await call('GET', `/api/meetings/${id}`, { key });
    expect(snapshot.statusCode).toBe(200);
    expect(snapshot.json).toMatchObject({ meeting: { id, title: '週次定例', status: 'live', revision: 0 }, items: [] });

    const applied = await call('POST', `/api/meetings/${id}/ops`, { key, body: JSON.stringify(note('Ask finance')) });
    expect(applied.statusCode).toBe(200);
    expect(applied.json.outcome).toMatchObject({ ok: true, item: { kind: 'note', text: 'Ask finance', version: 1 } });

    const after = await call('GET', `/api/meetings/${id}`, { key });
    expect(after.json.meeting.revision).toBe(1);
    expect(after.json.items).toMatchObject([{ kind: 'note', text: 'Ask finance', origin: 'human' }]);
    const events = await call('GET', `/api/meetings/${id}/events`, { key, query: { after: '0' } });
    expect(events.json).toMatchObject({ events: [{ revision: 1 }], more: false });
  });

  it('serves the transcript pages and ingests segments pushed by the client', async () => {
    const { call } = setup();
    const { id, key } = await createMeeting(call);
    const segments = [
      { sourceId: 's1', speaker: 'Ann', text: 'こんにちは' },
      { sourceId: 's2', speaker: 'Bob', text: 'hello' },
    ];
    expect((await call('POST', `/api/meetings/${id}/segments`, { key, body: JSON.stringify({ segments }) })).json).toEqual({ accepted: 2 });
    const first = await call('GET', `/api/meetings/${id}/transcript`, { key, query: { limit: '1' } });
    expect(first.json).toMatchObject({ segments: [{ seq: 1, speaker: 'Ann', text: 'こんにちは' }], more: true });
    const rest = await call('GET', `/api/meetings/${id}/transcript`, { key, query: { after: '1' } });
    expect(rest.json).toMatchObject({ segments: [{ seq: 2, text: 'hello' }], more: false });
  });

  it('ends a meeting, rotates its key and deletes it', async () => {
    const { w, call } = setup();
    const { id, key } = await createMeeting(call);
    expect((await call('POST', `/api/meetings/${id}/end`, { key })).json).toEqual({ ok: true });
    expect(await w.meetings.getMeeting(id)).toMatchObject({ endRequested: true });

    const rotated = await call('POST', `/api/meetings/${id}/rotate-keys`, { key });
    expect(rotated.statusCode).toBe(200);
    const newKey = keyOf(rotated.json.url);
    expect(newKey).not.toBe(key);
    expect((await call('GET', `/api/meetings/${id}`, { key })).statusCode).toBe(404);
    expect((await call('GET', `/api/meetings/${id}`, { key: newKey })).statusCode).toBe(200);

    const deleted = await call('DELETE', `/api/meetings/${id}`, { key: newKey });
    expect(deleted).toMatchObject({ statusCode: 204, body: '' });
    expect((await call('GET', `/api/meetings/${id}`, { key: newKey })).statusCode).toBe(404);
  });

  it('clears the replay history of a meeting', async () => {
    const { call } = setup();
    const { id, key } = await createMeeting(call);
    await call('POST', `/api/meetings/${id}/ops`, { key, body: JSON.stringify(note('one')) });
    const cleared = await call('DELETE', `/api/meetings/${id}/events`, { key });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json.historyClearedAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect((await call('GET', `/api/meetings/${id}/events`, { key })).json.events).toEqual([]);
  });

  it('answers a preflight request with 204 and allows nothing', async () => {
    const { call } = setup();
    expect(await call('OPTIONS', '/api/meetings/m1/ops')).toMatchObject({ statusCode: 204, headers: {}, body: '' });
  });

  it('passes the query string of the events route to the app and ignores an absent one', async () => {
    const { call } = setup();
    const { id, key } = await createMeeting(call);
    for (const text of ['a', 'b']) await call('POST', `/api/meetings/${id}/ops`, { key, body: JSON.stringify(note(text)) });
    expect((await call('GET', `/api/meetings/${id}/events`, { key, query: { after: '1' } })).json.events).toMatchObject([{ revision: 2 }]);
    expect((await call('GET', `/api/meetings/${id}/events`, { key })).json.events).toMatchObject([{ revision: 1 }, { revision: 2 }]);
  });

  it('reads the bearer key whatever the case of the header name', async () => {
    const { call } = setup();
    const { id, key } = await createMeeting(call);
    expect((await call('GET', `/api/meetings/${id}`, { headers: { AUTHORIZATION: `Bearer ${key}` } })).statusCode).toBe(200);
    expect((await call('GET', `/api/meetings/${id}`, { headers: { authorization: `bearer ${key}` } })).statusCode).toBe(200);
  });
});

describe('http handler: errors reach the client as status codes', () => {
  it('400: a body that is not JSON, not an object, or an op that does not validate', async () => {
    const { call } = setup();
    const { id, key } = await createMeeting(call);
    for (const body of ['not json', '[1]', 'null', '']) {
      expect((await call('POST', `/api/meetings/${id}/ops`, { key, body })).statusCode).toBe(400);
    }
    const bad = await call('POST', `/api/meetings/${id}/ops`, { key, body: JSON.stringify({ op: { op: 'nuke' } }) });
    expect(bad).toMatchObject({ statusCode: 400, json: { error: 'invalid', message: 'invalid op' } });
    expect((await call('GET', `/api/meetings/${id}/events`, { key, query: { after: '-1' } })).statusCode).toBe(400);
    expect((await call('GET', `/api/meetings/${id}/transcript`, { key, query: { limit: '0' } })).statusCode).toBe(400);
  });

  it('400: an op the board refuses as invalid', async () => {
    const { call } = setup();
    const { id, key } = await createMeeting(call);
    const refused = await call('POST', `/api/meetings/${id}/ops`, { key, body: JSON.stringify({ op: { op: 'add', kind: 'option', text: 'no parent' } }) });
    expect(refused.statusCode).toBe(400);
    expect(refused.json.outcome).toMatchObject({ ok: false, reason: 'invalid' });
  });

  it('401: creating a meeting needs the admin key or a push token', async () => {
    const { call } = setup();
    for (const key of [undefined, 'nope']) {
      const result = await call('POST', '/api/meetings', { key, body: '{"title":"x"}' });
      expect(result).toMatchObject({ statusCode: 401, json: { error: 'unauthorized', message: 'unauthorized' } });
    }
  });

  it('404: a missing key, a wrong key or the key of another meeting is indistinguishable from an unknown meeting', async () => {
    const { call } = setup();
    const a = await createMeeting(call, 'A');
    const b = await createMeeting(call, 'B');
    const unknown = await call('GET', '/api/meetings/unknown', { key: b.key });
    expect(unknown.statusCode).toBe(404);
    for (const key of [undefined, 'nope', b.key]) {
      const result = await call('GET', `/api/meetings/${a.id}`, { key });
      expect(result.statusCode).toBe(404);
      expect(result.body).toBe(unknown.body);
    }
  });

  it('403: a push token may not create a meeting for a Notion page', async () => {
    const { call } = setup();
    const token = (await call('POST', '/api/admin/push-tokens', { key: ADMIN_KEY, body: '{"label":"extension"}' })).json.token as string;
    const refused = await call('POST', '/api/meetings', { key: token, body: JSON.stringify({ notionPage: PAGE }) });
    expect(refused.statusCode).toBe(403);
    expect((await call('POST', '/api/meetings', { key: token, body: '{"title":"from the extension"}' })).statusCode).toBe(201);
  });

  it('404: unknown meeting, unknown route, and a known route with the wrong method', async () => {
    const { call } = setup();
    expect((await call('GET', '/api/meetings/unknown', { key: ADMIN_KEY })).statusCode).toBe(404);
    expect((await call('GET', '/nope')).statusCode).toBe(404);
    expect((await call('PUT', '/api/meetings/m1')).statusCode).toBe(404);
    expect((await call('GET', '/api/meetings/a/b/c')).statusCode).toBe(404);
  });

  it('409: an op on a stale version returns the conflict with the current item', async () => {
    const { call } = setup();
    const { id, key } = await createMeeting(call);
    const added = await call('POST', `/api/meetings/${id}/ops`, { key, body: JSON.stringify(note('v1')) });
    const itemId = added.json.outcome.item.id as string;
    const update = (text: string, baseVersion: number) =>
      call('POST', `/api/meetings/${id}/ops`, { key, body: JSON.stringify({ op: { op: 'update', id: itemId, baseVersion, fields: { text } }, editor: 'Bob' }) });
    expect((await update('v2', 1)).statusCode).toBe(200);
    const stale = await update('v3', 1);
    expect(stale.statusCode).toBe(409);
    expect(stale.json.outcome).toMatchObject({ ok: false, reason: 'conflict', current: { text: 'v2', version: 2 } });
  });

  it('409: a Notion page that already has a meeting cannot be claimed again', async () => {
    const { w, call } = setup();
    await notionMeeting(w);
    const again = await call('POST', '/api/meetings', { key: ADMIN_KEY, body: JSON.stringify({ notionPage: PAGE }) });
    expect(again.statusCode).toBe(409);
  });

  it('413: a body over 256 KiB, counted in bytes after base64 decoding, and 400 right at the limit', async () => {
    const { call } = setup();
    const { id, key } = await createMeeting(call);
    const ops = `/api/meetings/${id}/ops`;
    expect((await call('POST', ops, { key, body: 'x'.repeat(MAX_BODY_BYTES) })).statusCode).toBe(400);
    expect((await call('POST', ops, { key, body: 'x'.repeat(MAX_BODY_BYTES + 1) })).statusCode).toBe(413);
    // 87,382 characters of 3 bytes each: few characters, too many bytes.
    expect((await call('POST', ops, { key, body: 'あ'.repeat(Math.floor(MAX_BODY_BYTES / 3) + 1) })).statusCode).toBe(413);
    const big = Buffer.from('x'.repeat(MAX_BODY_BYTES + 1)).toString('base64');
    expect((await call('POST', ops, { key, body: big, base64: true })).statusCode).toBe(413);
    const fits = Buffer.from('x'.repeat(MAX_BODY_BYTES)).toString('base64');
    expect((await call('POST', ops, { key, body: fits, base64: true })).statusCode).toBe(400);
    expect((await call('POST', ops, { key, body: 'x'.repeat(MAX_BODY_BYTES + 1) })).json).toEqual({ error: 'too_large', message: 'too_large' });
  });

  it('429 with Retry-After: more ops per second than the meeting allows', async () => {
    const { call } = setup({ maxOpsPerSecond: 2 });
    const { id, key } = await createMeeting(call);
    const send = (text: string) => call('POST', `/api/meetings/${id}/ops`, { key, body: JSON.stringify(note(text)) });
    expect((await send('a')).statusCode).toBe(200);
    expect((await send('b')).statusCode).toBe(200);
    const limited = await send('c');
    expect(limited.statusCode).toBe(429);
    expect(limited.headers).toMatchObject({ 'retry-after': '1', 'content-type': 'application/json; charset=utf-8' });
    expect(limited.json.error).toBe('rate_limited');
    // Answers that are not throttling carry no Retry-After.
    expect(Object.keys((await call('GET', `/api/meetings/${id}`, { key })).headers ?? {})).not.toContain('retry-after');
    expect(Object.keys((await call('GET', `/api/meetings/unknown`, { key })).headers ?? {})).not.toContain('retry-after');
  });

  it('503 with Retry-After: the AI holds the board for longer than a writer waits', async () => {
    const { w, call } = setup();
    const { id, key } = await createMeeting(call);
    const meeting = await w.meetings.getMeeting(id);
    if (!meeting) throw new Error('missing');
    await w.meetings.commit({ ...meeting, writeCount: meeting.writeCount + 1, aiLockUntil: new Date(Date.parse(w.clock.now()) + 60_000).toISOString() }, meeting.writeCount, []);
    const busy = await call('POST', `/api/meetings/${id}/ops`, { key, body: JSON.stringify(note('wait')) });
    expect(busy.statusCode).toBe(503);
    expect(busy.headers).toMatchObject({ 'retry-after': '1' });
    expect(busy.json.error).toBe('busy');
    expect(await w.meetings.listItems(id)).toEqual([]);
  });

  it('500: an unexpected failure is logged with its cause, never shown to the client', async () => {
    const { w, call } = setup();
    const { id, key } = await createMeeting(call);
    w.meetings.getMeeting = async () => {
      throw new Error('dynamo down: secret-detail');
    };
    const failed = await call('GET', `/api/meetings/${id}`, { key });
    expect(failed).toMatchObject({ statusCode: 500, json: { error: 'internal' } });
    expect(failed.body).not.toContain('dynamo');
    expect(w.log.entries.filter((entry) => entry.level === 'error')).toEqual([
      { level: 'error', message: 'http request failed', data: { path: `/api/meetings/${id}`, error: 'Error: dynamo down: secret-detail' } },
    ]);
  });
});

describe('http handler: request decoding', () => {
  it('decodes a base64-encoded body as UTF-8', async () => {
    const { call } = setup();
    const body = JSON.stringify({ title: '週次定例 🎉' });
    const created = await call('POST', '/api/meetings', { key: ADMIN_KEY, body: Buffer.from(body, 'utf8').toString('base64'), base64: true });
    expect(created.statusCode).toBe(201);
    const key = keyOf(created.json.url);
    expect((await call('GET', `/api/meetings/${created.json.meetingId}`, { key })).json.meeting.title).toBe('週次定例 🎉');
    // The same bytes sent as they are (not flagged base64) are not JSON.
    expect((await call('POST', '/api/meetings', { key: ADMIN_KEY, body: Buffer.from(body).toString('base64') })).statusCode).toBe(400);
  });

  it('treats a missing body as empty', async () => {
    const { call } = setup();
    expect((await call('POST', '/api/meetings', { key: ADMIN_KEY })).statusCode).toBe(400);
    expect((await call('POST', '/api/meetings', { key: ADMIN_KEY, base64: true })).statusCode).toBe(400);
  });
});

describe('http handler: the payment provider\'s webhook', () => {
  function billingSetup() {
    const w = createWorld({}, true);
    const run = makeHttpHandler(w.appOf, w.log, async () => ORIGIN_SECRET);
    const post = async (body: string, signature: string, base64 = false) => (await run(httpEvent('POST', '/webhooks/stripe', { body, base64, headers: { 'Stripe-Signature': signature } }))) as APIGatewayProxyStructuredResultV2;
    return { w, post };
  }
  // (A signed body that is acted on is one whose signature was checked over exactly the bytes Stripe sent.)
  const body = JSON.stringify({ id: 'evt_1', type: 'charge.succeeded', note: '領収書 ✓', data: { object: {} } });

  it('checks the signature over the body as it was sent: also one API Gateway hands over base64-encoded', async () => {
    const { w, post } = billingSetup();
    const signature = w.stripe.sign(body);
    expect((await post(body, signature)).statusCode).toBe(200);
    expect((await post(Buffer.from(body, 'utf8').toString('base64'), signature, true)).statusCode).toBe(200);
    // The encoded text is not what was signed, and neither is a body one byte longer.
    const refused = await post(Buffer.from(body, 'utf8').toString('base64'), signature);
    expect([refused.statusCode, refused.body]).toEqual([400, '{"error":"invalid","message":"invalid"}']);
    expect((await post(Buffer.from(`${body}\n`, 'utf8').toString('base64'), signature, true)).statusCode).toBe(400);
    expect(w.log.entries.filter((entry) => entry.level === 'warn')).toEqual([1, 2].map(() => ({ level: 'warn', message: 'billing webhook refused', data: undefined })));
  });

  it('is behind the origin check like every route', async () => {
    const { w } = billingSetup();
    const run = makeHttpHandler(w.appOf, w.log, async () => ORIGIN_SECRET);
    const result = (await run(httpEvent('POST', '/webhooks/stripe', { body, direct: true, headers: { 'Stripe-Signature': w.stripe.sign(body) } }))) as APIGatewayProxyStructuredResultV2;
    expect(result.statusCode).toBe(403);
  });
});

describe('http handler: the Notion webhook path (second audit, N4)', () => {
  const eventBody = (w: World): string =>
    JSON.stringify({ id: 'aaaaaaaa-0000-4000-8000-000000000001', timestamp: w.clock.now(), type: 'page.content_updated', entity: { id: PAGE, type: 'page' }, data: {} });
  const signed = (body: string, token: string): string => `sha256=${createHmac('sha256', token).update(body).digest('hex')}`;

  /** The admin arms the webhook through the API; returns the secret last path segment of its URL. */
  async function arm(w: World, call: ReturnType<typeof setup>['call']): Promise<string> {
    const armed = await call('POST', '/api/admin/webhook-arm', { key: ADMIN_KEY });
    expect(armed.statusCode).toBe(200);
    return String(armed.json.webhookUrl).slice(String(armed.json.webhookUrl).lastIndexOf('/') + 1);
  }

  it('is a plain 404 on any path but the secret one, before any state exists', async () => {
    const { call } = setup();
    for (const path of ['/webhooks/notion/guess', '/webhooks/notion/', '/webhooks/other/guess']) {
      expect((await call('POST', path, { body: '{}' })).statusCode).toBe(404);
    }
  });

  it('takes the handshake once, then accepts only signed events and creates the meeting', async () => {
    const { w, call } = setup();
    const secretPath = await arm(w, call);
    const url = `/webhooks/notion/${secretPath}`;
    expect((await call('POST', '/webhooks/notion/wrong', { body: '{"verification_token":"secret_tok"}' })).statusCode).toBe(404);

    const handshake = await call('POST', url, { body: '{"verification_token":"secret_tok"}' });
    expect(handshake).toMatchObject({ statusCode: 200, json: { ok: true, result: 'verification' } });
    expect((await call('GET', '/api/admin/setup', { key: ADMIN_KEY })).json).toMatchObject({ webhookPathConfigured: true, verificationTokenStored: true, verificationToken: 'secret_tok' });
    // A second handshake is refused.
    expect((await call('POST', url, { body: '{"verification_token":"other"}' })).statusCode).toBe(401);

    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk', title: 'Hooked' });
    const body = eventBody(w);
    expect((await call('POST', url, { body })).statusCode).toBe(401);
    expect((await call('POST', url, { body, headers: { 'x-notion-signature': signed(body, 'wrong') } })).statusCode).toBe(401);
    expect(w.notion.boardLinks).toEqual([]);

    const accepted = await call('POST', url, { body, headers: { 'X-Notion-Signature': signed(body, 'secret_tok') } });
    expect(accepted).toMatchObject({ statusCode: 200, json: { ok: true, result: 'page_changed' } });
    expect(w.notion.boardLinks).toHaveLength(1);
    expect(w.scheduler.ticks).toHaveLength(1);
    // The same event again is acknowledged and ignored.
    const replay = await call('POST', url, { body, headers: { 'x-notion-signature': signed(body, 'secret_tok') } });
    expect(replay.json.result).toBe('ignore');
    expect(w.notion.boardLinks).toHaveLength(1);
  });

  it('a base64-encoded webhook body is verified against the decoded text', async () => {
    const { w, call } = setup();
    const url = `/webhooks/notion/${await arm(w, call)}`;
    await call('POST', url, { body: '{"verification_token":"secret_tok"}' });
    const body = eventBody(w);
    const result = await call('POST', url, { body: Buffer.from(body).toString('base64'), base64: true, headers: { 'x-notion-signature': signed(body, 'secret_tok') } });
    expect(result.json.result).toBe('page_changed');
  });

  it('never logs the secret path, whichever way the request fails', async () => {
    const { w, call } = setup();
    w.config.get = async () => {
      throw new Error('notion down');
    };
    await call('POST', '/webhooks/notion/s3cret-path-token', { body: '{}' });
    await call('POST', '/webhooks/s3cret-path-token', { body: '{}' });
    expect(w.log.entries).toEqual([
      { level: 'error', message: 'http request failed', data: { path: '/webhooks/*', error: 'Error: notion down' } },
    ]);
    expect(JSON.stringify(w.log.entries)).not.toContain('s3cret');
  });

  it('logs the path of other failing requests as it is', async () => {
    const { w, call } = setup();
    w.config.get = async () => {
      throw new Error('config down');
    };
    expect((await call('GET', '/api/admin/setup', { key: ADMIN_KEY })).statusCode).toBe(500);
    expect(w.log.entries).toMatchObject([{ level: 'error', data: { path: '/api/admin/setup' } }]);
    expect(loggablePath('/api/webhooks/x')).toBe('/api/webhooks/x');
    expect(loggablePath('/webhooks')).toBe('/webhooks');
    expect(loggablePath('/webhooks/')).toBe('/webhooks/*');
  });
});

describe('http handler: the Slack events route', () => {
  const PATH = '/webhooks/slack/events';

  /** Slack is on, for the simulated workspace and app (whose ids and signing secret are the same in every world). */
  function slackSetup() {
    const { slackSim } = createWorld();
    return setup({ slackSigningSecret: slackSim.signingSecret, slackTeamId: slackSim.teamId, slackAppId: slackSim.appId });
  }
  /** The headers as Slack sends them: capitalised. */
  const slackHeaders = (w: World, body: string): Record<string, string> => {
    const signed = w.slackSim.sign(body);
    return { 'X-Slack-Request-Timestamp': signed['x-slack-request-timestamp'] as string, 'X-Slack-Signature': signed['x-slack-signature'] as string };
  };

  it('is a 404 unless Slack is configured, even for a correctly signed event', async () => {
    const { w, call } = setup();
    const body = JSON.stringify(w.slackSim.event(w.slackSim.startHuddle()));
    const result = await call('POST', PATH, { body, headers: slackHeaders(w, body) });
    expect(result.statusCode).toBe(404);
    expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
    expect(w.slackSim.requests).toEqual([]);
  });

  it('verifies the signature over the body exactly as it was sent, and gives the huddle its board', async () => {
    const { w, call } = slackSetup();
    // Spacing and key order are Slack's, not a serializer's: only the raw bytes carry the signature.
    const event = w.slackSim.event(w.slackSim.startHuddle({ name: '週次定例 🎉' }));
    const body = `{ "token":"legacy",\n  ${JSON.stringify(event).slice(1)}`;
    const result = await call('POST', PATH, { body, headers: slackHeaders(w, body) });
    expect(result.statusCode).toBe(200);
    expect(result.json).toEqual({ ok: true, result: 'huddle' });
    const [id] = await w.meetings.listLiveMeetingIds();
    expect((await w.meetings.getMeeting(id as string))?.title).toBe('週次定例 🎉');
    expect(w.slackSim.replies).toHaveLength(1);
    expect(w.scheduler.ticks).toHaveLength(1);
  });

  it('verifies a base64-encoded body against the decoded bytes', async () => {
    const { w, call } = slackSetup();
    const body = JSON.stringify(w.slackSim.event(w.slackSim.startHuddle({ name: '設計レビュー' })));
    const headers = slackHeaders(w, body);
    const encoded = Buffer.from(body, 'utf8').toString('base64');
    // A signature over the encoded text is not one over the body; nor is the encoded text the body.
    expect((await call('POST', PATH, { body: encoded, headers: slackHeaders(w, encoded), base64: true })).statusCode).toBe(401);
    expect((await call('POST', PATH, { body: encoded, headers })).statusCode).toBe(401);
    expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
    const result = await call('POST', PATH, { body: encoded, headers, base64: true });
    expect(result.statusCode).toBe(200);
    expect(await w.meetings.listLiveMeetingIds()).toHaveLength(1);
  });

  it('answers the URL verification of Slack with the challenge, as JSON', async () => {
    const { w, call } = slackSetup();
    const body = JSON.stringify({ token: 'legacy', challenge: '3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P', type: 'url_verification' });
    const result = await call('POST', PATH, { body, headers: slackHeaders(w, body) });
    expect(result.statusCode).toBe(200);
    expect(result.headers).toMatchObject({ 'content-type': 'application/json; charset=utf-8' });
    expect(result.json).toEqual({ challenge: '3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P' });
  });

  it('answers 401 to whatever is not signed by Slack, and does no work for it', async () => {
    const { w, call } = slackSetup();
    const body = JSON.stringify(w.slackSim.event(w.slackSim.startHuddle()));
    const headers = slackHeaders(w, body);
    const attempts: Array<{ body?: string; headers?: Record<string, string> }> = [
      { body },
      { body, headers: { 'X-Slack-Signature': headers['X-Slack-Signature'] as string } },
      { body: `${body}\n`, headers },
      { body: body.replace('C0GENERAL', 'C0PRIVATE'), headers },
      { headers },
      { body: JSON.stringify({ type: 'url_verification', challenge: 'x' }), headers },
    ];
    for (const attempt of attempts) {
      const result = await call('POST', PATH, attempt);
      expect(result.statusCode).toBe(401);
      expect(result.json).toEqual({ error: 'unauthorized', message: 'unauthorized' });
    }
    expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
    expect(await w.config.list('')).toEqual([]);
    expect(w.slackSim.requests).toEqual([]);
    expect(w.scheduler.ticks).toEqual([]);
    expect(w.log.entries).toEqual([]);
  });

  it('is behind the origin check like every route: a signed event that did not come through CloudFront is a 403', async () => {
    const { w, call } = slackSetup();
    const body = JSON.stringify(w.slackSim.event(w.slackSim.startHuddle()));
    expect((await call('POST', PATH, { body, headers: slackHeaders(w, body), direct: true })).statusCode).toBe(403);
    expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
  });

  it('acknowledges the retry of a delivery without acting twice', async () => {
    const { w, call } = slackSetup();
    const body = JSON.stringify(w.slackSim.event(w.slackSim.startHuddle()));
    const retry = { ...slackHeaders(w, body), 'X-Slack-Retry-Num': '1', 'X-Slack-Retry-Reason': 'http_timeout' };
    expect((await call('POST', PATH, { body, headers: slackHeaders(w, body) })).json).toEqual({ ok: true, result: 'huddle' });
    const second = await call('POST', PATH, { body, headers: retry });
    expect(second.statusCode).toBe(200);
    expect(second.json).toEqual({ ok: true, result: 'ignore' });
    expect(await w.meetings.listLiveMeetingIds()).toHaveLength(1);
    expect(w.slackSim.replies).toHaveLength(1);
  });

  it('logs neither the board link nor anything of the event, also when the request fails', async () => {
    const { w, call } = slackSetup();
    const ref = w.slackSim.startHuddle({ name: 'Secret plans' });
    const body = JSON.stringify(w.slackSim.event(ref));
    w.meetings.createMeeting = async () => {
      throw new Error('store down');
    };
    expect((await call('POST', PATH, { body, headers: slackHeaders(w, body) })).statusCode).toBe(500);
    expect(w.log.entries).toEqual([{ level: 'error', message: 'http request failed', data: { path: '/webhooks/*', error: 'Error: store down' } }]);
    w.log.entries.length = 0;
    delete (w.meetings as { createMeeting?: unknown }).createMeeting;
    // Slack sends the delivery again: this time it is processed.
    expect((await call('POST', PATH, { body, headers: slackHeaders(w, body) })).statusCode).toBe(200);
    expect(w.slackSim.replies).toHaveLength(1);
    const logged = JSON.stringify(w.log.entries);
    expect(logged).not.toContain('/m/');
    expect(logged).not.toContain('Secret plans');
    expect(logged).not.toContain(ref.messageTs);
  });
});

describe('http handler: admin auth and its countable refusals', () => {
  const warnings = (w: World) => w.log.entries.filter((entry) => entry.level === 'warn');

  it('serves the admin API to the admin key only: push tokens are created, listed and revoked', async () => {
    const { call } = setup();
    const created = await call('POST', '/api/admin/push-tokens', { key: ADMIN_KEY, body: '{"label":"laptop"}' });
    expect(created.statusCode).toBe(201);
    const listed = await call('GET', '/api/admin/push-tokens', { key: ADMIN_KEY });
    expect(listed.json.tokens).toMatchObject([{ id: created.json.id, label: 'laptop' }]);
    expect(JSON.stringify(listed.json)).not.toContain(created.json.token);
    expect((await call('DELETE', `/api/admin/push-tokens/${created.json.id}`, { key: ADMIN_KEY })).statusCode).toBe(204);
    expect((await call('GET', '/api/admin/push-tokens', { key: ADMIN_KEY })).json.tokens).toEqual([]);
    // The push token is no admin key.
    expect((await call('GET', '/api/admin/push-tokens', { key: created.json.token })).statusCode).toBe(401);
  });

  it('400 for a push token label that is missing or too long', async () => {
    const { call } = setup();
    expect((await call('POST', '/api/admin/push-tokens', { key: ADMIN_KEY, body: '{}' })).statusCode).toBe(400);
    expect((await call('POST', '/api/admin/push-tokens', { key: ADMIN_KEY, body: JSON.stringify({ label: 'x'.repeat(500) }) })).statusCode).toBe(400);
  });

  it.each([
    ['no key', undefined],
    ['a wrong key', 'wrong'],
    ['the origin secret', ORIGIN_SECRET],
  ])('answers 401 to an admin request with %s and logs one countable warning', async (_case, key) => {
    const { w, call } = setup();
    expect((await call('GET', '/api/admin/setup', { key })).statusCode).toBe(401);
    expect(warnings(w)).toEqual([{ level: 'warn', message: ADMIN_REFUSED, data: { status: 401 } }]);
    expect(ADMIN_REFUSED).toBe('admin request refused');
    expect(w.log.entries.filter((entry) => entry.level === 'error')).toEqual([]);
  });

  it('answers 401 to every admin request when no admin key is configured, however the request is signed, and logs it', async () => {
    const { w, call } = setup({ adminKey: '' });
    for (const key of ['anything', '', undefined]) {
      expect((await call('GET', '/api/admin/setup', { key })).statusCode).toBe(401);
    }
    expect(warnings(w)).toEqual(Array.from({ length: 3 }, () => ({ level: 'warn', message: ADMIN_REFUSED, data: { status: 401 } })));
  });

  it('logs nothing for admin requests that succeed or fail otherwise', async () => {
    const { w, call } = setup();
    expect((await call('GET', '/api/admin/setup', { key: ADMIN_KEY })).statusCode).toBe(200);
    expect((await call('POST', '/api/admin/push-tokens', { key: ADMIN_KEY, body: '{}' })).statusCode).toBe(400);
    expect((await call('GET', '/api/admin/unknown', { key: ADMIN_KEY })).statusCode).toBe(404);
    expect(warnings(w)).toEqual([]);
  });

  it.each(['/api/meetings/m1', '/api/administrators', '/x/api/admin/setup', '/api/admin'])(
    'logs nothing for a refused request to %s, which is not an admin route',
    async (path) => {
      const { w, call } = setup();
      expect((await call('GET', path)).statusCode).toBeGreaterThanOrEqual(401);
      expect((await call('POST', path, { key: 'wrong', body: '{}' })).statusCode).toBeGreaterThanOrEqual(401);
      expect(warnings(w)).toEqual([]);
    },
  );

  it('does not count the 401 and 403 answers of the routes that are not admin routes', async () => {
    const { w, call } = setup();
    expect((await call('POST', '/api/meetings', { key: 'wrong', body: '{}' })).statusCode).toBe(401);
    const token = (await call('POST', '/api/admin/push-tokens', { key: ADMIN_KEY, body: '{"label":"x"}' })).json.token as string;
    expect((await call('POST', '/api/meetings', { key: token, body: JSON.stringify({ notionPage: PAGE }) })).statusCode).toBe(403);
    expect(warnings(w)).toEqual([]);
  });

  it('does not count requests that never got past the origin check', async () => {
    const { w, call } = setup();
    expect((await call('GET', '/api/admin/setup', { direct: true })).statusCode).toBe(403);
    expect(warnings(w)).toEqual([]);
  });
});

describe('cameThroughCloudFront / lowerCaseHeaders / loggablePath', () => {
  it('accepts exactly the configured secret', () => {
    expect(cameThroughCloudFront({ [ORIGIN_HEADER]: ORIGIN_SECRET }, ORIGIN_SECRET)).toBe(true);
    expect(cameThroughCloudFront({ [ORIGIN_HEADER]: ORIGIN_SECRET.toUpperCase() }, ORIGIN_SECRET)).toBe(false);
    expect(cameThroughCloudFront({}, ORIGIN_SECRET)).toBe(false);
    expect(cameThroughCloudFront({ [ORIGIN_HEADER]: '' }, '')).toBe(false);
    expect(ORIGIN_HEADER).toBe('x-origin-verify');
  });

  it('lower-cases header names and copes with absent headers', () => {
    expect(lowerCaseHeaders({ 'X-A': '1', b: undefined })).toEqual({ 'x-a': '1', b: undefined });
    expect(lowerCaseHeaders(null)).toEqual({});
    expect(lowerCaseHeaders(undefined)).toEqual({});
  });

  it('shows only the prefix of a webhook path', () => {
    expect(loggablePath('/api/meetings/m1/ops')).toBe('/api/meetings/m1/ops');
    expect(loggablePath('/webhooks/notion/abc')).toBe('/webhooks/*');
  });
});

describe('http handler: cookies (payload format 2.0)', () => {
  const WORKSPACE = 'aaaaaaaa-0000-4000-8000-00000000000a';
  const USER = 'cccccccc-0000-4000-8000-00000000000c';
  const COOKIE = '__Host-meetup-oauth';

  /** The HTTP Lambda on an app that has the public Notion connection. */
  function oauthSetup() {
    const w = createWorld();
    const notionOAuth: NotionOAuthClient = {
      authorizeUrl: (redirectUri, state) => `https://notion.example/authorize?redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}`,
      exchangeCode: async () => ({ accessToken: 'ntn_ACCESS-TOKEN', workspaceId: WORKSPACE, userId: USER }),
    };
    const app = createApp({ ...w, notionOAuth }, defaultConfig({ publicBaseUrl: 'https://board.example', adminKey: ADMIN_KEY }));
    const run = makeHttpHandler(async () => app, w.log, async () => ORIGIN_SECRET);
    const call = async (path: string, query: Record<string, string> = {}, more: { cookies?: string[]; headers?: Record<string, string> } = {}) =>
      (await run({ ...httpEvent('GET', path, { query, headers: more.headers }), ...(more.cookies ? { cookies: more.cookies } : {}) })) as APIGatewayProxyStructuredResultV2;
    return { w, call };
  }

  it('hands a cookie to set to API Gateway in the list of cookies, not among the headers', async () => {
    const { call } = oauthSetup();
    const started = await call('/oauth/notion/start');
    const state = new URL(started.headers?.location as string).searchParams.get('state');
    expect(started.statusCode).toBe(302);
    expect(started.cookies).toEqual([`${COOKIE}=${state}; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax`]);
    expect(Object.keys(started.headers ?? {}).sort()).toEqual(['cache-control', 'content-type', 'location', 'referrer-policy', 'x-content-type-options']);
    expect(started.body).toBe('');
  });

  it('reads the cookies API Gateway took out of the headers: the install is completed by the browser that holds the state cookie', async () => {
    const { w, call } = oauthSetup();
    const state = new URL((await call('/oauth/notion/start')).headers?.location as string).searchParams.get('state') as string;
    const done = await call('/oauth/notion/callback', { state, code: 'the-code' }, { cookies: ['theme=dark', `${COOKIE}=${state}`] });
    expect([done.statusCode, done.headers?.location]).toEqual([302, 'https://board.example/connected.html']);
    // Two cookies, each an entry of its own (folded into one header, the second would be lost).
    expect(done.cookies).toEqual([
      `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
      expect.stringMatching(/^__Host-meetup-session=[A-Za-z0-9_-]+; Path=\/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax$/),
    ]);
    expect(Object.keys(done.headers ?? {}).sort()).toEqual(['cache-control', 'content-type', 'location', 'referrer-policy', 'x-content-type-options']);
    expect(await w.config.get(`user:notion:${USER}`)).toMatch(/^org_/);
    // The session cookie comes back in the list of the next request, and is the caller.
    const session = String(done.cookies?.[1]).split(';')[0] as string;
    const me = await call('/api/me', {}, { cookies: ['theme=dark', session] });
    expect([me.statusCode, JSON.parse(me.body as string).user]).toEqual([200, { id: USER, name: '' }]);
    expect((await call('/api/me', {}, { cookies: ['theme=dark'] })).statusCode).toBe(401);
  });

  it('takes the cookies from that list alone: a cookie header of the event is not what the browser sent', async () => {
    const { w, call } = oauthSetup();
    const state = new URL((await call('/oauth/notion/start')).headers?.location as string).searchParams.get('state') as string;
    // The list wins over a header ...
    const other = await call('/oauth/notion/callback', { state, code: 'c' }, { cookies: [`${COOKIE}=another-browser`], headers: { cookie: `${COOKIE}=${state}` } });
    expect(other.headers?.location).toBe('https://board.example/connect-failed.html');
    // ... and without cookies there is no state.
    const none = await call('/oauth/notion/callback', { state, code: 'c' });
    expect(none.headers?.location).toBe('https://board.example/connect-failed.html');
    expect(await w.config.get(`user:notion:${USER}`)).toBeUndefined();
  });

  it('sets no cookie with any other answer', async () => {
    const { call } = oauthSetup();
    const answer = await call('/api/meetings/nope', {}, { cookies: [`${COOKIE}=x`] });
    expect(answer.statusCode).toBe(404);
    expect('cookies' in answer).toBe(false);
  });
});
