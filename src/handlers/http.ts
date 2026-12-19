import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import type { App } from '../app/app.js';
import { route } from '../app/http.js';
import { safeEqual } from '../core/auth.js';
import type { Logger } from '../core/ports.js';
import { getApp, getOriginSecret, log } from './bootstrap.js';

/** Header CloudFront adds to every request it forwards; its value is the deployment's origin secret (SEC-6). */
export const ORIGIN_HEADER = 'x-origin-verify';

/**
 * Logged (level warn) for every admin request the app answered 401 or 403. The stack counts these
 * lines with a metric filter and alarms on a spike (infra/lib/meet-up-stack.ts: keep the text in sync).
 */
export const ADMIN_REFUSED = 'admin request refused';
const ADMIN_PREFIX = '/api/admin/';
const WEBHOOK_PREFIX = '/webhooks/';

/**
 * The request path as it may be logged. Second audit, N4: the path of a webhook request ends in a
 * secret (the token of the webhook URL), so of such a path only the prefix is ever written to a log.
 */
export function loggablePath(path: string): string {
  return path.startsWith(WEBHOOK_PREFIX) ? `${WEBHOOK_PREFIX}*` : path;
}

const FORBIDDEN: APIGatewayProxyStructuredResultV2 = {
  statusCode: 403,
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify({ error: 'forbidden' }),
};

/**
 * True when the request carries the origin secret, i.e. came through CloudFront. Compared in
 * constant time. Without a configured secret nothing is let through (fail closed).
 */
export function cameThroughCloudFront(headers: Record<string, string | undefined>, originSecret: string): boolean {
  const presented = headers[ORIGIN_HEADER];
  return originSecret !== '' && presented !== undefined && safeEqual(presented, originSecret);
}

/** Header names in lower case (HTTP header names are case-insensitive). */
export function lowerCaseHeaders(headers: Record<string, string | undefined> | null | undefined): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
}

/**
 * API Gateway HTTP API (payload format 2.0) -> the app's router. Requests that did not come
 * through CloudFront are answered 403 before anything else happens: the execute-api endpoint
 * itself is public, and only CloudFront knows the origin secret.
 */
export function makeHttpHandler(app: () => Promise<App>, logger: Pick<Logger, 'error' | 'warn'>, originSecret: () => Promise<string>) {
  return async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> => {
    const { [ORIGIN_HEADER]: presented, ...received } = lowerCaseHeaders(event.headers);
    // Payload format 2.0 takes the cookies out of the headers and hands them over as a list.
    const headers = event.cookies ? { ...received, cookie: event.cookies.join('; ') } : received;
    if (!cameThroughCloudFront({ [ORIGIN_HEADER]: presented }, await originSecret())) return FORBIDDEN;
    // Stryker disable next-line StringLiteral: equivalent, routes that read the body answer 400 to '' and to any other non-JSON text, the rest ignore it
    const rawBody = event.body ?? '';
    const response = await route(
      await app(),
      {
        method: event.requestContext.http.method,
        path: event.rawPath,
        query: event.queryStringParameters ?? {},
        // The origin secret stops here: the app never sees it.
        headers,
        body: event.isBase64Encoded ? Buffer.from(rawBody, 'base64').toString('utf8') : rawBody,
      },
      (error) => logger.error('http request failed', { path: loggablePath(event.rawPath), error: String(error) }),
    );
    // Stryker disable next-line ConditionalExpression: no admin route answers 403 today (the app says unauthorized), kept as the metric filter counts 401 and 403
    if (event.rawPath.startsWith(ADMIN_PREFIX) && (response.status === 401 || response.status === 403)) {
      logger.warn(ADMIN_REFUSED, { status: response.status });
    }
    // ... and wants a cookie to set in a list of its own, not among the headers.
    const { 'set-cookie': cookie, ...sent } = response.headers;
    return { statusCode: response.status, headers: sent, ...(cookie === undefined ? {} : { cookies: [cookie] }), body: response.body };
  };
}

export const handler = makeHttpHandler(getApp, log, getOriginSecret);
