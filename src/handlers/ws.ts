import type { APIGatewayProxyResultV2, APIGatewayProxyWebsocketEventV2 } from 'aws-lambda';
import type { Logger } from '../core/ports.js';
import { getApp, getOriginSecret, log } from './bootstrap.js';
import { cameThroughCloudFront, lowerCaseHeaders } from './http.js';

/** `$connect` requests carry the headers of the WebSocket handshake. */
export type WsEvent = APIGatewayProxyWebsocketEventV2 & {
  headers?: Record<string, string | undefined> | null;
};

/** What the WebSocket routes need from the app (protocol v2: authentication happens in the first message). */
export interface WsApp {
  /**
   * One client frame as received (text, at most MAX_WS_MESSAGE_BYTES bytes, otherwise unvalidated).
   * The app parses and validates it, authenticates the connection, relays presence, or counts the
   * frame against an unauthenticated connection and closes it.
   */
  wsMessage(connectionId: string, raw: string): Promise<void>;
  /** A frame that is not handed on arrived (binary, missing or too large): the app closes the connection (second audit, N9). */
  wsViolation(connectionId: string): Promise<void>;
  /** The connection closed (whether or not it ever authenticated). */
  disconnect(connectionId: string): Promise<void>;
}

/** Largest client frame that is handed on, in bytes (SEC-6). */
export const MAX_WS_MESSAGE_BYTES = 1024;

/** The frame's text, or null when it is binary, missing or too large: such a frame is never parsed. */
function frameText(event: WsEvent): string | null {
  const { body } = event;
  if (event.isBase64Encoded || typeof body !== 'string') return null;
  // This check is the handler's own line of defence: an oversized frame is never even parsed.
  // Stryker disable next-line ConditionalExpression: equivalent, the app closes an oversized frame too (too_large), as wsViolation does
  return Buffer.byteLength(body) > MAX_WS_MESSAGE_BYTES ? null : body;
}

/**
 * API Gateway WebSocket routes.
 *  - `$connect`: accepted (200) only when the handshake came through CloudFront (origin secret
 *    header), refused (403) otherwise. Nothing is registered and no credentials are looked at.
 *  - `$disconnect`: tells the app.
 *  - `$default` (every message): a binary or oversized frame is not looked at any further and costs
 *    the sender its connection (`wsViolation`; second audit, N9: no honest client sends one, and a
 *    connection that only dropped them could keep invoking this function for free); every other
 *    frame goes to the app as text, which validates it and counts what an unauthenticated connection sends.
 * A failure of the app is logged and answered 200: API Gateway would otherwise send its own
 * error frame to the client.
 */
export function makeWsHandler(app: () => Promise<WsApp>, logger: Pick<Logger, 'error'>, originSecret: () => Promise<string>) {
  return async (event: WsEvent): Promise<APIGatewayProxyResultV2> => {
    const { routeKey, connectionId } = event.requestContext;
    if (routeKey === '$connect') {
      return { statusCode: cameThroughCloudFront(lowerCaseHeaders(event.headers), await originSecret()) ? 200 : 403 };
    }
    try {
      if (routeKey === '$disconnect') {
        await (await app()).disconnect(connectionId);
      } else {
        const raw = frameText(event);
        // Stryker disable next-line ConditionalExpression: equivalent, the app closes a non-string frame too (too_large), as wsViolation does
        if (raw === null) await (await app()).wsViolation(connectionId);
        else await (await app()).wsMessage(connectionId, raw);
      }
    } catch (error) {
      logger.error('websocket route failed', { routeKey, error: String(error) });
    }
    return { statusCode: 200 };
  };
}

export const handler = makeWsHandler(getApp, log, getOriginSecret);
