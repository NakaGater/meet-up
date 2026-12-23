import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { NotionOAuthClient } from '../core/ports.js';
import { createMemoryWorld } from '../local/memory.js';
import { createApp } from './app.js';
import { defaultConfig, MAX_BODY_BYTES } from './config.js';
import { route } from './http.js';
import type { HttpRequest, HttpResponse } from './http.js';

const ADMIN = 'admin-secret-0123456789-0123456789';
const PAGE = '11111111-2222-4333-8444-555555555555';
const TOKEN = 'secret_token_1';

function setup() {
  const world = createMemoryWorld();
  const app = createApp(world, defaultConfig({ publicBaseUrl: 'https://board.example', adminKey: ADMIN }));
  const errors: unknown[] = [];
  const call = (
    method: string,
    path: string,
    options: { key?: string; body?: unknown; headers?: Record<string, string | undefined>; query?: Record<string, string | undefined> } = {},
  ): Promise<HttpResponse> => {
    const request: HttpRequest = {
      method,
      path,
      query: options.query ?? {},
      headers: { ...(options.key === undefined ? {} : { authorization: `Bearer ${options.key}` }), ...options.headers },
      body: options.body === undefined ? '' : typeof options.body === 'string' ? options.body : JSON.stringify(options.body),
    };
    return route(app, request, (error) => errors.push(error));
  };
  /** Path of the webhook URL made by the last `arm` (until then: one that does not exist). */
  const hook = { path: '/webhooks/notion/never-armed' };
  return { ...world, app, call, errors, hook };
}
type World = ReturnType<typeof setup>;

async function pushMeeting(w: World): Promise<{ id: string; key: string }> {
  const response = await w.call('POST', '/api/meetings', { key: ADMIN, body: { title: 'Standup' } });
  const { meetingId, url } = JSON.parse(response.body) as Record<string, string>;
  w.scheduler.drain();
  return { id: meetingId as string, key: url?.split('/').at(-1) as string };
}

/** An admin arms the webhook: the path of the new webhook URL (its last segment is the secret). */
async function arm(w: World): Promise<string> {
  const armed = await w.call('POST', '/api/admin/webhook-arm', { key: ADMIN });
  w.hook.path = new URL((JSON.parse(armed.body) as { webhookUrl: string }).webhookUrl).pathname;
  return w.hook.path;
}

/** An admin arms the webhook, then Notion sends its token to the new URL. */
async function handshake(w: World, token = TOKEN): Promise<HttpResponse> {
  return w.call('POST', await arm(w), { body: { verification_token: token } });
}

const json = (response: HttpResponse): unknown => JSON.parse(response.body);
const addTopic = { editor: 'Ann', op: { op: 'add', kind: 'topic', text: '予算' } };

describe('route: transport', () => {
  it('answers a preflight with nothing: no CORS header, for any path', async () => {
    const w = setup();
    expect(await w.call('OPTIONS', '/api/meetings/anything/ops', { headers: { origin: 'https://evil.example' } })).toEqual({ status: 204, headers: {}, body: '' });
  });

  it('answers a preflight regardless of its body size', async () => {
    const w = setup();
    expect((await w.call('OPTIONS', '/x', { body: 'x'.repeat(MAX_BODY_BYTES + 1) })).status).toBe(204);
  });

  it('sends JSON that may not be cached or sniffed, and no CORS header', async () => {
    const w = setup();
    const response = await w.call('GET', '/api/admin/setup', { key: ADMIN, headers: { origin: 'https://evil.example' } });
    expect(response.headers).toEqual({
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
  });

  it('sends no CORS header with errors either', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const responses = [
      await w.call('GET', '/api/meetings/ghost', { key: 'k' }),
      await w.call('GET', '/api/admin/setup'),
      await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.key, body: '{' }),
      await w.call('DELETE', `/api/meetings/${m.id}`, { key: m.key }),
    ];
    expect(responses.map((r) => r.status)).toEqual([404, 401, 400, 204]);
    for (const response of responses) {
      expect(Object.keys(response.headers).filter((name) => name.startsWith('access-control'))).toEqual([]);
    }
  });

  it.each([
    ['GET', '/'],
    ['GET', '/api/meetings'],
    ['GET', '/api/unknown'],
    ['GET', '/webhooks/notion'],
    ['POST', '/api/admin/setup'],
    ['DELETE', '/api/admin/setup'],
    ['POST', '/api/admin/webhook-reset'],
    ['GET', '/api/admin/webhook-arm'],
    ['DELETE', '/api/admin/push-tokens'],
    ['POST', '/api/admin/push-tokens/x'],
    ['GET', '/api/meetings/x/rotate-keys'],
    ['DELETE', '/api/meetings/x/ops'],
    ['GET', '/api/admin/setup/extra'],
    ['GET', '/prefix/api/admin/setup'],
  ])('answers 404 for %s %s', async (method, path) => {
    const w = setup();
    const response = await w.call(method, path, { key: ADMIN, body: {} });
    expect(response.status).toBe(404);
    expect(json(response)).toEqual({ error: 'not_found', message: 'not_found' });
  });

  it('does not match longer or differently-ended meeting paths', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    expect((await w.call('GET', `/api/meetings/${m.id}/transcript/more`, { key: m.key })).status).toBe(404);
    expect((await w.call('GET', `/api/meetings/${m.id}/unknown`, { key: m.key })).status).toBe(404);
    expect((await w.call('POST', `/api/meetings/${m.id}`, { key: m.key, body: {} })).status).toBe(404);
  });

  it('rejects bodies over 256 KB', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const body = JSON.stringify(addTopic);
    const tooBig = await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.key, body: body.padEnd(MAX_BODY_BYTES + 1) });
    expect(tooBig.status).toBe(413);
    expect(json(tooBig)).toEqual({ error: 'too_large', message: 'too_large' });
    expect(await w.meetings.listItems(m.id)).toEqual([]);
  });

  it('accepts a body of exactly 256 KB', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const body = JSON.stringify(addTopic);
    const padded = body.padEnd(MAX_BODY_BYTES - (Buffer.byteLength(body) - body.length));
    expect(Buffer.byteLength(padded)).toBe(MAX_BODY_BYTES);
    expect((await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.key, body: padded })).status).toBe(200);
  });

  it('measures the body in bytes, not characters', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const body = JSON.stringify({ editor: 'あ'.repeat(MAX_BODY_BYTES / 3), op: addTopic.op });
    expect(body.length).toBeLessThan(MAX_BODY_BYTES);
    expect((await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.key, body })).status).toBe(413);
  });

  it('answers 500 and reports unexpected failures', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    w.meetings.listItems = async () => {
      throw new Error('database down');
    };
    const response = await w.call('GET', `/api/meetings/${m.id}`, { key: m.key });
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
    const response = await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.key, body: addTopic });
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
    const response = await w.call('GET', `/api/meetings/${m.id}`, { headers: { authorization: header(m.key) } });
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
    const headers = header ? { authorization: header(m.key) } : {};
    expect((await w.call('GET', `/api/meetings/${m.id}`, { headers })).status).toBe(404);
  });
});

describe('POST /webhooks/notion/{token}', () => {
  const sign = (body: string): string => `sha256=${createHmac('sha256', TOKEN).update(body).digest('hex')}`;
  const event = JSON.stringify({
    id: 'aaaaaaaa-0000-4000-8000-000000000001',
    timestamp: '2026-01-01T00:00:00.000Z',
    type: 'page.created',
    entity: { id: PAGE, type: 'page' },
  });

  it('completes an armed handshake and then accepts signed events', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });

    const verified = await handshake(w);
    expect(verified.status).toBe(200);
    expect(json(verified)).toEqual({ ok: true, result: 'verification' });

    const accepted = await w.call('POST', w.hook.path, { body: event, headers: { 'x-notion-signature': sign(event) } });
    expect(accepted.status).toBe(200);
    expect(json(accepted)).toEqual({ ok: true, result: 'page_changed' });
    expect(await w.meetings.findMeetingIdBySource('notion:blk')).toBeDefined();
  });

  it('answers 401 for a handshake nobody armed, however often it is tried', async () => {
    const w = setup();
    await handshake(w);
    await w.config.delete('notion.verificationToken');
    for (let n = 0; n < 3; n += 1) {
      const forged = await w.call('POST', w.hook.path, { body: { verification_token: 'secret_attacker' } });
      expect(forged.status).toBe(401);
      expect(json(forged)).toEqual({ error: 'unauthorized', message: 'unauthorized' });
    }
    expect(json(await w.call('GET', '/api/admin/setup', { key: ADMIN }))).toEqual({ webhookPathConfigured: true, verificationTokenStored: false });
  });

  it('answers 401 for a forged handshake after the real one', async () => {
    const w = setup();
    await handshake(w);
    expect((await w.call('POST', w.hook.path, { body: { verification_token: 'secret_attacker' } })).status).toBe(401);
    expect(json(await w.call('GET', '/api/admin/setup', { key: ADMIN }))).toHaveProperty('verificationToken', TOKEN);
  });

  it('answers 401 for an unsigned or wrongly signed event', async () => {
    const w = setup();
    await handshake(w);
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    const unsigned = await w.call('POST', w.hook.path, { body: event });
    expect(unsigned.status).toBe(401);
    expect(json(unsigned)).toEqual({ error: 'unauthorized', message: 'unauthorized' });
    expect((await w.call('POST', w.hook.path, { body: event, headers: { 'x-notion-signature': sign(`${event} `) } })).status).toBe(401);
    expect(await w.meetings.findMeetingIdBySource('notion:blk')).toBeUndefined();
  });

  it('acknowledges a replayed event without acting on it', async () => {
    const w = setup();
    await handshake(w);
    const headers = { 'x-notion-signature': sign(event) };
    expect(json(await w.call('POST', w.hook.path, { body: event, headers }))).toEqual({ ok: true, result: 'page_changed' });
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    const replay = await w.call('POST', w.hook.path, { body: event, headers });
    expect(replay.status).toBe(200);
    expect(json(replay)).toEqual({ ok: true, result: 'ignore' });
    expect(await w.meetings.findMeetingIdBySource('notion:blk')).toBeUndefined();
  });

  it('answers 400 for a body that is not JSON', async () => {
    const w = setup();
    await arm(w);
    expect((await w.call('POST', w.hook.path, { body: 'verification_token=x' })).status).toBe(400);
  });

  it('answers 500 so that Notion retries when the page cannot be inspected', async () => {
    const w = setup();
    await handshake(w);
    w.notion.failures.findMeetingBlocks = new Error('notion down');
    const response = await w.call('POST', w.hook.path, { body: event, headers: { 'x-notion-signature': sign(event) } });
    expect(response.status).toBe(500);
    expect(w.errors).toHaveLength(1);
  });

  it('answers a plain 404 anywhere but at the secret path (second audit, N4)', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    await handshake(w);
    const headers = { 'x-notion-signature': sign(event) };
    const secret = w.hook.path.split('/').at(-1) as string;
    const elsewhere = [
      '/webhooks/notion',
      '/webhooks/notion/',
      '/webhooks/notion/guess',
      `/webhooks/notion/${secret}x`,
      `/webhooks/notion/${secret}/`,
      `/webhooks/notion/${secret}/more`,
      `/webhooks/${secret}`,
      `/webhooks/other/${secret}`,
    ];
    for (const path of elsewhere) {
      for (const body of [event, JSON.stringify({ verification_token: 'secret_attacker' }), '{oops']) {
        const response = await w.call('POST', path, { body, headers });
        expect([path, response.status]).toEqual([path, 404]);
        expect(json(response)).toEqual({ error: 'not_found', message: 'not_found' });
      }
    }
    expect((await w.call('GET', w.hook.path)).status).toBe(404);
    expect(await w.meetings.findMeetingIdBySource('notion:blk')).toBeUndefined();
    expect(json(await w.call('POST', w.hook.path, { body: event, headers }))).toEqual({ ok: true, result: 'page_changed' });
  });
});

describe('POST /api/meetings', () => {
  it('creates a push-source meeting for the admin', async () => {
    const w = setup();
    const response = await w.call('POST', '/api/meetings', { key: ADMIN, body: { title: 'Standup' } });
    expect(response.status).toBe(201);
    const { meetingId, url } = json(response) as { meetingId: string; url: string };
    expect(url).toMatch(new RegExp(`^https://board\\.example/#/m/${meetingId}/[^/]+$`));
    expect((await w.meetings.getMeeting(meetingId))?.title).toBe('Standup');
  });

  it('creates a meeting for a Notion page', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk', title: 'Planning' });
    const response = await w.call('POST', '/api/meetings', { key: ADMIN, body: { notionPage: PAGE } });
    expect(response.status).toBe(201);
    const { meetingId } = json(response) as { meetingId: string };
    expect(await w.meetings.findMeetingIdBySource('notion:blk')).toBe(meetingId);
  });

  it('answers 401 without the admin key or a push token', async () => {
    const w = setup();
    expect((await w.call('POST', '/api/meetings', { key: 'guess', body: {} })).status).toBe(401);
    expect((await w.call('POST', '/api/meetings', { body: {} })).status).toBe(401);
    expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
  });

  it('answers 404 when the Notion page has no meeting block and 409 when it already has a board', async () => {
    const w = setup();
    expect((await w.call('POST', '/api/meetings', { key: ADMIN, body: { notionPage: PAGE } })).status).toBe(404);
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    expect((await w.call('POST', '/api/meetings', { key: ADMIN, body: { notionPage: PAGE } })).status).toBe(201);
    expect((await w.call('POST', '/api/meetings', { key: ADMIN, body: { notionPage: PAGE } })).status).toBe(409);
  });

  it('answers 409 for a Notion page whose meeting is neither running nor just over', async () => {
    const w = setup();
    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk', state: 'not_started' });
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
    expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
  });
});

describe('push tokens', () => {
  async function newToken(w: World, label = 'recorder'): Promise<{ id: string; token: string }> {
    const response = await w.call('POST', '/api/admin/push-tokens', { key: ADMIN, body: { label } });
    expect(response.status).toBe(201);
    return json(response) as { id: string; token: string };
  }

  it('are created, listed and deleted by the admin', async () => {
    const w = setup();
    const made = await newToken(w, '会議室A');
    expect(made.token.startsWith(`${made.id}.`)).toBe(true);

    const listed = await w.call('GET', '/api/admin/push-tokens', { key: ADMIN });
    expect(listed.status).toBe(200);
    expect(json(listed)).toEqual({ tokens: [{ id: made.id, label: '会議室A', createdAt: '2026-01-01T00:00:00.000Z', lastUsedAt: '' }] });

    const deleted = await w.call('DELETE', `/api/admin/push-tokens/${made.id}`, { key: ADMIN });
    expect(deleted).toMatchObject({ status: 204, body: '' });
    expect(json(await w.call('GET', '/api/admin/push-tokens', { key: ADMIN }))).toEqual({ tokens: [] });
    // Idempotent.
    expect((await w.call('DELETE', `/api/admin/push-tokens/${made.id}`, { key: ADMIN })).status).toBe(204);
  });

  it('answer 401 to anyone but the admin, a push token included', async () => {
    const w = setup();
    const made = await newToken(w);
    for (const key of [undefined, 'guess', made.token]) {
      expect((await w.call('POST', '/api/admin/push-tokens', { key, body: { label: 'x' } })).status).toBe(401);
      expect((await w.call('GET', '/api/admin/push-tokens', { key })).status).toBe(401);
      expect((await w.call('DELETE', `/api/admin/push-tokens/${made.id}`, { key })).status).toBe(401);
    }
    expect(json(await w.call('GET', '/api/admin/push-tokens', { key: ADMIN }))).toMatchObject({ tokens: [{ id: made.id }] });
  });

  it.each([
    ['broken JSON', '{'],
    ['a missing label', {}],
    ['a non-string label', { label: ['x'] }],
    ['a label of 101 characters', { label: 'x'.repeat(101) }],
  ])('answer 400 for %s', async (_name, body) => {
    const w = setup();
    const response = await w.call('POST', '/api/admin/push-tokens', { key: ADMIN, body });
    expect(response.status).toBe(400);
    expect(json(response)).toEqual({ error: 'invalid', message: _name === 'broken JSON' ? 'body is not JSON' : 'invalid label' });
    expect(json(await w.call('GET', '/api/admin/push-tokens', { key: ADMIN }))).toEqual({ tokens: [] });
  });

  it('accept a label of exactly 100 characters, and an empty one', async () => {
    const w = setup();
    await newToken(w, 'x'.repeat(100));
    await newToken(w, '');
    expect(json(await w.call('GET', '/api/admin/push-tokens', { key: ADMIN }))).toMatchObject({ tokens: [{ label: 'x'.repeat(100) }, { label: '' }] });
  });

  it('create push meetings by title, and nothing else', async () => {
    const w = setup();
    const { token } = await newToken(w);
    const created = await w.call('POST', '/api/meetings', { key: token, body: { title: 'Standup' } });
    expect(created.status).toBe(201);
    const { meetingId, url } = json(created) as { meetingId: string; url: string };
    expect(await w.meetings.getMeeting(meetingId)).toMatchObject({ title: 'Standup', source: { type: 'push' } });
    // The meeting's own key does the rest; the token does not.
    expect((await w.call('GET', `/api/meetings/${meetingId}`, { key: url.split('/').at(-1) })).status).toBe(200);
    expect((await w.call('GET', `/api/meetings/${meetingId}`, { key: token })).status).toBe(404);
    expect((await w.call('GET', '/api/admin/setup', { key: token })).status).toBe(401);
    expect((await w.call('POST', '/api/admin/webhook-arm', { key: token })).status).toBe(401);
    expect((await w.call('DELETE', `/api/meetings/${meetingId}`, { key: token })).status).toBe(404);

    w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk' });
    const forbidden = await w.call('POST', '/api/meetings', { key: token, body: { notionPage: PAGE } });
    expect(forbidden.status).toBe(403);
    expect(json(forbidden)).toEqual({ error: 'forbidden', message: 'forbidden' });
    expect(await w.meetings.findMeetingIdBySource('notion:blk')).toBeUndefined();
  });

  it('answer 429 beyond 20 meetings a day', async () => {
    const w = setup();
    const { token } = await newToken(w);
    for (let n = 0; n < 20; n += 1) expect((await w.call('POST', '/api/meetings', { key: token, body: {} })).status).toBe(201);
    const limited = await w.call('POST', '/api/meetings', { key: token, body: {} });
    expect(limited.status).toBe(429);
    expect(json(limited)).toEqual({ error: 'rate_limited', message: 'rate_limited' });
  });

  it('answer 401 once deleted', async () => {
    const w = setup();
    const { id, token } = await newToken(w);
    await w.call('DELETE', `/api/admin/push-tokens/${id}`, { key: ADMIN });
    expect((await w.call('POST', '/api/meetings', { key: token, body: {} })).status).toBe(401);
  });
});

describe('GET /api/admin/setup', () => {
  it('shows the setup info to the admin only', async () => {
    const w = setup();
    await handshake(w);
    const response = await w.call('GET', '/api/admin/setup', { key: ADMIN });
    expect(response.status).toBe(200);
    // Second audit, N4: never the webhook URL, whose path is a secret.
    expect(json(response)).toEqual({ webhookPathConfigured: true, verificationTokenStored: true, verificationToken: TOKEN });
    expect(response.body).not.toContain(w.hook.path.split('/').at(-1));
    expect((await w.call('GET', '/api/admin/setup', { key: 'guess' })).status).toBe(401);
    expect((await w.call('GET', '/api/admin/setup')).status).toBe(401);
  });
});

describe('POST /api/admin/webhook-arm', () => {
  it('lets the admin, and only the admin, open the handshake window', async () => {
    const w = setup();
    expect((await w.call('POST', '/api/admin/webhook-arm', { key: 'guess' })).status).toBe(401);
    expect((await w.call('POST', '/api/admin/webhook-arm')).status).toBe(401);
    expect(await w.config.get('notion.webhookPathHash')).toBeUndefined();

    const response = await w.call('POST', '/api/admin/webhook-arm', { key: ADMIN });
    expect(response.status).toBe(200);
    const { webhookUrl, armedUntil } = json(response) as { webhookUrl: string; armedUntil: string };
    expect(armedUntil).toBe('2026-01-01T00:10:00.000Z');
    const path = webhookUrl.slice(webhookUrl.lastIndexOf('/') + 1);
    expect(webhookUrl).toBe(`https://board.example/webhooks/notion/${path}`);
    expect((await w.call('POST', `/webhooks/notion/${path}`, { body: { verification_token: TOKEN } })).status).toBe(200);
  });

  it('allows replacing the token by arming again', async () => {
    const w = setup();
    await handshake(w);
    const old = w.hook.path;
    await handshake(w, 'secret_token_2');
    expect((await w.call('POST', old, { body: { verification_token: 'secret_attacker' } })).status).toBe(404);
    expect(json(await w.call('GET', '/api/admin/setup', { key: ADMIN }))).toHaveProperty('verificationToken', 'secret_token_2');
  });
});

describe('GET /api/meetings/{id}', () => {
  it('returns the snapshot for the key', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const response = await w.call('GET', `/api/meetings/${m.id}`, { key: m.key });
    expect(response.status).toBe(200);
    expect(json(response)).toEqual({
      items: [],
      meeting: {
        id: m.id,
        title: 'Standup',
        status: 'live',
        summary: '',
        summaryLocked: false,
        nextUp: '',
        aiPaused: '',
        stopCause: '',
        usageWarning: '',
        historyTruncated: false,
        historyClearedAt: '',
        revision: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
        endedAt: '',
      },
    });
  });

  it('answers the same 404 for a wrong key and an unknown meeting, on every meeting route', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const routes: Array<[string, string, unknown?]> = [
      ['GET', ''],
      ['GET', '/transcript'],
      ['GET', '/events'],
      ['POST', '/ops', addTopic],
      ['POST', '/segments', { segments: [] }],
      ['POST', '/end'],
      ['POST', '/rotate-keys'],
      ['DELETE', ''],
    ];
    for (const [method, suffix, body] of routes) {
      const wrongKey = await w.call(method, `/api/meetings/${m.id}${suffix}`, { key: 'wrong', body });
      const noKey = await w.call(method, `/api/meetings/${m.id}${suffix}`, { body });
      const unknown = await w.call(method, `/api/meetings/ghost${suffix}`, { key: m.key, body });
      expect(wrongKey.status).toBe(404);
      expect(json(wrongKey)).toEqual({ error: 'not_found', message: 'not_found' });
      expect(unknown).toEqual(wrongKey);
      expect(noKey).toEqual(wrongKey);
    }
    expect(await w.meetings.getMeeting(m.id)).toMatchObject({ status: 'live', revision: 0, endRequested: false });
  });
});

describe('GET /api/meetings/{id}/events', () => {
  async function edited(w: World): Promise<{ id: string; key: string }> {
    const m = await pushMeeting(w);
    for (const text of ['予算', '日程', '体制']) {
      await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.key, body: { editor: 'Ann', op: { op: 'add', kind: 'topic', text } } });
    }
    return m;
  }

  it('returns the replay events from the start', async () => {
    const w = setup();
    const m = await edited(w);
    const response = await w.call('GET', `/api/meetings/${m.id}/events`, { key: m.key });
    expect(response.status).toBe(200);
    expect(json(response)).toMatchObject({
      more: false,
      events: [
        { revision: 1, by: 'Ann', at: '2026-01-01T00:00:00.000Z', items: [{ text: '予算' }] },
        { revision: 2, items: [{ text: '日程' }] },
        { revision: 3, items: [{ text: '体制' }] },
      ],
    });
  });

  it('returns only the events after the given revision', async () => {
    const w = setup();
    const m = await edited(w);
    const after = async (value: string): Promise<unknown> => {
      const response = await w.call('GET', `/api/meetings/${m.id}/events`, { key: m.key, query: { after: value } });
      expect(response.status).toBe(200);
      return (json(response) as { events: Array<{ revision: number }> }).events.map((e) => e.revision);
    };
    expect(await after('0')).toEqual([1, 2, 3]);
    expect(await after('2')).toEqual([3]);
    expect(await after('002')).toEqual([3]);
    expect(await after('3')).toEqual([]);
    expect(await after('99999999')).toEqual([]);
  });

  it.each(['', '-1', '1.5', '1e3', 'abc', ' 1', '1 ', '0x10', '1234567890123456', '100000000', '999999999999999', 'NaN', '1\n'])('answers 400 for after=%j', async (after) => {
    const w = setup();
    const m = await edited(w);
    const response = await w.call('GET', `/api/meetings/${m.id}/events`, { key: m.key, query: { after } });
    expect(response.status).toBe(400);
    expect(json(response)).toMatchObject({ error: 'invalid' });
  });
});

describe('POST /api/meetings/{id}/rotate-keys', () => {
  it('returns the new link once and kills the old key', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const response = await w.call('POST', `/api/meetings/${m.id}/rotate-keys`, { key: m.key });
    expect(response.status).toBe(200);
    const { url } = json(response) as { url: string };
    expect(url).toMatch(new RegExp(`^https://board\\.example/#/m/${m.id}/[^/]+$`));
    expect(url.split('/').at(-1)).not.toBe(m.key);
    expect(json(response)).toEqual({ url });
    expect((await w.call('GET', `/api/meetings/${m.id}`, { key: m.key })).status).toBe(404);
    expect((await w.call('POST', `/api/meetings/${m.id}/rotate-keys`, { key: m.key })).status).toBe(404);
    expect((await w.call('GET', `/api/meetings/${m.id}`, { key: url.split('/').at(-1) })).status).toBe(200);
  });

  it('works with the admin key, but answers 404 for a meeting that does not exist', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    expect((await w.call('POST', `/api/meetings/${m.id}/rotate-keys`, { key: ADMIN })).status).toBe(200);
    expect((await w.call('GET', `/api/meetings/${m.id}`, { key: m.key })).status).toBe(404);
    expect((await w.call('POST', '/api/meetings/ghost/rotate-keys', { key: ADMIN })).status).toBe(404);
  });
});

describe('DELETE /api/meetings/{id}', () => {
  it('erases the meeting and answers 204 with an empty body', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.key, body: addTopic });
    const response = await w.call('DELETE', `/api/meetings/${m.id}`, { key: m.key });
    expect(response).toMatchObject({ status: 204, body: '' });
    expect(await w.meetings.getMeeting(m.id)).toBeUndefined();
    expect(await w.meetings.listItems(m.id)).toEqual([]);
    expect(await w.meetings.listEvents(m.id, 0, 10)).toEqual([]);
    expect((await w.call('GET', `/api/meetings/${m.id}`, { key: m.key })).status).toBe(404);
    // The key is gone with the meeting.
    expect((await w.call('DELETE', `/api/meetings/${m.id}`, { key: m.key })).status).toBe(404);
  });

  it('is idempotent for the admin', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    expect((await w.call('DELETE', `/api/meetings/${m.id}`, { key: ADMIN })).status).toBe(204);
    expect((await w.call('DELETE', `/api/meetings/${m.id}`, { key: ADMIN })).status).toBe(204);
    expect((await w.call('DELETE', '/api/meetings/ghost', { key: ADMIN })).status).toBe(204);
    expect(await w.meetings.getMeeting(m.id)).toBeUndefined();
  });
});

describe('GET /api/meetings/{id}/transcript', () => {
  it('returns the current segments', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.call('POST', `/api/meetings/${m.id}/segments`, { key: m.key, body: { segments: [{ sourceId: 'a', speaker: '', text: 'hello' }] } });
    const response = await w.call('GET', `/api/meetings/${m.id}/transcript`, { key: m.key });
    expect(response.status).toBe(200);
    expect(json(response)).toEqual({ segments: [{ seq: 1, sourceId: 'a', speaker: '', text: 'hello' }], more: false });
    expect((await w.call('GET', `/api/meetings/${m.id}/transcript`, { key: 'wrong' })).status).toBe(404);
  });
});

describe('GET /api/meetings/{id}/transcript: pages', () => {
  async function meetingWithLines(w: World, count: number): Promise<{ id: string; key: string }> {
    const m = await pushMeeting(w);
    const segments = Array.from({ length: count }, (_, i) => ({ sourceId: `s${i + 1}`, speaker: '', text: `line ${i + 1}` }));
    await w.call('POST', `/api/meetings/${m.id}/segments`, { key: m.key, body: { segments } });
    return m;
  }
  const page = async (w: World, m: { id: string; key: string }, query: Record<string, string | undefined>) => {
    const response = await w.call('GET', `/api/meetings/${m.id}/transcript`, { key: m.key, query });
    const body = json(response) as { segments?: Array<{ seq: number }>; more?: boolean; error?: string; message?: string };
    return { status: response.status, seqs: body.segments?.map((s) => s.seq), more: body.more, error: body.message };
  };

  it('says whether there is more, and continues after a seq with the given page size', async () => {
    const w = setup();
    const m = await meetingWithLines(w, 5);
    expect(await page(w, m, {})).toEqual({ status: 200, seqs: [1, 2, 3, 4, 5], more: false, error: undefined });
    expect(await page(w, m, { limit: '2' })).toMatchObject({ seqs: [1, 2], more: true });
    expect(await page(w, m, { after: '2', limit: '2' })).toMatchObject({ seqs: [3, 4], more: true });
    expect(await page(w, m, { after: '4', limit: '1' })).toMatchObject({ seqs: [5], more: false });
    expect(await page(w, m, { after: '4' })).toMatchObject({ seqs: [5], more: false });
    expect(await page(w, m, { limit: '1' })).toMatchObject({ seqs: [1], more: true });
    expect(await page(w, m, { limit: '1000' })).toMatchObject({ status: 200, seqs: [1, 2, 3, 4, 5] });
  });

  it.each([['0'], ['1001'], ['-1'], ['1.5'], ['abc'], [''], ['1e2'], [' 5'], ['9999999999999999']])('answers 400 for limit=%j', async (limit) => {
    const w = setup();
    const m = await meetingWithLines(w, 2);
    expect(await page(w, m, { limit })).toMatchObject({ status: 400, error: 'invalid limit' });
  });

  it.each([['-1'], ['abc'], [''], ['1.5'], ['100000000']])('answers 400 for after=%j', async (after) => {
    const w = setup();
    const m = await meetingWithLines(w, 2);
    expect(await page(w, m, { after })).toMatchObject({ status: 400, error: 'invalid after' });
  });

  it('requires the meeting key', async () => {
    const w = setup();
    const m = await meetingWithLines(w, 2);
    expect((await w.call('GET', `/api/meetings/${m.id}/transcript`, { key: 'wrong', query: { limit: '1' } })).status).toBe(404);
  });
});

describe('POST /api/meetings/{id}/ops', () => {
  it('applies an edit and returns its outcome', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const response = await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.key, body: addTopic });
    expect(response.status).toBe(200);
    expect(json(response)).toMatchObject({ outcome: { ok: true, item: { id: 'i1', text: '予算', updatedBy: 'Ann' } } });
    expect(await w.meetings.listItems(m.id)).toHaveLength(1);
  });

  it('accepts an edit without an editor name', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const response = await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.key, body: { op: addTopic.op } });
    expect(response.status).toBe(200);
    expect(json(response)).toMatchObject({ outcome: { ok: true, item: { updatedBy: 'anonymous' } } });
  });

  it('answers 200 with the outcome for an edit that changes nothing', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const response = await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.key, body: { editor: 'Ann', op: { op: 'unlock_summary' } } });
    expect(response.status).toBe(200);
    expect(json(response)).toEqual({ outcome: { ok: false, reason: 'noop' } });
  });

  it('answers 409 with the current item on a version conflict', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.key, body: addTopic });
    const update = (text: string) => ({ editor: 'Bob', op: { op: 'update', id: 'i1', baseVersion: 1, fields: { text } } });
    await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.key, body: update('予算案') });
    const response = await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.key, body: update('費用') });
    expect(response.status).toBe(409);
    expect(json(response)).toMatchObject({ outcome: { ok: false, reason: 'conflict', current: { text: '予算案', version: 2 } } });
  });

  it('answers 400 with the outcome for a semantically invalid edit', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const response = await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.key, body: { editor: 'Ann', op: { op: 'set_summary', summary: '   ' } } });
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
    const response = await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.key, body });
    expect(response.status).toBe(400);
    expect(json(response)).toEqual({ error: 'invalid', message });
    expect(await w.meetings.listItems(m.id)).toEqual([]);
  });

  it('accepts the discussion-map ops', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const post = async (op: unknown): Promise<HttpResponse> => w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.key, body: { editor: 'Ann', op } });
    expect((await post({ op: 'add', kind: 'issue', text: 'いつ出すか' })).status).toBe(200);
    expect((await post({ op: 'add', kind: 'option', text: '金曜', parentId: 'i1' })).status).toBe(200);
    expect((await post({ op: 'update', id: 'i1', baseVersion: 1, fields: { status: 'tentative', chosen: 'i2' } })).status).toBe(200);
    expect(json(await post({ op: 'confirm', id: 'i1', baseVersion: 2 }))).toMatchObject({ outcome: { ok: true, item: { status: 'decided', confirmedBy: 'Ann' } } });
    expect(json(await post({ op: 'move', id: 'i2', pos: { x: 5, y: 6 } }))).toMatchObject({ outcome: { ok: true, item: { pos: { x: 5, y: 6 } } } });
    expect(json(await post({ op: 'react', id: 'i2', stamp: 'like', on: true }))).toMatchObject({ outcome: { item: { reactions: { like: ['Ann'] } } } });
    expect((await post({ op: 'move', id: 'i2', pos: { x: 1e9, y: 0 } })).status).toBe(400);
    expect((await post({ op: 'confirm', id: 'i1', baseVersion: 1 })).status).toBe(409);
  });

  it('never lets an editor sign as the AI', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const response = await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.key, body: { editor: 'ＡＩ', op: addTopic.op } });
    expect(json(response)).toMatchObject({ outcome: { ok: true, item: { updatedBy: 'AI（参加者）' } } });
  });
});

describe('POST /api/meetings/{id}/segments', () => {
  const segments = (n: number) => Array.from({ length: n }, (_, i) => ({ sourceId: `s${i}`, speaker: '', text: `line ${i}` }));

  it('stores pushed segments and reports how many were accepted', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const response = await w.call('POST', `/api/meetings/${m.id}/segments`, { key: m.key, body: { segments: segments(3) } });
    expect(response.status).toBe(200);
    expect(json(response)).toEqual({ accepted: 3 });
    expect(await w.meetings.listSegments(m.id)).toHaveLength(3);
  });

  it('answers 413 for more than 200 segments', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    expect((await w.call('POST', `/api/meetings/${m.id}/segments`, { key: m.key, body: { segments: segments(201) } })).status).toBe(413);
  });

  it.each([
    ['broken JSON', 'segments'],
    ['a missing segments list', {}],
    ['malformed segments', { segments: [{ sourceId: 'a' }] }],
  ])('answers 400 for %s', async (_name, body) => {
    const w = setup();
    const m = await pushMeeting(w);
    expect((await w.call('POST', `/api/meetings/${m.id}/segments`, { key: m.key, body })).status).toBe(400);
  });

  it('answers 409 "full" once the transcript cap of the meeting is reached', async () => {
    const world = createMemoryWorld();
    const app = createApp(world, defaultConfig({ adminKey: ADMIN, maxSegmentsPerMeeting: 2 }));
    const created = await app.createMeetingManually(ADMIN, {});
    const request = (count: number): HttpRequest => ({
      method: 'POST',
      path: `/api/meetings/${created.meetingId}/segments`,
      query: {},
      headers: { authorization: `Bearer ${created.url.split('/').at(-1)}` },
      body: JSON.stringify({ segments: segments(count) }),
    });
    expect((await route(app, request(2))).status).toBe(200);
    const full = await route(app, request(3));
    expect(full.status).toBe(409);
    expect(JSON.parse(full.body)).toMatchObject({ error: 'full' });
  });

  it('answers 409 once the meeting has ended', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.call('POST', `/api/meetings/${m.id}/end`, { key: m.key });
    for (const wake of w.scheduler.drain()) await w.app.tick(wake.meetingId, wake.seq);
    expect((await w.call('POST', `/api/meetings/${m.id}/segments`, { key: m.key, body: { segments: segments(1) } })).status).toBe(409);
  });
});

describe('POST /api/meetings/{id}/end', () => {
  it('accepts the request to end the meeting without needing a body; the woken tick ends it', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const response = await w.call('POST', `/api/meetings/${m.id}/end`, { key: m.key });
    expect(response.status).toBe(200);
    expect(json(response)).toEqual({ ok: true });
    expect(await w.meetings.getMeeting(m.id)).toMatchObject({ status: 'live', endRequested: true });
    const wakes = w.scheduler.drain();
    expect(wakes).toEqual([{ meetingId: m.id, delaySeconds: 0, seq: 0 }]);
    for (const wake of wakes) await w.app.tick(wake.meetingId, wake.seq);
    expect((await w.meetings.getMeeting(m.id))?.status).toBe('ended');
  });

});

describe('second audit: what a client has to handle', () => {
  const note = (text: string, more: Record<string, unknown> = {}) => ({ editor: 'Ann', op: { op: 'add', kind: 'note', text, ...more } });

  it('answers 429 with Retry-After: 1 beyond 20 writes of a meeting per second (N2)', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    for (let n = 0; n < 20; n += 1) expect((await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.key, body: note(`n${n}`) })).status).toBe(200);
    const limited = await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.key, body: note('one too many') });
    expect(limited.status).toBe(429);
    expect(json(limited)).toEqual({ error: 'rate_limited', message: 'rate_limited' });
    expect(limited.headers).toEqual({
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'retry-after': '1',
    });
    w.clock.advance(1);
    const again = await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.key, body: note('later') });
    expect(again.status).toBe(200);
    expect(again.headers).not.toHaveProperty('retry-after');
  });

  it('answers 503 with Retry-After: 1 while the AI holds the board for too long (N2)', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const meeting = await w.meetings.getMeeting(m.id);
    if (!meeting) throw new Error('no meeting');
    await w.meetings.commit({ ...meeting, writeCount: 1, aiLockUntil: '2026-01-01T00:01:00.000Z' }, 0, []);
    const busy = await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.key, body: note('a') });
    expect(busy.status).toBe(503);
    expect(json(busy)).toEqual({ error: 'busy', message: 'busy' });
    expect(busy.headers['retry-after']).toBe('1');
    // Reading is never held up, and other failures carry no Retry-After.
    expect((await w.call('GET', `/api/meetings/${m.id}`, { key: m.key })).status).toBe(200);
    expect((await w.call('GET', `/api/meetings/${m.id}`, { key: 'wrong' })).headers).not.toHaveProperty('retry-after');
  });

  it('answers 409 with the outcome for an op that does not fit on the board any more (N1)', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    const fat = 'あ'.repeat(2000);
    let last: HttpResponse | undefined;
    for (let n = 0; n < 150; n += 1) {
      w.clock.advance(1);
      last = await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.key, body: note('あ'.repeat(500), { detail: fat, rationale: fat }) });
      if (last.status !== 200) break;
    }
    expect(last?.status).toBe(409);
    expect(json(last as HttpResponse)).toEqual({ outcome: { ok: false, reason: 'full' } });
  });

  it('DELETE /api/meetings/{id}/events clears the history for a key holder (N6)', async () => {
    const w = setup();
    const m = await pushMeeting(w);
    await w.call('POST', `/api/meetings/${m.id}/ops`, { key: m.key, body: note('a') });
    expect((await w.call('DELETE', `/api/meetings/${m.id}/events`, { key: 'wrong' })).status).toBe(404);
    expect((await w.call('DELETE', `/api/meetings/${m.id}/events`)).status).toBe(404);
    expect((json(await w.call('GET', `/api/meetings/${m.id}/events`, { key: m.key })) as { events: unknown[] }).events).toHaveLength(1);

    w.clock.advance(5);
    const cleared = await w.call('DELETE', `/api/meetings/${m.id}/events`, { key: m.key });
    expect(cleared.status).toBe(200);
    expect(json(cleared)).toEqual({ historyClearedAt: '2026-01-01T00:00:05.000Z' });
    expect(json(await w.call('GET', `/api/meetings/${m.id}/events`, { key: m.key }))).toEqual({ events: [], more: false });
    const snapshot = json(await w.call('GET', `/api/meetings/${m.id}`, { key: m.key })) as { items: unknown[]; meeting: Record<string, unknown> };
    expect(snapshot.items).toHaveLength(1);
    expect(snapshot.meeting).toMatchObject({ historyClearedAt: '2026-01-01T00:00:05.000Z', historyTruncated: false });
    // The meeting itself is still deleted at its own route only.
    expect((await w.call('GET', `/api/meetings/${m.id}`, { key: m.key })).status).toBe(200);
  });
});

describe('POST /webhooks/slack/events', () => {
  function slackSetup(configured = true) {
    const world = createMemoryWorld();
    const { slackSim } = world;
    const config = defaultConfig({
      publicBaseUrl: 'https://board.example',
      adminKey: ADMIN,
      slackSigningSecret: configured ? slackSim.signingSecret : '',
      slackTeamId: slackSim.teamId,
      slackAppId: slackSim.appId,
    });
    const app = createApp(world, config);
    const errors: unknown[] = [];
    const post = (body: string, headers: Record<string, string | undefined> = slackSim.sign(body), path = '/webhooks/slack/events', method = 'POST'): Promise<HttpResponse> =>
      route(app, { method, path, query: {}, headers, body }, (error) => errors.push(error));
    return { ...world, post, errors };
  }

  it('echoes the challenge of a signed URL verification', async () => {
    const w = slackSetup();
    const response = await w.post(JSON.stringify({ type: 'url_verification', challenge: 'c-123' }));
    expect(response.status).toBe(200);
    expect(json(response)).toEqual({ challenge: 'c-123' });
  });

  it('acknowledges a signed huddle event and creates its meeting', async () => {
    const w = slackSetup();
    const ref = w.slackSim.startHuddle();
    const response = await w.post(JSON.stringify(w.slackSim.event(ref)));
    expect(response.status).toBe(200);
    expect(json(response)).toEqual({ ok: true, result: 'huddle' });
    expect(await w.meetings.listLiveMeetingIds()).toHaveLength(1);
    expect(w.slackSim.replies).toHaveLength(1);
  });

  it('acknowledges what it ignores, so that Slack does not retry it', async () => {
    const w = slackSetup();
    const response = await w.post(JSON.stringify({ type: 'event_callback', event: { type: 'reaction_added' } }));
    expect(response.status).toBe(200);
    expect(json(response)).toEqual({ ok: true, result: 'ignore' });
  });

  it('answers 401 without a valid signature, and does nothing', async () => {
    const w = slackSetup();
    const body = JSON.stringify(w.slackSim.event(w.slackSim.startHuddle()));
    const signed = w.slackSim.sign(body);
    const attempts: Array<Record<string, string | undefined>> = [
      {},
      { 'x-slack-request-timestamp': signed['x-slack-request-timestamp'] },
      { 'x-slack-signature': signed['x-slack-signature'] },
      { ...signed, 'x-slack-signature': `${signed['x-slack-signature']}0` },
      { ...signed, 'x-slack-request-timestamp': String(Number(signed['x-slack-request-timestamp']) + 1) },
    ];
    for (const headers of attempts) {
      const response = await w.post(body, headers);
      expect(response.status).toBe(401);
      expect(json(response)).toEqual({ error: 'unauthorized', message: 'unauthorized' });
    }
    expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
    expect(w.slackSim.requests).toEqual([]);
    expect(await w.config.list('')).toEqual([]);
  });

  it('answers 400 for a signed body that is not JSON', async () => {
    const w = slackSetup();
    expect((await w.post('{oops')).status).toBe(400);
  });

  it('answers 404 while Slack is not configured, whatever is sent', async () => {
    const w = slackSetup(false);
    const body = JSON.stringify(w.slackSim.event(w.slackSim.startHuddle()));
    for (const response of [await w.post(body), await w.post(body, {}), await w.post('{oops')]) {
      expect(response.status).toBe(404);
      expect(json(response)).toEqual({ error: 'not_found', message: 'not_found' });
    }
    expect(await w.meetings.listLiveMeetingIds()).toEqual([]);
  });

  it('exists at exactly that path and method', async () => {
    const w = slackSetup();
    const body = JSON.stringify({ type: 'url_verification', challenge: 'c-123' });
    for (const [method, path] of [
      ['GET', '/webhooks/slack/events'],
      ['POST', '/webhooks/slack'],
      ['POST', '/webhooks/slack/events/'],
      ['POST', '/webhooks/slack/events/more'],
      ['POST', '/api/webhooks/slack/events'],
    ] as const) {
      const response = await w.post(body, w.slackSim.sign(body), path, method);
      expect([method, path, response.status]).toEqual([method, path, 404]);
    }
  });

  it('reports nothing as an unexpected error for any of these', async () => {
    const w = slackSetup();
    await w.post('{oops');
    await w.post('{}', {});
    expect(w.errors).toEqual([]);
  });
});

describe('GET /oauth/notion/start and /oauth/notion/callback', () => {
  const WORKSPACE = 'aaaaaaaa-0000-4000-8000-00000000000a';
  const USER = 'cccccccc-0000-4000-8000-00000000000c';
  const ACCESS_TOKEN = 'ntn_ACCESS-TOKEN-do-not-leak';
  const COOKIE = '__Host-meetup-oauth';
  const SESSION = '__Host-meetup-session';
  /** The session id a response puts into the browser's cookie. */
  const sessionIn = (response: HttpResponse): string => (response.cookies?.find((cookie) => cookie.startsWith(`${SESSION}=`)) ?? '').slice(SESSION.length + 1).split(';')[0] as string;

  function oauthSetup(configured = true) {
    const world = createMemoryWorld();
    const exchanged: string[] = [];
    const notionOAuth: NotionOAuthClient = {
      authorizeUrl: (redirectUri, state) => `https://notion.example/authorize?redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}`,
      exchangeCode: async (code) => {
        exchanged.push(code);
        return { accessToken: ACCESS_TOKEN, workspaceId: WORKSPACE, userId: USER };
      },
    };
    const app = createApp({ ...world, ...(configured ? { notionOAuth } : {}) }, defaultConfig({ publicBaseUrl: 'https://board.example', adminKey: ADMIN }));
    const errors: unknown[] = [];
    const get = (path: string, query: Record<string, string | undefined> = {}, headers: Record<string, string | undefined> = {}, method = 'GET'): Promise<HttpResponse> =>
      route(app, { method, path, query, headers, body: '' }, (error) => errors.push(error));
    return { ...world, app, get, errors, exchanged };
  }
  /** The browser's first step: the state it was given (in the cookie and in the URL it is sent to). */
  async function start(w: ReturnType<typeof oauthSetup>): Promise<{ state: string; response: HttpResponse }> {
    const response = await w.get('/oauth/notion/start');
    return { response, state: new URL(response.headers.location as string).searchParams.get('state') as string };
  }

  it('start: sends the browser to Notion with a state, and gives the same state to this browser alone in a short-lived cookie', async () => {
    const w = oauthSetup();
    const { response, state } = await start(w);
    expect(response.status).toBe(302);
    expect(response.body).toBe('');
    expect(response.headers).toEqual({
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      location: `https://notion.example/authorize?redirect_uri=${encodeURIComponent('https://board.example/oauth/notion/callback')}&state=${state}`,
      'referrer-policy': 'no-referrer',
    });
    // __Host-: only this host, only over HTTPS, for every path. Not readable by scripts, sent when Notion navigates the browser back (Lax), gone after ten minutes.
    expect(response.cookies).toEqual([`${COOKIE}=${state}; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax`]);
    expect(state).not.toBe('');
    // Another browser gets another state.
    expect((await start(w)).state).not.toBe(state);
    expect(w.errors).toEqual([]);
  });

  it('callback: with the state in the query and in the cookie, signs the person in and sends the browser to the page that says so, with nothing in its URL', async () => {
    const w = oauthSetup();
    const { state } = await start(w);
    const response = await w.get('/oauth/notion/callback', { state, code: 'the-code' }, { cookie: `theme=dark; ${COOKIE}=${state}; other=1` });
    expect(response.status).toBe(302);
    expect(response.body).toBe('');
    expect(response.headers).toEqual({
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      location: 'https://board.example/connected.html',
      'referrer-policy': 'no-referrer',
    });
    // The state cookie has done its work: it is removed. The session cookie is new: this host only, HTTPS
    // only, every path, not readable by scripts, not sent with a cross-site request other than a navigation, 30 days at most.
    const session = sessionIn(response);
    expect(response.cookies).toEqual([
      `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
      `${SESSION}=${session}; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax`,
    ]);
    // 2 x 192 bits in production; here two sequential ids. Only its hash is stored.
    expect(session).toMatch(/^id-\d+id-\d+$/);
    expect(JSON.stringify(await w.config.list(''))).not.toContain(session);
    expect(w.exchanged).toEqual(['the-code']);
    const orgId = (await w.config.get(`user:notion:${USER}`)) as string;
    expect(await w.orgTokens.get(orgId, USER, 'notion')).toBe(ACCESS_TOKEN);
    expect(w.errors).toEqual([]);
  });

  it.each([
    ['without the cookie', (state: string) => ({ query: { state, code: 'c' }, headers: {} })],
    ['with the cookie of another browser', (state: string) => ({ query: { state, code: 'c' }, headers: { cookie: `${COOKIE}=${state}x` } })],
    ['with the state under another cookie name', (state: string) => ({ query: { state, code: 'c' }, headers: { cookie: `meetup-oauth=${state}` } })],
    ['with the state in a header that is not the cookie', (state: string) => ({ query: { state, code: 'c' }, headers: { 'x-cookie': `${COOKIE}=${state}`, authorization: `Bearer ${state}` } })],
    ['without the state in the query', (state: string) => ({ query: { code: 'c' }, headers: { cookie: `${COOKIE}=${state}` } })],
    ['with an error from Notion', (state: string) => ({ query: { state, code: 'c', error: 'access_denied' }, headers: { cookie: `${COOKIE}=${state}` } })],
    ['without a code', (state: string) => ({ query: { state }, headers: { cookie: `${COOKIE}=${state}` } })],
  ])('callback %s: signs nobody in, and sends the browser to the page that says so, removing the state cookie and setting no other', async (_name, request) => {
    const w = oauthSetup();
    const { state } = await start(w);
    const { query, headers } = request(state);
    const response = await w.get('/oauth/notion/callback', query, headers);
    expect(response.status).toBe(302);
    expect(response.headers.location).toBe('https://board.example/connect-failed.html');
    expect(response.cookies).toEqual([`${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`]);
    expect(response.body).toBe('');
    expect(w.exchanged).toEqual([]);
    expect(await w.config.get(`user:notion:${USER}`)).toBeUndefined();
    expect(w.errors).toEqual([]);
  });

  it('callback: a second use of the same link connects nothing', async () => {
    const w = oauthSetup();
    const { state } = await start(w);
    const request = [{ state, code: 'the-code' }, { cookie: `${COOKIE}=${state}` }] as const;
    expect((await w.get('/oauth/notion/callback', ...request)).headers.location).toBe('https://board.example/connected.html');
    expect((await w.get('/oauth/notion/callback', ...request)).headers.location).toBe('https://board.example/connect-failed.html');
    expect(w.exchanged).toEqual(['the-code']);
  });

  it('are plain 404s while the public connection is not configured, and for any other method', async () => {
    const off = oauthSetup(false);
    const unknown = await off.get('/nothing/here');
    for (const path of ['/oauth/notion/start', '/oauth/notion/callback']) {
      // Exactly what a path that does not exist answers.
      expect(await off.get(path, { state: 's', code: 'c' }, { cookie: `${COOKIE}=s` })).toEqual(unknown);
    }
    expect(unknown.status).toBe(404);
    expect(unknown.headers).toEqual({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    expect(await off.config.list('')).toEqual([]);
    const on = oauthSetup();
    const others: Array<[string, string]> = [
      ['POST', '/oauth/notion/start'],
      ['PUT', '/oauth/notion/start'],
      ['POST', '/oauth/notion/callback'],
      ['DELETE', '/oauth/notion/callback'],
      ['GET', '/oauth/notion'],
      ['GET', '/oauth/notion/start/'],
      ['GET', '/oauth/slack/start'],
      ['GET', '/api/oauth/notion/start'],
    ];
    for (const [method, path] of others) expect((await on.get(path, {}, {}, method)).status, `${method} ${path}`).toBe(404);
    expect(await on.config.list('')).toEqual([]);
  });

  it('POST /api/admin/connection-webhook-arm: lets the admin, and only the admin, make the webhook URL of the public connection, which takes its own handshake', async () => {
    const w = oauthSetup();
    const arm = (key?: string): Promise<HttpResponse> =>
      route(w.app, { method: 'POST', path: '/api/admin/connection-webhook-arm', query: {}, headers: key === undefined ? {} : { authorization: `Bearer ${key}` }, body: '' }, (error) => w.errors.push(error));
    const post = (path: string, body: unknown): Promise<HttpResponse> =>
      route(w.app, { method: 'POST', path, query: {}, headers: {}, body: JSON.stringify(body) }, (error) => w.errors.push(error));
    expect((await arm('guess')).status).toBe(401);
    expect((await arm()).status).toBe(401);
    expect(await w.config.list('')).toEqual([]);

    const armed = await arm(ADMIN);
    expect(armed.status).toBe(200);
    const { webhookUrl, armedUntil } = json(armed) as { webhookUrl: string; armedUntil: string };
    expect(armedUntil).toBe('2026-01-01T00:10:00.000Z');
    const path = webhookUrl.slice(webhookUrl.lastIndexOf('/') + 1);
    expect(webhookUrl).toBe(`https://board.example/webhooks/notion/${path}`);
    // It is not the URL of the deployment's own integration, which has none yet.
    expect(await w.config.get('notion.webhookPathHash')).toBeUndefined();
    expect((await post(`/webhooks/notion/${path}`, { verification_token: 'secret_of_the_connection' })).status).toBe(200);
    const setup = await route(w.app, { method: 'GET', path: '/api/admin/setup', query: {}, headers: { authorization: `Bearer ${ADMIN}` }, body: '' }, (error) => w.errors.push(error));
    expect(json(setup)).toEqual({
      webhookPathConfigured: false,
      verificationTokenStored: false,
      connection: { webhookPathConfigured: true, verificationTokenStored: true, verificationToken: 'secret_of_the_connection' },
    });
    expect(w.errors).toEqual([]);
  });

  it('POST /api/admin/connection-webhook-arm: is a 404 for the admin while the public connection is not configured, and 401 for anybody else', async () => {
    const w = oauthSetup(false);
    const arm = (key: string): Promise<HttpResponse> =>
      route(w.app, { method: 'POST', path: '/api/admin/connection-webhook-arm', query: {}, headers: { authorization: `Bearer ${key}` }, body: '' }, (error) => w.errors.push(error));
    expect((await arm(ADMIN)).status).toBe(404);
    expect((await arm('guess')).status).toBe(401);
    expect((await route(w.app, { method: 'GET', path: '/api/admin/connection-webhook-arm', query: {}, headers: { authorization: `Bearer ${ADMIN}` }, body: '' }, () => undefined)).status).toBe(404);
    expect(await w.config.list('')).toEqual([]);
  });

  it('no other answer carries a cookie, a location or a referrer policy', async () => {
    const w = oauthSetup();
    await start(w);
    const response = await w.get('/api/meetings/nope');
    expect(response.headers).toEqual({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    expect('cookies' in response).toBe(false);
  });

  describe('the routes of a signed-in person', () => {
    const SITE = 'https://board.example';
    const PAGE_ID = '00000000-0000-4000-8000-0000000000e1';
    const CLEARED = `${SESSION}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;

    /** A person signed in through the callback, with a page their connection can read; `as` sends a request as a page of the site would. */
    async function signedIn() {
      const w = oauthSetup();
      const { state } = await start(w);
      const session = sessionIn(await w.get('/oauth/notion/callback', { state, code: 'c' }, { cookie: `${COOKIE}=${state}` }));
      const notion = w.workspaces.notion(ACCESS_TOKEN);
      notion.sharePage(PAGE_ID);
      const orgId = (await w.config.get(`user:notion:${USER}`)) as string;
      const as = (method: string, path: string, body?: unknown, headers: Record<string, string | undefined> = {}, query: Record<string, string | undefined> = {}): Promise<HttpResponse> =>
        route(
          w.app,
          { method, path, query, headers: { cookie: `theme=dark; ${SESSION}=${session}`, origin: SITE, 'x-requested-with': 'meetup', ...headers }, body: body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body) },
          (error) => w.errors.push(error),
        );
      return { ...w, session, notion, orgId, as };
    }
    const WRITES: Array<[string, string, unknown?]> = [
      ['POST', '/api/session/sign-out'],
      ['POST', '/api/watched-pages', { page: PAGE_ID }],
      ['DELETE', `/api/watched-pages/${PAGE_ID}`],
      ['PUT', `/api/watched-pages/${PAGE_ID}/reader`, { userId: USER }],
      ['DELETE', '/api/connections/notion'],
      ['PUT', '/api/account/plan-interest', { email: 'carol@example.com' }],
      ['DELETE', '/api/account/plan-interest'],
      ['PUT', `/api/members/${USER}/role`, { role: 'owner' }],
      ['DELETE', '/api/members/somebody'],
      ['POST', '/api/members/leave'],
      ['POST', '/api/invites'],
      ['DELETE', '/api/invites/some-invite'],
      ['POST', '/api/account/rotate-links'],
      ['POST', '/api/account/deletion/cancel'],
      ['POST', '/api/account/deletion/now'],
      ['DELETE', '/api/account'],
    ];
    const READS = ['/api/me', '/api/watched-pages', '/api/my/meetings', '/api/members', '/api/invites', '/api/account/deletion'];

    it('GET /api/me: who is signed in, read from the session cookie alone', async () => {
      const w = await signedIn();
      const response = await w.as('GET', '/api/me', undefined, { origin: undefined, 'x-requested-with': undefined });
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toEqual({
        account: { id: w.orgId, plan: 'free', role: 'owner', usage: { usedSeconds: 0, meetingsUsed: 0, meetingsLimit: 5, periodEnd: '2026-01-31T15:00:00.000Z' } },
        user: { id: USER, name: '' },
        notion: { connected: true },
      });
      expect(response.headers['cache-control']).toBe('no-store');
      expect('cookies' in response).toBe(false);
      expect(w.errors).toEqual([]);
    });

    describe('PUT /api/admin/accounts/{id}/plan', () => {
      const put = (w: Awaited<ReturnType<typeof signedIn>>, id: string, body: unknown, headers: Record<string, string | undefined> = { authorization: `Bearer ${ADMIN}` }): Promise<HttpResponse> =>
        route(w.app, { method: 'PUT', path: `/api/admin/accounts/${id}/plan`, query: {}, headers, body: typeof body === 'string' ? body : JSON.stringify(body) }, (error) => w.errors.push(error));

      it('sets the plan of the account with the admin key, and /api/me shows it with its usage', async () => {
        const w = await signedIn();
        const response = await put(w, w.orgId, { plan: 'team', extraHours: 5 });
        expect(response.status).toBe(200);
        expect(JSON.parse(response.body)).toEqual({ account: { id: w.orgId, plan: 'team', extraHours: 5 } });
        expect(JSON.parse((await w.as('GET', '/api/me')).body).account).toEqual({
          id: w.orgId,
          plan: 'team',
          role: 'owner',
          usage: { usedSeconds: 0, limitSeconds: 45 * 3600, periodEnd: '2026-01-31T15:00:00.000Z' },
        });
        // Without an allowance in the body there is none.
        expect(JSON.parse((await put(w, w.orgId, { plan: 'personal' })).body)).toEqual({ account: { id: w.orgId, plan: 'personal', extraHours: 0 } });
        expect(w.errors).toEqual([]);
      });

      it('is for the admin key alone: not for nobody, not for a wrong key, not for the session of the account itself', async () => {
        const w = await signedIn();
        const session = { cookie: `${SESSION}=${w.session}`, origin: SITE, 'x-requested-with': 'meetup' };
        for (const headers of [{}, { authorization: 'Bearer wrong' }, session, { ...session, authorization: `Bearer ${w.session}` }]) {
          expect((await put(w, w.orgId, { plan: 'business' }, headers)).status).toBe(401);
        }
        expect(JSON.parse((await w.as('GET', '/api/me')).body).account.plan).toBe('free');
      });

      it.each([
        ['an unknown plan', { plan: 'gold' }, 400],
        ['no plan', { extraHours: 1 }, 400],
        ['an allowance that is no whole number of hours', { plan: 'team', extraHours: '5' }, 400],
        ['a body that is no object', '[]', 400],
        ['a body that is no JSON', 'team', 400],
      ])('answers %s with 400', async (_, body, status) => {
        const w = await signedIn();
        expect((await put(w, w.orgId, body)).status).toBe(status);
        expect(JSON.parse((await w.as('GET', '/api/me')).body).account.plan).toBe('free');
      });

      it('answers 404 for an account that does not exist, 403 for the default org, 400 for what is no id, and 404 for any other method', async () => {
        const w = await signedIn();
        expect((await put(w, 'org_nobody', { plan: 'team' })).status).toBe(404);
        expect((await put(w, 'default', { plan: 'team' })).status).toBe(403);
        expect((await put(w, 'no%20id', { plan: 'team' })).status).toBe(400);
        for (const method of ['GET', 'POST', 'DELETE']) {
          expect((await route(w.app, { method, path: `/api/admin/accounts/${w.orgId}/plan`, query: {}, headers: { authorization: `Bearer ${ADMIN}` }, body: '{"plan":"team"}' })).status, method).toBe(404);
        }
        expect((await route(w.app, { method: 'PUT', path: `/api/admin/accounts/${w.orgId}`, query: {}, headers: { authorization: `Bearer ${ADMIN}` }, body: '{"plan":"team"}' })).status).toBe(404);
      });
    });

    describe('the way from a limit to the plans', () => {
      const admin = (w: Awaited<ReturnType<typeof signedIn>>, path: string, query: Record<string, string | undefined> = {}, headers: Record<string, string | undefined> = { authorization: `Bearer ${ADMIN}` }): Promise<HttpResponse> =>
        route(w.app, { method: 'GET', path, query, headers, body: '' }, (error) => w.errors.push(error));

      it('PUT /api/account/plan-interest stores the address (200, masked in the answer and in /api/me); DELETE removes it (204)', async () => {
        const w = await signedIn();
        const put = await w.as('PUT', '/api/account/plan-interest', { email: 'carol@example.com', plan: 'team' });
        const interest = { email: 'c***@example.com', plan: 'team', registeredAt: '2026-01-01T00:00:00.000Z' };
        expect([put.status, JSON.parse(put.body)]).toEqual([200, { interest }]);
        expect(JSON.parse((await w.as('GET', '/api/me')).body).planInterest).toEqual(interest);
        expect(put.body + (await w.as('GET', '/api/me')).body).not.toContain('carol');
        const removed = await w.as('DELETE', '/api/account/plan-interest');
        expect([removed.status, removed.body]).toEqual([204, '']);
        expect('planInterest' in JSON.parse((await w.as('GET', '/api/me')).body)).toBe(false);
        expect(w.errors).toEqual([]);
      });

      it('PUT: 400 for a body that names no address, an address that is none, or a plan that is no paid plan', async () => {
        const w = await signedIn();
        for (const body of ['', '{}', 'no json', '[]', { email: 'carol' }, { email: 7 }, { email: 'carol@example.com', plan: 'free' }, { email: 'carol@example.com', plan: 7 }, { mail: 'carol@example.com' }]) {
          expect((await w.as('PUT', '/api/account/plan-interest', body)).status, JSON.stringify(body)).toBe(400);
        }
        expect((await w.as('PUT', '/api/account/plan-interest', { email: 'carol@example.com', plan: '' })).status).toBe(200);
        for (const method of ['GET', 'POST']) expect((await w.as(method, '/api/account/plan-interest', { email: 'carol@example.com' })).status, method).toBe(404);
      });

      it('GET /api/admin/plan-interest: the list with the whole address, for the admin key alone; a page follows with ?cursor', async () => {
        const w = await signedIn();
        await w.as('PUT', '/api/account/plan-interest', { email: 'carol@example.com' });
        const list = await admin(w, '/api/admin/plan-interest');
        expect([list.status, JSON.parse(list.body)]).toEqual([200, { interests: [{ accountId: w.orgId, plan: '', registeredAt: '2026-01-01T00:00:00.000Z', email: 'carol@example.com' }] }]);
        expect(list.headers['cache-control']).toBe('no-store');
        expect(JSON.parse((await admin(w, '/api/admin/plan-interest', { cursor: `${w.orgId}:${USER}` })).body)).toEqual({ interests: [] });
        expect((await admin(w, '/api/admin/plan-interest', { cursor: 'no cursor' })).status).toBe(400);
        const session = { cookie: `${SESSION}=${w.session}`, origin: SITE, 'x-requested-with': 'meetup' };
        for (const headers of [{}, { authorization: 'Bearer wrong' }, session, { ...session, authorization: `Bearer ${w.session}` }]) {
          for (const path of ['/api/admin/plan-interest', '/api/admin/funnel']) expect((await admin(w, path, {}, headers)).status).toBe(401);
        }
        expect(w.errors).toEqual([]);
      });

      it('GET /api/go/plans?from=…: sends anybody on to a fixed page of the site, and GET /api/admin/funnel counts it', async () => {
        const w = await signedIn();
        const go = (from?: string, more: Record<string, string> = {}): Promise<HttpResponse> => w.get('/api/go/plans', { from, ...more });
        const board = await go('board');
        expect([board.status, board.body, 'cookies' in board]).toEqual([302, '', false]);
        expect(board.headers).toEqual({
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          location: 'https://board.example/welcome.html#pricing',
          'referrer-policy': 'no-referrer',
        });
        expect((await go('notion')).headers.location).toBe('https://board.example/welcome.html#pricing');
        expect((await go('account')).headers.location).toBe('https://board.example/welcome.html#pricing');
        // Nothing of the request decides where it leads: an unknown origin is refused, and no other parameter is read.
        expect((await go('board', { to: 'https://evil.example', next: '//evil.example', url: 'https://evil.example' })).headers.location).toBe('https://board.example/welcome.html#pricing');
        for (const from of [undefined, '', 'https://evil.example', '//evil.example', 'boards']) {
          const refused = await go(from);
          expect([refused.status, 'location' in refused.headers], String(from)).toEqual([400, false]);
        }
        for (const method of ['POST', 'PUT', 'DELETE']) expect((await w.get('/api/go/plans', { from: 'board' }, {}, method)).status, method).toBe(404);
        await w.as('PUT', '/api/account/plan-interest', { email: 'carol@example.com' });
        const funnel = await admin(w, '/api/admin/funnel');
        const counts = { stopped: { meetings: 0, meeting_time: 0, month: 0, system: 0 }, plansOpened: { board: 2, notion: 1, account: 1 }, interest: { registered: 1, withdrawn: 0 } };
        expect([funnel.status, JSON.parse(funnel.body)]).toEqual([200, { month: '2026-01', ...counts }]);
        expect(JSON.parse((await admin(w, '/api/admin/funnel', { month: '2026-01' })).body)).toEqual({ month: '2026-01', ...counts });
        expect(JSON.parse((await admin(w, '/api/admin/funnel', { month: '2025-12' })).body).plansOpened).toEqual({ board: 0, notion: 0, account: 0 });
        expect((await admin(w, '/api/admin/funnel', { month: 'december' })).status).toBe(400);
        expect(w.errors).toEqual([]);
      });

      it('GET /api/go/plans with lang=en leads to the English pricing section, and to nothing else the request names', async () => {
        const w = oauthSetup(false);
        const go = async (lang: string): Promise<string | undefined> => (await w.get('/api/go/plans', { from: 'notion', lang })).headers.location;
        expect(await go('en')).toBe('https://board.example/welcome.en.html#pricing');
        for (const other of ['ja', 'En', '//evil.example', '../en']) expect(await go(other), other).toBe('https://board.example/welcome.html#pricing');
      });

      it('GET /api/go/plans works where nobody can sign in, too', async () => {
        const w = oauthSetup(false);
        expect((await w.get('/api/go/plans', { from: 'board' })).headers.location).toBe('https://board.example/welcome.html#pricing');
      });
    });

    it('POST /api/account/rotate-links: the owner renews the links of all boards; the body may name where to go on, and need not be there', async () => {
      const w = await signedIn();
      for (const body of [undefined, '{}', '']) {
        const response = await w.as('POST', '/api/account/rotate-links', body);
        expect([response.status, JSON.parse(response.body)]).toEqual([200, { rotated: 0, pending: 0 }]);
      }
      expect((await w.as('POST', '/api/account/rotate-links', '{"cursor":"no cursor"}')).status).toBe(400);
      expect((await w.as('POST', '/api/account/rotate-links', '{"cursor":7}')).status).toBe(400);
      expect(w.errors).toEqual([]);
    });

    describe('DELETE /api/admin/page-claims/{page id}', () => {
      const PAGE_ID = '11111111-2222-4333-8444-555555555555';
      const release = (w: Awaited<ReturnType<typeof signedIn>>, id: string, headers: Record<string, string | undefined> = { authorization: `Bearer ${ADMIN}` }): Promise<HttpResponse> =>
        route(w.app, { method: 'DELETE', path: `/api/admin/page-claims/${id}`, query: {}, headers, body: '' }, (error) => w.errors.push(error));

      it('releases the claim on the page with the admin key (204); 401 without it, 404 when nobody holds the page, 400 for what is no page id', async () => {
        const w = await signedIn();
        await w.config.set(`claim:notion:${PAGE_ID}`, JSON.stringify({ orgId: w.orgId, userId: USER }));
        expect((await release(w, PAGE_ID, {})).status).toBe(401);
        expect((await release(w, PAGE_ID, { cookie: `${SESSION}=${w.session}`, origin: SITE, 'x-requested-with': 'meetup' })).status).toBe(401);
        expect(await w.config.get(`claim:notion:${PAGE_ID}`)).toBeDefined();
        const response = await release(w, PAGE_ID);
        expect([response.status, response.body]).toEqual([204, '']);
        expect(await w.config.get(`claim:notion:${PAGE_ID}`)).toBeUndefined();
        expect((await release(w, PAGE_ID)).status).toBe(404);
        expect((await release(w, 'nothing')).status).toBe(400);
        for (const method of ['GET', 'POST', 'PUT']) {
          expect((await route(w.app, { method, path: `/api/admin/page-claims/${PAGE_ID}`, query: {}, headers: { authorization: `Bearer ${ADMIN}` }, body: '' })).status, method).toBe(404);
        }
      });
    });

    it('the session is the cookie and nothing else: not a bearer key, not a query parameter, not a body, not another cookie', async () => {
      const w = await signedIn();
      for (const path of READS) {
        expect((await w.get(path)).status, path).toBe(401);
        expect((await w.get(path, { session: w.session, [SESSION]: w.session }, { authorization: `Bearer ${w.session}` })).status, path).toBe(401);
        expect((await w.get(path, {}, { cookie: `session=${w.session}; ${COOKIE}=${w.session}` })).status, path).toBe(401);
        expect((await w.get(path, {}, { cookie: `${SESSION}=${w.session}x` })).status, path).toBe(401);
        expect(JSON.parse((await w.get(path)).body)).toEqual({ error: 'unauthorized', message: 'unauthorized' });
      }
      for (const [method, path, body] of WRITES.slice(1)) {
        expect((await w.as(method, path, body, { cookie: undefined, authorization: `Bearer ${w.session}` })).status, path).toBe(401);
      }
      // The admin key opens none of them either.
      for (const path of READS) expect((await w.get(path, {}, { authorization: `Bearer ${ADMIN}` })).status).toBe(401);
      expect((await w.as('GET', '/api/me')).status).toBe(200);
    });

    it.each(WRITES)('%s %s is forbidden (403) without the header of the site, and without the Origin of the site; nothing changes', async (method, path, body) => {
      const w = await signedIn();
      await w.as('POST', '/api/watched-pages', { page: PAGE_ID });
      for (const headers of [{ 'x-requested-with': undefined }, { 'x-requested-with': 'fetch' }, { origin: undefined }, { origin: 'https://evil.example' }, { origin: `${SITE}:8443` }, { referer: `${SITE}/`, origin: undefined }]) {
        const response = await w.as(method, path, body, headers);
        expect(response.status, JSON.stringify(headers)).toBe(403);
        expect(JSON.parse(response.body)).toEqual({ error: 'forbidden', message: 'forbidden' });
        expect('cookies' in response).toBe(false);
      }
      expect(JSON.parse((await w.as('GET', '/api/watched-pages')).body).pages).toHaveLength(1);
      expect(JSON.parse((await w.as('GET', '/api/me')).body).notion).toEqual({ connected: true });
    });

    it('the header is read under its lower-case name, as every header of a request is', async () => {
      const w = await signedIn();
      expect((await w.as('POST', '/api/watched-pages', { page: PAGE_ID }, { 'x-requested-with': undefined, 'X-Requested-With': 'meetup' })).status).toBe(403);
    });

    it('a body is looked at only after the caller: whoever is not signed in, or forges the request, learns nothing from what they sent', async () => {
      const w = await signedIn();
      for (const body of [undefined, 'page=1', { page: 'weekly' }, { page: PAGE_ID }]) {
        expect((await w.as('POST', '/api/watched-pages', body, { cookie: undefined })).status).toBe(401);
        expect((await w.as('POST', '/api/watched-pages', body, { origin: 'https://evil.example' })).status).toBe(403);
      }
    });

    it('POST /api/watched-pages registers the page named in the body, GET lists, DELETE removes the page named in the path', async () => {
      const w = await signedIn();
      const added = await w.as('POST', '/api/watched-pages', { page: `https://www.notion.so/Weekly-${PAGE_ID.replaceAll('-', '')}` });
      expect(added.status).toBe(200);
      const pages = [{ pageId: PAGE_ID, notionUrl: `https://www.notion.so/${PAGE_ID.replaceAll('-', '')}`, readerId: USER, readerName: '', needsReader: false, createdAt: w.clock.now() }];
      expect(JSON.parse(added.body)).toEqual({ pages });
      expect(JSON.parse((await w.as('GET', '/api/watched-pages')).body)).toEqual({ pages });
      const removed = await w.as('DELETE', `/api/watched-pages/${PAGE_ID}`);
      expect([removed.status, JSON.parse(removed.body)]).toEqual([200, { pages: [] }]);
      expect((await w.as('DELETE', `/api/watched-pages/${PAGE_ID}`)).status).toBe(404);
      expect(w.errors).toEqual([]);
    });

    it('GET /api/watched-pages carries the title of a page the caller\'s connection reads (as it was at Notion), and no title key for a page without one', async () => {
      const w = await signedIn();
      const other = '00000000-0000-4000-8000-0000000000e3';
      w.notion.sharePage(PAGE_ID, '週次の定例');
      w.notion.sharePage(other);
      await w.as('POST', '/api/watched-pages', { page: PAGE_ID });
      await w.as('POST', '/api/watched-pages', { page: other });
      const listed = JSON.parse((await w.as('GET', '/api/watched-pages')).body).pages as Array<{ pageId: string; title?: string }>;
      expect(listed.map((page) => [page.pageId, page.title])).toEqual([[PAGE_ID, '週次の定例'], [other, undefined]]);
      expect('title' in (listed[1] as object)).toBe(false);
      expect(w.errors).toEqual([]);
    });

    it.each([
      ['no body', undefined, 400, 'invalid'],
      ['a body that is not JSON', 'page=1', 400, 'invalid'],
      ['a body that is not an object', [PAGE_ID], 400, 'invalid'],
      ['no page', {}, 400, 'invalid'],
      ['a page that is not an id', { page: 'weekly' }, 400, 'invalid'],
      ['a page under another name', { pageId: PAGE_ID }, 400, 'invalid'],
      ['a page the connection cannot read', { page: '00000000-0000-4000-8000-0000000000e2' }, 404, 'not_found'],
    ])('POST /api/watched-pages with %s: nothing is registered', async (_what, body, status, code) => {
      const w = await signedIn();
      const response = await w.as('POST', '/api/watched-pages', body);
      expect([response.status, JSON.parse(response.body).error]).toEqual([status, code]);
      expect(JSON.parse((await w.as('GET', '/api/watched-pages')).body)).toEqual({ pages: [] });
    });

    it('POST /api/watched-pages: a page another account watches is 409 with a message that names nobody; a failing Notion is 503 with Retry-After', async () => {
      const w = await signedIn();
      await w.config.set(`claim:notion:${PAGE_ID}`, JSON.stringify({ orgId: 'org_other', userId: 'somebody' }));
      const taken = await w.as('POST', '/api/watched-pages', { page: PAGE_ID });
      expect(taken.status).toBe(409);
      expect(JSON.parse(taken.body)).toEqual({ error: 'conflict', message: 'this page cannot be registered' });
      await w.config.delete(`claim:notion:${PAGE_ID}`);
      w.clock.advance(301);
      w.notion.failures.canReadPage = new Error('notion is down');
      const busy = await w.as('POST', '/api/watched-pages', { page: PAGE_ID });
      expect([busy.status, busy.headers['retry-after'], JSON.parse(busy.body)]).toEqual([503, '1', { error: 'busy', message: 'busy' }]);
    });

    it('GET /api/my/meetings lists the caller\'s meetings, and passes the cursor of the query on', async () => {
      const w = await signedIn();
      expect([(await w.as('GET', '/api/my/meetings')).status, JSON.parse((await w.as('GET', '/api/my/meetings')).body)]).toEqual([200, { meetings: [] }]);
      const bad = await w.as('GET', '/api/my/meetings', undefined, {}, { cursor: 'nonsense' });
      expect([bad.status, JSON.parse(bad.body).error]).toEqual([400, 'invalid']);
    });

    it('POST /api/session/sign-out: 204, the cookie is taken out of the browser, and the session is over on the server', async () => {
      const w = await signedIn();
      const out = await w.as('POST', '/api/session/sign-out');
      expect([out.status, out.body, out.cookies]).toEqual([204, '', [CLEARED]]);
      expect((await w.as('GET', '/api/me')).status).toBe(401);
      // Without a session there is nothing to end, and the cookie is cleared all the same.
      const again = await w.as('POST', '/api/session/sign-out', undefined, { cookie: undefined });
      expect([again.status, again.cookies]).toEqual([204, [CLEARED]]);
      expect(w.errors).toEqual([]);
    });

    it('DELETE /api/connections/notion: 204, the connection is gone, the session and its cookie stay', async () => {
      const w = await signedIn();
      const gone = await w.as('DELETE', '/api/connections/notion');
      expect([gone.status, gone.body]).toEqual([204, '']);
      expect('cookies' in gone).toBe(false);
      expect(await w.orgTokens.get(w.orgId, USER, 'notion')).toBeUndefined();
      expect(JSON.parse((await w.as('GET', '/api/me')).body).notion).toEqual({ connected: false });
    });

    /** The same person signs in again in the same browser (the session of before is over, or is replaced). */
    async function signInAgain(w: Awaited<ReturnType<typeof signedIn>>) {
      const { state } = await start(w);
      const session = sessionIn(await w.get('/oauth/notion/callback', { state, code: 'c' }, { cookie: `${COOKIE}=${state}` }));
      return (method: string, path: string, body?: unknown): Promise<HttpResponse> => w.as(method, path, body, { cookie: `${SESSION}=${session}` });
    }

    it('DELETE /api/account schedules the deletion: 200 with the date and the number of boards, the cookie is taken out of the browser, every session is over; the pages stay claimed', async () => {
      const w = await signedIn();
      await w.as('POST', '/api/watched-pages', { page: PAGE_ID });
      const preview = await w.as('GET', '/api/account/deletion');
      expect([preview.status, JSON.parse(preview.body)]).toEqual([200, { boards: 0, more: false }]);
      const scheduled = await w.as('DELETE', '/api/account');
      expect([scheduled.status, scheduled.cookies]).toEqual([200, [CLEARED]]);
      expect(JSON.parse(scheduled.body)).toEqual({ deletion: { scheduledAt: w.clock.now(), purgeAt: '2026-01-31T00:00:00.000Z' }, boards: 0, more: false });
      expect((await w.as('GET', '/api/me')).status).toBe(401);
      expect(await w.config.get(`claim:notion:${PAGE_ID}`)).toBeDefined();
      expect(await w.orgTokens.get(w.orgId, USER, 'notion')).toBeUndefined();
    });

    it('POST /api/account/deletion/cancel: 204 and the session stays; POST /api/account/deletion/now: 204, the cookie is taken out, nothing of the account is left; both 409 when no deletion is scheduled', async () => {
      const w = await signedIn();
      await w.as('POST', '/api/watched-pages', { page: PAGE_ID });
      for (const path of ['/api/account/deletion/cancel', '/api/account/deletion/now']) {
        const early = await w.as('POST', path);
        expect([early.status, JSON.parse(early.body)]).toEqual([409, { error: 'conflict', message: 'no deletion is scheduled' }]);
      }
      await w.as('DELETE', '/api/account');
      let as = await signInAgain(w);
      expect(JSON.parse((await as('GET', '/api/me')).body).account.deletion).toEqual({ scheduledAt: w.clock.now(), purgeAt: '2026-01-31T00:00:00.000Z', boards: 0, more: false });
      const waiting = await as('GET', '/api/watched-pages');
      expect([waiting.status, JSON.parse(waiting.body)]).toEqual([409, { error: 'conflict', message: 'the deletion of the account is scheduled' }]);
      const cancelled = await as('POST', '/api/account/deletion/cancel');
      expect([cancelled.status, cancelled.body, 'cookies' in cancelled]).toEqual([204, '', false]);
      expect(JSON.parse((await as('GET', '/api/watched-pages')).body).pages).toHaveLength(1);
      await as('DELETE', '/api/account');
      as = await signInAgain(w);
      const gone = await as('POST', '/api/account/deletion/now');
      expect([gone.status, gone.body, gone.cookies]).toEqual([204, '', [CLEARED]]);
      expect((await as('GET', '/api/me')).status).toBe(401);
      expect(await w.config.get(`claim:notion:${PAGE_ID}`)).toBeUndefined();
      expect(await w.config.get(`user:notion:${USER}`)).toBeUndefined();
      expect(await w.orgTokens.get(w.orgId, USER, 'notion')).toBeUndefined();
      expect(w.errors).toEqual([]);
    });

    it('PUT /api/watched-pages/:id/reader makes the member named in the body the reader of the page named in the path', async () => {
      const w = await signedIn();
      await w.as('POST', '/api/watched-pages', { page: PAGE_ID });
      const handed = await w.as('PUT', `/api/watched-pages/${PAGE_ID}/reader`, { userId: USER });
      expect([handed.status, JSON.parse(handed.body).pages.map((page: { pageId: string; readerId: string }) => [page.pageId, page.readerId])]).toEqual([200, [[PAGE_ID, USER]]]);
      // Whoever the body does not name as `userId`, or names nobody, is no member; another page is not the account's.
      for (const body of [undefined, 'userId', {}, { user: USER }, { userId: 'somebody' }]) expect((await w.as('PUT', `/api/watched-pages/${PAGE_ID}/reader`, body)).status).toBe(404);
      expect((await w.as('PUT', '/api/watched-pages/00000000-0000-4000-8000-0000000000e2/reader', { userId: USER })).status).toBe(404);
      expect((await w.as('POST', `/api/watched-pages/${PAGE_ID}/reader`, { userId: USER })).status).toBe(404);
    });

    it('GET /api/members lists the members; PUT /api/members/:id/role and DELETE /api/members/:id name the member in the path; POST /api/members/leave leaves', async () => {
      const w = await signedIn();
      const listed = await w.as('GET', '/api/members');
      const members = [{ id: USER, name: '', role: 'owner', joinedAt: w.clock.now() }];
      expect([listed.status, JSON.parse(listed.body)]).toEqual([200, { members }]);
      const same = await w.as('PUT', `/api/members/${USER}/role`, { role: 'owner' });
      expect([same.status, JSON.parse(same.body)]).toEqual([200, { members }]);
      for (const body of [undefined, {}, { role: 'admin' }, { Role: 'owner' }]) expect((await w.as('PUT', `/api/members/${USER}/role`, body)).status).toBe(400);
      expect((await w.as('PUT', '/api/members/somebody/role', { role: 'owner' })).status).toBe(404);
      // An account needs an owner: its only one can neither step down nor leave. Removing oneself is not what the route is for.
      const down = await w.as('PUT', `/api/members/${USER}/role`, { role: 'member' });
      expect([down.status, JSON.parse(down.body)]).toEqual([409, { error: 'conflict', message: 'the account needs an owner' }]);
      const left = await w.as('POST', '/api/members/leave');
      expect([left.status, 'cookies' in left]).toEqual([409, false]);
      expect((await w.as('DELETE', `/api/members/${USER}`)).status).toBe(400);
      expect((await w.as('DELETE', '/api/members/somebody')).status).toBe(404);
      // A second owner (stored by hand here): now the first one may leave, and is signed out.
      await w.config.forOrg(w.orgId).set('member:colleague', JSON.stringify({ role: 'owner', name: 'Dan', joinedAt: w.clock.now() }));
      const removed = await w.as('DELETE', '/api/members/colleague');
      expect([removed.status, JSON.parse(removed.body)]).toEqual([200, { members }]);
      await w.config.forOrg(w.orgId).set('member:colleague', JSON.stringify({ role: 'owner', name: 'Dan', joinedAt: w.clock.now() }));
      const gone = await w.as('POST', '/api/members/leave');
      expect([gone.status, gone.body, gone.cookies]).toEqual([204, '', [CLEARED]]);
      expect((await w.as('GET', '/api/me')).status).toBe(401);
      expect(w.errors).toEqual([]);
    });

    it('POST /api/invites makes an invite link (201, shown once), GET lists what is outstanding without it, DELETE /api/invites/:id revokes', async () => {
      const w = await signedIn();
      const made = await w.as('POST', '/api/invites');
      const { invite, url } = JSON.parse(made.body);
      expect(made.status).toBe(201);
      expect(invite).toEqual({ id: expect.any(String), createdAt: w.clock.now(), expiresAt: '2026-01-08T00:00:00.000Z' });
      expect(url).toMatch(/^https:\/\/board\.example\/account\.html#join=[\w-]+$/);
      const listed = await w.as('GET', '/api/invites');
      expect([listed.status, JSON.parse(listed.body)]).toEqual([200, { invites: [invite] }]);
      expect(listed.body).not.toContain(url.split('=')[1]);
      const revoked = await w.as('DELETE', `/api/invites/${invite.id}`);
      expect([revoked.status, JSON.parse(revoked.body)]).toEqual([200, { invites: [] }]);
      expect((await w.as('DELETE', `/api/invites/${invite.id}`)).status).toBe(404);
    });

    it('POST /api/join begins the sign-in of an invited person: the answer names where to go at Notion, the state is a cookie, and the callback ends on the account screen', async () => {
      const w = await signedIn();
      const token = (JSON.parse((await w.as('POST', '/api/invites')).body).url as string).split('#join=')[1] as string;
      // No session is needed (whoever holds the link), but a page of this site must ask.
      const begun = await w.as('POST', '/api/join', { invite: token }, { cookie: undefined });
      expect(begun.status).toBe(200);
      const [cookie] = begun.cookies as [string];
      const state = cookie.slice(`${COOKIE}=`.length, cookie.indexOf(';'));
      expect(cookie).toBe(`${COOKIE}=${state}; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax`);
      expect(JSON.parse(begun.body)).toEqual({ url: `https://notion.example/authorize?redirect_uri=${encodeURIComponent('https://board.example/oauth/notion/callback')}&state=${state}` });
      expect(begun.body).not.toContain(token);
      for (const headers of [{ 'x-requested-with': undefined }, { origin: 'https://evil.example' }, { origin: undefined }]) {
        const forged = await w.as('POST', '/api/join', { invite: token }, { cookie: undefined, ...headers });
        expect([forged.status, 'cookies' in forged]).toEqual([403, false]);
      }
      for (const body of [undefined, 'invite', {}, { invite: 7 }, { invite: 'no token!' }, { token }]) expect((await w.as('POST', '/api/join', body)).status).toBe(400);
      expect((await w.as('POST', '/api/join', { invite: `${token}x` })).status).toBe(404);
      expect((await w.get('/api/join')).status).toBe(404);
      // Back from Notion (the person here is a member already: signed in, on the account screen).
      const back = await w.get('/oauth/notion/callback', { state, code: 'c' }, { cookie: `${COOKIE}=${state}` });
      expect([back.status, back.headers.location]).toEqual([302, 'https://board.example/account.html?join=joined']);
      expect(back.cookies).toHaveLength(2);
      // An invitation that is gone by the time the person is back: nobody is signed in, and the screen is told why.
      const second = await w.as('POST', '/api/join', { invite: token }, { cookie: undefined });
      const secondState = (second.cookies as [string])[0].slice(`${COOKIE}=`.length, (second.cookies as [string])[0].indexOf(';'));
      await w.config.delete((await w.config.list('invite:'))[0]?.key as string);
      const refused = await w.get('/oauth/notion/callback', { state: secondState, code: 'c' }, { cookie: `${COOKIE}=${secondState}` });
      expect([refused.status, refused.headers.location, refused.cookies]).toEqual([302, 'https://board.example/account.html?join=invite', [`${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`]]);
      expect(w.errors).toEqual([]);
    });

    it('no answer of these routes holds the session id or the token, and no method but the documented one reaches them', async () => {
      const w = await signedIn();
      const answers = [await w.as('POST', '/api/watched-pages', { page: PAGE_ID })];
      for (const path of READS) answers.push(await w.as('GET', path));
      for (const [method, path, body] of [...WRITES.slice(1), WRITES[0] as [string, string]]) answers.push(await w.as(method, path, body));
      const said = JSON.stringify(answers.map((answer) => [answer.body, answer.headers, answer.cookies]));
      expect(said).not.toContain(w.session);
      expect(said).not.toContain(ACCESS_TOKEN);
      for (const [method, path] of [['POST', '/api/me'], ['DELETE', '/api/me'], ['GET', '/api/session/sign-out'], ['PUT', '/api/watched-pages'], ['DELETE', '/api/watched-pages'], ['POST', '/api/my/meetings'], ['GET', '/api/connections/notion'], ['GET', '/api/account'], ['POST', '/api/account']] as const) {
        expect((await w.as(method, path)).status, `${method} ${path}`).toBe(404);
      }
    });

    it('where the public connection is not configured, every one of them is a plain 404', async () => {
      const w = oauthSetup(false);
      for (const path of READS) expect((await w.get(path)).status, path).toBe(404);
      for (const [method, path] of WRITES) expect((await w.get(path, {}, { origin: SITE, 'x-requested-with': 'meetup' }, method)).status, path).toBe(404);
    });
  });
});
