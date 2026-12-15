import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import type { App } from '../app/app.js';
import { route } from '../app/http.js';
import type { Logger } from '../core/ports.js';
import { getApp, log } from './bootstrap.js';

/** API Gateway HTTP API (payload format 2.0) -> the app's router. */
export function makeHttpHandler(app: () => Promise<App>, logger: Pick<Logger, 'error'>) {
  return async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> => {
    const rawBody = event.body ?? '';
    const response = await route(
      await app(),
      {
        method: event.requestContext.http.method,
        path: event.rawPath,
        // Stryker disable next-line LogicalOperator: equivalent today - no route reads query parameters, so the fallback is unobservable
        query: event.queryStringParameters ?? {},
        headers: Object.fromEntries(Object.entries(event.headers).map(([name, value]) => [name.toLowerCase(), value])),
        body: event.isBase64Encoded ? Buffer.from(rawBody, 'base64').toString('utf8') : rawBody,
      },
      (error) => logger.error('http request failed', { path: event.rawPath, error: String(error) }),
    );
    return { statusCode: response.status, headers: response.headers, body: response.body };
  };
}

export const handler = makeHttpHandler(getApp, log);
