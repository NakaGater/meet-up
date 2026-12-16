import {
  DeleteConnectionCommand,
  PostToConnectionCommand,
  type ApiGatewayManagementApiClient,
} from '@aws-sdk/client-apigatewaymanagementapi';
import type { Broadcaster } from '../core/ports.js';
import type { ServerMessage } from '../core/types.js';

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

  async send(connectionId: string, message: ServerMessage): Promise<boolean> {
    try {
      await this.client.send(new PostToConnectionCommand({ ConnectionId: connectionId, Data: JSON.stringify(message) }));
      return true;
    } catch (error) {
      if (isGone(error)) return false;
      throw error;
    }
  }

  async close(connectionId: string): Promise<void> {
    try {
      await this.client.send(new DeleteConnectionCommand({ ConnectionId: connectionId }));
    } catch (error) {
      if (!isGone(error)) throw error;
    }
  }
}
