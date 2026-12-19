/**
 * The deployment's public (OAuth) connection at Notion (`NotionOAuthClient`): builds the authorize URL
 * and exchanges an authorization code for the grant, with the client id and the client secret.
 *
 * The client secret, the code, the tokens and the text of Notion's answer never leave this file other
 * than as the grant itself: a failure is an `OAuthExchangeError` that carries a status and a short code.
 */
import { OAuthExchangeError, oauthErrorCode } from '../core/oauth.js';
import type { NotionGrant, NotionOAuthClient } from '../core/ports.js';
import { NOTION_VERSION } from './notion-http.js';

export const NOTION_AUTHORIZE_URL = 'https://api.notion.com/v1/oauth/authorize';
export const NOTION_TOKEN_URL = 'https://api.notion.com/v1/oauth/token';
/** Deadline of the token request: well inside the 15 s the http function has for the whole callback. */
export const TOKEN_DEADLINE_MS = 8000;

export interface NotionOAuthOptions {
  clientId: string;
  clientSecret: string;
  fetch: typeof fetch;
  /** Default: Notion's. (The local server points these at its simulator.) */
  authorizeUrl?: string;
  tokenUrl?: string;
  /** Makes the signal that aborts the token request after `ms` milliseconds. Default: `AbortSignal.timeout`. */
  abortAfter?: (ms: number) => AbortSignal;
}

export class HttpNotionOAuthClient implements NotionOAuthClient {
  constructor(private readonly options: NotionOAuthOptions) {}

  authorizeUrl(redirectUri: string, state: string): string {
    const { clientId, authorizeUrl = NOTION_AUTHORIZE_URL } = this.options;
    const query = new URLSearchParams({ client_id: clientId, response_type: 'code', owner: 'user', redirect_uri: redirectUri, state });
    return `${authorizeUrl}?${query.toString()}`;
  }

  async exchangeCode(code: string, redirectUri: string): Promise<NotionGrant> {
    const { clientId, clientSecret, tokenUrl = NOTION_TOKEN_URL, abortAfter = (ms) => AbortSignal.timeout(ms) } = this.options;
    let status: number;
    let body: unknown;
    try {
      const response = await this.options.fetch(tokenUrl, {
        method: 'POST',
        headers: {
          authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
          'content-type': 'application/json',
          'notion-version': NOTION_VERSION,
        },
        body: JSON.stringify({ grant_type: 'authorization_code', code, redirect_uri: redirectUri }),
        // The credentials go to the token endpoint and nowhere it may point to.
        redirect: 'error',
        signal: abortAfter(TOKEN_DEADLINE_MS),
      });
      status = response.status;
      body = await response.json().catch(() => undefined);
    } catch {
      throw new OAuthExchangeError(0, 'network');
    }
    const fields = Object(body) as Record<string, unknown>;
    if (status !== 200) throw new OAuthExchangeError(status, oauthErrorCode(fields.error));
    const { access_token: accessToken, workspace_id: workspaceId, refresh_token: refreshToken } = fields;
    // Who authorised: `owner.user` of a connection installed for a user (`owner=user`). Nothing else of the person is taken.
    const { id: userId, name: userName } = Object(Object(fields.owner).user) as Record<string, unknown>;
    if (typeof accessToken !== 'string' || typeof workspaceId !== 'string' || typeof userId !== 'string') throw new OAuthExchangeError(status, 'malformed');
    return {
      accessToken,
      workspaceId,
      userId,
      ...(typeof userName === 'string' ? { userName } : {}),
      ...(typeof refreshToken === 'string' ? { refreshToken } : {}),
    };
  }
}
