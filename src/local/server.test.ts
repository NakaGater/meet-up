import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { NOTION_VERSION } from '../adapters/notion-http.js';
import { defaultConfig, MAX_BODY_BYTES } from '../app/config.js';
import { verifySignature } from '../core/notion.js';
import type { NotionGateway } from '../core/ports.js';
import { meeting as fixtureMeeting } from '../core/fixture.test.helper.js';
import type { BoardSnapshot, Meeting, ServerMessage } from '../core/types.js';
import { FakeNotion, RecordingLogger, ScriptedSummarizer } from './memory.js';
import { isLoopback, LOCAL_WORKSPACE_ID, MAX_WS_FRAME_BYTES, OAUTH_SIM_CLIENT_ID, pageHeaders, SECURITY_HEADERS, startLocalServer } from './server.js';
import type { LocalServer, LocalServerOptions } from './server.js';

/** The user of an org whose connection is meant, where a test is not about users. */
const U = 'user-1';

const ADMIN = 'local-admin-key-0123456789-0123456789';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PAGE = '11111111-2222-4333-8444-555555555555';
const BLOCK = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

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
  await writeFile(path.join(webRoot, 'manifest.json'), '{"name":"board"}');
  await writeFile(path.join(webRoot, 'icon.svg'), '<svg/>');
  await writeFile(path.join(webRoot, 'icon.png'), 'png');
  await writeFile(path.join(webRoot, 'favicon.ico'), 'ico');
  await writeFile(path.join(webRoot, 'assets/app.js'), 'console.log(1)');
  await writeFile(path.join(webRoot, 'assets/app.js.map'), '{}');
  await writeFile(path.join(webRoot, 'assets/index.html'), 'nested index');
});

afterAll(async () => {
  await rm(sandbox, { recursive: true, force: true });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const client of clients.splice(0)) client.terminate();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

type Started = LocalServer & { log: RecordingLogger; port: number };

/** A fast server: 1 scheduled second = 10 ms, lines are summarized at once, an ended recording ends the meeting at once. */
async function start(options: Partial<LocalServerOptions> = {}): Promise<Started> {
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
  return { ...server, log, port: Number(new URL(server.url).port) };
}

interface Answer {
  status: number;
  type: string | undefined;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

interface CallOptions {
  body?: unknown;
  key?: string;
  /** Extra request headers (`host` replaces the one of the server's URL). */
  headers?: Record<string, string>;
}

/** One HTTP request, sent exactly as given (no client-side path normalization, any Host). */
function send(server: LocalServer, method: string, pathname: string, options: CallOptions = {}): Promise<Answer> {
  const { body, key, headers = {} } = options;
  const payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: '127.0.0.1',
        port: new URL(server.url).port,
        method,
        path: pathname,
        agent: false,
        headers: { ...(key === undefined ? {} : { authorization: `Bearer ${key}` }), ...headers },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: unknown;
          try {
            json = JSON.parse(text);
          } catch {
            json = undefined;
          }
          resolve({ status: response.statusCode as number, type: response.headers['content-type'], headers: response.headers, text, json });
        });
      },
    );
    request.on('error', reject);
    request.end(payload);
  });
}

const call = (server: LocalServer, method: string, pathname: string, body?: unknown, key?: string): Promise<Answer> =>
  send(server, method, pathname, { body, key });

interface Live {
  pageId: string;
  blockId: string;
  meetingId: string;
  key: string;
}

const linkParts = (url: unknown): { meetingId: string; key: string } => {
  const [, meetingId, key] = /#\/m\/([^/]+)\/([^/]+)$/.exec(String(url)) as RegExpExecArray;
  return { meetingId: meetingId as string, key: key as string };
};

/** A simulated Notion meeting that the app has detected through a signed webhook. */
async function detectedMeeting(server: LocalServer): Promise<Live> {
  const { pageId, blockId } = (await call(server, 'POST', '/dev/meetings', {})).json as Record<string, string>;
  await call(server, 'POST', '/dev/webhook', { pageId });
  const link = server.world.notion.boardLinks.find((l) => l.blockId === blockId);
  return { pageId: pageId as string, blockId: blockId as string, ...linkParts(link?.url) };
}

async function pushMeeting(server: LocalServer): Promise<{ meetingId: string; key: string }> {
  const { json } = await call(server, 'POST', '/api/meetings', { title: 'Push' }, server.adminKey);
  return linkParts(json.url);
}

interface Client {
  socket: WebSocket;
  messages: ServerMessage[];
  /** Resolves with the close code. */
  closed: Promise<number>;
}

/** An open WebSocket that has not authenticated yet. */
async function openSocket(server: LocalServer, options: { origin?: string; headers?: Record<string, string>; pathname?: string } = {}): Promise<Client> {
  const socket = new WebSocket(`${server.url.replace('http', 'ws')}${options.pathname ?? '/ws'}`, { origin: options.origin, headers: options.headers });
  socket.on('error', () => {}); // refused handshakes are asserted through their own events
  clients.push(socket);
  const messages: ServerMessage[] = [];
  socket.on('message', (data) => messages.push(JSON.parse(String(data)) as ServerMessage));
  const closed = once(socket, 'close').then(([code]) => code as number);
  await once(socket, 'open');
  return { socket, messages, closed };
}

const authFrame = (meeting: { meetingId: string; key: string }, name = 'Ann'): string =>
  JSON.stringify({ type: 'auth', meetingId: meeting.meetingId, key: meeting.key, name });

/** A WebSocket that has authenticated for the meeting; `messages` holds what arrived after `auth_ok`. */
async function joined(server: LocalServer, meeting: { meetingId: string; key: string }, name = 'Ann'): Promise<Client & { peer: string }> {
  const client = await openSocket(server);
  client.socket.send(authFrame(meeting, name));
  await vi.waitFor(() => expect(client.messages).toHaveLength(1));
  const [reply] = client.messages.splice(0);
  if (reply?.type !== 'auth_ok') throw new Error('expected auth_ok');
  return { ...client, peer: reply.peer };
}

/** The HTTP status a refused WebSocket handshake was answered with. */
async function refusal(server: LocalServer, options: { origin?: string; headers?: Record<string, string>; pathname?: string }): Promise<number> {
  const socket = new WebSocket(`${server.url.replace('http', 'ws')}${options.pathname ?? '/ws'}`, { origin: options.origin, headers: options.headers });
  socket.on('error', () => {});
  clients.push(socket);
  const [, response] = (await once(socket, 'unexpected-response')) as [unknown, { statusCode: number }];
  return response.statusCode;
}

const snapshot = async (server: LocalServer, live: { meetingId: string; key: string }): Promise<BoardSnapshot> =>
  (await call(server, 'GET', `/api/meetings/${live.meetingId}`, undefined, live.key)).json as BoardSnapshot;

const addTopic = { editor: 'Ann', op: { op: 'add', kind: 'topic', text: '予算' } };
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const TOPIC_LINE = '次の議題は、リリース時期です。';

describe('local server: addresses', () => {
  it('listens on a free loopback port and reports its HTTP and WebSocket URLs', async () => {
    const server = await start();
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(server.wsUrl).toBe(`${server.url.replace('http', 'ws')}/ws`);
    expect((await call(server, 'GET', '/')).status).toBe(200);
  });

  it('listens on the requested port', async () => {
    const probe = await start();
    const { port } = probe;
    servers.pop();
    await probe.close();
    const server = await start({ port });
    expect(server.url).toBe(`http://127.0.0.1:${port}`);
    expect((await call(server, 'GET', '/')).status).toBe(200);
  });

  it('fails to start when the port is taken', async () => {
    const first = await start();
    await expect(startLocalServer({ webRoot, port: first.port })).rejects.toThrow(/EADDRINUSE/);
  });

  it('builds board links from its own URL unless a public base URL is configured', async () => {
    const own = await start();
    expect((await call(own, 'POST', '/api/meetings', {}, ADMIN)).json.url).toMatch(new RegExp(`^${own.url}/#/m/`));
    const configured = await start({ config: { publicBaseUrl: 'http://localhost:9999' } });
    expect((await call(configured, 'POST', '/api/meetings', {}, ADMIN)).json.url).toMatch(/^http:\/\/localhost:9999\/#\/m\//);
  });
});

describe('local server: admin key (SEC-7)', () => {
  it('makes up a key per run that opens the admin API', async () => {
    const first = await startLocalServer({ webRoot });
    const second = await startLocalServer({ webRoot });
    servers.push(first, second);
    expect(first.adminKey).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(second.adminKey).not.toBe(first.adminKey);
    expect((await call(first, 'GET', '/api/admin/setup', undefined, first.adminKey)).status).toBe(200);
    expect((await call(first, 'GET', '/api/admin/setup', undefined, second.adminKey)).status).toBe(401);
    expect((await call(first, 'GET', '/api/admin/setup', undefined, 'dev-admin')).status).toBe(401);
  });

  it('uses a configured key instead', async () => {
    const server = await start();
    expect(server.adminKey).toBe(ADMIN);
    expect((await call(server, 'GET', '/api/admin/setup', undefined, ADMIN)).status).toBe(200);
  });

  it('refuses to start with a key shorter than 32 characters, and keeps nothing listening', async () => {
    const probe = await start();
    const { port } = probe;
    servers.pop();
    await probe.close();
    await expect(startLocalServer({ webRoot, port, config: { adminKey: 'x'.repeat(31) } })).rejects.toThrow(/admin key/);
    const server = await start({ port, config: { adminKey: 'x'.repeat(32) } });
    expect((await call(server, 'GET', '/api/admin/setup', undefined, 'x'.repeat(32))).status).toBe(200);
  });

  it('turns the admin API off for an empty key', async () => {
    const server = await start({ config: { adminKey: '' } });
    expect(server.adminKey).toBe('');
    expect((await call(server, 'GET', '/api/admin/setup', undefined, '')).status).toBe(401);
  });
});

describe('local server: Host allowlist (SEC-7)', () => {
  it.each([['127.0.0.1'], ['localhost'], ['[::1]'], ['LocalHost']])('answers requests sent to %s and its port', async (name) => {
    const server = await start();
    expect((await send(server, 'GET', '/', { headers: { host: `${name}:${server.port}` } })).status).toBe(200);
  });

  it.each([
    ['another site', () => 'evil.example'],
    ['another site on our port', (port: number) => `evil.example:${port}`],
    ['our name without the port', () => 'localhost'],
    ['our name with another port', (port: number) => `127.0.0.1:${port + 1}`],
    ['a name that only starts like ours', (port: number) => `localhost:${port}.evil.example`],
  ])('answers 421 to a request for %s, whatever the path', async (_name, host) => {
    const server = await start();
    for (const [method, pathname] of [['GET', '/'], ['GET', '/config.json'], ['POST', '/api/meetings'], ['POST', '/dev/meetings'], ['OPTIONS', '/api/meetings']]) {
      const answer = await send(server, method as string, pathname as string, { key: ADMIN, body: method === 'POST' ? {} : undefined, headers: { host: host(server.port) } });
      expect(answer).toMatchObject({ status: 421, type: 'application/json; charset=utf-8', json: { error: 'misdirected_request' } });
    }
    expect(await server.world.meetings.listLiveMeetingIds()).toEqual([]);
    expect(await server.world.notion.listRecentMeetingBlocks(10)).toEqual([]);
  });
});

describe('local server: response headers (SEC-6, SEC-7)', () => {
  it('sends the security headers of production', () => {
    expect(SECURITY_HEADERS).toEqual({
      'content-security-policy':
        "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'permissions-policy':
        'accelerometer=(), autoplay=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), midi=(), payment=(), usb=(), browsing-topics=()',
    });
  });

  it.each([
    ['GET', '/', 200],
    ['GET', '/assets/app.js', 200],
    ['GET', '/config.json', 200],
    ['GET', '/nope', 404],
    ['POST', '/', 405],
    ['GET', '/api/meetings/ghost', 404],
    ['POST', '/api/meetings', 201],
    ['OPTIONS', '/api/meetings', 204],
    ['POST', '/webhooks/notion/unknown', 404],
    ['POST', '/dev/meetings', 200],
    ['GET', '/dev/nope', 404],
  ])('puts them on the answer to %s %s (%i), and never a CORS header', async (method, pathname, status) => {
    const server = await start();
    const answer = await send(server, method, pathname, { key: ADMIN, body: method === 'POST' ? {} : undefined, headers: { origin: server.url } });
    expect(answer.status).toBe(status);
    expect(answer.headers).toMatchObject(SECURITY_HEADERS);
    expect(Object.keys(answer.headers).filter((name) => name.startsWith('access-control-'))).toEqual([]);
  });

  it('puts them on a 421 too', async () => {
    const server = await start();
    expect((await send(server, 'GET', '/', { headers: { host: 'evil.example' } })).headers).toMatchObject(SECURITY_HEADERS);
  });
});

describe('local server: the demo of the landing page in a frame of the landing page', () => {
  const OWN = "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'";

  it.each([[undefined], [['https://www.notion.so']]])('lets the site itself, and nobody else, show demo.html in a frame (allowed origins of the board: %j)', async (frameAncestors) => {
    for (const name of ['demo.html', 'welcome.html', 'demo.htm', 'mydemo.html']) await writeFile(path.join(webRoot, name), '<!doctype html><title>page</title>');
    await mkdir(path.join(webRoot, 'demo.html.d'), { recursive: true });
    await writeFile(path.join(webRoot, 'demo.html.d', 'index.html'), '<!doctype html><title>page</title>');
    await writeFile(path.join(webRoot, 'demo.html.d', 'demo.html'), '<!doctype html><title>page</title>');
    const server = await start(frameAncestors ? { frameAncestors } : {});
    const demo = await send(server, 'GET', '/demo.html');
    expect(demo.status).toBe(200);
    expect(demo.headers).toMatchObject({ ...SECURITY_HEADERS, 'content-security-policy': OWN, 'x-frame-options': 'SAMEORIGIN' });
    // The page that shows it, and every other page, is framed by nobody.
    for (const pathname of ['/welcome.html', '/mydemo.html']) expect((await send(server, 'GET', pathname)).headers).toMatchObject(SECURITY_HEADERS);
    expect((await send(server, 'GET', '/demo.htm')).headers['x-frame-options']).not.toBe('SAMEORIGIN');
    expect((await send(server, 'GET', '/demo.html.d/')).headers['x-frame-options']).not.toBe('SAMEORIGIN');
    const nested = await send(server, 'GET', '/demo.html.d/demo.html');
    expect(nested.status).toBe(200);
    expect(nested.headers).toMatchObject(SECURITY_HEADERS);
  });
});

describe('local server: the board in a frame of Notion (embedded board)', () => {
  const NOTION = 'https://www.notion.so';
  const CSP = "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors https://www.notion.so; base-uri 'none'; form-action 'none'";

  it('without allowed origins the headers of a page are the headers of every answer', () => {
    expect(pageHeaders()).toEqual(SECURITY_HEADERS);
    expect(pageHeaders([])).toEqual(SECURITY_HEADERS);
  });

  it('names exactly the allowed origins as frame ancestors, drops X-Frame-Options and keeps every other header', () => {
    const { 'x-frame-options': dropped, ...rest } = SECURITY_HEADERS;
    expect(dropped).toBe('DENY');
    expect(pageHeaders([NOTION])).toEqual({ ...rest, 'content-security-policy': CSP });
    expect(pageHeaders([NOTION, 'http://127.0.0.1:9000'])['content-security-policy']).toContain('frame-ancestors https://www.notion.so http://127.0.0.1:9000;');
    expect(pageHeaders(['http://a', 'https://b.example:65535'])['content-security-policy']).toContain('frame-ancestors http://a https://b.example:65535;');
    // The headers of the other answers are not changed by it.
    expect(SECURITY_HEADERS['x-frame-options']).toBe('DENY');
    expect(SECURITY_HEADERS['content-security-policy']).toContain("frame-ancestors 'none'");
  });

  it.each(["'self'", '*', 'https://*.notion.so', 'https://www.notion.so/', 'https://www.notion.so/page', 'https://www.notion.so; script-src *', 'www.notion.so', 'HTTPS://www.notion.so', 'ftp://www.notion.so', 'https://-notion.so', 'https://notion.so-', 'https://www.notion.so:', 'https://www.notion.so:123456', 'x https://www.notion.so', 'https://www.notion.so\nx', ''])(
    'refuses %j, which is not exactly an origin',
    async (entry) => {
      expect(() => pageHeaders([NOTION, entry])).toThrow(/origin/);
      await expect(startLocalServer({ webRoot, frameAncestors: [entry] })).rejects.toThrow(/origin/);
    },
  );

  it('lets only the pages and assets of the board be framed, and only by the allowed origins', async () => {
    const server = await start({ frameAncestors: [NOTION] });
    for (const pathname of ['/', '/assets/app.js']) {
      const { status, headers } = await send(server, 'GET', pathname);
      expect(status).toBe(200);
      expect(headers['content-security-policy']).toBe(CSP);
      expect(headers).not.toHaveProperty('x-frame-options');
      expect(headers).toMatchObject({ 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' });
    }
    const others: Array<[string, string]> = [['GET', '/config.json'], ['GET', '/nope'], ['GET', '/api/meetings/ghost'], ['POST', '/api/meetings'], ['POST', '/webhooks/notion/unknown'], ['GET', '/dev/state'], ['POST', '/']];
    for (const [method, pathname] of others) {
      const { headers } = await send(server, method, pathname, { key: ADMIN, body: method === 'POST' ? {} : undefined });
      expect(headers).toMatchObject(SECURITY_HEADERS);
    }
  });

  it('lets no other page than the board be framed: the account screen and the pages a sign-in ends on keep the headers of every answer (security review, L4)', async () => {
    for (const name of ['account.html', 'connected.html', 'connect-failed.html']) await writeFile(path.join(webRoot, name), '<!doctype html><title>page</title>');
    const server = await start({ frameAncestors: [NOTION] });
    for (const pathname of ['/account.html', '/connected.html', '/connect-failed.html']) {
      const { status, headers } = await send(server, 'GET', pathname);
      expect(status).toBe(200);
      expect(headers).toMatchObject(SECURITY_HEADERS);
    }
    // The board by its own name is the board.
    const board = await send(server, 'GET', '/index.html');
    expect(board.headers['content-security-policy']).toBe(CSP);
    expect(board.headers).not.toHaveProperty('x-frame-options');
  });

  it('lets no other page be framed whatever the case of its name (a file system that does not tell the cases apart serves the same page)', async () => {
    for (const name of ['account.HTML', 'Connected.Html']) await writeFile(path.join(webRoot, name), '<!doctype html><title>page</title>');
    const server = await start({ frameAncestors: [NOTION] });
    for (const pathname of ['/account.HTML', '/Connected.Html']) {
      const { status, headers } = await send(server, 'GET', pathname);
      expect(status).toBe(200);
      expect(headers).toMatchObject(SECURITY_HEADERS);
    }
  });

  it('never lets anything be framed by default', async () => {
    const server = await start();
    expect((await send(server, 'GET', '/')).headers).toMatchObject(SECURITY_HEADERS);
  });
});

describe('local server: results written to the simulated Notion page', () => {
  it('shows the blocks written to the end of each page in the dev state', async () => {
    const server = await start();
    const foreign = server.world.notion.addPageBlock('page-x', '人のメモ');
    const [ours] = await server.world.notion.writeResults('page-x', [], [{ type: 'todo', text: '宿題', checked: true }]);
    expect((await call(server, 'GET', '/dev/state')).json.pages).toEqual({
      'page-x': [
        { id: foreign, block: { type: 'paragraph', text: '人のメモ' }, ours: false },
        { id: ours, block: { type: 'todo', text: '宿題', checked: true }, ours: true },
      ],
    });
  });
});

/** An IPv4 address of this machine that is not loopback (its peers look like another machine), if it has one. */
const outsideAddress = Object.values(networkInterfaces())
  .flat()
  .find((entry) => entry?.family === 'IPv4' && !entry.internal)?.address;

describe('/dev/* only answers this machine (SEC-7)', () => {
  /** GET /dev/state from `from` (a local address to bind the connection to), sending the Host of a browser on this machine. */
  function devState(server: Started, from: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        { host: from, port: server.port, path: '/dev/state', method: 'GET', headers: { host: `localhost:${server.port}` } },
        (response) => {
          response.resume();
          response.on('end', () => resolve(response.statusCode as number));
        },
      );
      req.on('error', reject);
      req.end();
    });
  }

  it.skipIf(outsideAddress === undefined)('serves a loopback peer and refuses a peer that comes from another address, even on a server that listens everywhere', async () => {
    const server = await start({ host: '0.0.0.0', dev: true });
    expect(await devState(server, '127.0.0.1')).toBe(200);
    expect(await devState(server, outsideAddress as string)).toBe(404);
  });

  it.skipIf(outsideAddress === undefined)('refuses a peer from another address as for any unknown path, also for writes', async () => {
    const server = await start({ host: '0.0.0.0', dev: true });
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        { host: outsideAddress as string, port: server.port, path: '/dev/meetings', method: 'POST', headers: { host: `localhost:${server.port}`, 'content-type': 'application/json' } },
        (response) => {
          response.resume();
          response.on('end', () => resolve(response.statusCode as number));
        },
      );
      req.on('error', reject);
      req.end('{}');
    });
    expect(status).toBe(404);
  });
});

describe('local server: web board files', () => {
  it('serves index.html for the root', async () => {
    const server = await start();
    const answer = await call(server, 'GET', '/');
    expect(answer).toMatchObject({ status: 200, type: 'text/html; charset=utf-8', text: '<!doctype html><title>board</title>' });
    expect(answer.headers['cache-control']).toBe('no-store');
  });

  it('serves index.html of a sub directory', async () => {
    const server = await start();
    expect(await call(server, 'GET', '/assets/')).toMatchObject({ status: 200, type: 'text/html; charset=utf-8', text: 'nested index' });
  });

  it.each([
    ['/index.html', 'text/html; charset=utf-8', '<!doctype html><title>board</title>'],
    ['/styles.css', 'text/css; charset=utf-8', 'body{}'],
    ['/assets/app.js', 'text/javascript; charset=utf-8', 'console.log(1)'],
    ['/assets/app.js.map', 'application/json; charset=utf-8', '{}'],
    ['/manifest.json', 'application/json; charset=utf-8', '{"name":"board"}'],
    ['/icon.svg', 'image/svg+xml', '<svg/>'],
    ['/icon.png', 'image/png', 'png'],
    ['/favicon.ico', 'image/x-icon', 'ico'],
    ['/data.bin', 'application/octet-stream', 'bin'],
  ])('serves %s as %s', async (pathname, type, text) => {
    const server = await start();
    expect(await call(server, 'GET', pathname)).toMatchObject({ status: 200, type, text });
  });

  it('ignores the query string, also one that holds a question mark', async () => {
    const server = await start();
    expect(await call(server, 'GET', '/styles.css?v=1')).toMatchObject({ status: 200, text: 'body{}' });
    expect(await call(server, 'GET', '/styles.css?v=1?w=2\n'.trim())).toMatchObject({ status: 200, text: 'body{}' });
    expect(await call(server, 'GET', '/?x')).toMatchObject({ status: 200, type: 'text/html; charset=utf-8' });
    expect((await call(server, 'GET', '/config.json?x=1')).json).toEqual({ apiBaseUrl: '', wsUrl: '' });
  });

  it('decodes the path', async () => {
    const server = await start();
    expect(await call(server, 'GET', '/styles%2Ecss')).toMatchObject({ status: 200, text: 'body{}' });
  });

  it.each([['/../secret.txt'], ['/%2e%2e/secret.txt'], ['/..%2fsecret.txt'], ['/assets/../../secret.txt'], ['http://x/../../../secret.txt'], ['http://x/../../secret.txt']])(
    'never serves files outside the web root: %s',
    async (pathname) => {
      const server = await start();
      const answer = await call(server, 'GET', pathname);
      expect(answer).toMatchObject({ status: 404, type: 'application/json; charset=utf-8', json: { error: 'not_found' } });
      expect(answer.headers['cache-control']).toBe('no-store');
    },
  );

  it.each([['/missing.js'], ['/%E0%A4%A'], ['/assets']])('answers 404 for %s', async (pathname) => {
    const server = await start();
    expect(await call(server, 'GET', pathname)).toMatchObject({ status: 404, json: { error: 'not_found' } });
  });

  it('generates config.json pointing the board at the same origin, whatever the build wrote', async () => {
    const server = await start();
    const answer = await call(server, 'GET', '/config.json');
    expect(answer).toMatchObject({ status: 200, type: 'application/json; charset=utf-8', json: { apiBaseUrl: '', wsUrl: '' } });
    expect(answer.json).toEqual({ apiBaseUrl: '', wsUrl: '' });
    expect(answer.headers['cache-control']).toBe('no-store');
  });

  it('rejects other methods on files', async () => {
    const server = await start();
    expect(await call(server, 'POST', '/index.html')).toMatchObject({ status: 405, json: { error: 'method_not_allowed' } });
    expect((await call(server, 'POST', '/config.json')).status).toBe(405);
  });

  it('logs a request that breaks off half way, and keeps serving', async () => {
    const server = await start();
    const raw = connect(server.port, '127.0.0.1');
    raw.on('error', () => {});
    raw.write(`POST /api/meetings HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nContent-Length: 100\r\n\r\n{"title":`);
    await pause(30);
    raw.destroy();
    await vi.waitFor(() => expect(server.log.entries).toEqual([{ level: 'error', message: expect.any(String), data: { error: expect.stringMatching(/aborted/) } }]));
    expect((await call(server, 'GET', '/')).status).toBe(200);
    expect(await server.world.meetings.listLiveMeetingIds()).toEqual([]);
  });
});

describe('local server: API', () => {
  it('routes /api requests (method, path, query, bearer key, body) to the app', async () => {
    const server = await start();
    const meeting = await pushMeeting(server);
    const applied = await call(server, 'POST', `/api/meetings/${meeting.meetingId}/ops`, addTopic, meeting.key);
    expect(applied).toMatchObject({ status: 200, type: 'application/json; charset=utf-8', json: { outcome: { ok: true, item: { text: '予算' } } } });
    await call(server, 'POST', `/api/meetings/${meeting.meetingId}/ops`, { ...addTopic, op: { ...addTopic.op, text: '体制' } }, meeting.key);
    expect((await snapshot(server, meeting)).items).toHaveLength(2);
    const events = await call(server, 'GET', `/api/meetings/${meeting.meetingId}/events?after=1&x=y`, undefined, meeting.key);
    expect(events.json).toMatchObject({ events: [{ revision: 2, by: 'Ann' }], more: false });
    expect((await call(server, 'GET', `/api/meetings/${meeting.meetingId}/events?after=x`, undefined, meeting.key)).status).toBe(400);
  });

  it('answers unknown API paths and bad keys like production', async () => {
    const server = await start();
    expect(await call(server, 'GET', '/api/nope')).toMatchObject({ status: 404, json: { error: 'not_found' } });
    expect(await call(server, 'POST', '/api/meetings', {}, 'wrong')).toMatchObject({ status: 401, json: { error: 'unauthorized' } });
  });

  it('answers preflights on any path with nothing: no CORS', async () => {
    const server = await start();
    for (const pathname of ['/api/meetings', '/anything', '/dev/meetings']) {
      const answer = await send(server, 'OPTIONS', pathname, { headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
      expect(answer).toMatchObject({ status: 204, text: '' });
      expect(Object.keys(answer.headers).filter((name) => name.startsWith('access-control-'))).toEqual([]);
    }
  });

  it('routes /webhooks requests to the app: an unsigned event is rejected, an unknown path is a 404', async () => {
    const server = await start();
    const event = { type: 'page.content_updated', entity: { id: PAGE, type: 'page' } };
    const armed = (await call(server, 'POST', '/api/admin/webhook-arm', {}, ADMIN)).json as { webhookUrl: string };
    expect(armed.webhookUrl).toMatch(new RegExp(`^${server.url}/webhooks/notion/[\\w-]{32}$`));
    const pathname = new URL(armed.webhookUrl).pathname;
    expect(await call(server, 'POST', pathname, event)).toMatchObject({ status: 401, json: { error: 'unauthorized' } });
    expect(await call(server, 'POST', '/webhooks/notion', event)).toMatchObject({ status: 404, json: { error: 'not_found' } });
    expect(await call(server, 'POST', `${pathname}x`, event)).toMatchObject({ status: 404, json: { error: 'not_found' } });
    expect((await call(server, 'GET', '/webhooks')).status).toBe(404);
    // The secret path is in no log line.
    expect(JSON.stringify(server.log.entries)).not.toContain(pathname.split('/').at(-1));
  });

  it('answers 413 to a body over 256 KiB without handing it to anyone, and takes one of exactly that size', async () => {
    const server = await start();
    const over = await call(server, 'POST', '/api/meetings', 'x'.repeat(MAX_BODY_BYTES + 1), ADMIN);
    expect(over).toMatchObject({ status: 413, type: 'application/json; charset=utf-8', json: { error: 'too_large' } });
    expect((await call(server, 'POST', '/dev/meetings', `{"title":"${'x'.repeat(MAX_BODY_BYTES)}"}`)).status).toBe(413);
    expect(await server.world.notion.listRecentMeetingBlocks(10)).toEqual([]);
    const title = 'x'.repeat(MAX_BODY_BYTES - '{"title":""}'.length);
    expect((await call(server, 'POST', '/dev/meetings', `{"title":"${title}"}`)).status).toBe(200);
    expect((await call(server, 'POST', '/api/meetings', 'x'.repeat(MAX_BODY_BYTES), ADMIN)).status).toBe(400);
  });

  it('answers 500 and logs the cause when the app fails unexpectedly', async () => {
    const server = await start();
    server.world.meetings.getMeeting = async () => {
      throw new Error('disk on fire');
    };
    const answer = await call(server, 'GET', '/api/meetings/any', undefined, 'key');
    expect(answer).toMatchObject({ status: 500, json: { error: 'internal' } });
    expect(server.log.entries).toEqual([{ level: 'error', message: expect.any(String), data: { error: 'Error: disk on fire' } }]);
  });
});

describe('local server: Notion simulator controls (/dev)', () => {
  it('creates a page with a meeting-notes block that is being transcribed', async () => {
    const server = await start();
    const before = Date.now();
    const answer = await call(server, 'POST', '/dev/meetings');
    expect(answer).toMatchObject({ status: 200, type: 'application/json; charset=utf-8' });
    expect(answer.json).toEqual({ pageId: expect.stringMatching(UUID), blockId: expect.stringMatching(UUID) });
    expect(answer.json.pageId).not.toBe(answer.json.blockId);
    const [block] = await server.world.notion.findMeetingBlocks(answer.json.pageId);
    expect(block).toMatchObject({ blockId: answer.json.blockId, title: 'ミーティング', state: 'in_progress', parentId: answer.json.pageId });
    expect(Date.parse(String(block?.lastActivityAt))).toBeGreaterThanOrEqual(before);
  });

  it('creates the page with the given ids (as dashed UUIDs) and title', async () => {
    const server = await start();
    const answer = await call(server, 'POST', '/dev/meetings', { pageId: PAGE.replace(/-/g, '').toUpperCase(), blockId: BLOCK, title: '週次定例' });
    expect(answer.json).toEqual({ pageId: PAGE, blockId: BLOCK });
    expect(await server.world.notion.findMeetingBlocks(PAGE)).toMatchObject([{ blockId: BLOCK, title: '週次定例' }]);
  });

  it('gives the page a title at Notion when one is named (pageTitle), and none otherwise', async () => {
    const server = await start();
    await call(server, 'POST', '/dev/meetings', { pageId: PAGE, blockId: BLOCK, pageTitle: '週次の定例' });
    expect(await server.world.notion.pageTitle(PAGE)).toBe('週次の定例');
    const other = (await call(server, 'POST', '/dev/meetings', {})).json.pageId as string;
    expect(await server.world.notion.pageTitle(other)).toBeUndefined();
    expect((await call(server, 'POST', '/dev/meetings', { pageTitle: 7 })).status).toBe(400);
  });

  it('delivers a correctly signed Notion webhook through the real route, after an admin-armed verification handshake', async () => {
    const server = await start();
    const { pageId, blockId } = (await call(server, 'POST', '/dev/meetings', {})).json as Record<string, string>;
    const before = Date.now();

    const answer = await call(server, 'POST', '/dev/webhook', { pageId });

    expect(answer.status).toBe(200);
    expect(answer.json).toMatchObject({ status: 200, response: { ok: true, result: 'page_changed' } });
    expect(answer.json.event).toEqual({
      id: expect.stringMatching(UUID),
      timestamp: expect.any(String),
      type: 'page.content_updated',
      entity: { id: pageId, type: 'page' },
      data: { updated_blocks: [{ id: blockId, type: 'block' }] },
      workspace_id: LOCAL_WORKSPACE_ID,
      subscription_id: 'local-subscription',
      integration_id: 'local-integration',
      attempt_number: 1,
      api_version: NOTION_VERSION,
    });
    expect(Date.parse(answer.json.event.timestamp)).toBeGreaterThanOrEqual(before);
    // The app trusts the simulator's secret now, and the event was signed with it.
    const { json: setup } = await call(server, 'GET', '/api/admin/setup', undefined, ADMIN);
    expect(setup.verificationToken).toMatch(/^secret_.{32}$/);
    expect(verifySignature(JSON.stringify(answer.json.event), answer.json.signature, setup.verificationToken)).toBe(true);
    // The handshake used up the window the admin route opened.
    expect(await server.world.config.get('notion.handshakeArmedUntil')).toBeUndefined();
    // The meeting was detected: its board link is in the page.
    expect((await call(server, 'GET', '/dev/state')).json).toEqual({
      slackLinks: [],
      pages: {},
      boardLinks: [{ pageId, parentId: pageId, blockId, url: expect.stringMatching(new RegExp(`^${server.url}/#/m/[\\w-]+/[\\w-]+$`)), calloutBlockIds: ['callout-1'] }],
    });
    expect(server.log.entries.filter((entry) => entry.level !== 'info')).toEqual([]);
  });

  it('shakes hands once: later webhooks neither arm nor replace anything, and each is a new event', async () => {
    const server = await start();
    const { pageId } = (await call(server, 'POST', '/dev/meetings', {})).json as Record<string, string>;
    const first = (await call(server, 'POST', '/dev/webhook', { pageId })).json;
    const token = await server.world.config.get('notion.verificationToken');
    const second = (await call(server, 'POST', '/dev/webhook', { pageId })).json;
    expect(second).toMatchObject({ status: 200, response: { result: 'page_changed' } });
    expect(second.event.id).not.toBe(first.event.id);
    expect(await server.world.config.get('notion.verificationToken')).toBe(token);
    expect(await server.world.config.get('notion.handshakeArmedUntil')).toBeUndefined();
    // The meeting is detected once, however often the webhook repeats.
    expect(server.world.notion.boardLinks).toHaveLength(1);
    expect(await server.world.meetings.listLiveMeetingIds()).toHaveLength(1);
  });

  it('uses a different signing secret per server', async () => {
    const first = await start();
    const second = await start();
    await call(first, 'POST', '/dev/webhook', { pageId: PAGE });
    await call(second, 'POST', '/dev/webhook', { pageId: PAGE });
    const token = async (server: LocalServer) => (await call(server, 'GET', '/api/admin/setup', undefined, ADMIN)).json.verificationToken as string;
    expect(await token(first)).not.toBe(await token(second));
  });

  it('leaves a webhook secret the app got from someone else alone, and reports the rejection', async () => {
    const server = await start();
    const armed = (await call(server, 'POST', '/api/admin/webhook-arm', {}, ADMIN)).json as { webhookUrl: string };
    await call(server, 'POST', new URL(armed.webhookUrl).pathname, { verification_token: 'secret_from_the_real_notion' });
    const { pageId } = (await call(server, 'POST', '/dev/meetings', {})).json as Record<string, string>;
    const answer = await call(server, 'POST', '/dev/webhook', { pageId });
    expect(answer.status).toBe(200);
    // The simulator does not know the URL the real Notion was given (second audit, N4).
    expect(answer.json).toMatchObject({ status: 404, response: { error: 'not_found' } });
    expect(await server.world.config.get('notion.verificationToken')).toBe('secret_from_the_real_notion');
    expect(await server.world.config.get('notion.handshakeArmedUntil')).toBeUndefined();
    expect(server.world.notion.boardLinks).toEqual([]);
  });

  it('cannot shake hands without an admin key: the event is refused', async () => {
    const server = await start({ config: { adminKey: '' } });
    const { pageId } = (await call(server, 'POST', '/dev/meetings', {})).json as Record<string, string>;
    expect((await call(server, 'POST', '/dev/webhook', { pageId })).json).toMatchObject({ status: 404, response: { error: 'not_found' } });
    expect(await server.world.config.get('notion.verificationToken')).toBeUndefined();
    expect(await server.world.config.get('notion.webhookPathHash')).toBeUndefined();
  });

  it('reports a webhook for a page id the app does not take as ignored', async () => {
    const server = await start();
    expect((await call(server, 'POST', '/dev/webhook', { pageId: 'not-a-uuid' })).json).toMatchObject({ status: 200, response: { result: 'ignore' }, event: { data: { updated_blocks: [] } } });
  });

  it('appends transcript lines, with or without a speaker', async () => {
    const server = await start();
    await call(server, 'POST', '/dev/meetings', { pageId: PAGE, blockId: BLOCK });
    const first = await call(server, 'POST', '/dev/transcript', { blockId: BLOCK, speaker: '田中', text: 'おはよう' });
    const second = await call(server, 'POST', '/dev/transcript', { blockId: BLOCK, text: '始めます' });
    expect(first).toMatchObject({ status: 200, json: { sourceId: `${BLOCK}-s1` } });
    expect(second.json).toEqual({ sourceId: `${BLOCK}-s2` });
    expect((await server.world.notion.fetchTranscript(BLOCK)).segments).toEqual([
      { sourceId: `${BLOCK}-s1`, speaker: '田中', text: 'おはよう' },
      { sourceId: `${BLOCK}-s2`, speaker: '', text: '始めます' },
    ]);
  });

  it('rewrites a transcript line', async () => {
    const server = await start();
    await call(server, 'POST', '/dev/meetings', { pageId: PAGE, blockId: BLOCK });
    const { sourceId } = (await call(server, 'POST', '/dev/transcript', { blockId: BLOCK, text: 'リリースは金曜' })).json as Record<string, string>;
    const answer = await call(server, 'POST', '/dev/transcript/edit', { blockId: BLOCK, sourceId, text: 'リリースは来週' });
    expect(answer).toMatchObject({ status: 200, json: { ok: true } });
    expect((await server.world.notion.fetchTranscript(BLOCK)).segments).toMatchObject([{ sourceId, text: 'リリースは来週' }]);
  });

  it('ends the recording', async () => {
    const server = await start();
    await call(server, 'POST', '/dev/meetings', { pageId: PAGE, blockId: BLOCK });
    server.world.notion.updateBlock(BLOCK, { lastActivityAt: '' });
    const before = Date.now();
    expect(await call(server, 'POST', '/dev/end', { blockId: BLOCK })).toMatchObject({ status: 200, json: { ok: true } });
    const [block] = await server.world.notion.findMeetingBlocks(PAGE);
    expect(block?.state).toBe('ended');
    expect(Date.parse(String(block?.lastActivityAt))).toBeGreaterThanOrEqual(before);
    expect((await server.world.notion.fetchTranscript(BLOCK)).state).toBe('ended');
  });

  it('reports nothing posted before a meeting was detected', async () => {
    const server = await start();
    expect(await call(server, 'GET', '/dev/state')).toMatchObject({ status: 200, json: { boardLinks: [] } });
  });

  it.each([
    ['POST', '/dev/meetings', '{oops', 'body is not JSON'],
    ['POST', '/dev/meetings', 'null', 'body is not a JSON object'],
    ['POST', '/dev/meetings', '"text"', 'body is not a JSON object'],
    ['POST', '/dev/meetings', { title: 5 }, 'title must be a string'],
    ['POST', '/dev/meetings', { pageId: 'p' }, 'pageId must be a UUID'],
    ['POST', '/dev/meetings', { blockId: 'b' }, 'blockId must be a UUID'],
    ['POST', '/dev/meetings', { blockId: 7 }, 'blockId must be a string'],
    ['POST', '/dev/transcript', { text: 'x' }, 'blockId is required'],
    ['POST', '/dev/transcript', { blockId: BLOCK }, 'text is required'],
    ['POST', '/dev/transcript', { blockId: BLOCK, text: '' }, 'text is required'],
    ['POST', '/dev/transcript', { blockId: BLOCK, text: 'x', speaker: 1 }, 'speaker must be a string'],
    ['POST', '/dev/transcript/edit', { blockId: BLOCK, text: 'x' }, 'sourceId is required'],
    ['POST', '/dev/end', {}, 'blockId is required'],
    ['POST', '/dev/webhook', {}, 'pageId is required'],
    ['POST', '/dev/chain/kill', {}, 'meetingId is required'],
  ])('answers 400 to a malformed request: %s %s %j', async (method, pathname, body, error) => {
    const server = await start();
    await call(server, 'POST', '/dev/meetings', { pageId: PAGE, blockId: BLOCK });
    const answer = await call(server, method, pathname, body);
    expect(answer).toMatchObject({ status: 400, type: 'application/json; charset=utf-8', json: { error } });
  });

  it.each([
    ['POST', '/dev/transcript', { blockId: 'nope', text: 'x' }, 'unknown meeting block nope'],
    ['POST', '/dev/transcript/edit', { blockId: BLOCK, sourceId: 'nope', text: 'x' }, 'unknown transcript segment nope'],
    ['POST', '/dev/end', { blockId: 'nope' }, 'unknown meeting block nope'],
    ['POST', '/dev/nothing', {}, 'unknown dev endpoint'],
    ['GET', '/dev/meetings', undefined, 'unknown dev endpoint'],
    ['POST', '/dev/state', {}, 'unknown dev endpoint'],
    ['POST', '/dev/constructor', {}, 'unknown dev endpoint'],
  ])('answers 404 for what the simulator does not know: %s %s %j', async (method, pathname, body, error) => {
    const server = await start();
    await call(server, 'POST', '/dev/meetings', { pageId: PAGE, blockId: BLOCK });
    expect(await call(server, method, pathname, body)).toMatchObject({ status: 404, json: { error } });
  });
});

describe('local server: Slack simulator controls (/dev/slack)', () => {
  const TS = /^\d+\.\d{6}$/;
  interface Huddle {
    channelId: string;
    messageTs: string;
    meetingId: string;
    key: string;
  }

  /** A simulated huddle that the app has detected through a signed event. */
  async function detectedHuddle(server: LocalServer, body: Record<string, unknown> = {}): Promise<Huddle> {
    const { channelId, messageTs } = (await call(server, 'POST', '/dev/slack/huddles', body)).json as Record<string, string>;
    const reply = server.world.slack.replies.find((r) => r.channelId === channelId && r.messageTs === messageTs);
    return { channelId: channelId as string, messageTs: messageTs as string, ...linkParts(reply?.text) };
  }
  const ref = ({ channelId, messageTs }: Huddle) => ({ channelId, messageTs });

  it('starts a huddle and delivers its signed event through the real events route: the board link is replied into the huddle thread', async () => {
    const server = await start();
    const answer = await call(server, 'POST', '/dev/slack/huddles', { name: '設計レビュー' });
    expect(answer).toMatchObject({ status: 200, type: 'application/json; charset=utf-8' });
    expect(answer.json).toEqual({ channelId: 'C0GENERAL', messageTs: expect.stringMatching(TS), status: 200, response: { ok: true, result: 'huddle' } });
    const { channelId, messageTs } = answer.json as Record<string, string>;
    const state = (await call(server, 'GET', '/dev/state')).json;
    expect(state).toEqual({
      pages: {},
      boardLinks: [],
      slackLinks: [{ channelId, messageTs, ts: expect.stringMatching(TS), text: expect.stringMatching(new RegExp(`${server.url}/#/m/[\\w-]+/[\\w-]+$`)) }],
    });
    const live = linkParts(state.slackLinks[0].text);
    expect((await snapshot(server, live)).meeting).toMatchObject({ title: '設計レビュー', status: 'live' });
    expect((await server.world.meetings.getMeeting(live.meetingId))?.source).toEqual({ type: 'slack', teamId: server.world.slack.teamId, channelId, messageTs });
    expect(server.log.entries.filter((entry) => entry.level !== 'info')).toEqual([]);
  });

  it('signs with a secret, and talks to Slack with a bot token, that are made up per server', async () => {
    const [a, b] = [await start(), await start()];
    for (const server of [a, b]) {
      expect(server.world.slack.signingSecret).toMatch(/^slk_[\w-]{22,}$/);
      expect(server.world.slack.botToken).toMatch(/^xoxb-[\w-]{22,}$/);
    }
    expect(a.world.slack.signingSecret).not.toBe(b.world.slack.signingSecret);
    expect(a.world.slack.botToken).not.toBe(b.world.slack.botToken);
    // An event signed by the simulator of one server means nothing to the other.
    const body = JSON.stringify(a.world.slack.event(a.world.slack.startHuddle()));
    expect((await send(b, 'POST', '/webhooks/slack/events', { body, headers: a.world.slack.sign(body) })).status).toBe(401);
    expect((await send(a, 'POST', '/webhooks/slack/events', { body, headers: a.world.slack.sign(body) })).json).toEqual({ ok: true, result: 'huddle' });
    await detectedHuddle(a);
    expect(a.world.slack.requests.every((request) => request.headers.Authorization === `Bearer ${a.world.slack.botToken}`)).toBe(true);
  });

  it('takes events of its simulated workspace and app only, and a caller may configure it otherwise', async () => {
    const server = await start({ config: { slackTeamId: 'T0OTHER' } });
    const answer = await call(server, 'POST', '/dev/slack/huddles', {});
    expect(answer.json).toMatchObject({ status: 200, response: { ok: true, result: 'ignore' } });
    expect(server.world.slack.replies).toEqual([]);
    const off = await start({ config: { slackSigningSecret: '' } });
    expect((await call(off, 'POST', '/dev/slack/huddles', {})).json).toMatchObject({ status: 404, response: { error: 'not_found' } });
  });

  it('reads the transcript lines said in the huddle, summarizes them and pushes the result', async () => {
    const server = await start();
    const huddle = await detectedHuddle(server);
    const client = await joined(server, huddle);
    expect((await call(server, 'POST', '/dev/slack/transcript', { ...ref(huddle), speaker: '田中', text: TOPIC_LINE })).json).toEqual({ index: 0 });
    expect((await call(server, 'POST', '/dev/slack/transcript', { ...ref(huddle), text: 'それでは始めます。' })).json).toEqual({ index: 1 });
    await vi.waitFor(() => expect(client.messages.flatMap((m) => (m.type === 'patch' ? m.items : []))).toMatchObject([{ kind: 'topic', origin: 'ai' }]));
    const fileId = server.world.slack.transcriptFileId(huddle);
    await vi.waitFor(async () =>
      expect((await call(server, 'GET', `/api/meetings/${huddle.meetingId}/transcript`, undefined, huddle.key)).json.segments).toEqual([
        { seq: 1, sourceId: `${fileId}:0`, speaker: '田中', text: TOPIC_LINE },
        { seq: 2, sourceId: `${fileId}:1`, speaker: '', text: 'それでは始めます。' },
      ]),
    );
    expect((await snapshot(server, huddle)).items).toMatchObject([{ kind: 'topic', origin: 'ai', evidence: [`${fileId}:0`] }]);
  });

  it('ends the huddle, delivers the edit of its message, and the meeting ends', async () => {
    const server = await start();
    const huddle = await detectedHuddle(server);
    await call(server, 'POST', '/dev/slack/transcript', { ...ref(huddle), text: '以上です。' });
    const answer = await call(server, 'POST', '/dev/slack/end', ref(huddle));
    expect(answer.json).toEqual({ ...ref(huddle), status: 200, response: { ok: true, result: 'huddle' } });
    await vi.waitFor(async () => expect((await snapshot(server, huddle)).meeting.status).toBe('ended'));
    // One board per huddle, whatever was delivered about it.
    expect(server.world.slack.replies).toHaveLength(1);
  });

  it.each([
    ['in the thread (the default)', {}, 'file'],
    ['in the thread', { notes: 'file' }, 'file'],
    ['through the notes canvas of the thread', { notes: 'canvas' }, 'canvas'],
    ['through the notes canvas, once that is read', { notes: 'canvas_info' }, 'canvas_info'],
  ])('finds the transcript %s', async (_case, body, _mode) => {
    const server = await start();
    const huddle = await detectedHuddle(server, body);
    await call(server, 'POST', '/dev/slack/transcript', { ...ref(huddle), text: 'hello' });
    await vi.waitFor(async () => expect(await server.world.meetings.listSegments(huddle.meetingId)).toHaveLength(1));
  });

  it('plays a huddle without AI notes: nothing is ever transcribed, and it still ends', async () => {
    const server = await start({ config: { lifecycle: { ...defaultConfig().lifecycle, settleSeconds: 0, endGraceSeconds: 0 } } });
    const huddle = await detectedHuddle(server, { notes: 'off' });
    await call(server, 'POST', '/dev/slack/transcript', { ...ref(huddle), text: 'hello' });
    await call(server, 'POST', '/dev/slack/end', ref(huddle));
    await vi.waitFor(async () => expect((await snapshot(server, huddle)).meeting.status).toBe('ended'));
    expect(await server.world.meetings.listSegments(huddle.meetingId)).toEqual([]);
  });

  it('plays a huddle whose notes only show up after it ended (late: true), and only then', async () => {
    const server = await start({ config: { lifecycle: { ...defaultConfig().lifecycle, settleSeconds: 3600 } } });
    const huddle = await detectedHuddle(server, { late: true });
    const prompt = await detectedHuddle(server, { late: 'true' });
    await call(server, 'POST', '/dev/slack/transcript', { ...ref(huddle), text: 'hello' });
    await call(server, 'POST', '/dev/slack/transcript', { ...ref(prompt), text: 'hello' });
    // The huddle whose `late` was not the JSON value true shows its lines while it runs.
    await vi.waitFor(async () => expect(await server.world.meetings.listSegments(prompt.meetingId)).toHaveLength(1));
    expect(await server.world.meetings.listSegments(huddle.meetingId)).toEqual([]);
    await call(server, 'POST', '/dev/slack/end', ref(huddle));
    await vi.waitFor(async () => expect(await server.world.meetings.listSegments(huddle.meetingId)).toHaveLength(1));
  });

  it('rewrites the reply on key rotation and removes it on deletion', async () => {
    const server = await start();
    const huddle = await detectedHuddle(server);
    const rotated = (await call(server, 'POST', `/api/meetings/${huddle.meetingId}/rotate-keys`, undefined, huddle.key)).json as { url: string };
    expect(rotated.url).toMatch(/#\/m\//);
    expect((await call(server, 'GET', '/dev/state')).json.slackLinks).toMatchObject([{ ...ref(huddle), text: expect.stringContaining(rotated.url) }]);
    expect((await call(server, 'DELETE', `/api/meetings/${huddle.meetingId}`, undefined, linkParts(rotated.url).key)).status).toBe(204);
    expect((await call(server, 'GET', '/dev/state')).json.slackLinks).toEqual([]);
  });

  it('answers 400 to a request it cannot read, 404 for a huddle it does not know', async () => {
    const server = await start();
    const huddle = await detectedHuddle(server);
    const bad: Array<[string, unknown, string]> = [
      ['/dev/slack/huddles', { notes: 'sometimes' }, 'notes must be one of file, canvas, canvas_info, off'],
      ['/dev/slack/huddles', { name: 7 }, 'name must be a string'],
      ['/dev/slack/huddles', { notes: 7 }, 'notes must be a string'],
      ['/dev/slack/transcript', { messageTs: huddle.messageTs, text: 'x' }, 'channelId is required'],
      ['/dev/slack/transcript', { channelId: huddle.channelId, text: 'x' }, 'messageTs is required'],
      ['/dev/slack/transcript', ref(huddle), 'text is required'],
      ['/dev/slack/transcript', { ...ref(huddle), text: 'x', speaker: 7 }, 'speaker must be a string'],
      ['/dev/slack/end', { channelId: huddle.channelId }, 'messageTs is required'],
    ];
    for (const [pathname, body, error] of bad) {
      expect([pathname, await call(server, 'POST', pathname, body)]).toMatchObject([pathname, { status: 400, json: { error } }]);
    }
    const unknown = { channelId: huddle.channelId, messageTs: '1.000001' };
    expect(await call(server, 'POST', '/dev/slack/transcript', { ...unknown, text: 'x' })).toMatchObject({ status: 404, json: { error: `unknown huddle ${unknown.channelId}/1.000001` } });
    expect(await call(server, 'POST', '/dev/slack/end', unknown)).toMatchObject({ status: 404 });
    expect(await call(server, 'POST', '/dev/slack/end', { ...ref(huddle), channelId: 'C0OTHER' })).toMatchObject({ status: 404 });
    expect(server.world.slack.replies).toHaveLength(1);
  });
});

describe('local server: who may use /dev (SEC-7)', () => {
  const devCalls: Array<[string, string]> = [['POST', '/dev/meetings'], ['GET', '/dev/state'], ['POST', '/dev/sweep'], ['POST', '/dev/nothing']];

  it('serves nothing under /dev when NODE_ENV is production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const server = await start();
    for (const [method, pathname] of devCalls) {
      expect(await call(server, method, pathname, method === 'GET' ? undefined : {})).toMatchObject({ status: 404, type: 'application/json; charset=utf-8', json: { error: 'not_found' } });
    }
    expect(await server.world.notion.listRecentMeetingBlocks(10)).toEqual([]);
    // Everything else works as usual.
    expect((await call(server, 'GET', '/')).status).toBe(200);
    expect((await call(server, 'POST', '/api/meetings', {}, ADMIN)).status).toBe(201);
  });

  it.each([['development'], ['test'], ['']])('serves /dev when NODE_ENV is %j', async (value) => {
    vi.stubEnv('NODE_ENV', value);
    const server = await start();
    expect((await call(server, 'POST', '/dev/meetings', {})).status).toBe(200);
  });

  it('lets the caller decide instead of NODE_ENV', async () => {
    const off = await start({ dev: false });
    expect(await call(off, 'POST', '/dev/meetings', {})).toMatchObject({ status: 404, json: { error: 'not_found' } });
    vi.stubEnv('NODE_ENV', 'production');
    const on = await start({ dev: true });
    expect((await call(on, 'POST', '/dev/meetings', {})).status).toBe(200);
  });

  it('refuses a request that a page of another origin made', async () => {
    const server = await start();
    for (const origin of ['https://evil.example', `http://evil.example:${server.port}`, `http://localhost:${server.port}`, 'null', `https://127.0.0.1:${server.port}`]) {
      const answer = await send(server, 'POST', '/dev/meetings', { body: {}, headers: { origin } });
      expect(answer).toMatchObject({ status: 403, type: 'application/json; charset=utf-8', json: { error: 'forbidden' } });
    }
    expect(await server.world.notion.listRecentMeetingBlocks(10)).toEqual([]);
  });

  it('serves the board itself (same origin, under either name) and clients that send no Origin', async () => {
    const server = await start();
    expect((await send(server, 'POST', '/dev/meetings', { body: {}, headers: { origin: server.url } })).status).toBe(200);
    const asLocalhost = { host: `localhost:${server.port}`, origin: `http://localhost:${server.port}` };
    expect((await send(server, 'POST', '/dev/meetings', { body: {}, headers: asLocalhost })).status).toBe(200);
    expect((await send(server, 'POST', '/dev/meetings', { body: {} })).status).toBe(200);
  });

  it('does not judge the Origin of API requests: the key decides there, as in production', async () => {
    const server = await start();
    expect((await send(server, 'POST', '/api/meetings', { body: {}, key: ADMIN, headers: { origin: 'https://evil.example' } })).status).toBe(201);
  });

  it.each([
    ['127.0.0.1', true],
    ['127.8.9.10', true],
    ['::1', true],
    ['::ffff:127.0.0.1', true],
    ['192.168.1.20', false],
    ['10.127.0.1', false],
    ['1270.0.0.1', false],
    ['::ffff:192.168.1.20', false],
    ['x::ffff:127.0.0.1', false],
    ['::1:2', false],
    ['::2', false],
    ['', false],
    [undefined, false],
  ])('knows whether %j is a loopback address: %j', (address, expected) => {
    expect(isLoopback(address)).toBe(expected);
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

  it('repairs a dead tick chain on POST /dev/sweep once the chain has been silent for long enough', async () => {
    // Real seconds here (the clock is not scaled): silent for 0.05 + 0.05 s, lease 0.1 s.
    const server = await start({ msPerSecond: 1000, config: { pollIntervalSeconds: 0.05, chainStaleSeconds: 0.05, tickLeaseSeconds: 0.1 } });
    const live = await detectedMeeting(server);
    await pause(120);
    await call(server, 'POST', '/dev/chain/kill', { meetingId: live.meetingId });
    server.world.notion.appendTranscript(live.blockId, TOPIC_LINE);
    await pause(150);
    expect(await lastSeq(server, live)).toBe(0);

    expect(await call(server, 'POST', '/dev/sweep')).toMatchObject({ status: 200, json: { created: 0 } });

    await vi.waitFor(async () => expect((await snapshot(server, live)).items).toMatchObject([{ kind: 'topic' }]));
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
  it('accepts a connection without credentials, registers it on auth and pushes the board patches of its meeting', async () => {
    const server = await start();
    const meeting = await pushMeeting(server);
    const other = await pushMeeting(server);
    const client = await openSocket(server);
    const elsewhere = await joined(server, other);
    expect(await server.world.connections.listConnections(meeting.meetingId)).toEqual([]);

    client.socket.send(authFrame(meeting, '田中'));
    await vi.waitFor(() => expect(client.messages).toEqual([{ type: 'auth_ok', peer: expect.any(String) }]));
    expect(await server.world.connections.listConnections(meeting.meetingId)).toMatchObject([{ name: '田中', connectionId: expect.stringMatching(UUID) }]);

    await call(server, 'POST', `/api/meetings/${meeting.meetingId}/ops`, addTopic, meeting.key);
    await vi.waitFor(() => expect(client.messages).toHaveLength(2));
    expect(client.messages[1]).toMatchObject({ type: 'patch', meetingId: meeting.meetingId, revision: 1, items: [{ kind: 'topic', text: '予算' }] });
    await pause(30);
    expect(elsewhere.messages).toEqual([]);
  });

  it('gives every connection its own id', async () => {
    const server = await start();
    const meeting = await pushMeeting(server);
    await joined(server, meeting);
    await joined(server, meeting);
    const ids = (await server.world.connections.listConnections(meeting.meetingId)).map((c) => c.connectionId);
    expect(new Set(ids).size).toBe(2);
  });

  it('answers a wrong key with auth_failed and closes the socket', async () => {
    const server = await start();
    const meeting = await pushMeeting(server);
    const client = await openSocket(server);
    client.socket.send(authFrame({ ...meeting, key: 'wrong' }));
    await client.closed;
    expect(client.messages).toEqual([{ type: 'auth_failed', reason: 'invalid' }]);
    expect(await server.world.connections.listConnections(meeting.meetingId)).toEqual([]);
  });

  it('closes a connection that sends something else than auth first, without telling it anything', async () => {
    const server = await start();
    const client = await openSocket(server);
    client.socket.send('{"type":"ping"}');
    await client.closed;
    expect(client.messages).toEqual([]);
  });

  it('handles the frames of a connection in order: one sent right after auth finds the connection registered', async () => {
    const server = await start();
    const meeting = await pushMeeting(server);
    const watcher = await joined(server, meeting, 'Bob');
    const client = await openSocket(server);
    client.socket.send(authFrame(meeting));
    client.socket.send(JSON.stringify({ type: 'presence', cursor: { x: 3, y: 4 }, selection: '' }));
    await vi.waitFor(() => expect(watcher.messages).toHaveLength(1));
    expect(watcher.messages[0]).toMatchObject({ type: 'presence', name: 'Ann', cursor: { x: 3, y: 4 }, selection: '' });
    expect(client.messages).toEqual([{ type: 'auth_ok', peer: expect.any(String) }]);
    expect(client.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('tells the others when a participant goes away, and forgets the connection', async () => {
    const server = await start();
    const meeting = await pushMeeting(server);
    const watcher = await joined(server, meeting, 'Bob');
    const leaver = await joined(server, meeting);
    leaver.socket.close();
    await vi.waitFor(() => expect(watcher.messages).toEqual([{ type: 'presence', peer: leaver.peer, name: 'Ann', cursor: null, selection: '', gone: true }]));
    expect(await server.world.connections.listConnections(meeting.meetingId)).toHaveLength(1);
  });

  it('takes the keepalive ping of an authenticated connection silently', async () => {
    const server = await start();
    const meeting = await pushMeeting(server);
    const watcher = await joined(server, meeting, 'Bob');
    const client = await joined(server, meeting);
    for (let i = 0; i < 5; i += 1) client.socket.send('{"type":"ping"}');
    await pause(50);
    expect(client.messages).toEqual([]);
    expect(watcher.messages).toEqual([]);
    expect(client.socket.readyState).toBe(WebSocket.OPEN);
    expect(await server.world.connections.listConnections(meeting.meetingId)).toHaveLength(2);
  });

  it('drops a socket that stays silent for the idle time, like the gateway does, unless it keeps pinging', async () => {
    const server = await start({ wsIdleMs: 150 });
    const meeting = await pushMeeting(server);
    const silent = await joined(server, meeting, 'Bob');
    const pinging = await joined(server, meeting);
    const neverSpoke = await openSocket(server);
    const startedAt = Date.now();
    const keepalive = setInterval(() => pinging.socket.send('{"type":"ping"}'), 50);
    try {
      await silent.closed;
      await neverSpoke.closed;
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
      await pause(200);
      expect(pinging.socket.readyState).toBe(WebSocket.OPEN);
      await vi.waitFor(async () => expect(await server.world.connections.listConnections(meeting.meetingId)).toMatchObject([{ name: 'Ann' }]));
    } finally {
      clearInterval(keepalive);
    }
    await pinging.closed;
  });

  it('keeps sockets open for 10 minutes of silence by default', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const server = await start();
      const client = await openSocket(server);
      let closed = false;
      void client.closed.then(() => (closed = true));
      await vi.advanceTimersByTimeAsync(599_000);
      vi.useRealTimers();
      await pause(30);
      expect(closed).toBe(false);
      expect(client.socket.readyState).toBe(WebSocket.OPEN);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends a connection that sends a frame over 32 KiB at the transport (1009)', async () => {
    const server = await start();
    const meeting = await pushMeeting(server);
    const client = await joined(server, meeting);
    client.socket.send('x'.repeat(MAX_WS_FRAME_BYTES + 1));
    expect(await client.closed).toBe(1009);
    await vi.waitFor(async () => expect(await server.world.connections.listConnections(meeting.meetingId)).toEqual([]));
  });

  it('ends a connection that sends a frame larger than any message, as the app decides (second audit, N9)', async () => {
    const server = await start();
    const meeting = await pushMeeting(server);
    const exact = await joined(server, meeting);
    // Exactly as large as a message may be: malformed, but harmless.
    exact.socket.send('x'.repeat(1024));
    await pause(50);
    expect(exact.socket.readyState).toBe(WebSocket.OPEN);
    exact.socket.send('x'.repeat(1025));
    expect(await exact.closed).not.toBe(1009);
    const large = await joined(server, meeting);
    large.socket.send('x'.repeat(MAX_WS_FRAME_BYTES));
    expect(await large.closed).not.toBe(1009);
    await vi.waitFor(async () => expect(await server.world.connections.listConnections(meeting.meetingId)).toEqual([]));
  });

  it('ends a connection that sends a binary frame, even one that would be a valid message as text (second audit, N9)', async () => {
    const server = await start();
    const meeting = await pushMeeting(server);
    const client = await joined(server, meeting);
    const other = await joined(server, meeting);
    client.socket.send(Buffer.from(JSON.stringify({ type: 'ping' })));
    await client.closed;
    await vi.waitFor(async () => expect(await server.world.connections.listConnections(meeting.meetingId)).toHaveLength(1));
    expect(other.socket.readyState).toBe(WebSocket.OPEN);
    // A stranger's binary frame is not even counted: the connection just ends.
    const stranger = await openSocket(server);
    stranger.socket.send(Buffer.from([1, 2, 3]));
    await stranger.closed;
  });

  it('refuses the handshake on another path', async () => {
    const server = await start();
    expect(await refusal(server, { pathname: '/api/ws' })).toBe(404);
    expect(await refusal(server, { pathname: '/ws/x' })).toBe(404);
    expect(await refusal(server, { pathname: '/' })).toBe(404);
  });

  it('accepts the handshake on /ws with a query string', async () => {
    const server = await start();
    const client = await openSocket(server, { pathname: '/ws?x=1' });
    expect(client.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('refuses the handshake for another Host (421)', async () => {
    const server = await start();
    expect(await refusal(server, { headers: { host: 'evil.example' } })).toBe(421);
    expect(await refusal(server, { headers: { host: `evil.example:${server.port}` }, pathname: '/nope' })).toBe(421);
  });

  it('refuses the handshake of a page of another origin (403)', async () => {
    const server = await start();
    expect(await refusal(server, { origin: 'https://evil.example' })).toBe(403);
    expect(await refusal(server, { origin: `http://localhost:${server.port}` })).toBe(403);
    expect(await refusal(server, { origin: 'null' })).toBe(403);
    expect(await refusal(server, { origin: 'https://evil.example', pathname: '/nope' })).toBe(404);
  });

  it('accepts the handshake of the board itself, under either name', async () => {
    const server = await start();
    const meeting = await pushMeeting(server);
    const direct = await openSocket(server, { origin: server.url });
    const named = await openSocket(server, { origin: `http://localhost:${server.port}`, headers: { host: `localhost:${server.port}` } });
    for (const client of [direct, named]) {
      client.socket.send(authFrame(meeting));
      await vi.waitFor(() => expect(client.messages).toMatchObject([{ type: 'auth_ok' }]));
    }
  });

  it('closes the sockets of a meeting whose key is rotated', async () => {
    const server = await start();
    const meeting = await pushMeeting(server);
    const other = await pushMeeting(server);
    const client = await joined(server, meeting);
    const elsewhere = await joined(server, other);
    expect((await call(server, 'POST', `/api/meetings/${meeting.meetingId}/rotate-keys`, undefined, meeting.key)).status).toBe(200);
    await client.closed;
    expect(client.messages).toEqual([]);
    expect(elsewhere.socket.readyState).toBe(WebSocket.OPEN);
    expect(server.log.entries.filter((entry) => entry.level !== 'info')).toEqual([]);
  });

  it('reports a connection without a live socket as gone, so the app drops it', async () => {
    const server = await start();
    const meeting = await pushMeeting(server);
    await server.world.connections.addConnection({ connectionId: 'ghost', meetingId: meeting.meetingId, peer: 'p', name: 'Ghost' });
    const client = await joined(server, meeting);

    await call(server, 'POST', `/api/meetings/${meeting.meetingId}/ops`, addTopic, meeting.key);

    await vi.waitFor(() => expect(client.messages).toMatchObject([{ type: 'patch' }]));
    expect(await server.world.connections.listConnections(meeting.meetingId)).toHaveLength(1);
    // Closing a connection that has no socket is fine as well.
    await server.world.connections.addConnection({ connectionId: 'ghost', meetingId: meeting.meetingId, peer: 'p', name: 'Ghost' });
    expect((await call(server, 'POST', `/api/meetings/${meeting.meetingId}/rotate-keys`, undefined, meeting.key)).status).toBe(200);
    expect(server.log.entries.filter((entry) => entry.level !== 'info')).toEqual([]);
  });

  it('drops every live socket on POST /dev/disconnect and accepts reconnects', async () => {
    const server = await start();
    const meeting = await pushMeeting(server);
    const first = await joined(server, meeting);
    const second = await joined(server, meeting, 'Bob');

    expect(await call(server, 'POST', '/dev/disconnect')).toMatchObject({ status: 200, json: { closed: 2 } });
    await Promise.all([first.closed, second.closed]);
    await vi.waitFor(async () => expect(await server.world.connections.listConnections(meeting.meetingId)).toEqual([]));
    expect((await call(server, 'POST', '/dev/disconnect')).json).toEqual({ closed: 0 });

    const again = await joined(server, meeting);
    await call(server, 'POST', `/api/meetings/${meeting.meetingId}/ops`, addTopic, meeting.key);
    await vi.waitFor(() => expect(again.messages).toMatchObject([{ type: 'patch' }]));
    expect(first.messages.filter((m) => m.type === 'patch')).toEqual([]);
  });

  it('survives a client that breaks the WebSocket protocol', async () => {
    const server = await start();
    const raw = connect(server.port, '127.0.0.1');
    raw.on('error', () => {});
    raw.write(
      `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nUpgrade: websocket\r\n` +
        'Connection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
    );
    const [handshake] = (await once(raw, 'data')) as [Buffer];
    expect(String(handshake)).toContain('101 Switching Protocols');
    expect((await call(server, 'POST', '/dev/disconnect')).json).toEqual({ closed: 1 });
    raw.destroy();

    const second = connect(server.port, '127.0.0.1');
    second.on('error', () => {});
    second.write(
      `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nUpgrade: websocket\r\n` +
        'Connection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
    );
    await once(second, 'data');
    second.write(Buffer.from([0x81, 0x01, 0x41])); // an unmasked client frame is a protocol error
    await once(second, 'close');
    await vi.waitFor(async () => expect((await call(server, 'POST', '/dev/disconnect')).json).toEqual({ closed: 0 }));
    expect((await call(server, 'GET', '/')).status).toBe(200);
  });

  it('logs a frame that cannot be handled, and carries on with the next one', async () => {
    const server = await start();
    const meeting = await pushMeeting(server);
    const client = await openSocket(server);
    const original = server.world.connections.countFrame.bind(server.world.connections);
    server.world.connections.countFrame = async () => {
      throw new Error('disk on fire');
    };
    client.socket.send(authFrame(meeting));
    await vi.waitFor(() => expect(server.log.entries).toEqual([{ level: 'error', message: expect.any(String), data: { error: 'Error: disk on fire' } }]));
    server.world.connections.countFrame = original;
    client.socket.send(authFrame(meeting));
    await vi.waitFor(() => expect(client.messages).toMatchObject([{ type: 'auth_ok' }]));
  });
});

describe('local server: the whole loop', () => {
  it('summarizes transcript lines appended in the simulator and pushes the result, using the demo summarizer', async () => {
    const server = await start();
    const live = await detectedMeeting(server);
    const client = await joined(server, live);

    await call(server, 'POST', '/dev/transcript', { blockId: live.blockId, speaker: '田中', text: TOPIC_LINE });

    await vi.waitFor(() => expect(client.messages.flatMap((m) => (m.type === 'patch' ? m.items : []))).toMatchObject([{ kind: 'topic', origin: 'ai' }]));
    const board = await snapshot(server, live);
    expect(board.items).toMatchObject([{ kind: 'topic', origin: 'ai', evidence: [`${live.blockId}-s1`] }]);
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
    notion.addMeetingBlock({ pageId: PAGE, blockId: BLOCK, title: 'Real' });
    notion.appendTranscript(BLOCK, 'hello');
    const server = await start({ summarizer, notion });

    const created = (await call(server, 'POST', '/api/meetings', { notionPage: PAGE.replace(/-/g, '') }, ADMIN)).json;
    const live = linkParts(created.url);

    await vi.waitFor(async () => expect((await snapshot(server, live)).meeting.summary).toBe('scripted'));
    expect(notion.boardLinks).toHaveLength(1);
    expect(server.world.notion.boardLinks).toEqual([]);
  });

  it('acts for every org but the default one in the workspace its stored token opens, and has none for it before', async () => {
    const server = await start();
    const { world, app } = server;
    const meeting = (id: string, source: Meeting['source'], calloutBlockIds: string[]): Meeting => ({
      ...fixtureMeeting,
      id,
      orgId: 'acme',
      connectionUserId: U,
      status: 'ended',
      source,
      calloutBlockIds,
    });
    await app.storeConnection('acme', U, 'slack', 'xoxb-acme-dev-token');
    const sim = world.workspaces.slack('xoxb-acme-dev-token');
    const huddle = sim.startHuddle();
    // The workspace runs on the real clock.
    expect(Math.abs(Number(huddle.messageTs) - Date.now() / 1000)).toBeLessThan(60);
    const replyTs = await world.workspaces.slackGateway('xoxb-acme-dev-token').postBoardLink(huddle, 'https://old.example');
    await world.meetings.createMeeting(meeting('acme-slack', { type: 'slack', teamId: 'T0ACME', ...huddle }, [replyTs]), undefined);
    await world.meetings.createMeeting(meeting('acme-notion', { type: 'notion', pageId: PAGE, blockId: BLOCK }, ['callout-1']), undefined);

    await app.deleteMeeting('acme-slack', ADMIN);
    expect(sim.replies).toEqual([]);
    expect(world.slack.requests).toEqual([]);
    // No Notion connection yet: nothing is removed anywhere, the default org's simulator included.
    await app.deleteMeeting('acme-notion', ADMIN);
    expect(world.notion.calls).toEqual([]);
    expect(server.log.entries.filter((entry) => entry.level === 'warn').map((entry) => entry.data)).toEqual([
      { meetingId: 'acme-notion', orgId: 'acme', error: 'OrgNotConnectedError' },
    ]);

    await app.storeConnection('acme', U, 'notion', 'ntn_acme-dev-token');
    expect(await world.orgTokens.get('acme', U, 'notion')).toBe('ntn_acme-dev-token');
    await world.meetings.createMeeting(meeting('acme-notion-2', { type: 'notion', pageId: PAGE, blockId: BLOCK }, ['callout-1']), undefined);
    await app.deleteMeeting('acme-notion-2', ADMIN);
    expect(world.workspaces.notion('ntn_acme-dev-token').calls).toEqual([{ method: 'removeBoardLink', calloutBlockIds: ['callout-1'] }]);
    expect(world.notion.calls).toEqual([]);
  });

  it('waits the scheduled delay, scaled by msPerSecond, between polls', async () => {
    let polls = 0;
    const simulator = new FakeNotion();
    simulator.addMeetingBlock({ pageId: PAGE, blockId: BLOCK });
    const notion: NotionGateway = {
      listRecentMeetingBlocks: (limit) => simulator.listRecentMeetingBlocks(limit),
      findMeetingBlocks: (pageId) => simulator.findMeetingBlocks(pageId),
      postBoardLink: (parentId, blockId, url) => simulator.postBoardLink(parentId, blockId, url),
      updateBoardLink: (ids, url) => simulator.updateBoardLink(ids, url),
      removeBoardLink: (ids) => simulator.removeBoardLink(ids),
      writeResults: (pageId, previous, blocks) => simulator.writeResults(pageId, previous, blocks),
      canReadPage: (pageId) => simulator.canReadPage(pageId),
      pageTitle: (pageId) => simulator.pageTitle(pageId),
      fetchTranscript: (blockId) => {
        polls += 1;
        return simulator.fetchTranscript(blockId);
      },
    };
    const server = await start({ notion, msPerSecond: 150, config: { pollIntervalSeconds: 2 } });
    await server.app.detectPage(PAGE);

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
    await call(server, 'POST', '/dev/transcript', { blockId: live.blockId, text: TOPIC_LINE });
    await vi.waitFor(async () => expect((await snapshot(server, live)).items).toMatchObject([{ kind: 'topic' }]));
  });

  it('closes live sockets and stops ticking when closed', async () => {
    const server = await start({ msPerSecond: 100 });
    const live = await detectedMeeting(server);
    const client = await joined(server, live);

    servers.pop();
    await server.close();

    await client.closed;
    await expect(fetch(server.url)).rejects.toThrow();
    server.world.notion.appendTranscript(live.blockId, 'after close');
    await pause(250);
    expect((await server.world.meetings.getMeeting(live.meetingId))?.lastSeq).toBe(0);
    // Nothing is queued any more either: a tick asked for after the close never runs.
    const late = linkParts((await server.app.createMeetingManually(server.adminKey, { title: 'late' })).url);
    await pause(50);
    expect((await server.world.meetings.getMeeting(late.meetingId))?.tickSeq).toBe(0);
  });
});

describe('local server: the public Notion connection against the simulated Notion', () => {
  const WS_A = 'aaaaaaaa-0000-4000-8000-00000000000a';
  const WS_B = 'bbbbbbbb-0000-4000-8000-00000000000b';
  const USER_A = 'a1a1a1a1-0000-4000-8000-0000000000a1';
  const USER_B = 'b2b2b2b2-0000-4000-8000-0000000000b2';
  const COOKIE = '__Host-meetup-oauth';
  const SESSION = '__Host-meetup-session';
  /** Path and query of a redirect's target (the server's own address is where every step of the install lives). */
  const next = (answer: Answer): string => {
    const target = new URL(String(answer.headers.location));
    return `${target.pathname}${target.search}`;
  };
  const cookieOf = (answer: Answer): string => String((answer.headers['set-cookie'] as string[])[0]).split(';')[0] as string;

  /** A browser begins the install: where it is sent (the simulated Notion's authorize page) and the cookie it was given. */
  async function begin(server: LocalServer): Promise<{ authorize: string; cookie: string; state: string }> {
    const started = await send(server, 'GET', '/oauth/notion/start');
    expect(started.status).toBe(302);
    const cookie = cookieOf(started);
    return { authorize: next(started), cookie, state: cookie.slice(cookie.indexOf('=') + 1) };
  }
  /** The whole install, as a browser goes through it; resolves with the last redirect. */
  async function install(server: LocalServer, workspace: string | undefined, user: string | null = USER_A, more = ''): Promise<Answer> {
    const { authorize, cookie } = await begin(server);
    const consent = await send(server, 'GET', `${authorize}${workspace === undefined ? '' : `&workspace=${workspace}`}${user === null ? '' : `&user=${user}`}${more}`);
    expect(consent.status).toBe(302);
    return send(server, 'GET', next(consent), { headers: { cookie } });
  }
  /** The session cookie a finished sign-in set (`name=value`, as a browser sends it back). */
  const sessionOf = (answer: Answer): string => String((answer.headers['set-cookie'] as string[]).find((cookie) => cookie.startsWith(`${SESSION}=`))).split(';')[0] as string;
  /** A person signs in, as a browser does; resolves with the cookie of their session. */
  const signIn = async (server: LocalServer, workspace: string, user = USER_A): Promise<string> => sessionOf(await install(server, workspace, user));
  /** A request of a signed-in person, as a page of the site makes it. */
  const asPerson = (server: LocalServer, cookie: string, method: string, pathname: string, body?: unknown): Promise<Answer> =>
    send(server, method, pathname, { body, headers: { cookie, 'x-requested-with': 'meetup', origin: server.url, ...(body === undefined ? {} : { 'content-type': 'application/json' }) } });
  const orgOf = async (server: LocalServer, user: string): Promise<string | undefined> => (await server.world.config.get(`user:notion:${user}`)) as string | undefined;
  /** A recording meeting in a page of a customer's workspace that the signed-in person registers, and Notion's event for it. */
  async function meet(server: LocalServer, workspace: string, cookie: string): Promise<{ pageId: string; blockId: string; webhook: Answer }> {
    const { pageId, blockId } = (await call(server, 'POST', '/dev/meetings', { workspace, title: 'Customer sync' })).json as Record<string, string>;
    expect((await asPerson(server, cookie, 'POST', '/api/watched-pages', { page: pageId })).status).toBe(200);
    const webhook = await call(server, 'POST', '/dev/webhook', { pageId, workspace });
    return { pageId: pageId as string, blockId: blockId as string, webhook };
  }
  const stateOf = async (server: LocalServer, workspace: string) => (await call(server, 'POST', '/dev/workspace/state', { workspace })).json as { boardLinks: Array<Record<string, string>>; pages: Record<string, unknown> };

  it('start sends the browser to the simulated authorize page, with the connection, its callback and a state that is also in the cookie', async () => {
    const server = await start();
    const started = await send(server, 'GET', '/oauth/notion/start');
    const target = new URL(String(started.headers.location));
    expect(`${target.origin}${target.pathname}`).toBe(`${server.url}/dev/notion/oauth/authorize`);
    expect(Object.fromEntries(target.searchParams)).toEqual({
      client_id: 'local-notion-client',
      response_type: 'code',
      owner: 'user',
      redirect_uri: `${server.url}/oauth/notion/callback`,
      state: expect.stringMatching(/^[\w-]{32}$/),
    });
    expect(started.headers['set-cookie']).toEqual([`${COOKIE}=${target.searchParams.get('state')}; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax`]);
    expect(started.headers['referrer-policy']).toBe('no-referrer');
    expect(started.text).toBe('');
  });

  it('signs a person in: consent at the simulated Notion, back with a code, the code exchanged for a token that opens that workspace, and a session cookie', async () => {
    const server = await start();
    const done = await install(server, WS_A);
    expect(done.status).toBe(302);
    expect(done.headers.location).toBe(`${server.url}/connected.html`);
    // Two cookies, each in a Set-Cookie header of its own: the state is spent, the session begins.
    expect(done.headers['set-cookie']).toEqual([
      `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
      expect.stringMatching(new RegExp(`^${SESSION}=[\\w-]{64}; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax$`)),
    ]);
    const orgId = (await orgOf(server, USER_A)) as string;
    expect(orgId).toMatch(/^org_[\w-]{32}$/);
    const me = await send(server, 'GET', '/api/me', { headers: { cookie: sessionOf(done) } });
    expect(me).toMatchObject({ status: 200, json: { account: { id: orgId, plan: 'free', role: 'owner' }, user: { id: USER_A, name: 'simulated user' }, notion: { connected: true } } });
    expect((await send(server, 'GET', '/api/me')).status).toBe(401);
    const token = (await server.world.orgTokens.get(orgId, USER_A, 'notion')) as string;
    expect(token).toMatch(/^ntn_sim_[\w-]{32}$/);
    const workspace = server.world.notionWorkspaces.get(WS_A);
    expect(workspace).toBeInstanceOf(FakeNotion);
    expect(server.world.workspaces.notion(token)).toBe(workspace);
    expect(workspace).not.toBe(server.world.notion);
    expect([...server.world.notionWorkspaces.keys()]).toEqual([WS_A]);
  });

  it('a meeting in a page the person registered gets its board in their account, read and written with their token; the default org\'s Notion is not touched', async () => {
    const server = await start();
    const cookie = await signIn(server, WS_A);
    const orgId = (await orgOf(server, USER_A)) as string;
    const { pageId, blockId, webhook } = await meet(server, WS_A, cookie);
    expect(webhook.json).toMatchObject({ status: 200, response: { ok: true, result: 'page_changed' }, event: { workspace_id: WS_A, entity: { id: pageId }, data: { updated_blocks: [{ id: blockId, type: 'block' }] } } });
    const { boardLinks } = await stateOf(server, WS_A);
    expect(boardLinks).toMatchObject([{ pageId, blockId }]);
    const { meetingId, key } = linkParts(boardLinks[0]?.url);
    expect(await server.world.meetings.getMeeting(meetingId)).toMatchObject({ orgId, connectionUserId: USER_A });
    expect((await call(server, 'GET', '/dev/state')).json).toEqual({ slackLinks: [], pages: {}, boardLinks: [] });
    // The person finds it among their meetings, with the Notion page in which its link is.
    expect((await send(server, 'GET', '/api/my/meetings', { headers: { cookie } })).json).toEqual({
      meetings: [{ id: meetingId, title: 'Customer sync', state: 'live', createdAt: expect.any(String), pageId, notionUrl: `https://www.notion.so/${pageId.replaceAll('-', '')}` }],
    });

    // The transcript is read from that workspace, and the recording's end ends the meeting.
    const line = await call(server, 'POST', '/dev/transcript', { workspace: WS_A, blockId, speaker: '田中', text: TOPIC_LINE });
    expect(line.json).toEqual({ sourceId: expect.any(String) });
    await vi.waitFor(async () => expect((await call(server, 'GET', `/api/meetings/${meetingId}/transcript`, undefined, key)).json.segments).toMatchObject([{ text: TOPIC_LINE }]));
    expect((await call(server, 'POST', '/dev/transcript/edit', { workspace: WS_A, blockId, sourceId: line.json.sourceId, text: '訂正しました。' })).json).toEqual({ ok: true });
    await vi.waitFor(async () => expect((await call(server, 'GET', `/api/meetings/${meetingId}/transcript`, undefined, key)).json.segments).toMatchObject([{ text: '訂正しました。' }]));
    expect((await call(server, 'POST', '/dev/end', { workspace: WS_A, blockId })).json).toEqual({ ok: true });
    await vi.waitFor(async () => expect((await snapshot(server, { meetingId, key })).meeting.status).toBe('ended'));
  });

  it('the same dev request without `workspace` is about the default org\'s Notion, and one for a workspace nobody authorised is unknown', async () => {
    const server = await start();
    await install(server, WS_A);
    const { blockId } = (await call(server, 'POST', '/dev/meetings', { workspace: WS_A })).json as Record<string, string>;
    // The block lives in A's workspace only.
    expect((await call(server, 'POST', '/dev/transcript', { blockId, text: 'x' })).status).toBe(404);
    expect((await call(server, 'POST', '/dev/transcript', { workspace: WS_A, blockId, text: 'x' })).status).toBe(200);
    for (const [path, body] of [
      ['/dev/meetings', {}],
      ['/dev/pages', {}],
      ['/dev/transcript', { blockId, text: 'x' }],
      ['/dev/transcript/edit', { blockId, sourceId: 's', text: 'x' }],
      ['/dev/end', { blockId }],
      ['/dev/webhook', { pageId: PAGE }],
      ['/dev/workspace/state', {}],
    ] as const) {
      expect(await call(server, 'POST', path, { ...body, workspace: WS_B }), path).toMatchObject({ status: 404, json: { error: 'unknown workspace' } });
    }
    expect(await call(server, 'POST', '/dev/workspace/state', {})).toMatchObject({ status: 400 });
    expect(await call(server, 'POST', '/dev/workspace/state', { workspace: WS_A })).toMatchObject({ status: 200, json: { boardLinks: [], pages: {} } });
    expect(server.world.notion.boardLinks).toEqual([]);
  });

  it('a page is registered once it is shared with the connection (/dev/pages), by one account only; removing it frees it', async () => {
    const server = await start();
    const a = await signIn(server, WS_A, USER_A);
    const b = await signIn(server, WS_A, USER_B);
    expect(await orgOf(server, USER_A)).not.toBe(await orgOf(server, USER_B));
    const page = '00000000-0000-4000-8000-0000000000e1';
    // Not shared yet: there is no such page as far as the connection can see.
    expect(await asPerson(server, a, 'POST', '/api/watched-pages', { page })).toMatchObject({ status: 404, json: { error: 'not_found' } });
    expect((await call(server, 'POST', '/dev/pages', { workspace: WS_A, pageId: page })).json).toEqual({ pageId: page });
    const added = await asPerson(server, a, 'POST', '/api/watched-pages', { page: `https://www.notion.so/Weekly-${page.replaceAll('-', '')}` });
    expect(added).toMatchObject({ status: 200, json: { pages: [{ pageId: page, readerId: USER_A }] } });
    // The second account, in the same workspace, reads the same page, and is refused all the same, with nothing about who has it.
    const refused = await asPerson(server, b, 'POST', '/api/watched-pages', { page });
    expect(refused.status).toBe(409);
    expect(refused.json).toEqual({ error: 'conflict', message: 'this page cannot be registered' });
    expect((await send(server, 'GET', '/api/watched-pages', { headers: { cookie: b } })).json).toEqual({ pages: [] });
    // Neither can it remove what is not its own.
    expect((await asPerson(server, b, 'DELETE', `/api/watched-pages/${page}`)).status).toBe(404);
    expect((await asPerson(server, a, 'DELETE', `/api/watched-pages/${page}`)).json).toEqual({ pages: [] });
    expect((await asPerson(server, b, 'POST', '/api/watched-pages', { page })).json).toMatchObject({ pages: [{ pageId: page, readerId: USER_B }] });
    // Without a page id, the simulated Notion makes a new page.
    expect((await call(server, 'POST', '/dev/pages', { workspace: WS_A })).json).toEqual({ pageId: expect.stringMatching(UUID) });
  });

  it('a request that changes something is refused without the header and the origin of the site, and signing out ends the session', async () => {
    const server = await start();
    const cookie = await signIn(server, WS_A);
    const { pageId } = (await call(server, 'POST', '/dev/pages', { workspace: WS_A })).json as Record<string, string>;
    for (const headers of [{ cookie }, { cookie, 'x-requested-with': 'meetup' }, { cookie, origin: server.url }, { cookie, 'x-requested-with': 'meetup', origin: 'https://evil.example' }] as Array<Record<string, string>>) {
      expect(await send(server, 'POST', '/api/watched-pages', { body: { page: pageId }, headers }), JSON.stringify(Object.keys(headers))).toMatchObject({ status: 403 });
      expect((await send(server, 'POST', '/api/session/sign-out', { headers })).status).toBe(403);
    }
    expect((await send(server, 'GET', '/api/watched-pages', { headers: { cookie } })).json).toEqual({ pages: [] });
    const out = await asPerson(server, cookie, 'POST', '/api/session/sign-out');
    expect(out.status).toBe(204);
    expect(out.headers['set-cookie']).toEqual([`${SESSION}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`]);
    expect((await send(server, 'GET', '/api/me', { headers: { cookie } })).status).toBe(401);
  });

  it("an event about a page that nobody registered is ignored: no board anywhere, and the registered page's meeting is left alone", async () => {
    const server = await start();
    const cookie = await signIn(server, WS_A);
    await meet(server, WS_A, cookie);
    // Another meeting in the same workspace, in a page the connection can read but nobody registered.
    const other = (await call(server, 'POST', '/dev/meetings', { workspace: WS_A })).json as Record<string, string>;
    const before = await stateOf(server, WS_A);
    const ignored = await call(server, 'POST', '/dev/webhook', { pageId: other.pageId, workspace: WS_A });
    expect(ignored.json).toMatchObject({ status: 200, response: { ok: true, result: 'ignore' }, event: { workspace_id: WS_A } });
    expect(await stateOf(server, WS_A)).toEqual(before);
    expect(before.boardLinks).toHaveLength(1);
    expect(await server.world.meetings.listLiveMeetingIds()).toHaveLength(1);
    expect(server.world.notion.boardLinks).toEqual([]);
  });

  it("a customer workspace's events come through the subscription of the public connection: its own URL and its own signing secret, armed by its own admin route", async () => {
    const server = await start();
    const cookie = await signIn(server, WS_A);
    const own = await detectedMeeting(server);
    const { webhook } = await meet(server, WS_A, cookie);
    const { json: setup } = await call(server, 'GET', '/api/admin/setup', undefined, ADMIN);
    expect(setup).toEqual({
      webhookPathConfigured: true,
      verificationTokenStored: true,
      verificationToken: expect.stringMatching(/^secret_.{32}$/),
      connection: { webhookPathConfigured: true, verificationTokenStored: true, verificationToken: expect.stringMatching(/^secret_.{32}$/) },
    });
    expect(setup.connection.verificationToken).not.toBe(setup.verificationToken);
    // The customer's event was signed with the connection's secret, the default org's with the integration's.
    expect(verifySignature(JSON.stringify(webhook.json.event), webhook.json.signature, setup.connection.verificationToken)).toBe(true);
    expect(verifySignature(JSON.stringify(webhook.json.event), webhook.json.signature, setup.verificationToken)).toBe(false);
    expect(await server.world.config.get('notion.connection.webhookPathHash')).not.toBe(await server.world.config.get('notion.webhookPathHash'));
    expect(await server.world.config.get('notion.connection.handshakeArmedUntil')).toBeUndefined();
    // Each handshake happened once: further events reuse the URL they were given.
    const hashes = [await server.world.config.get('notion.connection.webhookPathHash'), await server.world.config.get('notion.webhookPathHash')];
    expect((await meet(server, WS_A, cookie)).webhook.json).toMatchObject({ status: 200, response: { result: 'page_changed' } });
    expect((await call(server, 'POST', '/dev/webhook', { pageId: own.pageId })).json).toMatchObject({ status: 200 });
    expect([await server.world.config.get('notion.connection.webhookPathHash'), await server.world.config.get('notion.webhookPathHash')]).toEqual(hashes);
  });

  it("leaves a connection webhook that somebody else set up alone: the simulated Notion's event is then refused", async () => {
    const server = await start();
    const cookie = await signIn(server, WS_A);
    const armed = await call(server, 'POST', '/api/admin/connection-webhook-arm', undefined, ADMIN);
    const path = new URL(armed.json.webhookUrl).pathname;
    expect((await call(server, 'POST', path, { verification_token: 'secret_set_up_by_hand' })).status).toBe(200);
    const { webhook } = await meet(server, WS_A, cookie);
    expect(webhook.json).toMatchObject({ status: 404 });
    expect(await server.world.config.get('notion.connection.verificationToken')).toBe('secret_set_up_by_hand');
  });

  it('two people are two accounts, in two workspaces or in one; signing in again gives the same account a new token for the same workspace', async () => {
    const server = await start();
    await install(server, WS_A, USER_A);
    await install(server, WS_B, USER_B);
    const [a, b] = [(await orgOf(server, USER_A)) as string, (await orgOf(server, USER_B)) as string];
    expect(a).not.toBe(b);
    const first = (await server.world.orgTokens.get(a, USER_A, 'notion')) as string;
    const workspaceA = server.world.notionWorkspaces.get(WS_A);
    expect((await install(server, WS_A.toUpperCase(), USER_A.toUpperCase())).headers.location).toBe(`${server.url}/connected.html`);
    expect(await orgOf(server, USER_A)).toBe(a);
    const second = (await server.world.orgTokens.get(a, USER_A, 'notion')) as string;
    expect(second).not.toBe(first);
    // The workspace itself (its pages) is the one it was.
    expect(server.world.notionWorkspaces.get(WS_A)).toBe(workspaceA);
    expect(server.world.workspaces.notion(second)).toBe(server.world.notionWorkspaces.get(WS_A));
    expect(server.world.workspaces.notion((await server.world.orgTokens.get(b, USER_B, 'notion')) as string)).toBe(server.world.notionWorkspaces.get(WS_B));
    expect(server.world.notionWorkspaces.get(WS_A)).not.toBe(server.world.notionWorkspaces.get(WS_B));
    // A third person, in A's workspace: an account of their own, not a seat in A's.
    const third = 'c3c3c3c3-0000-4000-8000-0000000000c3';
    await install(server, WS_A, third);
    expect([a, b]).not.toContain(await orgOf(server, third));
    expect(await server.world.orgTokens.get(a, third, 'notion')).toBeUndefined();
  });

  it('consent without a named workspace or user is for a new workspace, by a new user', async () => {
    const server = await start();
    expect((await install(server, undefined, null)).headers.location).toBe(`${server.url}/connected.html`);
    expect((await install(server, undefined, null)).headers.location).toBe(`${server.url}/connected.html`);
    const workspaces = [...server.world.notionWorkspaces.keys()];
    expect(workspaces).toEqual([expect.stringMatching(UUID), expect.stringMatching(UUID)]);
    const people = await server.world.config.list('user:notion:');
    expect(people.map((entry) => entry.key)).toEqual([expect.stringMatching(/^user:notion:[0-9a-f-]{36}$/), expect.stringMatching(/^user:notion:[0-9a-f-]{36}$/)]);
    expect(new Set([...people.map((entry) => entry.value), ...people.map((entry) => entry.key), ...workspaces]).size).toBe(6);
  });

  it("refuses the simulator's own workspace (the default org's) and a denied consent, and ends on the page that says it did not work", async () => {
    const server = await start();
    expect((await install(server, LOCAL_WORKSPACE_ID)).headers.location).toBe(`${server.url}/connect-failed.html`);
    expect(await orgOf(server, USER_A)).toBeUndefined();

    const { authorize, cookie, state } = await begin(server);
    const denied = await send(server, 'GET', `${authorize}&workspace=${WS_A}&deny=1`);
    expect(denied.status).toBe(302);
    expect(denied.text).toBe('');
    expect(next(denied)).toBe(`/oauth/notion/callback?state=${state}&error=access_denied`);
    expect(denied.headers['cache-control']).toBe('no-store');
    expect((await send(server, 'GET', next(denied), { headers: { cookie } })).headers.location).toBe(`${server.url}/connect-failed.html`);
    expect(await orgOf(server, USER_A)).toBeUndefined();
    // No workspace came of a consent that was denied.
    expect(server.world.notionWorkspaces.has(WS_A)).toBe(false);
  });

  it('the callback needs the cookie of the browser that began', async () => {
    const server = await start();
    const { authorize } = await begin(server);
    const consent = await send(server, 'GET', `${authorize}&workspace=${WS_A}&user=${USER_A}`);
    expect((await send(server, 'GET', next(consent))).headers.location).toBe(`${server.url}/connect-failed.html`);
    const other = await begin(server);
    expect((await send(server, 'GET', next(consent), { headers: { cookie: other.cookie } })).headers.location).toBe(`${server.url}/connect-failed.html`);
    expect(await orgOf(server, USER_A)).toBeUndefined();
  });

  it.each([
    ['another client id', (q: URLSearchParams) => q.set('client_id', 'someone-else')],
    ['no client id', (q: URLSearchParams) => q.delete('client_id')],
    ['a redirect URI that is not the registered one', (q: URLSearchParams) => q.set('redirect_uri', 'https://evil.example/callback')],
    ['no redirect URI', (q: URLSearchParams) => q.delete('redirect_uri')],
    ['no state', (q: URLSearchParams) => q.delete('state')],
    ['an empty state', (q: URLSearchParams) => q.set('state', '')],
    ['a workspace that is not an id', (q: URLSearchParams) => q.set('workspace', 'acme')],
    ['a user that is not an id', (q: URLSearchParams) => q.set('user', 'ann')],
  ])('the simulated authorize page answers 400 invalid_request to %s, and redirects nowhere', async (_name, change) => {
    const server = await start();
    const { authorize } = await begin(server);
    const [pathname, search] = authorize.split('?') as [string, string];
    const query = new URLSearchParams(search);
    change(query);
    const answer = await send(server, 'GET', `${pathname}?${query.toString()}`);
    expect(answer).toMatchObject({ status: 400, json: { error: 'invalid_request' } });
    expect(answer.headers.location).toBeUndefined();
    expect(server.world.notionWorkspaces.size).toBe(0);
  });

  describe('the simulated token endpoint', () => {
    afterEach(() => void vi.restoreAllMocks());

    /** A server whose connection's credentials (as it sends them to the token endpoint) are known, and a fresh code for WS_A. */
    async function withCredentials() {
      // The server sends them with the `fetch` it finds when it starts: watched from before that.
      const fetched = vi.spyOn(globalThis, 'fetch');
      const server = await start();
      await install(server, WS_B);
      const sent = fetched.mock.calls.find(([target]) => String(target).endsWith('/dev/notion/oauth/token')) as unknown as [string, { headers: Record<string, string>; body: string }];
      const authorization = sent[1].headers.authorization as string;
      const redirectUri = (JSON.parse(sent[1].body) as { redirect_uri: string }).redirect_uri;
      const code = async (): Promise<string> => {
        const { authorize } = await begin(server);
        return new URL(String((await send(server, 'GET', `${authorize}&workspace=${WS_A}&user=${USER_A}`)).headers.location)).searchParams.get('code') as string;
      };
      /** `auth` null: no Authorization header at all. */
      const token = (body: unknown, auth: string | null = authorization): Promise<Answer> =>
        send(server, 'POST', '/dev/notion/oauth/token', { body, headers: auth === null ? {} : { authorization: auth } });
      return { server, authorization, redirectUri, code, token };
    }

    it('exchanges a code once, with the redirect URI it was issued for, for a new token that opens the code\'s workspace', async () => {
      const s = await withCredentials();
      expect(s.redirectUri).toBe(`${s.server.url}/oauth/notion/callback`);
      const code = await s.code();
      const answer = await s.token({ grant_type: 'authorization_code', code, redirect_uri: s.redirectUri });
      expect(answer.status).toBe(200);
      expect(answer.json).toEqual({ access_token: expect.stringMatching(/^ntn_sim_[\w-]{32}$/), token_type: 'bearer', bot_id: expect.stringMatching(UUID), workspace_id: WS_A, workspace_name: 'simulated workspace', owner: { type: 'user', user: { object: 'user', id: USER_A, name: 'simulated user', type: 'person' } } });
      expect(s.server.world.workspaces.notion(answer.json.access_token)).toBe(s.server.world.notionWorkspaces.get(WS_A));
      // A code is good for one exchange.
      expect(await s.token({ grant_type: 'authorization_code', code, redirect_uri: s.redirectUri })).toMatchObject({ status: 400, json: { error: 'invalid_grant' } });
      // Another code, another token.
      const again = await s.token({ code: await s.code(), redirect_uri: s.redirectUri });
      expect(again.json.access_token).not.toBe(answer.json.access_token);
    });

    it('answers 401 invalid_client without the connection\'s credentials, and the code stays good', async () => {
      const s = await withCredentials();
      const code = await s.code();
      const body = { code, redirect_uri: s.redirectUri };
      const [scheme, value] = s.authorization.split(' ') as [string, string];
      const decoded = Buffer.from(value, 'base64').toString('utf8');
      expect(scheme).toBe('Basic');
      expect(decoded.startsWith(`${OAUTH_SIM_CLIENT_ID}:secret_`)).toBe(true);
      for (const auth of [null, '', `Bearer ${value}`, `Basic ${Buffer.from(`${decoded}x`).toString('base64')}`, `Basic ${Buffer.from(`other:${decoded.split(':')[1]}`).toString('base64')}`]) {
        expect(await s.token(body, auth), String(auth)).toMatchObject({ status: 401, json: { error: 'invalid_client' } });
      }
      expect((await s.token(body)).status).toBe(200);
    });

    it('answers 400 invalid_grant to an unknown code, to no code, and to a code presented with another redirect URI (which spends it)', async () => {
      const s = await withCredentials();
      expect(await s.token({ code: 'never-issued', redirect_uri: s.redirectUri })).toMatchObject({ status: 400, json: { error: 'invalid_grant' } });
      expect(await s.token({ redirect_uri: s.redirectUri })).toMatchObject({ status: 400, json: { error: 'invalid_grant' } });
      const code = await s.code();
      expect(await s.token({ code, redirect_uri: `${s.redirectUri}/` })).toMatchObject({ status: 400, json: { error: 'invalid_grant' } });
      expect(await s.token({ code })).toMatchObject({ status: 400, json: { error: 'invalid_grant' } });
      expect(await s.token({ code, redirect_uri: s.redirectUri })).toMatchObject({ status: 400, json: { error: 'invalid_grant' } });
    });

    it('answers 400 invalid_request to a body that is not JSON', async () => {
      const s = await withCredentials();
      expect(await s.token('code=abc')).toMatchObject({ status: 400, json: { error: 'invalid_request' } });
    });
  });

  it('the simulated endpoints answer their own method only, and no page of another origin', async () => {
    const server = await start();
    const { authorize } = await begin(server);
    expect((await send(server, 'POST', authorize)).status).toBe(404);
    expect((await send(server, 'GET', '/dev/notion/oauth/token')).status).toBe(404);
    expect((await send(server, 'GET', authorize, { headers: { origin: 'https://evil.example' } })).status).toBe(403);
    expect((await send(server, 'POST', '/dev/notion/oauth/token', { body: {}, headers: { origin: 'https://evil.example' } })).status).toBe(403);
    expect(server.world.notionWorkspaces.size).toBe(0);
  });

  it('without /dev there is no simulated Notion and no public connection: the install routes and the simulated endpoints are 404', async () => {
    const server = await start({ dev: false });
    for (const path of ['/oauth/notion/start', '/oauth/notion/callback?state=s&code=c', '/dev/notion/oauth/authorize?client_id=x']) {
      expect((await send(server, 'GET', path)).status, path).toBe(404);
    }
    expect((await send(server, 'POST', '/dev/notion/oauth/token', { body: {} })).status).toBe(404);
  });

  it('uses the public connection it is given instead of the simulated one, with or without /dev', async () => {
    for (const dev of [true, false]) {
      const exchanged: string[] = [];
      const server = await start({
        dev,
        notionOAuth: {
          authorizeUrl: (redirectUri, state) => `https://notion.example/authorize?to=${encodeURIComponent(redirectUri)}&state=${state}`,
          exchangeCode: async (code) => {
            exchanged.push(code);
            return { accessToken: 'ntn_given', workspaceId: WS_A, userId: USER_A };
          },
        },
      });
      const started = await send(server, 'GET', '/oauth/notion/start');
      const target = new URL(String(started.headers.location));
      expect(`${target.origin}${target.pathname}`).toBe('https://notion.example/authorize');
      expect(target.searchParams.get('to')).toBe(`${server.url}/oauth/notion/callback`);
      const state = target.searchParams.get('state') as string;
      const done = await send(server, 'GET', `/oauth/notion/callback?state=${state}&code=given-code`, { headers: { cookie: cookieOf(started) } });
      expect(done.headers.location).toBe(`${server.url}/connected.html`);
      expect(exchanged).toEqual(['given-code']);
      expect(await server.world.orgTokens.get((await orgOf(server, USER_A)) as string, USER_A, 'notion')).toBe('ntn_given');
    }
  });
  describe('paid subscriptions against the simulated Stripe', () => {
    const on = async (server: LocalServer): Promise<Answer> => call(server, 'POST', '/dev/billing', { on: true });
    const me = async (server: LocalServer, cookie: string) => (await asPerson(server, cookie, 'GET', '/api/me')).json as { account: { plan: string }; billing?: Record<string, unknown> };
    /** The owner asks for the payment page of `plan`; resolves with its path on this server. */
    async function checkout(server: LocalServer, cookie: string, plan = 'team'): Promise<string> {
      const answer = await asPerson(server, cookie, 'POST', '/api/account/checkout', { plan });
      expect(answer.status).toBe(200);
      expect(String(answer.json.url).startsWith(`${server.url}/dev/stripe/checkout/cs_sim`)).toBe(true);
      return new URL(answer.json.url as string).pathname;
    }
    /** Billing is on, a person signed in and paid for `plan`. */
    async function subscribed(plan = 'team'): Promise<{ server: Started; cookie: string }> {
      const server = await start();
      await on(server);
      const cookie = await signIn(server, WS_A);
      expect((await send(server, 'GET', await checkout(server, cookie, plan))).status).toBe(302);
      return { server, cookie };
    }
    const change = (server: LocalServer, body: unknown): Promise<Answer> => call(server, 'POST', '/dev/stripe/subscription', body);

    it('is off until it is turned on: no payment route, nothing of billing on the account screen or a board, no payment page', async () => {
      const server = await start();
      const cookie = await signIn(server, WS_A);
      expect((await asPerson(server, cookie, 'POST', '/api/account/checkout', { plan: 'team' })).status).toBe(404);
      expect('billing' in (await me(server, cookie))).toBe(false);
      expect('paidPlans' in (await snapshot(server, await pushMeeting(server)))).toBe(false);
      expect((await send(server, 'POST', '/webhooks/stripe', { body: '{}', headers: { 'stripe-signature': server.world.stripe.sign('{}') } })).status).toBe(404);
      expect((await send(server, 'GET', '/dev/stripe/checkout/cs_sim1')).status).toBe(404);
    });

    it('POST /dev/billing turns it on and off again, for the same accounts and the same Stripe', async () => {
      const server = await start();
      const cookie = await signIn(server, WS_A);
      expect(await on(server)).toMatchObject({ status: 200, json: { on: true } });
      expect(await me(server, cookie)).toMatchObject({ account: { plan: 'free' }, billing: {} });
      expect((await snapshot(server, await pushMeeting(server))).paidPlans).toBe(true);
      await send(server, 'GET', await checkout(server, cookie));
      expect(await call(server, 'POST', '/dev/billing', { on: false })).toMatchObject({ status: 200, json: { on: false } });
      expect((await asPerson(server, cookie, 'POST', '/api/account/billing-portal')).status).toBe(404);
      // What was paid for stays the account's plan.
      expect((await me(server, cookie)).account.plan).toBe('team');
      for (const body of [{}, { on: 'yes' }, { on: 1 }]) expect((await call(server, 'POST', '/dev/billing', body)).status).toBe(400);
      await on(server);
      expect((await me(server, cookie)).billing).toMatchObject({ status: 'active' });
    });

    it('starts with billing on when asked to', async () => {
      const server = await start({ billing: true });
      const cookie = await signIn(server, WS_A);
      expect((await me(server, cookie)).billing).toEqual({});
    });

    it('the payment page pays at once: Stripe\'s signed events arrive through the real webhook route, and the browser is sent back to the plan section', async () => {
      const server = await start();
      await on(server);
      const cookie = await signIn(server, WS_A);
      const page = await checkout(server, cookie, 'business');
      // Only the page itself, asked for the way a browser opens it, pays: nothing next to it, under it or around it.
      const id = page.split('/').at(-1) as string;
      for (const [method, path] of [['POST', page], ['GET', `${page}/more`], ['GET', `/dev/x${page}`], ['GET', `/dev/stripe/portal/${id}`], ['GET', '/dev/stripe/checkout/cs_sim9']] as const) {
        const answer = await send(server, method, path);
        expect([method, path, answer.status]).toEqual([method, path, 404]);
      }
      expect((await send(server, 'GET', '/dev/stripe/checkout/cs_sim9')).json).toEqual({ error: 'not_found' });
      expect(server.world.stripe.subscriptions).toEqual([]);
      expect((await me(server, cookie)).account.plan).toBe('free');
      const paid = await send(server, 'GET', page);
      expect(paid.status).toBe(302);
      expect(paid.text).toBe('');
      expect(paid.headers.location).toBe(`${server.url}/account.html?checkout=success#plan`);
      expect(paid.headers['cache-control']).toBe('no-store');
      expect(await me(server, cookie)).toMatchObject({ account: { plan: 'business' }, billing: { status: 'active', cancelAtPeriodEnd: false } });
      expect(await server.world.config.list('billing:event:')).toHaveLength(3);
      // Everything Stripe had to say was said.
      expect(server.world.stripe.take()).toEqual([]);
      // A page that was paid is no page any more, and neither is one that never was.
      expect((await send(server, 'GET', page)).status).toBe(404);
      expect((await send(server, 'GET', '/dev/stripe/checkout/cs_sim9')).status).toBe(404);
      expect((await send(server, 'POST', page)).status).toBe(404);
    });

    it('the payment page with ?cancel sends the browser back without paying', async () => {
      const server = await start();
      await on(server);
      const cookie = await signIn(server, WS_A);
      const page = await checkout(server, cookie);
      const back = await send(server, 'GET', `${page}?cancel`);
      expect([back.status, back.headers.location]).toEqual([302, `${server.url}/account.html?checkout=cancelled#plan`]);
      expect(await me(server, cookie)).toMatchObject({ account: { plan: 'free' }, billing: {} });
      expect(server.world.stripe.subscriptions).toEqual([]);
      // It can still be paid.
      expect((await send(server, 'GET', page)).headers.location).toBe(`${server.url}/account.html?checkout=success#plan`);
    });

    it('the portal sends the browser back to the plan section', async () => {
      const { server, cookie } = await subscribed();
      const portal = await asPerson(server, cookie, 'POST', '/api/account/billing-portal');
      expect(portal.json).toEqual({ url: `${server.url}/dev/stripe/portal/bps_sim1` });
      const back = await send(server, 'GET', '/dev/stripe/portal/bps_sim1');
      expect([back.status, back.headers.location, back.headers['cache-control']]).toEqual([302, `${server.url}/account.html#plan`, 'no-store']);
      expect((await send(server, 'GET', '/dev/stripe/portal/bps_sim2')).status).toBe(404);
      // The id of a portal page is no payment page.
      expect((await send(server, 'GET', '/dev/stripe/checkout/bps_sim1')).status).toBe(404);
      expect((await send(server, 'GET', '/dev/stripe/nothing/bps_sim1')).status).toBe(404);
    });

    it('POST /dev/stripe/subscription plays what happens at Stripe: a failed payment, the end, a change of plan, an end at the end of the period', async () => {
      const { server, cookie } = await subscribed('team');
      expect(await change(server, { status: 'past_due', event: 'invoice.payment_failed' })).toMatchObject({ status: 200, json: { id: 'sub_sim1', delivered: [200] } });
      expect(await me(server, cookie)).toMatchObject({ account: { plan: 'team' }, billing: { status: 'past_due' } });
      // What is not named stays as it was.
      expect(server.world.stripe.subscriptions[0]).toMatchObject({ price: 'price_simTeam', cancelAtPeriodEnd: false });
      await change(server, { status: 'active', plan: 'business' });
      expect(await me(server, cookie)).toMatchObject({ account: { plan: 'business' }, billing: { status: 'active', cancelAtPeriodEnd: false } });
      await change(server, { id: 'sub_sim1', cancelAtPeriodEnd: true });
      expect((await me(server, cookie)).billing).toMatchObject({ status: 'active', cancelAtPeriodEnd: true });
      await change(server, { status: 'canceled', event: 'customer.subscription.deleted' });
      expect(await me(server, cookie)).toMatchObject({ account: { plan: 'free' }, billing: { status: 'canceled' } });
    });

    it('POST /dev/stripe/subscription refuses what is no state, plan or flag (400), and knows only subscriptions that exist (404)', async () => {
      const server = await start();
      await on(server);
      expect((await change(server, { status: 'past_due' })).status).toBe(404);
      const cookie = await signIn(server, WS_A);
      await send(server, 'GET', await checkout(server, cookie));
      for (const body of [{ status: 'nonsense' }, { plan: 'free' }, { plan: 'gold' }, { cancelAtPeriodEnd: 'yes' }, { status: 3 }, { event: 5 }]) {
        expect([body, (await change(server, body)).status]).toEqual([body, 400]);
      }
      const said = async (body: unknown): Promise<unknown> => (await change(server, body)).json;
      expect(await said({ status: 'nonsense' })).toEqual({ error: 'status must be a subscription status' });
      expect(await said({ plan: 'free' })).toEqual({ error: 'plan must be a paid plan' });
      expect(await said({ cancelAtPeriodEnd: 'yes' })).toEqual({ error: 'cancelAtPeriodEnd must be true or false' });
      expect((await call(server, 'POST', '/dev/billing', { on: 'yes' })).json).toEqual({ error: 'on must be true or false' });
      expect((await change(server, { id: 'sub_sim7', status: 'past_due' })).status).toBe(404);
      expect((await me(server, cookie)).billing).toMatchObject({ status: 'active' });
    });

    it('GET /dev/stripe/state shows what Stripe holds', async () => {
      const { server } = await subscribed('personal');
      const orgId = await orgOf(server, USER_A);
      expect((await call(server, 'GET', '/dev/stripe/state')).json).toEqual({
        customers: [{ id: 'cus_sim1', account: orgId, deleted: false }],
        subscriptions: [{ id: 'sub_sim1', customerId: 'cus_sim1', account: orgId, price: 'price_simPersonal', status: 'active', cancelAtPeriodEnd: false, periodEnd: expect.any(Number) }],
      });
    });

    it('what the app does at Stripe comes back as events too: scheduling the deletion of the account ends the subscription, and Stripe says so', async () => {
      const { server, cookie } = await subscribed();
      expect((await asPerson(server, cookie, 'DELETE', '/api/account')).status).toBe(200);
      expect(server.world.stripe.subscriptions[0]?.status).toBe('canceled');
      expect(server.world.stripe.take()).toEqual([]);
      expect(await server.world.config.list('billing:event:')).toHaveLength(4);
    });

    it('signs with secrets of this run: what anybody could know in advance is no signature', async () => {
      const server = await start({ billing: true });
      const other = await start();
      const { secretKey, webhookSecret } = server.world.stripe;
      expect(secretKey).toMatch(/^sk_test_[\w-]{32}$/);
      expect(webhookSecret).toMatch(/^whsec_[\w-]{32}$/);
      expect(other.world.stripe.webhookSecret).not.toBe(webhookSecret);
      expect(other.world.stripe.secretKey).not.toBe(secretKey);
      const body = '{}';
      expect((await send(server, 'POST', '/webhooks/stripe', { body, headers: { 'stripe-signature': other.world.stripe.sign(body) } })).status).toBe(400);
      expect((await send(server, 'POST', '/webhooks/stripe', { body, headers: { 'stripe-signature': server.world.stripe.sign(body) } })).status).toBe(200);
    });

    it('is not there without /dev: no simulated Stripe, no billing', async () => {
      const server = await start({ dev: false, billing: true });
      expect((await send(server, 'POST', '/webhooks/stripe', { body: '{}', headers: { 'stripe-signature': server.world.stripe.sign('{}') } })).status).toBe(404);
      expect((await call(server, 'POST', '/dev/billing', { on: true })).status).toBe(404);
      expect((await send(server, 'GET', '/dev/stripe/portal/bps_sim1')).status).toBe(404);
    });
  });
});
