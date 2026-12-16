import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { App } from '../app/app.js';
import type { HttpRequest, HttpResponse } from '../app/http.js';
import { ADMIN_REFUSED, ORIGIN_HEADER, cameThroughCloudFront, handler, loggablePath, lowerCaseHeaders, makeHttpHandler } from './http.js';

// The composition root needs AWS; the entrypoint export is wired to it and only checked for existence here.
vi.mock('./bootstrap.js', () => ({
  getApp: async () => ({}),
  getOriginSecret: async () => '',
  log: { info: () => {}, warn: () => {}, error: () => {} },
}));

// The app's router is the handler's collaborator: it is scripted here, so these tests pin what the
// handler hands to it and what it does with the answer (the routes themselves are tested in src/app).
const router = vi.hoisted(() => ({
  route: vi.fn<(app: unknown, request: HttpRequest, onError: (error: unknown) => void) => Promise<HttpResponse>>(),
}));
vi.mock('../app/http.js', () => router);

const SECRET = 'origin-secret-0123456789abcdef0123456789';
const APP = { marker: 'the app' } as unknown as App;

function event(over: Partial<APIGatewayProxyEventV2> & { method?: string } = {}): APIGatewayProxyEventV2 {
  const { method = 'GET', ...rest } = over;
  return {
    version: '2.0',
    routeKey: '$default',
    rawPath: '/api/meetings/m1',
    rawQueryString: '',
    headers: { [ORIGIN_HEADER]: SECRET },
    isBase64Encoded: false,
    requestContext: { http: { method, path: rest.rawPath ?? '/api/meetings/m1' } },
    ...rest,
  } as APIGatewayProxyEventV2;
}

function setup(originSecret = SECRET) {
  const errors: Array<{ message: string; data?: Record<string, unknown> }> = [];
  const warnings: Array<{ message: string; data?: Record<string, unknown> }> = [];
  let appBuilt = 0;
  const run = makeHttpHandler(
    async () => {
      appBuilt++;
      return APP;
    },
    { error: (message, data) => errors.push({ message, data }), warn: (message, data) => warnings.push({ message, data }) },
    async () => originSecret,
  );
  return { run, errors, warnings, appBuilt: () => appBuilt };
}

const routed = (): HttpRequest[] => router.route.mock.calls.map((call) => call[1]);

beforeEach(() => {
  router.route.mockReset();
  router.route.mockResolvedValue({ status: 200, headers: { 'content-type': 'application/json; charset=utf-8' }, body: '{"ok":true}' });
});

describe('http handler', () => {
  it('routes the request to the app and returns its response unchanged', async () => {
    const { run } = setup();
    router.route.mockResolvedValue({ status: 201, headers: { 'content-type': 'text/x', 'x-extra': '1' }, body: 'made' });
    const result = await run(event({ method: 'POST', rawPath: '/api/meetings', body: '{"title":"x"}' }));
    expect(result).toEqual({ statusCode: 201, headers: { 'content-type': 'text/x', 'x-extra': '1' }, body: 'made' });
    expect(router.route.mock.calls[0]?.[0]).toBe(APP);
    expect(routed()).toEqual([{ method: 'POST', path: '/api/meetings', query: {}, headers: {}, body: '{"title":"x"}' }]);
  });

  it('passes lower-cased headers and the query parameters through', async () => {
    const { run } = setup();
    await run(
      event({
        rawPath: '/api/meetings/m1/events',
        queryStringParameters: { after: '12' },
        headers: { Authorization: 'Bearer k', 'X-Notion-Signature': 'sha256=ab', 'X-Origin-Verify': SECRET },
      }),
    );
    expect(routed()[0]).toMatchObject({
      path: '/api/meetings/m1/events',
      query: { after: '12' },
      headers: { authorization: 'Bearer k', 'x-notion-signature': 'sha256=ab' },
    });
  });

  it('never shows the origin secret to the app', async () => {
    const { run } = setup();
    await run(event({ headers: { 'X-Origin-Verify': SECRET, accept: '*/*' } }));
    expect(routed()[0]?.headers).toEqual({ accept: '*/*' });
    expect(JSON.stringify(routed())).not.toContain(SECRET);
  });

  it('decodes a base64-encoded body as UTF-8', async () => {
    const { run } = setup();
    const body = '{"title":"週次定例"}';
    await run(event({ method: 'POST', body: Buffer.from(body, 'utf8').toString('base64'), isBase64Encoded: true }));
    expect(routed()[0]?.body).toBe(body);
  });

  it('treats a missing body as empty', async () => {
    const { run } = setup();
    await run(event({ method: 'POST' }));
    await run(event({ method: 'POST', isBase64Encoded: true }));
    expect(routed().map((request) => request.body)).toEqual(['', '']);
  });

  it('logs the cause when the router reports an unexpected failure', async () => {
    const { run, errors } = setup();
    router.route.mockImplementation(async (_app, _request, onError) => {
      onError(new Error('dynamo down'));
      return { status: 500, headers: {}, body: '{"error":"internal"}' };
    });
    const result = await run(event());
    expect(result.statusCode).toBe(500);
    expect(errors).toEqual([{ message: 'http request failed', data: { path: '/api/meetings/m1', error: 'Error: dynamo down' } }]);
  });

  it('never logs the path of a webhook request, which ends in the secret of the webhook URL (second audit, N4)', async () => {
    const { run, errors, warnings } = setup();
    router.route.mockImplementation(async (_app, _request, onError) => {
      onError(new Error('notion down'));
      return { status: 500, headers: {}, body: '{"error":"internal"}' };
    });
    await run(event({ method: 'POST', rawPath: '/webhooks/notion/s3cret-path-token' }));
    await run(event({ method: 'POST', rawPath: '/webhooks/s3cret-path-token' }));
    expect(errors).toEqual([
      { message: 'http request failed', data: { path: '/webhooks/*', error: 'Error: notion down' } },
      { message: 'http request failed', data: { path: '/webhooks/*', error: 'Error: notion down' } },
    ]);
    expect(JSON.stringify([errors, warnings])).not.toContain('s3cret');
    // The router still gets the real path.
    expect(routed()[0]?.path).toBe('/webhooks/notion/s3cret-path-token');
  });

  it('says which paths may be logged as they are', () => {
    expect(loggablePath('/api/meetings/m1/ops')).toBe('/api/meetings/m1/ops');
    expect(loggablePath('/webhooks/notion/abc')).toBe('/webhooks/*');
    expect(loggablePath('/webhooks/')).toBe('/webhooks/*');
    // Only a path that starts with the prefix is a webhook path.
    expect(loggablePath('/api/webhooks/x')).toBe('/api/webhooks/x');
    expect(loggablePath('/webhooks')).toBe('/webhooks');
  });

  it('exports the Lambda entrypoint', () => {
    expect(handler).toBeTypeOf('function');
  });
});

describe('http handler: origin check (SEC-6)', () => {
  const forbidden = {
    statusCode: 403,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: '{"error":"forbidden"}',
  };

  it.each([
    ['no header at all', {}],
    ['a wrong secret', { [ORIGIN_HEADER]: `${SECRET}x` }],
    ['a prefix of the secret', { [ORIGIN_HEADER]: SECRET.slice(0, -1) }],
    ['an empty header', { [ORIGIN_HEADER]: '' }],
    ['the secret in another header', { 'x-origin': SECRET, authorization: `Bearer ${SECRET}` }],
  ])('answers 403 to a request with %s, before the app is even built', async (_case, headers) => {
    const { run, appBuilt } = setup();
    expect(await run(event({ headers }))).toEqual(forbidden);
    expect(router.route).not.toHaveBeenCalled();
    expect(appBuilt()).toBe(0);
  });

  it('answers 403 to requests without headers', async () => {
    const { run } = setup();
    expect(await run(event({ headers: undefined }))).toEqual(forbidden);
  });

  it('lets nothing through when no origin secret is configured, not even an empty header', async () => {
    const { run } = setup('');
    expect(await run(event({ headers: { [ORIGIN_HEADER]: '' } }))).toEqual(forbidden);
    expect(await run(event({ headers: {} }))).toEqual(forbidden);
    expect(router.route).not.toHaveBeenCalled();
  });

  it('adds no CORS headers of its own', async () => {
    const { run } = setup();
    const result = await run(event());
    expect(Object.keys(result.headers ?? {}).filter((name) => name.toLowerCase().startsWith('access-control'))).toEqual([]);
    const refused = await run(event({ headers: {} }));
    expect(Object.keys(refused.headers ?? {})).toEqual(['content-type']);
  });
});

describe('http handler: refused admin requests are counted', () => {
  const respond = (status: number): void => void router.route.mockResolvedValue({ status, headers: {}, body: '{}' });

  it.each([401, 403])('logs one countable line when an admin request is answered %d', async (status) => {
    const { run, warnings, errors } = setup();
    respond(status);
    expect((await run(event({ rawPath: '/api/admin/push-tokens' }))).statusCode).toBe(status);
    expect(warnings).toEqual([{ message: 'admin request refused', data: { status } }]);
    expect(ADMIN_REFUSED).toBe('admin request refused');
    expect(errors).toEqual([]);
  });

  it.each([200, 201, 204, 400, 402, 404, 409, 500])('logs nothing for an admin request answered %d', async (status) => {
    const { run, warnings } = setup();
    respond(status);
    await run(event({ rawPath: '/api/admin/push-tokens' }));
    expect(warnings).toEqual([]);
  });

  it.each(['/api/meetings/m1', '/api/administrators', '/x/api/admin/setup', '/api/admin'])(
    'logs nothing for a refused request to %s, which is not an admin route',
    async (rawPath) => {
      const { run, warnings } = setup();
      respond(403);
      await run(event({ rawPath }));
      respond(401);
      await run(event({ rawPath }));
      expect(warnings).toEqual([]);
    },
  );

  it('does not count requests that never reached the app (no origin secret)', async () => {
    const { run, warnings } = setup();
    await run(event({ rawPath: '/api/admin/setup', headers: {} }));
    expect(warnings).toEqual([]);
  });
});

describe('cameThroughCloudFront / lowerCaseHeaders', () => {
  it('accepts exactly the configured secret', () => {
    expect(cameThroughCloudFront({ [ORIGIN_HEADER]: SECRET }, SECRET)).toBe(true);
    expect(cameThroughCloudFront({ [ORIGIN_HEADER]: SECRET.toUpperCase() }, SECRET)).toBe(false);
    expect(cameThroughCloudFront({}, SECRET)).toBe(false);
    expect(cameThroughCloudFront({ [ORIGIN_HEADER]: '' }, '')).toBe(false);
    expect(ORIGIN_HEADER).toBe('x-origin-verify');
  });

  it('lower-cases header names and copes with absent headers', () => {
    expect(lowerCaseHeaders({ 'X-A': '1', b: undefined })).toEqual({ 'x-a': '1', b: undefined });
    expect(lowerCaseHeaders(null)).toEqual({});
    expect(lowerCaseHeaders(undefined)).toEqual({});
  });
});
