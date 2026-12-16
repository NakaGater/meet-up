import { ApiGatewayManagementApiClient, DeleteConnectionCommand, PostToConnectionCommand } from '@aws-sdk/client-apigatewaymanagementapi';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import type { BoardPatch, ServerMessage } from '../core/types.js';
import { ApiGatewayBroadcaster, managementEndpoint } from './apigw.js';

// aws-sdk-client-mock's typings lag behind the installed AWS SDK (its runtime API is compatible),
// so the mock is used through this minimal structural view.
interface Stub {
  resolves(output: unknown): Stub;
  resolvesOnce(output: unknown): Stub;
  rejects(error: unknown): Stub;
}
interface AwsMock {
  reset(): void;
  on(command: unknown): Stub;
  calls(): unknown[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  commandCalls(command: unknown): Array<{ args: [{ input: any }] }>;
}
const mockAws = mockClient as unknown as (client: unknown) => AwsMock;

const api = mockAws(ApiGatewayManagementApiClient);
const broadcaster = new ApiGatewayBroadcaster(api as unknown as ApiGatewayManagementApiClient);
const patch: BoardPatch = { type: 'patch', meetingId: 'm1', revision: 4, items: [] };

beforeEach(() => api.reset());

describe('ApiGatewayBroadcaster', () => {
  it('posts the patch as JSON to the connection', async () => {
    api.on(PostToConnectionCommand).resolves({});
    expect(await broadcaster.send('c1', patch)).toBe(true);
    const [call] = api.commandCalls(PostToConnectionCommand);
    expect(call?.args[0].input.ConnectionId).toBe('c1');
    expect(JSON.parse(String(call?.args[0].input.Data))).toEqual(patch);
  });

  it('reports false for a connection that is gone (by error name)', async () => {
    api.on(PostToConnectionCommand).rejects(Object.assign(new Error('gone'), { name: 'GoneException' }));
    expect(await broadcaster.send('c1', patch)).toBe(false);
  });

  it('reports false for a connection that is gone (by HTTP 410)', async () => {
    api.on(PostToConnectionCommand).rejects(Object.assign(new Error('gone'), { $metadata: { httpStatusCode: 410 } }));
    expect(await broadcaster.send('c1', patch)).toBe(false);
  });

  it('rethrows other service errors', async () => {
    const boom = Object.assign(new Error('nope'), { name: 'ForbiddenException', $metadata: { httpStatusCode: 403 } });
    api.on(PostToConnectionCommand).rejects(boom);
    await expect(broadcaster.send('c1', patch)).rejects.toBe(boom);
  });

  it('rethrows errors that carry no service metadata', async () => {
    const boom = new Error('socket hang up');
    api.on(PostToConnectionCommand).rejects(boom);
    await expect(broadcaster.send('c1', patch)).rejects.toBe(boom);
  });
});

describe('ApiGatewayBroadcaster: other messages and closing', () => {
  it.each<ServerMessage>([
    { type: 'auth_ok', peer: 'p1' },
    { type: 'auth_failed', reason: 'full' },
    { type: 'presence', peer: 'p1', name: '田中', cursor: { x: 1, y: -2 }, selection: 'i3' },
  ])('posts a $type message as JSON', async (message) => {
    api.on(PostToConnectionCommand).resolves({});
    expect(await broadcaster.send('c1', message)).toBe(true);
    expect(JSON.parse(String(api.commandCalls(PostToConnectionCommand)[0]?.args[0].input.Data))).toEqual(message);
  });

  it('force-closes a connection', async () => {
    api.on(DeleteConnectionCommand).resolves({});
    await expect(broadcaster.close('c1')).resolves.toBeUndefined();
    expect(api.commandCalls(DeleteConnectionCommand).map((call) => call.args[0].input)).toEqual([{ ConnectionId: 'c1' }]);
  });

  it.each([{ name: 'GoneException' }, { $metadata: { httpStatusCode: 410 } }])(
    'treats closing a connection that is already gone as done (%j)',
    async (shape) => {
      api.on(DeleteConnectionCommand).rejects(Object.assign(new Error('gone'), shape));
      await expect(broadcaster.close('c1')).resolves.toBeUndefined();
    },
  );

  it('rethrows other failures to close', async () => {
    const boom = Object.assign(new Error('nope'), { name: 'ForbiddenException', $metadata: { httpStatusCode: 403 } });
    api.on(DeleteConnectionCommand).rejects(boom);
    await expect(broadcaster.close('c1')).rejects.toBe(boom);
  });
});

describe('managementEndpoint', () => {
  it('turns the browser-facing wss URL into the HTTPS management endpoint', () => {
    expect(managementEndpoint('wss://abc.execute-api.us-east-1.amazonaws.com/prod')).toBe(
      'https://abc.execute-api.us-east-1.amazonaws.com/prod',
    );
  });

  it('keeps an HTTPS endpoint as is, even if it mentions wss: later', () => {
    expect(managementEndpoint('https://abc.example.com/wss:/prod')).toBe('https://abc.example.com/wss:/prod');
  });
});
