import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { NOTION_VERSION } from '../adapters/notion-http.js';
import { defaultConfig } from '../app/config.js';
import { verifySignature } from '../core/notion.js';
import type { NotionGateway } from '../core/ports.js';
import type { BoardPatch, BoardSnapshot } from '../core/types.js';
import { FakeNotion, RecordingLogger, ScriptedSummarizer } from './memory.js';
import { startLocalServer } from './server.js';
import type { LocalServer, LocalServerOptions } from './server.js';

const ADMIN = 'admin-key';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let sandbox: string;
let webRoot: string;
const servers: LocalServer[] = [];
const clients: WebSocket[] = [];

beforeAll(async () => {
  sandbox = await mkdtemp(path.join(tmpdir(), 'meet-up-local-'));
  webRoot = path.join(sandbox, 'web');
  await mkdir(path.join(webRoot, 'assets'), { recursive: true });
  await writeFile(path.join(sandbox, 'secret.txt'), 'outside the web root');
  await writeFile(path.join(webRoot, 'index.html'), '<!doctype html><title>board</title>');
  await writeFile(path.join(webRoot, 'styles.css'), 'body{}');
  await writeFile(path.join(webRoot, 'config.json'), '{"apiBaseUrl":"https://deployed.example"}');
  await writeFile(path.join(webRoot, 'data.bin'), 'bin');
  await writeFile(path.join(webRoot, 'assets/app.js'), 'console.log(1)');
  await writeFile(path.join(webRoot, 'assets/app.js.map'), '{}');
  await writeFile(path.join(webRoot, 'assets/index.html'), 'nested index');
});

afterAll(async () => {
  await rm(sandbox, { recursive: true, force: true });
});

afterEach(async () => {
  for (const client of clients.splice(0)) client.terminate();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** A fast server: 1 scheduled second = 10 ms, lines are summarized at once, an ended recording ends the meeting at once. */
async function start(options: Partial<LocalServerOptions> = {}): Promise<LocalServer & { log: RecordingLogger }> {
  const log = new RecordingLogger();
  const server = await startLocalServer({
    webRoot,
    msPerSecond: 10,
    log,
    ...options,
    config: {
      adminKey: ADMIN,
      pollIntervalSeconds: 1,
      summarize: { minChars: 1, maxWaitSeconds: 0 },
      lifecycle: { ...defaultConfig().lifecycle, settleSeconds: 0 },
      ...options.config,
    },
  });
  servers.push(server);
  return { ...server, log };
}

interface Answer {
  status: number;
  type: string | null;
  headers: Headers;
  text: string;
  json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

async function call(server: LocalServer, method: string, pathname: string, body?: unknown, key?: string): Promise<Answer> {
  const response = await fetch(server.url + pathname, {
    method,
    headers: key === undefined ? {} : { authorization: `Bearer ${key}` },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await response.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, type: response.headers.get('content-type'), headers: response.headers, text, json };
}

interface Live {
  pageId: string;
  blockId: string;
  meetingId: string;
  key: string;
}

/** A simulated Notion meeting that the app has detected through a signed webhook. */
async function detectedMeeting(server: LocalServer): Promise<Live> {
  const { pageId, blockId } = (await call(server, 'POST', '/dev/meetings', {})).json as Record<string, string>;
  await call(server, 'POST', '/dev/webhook', { pageId });
  const link = server.world.notion.boardLinks.find((l) => l.blockId === blockId);
  const [, meetingId, key] = /#\/m\/([^/]+)\/([^/]+)$/.exec(String(link?.editUrl)) as RegExpExecArray;
  return { pageId: pageId as string, blockId: blockId as string, meetingId: meetingId as string, key: key as string };
}

async function pushMeeting(server: LocalServer): Promise<{ meetingId: string; editKey: string; viewKey: string }> {
  const { json } = await call(server, 'POST', '/api/meetings', { title: 'Push' }, ADMIN);
  return { meetingId: json.meetingId, editKey: json.editUrl.split('/').at(-1), viewKey: json.viewUrl.split('/').at(-1) };
}

function socketFor(server: LocalServer, meetingId: string, key: string, pathname = ''): WebSocket {
  const client = new WebSocket(`${pathname ? server.url.replace('http', 'ws') + pathname : server.wsUrl}?meetingId=${meetingId}&key=${key}`);
  client.on('error', () => {}); // refused handshakes are asserted through their own events
  clients.push(client);
  return client;
}

async function openSocket(server: LocalServer, meetingId: string, key: string): Promise<{ client: WebSocket; patches: BoardPatch[] }> {
  const client = socketFor(server, meetingId, key);
  const patches: BoardPatch[] = [];
  client.on('message', (data) => patches.push(JSON.parse(String(data)) as BoardPatch));
  await once(client, 'open');
  return { client, patches };
}

/** The HTTP status a refused WebSocket handshake was answered with. */
async function refusal(client: WebSocket): Promise<number> {
  const [, response] = (await once(client, 'unexpected-response')) as [unknown, { statusCode: number }];
  return response.statusCode;
}

const snapshot = async (server: LocalServer, live: { meetingId: string; key: string }): Promise<BoardSnapshot> =>
  (await call(server, 'GET', `/api/meetings/${live.meetingId}`, undefined, live.key)).json as BoardSnapshot;

const addTopic = { editor: 'Ann', op: { op: 'add', kind: 'topic', text: '予算' } };
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('local server: addresses', () => {
  it('listens on a free local port and reports its HTTP and WebSocket URLs', async () => {
    const server = await start();
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:[1-9]\d+$/);
    expect(server.wsUrl).toBe(`${server.url.replace('http', 'ws')}/ws`);
    expect((await call(server, 'GET', '/')).status).toBe(200);
  });

  it('listens on the requested port and interface', async () => {
    const first = await start();
    const port = Number(new URL(first.url).port);
    await servers.pop()?.close();
    const second = await start({ port, host: 'localhost' });
    expect(second.url).toBe(`http://localhost:${port}`);
    expect((await call(second, 'GET', '/')).status).toBe(200);
  });

  it('fails to start when the port is taken', async () => {
    const first = await start();
    await expect(startLocalServer({ webRoot, port: Number(new URL(first.url).port) })).rejects.toThrow(/EADDRINUSE/);
  });

  it('builds board links from its own URL unless a public base URL is configured', async () => {
    const own = await start();
    const { json } = await call(own, 'POST', '/api/meetings', {}, ADMIN);
    expect(json.editUrl).toMatch(new RegExp(`^${own.url}/#/m/${json.meetingId}/`));

    const proxied = await start({ config: { publicBaseUrl: 'https://board.example' } });
    expect((await call(proxied, 'POST', '/api/meetings', {}, ADMIN)).json.viewUrl).toMatch(/^https:\/\/board\.example\/#\/m\//);
  });
});

describe('local server: web board files', () => {
  it('serves index.html for the root', async () => {
    const answer = await call(await start(), 'GET', '/');
    expect(answer).toMatchObject({ status: 200, type: 'text/html; charset=utf-8', text: '<!doctype html><title>board</title>' });
    expect(answer.headers.get('cache-control')).toBe('no-store');
  });

  it('serves index.html of a sub directory', async () => {
    expect((await call(await start(), 'GET', '/assets/')).text).toBe('nested index');
  });

  it.each([
    ['/assets/app.js', 'text/javascript; charset=utf-8', 'console.log(1)'],
    ['/styles.css', 'text/css; charset=utf-8', 'body{}'],
    ['/assets/app.js.map', 'application/json; charset=utf-8', '{}'],
    ['/index.html', 'text/html; charset=utf-8', '<!doctype html><title>board</title>'],
    ['/data.bin', 'application/octet-stream', 'bin'],
  ])('serves %s as %s', async (pathname, type, text) => {
    expect(await call(await start(), 'GET', pathname)).toMatchObject({ status: 200, type, text });
  });

  it('ignores the query string', async () => {
    expect((await call(await start(), 'GET', '/styles.css?v=2')).text).toBe('body{}');
  });

  it.each(['/missing.js', '/assets', '/%E0%A4%A'])('answers 404 for %s', async (pathname) => {
    const answer = await call(await start(), 'GET', pathname);
    expect(answer).toMatchObject({ status: 404, type: 'application/json; charset=utf-8', json: { error: 'not_found' } });
    expect(answer.headers.get('cache-control')).toBe('no-store');
  });

  it('never serves files outside the web root', async () => {
    const server = await start();
    expect((await call(server, 'GET', '/%2e%2e%2fsecret.txt')).status).toBe(404);
    expect((await call(server, 'GET', '/assets/%2e%2e%2f%2e%2e%2fsecret.txt')).status).toBe(404);
  });

  it('generates config.json pointing the board at the same origin, whatever the build wrote', async () => {
    const answer = await call(await start(), 'GET', '/config.json');
    expect(answer).toMatchObject({ status: 200, type: 'application/json; charset=utf-8', json: { apiBaseUrl: '', wsUrl: '' } });
  });

  it('rejects other methods on files', async () => {
    const server = await start();
    expect(await call(server, 'POST', '/index.html')).toMatchObject({ status: 405, json: { error: 'method_not_allowed' } });
    expect((await call(server, 'POST', '/config.json')).status).toBe(405);
  });

  it('answers 500 and logs when a request cannot be handled at all', async () => {
    const server = await start();
    expect(await call(server, 'GET', '//')).toMatchObject({ status: 500, type: 'application/json; charset=utf-8', json: { error: 'internal' } });
    expect(server.log.entries).toEqual([expect.objectContaining({ level: 'error', data: { error: expect.stringContaining('Invalid URL') } })]);
    expect((await call(server, 'GET', '/')).status).toBe(200);
  });
});

describe('local server: API', () => {
  it('routes /api requests (method, path, bearer key, body) to the app', async () => {
    const server = await start();
    const meeting = await pushMeeting(server);
    const added = await call(server, 'POST', `/api/meetings/${meeting.meetingId}/ops`, addTopic, meeting.editKey);
    expect(added).toMatchObject({ status: 200, json: { outcome: { ok: true, item: { text: '予算', updatedBy: 'Ann' } } } });
    const board = await snapshot(server, { meetingId: meeting.meetingId, key: meeting.viewKey });
    expect(board).toMatchObject({ access: 'view', meeting: { title: 'Push' }, items: [{ text: '予算' }] });
  });

  it('answers unknown API paths and bad keys like production', async () => {
    const server = await start();
    expect(await call(server, 'GET', '/api/nothing')).toMatchObject({ status: 404, json: { error: 'not_found' } });
    expect((await call(server, 'POST', '/api/meetings', {}, 'wrong')).status).toBe(401);
  });

  it('answers CORS preflights on any path', async () => {
    const answer = await call(await start(), 'OPTIONS', '/index.html');
    expect(answer.status).toBe(204);
    expect(answer.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('routes /webhooks requests to the app: an unsigned event is rejected', async () => {
    const server = await start();
    const event = { type: 'page.content_updated', entity: { id: 'p1', type: 'page' } };
    expect(await call(server, 'POST', '/webhooks/notion', event)).toMatchObject({ status: 401, json: { error: 'unauthorized' } });
  });

  it('answers 500 and logs the cause when the app fails unexpectedly', async () => {
    const server = await start();
    server.world.meetings.getMeeting = async () => {
      throw new Error('disk on fire');
    };
    expect(await call(server, 'GET', '/api/meetings/m1', undefined, 'k')).toMatchObject({ status: 500, json: { error: 'internal' } });
    expect(server.log.entries).toEqual([expect.objectContaining({ level: 'error', data: { error: 'Error: disk on fire' } })]);
  });
});

describe('local server: Notion simulator controls (/dev)', () => {
  it('creates a page with a meeting-notes block that is being transcribed', async () => {
    const server = await start();
    const before = Date.now();
    const { status, json } = await call(server, 'POST', '/dev/meetings', '');
    expect(status).toBe(200);
    expect(json).toEqual({ pageId: expect.stringMatching(UUID), blockId: expect.stringMatching(UUID) });
    expect(json.pageId).not.toBe(json.blockId);
    const [block] = await server.world.notion.findMeetingBlocks(json.pageId);
    expect(block).toMatchObject({ pageId: json.pageId, blockId: json.blockId, title: 'ミーティング', state: 'in_progress' });
    expect(Date.parse(String(block?.lastActivityAt))).toBeGreaterThanOrEqual(before);
    expect(Date.parse(String(block?.lastActivityAt))).toBeLessThanOrEqual(Date.now());
  });

  it('creates the page with the given ids and title', async () => {
    const server = await start();
    const { json } = await call(server, 'POST', '/dev/meetings', { pageId: 'page-1', blockId: 'block-1', title: '週次定例' });
    expect(json).toEqual({ pageId: 'page-1', blockId: 'block-1' });
    expect(await server.world.notion.findMeetingBlocks('page-1')).toMatchObject([{ blockId: 'block-1', title: '週次定例' }]);
  });

  it('delivers a correctly signed Notion webhook through the real route, after the verification handshake', async () => {
    const server = await start();
    const { json: created } = await call(server, 'POST', '/dev/meetings', { title: '計画' });
    const { status, json } = await call(server, 'POST', '/dev/webhook', { pageId: created.pageId });

    expect(status).toBe(200);
    expect(json).toEqual({
      event: {
        id: expect.stringMatching(UUID),
        timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
        type: 'page.content_updated',
        entity: { id: created.pageId, type: 'page' },
        data: { updated_blocks: [{ id: created.blockId, type: 'block' }] },
        workspace_id: 'local-workspace',
        subscription_id: 'local-subscription',
        integration_id: 'local-integration',
        attempt_number: 1,
        api_version: NOTION_VERSION,
      },
      signature: expect.stringMatching(/^sha256=[0-9a-f]{64}$/),
      status: 200,
      response: { ok: true, result: 'page_changed' },
    });
    // The app learnt the signing secret from the handshake, and the event is signed with it.
    const { verificationToken } = (await call(server, 'GET', '/api/admin/setup', undefined, ADMIN)).json;
    expect(verificationToken).toMatch(/^secret_.{20,}$/);
    expect(verifySignature(JSON.stringify(json.event), json.signature, verificationToken)).toBe(true);
    // Detection went through: the meeting exists and its board link was posted to the page.
    const state = await call(server, 'GET', '/dev/state');
    expect(state).toMatchObject({ status: 200, json: { boardLinks: [{ pageId: created.pageId, blockId: created.blockId }] } });
    const [, meetingId, key] = /#\/m\/([^/]+)\/([^/]+)$/.exec(state.json.boardLinks[0].editUrl) as RegExpExecArray;
    expect(await snapshot(server, { meetingId: String(meetingId), key: String(key) })).toMatchObject({ access: 'edit', meeting: { title: '計画' } });
  });

  it('detects a meeting once, however often the webhook repeats', async () => {
    const server = await start();
    const live = await detectedMeeting(server);
    expect((await call(server, 'POST', '/dev/webhook', { pageId: live.pageId })).json.status).toBe(200);
    expect((await call(server, 'GET', '/dev/state')).json.boardLinks).toHaveLength(1);
  });

  it('uses a different signing secret per server', async () => {
    const tokens = [];
    for (const server of [await start(), await start()]) {
      await call(server, 'POST', '/dev/webhook', { pageId: 'p' });
      tokens.push((await call(server, 'GET', '/api/admin/setup', undefined, ADMIN)).json.verificationToken);
    }
    expect(tokens[0]).not.toBe(tokens[1]);
  });

  it('reports the rejection when the app already trusts another webhook secret', async () => {
    const server = await start();
    await call(server, 'POST', '/webhooks/notion', { verification_token: 'secret_of_someone_else' });
    const { json: created } = await call(server, 'POST', '/dev/meetings', {});
    const { json } = await call(server, 'POST', '/dev/webhook', { pageId: created.pageId });
    expect(json).toMatchObject({ status: 401, response: { error: 'unauthorized' } });
    expect(server.world.notion.boardLinks).toEqual([]);
  });

  it('appends transcript lines, with or without a speaker', async () => {
    const server = await start();
    await call(server, 'POST', '/dev/meetings', { pageId: 'p', blockId: 'b' });
    const first = await call(server, 'POST', '/dev/transcript', { blockId: 'b', speaker: '田中', text: 'こんにちは' });
    const second = await call(server, 'POST', '/dev/transcript', { blockId: 'b', text: 'どうも' });
    expect(first).toMatchObject({ status: 200, json: { sourceId: 'b-s1' } });
    expect(second.json).toEqual({ sourceId: 'b-s2' });
    expect((await server.world.notion.fetchTranscript('b')).segments).toEqual([
      { sourceId: 'b-s1', speaker: '田中', text: 'こんにちは' },
      { sourceId: 'b-s2', speaker: '', text: 'どうも' },
    ]);
  });

  it('rewrites a transcript line', async () => {
    const server = await start();
    await call(server, 'POST', '/dev/meetings', { pageId: 'p', blockId: 'b' });
    await call(server, 'POST', '/dev/transcript', { blockId: 'b', text: 'きんようび' });
    const edited = await call(server, 'POST', '/dev/transcript/edit', { blockId: 'b', sourceId: 'b-s1', text: '金曜日' });
    expect(edited).toMatchObject({ status: 200, json: { ok: true } });
    expect((await server.world.notion.fetchTranscript('b')).segments).toMatchObject([{ sourceId: 'b-s1', text: '金曜日' }]);
  });

  it('ends the recording', async () => {
    const server = await start();
    await call(server, 'POST', '/dev/meetings', { pageId: 'p', blockId: 'b' });
    server.world.notion.updateBlock('b', { lastActivityAt: '' });
    const before = Date.now();
    expect(await call(server, 'POST', '/dev/end', { blockId: 'b' })).toMatchObject({ status: 200, json: { ok: true } });
    const [block] = await server.world.notion.findMeetingBlocks('p');
    expect(block?.state).toBe('ended');
    expect(Date.parse(String(block?.lastActivityAt))).toBeGreaterThanOrEqual(before);
  });

  it.each([
    ['POST', '/dev/transcript', { text: 'x' }, 'blockId is required'],
    ['POST', '/dev/transcript', { blockId: 'b' }, 'text is required'],
    ['POST', '/dev/transcript', { blockId: 'b', text: '' }, 'text is required'],
    ['POST', '/dev/transcript', { blockId: 'b', text: 'x', speaker: 7 }, 'speaker must be a string'],
    ['POST', '/dev/transcript', { blockId: ['b'], text: 'x' }, 'blockId must be a string'],
    ['POST', '/dev/transcript/edit', { blockId: 'b', text: 'x' }, 'sourceId is required'],
    ['POST', '/dev/transcript/edit', { blockId: 'b', sourceId: 'b-s1' }, 'text is required'],
    ['POST', '/dev/transcript/edit', { sourceId: 'b-s1', text: 'x' }, 'blockId is required'],
    ['POST', '/dev/end', {}, 'blockId is required'],
    ['POST', '/dev/webhook', {}, 'pageId is required'],
    ['POST', '/dev/meetings', { title: 1 }, 'title must be a string'],
    ['POST', '/dev/meetings', { pageId: 1 }, 'pageId must be a string'],
    ['POST', '/dev/meetings', { blockId: 1 }, 'blockId must be a string'],
    ['POST', '/dev/meetings', '{not json', 'body is not JSON'],
    ['POST', '/dev/meetings', '"text"', 'body is not a JSON object'],
    ['POST', '/dev/meetings', 'null', 'body is not a JSON object'],
  ])('rejects a malformed request: %s %s %j', async (method, pathname, body, error) => {
    const server = await start();
    await call(server, 'POST', '/dev/meetings', { pageId: 'p', blockId: 'b' });
    await call(server, 'POST', '/dev/transcript', { blockId: 'b', text: 'line' });
    const answer = await call(server, method, pathname, body);
    expect(answer).toMatchObject({ status: 400, type: 'application/json; charset=utf-8', json: { error } });
  });

  it.each([
    ['POST', '/dev/transcript', { blockId: 'nope', text: 'x' }, 'unknown meeting block nope'],
    ['POST', '/dev/transcript/edit', { blockId: 'b', sourceId: 'nope', text: 'x' }, 'unknown transcript segment nope'],
    ['POST', '/dev/end', { blockId: 'nope' }, 'unknown meeting block nope'],
    ['POST', '/dev/nothing', {}, 'unknown dev endpoint'],
    ['GET', '/dev/meetings', undefined, 'unknown dev endpoint'],
    ['POST', '/dev/state', {}, 'unknown dev endpoint'],
  ])('answers 404 for what the simulator does not know: %s %s %j', async (method, pathname, body, error) => {
    const server = await start();
    await call(server, 'POST', '/dev/meetings', { pageId: 'p', blockId: 'b' });
    expect(await call(server, method, pathname, body)).toMatchObject({ status: 404, json: { error } });
  });
});

describe('local server: tick queue and sweep controls (/dev)', () => {
  const lastSeq = async (server: LocalServer, live: Live): Promise<number | undefined> =>
    (await server.world.meetings.getMeeting(live.meetingId))?.lastSeq;

  it('loses the queued tick of one meeting on POST /dev/chain/kill: that meeting is no longer polled, others are', async () => {
    const server = await start();
    const dead = await detectedMeeting(server);
    const alive = await detectedMeeting(server);
    await pause(50); // several polls of both meetings

    expect((await call(server, 'POST', '/dev/chain/kill', { meetingId: dead.meetingId })).json).toEqual({ dropped: 1 });
    expect((await call(server, 'POST', '/dev/chain/kill', { meetingId: dead.meetingId })).json).toEqual({ dropped: 0 });

    server.world.notion.appendTranscript(dead.blockId, 'unheard');
    server.world.notion.appendTranscript(alive.blockId, 'heard');
    await vi.waitFor(async () => expect(await lastSeq(server, alive)).toBe(1));
    await pause(100);
    expect(await lastSeq(server, dead)).toBe(0);
    expect((await server.world.meetings.getMeeting(dead.meetingId))?.status).toBe('live');
  });

  it('needs the meeting id to lose a tick', async () => {
    const server = await start();
    expect(await call(server, 'POST', '/dev/chain/kill', {})).toMatchObject({ status: 400, json: { error: 'meetingId is required' } });
  });

  it('repairs a dead tick chain on POST /dev/sweep once the chain has been silent for long enough', async () => {
    // Real seconds here (the clock is not scaled): silent for 0.05 + 0.05 s, lease 0.1 s.
    const server = await start({ msPerSecond: 1000, config: { pollIntervalSeconds: 0.05, chainStaleSeconds: 0.05, tickLeaseSeconds: 0.1 } });
    const live = await detectedMeeting(server);
    await pause(120);
    await call(server, 'POST', '/dev/chain/kill', { meetingId: live.meetingId });
    server.world.notion.appendTranscript(live.blockId, '金曜に決定');
    await pause(150);
    expect(await lastSeq(server, live)).toBe(0);

    expect(await call(server, 'POST', '/dev/sweep')).toMatchObject({ status: 200, json: { created: 0 } });

    await vi.waitFor(async () => expect((await snapshot(server, live)).items).toMatchObject([{ text: '金曜に決定' }]));
    // The chain runs by itself again.
    server.world.notion.appendTranscript(live.blockId, '場所は未定');
    await vi.waitFor(async () => expect(await lastSeq(server, live)).toBe(2));
  });

  it('detects meetings the webhook missed on POST /dev/sweep and reports how many', async () => {
    const server = await start();
    const { blockId } = (await call(server, 'POST', '/dev/meetings', {})).json as Record<string, string>;
    await call(server, 'POST', '/dev/meetings', {});

    expect((await call(server, 'POST', '/dev/sweep')).json).toEqual({ created: 2 });

    expect(server.world.notion.boardLinks.map((link) => link.blockId)).toContain(blockId);
    expect((await call(server, 'POST', '/dev/sweep')).json).toEqual({ created: 0 });
  });
});

describe('local server: WebSocket', () => {
  it('pushes board patches to connected browsers of that meeting', async () => {
    const server = await start();
    const meeting = await pushMeeting(server);
    const other = await pushMeeting(server);
    const viewer = await openSocket(server, meeting.meetingId, meeting.viewKey);
    const editor = await openSocket(server, meeting.meetingId, meeting.editKey);
    const elsewhere = await openSocket(server, other.meetingId, other.editKey);

    await call(server, 'POST', `/api/meetings/${meeting.meetingId}/ops`, addTopic, meeting.editKey);

    await vi.waitFor(() => expect(viewer.patches.length + editor.patches.length).toBe(2));
    expect(viewer.patches).toEqual(editor.patches);
    expect(viewer.patches[0]).toMatchObject({ type: 'patch', meetingId: meeting.meetingId, revision: 1, items: [{ text: '予算' }] });
    expect(elsewhere.patches).toEqual([]);
  });

  it('refuses the handshake for a wrong key, a missing meeting or another path', async () => {
    const server = await start();
    const meeting = await pushMeeting(server);
    expect(await refusal(socketFor(server, meeting.meetingId, 'wrong-key'))).toBe(404);
    expect(await refusal(socketFor(server, 'no-such-meeting', meeting.editKey))).toBe(404);
    expect(await refusal(socketFor(server, meeting.meetingId, meeting.editKey, '/socket'))).toBe(404);
    expect(await server.world.connections.listConnections(meeting.meetingId)).toEqual([]);
  });

  it('forgets a connection when the browser goes away', async () => {
    const server = await start();
    const meeting = await pushMeeting(server);
    const { client } = await openSocket(server, meeting.meetingId, meeting.editKey);
    expect(await server.world.connections.listConnections(meeting.meetingId)).toHaveLength(1);
    client.close();
    await vi.waitFor(async () => expect(await server.world.connections.listConnections(meeting.meetingId)).toEqual([]));
  });

  it('reports a connection without a live socket as gone, so the app drops it', async () => {
    const server = await start();
    const meeting = await pushMeeting(server);
    await server.world.connections.addConnection(meeting.meetingId, 'ghost');
    const { patches } = await openSocket(server, meeting.meetingId, meeting.editKey);

    await call(server, 'POST', `/api/meetings/${meeting.meetingId}/ops`, addTopic, meeting.editKey);

    await vi.waitFor(() => expect(patches).toHaveLength(1));
    expect(await server.world.connections.listConnections(meeting.meetingId)).toHaveLength(1);
    expect(server.log.entries).toEqual([]);
  });

  it('drops every live socket on POST /dev/disconnect and accepts reconnects', async () => {
    const server = await start();
    const meeting = await pushMeeting(server);
    const first = await openSocket(server, meeting.meetingId, meeting.editKey);
    const second = await openSocket(server, meeting.meetingId, meeting.viewKey);
    const closed = [once(first.client, 'close'), once(second.client, 'close')];

    expect(await call(server, 'POST', '/dev/disconnect')).toMatchObject({ status: 200, json: { closed: 2 } });
    await Promise.all(closed);
    await vi.waitFor(async () => expect(await server.world.connections.listConnections(meeting.meetingId)).toEqual([]));
    expect((await call(server, 'POST', '/dev/disconnect')).json).toEqual({ closed: 0 });

    const again = await openSocket(server, meeting.meetingId, meeting.editKey);
    await call(server, 'POST', `/api/meetings/${meeting.meetingId}/ops`, addTopic, meeting.editKey);
    await vi.waitFor(() => expect(again.patches).toHaveLength(1));
    expect(first.patches).toEqual([]);
  });

  it('survives a client that breaks the WebSocket protocol', async () => {
    const server = await start();
    const meeting = await pushMeeting(server);
    const raw = connect(Number(new URL(server.url).port), '127.0.0.1');
    raw.on('error', () => {});
    raw.write(
      `GET /ws?meetingId=${meeting.meetingId}&key=${meeting.editKey} HTTP/1.1\r\nHost: local\r\nUpgrade: websocket\r\n` +
        'Connection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
    );
    const [handshake] = (await once(raw, 'data')) as [Buffer];
    expect(String(handshake)).toContain('101 Switching Protocols');
    expect(await server.world.connections.listConnections(meeting.meetingId)).toHaveLength(1);

    raw.write(Buffer.from([0x81, 0x01, 0x41])); // an unmasked client frame is a protocol error
    await vi.waitFor(async () => expect(await server.world.connections.listConnections(meeting.meetingId)).toEqual([]));
    raw.destroy();
    expect((await call(server, 'GET', '/')).status).toBe(200);
  });

  it('drops the socket when the handshake cannot be processed', async () => {
    const server = await start();
    const meeting = await pushMeeting(server);
    server.world.meetings.getMeeting = async () => {
      throw new Error('disk on fire');
    };
    const client = socketFor(server, meeting.meetingId, meeting.editKey);
    const [error] = (await once(client, 'error')) as [Error];
    expect(error.message).toMatch(/socket hang up|ECONNRESET/);
    expect((await call(server, 'GET', '/')).status).toBe(200);
  });
});

describe('local server: the whole loop', () => {
  it('summarizes transcript lines appended in the simulator and pushes the result, using the demo summarizer', async () => {
    const server = await start();
    const live = await detectedMeeting(server);
    const { patches } = await openSocket(server, live.meetingId, live.key);

    await call(server, 'POST', '/dev/transcript', { blockId: live.blockId, speaker: '田中', text: 'リリースは金曜に決定です。' });

    await vi.waitFor(() => expect(patches.flatMap((p) => p.items)).toMatchObject([{ kind: 'decision', text: 'リリースは金曜に決定です。' }]));
    const board = await snapshot(server, live);
    expect(board.items).toMatchObject([{ kind: 'decision', origin: 'ai' }]);
    expect(board.meeting.summary).toContain('決定事項 1 件');
    expect(server.log.entries.filter((entry) => entry.level !== 'info')).toEqual([]);
  });

  it('ends the meeting when the simulated recording ends', async () => {
    const server = await start();
    const live = await detectedMeeting(server);
    await call(server, 'POST', '/dev/transcript', { blockId: live.blockId, text: '以上です。' });
    await call(server, 'POST', '/dev/end', { blockId: live.blockId });
    await vi.waitFor(async () => expect((await snapshot(server, live)).meeting.status).toBe('ended'));
  });

  it('uses the given summarizer and Notion gateway instead of the built-in ones', async () => {
    const summarizer = new ScriptedSummarizer();
    summarizer.fallback = { summary: 'scripted', ops: [] };
    const notion = new FakeNotion();
    notion.addMeetingBlock({ pageId: 'p', blockId: 'b', title: 'Real' });
    notion.appendTranscript('b', 'hello');
    const server = await start({ summarizer, notion });

    const { json } = await call(server, 'POST', '/api/meetings', { notionPage: '11111111222243338444555555555555' }, ADMIN);
    expect(json).toEqual({ error: 'not_found', message: 'not_found' });
    notion.addMeetingBlock({ pageId: '11111111-2222-4333-8444-555555555555', blockId: 'b2', title: 'Real' });
    notion.appendTranscript('b2', 'hello');
    const created = (await call(server, 'POST', '/api/meetings', { notionPage: '11111111222243338444555555555555' }, ADMIN)).json;
    const live = { meetingId: created.meetingId as string, key: created.editUrl.split('/').at(-1) as string };

    await vi.waitFor(async () => expect((await snapshot(server, live)).meeting.summary).toBe('scripted'));
    expect(notion.boardLinks).toHaveLength(1);
    expect(server.world.notion.boardLinks).toEqual([]);
  });

  it('waits the scheduled delay, scaled by msPerSecond, between polls', async () => {
    let polls = 0;
    const simulator = new FakeNotion();
    simulator.addMeetingBlock({ pageId: 'p', blockId: 'b' });
    const notion: NotionGateway = {
      listRecentMeetingBlocks: (limit) => simulator.listRecentMeetingBlocks(limit),
      findMeetingBlocks: (pageId) => simulator.findMeetingBlocks(pageId),
      postBoardLink: (pageId, blockId, links) => simulator.postBoardLink(pageId, blockId, links),
      fetchTranscript: (blockId) => {
        polls += 1;
        return simulator.fetchTranscript(blockId);
      },
    };
    const server = await start({ notion, msPerSecond: 150, config: { pollIntervalSeconds: 2 } });
    await server.app.detectPage('p');

    await vi.waitFor(() => expect(polls).toBe(1));
    await pause(150);
    expect(polls).toBe(1);
    await vi.waitFor(() => expect(polls).toBe(2));
  });

  it('runs in real time by default', async () => {
    const server = await startLocalServer({ webRoot, config: { pollIntervalSeconds: 0.2 } });
    servers.push(server);
    const live = await detectedMeeting(server);
    await pause(50); // the immediate first poll has run; the next one is due 200 ms later
    server.world.notion.appendTranscript(live.blockId, 'first');
    await pause(50);
    expect((await server.world.meetings.getMeeting(live.meetingId))?.lastSeq).toBe(0);
    await vi.waitFor(async () => expect((await server.world.meetings.getMeeting(live.meetingId))?.lastSeq).toBe(1));
  });

  it('logs a failing tick and delivers it again once its lease has run out, like a queue', async () => {
    const server = await start({ config: { tickLeaseSeconds: 0.1 } });
    const original = server.world.meetings.getMeeting.bind(server.world.meetings);
    const live = await detectedMeeting(server);
    const failures = () => server.log.entries.filter((entry) => entry.level === 'error');
    server.world.meetings.getMeeting = async () => {
      throw new Error('disk on fire');
    };
    await vi.waitFor(() => expect(failures()).toHaveLength(1));
    expect(failures()[0]?.data).toEqual({ meetingId: live.meetingId, seq: expect.any(Number), error: 'Error: disk on fire' });
    await pause(150);
    expect(failures().length).toBeGreaterThanOrEqual(2);
    expect(failures().length).toBeLessThanOrEqual(3);

    // Once the fault is gone the redelivered tick is accepted and the meeting is polled again.
    server.world.meetings.getMeeting = original;
    await call(server, 'POST', '/dev/transcript', { blockId: live.blockId, text: '金曜に決定' });
    await vi.waitFor(async () => expect((await snapshot(server, live)).items).toMatchObject([{ text: '金曜に決定' }]));
  });

  it('closes live sockets and stops ticking when closed', async () => {
    const server = await start({ msPerSecond: 100 });
    const live = await detectedMeeting(server);
    const { client } = await openSocket(server, live.meetingId, live.key);
    const closed = once(client, 'close');

    servers.pop();
    await server.close();

    await closed;
    await expect(fetch(server.url)).rejects.toThrow();
    server.world.notion.appendTranscript(live.blockId, 'after close');
    await pause(250);
    expect((await server.world.meetings.getMeeting(live.meetingId))?.lastSeq).toBe(0);
  });
});
