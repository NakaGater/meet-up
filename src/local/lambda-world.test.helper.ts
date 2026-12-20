/**
 * Shared set-up of the handler tests: the real application (src/app) on the in-memory ports of
 * src/local/memory.ts, plus builders for the events API Gateway and SQS deliver to the Lambdas.
 * Nothing here is a mock: every port is a working implementation, so a test sends an event in and
 * looks at the response and at the state the handler left behind.
 */
import type { APIGatewayProxyEventV2, SQSEvent } from 'aws-lambda';
import { createApp } from '../app/app.js';
import type { CreatedMeeting } from '../app/app.js';
import { defaultConfig } from '../app/config.js';
import type { AppConfig } from '../app/config.js';
import { createMemoryWorld } from '../local/memory.js';
import type { WsEvent } from '../handlers/ws.js';

export const ORIGIN_SECRET = 'origin-secret-0123456789abcdef0123456789';
export const ADMIN_KEY = 'admin-key-0123456789abcdef0123456789ab';
export const PAGE = '11111111-2222-4333-8444-555555555555';

/** `billing`: the app takes payments, through the simulated Stripe. */
export function createWorld(overrides: Partial<AppConfig> = {}, billing = false) {
  const world = createMemoryWorld();
  const config = defaultConfig({ publicBaseUrl: 'https://board.example', adminKey: ADMIN_KEY, ...overrides });
  const app = createApp(billing ? { ...world, billing: world.stripeGateway } : world, config);
  return { ...world, app, appOf: async () => app, originSecretOf: async () => ORIGIN_SECRET };
}
export type World = ReturnType<typeof createWorld>;

export interface Handle {
  id: string;
  key: string;
  url: string;
}

export function handleOf(created: CreatedMeeting | undefined): Handle {
  if (!created) throw new Error('expected a meeting to be created');
  return { id: created.meetingId, key: created.url.slice(created.url.lastIndexOf('/') + 1), url: created.url };
}

/** A live meeting that was detected on a Notion page. Its first tick message is taken off the queue and returned. */
export async function notionMeeting(w: World, title = 'Weekly sync'): Promise<Handle & { firstTick: { meetingId: string; seq: number } }> {
  w.notion.addMeetingBlock({ pageId: PAGE, blockId: 'blk', title });
  const [created] = await w.app.detectPage(PAGE);
  const [firstTick] = w.scheduler.drain();
  if (!firstTick) throw new Error('expected the meeting to schedule its first tick');
  return { ...handleOf(created), firstTick };
}

export function httpEvent(
  method: string,
  rawPath: string,
  options: {
    body?: string;
    base64?: boolean;
    headers?: Record<string, string | undefined> | null;
    query?: Record<string, string>;
    key?: string;
    /** Send without the origin header. */
    direct?: boolean;
  } = {},
): APIGatewayProxyEventV2 {
  const headers: Record<string, string | undefined> = {
    ...(options.direct ? {} : { 'X-Origin-Verify': ORIGIN_SECRET }),
    ...(options.key === undefined ? {} : { Authorization: `Bearer ${options.key}` }),
    ...options.headers,
  };
  return {
    version: '2.0',
    routeKey: '$default',
    rawPath,
    rawQueryString: '',
    headers: options.headers === null ? undefined : headers,
    queryStringParameters: options.query,
    body: options.body,
    isBase64Encoded: options.base64 ?? false,
    requestContext: { http: { method, path: rawPath } },
  } as unknown as APIGatewayProxyEventV2;
}

export function wsEvent(routeKey: string, connectionId: string, options: { body?: string | null; base64?: boolean; headers?: Record<string, string> | null } = {}): WsEvent {
  return {
    requestContext: { routeKey, connectionId },
    body: options.body,
    isBase64Encoded: options.base64 ?? false,
    headers: options.headers,
  } as unknown as WsEvent;
}

/** The SQS event a batch of tick messages arrives as (messages as `SqsTickScheduler` writes them). */
export function sqsEvent(...bodies: string[]): SQSEvent {
  return { Records: bodies.map((body, index) => ({ messageId: `msg-${index + 1}`, body })) } as SQSEvent;
}

export const tickBody = (tick: { meetingId: string; seq: number }): string => JSON.stringify({ meetingId: tick.meetingId, seq: tick.seq });
