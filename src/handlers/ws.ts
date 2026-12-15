import type { APIGatewayProxyResultV2, APIGatewayProxyWebsocketEventV2 } from 'aws-lambda';
import type { App } from '../app/app.js';
import { wsConnect, wsDisconnect } from '../app/ws.js';
import { getApp } from './bootstrap.js';

/** `$connect` requests carry the query string of `wss://.../?meetingId=..&key=..`. */
export type WsEvent = APIGatewayProxyWebsocketEventV2 & {
  queryStringParameters?: Record<string, string | undefined> | null;
};

/** API Gateway WebSocket routes: `$connect` (200 accepts, anything else refuses), `$disconnect`, `$default`. */
export function makeWsHandler(app: () => Promise<Pick<App, 'connect' | 'disconnect'>>) {
  return async (event: WsEvent): Promise<APIGatewayProxyResultV2> => {
    const { routeKey, connectionId } = event.requestContext;
    const target = (await app()) as App;
    if (routeKey === '$connect') {
      const { status } = await wsConnect(target, connectionId, event.queryStringParameters ?? {});
      return { statusCode: status };
    }
    if (routeKey === '$disconnect') await wsDisconnect(target, connectionId);
    return { statusCode: 200 };
  };
}

export const handler = makeWsHandler(getApp);
