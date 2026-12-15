import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createMemoryWorld } from '../local/memory.js';
import { createApp } from './app.js';
import { defaultConfig, MAX_BODY_BYTES } from './config.js';
import { route } from './http.js';
import type { HttpRequest, HttpResponse } from './http.js';

const ADMIN = 'admin-secret';
const PAGE = '11111111-2222-4333-8444-555555555555';
const TOKEN = 'secret_token_1';

function setup() {
  const world = createMemoryWorld();
  const app = createApp(world, defaultConfig({ publicBaseUrl: 'https://board.example', adminKey: ADMIN }));
  const errors: unknown[] = [];
  const call = (method: string, path: string, options: { key?: string; body?: unknown; headers?: Record<string, string | undefined> } = {}): Promise<HttpResponse> => {
    const request: HttpRequest = {
      method,
      path,
      query: {},
      headers: { ...(options.key === undefined ? {} : { authorization: `Bearer ${options.key}` }), ...options.headers },
      body: options.body === undefined ? '' : typeof options.body === 'string' ? options.body : JSON.stringify(options.body),
    };
    return route(app, request, (error) => errors.push(error));
  };
  return { ...world, app, call, errors };
}
type World = ReturnType<typeof setup>;

async function pushMeeting(w: World): Promise<{ id: string; editKey: string; viewKey: string }> {
  const response = await w.call('POST', '/api/meetings', { key: ADMIN, body: { title: 'Standup' } });
  const { meetingId, editUrl, viewUrl } = JSON.parse(response.body) as Record<string, string>;
  w.scheduler.drain();
  return { id: meetingId as string, editKey: editUrl?.split('/').at(-1) as string, viewKey: viewUrl?.split('/').at(-1) as string };
}

const json = (response: HttpResponse): unknown => JSON.parse(response.body);
const addTopic = { editor: 'Ann', op: { op: 'add', kind: 'topic', text: '予算' } };

describe('route: transport', () => {
  it('answers CORS preflights for any path', async () => {
    const w = setup();
    expect(await w.call('OPTIONS', '/api/meetings/anything/ops')).toEqual({
      status: 204,
      headers: {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET,POST,OPTIONS',
        'access-control-allow-headers': 'authorization,content-type',
        'access-control-max-age': '86400',
      },
      body: '',
    });
  });

  it('answers a preflight regardless of its body size', async () => {
    const w = setup();
    expect((await w.call('OPTIONS', '/x', { body: 'x'.repeat(MAX_BODY_BYTES + 1) })).status).toBe(204);
  });

  it('sends JSON with CORS and no-store headers', async () => {
    const w = setup();
    const response = await w.call('GET', '/api/admin/setup', { key: ADMIN });
    expect(response.headers).toEqual({
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      'access-control-allow-headers': 'authorization,content-type',
      'access-control-max-age': '86400',
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
  });

  it.each([
    ['GET', '/'],
    ['GET', '/api/meetings'],
    ['GET', '/api/unknown'],
    ['GET', '/webhooks/notion'],
    ['POST', '/api/admin/setup'],
    ['DELETE', '/api/admin/setup'],
    ['GET', '/api/admin/setup/extra'],
    ['GET', '/prefix/api/admin/setup'],
  ])('answers 404 for %s %s', async (method, path) => {
    const w = setup();
    const response = await w.call(method, path, { key: ADMIN, body: {} });
    expect(response.status).toBe(404);
    expect(json(response)).toEqual({ error: 'not_found', message: 'not_found' });
    expect(response.headers['access-control-allow-origin']).toBe('*');
  });

  it('does not match longer or differently-ended meeting paths', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    expect((await w.call('GET', `/api/meetings/${m.id}/transcript/more`, { key: m.editKey })).status).toBe(404);
    expect((await w.call('GET', `/api/meetings/${m.id}/unknown`, { key: m.editKey })).status).toBe(404);
    expect((await w.call('POST', `/api/meetings/${m.id}`, { key: m.editKey, body: {} })).status).toBe(404);
  });

  it('rejects bodies over 256 KB', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const body = JSON.stringify(addTopic);
    const tooBig = await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.editKey, body: body.padEnd(MAX_BODY_BYTES + 1) });
    expect(tooBig.status).toBe(413);
    expect(json(tooBig)).toEqual({ error: 'too_large', message: 'too_large' });
    expect(await w.meetings.listItems(m.id)).toEqual([]);
    expect(MAX_BODY_BYTES).toBe(262144);
  });

  it('accepts a body of exactly 256 KB', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const body = JSON.stringify(addTopic);
    const padded = body.padEnd(MAX_BODY_BYTES - (Buffer.byteLength(body) - body.length));
    expect(Buffer.byteLength(padded)).toBe(MAX_BODY_BYTES);
    expect((await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.editKey, body: padded })).status).toBe(200);
  });

  it('measures the body in bytes, not characters', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const body = JSON.stringify({ editor: 'あ'.repeat(MAX_BODY_BYTES / 3), op: addTopic.op });
    expect(body.length).toBeLessThan(MAX_BODY_BYTES);
    expect((await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.editKey, body })).status).toBe(413);
  });

  it('answers 500 and reports unexpected failures', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    w.meetings.listItems = async () => {
      throw new Error('database down');
    };
    const response = await w.call('GET', `/api/meetings/${m.id}`, { key: m.editKey });
    expect(response.status).toBe(500);
    expect(json(response)).toEqual({ error: 'internal' });
    expect(w.errors).toEqual([new Error('database down')]);
  });

  it('answers 500 without an error callback too', async () => {
    const w = setup();
    w.meetings.getMeeting = async () => {
      throw new Error('database down');
    };
    const response = await route(w.app, { method: 'GET', path: '/api/meetings/x', query: {}, headers: {}, body: '' });
    expect(response.status).toBe(500);
  });

  it('does not report expected failures as errors', async () => {
    const w = setup();
    await w.call('GET', '/api/meetings/ghost', { key: 'k' });
    expect(w.errors).toEqual([]);
  });

  it('answers 503 when a write keeps losing the commit race', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    w.meetings.commit = async () => false;
    const response = await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.editKey, body: addTopic });
    expect(response.status).toBe(503);
    expect(json(response)).toEqual({ error: 'busy', message: 'busy' });
  });
});

describe('route: authorization header', () => {
  it.each([
    ['a lower-case scheme', (key: string) => `bearer ${key}`],
    ['several spaces', (key: string) => `Bearer   ${key}`],
  ])('accepts %s', async (_name, header) => {
    const w = setup();
    const m = await pushMeeting(w);
    const response = await w.call('GET', `/api/meetings/${m.id}`, { headers: { authorization: header(m.viewKey) } });
    expect(response.status).toBe(200);
  });

  it.each([
    ['no header', undefined],
    ['the bare key', (key: string) => key],
    ['another scheme', (key: string) => `Basic ${key}`],
    ['a prefixed scheme', (key: string) => `xBearer ${key}`],
    ['trailing garbage', (key: string) => `Bearer ${key} extra`],
    ['no separator', (key: string) => `Bearer${key}`],
  ])('treats %s as no key', async (_name, header) => {
    const w = setup();
    const m = await pushMeeting(w);
    const headers = header ? { authorization: header(m.viewKey) } : {};
    expect((await w.call('GET', `/api/meetings/${m.id}`, { headers })).status).toBe(404);
  });
});

describe('POST /webhooks/notion', () => {
  const sign = (body: string): string => `sha256=${createHmac('sha256', TOKEN).update(body).digest('hex')}`;
  const event = JSON.stringify({ type: 'page.created', entity: { id: PAGE, type: 'page' } });

  it('completes the handshake and then accepts signed events', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });

    const verified = await w.call('POST', '/webhooks/notion', { body: { verification_token: TOKEN } });
    expect(verified.status).toBe(200);
    expect(json(verified)).toEqual({ ok: true, result: 'verification' });

    const accepted = await w.call('POST', '/webhooks/notion', { body: event, headers: { 'x-notion-signature': sign(event) } });
    expect(accepted.status).toBe(200);
    expect(json(accepted)).toEqual({ ok: true, result: 'page_changed' });
    expect(await w.meetings.findMeetingIdBySource('notion:blk')).toBeDefined();
  });

  it('answers 401 for an unsigned or wrongly signed event', async () => {
    const w = setup();
    await w.call('POST', '/webhooks/notion', { body: { verification_token: TOKEN } });
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    const unsigned = await w.call('POST', '/webhooks/notion', { body: event });
    expect(unsigned.status).toBe(401);
    expect(json(unsigned)).toEqual({ error: 'unauthorized', message: 'unauthorized' });
    expect((await w.call('POST', '/webhooks/notion', { body: event, headers: { 'x-notion-signature': sign(`${event} `) } })).status).toBe(401);
    expect(await w.meetings.findMeetingIdBySource('notion:blk')).toBeUndefined();
  });

  it('answers 400 for a body that is not JSON', async () => {
    const w = setup();
    expect((await w.call('POST', '/webhooks/notion', { body: 'verification_token=x' })).status).toBe(400);
  });

  it('answers 500 so that Notion retries when the page cannot be inspected', async () => {
    const w = setup();
    await w.call('POST', '/webhooks/notion', { body: { verification_token: TOKEN } });
    w.notion.failures.findMeetingBlocks = new Error('notion down');
    const response = await w.call('POST', '/webhooks/notion', { body: event, headers: { 'x-notion-signature': sign(event) } });
    expect(response.status).toBe(500);
    expect(w.errors).toHaveLength(1);
  });
});

describe('POST /api/meetings', () => {
  it('creates a push-source meeting for the admin', async () => {
    const w = setup();
    const response = await w.call('POST', '/api/meetings', { key: ADMIN, body: { title: 'Standup' } });
    expect(response.status).toBe(201);
    expect(json(response)).toEqual({
      meetingId: 'id-1',
      editUrl: 'https://board.example/#/m/id-1/id-2',
      viewUrl: 'https://board.example/#/m/id-1/id-3',
    });
    expect((await w.meetings.getMeeting('id-1'))?.title).toBe('Standup');
  });

  it('creates a meeting for a Notion page', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk', title: 'Planning' });
    const response = await w.call('POST', '/api/meetings', { key: ADMIN, body: { notionPage: PAGE } });
    expect(response.status).toBe(201);
    expect(await w.meetings.findMeetingIdBySource('notion:blk')).toBe('id-1');
  });

  it('answers 401 without the admin key', async () => {
    const w = setup();
    expect((await w.call('POST', '/api/meetings', { key: 'guess', body: {} })).status).toBe(401);
    expect((await w.call('POST', '/api/meetings', { body: {} })).status).toBe(401);
    expect(await w.meetings.getMeeting('id-1')).toBeUndefined();
  });

  it('answers 404 when the Notion page has no meeting block and 409 when it already has a board', async () => {
    const w = setup();
    expect((await w.call('POST', '/api/meetings', { key: ADMIN, body: { notionPage: PAGE } })).status).toBe(404);
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    expect((await w.call('POST', '/api/meetings', { key: ADMIN, body: { notionPage: PAGE } })).status).toBe(201);
    expect((await w.call('POST', '/api/meetings', { key: ADMIN, body: { notionPage: PAGE } })).status).toBe(409);
  });

  it.each([
    ['broken JSON', '{"title":'],
    ['an empty body', ''],
    ['a JSON array', '[]'],
    ['JSON null', 'null'],
    ['a JSON string', '"title"'],
    ['a non-string title', { title: 5 }],
    ['a non-string notionPage', { notionPage: { id: PAGE } }],
    ['an unparseable notionPage', { notionPage: 'nonsense' }],
  ])('answers 400 for %s', async (_name, body) => {
    const w = setup();
    const response = await w.call('POST', '/api/meetings', { key: ADMIN, body });
    expect(response.status).toBe(400);
    expect(json(response)).toMatchObject({ error: 'invalid' });
    expect(await w.meetings.getMeeting('id-1')).toBeUndefined();
  });
});

describe('GET /api/admin/setup', () => {
  it('shows the setup info to the admin only', async () => {
    const w = setup();
    await w.call('POST', '/webhooks/notion', { body: { verification_token: TOKEN } });
    const response = await w.call('GET', '/api/admin/setup', { key: ADMIN });
    expect(response.status).toBe(200);
    expect(json(response)).toEqual({ verificationToken: TOKEN, webhookUrl: 'https://board.example/webhooks/notion' });
    expect((await w.call('GET', '/api/admin/setup', { key: 'guess' })).status).toBe(401);
    expect((await w.call('GET', '/api/admin/setup')).status).toBe(401);
  });
});

describe('POST /api/admin/webhook-reset', () => {
  it('lets the admin, and only the admin, forget the verification token', async () => {
    const w = setup();
    await w.call('POST', '/webhooks/notion', { body: { verification_token: TOKEN } });
    expect((await w.call('POST', '/api/admin/webhook-reset', { key: 'guess' })).status).toBe(401);
    expect((await w.call('POST', '/api/admin/webhook-reset')).status).toBe(401);
    expect((await w.call('GET', '/api/admin/webhook-reset', { key: ADMIN })).status).toBe(404);
    expect(json(await w.call('GET', '/api/admin/setup', { key: ADMIN }))).toHaveProperty('verificationToken', TOKEN);

    const response = await w.call('POST', '/api/admin/webhook-reset', { key: ADMIN });

    expect(response.status).toBe(200);
    expect(json(response)).toEqual({ ok: true });
    expect(json(await w.call('GET', '/api/admin/setup', { key: ADMIN }))).toEqual({
      webhookUrl: 'https://board.example/webhooks/notion',
    });
    await w.call('POST', '/webhooks/notion', { body: { verification_token: 'secret_token_2' } });
    expect(json(await w.call('GET', '/api/admin/setup', { key: ADMIN }))).toHaveProperty('verificationToken', 'secret_token_2');
  });
});

describe('GET /api/meetings/{id}', () => {
  it('returns the snapshot for either key', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const response = await w.call('GET', `/api/meetings/${m.id}`, { key: m.viewKey });
    expect(response.status).toBe(200);
    expect(json(response)).toMatchObject({ access: 'view', items: [], meeting: { id: m.id, title: 'Standup', revision: 0 } });
    expect(json(await w.call('GET', `/api/meetings/${m.id}`, { key: m.editKey }))).toMatchObject({ access: 'edit' });
  });

  it('answers the same 404 for a wrong key and an unknown meeting', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const wrongKey = await w.call('GET', `/api/meetings/${m.id}`, { key: 'wrong' });
    const unknown = await w.call('GET', '/api/meetings/ghost', { key: m.editKey });
    expect(wrongKey.status).toBe(404);
    expect(unknown).toEqual(wrongKey);
  });
});

describe('GET /api/meetings/{id}/transcript', () => {
  it('returns the current segments', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.call('POST', `/api/meetings/${m.id}/segments`, { key: m.editKey, body: { segments: [{ sourceId: 'a', speaker: '', text: 'hello' }] } });
    const response = await w.call('GET', `/api/meetings/${m.id}/transcript`, { key: m.viewKey });
    expect(response.status).toBe(200);
    expect(json(response)).toEqual({ segments: [{ seq: 1, sourceId: 'a', speaker: '', text: 'hello' }] });
    expect((await w.call('GET', `/api/meetings/${m.id}/transcript`, { key: 'wrong' })).status).toBe(404);
  });
});

describe('POST /api/meetings/{id}/ops', () => {
  it('applies an edit and returns its outcome', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const response = await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.editKey, body: addTopic });
    expect(response.status).toBe(200);
    expect(json(response)).toMatchObject({ outcome: { ok: true, item: { id: 'i1', text: '予算', updatedBy: 'Ann' } } });
    expect(await w.meetings.listItems(m.id)).toHaveLength(1);
  });

  it('accepts an edit without an editor name', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const response = await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.editKey, body: { op: addTopic.op } });
    expect(response.status).toBe(200);
    expect(json(response)).toMatchObject({ outcome: { ok: true, item: { updatedBy: 'anonymous' } } });
  });

  it('answers 200 with the outcome for an edit that changes nothing', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const response = await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.editKey, body: { editor: 'Ann', op: { op: 'unlock_summary' } } });
    expect(response.status).toBe(200);
    expect(json(response)).toEqual({ outcome: { ok: false, reason: 'noop' } });
  });

  it('answers 409 with the current item on a version conflict', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.editKey, body: addTopic });
    const update = (text: string) => ({ editor: 'Bob', op: { op: 'update', id: 'i1', baseVersion: 1, fields: { text } } });
    await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.editKey, body: update('予算案') });
    const response = await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.editKey, body: update('費用') });
    expect(response.status).toBe(409);
    expect(json(response)).toMatchObject({ outcome: { ok: false, reason: 'conflict', current: { text: '予算案', version: 2 } } });
  });

  it('answers 400 with the outcome for a semantically invalid edit', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const response = await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.editKey, body: { editor: 'Ann', op: { op: 'set_summary', summary: '   ' } } });
    expect(response.status).toBe(400);
    expect(json(response)).toEqual({ outcome: { ok: false, reason: 'invalid' } });
  });

  it.each([
    ['broken JSON', '{', 'body is not JSON'],
    ['a body that is not an object', '[1]', 'body is not a JSON object'],
    ['a missing op', { editor: 'Ann' }, 'invalid op'],
    ['a malformed op', { editor: 'Ann', op: { op: 'add', kind: 'nonsense', text: 'x' } }, 'invalid op'],
    ['a non-string editor', { editor: 7, op: addTopic.op }, 'invalid'],
  ])('answers 400 for %s', async (_name, body, message) => {
    const w = setup();
    const m = await pushMeeting(w);
    const response = await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.editKey, body });
    expect(response.status).toBe(400);
    expect(json(response)).toEqual({ error: 'invalid', message });
    expect(await w.meetings.listItems(m.id)).toEqual([]);
  });

  it('answers 403 for the view key and 404 for a wrong key', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const forbidden = await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.viewKey, body: addTopic });
    expect(forbidden.status).toBe(403);
    expect(json(forbidden)).toEqual({ error: 'forbidden', message: 'forbidden' });
    expect((await w.call('POST', `/api/meetings/${m.id}/ops`, { key: 'wrong', body: addTopic })).status).toBe(404);
  });
});

describe('POST /api/meetings/{id}/segments', () => {
  const segments = (n: number) => Array.from({ length: n }, (_, i) => ({ sourceId: `s${i}`, speaker: '', text: `line ${i}` }));

  it('stores pushed segments and reports how many were accepted', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const response = await w.call('POST', `/api/meetings/${m.id}/segments`, { key: m.editKey, body: { segments: segments(3) } });
    expect(response.status).toBe(200);
    expect(json(response)).toEqual({ accepted: 3 });
    expect(await w.meetings.listSegments(m.id)).toHaveLength(3);
  });

  it('answers 413 for more than 200 segments', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    expect((await w.call('POST', `/api/meetings/${m.id}/segments`, { key: m.editKey, body: { segments: segments(201) } })).status).toBe(413);
  });

  it.each([
    ['broken JSON', 'segments'],
    ['a missing segments list', {}],
    ['malformed segments', { segments: [{ sourceId: 'a' }] }],
  ])('answers 400 for %s', async (_name, body) => {
    const w = setup();
    const m = await pushMeeting(w);
    expect((await w.call('POST', `/api/meetings/${m.id}/segments`, { key: m.editKey, body })).status).toBe(400);
  });

  it('answers 403 for the view key and 404 for a wrong key', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    expect((await w.call('POST', `/api/meetings/${m.id}/segments`, { key: m.viewKey, body: { segments: segments(1) } })).status).toBe(403);
    expect((await w.call('POST', `/api/meetings/${m.id}/segments`, { key: 'wrong', body: { segments: segments(1) } })).status).toBe(404);
  });

  it('answers 409 once the meeting has ended', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.call('POST', `/api/meetings/${m.id}/end`, { key: m.editKey });
    for (const wake of w.scheduler.drain()) await w.app.tick(wake.meetingId, wake.seq);
    expect((await w.call('POST', `/api/meetings/${m.id}/segments`, { key: m.editKey, body: { segments: segments(1) } })).status).toBe(409);
  });
});

describe('POST /api/meetings/{id}/end', () => {
  it('accepts the request to end the meeting without needing a body; the woken tick ends it', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const response = await w.call('POST', `/api/meetings/${m.id}/end`, { key: m.editKey });
    expect(response.status).toBe(200);
    expect(json(response)).toEqual({ ok: true });
    expect(await w.meetings.getMeeting(m.id)).toMatchObject({ status: 'live', endRequested: true });
    const wakes = w.scheduler.drain();
    expect(wakes).toEqual([{ meetingId: m.id, delaySeconds: 0, seq: 0 }]);
    for (const wake of wakes) await w.app.tick(wake.meetingId, wake.seq);
    expect((await w.meetings.getMeeting(m.id))?.status).toBe('ended');
  });

  it('answers 403 for the view key and 404 for a wrong key', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    expect((await w.call('POST', `/api/meetings/${m.id}/end`, { key: m.viewKey })).status).toBe(403);
    expect((await w.call('POST', `/api/meetings/${m.id}/end`, { key: 'wrong' })).status).toBe(404);
    expect((await w.meetings.getMeeting(m.id))?.status).toBe('live');
  });
});
