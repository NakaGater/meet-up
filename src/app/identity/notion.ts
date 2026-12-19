/**
 * "Sign in with Notion": Notion's public (OAuth) connection as the identity provider. The person is who
 * Notion says authorised (`owner.user.id`); the token it granted is that person's connection.
 */
import { parseNotionPageId } from '../../core/notion.js';
import { OAuthExchangeError } from '../../core/oauth.js';
import type { IdentityProvider, NotionGrant, NotionOAuthClient } from '../../core/ports.js';
import type { AppConfig } from '../config.js';
import { errorName } from '../meetings/kernel.js';
import { isConnectionToken } from '../tokens.js';

export function notionIdentity(client: NotionOAuthClient, config: Pick<AppConfig, 'notionWorkspaceId'>): IdentityProvider {
  return {
    authorizeUrl: (redirectUri, state) => client.authorizeUrl(redirectUri, state),
    async verify(code, redirectUri) {
      let grant: NotionGrant;
      try {
        grant = await client.exchangeCode(code, redirectUri);
      } catch (error) {
        const failure = error instanceof OAuthExchangeError ? { status: error.status, code: error.code } : {};
        return { refused: 'exchange', data: { error: errorName(error), ...failure } };
      }
      // Ids are text from outside: each is used only as the dashed lower-case id it normalises to.
      const workspaceId = typeof grant.workspaceId === 'string' ? parseNotionPageId(grant.workspaceId) : undefined;
      const subject = typeof grant.userId === 'string' ? parseNotionPageId(grant.userId) : undefined;
      if (workspaceId === undefined || subject === undefined || !isConnectionToken(grant.accessToken)) return { refused: 'grant', data: {} };
      // The deployment's own workspace is the default org's: no account reads it as well.
      if (workspaceId === config.notionWorkspaceId) return { refused: 'own_workspace', data: {} };
      const name = typeof grant.userName === 'string' ? grant.userName : '';
      const refreshToken = isConnectionToken(grant.refreshToken) ? grant.refreshToken : undefined;
      return { subject, name, accessToken: grant.accessToken, refreshToken };
    },
  };
}
