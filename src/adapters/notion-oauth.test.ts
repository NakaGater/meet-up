import { describe, expect, it } from 'vitest';
import { OAuthExchangeError } from '../core/oauth.js';
import { NOTION_VERSION } from './notion-http.js';
import { HttpNotionOAuthClient, NOTION_AUTHORIZE_URL, NOTION_TOKEN_URL, TOKEN_DEADLINE_MS } from './notion-oauth.js';
import type { NotionOAuthOptions } from './notion-oauth.js';

const CLIENT_ID = '43ad872b-0000-4000-8000-00000000c1d0';
const CLIENT_SECRET = 'secret_CLIENT-do-not-leak';
const REDIRECT = 'https://board.example/oauth/notion/callback';
const CODE = 'code-ABC-do-not-leak';
const WORKSPACE = 'e202e8c9-0990-40af-855f-ff8f872b1ec6';
const USER = '7c1e5f0a-1111-4222-8333-444455556666';
/** As Notion answers for a connection installed for a user: the owner is the person who authorised. */
const OWNER = { type: 'user', user: { object: 'user', id: USER, name: 'Ann Example', avatar_url: null, type: 'person', person: { email: 'ann@example.com' } } };
const GRANT = { access_token: 'ntn_ACCESS-do-not-leak', token_type: 'bearer', bot_id: 'b0t', workspace_id: WORKSPACE, workspace_name: 'Acme', owner: OWNER };

interface Call {
  url: string;
  init: RequestInit;
}

/** A client whose token endpoint answers with `answer` (a response, or an error to reject with). */
function setup(answer: Response | Error | (() => Promise<Response>), options: Partial<NotionOAuthOptions> = {}) {
  const calls: Call[] = [];
  const deadlines: number[] = [];
  const controller = new AbortController();
  const client = new HttpNotionOAuthClient({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (typeof answer === 'function') return answer();
      if (answer instanceof Error) throw answer;
      return answer;
    }) as typeof fetch,
    abortAfter: (ms) => {
      deadlines.push(ms);
      return controller.signal;
    },
    ...options,
  });
  return { client, calls, deadlines, signal: controller.signal };
}

async function failure(promise: Promise<unknown>): Promise<OAuthExchangeError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(OAuthExchangeError);
    return error as OAuthExchangeError;
  }
  throw new Error('expected the exchange to fail');
}

describe('authorizeUrl', () => {
  it("is Notion's authorize page with the client id, a code as the answer, a user as the owner, the redirect URI and the state", () => {
    const { client } = setup(Response.json(GRANT));
    const url = new URL(client.authorizeUrl(REDIRECT, 'st4te+/='));
    expect(NOTION_AUTHORIZE_URL).toBe('https://api.notion.com/v1/oauth/authorize');
    expect(url.origin + url.pathname).toBe(NOTION_AUTHORIZE_URL);
    expect(Object.fromEntries(url.searchParams)).toEqual({ client_id: CLIENT_ID, response_type: 'code', owner: 'user', redirect_uri: REDIRECT, state: 'st4te+/=' });
    // Everything is encoded: nothing in a redirect URI or a state can add a parameter.
    expect(client.authorizeUrl('https://x.example/cb?a=1&client_id=evil', 's')).toContain('redirect_uri=https%3A%2F%2Fx.example%2Fcb%3Fa%3D1%26client_id%3Devil');
    expect(client.authorizeUrl(REDIRECT, 's')).not.toContain(CLIENT_SECRET);
  });

  it('is another page when the client is pointed at one (the local simulator)', () => {
    const { client } = setup(Response.json(GRANT), { authorizeUrl: 'http://127.0.0.1:1/dev/notion/oauth/authorize' });
    expect(client.authorizeUrl(REDIRECT, 's').startsWith('http://127.0.0.1:1/dev/notion/oauth/authorize?client_id=')).toBe(true);
  });
});

describe('exchangeCode', () => {
  it('posts the code and the redirect URI as JSON, authenticated with the client id and secret, and returns the grant', async () => {
    const { client, calls, deadlines, signal } = setup(Response.json(GRANT));
    expect(await client.exchangeCode(CODE, REDIRECT)).toEqual({ accessToken: GRANT.access_token, workspaceId: WORKSPACE, userId: USER, userName: 'Ann Example' });
    expect(NOTION_TOKEN_URL).toBe('https://api.notion.com/v1/oauth/token');
    expect(calls).toEqual([
      {
        url: NOTION_TOKEN_URL,
        init: {
          method: 'POST',
          headers: {
            authorization: `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`,
            'content-type': 'application/json',
            'notion-version': NOTION_VERSION,
          },
          body: JSON.stringify({ grant_type: 'authorization_code', code: CODE, redirect_uri: REDIRECT }),
          redirect: 'error',
          signal,
        },
      },
    ]);
    // One request, with a deadline well inside what the function has.
    expect(TOKEN_DEADLINE_MS).toBe(8000);
    expect(deadlines).toEqual([8000]);
  });

  it('uses the real deadline signal when none is given', async () => {
    const calls: RequestInit[] = [];
    const client = new HttpNotionOAuthClient({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      fetch: (async (_url: string, init: RequestInit) => {
        calls.push(init);
        return Response.json(GRANT);
      }) as typeof fetch,
    });
    await client.exchangeCode(CODE, REDIRECT);
    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(calls[0]?.signal?.aborted).toBe(false);
  });

  it('passes on a refresh token when Notion sent one, and none otherwise', async () => {
    expect(await setup(Response.json({ ...GRANT, refresh_token: 'nrt_REFRESH' })).client.exchangeCode(CODE, REDIRECT)).toEqual({
      accessToken: GRANT.access_token,
      workspaceId: WORKSPACE,
      userId: USER,
      userName: 'Ann Example',
      refreshToken: 'nrt_REFRESH',
    });
    for (const refresh_token of [null, undefined, 5, { token: 'x' }]) {
      const grant = await setup(Response.json({ ...GRANT, refresh_token })).client.exchangeCode(CODE, REDIRECT);
      expect(grant).toEqual({ accessToken: GRANT.access_token, workspaceId: WORKSPACE, userId: USER, userName: 'Ann Example' });
      expect('refreshToken' in grant).toBe(false);
    }
  });

  it('asks the token endpoint it is pointed at (the local simulator)', async () => {
    const { client, calls } = setup(Response.json(GRANT), { tokenUrl: 'http://127.0.0.1:1/dev/notion/oauth/token' });
    await client.exchangeCode(CODE, REDIRECT);
    expect(calls.map((call) => call.url)).toEqual(['http://127.0.0.1:1/dev/notion/oauth/token']);
  });

  it("fails with the status and Notion's error code when Notion refuses", async () => {
    const refused = await failure(setup(Response.json({ error: 'invalid_client', error_description: `the secret ${CLIENT_SECRET} is wrong` }, { status: 401 })).client.exchangeCode(CODE, REDIRECT));
    expect({ status: refused.status, code: refused.code }).toEqual({ status: 401, code: 'invalid_client' });
    const grant = await failure(setup(Response.json({ error: 'invalid_grant' }, { status: 400 })).client.exchangeCode(CODE, REDIRECT));
    expect({ status: grant.status, code: grant.code }).toEqual({ status: 400, code: 'invalid_grant' });
  });

  it('fails with code unknown when the refusal names no usable error, or is not JSON at all', async () => {
    for (const response of [
      Response.json({ error: `bad ${CLIENT_SECRET}` }, { status: 400 }),
      Response.json({ message: 'no error field' }, { status: 500 }),
      Response.json(null, { status: 502 }),
      new Response('<html>gateway timeout</html>', { status: 504 }),
    ]) {
      const { status } = response;
      const error = await failure(setup(response).client.exchangeCode(CODE, REDIRECT));
      expect({ status: error.status, code: error.code }).toEqual({ status, code: 'unknown' });
    }
  });

  it('takes nothing but a plain 200 for a grant', async () => {
    // A grant-shaped body under another status is not a grant.
    for (const status of [201, 202, 400]) {
      const error = await failure(setup(Response.json(GRANT, { status })).client.exchangeCode(CODE, REDIRECT));
      expect({ status: error.status, code: error.code }).toEqual({ status, code: 'unknown' });
    }
  });

  it('takes the id and the name of the person who authorised from the owner of the grant, and nothing else of the person', async () => {
    const grant = await setup(Response.json(GRANT)).client.exchangeCode(CODE, REDIRECT);
    expect(grant).toEqual({ accessToken: GRANT.access_token, workspaceId: WORKSPACE, userId: USER, userName: 'Ann Example' });
    expect(JSON.stringify(grant)).not.toContain('ann@example.com');
    // A person without a name (or with something that is no text for one) is a person all the same.
    for (const name of [undefined, null, 7, { first: 'Ann' }]) {
      const owner = { type: 'user', user: { object: 'user', id: USER, name } };
      const unnamed = await setup(Response.json({ ...GRANT, owner })).client.exchangeCode(CODE, REDIRECT);
      expect(unnamed).toEqual({ accessToken: GRANT.access_token, workspaceId: WORKSPACE, userId: USER });
      expect('userName' in unnamed).toBe(false);
    }
  });

  it('fails as malformed when the grant does not say who authorised: a connection installed for a workspace signs nobody in', async () => {
    for (const owner of [undefined, null, 'user', { type: 'workspace', workspace: true }, { type: 'user' }, { type: 'user', user: null }, { type: 'user', user: { object: 'user' } }, { type: 'user', user: { id: 7 } }]) {
      const error = await failure(setup(Response.json({ ...GRANT, owner })).client.exchangeCode(CODE, REDIRECT));
      expect({ status: error.status, code: error.code }, JSON.stringify(owner)).toEqual({ status: 200, code: 'malformed' });
    }
  });

  it('fails as malformed when a 200 answer lacks the token or the workspace, or is not JSON', async () => {
    const { access_token: _token, ...noToken } = GRANT;
    const { workspace_id: _workspace, ...noWorkspace } = GRANT;
    for (const response of [
      Response.json(noToken),
      Response.json(noWorkspace),
      Response.json({ ...GRANT, access_token: 5 }),
      Response.json({ ...GRANT, workspace_id: null }),
      Response.json(null),
      Response.json('ntn_ACCESS'),
      new Response('not json'),
    ]) {
      const error = await failure(setup(response).client.exchangeCode(CODE, REDIRECT));
      expect({ status: error.status, code: error.code }).toEqual({ status: 200, code: 'malformed' });
    }
  });

  it('fails as a network failure when nothing answers, the deadline passes or the answer breaks off', async () => {
    const dns = Object.assign(new Error(`getaddrinfo ENOTFOUND api.notion.com ${CLIENT_SECRET}`), { code: 'ENOTFOUND' });
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    for (const cause of [dns, timeout, new TypeError('unexpected redirect')]) {
      const error = await failure(setup(cause).client.exchangeCode(CODE, REDIRECT));
      expect({ status: error.status, code: error.code }).toEqual({ status: 0, code: 'network' });
    }
  });

  it('never lets the client secret, the code or a token into an error', async () => {
    const failures = [
      setup(Response.json({ error: 'invalid_client', error_description: `${CLIENT_SECRET} ${CODE}` }, { status: 401 })),
      setup(Response.json({ access_token: GRANT.access_token })),
      setup(new Error(`${CLIENT_SECRET} ${CODE} ${GRANT.access_token}`)),
    ];
    for (const { client } of failures) {
      const error = await failure(client.exchangeCode(CODE, REDIRECT));
      const said = JSON.stringify({ ...error, message: error.message, stack: error.stack, cause: String(error.cause) });
      for (const secret of [CLIENT_SECRET, CODE, GRANT.access_token, Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')]) expect(said).not.toContain(secret);
    }
  });
});
