import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { describe, expect, it } from 'vitest';
import type { App } from '../app/app.js';
import { handler, makeHttpHandler } from './http.js';

function event(over: Partial<APIGatewayProxyEventV2> & { method?: string } = {}): APIGatewayProxyEventV2 {
  const { method = 'GET', ...rest } = over;
  return {
    version: '2.0',
    routeKey: '$default',
    rawPath: '/api/meetings/m1',
    rawQueryString: '',
    headers: {},
    isBase64Encoded: false,
    requestContext: { http: { method, path: rest.rawPath ?? '/api/meetings/m1' } },
    ...rest,
  } as APIGatewayProxyEventV2;
}

function setup(app: Partial<App>) {
  const errors: Array<{ message: string; data?: Record<string, unknown> }> = [];
  const run = makeHttpHandler(async () => app as App, { error: (message, data) => errors.push({ message, data }) });
  return { run, errors };
}

describe('http handler', () => {
  it('routes the request to the app and returns its JSON response', async () => {
    const seen: unknown[] = [];
    const { run } = setup({
      getSnapshot: async (meetingId, key) => {
        seen.push([meetingId, key]);
        return { ok: 'snapshot' } as never;
      },
    });
    const result = await run(event({ headers: { Authorization: 'Bearer edit-key' } }));
    expect(seen).toEqual([['m1', 'edit-key']]);
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(String(result.body))).toEqual({ ok: 'snapshot' });
    expect(result.headers).toMatchObject({
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
    });
  });

  it('passes the raw text body and lower-cased headers through', async () => {
    const seen: unknown[] = [];
    const { run } = setup({
      handleWebhook: async (rawBody, signature) => {
        seen.push([rawBody, signature]);
        return 'ignore';
      },
    });
    const result = await run(
      event({ method: 'POST', rawPath: '/webhooks/notion', body: '{"type":"x"}', headers: { 'X-Notion-Signature': 'sha256=ab' } }),
    );
    expect(result.statusCode).toBe(200);
    expect(seen).toEqual([['{"type":"x"}', 'sha256=ab']]);
  });

  it('decodes a base64-encoded body as UTF-8', async () => {
    const seen: string[] = [];
    const { run } = setup({
      handleWebhook: async (rawBody) => {
        seen.push(rawBody);
        return 'ignore';
      },
    });
    const body = '{"title":"週次定例"}';
    await run(
      event({ method: 'POST', rawPath: '/webhooks/notion', body: Buffer.from(body, 'utf8').toString('base64'), isBase64Encoded: true }),
    );
    expect(seen).toEqual([body]);
  });

  it('treats a missing body as empty', async () => {
    const seen: string[] = [];
    const { run } = setup({
      handleWebhook: async (rawBody) => {
        seen.push(rawBody);
        return 'ignore';
      },
    });
    await run(event({ method: 'POST', rawPath: '/webhooks/notion' }));
    await run(event({ method: 'POST', rawPath: '/webhooks/notion', isBase64Encoded: true }));
    expect(seen).toEqual(['', '']);
  });

  it('answers CORS preflight without touching the app', async () => {
    const { run } = setup({});
    const result = await run(event({ method: 'OPTIONS' }));
    expect(result.statusCode).toBe(204);
    expect(result.body).toBe('');
  });

  it('answers 404 for an unknown path', async () => {
    const { run, errors } = setup({});
    expect((await run(event({ rawPath: '/nope' }))).statusCode).toBe(404);
    expect(errors).toEqual([]);
  });

  it('answers 500 and logs the cause when the app fails unexpectedly', async () => {
    const { run, errors } = setup({
      getSnapshot: async () => {
        throw new Error('dynamo down');
      },
    });
    const result = await run(event());
    expect(result.statusCode).toBe(500);
    expect(String(result.body)).not.toContain('dynamo down');
    expect(errors).toEqual([
      { message: 'http request failed', data: { path: '/api/meetings/m1', error: 'Error: dynamo down' } },
    ]);
  });

  it('exports the Lambda entrypoint', () => {
    expect(handler).toBeTypeOf('function');
  });
});
