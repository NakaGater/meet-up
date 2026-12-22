/**
 * Local runtime (v2): the whole system in one node:http server on 127.0.0.1, offline.
 *
 *   GET  /*            the built web board (dist/web) + a generated /config.json (same-origin endpoints)
 *   *    /api/*        the production HTTP router (`route`)
 *   POST /webhooks/*   the production HTTP router (`route`)
 *   GET  /oauth/*      the production HTTP router (`route`): the install of the public Notion connection
 *   WS   /ws           WebSocket protocol v2: every frame goes to `app.wsMessage`, a closed socket to `app.disconnect`
 *   *    /dev/*        dev-only controls driving the Notion, Slack and Stripe simulators, the tick queue and the sweep (see `devRoutes`)
 *
 * Ticks run on real timers (`msPerSecond` scales the delays; a failed tick is redelivered like a
 * queue message would be), time and ids are the system's.
 *
 * Security (SEC-7): the server listens on the loopback interface only, answers only requests whose
 * `Host` is this server under a loopback name (anything else: 421, which defeats DNS rebinding),
 * sends no CORS header, protects the admin API with a key that is random per run unless one is
 * configured, and serves `/dev/*` only outside production, to loopback peers, and never to a
 * request another web origin made. A WebSocket handshake carrying an `Origin` must come from the
 * board itself. Every response carries the security headers of production (SEC-6), so that a
 * Content-Security-Policy violation shows up here first.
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
import { HttpNotionOAuthClient } from '../adapters/notion-oauth.js';
import { HttpSlackGateway } from '../adapters/slack-http.js';
import { HttpStripeGateway } from '../adapters/stripe-http.js';
import { randomIds, sleep, systemClock } from '../adapters/system.js';
import { createApp } from '../app/app.js';
import type { App, Deps } from '../app/app.js';
import { defaultConfig, MAX_BODY_BYTES, NOTION_OAUTH_CALLBACK_PATH, WEBHOOK_KEYS } from '../app/config.js';
import type { WebhookSubscription } from '../app/config.js';
import type { AppConfig } from '../app/config.js';
import { isPaidPlan, isSubscriptionStatus } from '../core/billing.js';
import { route } from '../app/http.js';
import { parseNotionPageId } from '../core/notion.js';
import type { Logger, NotionGateway, NotionOAuthClient, Summarizer } from '../core/ports.js';
import { DemoSummarizer } from './demo-summarizer.js';
import {
  FakeNotion,
  MemoryConfigStore,
  MemoryConnectionRepository,
  MemoryMeetingRepository,
  MemoryOrgTokenStore,
  MemoryWorkspaces,
  memoryOrgConnections,
  silentLogger,
} from './memory.js';
import { SlackSimulator } from './slack-sim.js';
import type { NotesMode } from './slack-sim.js';
import { StripeSimulator } from './stripe-sim.js';

export interface LocalServerOptions {
  /** TCP port; 0 (default) picks a free one. */
  port?: number;
  /**
   * Address to listen on. Default (and the only sensible value): '127.0.0.1', loopback only (SEC-7).
   * Tests listen on all interfaces to show that `/dev/*` still refuses a peer that is not this machine.
   */
  host?: string;
  /** Directory of the built web board (dist/web). */
  webRoot: string;
  /** Real milliseconds per scheduled "second" (default 1000 = real time; smaller = faster ticks). */
  msPerSecond?: number;
  /**
   * App configuration overrides. `publicBaseUrl` defaults to the server's own URL; `adminKey`
   * defaults to a random key per run (`LocalServer.adminKey`), and a given one must have at least
   * 32 characters ('' turns the admin API off).
   */
  config?: Partial<AppConfig>;
  /** Default: the offline rule-based `DemoSummarizer`. */
  summarizer?: Summarizer;
  /** Default: the Notion simulator (`world.notion`), driven through `/dev/*`. */
  notion?: NotionGateway;
  /**
   * The public Notion connection. Default: the simulated Notion's (`/dev/notion/oauth/*`) while `/dev/*`
   * is served, none otherwise (the install routes then answer 404).
   */
  notionOAuth?: NotionOAuthClient;
  /**
   * Whether payments are taken from the start, through the simulated Stripe (`/dev/stripe/*`). Default: no
   * (`POST /dev/billing` turns it on and off while the server runs). Never without `/dev/*`.
   */
  billing?: boolean;
  /** Default: silent. */
  log?: Logger;
  /** Whether `/dev/*` is served. Default: unless `NODE_ENV` is `production`. */
  dev?: boolean;
  /**
   * A WebSocket that sent nothing for this long is dropped, like the gateway in production does
   * after 10 minutes (the default; real milliseconds). The board's keepalive ping prevents it.
   */
  wsIdleMs?: number;
  /**
   * The origins whose pages may show the board in a frame (production: the Notion origins, when the site is
   * deployed with the embedded board; see `pageHeaders`). Default: none, the board is never framed.
   * Each must be exactly an origin (`https://host[:port]`); anything else is refused at start.
   */
  frameAncestors?: string[];
}

/** The in-memory state behind a local server. */
export interface LocalWorld {
  meetings: MemoryMeetingRepository;
  connections: MemoryConnectionRepository;
  /** The Notion simulator (always present; unused by the app when a real gateway was given). */
  notion: FakeNotion;
  /** The Slack simulator: a workspace with huddles, driven through `/dev/slack/*`; the real Slack gateway talks to it. */
  slack: SlackSimulator;
  /** The Stripe simulator: customers, payment pages and subscriptions, driven through `/dev/stripe/*`; the real Stripe gateway talks to it. */
  stripe: StripeSimulator;
  /**
   * The simulated Notion workspaces of customers, by workspace id: one comes into being when somebody
   * authorises the public connection for it (`/dev/notion/oauth/authorize`), and every token issued for
   * it opens it.
   */
  notionWorkspaces: Map<string, FakeNotion>;
  /** The access tokens of the connections of the orgs other than the default one (none until one is stored). */
  orgTokens: MemoryOrgTokenStore;
  /** The simulated workspaces those tokens open: one Notion and one Slack workspace per token. */
  workspaces: MemoryWorkspaces;
  config: MemoryConfigStore;
  log: Logger;
}

export interface LocalServer {
  /** e.g. `http://127.0.0.1:8787` */
  url: string;
  /** e.g. `ws://127.0.0.1:8787/ws` */
  wsUrl: string;
  /** Bearer key of the admin API: the configured one, or the random key of this run. */
  adminKey: string;
  world: LocalWorld;
  app: App;
  close(): Promise<void>;
}

/** The response headers of production (SEC-6), minus HSTS, which means nothing on plain-HTTP loopback. */
export const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy':
    "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; " +
    "frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'permissions-policy':
    'accelerometer=(), autoplay=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), magnetometer=(), ' +
    'microphone=(), midi=(), payment=(), usb=(), browsing-topics=()',
};

/**
 * The headers of the board's own pages and assets (production: the static site behind CloudFront) when
 * the board may be shown in a frame by `frameAncestors`: as `SECURITY_HEADERS`, but `frame-ancestors`
 * names exactly those origins, and there is no `X-Frame-Options` (it cannot name an origin, and DENY
 * would win). Without such origins they are `SECURITY_HEADERS`. API, webhook and dev answers always are.
 * Throws for an entry that is not exactly an origin (nothing else may ever get into the header).
 */
/** An origin as it may stand in `frame-ancestors`: scheme, host name and optional port, in lower case; no wildcard, no path. */
const ORIGIN = /^https?:\/\/[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$/;

export function pageHeaders(frameAncestors: readonly string[] = []): Record<string, string> {
  if (frameAncestors.length === 0) return SECURITY_HEADERS;
  for (const origin of frameAncestors) {
    // Stryker disable next-line StringLiteral: diagnostic text
    if (!ORIGIN.test(origin)) throw new Error(`not an origin: ${origin}`);
  }
  const { 'x-frame-options': _never, ...headers } = SECURITY_HEADERS;
  return {
    ...headers,
    'content-security-policy': (SECURITY_HEADERS['content-security-policy'] as string).replace("frame-ancestors 'none'", `frame-ancestors ${frameAncestors.join(' ')}`),
  };
}

/**
 * The headers of the demo of the landing page (demo.html, which welcome.html shows in an iframe): as
 * `SECURITY_HEADERS`, but the site itself, and no other origin, may show it in a frame. As in production.
 */
const OWN_FRAME_HEADERS: Record<string, string> = {
  ...SECURITY_HEADERS,
  'content-security-policy': (SECURITY_HEADERS['content-security-policy'] as string).replace("frame-ancestors 'none'", "frame-ancestors 'self'"),
  'x-frame-options': 'SAMEORIGIN',
};

/** Largest WebSocket frame accepted, as at the gateway in production (32 KiB); a larger one ends the connection. */
export const MAX_WS_FRAME_BYTES = 32 * 1024;
/** Idle time after which the gateway in production drops a WebSocket. */
const WS_IDLE_MS = 600_000;

interface Reply {
  /** Set on a file of the web board (its document and assets, no other page): the one kind of answer that `frameAncestors` may show in a frame. */
  page?: true;
  /** Set on the demo of the landing page: the one answer the site itself may show in a frame. */
  own?: true;
  status: number;
  headers: Record<string, string>;
  body: string | Buffer;
  /** `Set-Cookie` values, one header each. */
  cookies?: string[];
}

const CONTENT_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.map', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.ico', 'image/x-icon'],
]);
const JSON_TYPE = 'application/json; charset=utf-8';

const json = (status: number, data: unknown): Reply => ({
  status,
  headers: { 'content-type': JSON_TYPE, 'cache-control': 'no-store' },
  body: JSON.stringify(data),
});

/** Whether a peer address is this machine: IPv4 127.0.0.0/8 (also IPv4-mapped) or IPv6 ::1. */
export function isLoopback(address: string | undefined): boolean {
  return address === '::1' || /^(::ffff:)?127\./.test(String(address));
}

/** The workspace id the simulated Notion of the default org sends in its webhook events (the deployment's own workspace). */
export const LOCAL_WORKSPACE_ID = '00000000-0000-4000-8000-000000000000';
/** The simulated Notion's OAuth endpoints, and the client id of the public connection registered with it. */
export const OAUTH_SIM_AUTHORIZE_PATH = '/dev/notion/oauth/authorize';
export const OAUTH_SIM_TOKEN_PATH = '/dev/notion/oauth/token';
export const OAUTH_SIM_CLIENT_ID = 'local-notion-client';
/** Where the simulated Stripe's payment pages (`/checkout/<id>`) and portal (`/portal/<id>`) are. */
export const STRIPE_SIM_PATH = '/dev/stripe';
const STRIPE_SIM_PAGE = /^\/dev\/stripe\/(checkout|portal)\/([^/]+)$/;

const NOTES_MODES: readonly string[] = ['file', 'canvas', 'canvas_info', 'off'];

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

/** A Notion id for the simulator: the given one as a dashed UUID (the app accepts nothing else, SEC-5), or a fresh one. */
function notionId(body: Record<string, unknown>, name: string): string {
  const value = field(body, name);
  if (!value) return randomUUID();
  const id = parseNotionPageId(value);
  if (id === undefined) throw new DevError(`${name} must be a UUID`);
  return id;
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

/** The request body, or undefined when it is larger than `maxBytes` (the excess is read and thrown away). */
async function readBody(request: IncomingMessage, maxBytes: number): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  let tooLarge = false;
  for await (const chunk of request) {
    bytes += (chunk as Buffer).length;
    // Past the limit nothing more is kept: an oversized body takes at most `maxBytes` of memory.
    if (bytes > maxBytes) tooLarge = true;
    else chunks.push(chunk as Buffer);
  }
  return tooLarge ? undefined : Buffer.concat(chunks).toString('utf8');
}

/** Path and query string of a request target (never throws, whatever the client sent). */
function target(request: IncomingMessage): { pathname: string; search: string } {
  const [, pathname, search] = /^([^?]*)\??(.*)$/s.exec(request.url as string) as RegExpExecArray;
  return { pathname: pathname as string, search: search as string };
}

async function staticFile(webRoot: string, pathname: string): Promise<Reply> {
  try {
    const decoded = decodeURIComponent(pathname.endsWith('/') ? `${pathname}index.html` : pathname);
    // The path is absolute, so normalizing it first keeps any '..' inside the web root.
    const file = path.join(webRoot, path.normalize(`/${decoded}`));
    return {
      // Security review, L4: of the pages only the board itself; the account screen and where a sign-in ends are never framed.
      ...(path.extname(file).toLowerCase() === '.html' && path.basename(file) !== 'index.html' ? {} : { page: true }),
      ...(file === path.join(webRoot, 'demo.html') ? { own: true } : {}),
      status: 200,
      headers: {
        'content-type': CONTENT_TYPES.get(path.extname(file)) ?? 'application/octet-stream',
        'cache-control': 'no-store',
      },
      body: await readFile(file),
    };
  } catch {
    return json(404, { error: 'not_found' });
  }
}

export async function startLocalServer(options: LocalServerOptions): Promise<LocalServer> {
  const { webRoot, msPerSecond = 1000, log = silentLogger, wsIdleMs = WS_IDLE_MS } = options;
  const devEnabled = options.dev ?? process.env.NODE_ENV !== 'production';
  const framable = pageHeaders(options.frameAncestors);

  const server = createServer((request, response) => {
    handle(request).then(
      (reply) => response.writeHead(reply.status, { ...reply.headers, ...(reply.cookies ? { 'set-cookie': reply.cookies } : {}), ...(reply.own ? OWN_FRAME_HEADERS : reply.page ? framable : SECURITY_HEADERS) }).end(reply.body),
      (error: unknown) => {
        // Only a request that broke off while its body was read gets here: there is nobody to answer.
        // Stryker disable next-line StringLiteral: log text
        log.error('request failed', { error: String(error) });
      },
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    // Loopback only by default (SEC-7): the dev server is never reachable from another machine.
    server.listen(options.port ?? 0, options.host ?? '127.0.0.1', resolve);
  });
  const { address, port } = server.address() as AddressInfo;
  const url = `http://${address}:${port}`;
  /** The names a browser on this machine can reach the server by; any other `Host` is not us. */
  const hosts = new Set([`${address}:${port}`, `localhost:${port}`, `[::1]:${port}`]);

  const world: LocalWorld = {
    meetings: new MemoryMeetingRepository(),
    connections: new MemoryConnectionRepository(),
    notion: new FakeNotion(),
    // Signing secret and bot token are random per run, like the admin key.
    slack: new SlackSimulator(() => Date.now(), `slk_${randomIds.randomId()}`, `xoxb-${randomIds.randomId()}`),
    // Its keys too; its payment pages and its portal are pages of this server.
    stripe: new StripeSimulator(() => Date.now(), { secretKey: `sk_test_${randomIds.randomId()}`, webhookSecret: `whsec_${randomIds.randomId()}`, pagesUrl: `${url}${STRIPE_SIM_PATH}` }),
    notionWorkspaces: new Map(),
    orgTokens: new MemoryOrgTokenStore(),
    workspaces: new MemoryWorkspaces(() => Date.now(), sleep),
    config: new MemoryConfigStore(),
    log,
  };
  const simulator = world.notion;
  const slackSim = world.slack;
  const stripeSim = world.stripe;
  const sockets = new Map<string, WebSocket>();
  /** The secret the simulated Notion signs its webhooks with. */
  const webhookSecret = `secret_${randomIds.randomId()}`;
  let closed = false;

  // A key per run: nothing a web page or another local user could know in advance.
  // Slack huddles are on, for the simulated workspace and app only.
  const slackConfig = { slackSigningSecret: slackSim.signingSecret, slackTeamId: slackSim.teamId, slackAppId: slackSim.appId };
  // The simulated Notion of the default org is the deployment's own workspace: its events name it.
  const config = defaultConfig({ publicBaseUrl: url, adminKey: randomIds.randomId(), notionWorkspaceId: LOCAL_WORKSPACE_ID, ...slackConfig, ...options.config });

  /**
   * The simulated Notion behind the public connection: the client secret it gave the connection (random
   * per run), the one redirect URI registered for it, and the authorization codes it issued (code -> the
   * workspace and the user who consented).
   */
  const oauthSecret = `secret_${randomIds.randomId()}`;
  const oauthRedirect = `${url}${NOTION_OAUTH_CALLBACK_PATH}`;
  const oauthCodes = new Map<string, { workspaceId: string; userId: string }>();
  const simulatedOAuth = new HttpNotionOAuthClient({
    clientId: OAUTH_SIM_CLIENT_ID,
    clientSecret: oauthSecret,
    fetch,
    authorizeUrl: `${url}${OAUTH_SIM_AUTHORIZE_PATH}`,
    tokenUrl: `${url}${OAUTH_SIM_TOKEN_PATH}`,
  });
  const notionOAuth = options.notionOAuth ?? (devEnabled ? simulatedOAuth : undefined);

  /** The tick messages waiting in the queue. */
  const queued = new Set<{ meetingId: string; timer: ReturnType<typeof setTimeout> }>();

  /** The tick queue: delivers a tick message after `delayMs`, and again whenever handling it failed. */
  function deliverTick(meetingId: string, seq: number, delayMs: number): void {
    if (closed) return;
    const timer = setTimeout(() => {
      queued.delete(message);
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

  const deps: Deps = {
    meetings: world.meetings,
    connections: world.connections,
    config: world.config,
    orgTokens: world.orgTokens,
    // The simulators driven through `/dev/*` are the workspaces of the default org; no other org has a connection until one is stored.
    orgConnections: memoryOrgConnections(
      { orgTokens: world.orgTokens, workspaces: world.workspaces, clock: systemClock },
      { notion: options.notion ?? simulator, slack: new HttpSlackGateway({ token: slackSim.botToken, fetch: slackSim.fetch, sleep }) },
    ),
    notionOAuth,
    summarizer: options.summarizer ?? new DemoSummarizer(),
    clock: systemClock,
    ids: randomIds,
    log,
    sleep,
    random: Math.random,
    broadcaster: {
      async send(connectionId, message) {
        const socket = sockets.get(connectionId);
        if (socket?.readyState !== WebSocket.OPEN) return false;
        socket.send(JSON.stringify(message));
        return true;
      },
      async close(connectionId) {
        sockets.get(connectionId)?.close();
      },
    },
    scheduler: {
      async scheduleTick(meetingId, delaySeconds, seq) {
        deliverTick(meetingId, seq, delaySeconds * msPerSecond);
      },
    },

  };
  /** The same system with and without payments (`/dev/billing` chooses): the simulated Stripe is asked through the real gateway. */
  let apps: { off: App; on: App };
  try {
    apps = {
      off: createApp(deps, config),
      on: createApp({ ...deps, billing: new HttpStripeGateway({ secretKey: stripeSim.secretKey, webhookSecret: stripeSim.webhookSecret, prices: stripeSim.prices, fetch: stripeSim.fetch }) }, config),
    };
  } catch (error) {
    // E.g. an admin key that is too short: nothing keeps listening.
    await new Promise((resolve) => server.close(resolve));
    throw error;
  }
  let active = options.billing === true && devEnabled ? apps.on : apps.off;
  /** The app as it is at the moment: every use case is the one of the system that is switched on. */
  const app = new Proxy({} as App, { get: (_target, name) => active[name as keyof App] });

  /**
   * What the simulated Notion knows of each of its two webhook subscriptions (that of the default org's
   * integration, and that of the public connection): the URL path it posts to (a URL someone else made is
   * unknown to it: its events are answered 404), the secret it signs with, and the admin route that makes the URL.
   */
  // Stryker disable next-line StringLiteral: equivalent, every path without a secret token is answered 404
  const UNKNOWN_PATH = '/webhooks/notion/unknown';
  const subscriptions: Record<WebhookSubscription, { path: string; secret: string; armRoute: string }> = {
    integration: { path: UNKNOWN_PATH, secret: webhookSecret, armRoute: '/api/admin/webhook-arm' },
    connection: { path: UNKNOWN_PATH, secret: `secret_${randomIds.randomId()}`, armRoute: '/api/admin/connection-webhook-arm' },
  };

  const onRouteError = (error: unknown): void => {
    // Stryker disable next-line StringLiteral: log text
    log.error('route failed', { error: String(error) });
  };

  const post = (pathname: string, headers: Record<string, string>, body: string) =>
    route(app, { method: 'POST', path: pathname, query: {}, headers, body }, onRouteError);

  /** Plays Slack: the signed event the Events API delivers for the huddle as it is now, through the real events route. */
  async function deliverSlackEvent(huddle: { channelId: string; messageTs: string }): Promise<Record<string, unknown>> {
    const body = JSON.stringify(slackSim.event(huddle));
    const delivered = await post('/webhooks/slack/events', slackSim.sign(body), body);
    return { ...huddle, status: delivered.status, response: JSON.parse(delivered.body) as unknown };
  }

  /** Plays Stripe: every event it has to send, signed, through the real webhook route. Resolves with the statuses it was answered. */
  async function deliverStripeEvents(): Promise<number[]> {
    const statuses: number[] = [];
    for (const { body, signature } of stripeSim.take()) statuses.push((await post('/webhooks/stripe', { 'stripe-signature': signature }, body)).status);
    return statuses;
  }

  const redirect = (location: string): Reply => ({ status: 302, headers: { location, 'cache-control': 'no-store' }, body: '' });

  /**
   * Plays Stripe's own pages, where the app sends the browser. The payment page (`/checkout/<id>`) is paid
   * at once (Stripe's events are delivered before the browser is sent back to the success address); with
   * `?cancel` the customer goes back without paying. The portal (`/portal/<id>`) just leads back: what a
   * customer would do there is played with `POST /dev/stripe/subscription`.
   */
  async function stripePage(kind: string, id: string, query: URLSearchParams): Promise<Reply> {
    const portal = kind === 'portal' ? stripeSim.portals.find((entry) => entry.id === id) : undefined;
    if (portal !== undefined) return redirect(portal.returnUrl);
    const session = kind === 'checkout' ? stripeSim.sessions.find((entry) => entry.id === id && !entry.paid) : undefined;
    if (session === undefined) return json(404, { error: 'not_found' });
    if (query.has('cancel')) return redirect(session.cancelUrl);
    stripeSim.pay(session.id);
    await deliverStripeEvents();
    return redirect(session.successUrl);
  }

  /** The huddle a dev request names. */
  const huddleOf = (body: Record<string, unknown>) => ({ channelId: required(body, 'channelId'), messageTs: required(body, 'messageTs') });

  /**
   * Plays Notion: a signed `page.content_updated` event through the real webhook route. While the
   * app trusts no webhook secret yet, the handshake comes first; as in production (SEC-5, N4) that
   * takes an admin who arms the webhook through the admin route, which makes the webhook URL. A
   * webhook that someone else set up is left alone (the event is then refused, and reported as such).
   */
  async function deliverWebhook(pageId: string, workspace: string | undefined): Promise<unknown> {
    const notion = workspaceOf(workspace);
    // A customer's workspace reports through the subscription of the public connection, with that subscription's secret.
    const name: WebhookSubscription = workspace === undefined ? 'integration' : 'connection';
    const subscription = subscriptions[name];
    if ((await world.config.get(WEBHOOK_KEYS[name].token)) === undefined) {
      // Stryker disable next-line StringLiteral: equivalent, the arm routes do not read their body
      const armed = await post(subscription.armRoute, { authorization: `Bearer ${config.adminKey}` }, '');
      // Arming makes a new webhook URL with a secret path (second audit, N4): "Notion" is given that URL.
      // (Without an admin key nothing is armed: the event below is then answered 404.)
      const { webhookUrl } = JSON.parse(armed.body) as { webhookUrl?: string };
      if (webhookUrl !== undefined) subscription.path = new URL(webhookUrl).pathname;
      await post(subscription.path, {}, JSON.stringify({ verification_token: subscription.secret }));
    }
    const event = {
      id: randomUUID(),
      timestamp: systemClock.now(),
      type: 'page.content_updated',
      entity: { id: pageId, type: 'page' },
      data: {
        updated_blocks: (await notion.findMeetingBlocks(pageId)).map((block) => ({ id: block.blockId, type: 'block' })),
      },
      // ONE subscription for every workspace that installed the public connection: the event says which one it is about.
      workspace_id: workspace ?? LOCAL_WORKSPACE_ID,
      subscription_id: 'local-subscription',
      integration_id: 'local-integration',
      attempt_number: 1,
      api_version: NOTION_VERSION,
    };
    const body = JSON.stringify(event);
    const signature = `sha256=${createHmac('sha256', subscription.secret).update(body).digest('hex')}`;
    const delivered = await post(subscription.path, { 'x-notion-signature': signature }, body);
    return { event, signature, status: delivered.status, response: JSON.parse(delivered.body) as unknown };
  }

  /** The simulated Notion a dev request is about: the customer's workspace it names, else the default org's. */
  function workspaceOf(workspace: string | undefined): FakeNotion {
    const found = workspace === undefined ? simulator : world.notionWorkspaces.get(workspace);
    if (!found) throw new Error('unknown workspace');
    return found;
  }
  const notionOf = (body: Record<string, unknown>): FakeNotion => workspaceOf(field(body, 'workspace'));

  /**
   * Plays Notion's authorize page: the user named in `user` (a new one when none is named) consents at
   * once, for the workspace named in `workspace` (a new one when none is named), and the browser is sent back to the registered redirect URI with a code
   * for it; with `deny`, with `error=access_denied` instead. A request that does not name the connection
   * and its registered redirect URI goes nowhere.
   */
  function simAuthorize(query: URLSearchParams): Reply {
    const state = query.get('state');
    if (query.get('client_id') !== OAUTH_SIM_CLIENT_ID || query.get('redirect_uri') !== oauthRedirect || !state) return json(400, { error: 'invalid_request' });
    const back = new URLSearchParams({ state });
    if (query.has('deny')) back.set('error', 'access_denied');
    else {
      const workspaceId = notionId({ workspace: query.get('workspace') ?? undefined }, 'workspace');
      const userId = notionId({ user: query.get('user') ?? undefined }, 'user');
      if (!world.notionWorkspaces.has(workspaceId)) world.notionWorkspaces.set(workspaceId, new FakeNotion());
      const code = randomIds.randomId();
      oauthCodes.set(code, { workspaceId, userId });
      back.set('code', code);
    }
    return { status: 302, headers: { location: `${oauthRedirect}?${back.toString()}`, 'cache-control': 'no-store' }, body: '' };
  }

  /**
   * Plays Notion's token endpoint: the connection must present its client id and secret (401
   * `invalid_client` otherwise); a code is exchanged once, with the redirect URI it was issued for (400
   * `invalid_grant` otherwise), for a NEW access token that opens the code's workspace; the answer names the
   * user who consented as its owner, as Notion does for a connection installed for a user.
   */
  function simToken(authorization: string | undefined, raw: string): Reply {
    if (authorization !== `Basic ${Buffer.from(`${OAUTH_SIM_CLIENT_ID}:${oauthSecret}`).toString('base64')}`) return json(401, { error: 'invalid_client' });
    const { code, redirect_uri: redirectUri } = devBody(raw);
    const issued = oauthCodes.get(String(code));
    oauthCodes.delete(String(code));
    if (issued === undefined || redirectUri !== oauthRedirect) return json(400, { error: 'invalid_grant' });
    const { workspaceId, userId } = issued;
    const accessToken = `ntn_sim_${randomIds.randomId()}`;
    world.workspaces.attachNotion(accessToken, workspaceOf(workspaceId));
    const owner = { type: 'user', user: { object: 'user', id: userId, name: 'simulated user', type: 'person' } };
    return json(200, { access_token: accessToken, token_type: 'bearer', bot_id: randomUUID(), workspace_id: workspaceId, workspace_name: 'simulated workspace', owner });
  }

  /** The answer of a simulated OAuth endpoint; a request it cannot make sense of is answered 400. */
  function simulated(answer: () => Reply): Reply {
    try {
      return answer();
    } catch {
      return json(400, { error: 'invalid_request' });
    }
  }

  const devRoutes = new Map<string, (body: Record<string, unknown>) => unknown>([
    /** Creates a page holding a meeting-notes block that is being transcribed. Ids are UUIDs, as in Notion. */
    [
      'POST /dev/meetings',
      (body) => {
        const pageId = notionId(body, 'pageId');
        const blockId = notionId(body, 'blockId');
        const title = field(body, 'title') || 'ミーティング';
        notionOf(body).addMeetingBlock({ pageId, blockId, title, state: 'in_progress', lastActivityAt: systemClock.now() });
        // (`pageTitle`: what Notion shows as the title of the page, for those whose connection reads it.)
        notionOf(body).sharePage(pageId, field(body, 'pageTitle'));
        return { pageId, blockId };
      },
    ],
    /** The user of a customer's workspace shares a page (a new one when none is named) with the public connection: it can be registered. */
    [
      'POST /dev/pages',
      (body) => {
        const pageId = notionId(body, 'pageId');
        notionOf(body).sharePage(pageId);
        return { pageId };
      },
    ],
    /** Appends one transcript line. */
    [
      'POST /dev/transcript',
      (body) => ({
        sourceId: notionOf(body).appendTranscript(required(body, 'blockId'), required(body, 'text'), field(body, 'speaker')),
      }),
    ],
    /** Rewrites a transcript line (Notion refines text while recording). */
    [
      'POST /dev/transcript/edit',
      (body) => {
        notionOf(body).editTranscript(required(body, 'blockId'), required(body, 'sourceId'), required(body, 'text'));
        return { ok: true };
      },
    ],
    /** Stops the recording: the block reports its notes as ready. */
    [
      'POST /dev/end',
      (body) => {
        notionOf(body).updateBlock(required(body, 'blockId'), { state: 'ended', lastActivityAt: systemClock.now() });
        return { ok: true };
      },
    ],
    /** Notion notifies the app that the page changed (through the real webhook route). */
    ['POST /dev/webhook', (body) => deliverWebhook(required(body, 'pageId'), field(body, 'workspace'))],
    /** What is in a customer's simulated Notion workspace right now: the callouts of its pages and the blocks written to their ends. */
    [
      'POST /dev/workspace/state',
      (body) => {
        const notion = workspaceOf(required(body, 'workspace'));
        return { boardLinks: notion.boardLinks, pages: notion.allPages() };
      },
    ],
    /**
     * Somebody starts a Slack huddle (optionally named; `notes`: how its transcript is found, 'off' = no AI
     * notes; `late`: the notes only show up after the end), and Slack delivers the event: the meeting is detected.
     */
    [
      'POST /dev/slack/huddles',
      (body) => {
        const notes = field(body, 'notes') ?? 'file';
        if (!NOTES_MODES.includes(notes)) throw new DevError(`notes must be one of ${NOTES_MODES.join(', ')}`);
        return deliverSlackEvent(slackSim.startHuddle({ name: field(body, 'name'), notes: notes as NotesMode, late: body.late === true }));
      },
    ],
    /** One more line of the huddle's transcript. */
    [
      'POST /dev/slack/transcript',
      (body) => ({ index: slackSim.say(huddleOf(body), required(body, 'text'), field(body, 'speaker')) }),
    ],
    /** The huddle ends, and Slack delivers the edit of the huddle message. */
    [
      'POST /dev/slack/end',
      (body) => {
        const huddle = huddleOf(body);
        slackSim.endHuddle(huddle);
        return deliverSlackEvent(huddle);
      },
    ],
    /** Turns payments on or off (the accounts, and what the simulated Stripe holds, stay). */
    [
      'POST /dev/billing',
      (body) => {
        if (typeof body.on !== 'boolean') throw new DevError('on must be true or false');
        active = body.on ? apps.on : apps.off;
        return { on: body.on };
      },
    ],
    /**
     * Something happens to a subscription at Stripe (`id`; the newest one when none is named): it gets the
     * `status`, the price of `plan` and/or `cancelAtPeriodEnd` given, and Stripe delivers `event` about it
     * (default `customer.subscription.updated`).
     */
    [
      'POST /dev/stripe/subscription',
      async (body) => {
        const { status, plan, cancelAtPeriodEnd } = body;
        if (status !== undefined && !isSubscriptionStatus(status)) throw new DevError('status must be a subscription status');
        if (plan !== undefined && !isPaidPlan(plan)) throw new DevError('plan must be a paid plan');
        if (cancelAtPeriodEnd !== undefined && typeof cancelAtPeriodEnd !== 'boolean') throw new DevError('cancelAtPeriodEnd must be true or false');
        const event = field(body, 'event') ?? 'customer.subscription.updated';
        const id = field(body, 'id') ?? String(stripeSim.subscriptions.map((entry) => entry.id).at(-1));
        stripeSim.change(id, { ...(status === undefined ? {} : { status }), ...(plan === undefined ? {} : { price: stripeSim.prices[plan] }), ...(cancelAtPeriodEnd === undefined ? {} : { cancelAtPeriodEnd }) }, event);
        return { id, delivered: await deliverStripeEvents() };
      },
    ],
    /** What the simulated Stripe holds right now. */
    ['GET /dev/stripe/state', () => ({ customers: stripeSim.customers, subscriptions: stripeSim.subscriptions })],
    /** Drops every live WebSocket, as a network blip would. */
    [
      'POST /dev/disconnect',
      () => {
        const closing = [...sockets.values()];
        for (const socket of closing) socket.terminate();
        return { closed: closing.length };
      },
    ],
    /** Loses the queued tick message(s) of a meeting, as if they had died in a dead-letter queue: its tick chain stops. */
    [
      'POST /dev/chain/kill',
      (body) => {
        const meetingId = required(body, 'meetingId');
        const lost = [...queued].filter((message) => message.meetingId === meetingId);
        for (const message of lost) {
          clearTimeout(message.timer);
          queued.delete(message);
        }
        return { dropped: lost.length };
      },
    ],
    /** Runs the periodic sweep once (production: every minute): repairs tick chains, detects missed meetings. */
    ['POST /dev/sweep', async () => ({ created: (await app.sweep()).length })],
    /**
     * What is out there right now: the callouts of the simulated Notion pages (`boardLinks`), the replies in the
     * simulated Slack huddle threads (`slackLinks`) and the blocks written to the end of the Notion pages, per page (`pages`).
     */
    ['GET /dev/state', () => ({ boardLinks: simulator.boardLinks, slackLinks: slackSim.replies, pages: simulator.allPages() })],
  ]);

  async function dev(method: string, pathname: string, raw: string): Promise<Reply> {
    try {
      const handler = devRoutes.get(`${method} ${pathname}`);
      if (!handler) throw new Error('unknown dev endpoint');
      return json(200, await handler(devBody(raw)));
    } catch (error) {
      // Anything but a malformed request is the simulator not knowing the page, block or line.
      return json(error instanceof DevError ? 400 : 404, { error: (error as Error).message });
    }
  }

  /** The `Host` the request was sent to, when it is one of ours. */
  function ownHost(request: IncomingMessage): string | undefined {
    const host = String(request.headers.host).toLowerCase();
    return hosts.has(host) ? host : undefined;
  }

  /** Browsers name the page that made a request in `Origin`; other clients send none. */
  const fromElsewhere = (request: IncomingMessage, host: string): boolean =>
    request.headers.origin !== undefined && request.headers.origin !== `http://${host}`;

  async function handle(request: IncomingMessage): Promise<Reply> {
    const host = ownHost(request);
    if (host === undefined) return json(421, { error: 'misdirected_request' });
    const { pathname, search } = target(request);
    const method = request.method as string;
    const body = await readBody(request, MAX_BODY_BYTES);
    if (body === undefined) return json(413, { error: 'too_large' });
    if (method === 'OPTIONS' || pathname.startsWith('/api/') || pathname.startsWith('/webhooks/') || pathname.startsWith('/oauth/')) {
      const headers = request.headers as Record<string, string | undefined>;
      const query = Object.fromEntries(new URLSearchParams(search));
      const reply = await route(app, { method, path: pathname, query, headers, body }, onRouteError);
      // What the request made happen at the simulated Stripe (a subscription that was ended, say), Stripe reports at once.
      await deliverStripeEvents();
      return reply;
    }
    if (pathname.startsWith('/dev/')) {
      // Defence in depth (SEC-7): even if the server were reachable from elsewhere, `/dev/*` answers only this machine.
      const local = isLoopback(request.socket.remoteAddress);
      if (!devEnabled || !local) return json(404, { error: 'not_found' });
      // No web page of another origin drives the simulator (such requests need no preflight).
      if (fromElsewhere(request, host)) return json(403, { error: 'forbidden' });
      // The simulated Notion's OAuth endpoints: where the install routes send the browser, and ask for the token.
      if (method === 'GET' && pathname === OAUTH_SIM_AUTHORIZE_PATH) return simulated(() => simAuthorize(new URLSearchParams(search)));
      if (method === 'POST' && pathname === OAUTH_SIM_TOKEN_PATH) return simulated(() => simToken(request.headers.authorization, body));
      const stripe = method === 'GET' ? STRIPE_SIM_PAGE.exec(pathname) : null;
      if (stripe !== null) return stripePage(stripe[1] as string, stripe[2] as string, new URLSearchParams(search));
      return dev(method, pathname, body);
    }
    if (method !== 'GET') return json(405, { error: 'method_not_allowed' });
    // Empty values make the board use this very origin for the API and the WebSocket.
    if (pathname === '/config.json') return json(200, { apiBaseUrl: '', wsUrl: '' });
    return staticFile(webRoot, pathname);
  }

  const upgrades = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_FRAME_BYTES });

  /** A new WebSocket: nothing is registered for it until it authenticates (protocol v2). */
  function accept(webSocket: WebSocket): void {
    const connectionId = randomUUID();
    sockets.set(connectionId, webSocket);
    // One frame at a time per connection, in order: a frame sent right after `auth` finds the connection registered.
    let work = Promise.resolve();
    const enqueue = (job: () => Promise<void>): void => {
      work = work.then(job).catch((error: unknown) => {
        // Stryker disable next-line StringLiteral: log text
        log.error('websocket handling failed', { error: String(error) });
      });
    };
    let idle = setTimeout(() => webSocket.terminate(), wsIdleMs);
    // A broken client connection must not take the server down.
    webSocket.on('error', () => {});
    webSocket.on('message', (data, isBinary) => {
      clearTimeout(idle);
      idle = setTimeout(() => webSocket.terminate(), wsIdleMs);
      // A binary frame ends the connection, as in production (second audit, N9); so does an oversized text frame, in the app.
      enqueue(() => (isBinary ? app.wsViolation(connectionId) : app.wsMessage(connectionId, String(data))));
    });
    webSocket.on('close', () => {
      // Stryker disable next-line all: equivalent for what anyone sees (terminating a closed socket does nothing); it only frees the timer
      clearTimeout(idle);
      sockets.delete(connectionId);
      enqueue(() => app.disconnect(connectionId));
    });
  }

  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const host = ownHost(request);
    let status = 101;
    if (host === undefined) status = 421;
    else if (target(request).pathname !== '/ws') status = 404;
    // A page of another origin must not open a socket to us (cross-site WebSocket hijacking).
    else if (fromElsewhere(request, host)) status = 403;
    if (status !== 101) {
      socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\n\r\n`);
      return;
    }
    upgrades.handleUpgrade(request, socket, head, accept);
  });

  return {
    url,
    wsUrl: `ws://${address}:${port}/ws`,
    adminKey: config.adminKey,
    world,
    app,
    async close() {
      closed = true;
      for (const message of queued) clearTimeout(message.timer);
      for (const socket of sockets.values()) socket.terminate();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
