/**
 * The workspaces as the users of the orgs are connected to them (`OrgConnections`): which gateway acts
 * for which org and user.
 *
 *  - `DEFAULT_ORG_ID` is the deployment as it was before there were orgs: its gateways are the ones given
 *    here (in AWS: built from the SSM secrets `notion-token` / `slack-bot-token`), whatever user is
 *    named. It never reads the token store, and no other org is ever given these gateways.
 *  - A user of any other org gets a gateway made from THAT USER'S token in the store, and undefined when
 *    the user has none: never one made from the token of another user of the org, or of another org.
 *
 * A gateway (the decrypted token is inside it) is remembered in memory, per container, under org, user AND
 * provider, for at most `CONNECTION_CACHE_SECONDS`, counted from before the read that produced it. So:
 * a connection that was removed or replaced stops being used everywhere within that time (and at once in
 * the container that `forget`s it); a connection that was just stored works at once, since "the user
 * has none" is never remembered.
 */
import { DEFAULT_ORG_ID, orgId as checkedOrgId, userId as checkedUserId } from '../core/org.js';
import type { Clock, ConnectionProvider, NotionGateway, OrgConnections, OrgTokenStore, SlackGateway } from '../core/ports.js';

/** How long a container goes on using a connection without reading it again: 5 minutes. */
export const CONNECTION_CACHE_SECONDS = 300;

interface Gateways {
  notion: NotionGateway;
  slack: SlackGateway;
}

export interface OrgConnectionsOptions {
  tokens: Pick<OrgTokenStore, 'get'>;
  /** The gateways of the default org. */
  defaults: Gateways;
  /** Makes the gateway that acts with `token`. */
  create: { [P in ConnectionProvider]: (token: string) => Gateways[P] };
  clock: Clock;
}

interface Remembered {
  gateway: Gateways[ConnectionProvider];
  /** Epoch ms from which it is no longer used. */
  expiresMs: number;
}

export class CachedOrgConnections implements OrgConnections {
  private readonly remembered = new Map<string, Remembered>();

  constructor(private readonly options: OrgConnectionsOptions) {}

  /** How many gateways are remembered right now (expired ones are dropped whenever one is read afresh). */
  get size(): number {
    return this.remembered.size;
  }

  notionFor(orgId: string, userId: string): Promise<NotionGateway | undefined> {
    return this.resolve(orgId, userId, 'notion');
  }

  slackFor(orgId: string, userId: string): Promise<SlackGateway | undefined> {
    return this.resolve(orgId, userId, 'slack');
  }

  forget(orgId: string, userId: string, provider: ConnectionProvider): void {
    this.remembered.delete(cacheKey(checkedOrgId(orgId), checkedUserId(userId), provider));
  }

  private async resolve<P extends ConnectionProvider>(orgId: string, userId: string, provider: P): Promise<Gateways[P] | undefined> {
    const { tokens, defaults, create, clock } = this.options;
    const org = checkedOrgId(orgId);
    if (org === DEFAULT_ORG_ID) return defaults[provider];
    const user = checkedUserId(userId);
    const key = cacheKey(org, user, provider);
    const nowMs = Date.parse(clock.now());
    const hit = this.remembered.get(key);
    if (hit !== undefined && nowMs < hit.expiresMs) return hit.gateway as Gateways[P];
    for (const [other, entry] of this.remembered) {
      if (nowMs >= entry.expiresMs) this.remembered.delete(other);
    }
    const token = await tokens.get(org, user, provider);
    if (token === undefined) return undefined;
    const gateway = create[provider](token);
    this.remembered.set(key, { gateway, expiresMs: nowMs + CONNECTION_CACHE_SECONDS * 1000 });
    return gateway;
  }
}

/** Neither an org id nor a user id holds a `#`: two different (org, user, provider) triples never share a key. */
const cacheKey = (orgId: string, userId: string, provider: ConnectionProvider): string => `${orgId}#${userId}#${provider}`;
