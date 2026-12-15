/**
 * Local runtime: the whole system in one node:http server, offline.
 *
 *   GET  /*            the built web board (dist/web) + a generated /config.json (same-origin endpoints)
 *   *    /api/*        the production HTTP router (`route`)
 *   POST /webhooks/*   the production HTTP router (`route`)
 *   WS   /ws           the production WebSocket lifecycle (`wsConnect` / `wsDisconnect`)
 *   *    /dev/*        dev-only controls driving the Notion simulator, the tick queue and the sweep (see `devRoutes`)
 *
 * Ticks run on real timers (`msPerSecond` scales the delays; a failed tick is redelivered like a
 * queue message would be), time and ids are the system's.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, STATUS_CODES } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { NOTION_VERSION } from '../adapters/notion-http.js';
import { randomIds, systemClock } from '../adapters/system.js';
import { createApp } from '../app/app.js';
import type { App } from '../app/app.js';
import { defaultConfig } from '../app/config.js';
import type { AppConfig } from '../app/config.js';
import { route } from '../app/http.js';
import { wsConnect, wsDisconnect } from '../app/ws.js';
import type { Logger, NotionGateway, Summarizer } from '../core/ports.js';
import { DemoSummarizer } from './demo-summarizer.js';
import { FakeNotion, MemoryConfigStore, MemoryConnectionRepository, MemoryMeetingRepository, silentLogger } from './memory.js';

export interface LocalServerOptions {
  /** TCP port; 0 (default) picks a free one. */
  port?: number;
  /** Interface to bind (default 127.0.0.1). */
  host?: string;
  /** Directory of the built web board (dist/web). */
  webRoot: string;
  /** Real milliseconds per scheduled "second" (default 1000 = real time; smaller = faster ticks). */
  msPerSecond?: number;
  /** App configuration overrides; `publicBaseUrl` defaults to the server's own URL. */
  config?: Partial<AppConfig>;
  /** Default: the offline rule-based `DemoSummarizer`. */
  summarizer?: Summarizer;
  /** Default: the Notion simulator (`world.notion`), driven through `/dev/*`. */
  notion?: NotionGateway;
  /** Default: silent. */
  log?: Logger;
}

/** The in-memory state behind a local server. */
export interface LocalWorld {
  meetings: MemoryMeetingRepository;
  connections: MemoryConnectionRepository;
  /** The Notion simulator (always present; unused by the app when a real gateway was given). */
  notion: FakeNotion;
  config: MemoryConfigStore;
  log: Logger;
}

export interface LocalServer {
  /** e.g. `http://127.0.0.1:8787` */
  url: string;
  /** e.g. `ws://127.0.0.1:8787/ws` */
  wsUrl: string;
  world: LocalWorld;
  app: App;
  close(): Promise<void>;
}

interface Reply {
  status: number;
  headers: Record<string, string>;
  body: string | Buffer;
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};
const JSON_TYPE = CONTENT_TYPES['.json'] as string;

const json = (status: number, data: unknown): Reply => ({
  status,
  headers: { 'content-type': JSON_TYPE, 'cache-control': 'no-store' },
  body: JSON.stringify(data),
});

/** A dev request the caller got wrong (400). */
class DevError extends Error {}

function field(body: Record<string, unknown>, name: string): string | undefined {
  const value = body[name];
  if (value !== undefined && typeof value !== 'string') throw new DevError(`${name} must be a string`);
  return value;
}

function required(body: Record<string, unknown>, name: string): string {
  const value = field(body, name);
  if (!value) throw new DevError(`${name} is required`);
  return value;
}

function devBody(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw || '{}');
  } catch {
    throw new DevError('body is not JSON');
  }
  if (typeof parsed !== 'object' || parsed === null) throw new DevError('body is not a JSON object');
  return parsed as Record<string, unknown>;
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function staticFile(webRoot: string, pathname: string): Promise<Reply> {
  try {
    const decoded = decodeURIComponent(pathname.endsWith('/') ? `${pathname}index.html` : pathname);
    // The path is absolute, so normalizing it first keeps any '..' inside the web root.
    const file = path.join(webRoot, path.normalize(decoded));
    return {
      status: 200,
      headers: {
        'content-type': CONTENT_TYPES[path.extname(file)] ?? 'application/octet-stream',
        'cache-control': 'no-store',
      },
      body: await readFile(file),
    };
  } catch {
    return json(404, { error: 'not_found' });
  }
}

export async function startLocalServer(options: LocalServerOptions): Promise<LocalServer> {
  const { host = '127.0.0.1', webRoot, msPerSecond = 1000, log = silentLogger } = options;
  const world: LocalWorld = {
    meetings: new MemoryMeetingRepository(),
    connections: new MemoryConnectionRepository(),
    notion: new FakeNotion(),
    config: new MemoryConfigStore(),
    log,
  };
  const simulator = world.notion;
  const sockets = new Map<string, WebSocket>();
  /** The secret the simulated Notion signs its webhooks with. */
  const webhookSecret = `secret_${randomIds.randomId()}`;
  let closed = false;

  const server = createServer((request, response) => {
    handle(request).then(
      (reply) => response.writeHead(reply.status, reply.headers).end(reply.body),
      (error: unknown) => {
        // Stryker disable next-line StringLiteral: log text
        log.error('request failed', { error: String(error) });
        const reply = json(500, { error: 'internal' });
        response.writeHead(reply.status, reply.headers).end(reply.body);
      },
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, resolve);
  });
  const origin = `${host}:${(server.address() as AddressInfo).port}`;
  const url = `http://${origin}`;

  const config = defaultConfig({ publicBaseUrl: url, ...options.config });

  /** The tick messages waiting in the queue. */
  const queued = new Set<{ meetingId: string; timer: ReturnType<typeof setTimeout> }>();

  /** The tick queue: delivers a tick message after `delayMs`, and again whenever handling it failed. */
  function deliverTick(meetingId: string, seq: number, delayMs: number): void {
    const timer = setTimeout(() => {
      queued.delete(message);
      if (closed) return;
      app.tick(meetingId, seq).catch((error: unknown) => {
        // Stryker disable next-line StringLiteral: log text
        log.error('tick failed', { meetingId, seq, error: String(error) });
        // Like the queue in production: the message comes back, and the app accepts it again once
        // the lease of the failed attempt has run out (measured on the real clock, hence not scaled).
        deliverTick(meetingId, seq, config.tickLeaseSeconds * 1000);
      });
    }, delayMs);
    const message = { meetingId, timer };
    queued.add(message);
  }

  const app = createApp(
    {
      meetings: world.meetings,
      connections: world.connections,
      config: world.config,
      notion: options.notion ?? simulator,
      summarizer: options.summarizer ?? new DemoSummarizer(),
      clock: systemClock,
      ids: randomIds,
      log,
      broadcaster: {
        async send(connectionId, message) {
          const socket = sockets.get(connectionId);
          if (socket?.readyState !== WebSocket.OPEN) return false;
          socket.send(JSON.stringify(message));
          return true;
        },
      },
      scheduler: {
        async scheduleTick(meetingId, delaySeconds, seq) {
          deliverTick(meetingId, seq, delaySeconds * msPerSecond);
        },
      },
    },
    config,
  );

  const onRouteError = (error: unknown): void => {
    // Stryker disable next-line StringLiteral: log text
    log.error('route failed', { error: String(error) });
  };

  /** Plays Notion: the one-time verification handshake, then a signed `page.content_updated` event. */
  async function deliverWebhook(pageId: string): Promise<unknown> {
    const post = (body: string, headers: Record<string, string>) =>
      route(app, { method: 'POST', path: '/webhooks/notion', query: {}, headers, body }, onRouteError);
    // Repeating the handshake is harmless: the app keeps the first token it was given.
    await post(JSON.stringify({ verification_token: webhookSecret }), {});
    const event = {
      id: randomUUID(),
      timestamp: systemClock.now(),
      type: 'page.content_updated',
      entity: { id: pageId, type: 'page' },
      data: {
        updated_blocks: (await simulator.findMeetingBlocks(pageId)).map((block) => ({ id: block.blockId, type: 'block' })),
      },
      workspace_id: 'local-workspace',
      subscription_id: 'local-subscription',
      integration_id: 'local-integration',
      attempt_number: 1,
      api_version: NOTION_VERSION,
    };
    const body = JSON.stringify(event);
    const signature = `sha256=${createHmac('sha256', webhookSecret).update(body).digest('hex')}`;
    const delivered = await post(body, { 'x-notion-signature': signature });
    return { event, signature, status: delivered.status, response: JSON.parse(delivered.body) as unknown };
  }

  const devRoutes: Record<string, (body: Record<string, unknown>) => unknown> = {
    /** Creates a page holding a meeting-notes block that is being transcribed. */
    'POST /dev/meetings': (body) => {
      const pageId = field(body, 'pageId') || randomUUID();
      const blockId = field(body, 'blockId') || randomUUID();
      const title = field(body, 'title') || 'ミーティング';
      simulator.addMeetingBlock({ pageId, blockId, title, state: 'in_progress', lastActivityAt: systemClock.now() });
      return { pageId, blockId };
    },
    /** Appends one transcript line. */
    'POST /dev/transcript': (body) => ({
      sourceId: simulator.appendTranscript(required(body, 'blockId'), required(body, 'text'), field(body, 'speaker')),
    }),
    /** Rewrites a transcript line (Notion refines text while recording). */
    'POST /dev/transcript/edit': (body) => {
      simulator.editTranscript(required(body, 'blockId'), required(body, 'sourceId'), required(body, 'text'));
      return { ok: true };
    },
    /** Stops the recording: the block reports its notes as ready. */
    'POST /dev/end': (body) => {
      simulator.updateBlock(required(body, 'blockId'), { state: 'ended', lastActivityAt: systemClock.now() });
      return { ok: true };
    },
    /** Notion notifies the app that the page changed (through the real webhook route). */
    'POST /dev/webhook': (body) => deliverWebhook(required(body, 'pageId')),
    /** Drops every live WebSocket, as a network blip would. */
    'POST /dev/disconnect': () => {
      const closing = [...sockets.values()];
      for (const socket of closing) socket.terminate();
      return { closed: closing.length };
    },
    /** Loses the queued tick message(s) of a meeting, as if they had died in a dead-letter queue: its tick chain stops. */
    'POST /dev/chain/kill': (body) => {
      const meetingId = required(body, 'meetingId');
      const lost = [...queued].filter((message) => message.meetingId === meetingId);
      for (const message of lost) {
        clearTimeout(message.timer);
        queued.delete(message);
      }
      return { dropped: lost.length };
    },
    /** Runs the periodic sweep once (production: every minute): repairs tick chains, detects missed meetings. */
    'POST /dev/sweep': async () => ({ created: (await app.sweep()).length }),
    /** What the simulated Notion pages received. */
    'GET /dev/state': () => ({ boardLinks: simulator.boardLinks }),
  };

  async function dev(method: string, pathname: string, raw: string): Promise<Reply> {
    try {
      const handler = devRoutes[`${method} ${pathname}`];
      if (!handler) throw new Error('unknown dev endpoint');
      return json(200, await handler(devBody(raw)));
    } catch (error) {
      // Anything but a malformed request is the simulator not knowing the page, block or line.
      return json(error instanceof DevError ? 400 : 404, { error: (error as Error).message });
    }
  }

  async function handle(request: IncomingMessage): Promise<Reply> {
    const { pathname, searchParams } = new URL(request.url as string, url);
    const method = request.method as string;
    const body = await readBody(request);
    if (method === 'OPTIONS' || pathname.startsWith('/api/') || pathname.startsWith('/webhooks/')) {
      const headers = request.headers as Record<string, string | undefined>;
      return route(app, { method, path: pathname, query: Object.fromEntries(searchParams), headers, body }, onRouteError);
    }
    if (pathname.startsWith('/dev/')) return dev(method, pathname, body);
    if (method !== 'GET') return json(405, { error: 'method_not_allowed' });
    // Empty values make the board use this very origin for the API and the WebSocket.
    if (pathname === '/config.json') return json(200, { apiBaseUrl: '', wsUrl: '' });
    return staticFile(webRoot, pathname);
  }

  const upgrades = new WebSocketServer({ noServer: true });

  async function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const { pathname, searchParams } = new URL(request.url as string, url);
    const connectionId = randomUUID();
    const status = pathname === '/ws' ? (await wsConnect(app, connectionId, Object.fromEntries(searchParams))).status : 404;
    if (status !== 200) {
      socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\n\r\n`);
      return;
    }
    // No await between registering the connection and holding its socket: a patch can never fall in between.
    upgrades.handleUpgrade(request, socket, head, (webSocket) => {
      sockets.set(connectionId, webSocket);
      // A broken client connection must not take the server down.
      webSocket.on('error', () => {});
      webSocket.on('close', () => {
        sockets.delete(connectionId);
        void wsDisconnect(app, connectionId);
      });
    });
  }

  server.on('upgrade', (request, socket, head) => {
    upgrade(request, socket, head).catch(() => socket.destroy());
  });

  return {
    url,
    wsUrl: `ws://${origin}/ws`,
    world,
    app,
    async close() {
      closed = true;
      for (const socket of sockets.values()) socket.terminate();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
