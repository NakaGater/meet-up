import { PostToConnectionCommand, type ApiGatewayManagementApiClient } from '@aws-sdk/client-apigatewaymanagementapi';
import type { Broadcaster } from '../core/ports.js';
import type { BoardPatch } from '../core/types.js';

/** The management API is HTTPS; accepts the `wss://` URL browsers connect to as well. */
export function managementEndpoint(wsEndpoint: string): string {
  return wsEndpoint.replace(/^wss:/, 'https:');
}

function isGone(error: unknown): boolean {
  const e = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  return e.name === 'GoneException' || e.$metadata?.httpStatusCode === 410;
}

export class ApiGatewayBroadcaster implements Broadcaster {
  constructor(private readonly client: ApiGatewayManagementApiClient) {}

  async send(connectionId: string, message: BoardPatch): Promise<boolean> {
    try {
      await this.client.send(new PostToConnectionCommand({ ConnectionId: connectionId, Data: JSON.stringify(message) }));
      return true;
    } catch (error) {
      if (isGone(error)) return false;
      throw error;
    }
  }
}
