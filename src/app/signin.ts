/**
 * Signing in: the OAuth round trip (state, single use, the invitation bound to it) in front of an
 * identity provider (src/app/identity), and what the browser is sent back with. Who the person is, and
 * what the provider granted, is the identity provider's answer; what becomes of the person is the accounts'.
 */
import { hashKey, safeEqual } from '../core/auth.js';
import { oauthErrorCode } from '../core/oauth.js';
import type { IdentityProvider } from '../core/ports.js';
import type { Accounts } from './accounts.js';
import type { App } from './app.js';
import {
  ACCOUNT_PATH,
  CONNECTED_PATH,
  CONNECT_FAILED_PATH,
  JOIN_RESULT_QUERY,
  NOTION_OAUTH_CALLBACK_PATH,
  OAUTH_INVITE_MARK,
  OAUTH_STATE_PREFIX,
  OAUTH_STATE_SECONDS,
  OAUTH_USED_PREFIX,
} from './config.js';
import { AppError } from './errors.js';
import type { Kernel } from './meetings/kernel.js';

/** What the account screen is told when a sign-in that began with an invitation made the person a member. */
export const JOINED = 'joined';

/** `identity`: who signs people in (undefined = nobody can sign in: the routes do not exist). */
export function createSignIn(
  k: Kernel,
  identity: IdentityProvider | undefined,
  accounts: Pick<Accounts, 'signIn' | 'inviteHash'>,
): Pick<App, 'startNotionInstall' | 'beginJoin' | 'completeNotionInstall'> {
  const { deps, config, clock, ids, log } = k;

  /** Where the identity provider sends the browser back to. */
  const redirectUri = (config.apiBaseUrl || config.publicBaseUrl) + NOTION_OAUTH_CALLBACK_PATH;
  /**
   * Issues the `state` of a sign-in. `issued` is what is remembered of it: when it began, or (marked with
   * OAUTH_INVITE_MARK, which no time begins with) the invitation it is to use.
   */
  async function beginInstall(client: IdentityProvider, issued: string): Promise<{ url: string; state: string }> {
    const state = ids.randomId();
    // Only the hash is kept: whoever reads the store cannot complete an install that somebody began.
    await deps.config.set(OAUTH_STATE_PREFIX + hashKey(state), issued, OAUTH_STATE_SECONDS);
    return { url: client.authorizeUrl(redirectUri, state), state };
  }

  return {
    async startNotionInstall() {
      if (identity === undefined) throw new AppError('not_found');
      return beginInstall(identity, clock.now());
    },

    async beginJoin(caller, invite) {
      if (identity === undefined) throw new AppError('not_found');
      return beginInstall(identity, OAUTH_INVITE_MARK + (await accounts.inviteHash(caller, invite)));
    },

    async completeNotionInstall(callback) {
      if (identity === undefined) throw new AppError('not_found');
      /** `reason` (and at most a status and an error code) is all that is said of a refusal: nothing the browser brought. */
      const refused = (reason: string, data: Record<string, unknown> = {}): { redirectUrl: string } => {
        // Stryker disable next-line StringLiteral: log text
        log.warn('notion install refused', { reason, ...data });
        return { redirectUrl: config.publicBaseUrl + CONNECT_FAILED_PATH };
      };
      const { state, cookieState, code } = callback;
      // The browser that comes back must be the one that began: only it holds the cookie with this state.
      if (state === undefined || cookieState === undefined || !safeEqual(state, cookieState)) return refused('state');
      const stateHash = hashKey(state);
      const issued = await deps.config.get(OAUTH_STATE_PREFIX + stateHash);
      if (issued === undefined) return refused('unknown_state');
      // Whether this sign-in is to join an account is what was stored when it began, and nothing the browser says now.
      const invite = issued.startsWith(OAUTH_INVITE_MARK) ? issued.slice(OAUTH_INVITE_MARK.length) : undefined;
      // Single use: the first callback with this state takes it, atomically; it is spent whatever follows.
      if (!(await deps.config.setIfAbsent(OAUTH_USED_PREFIX + stateHash, clock.now(), OAUTH_STATE_SECONDS))) return refused('replayed');
      if (callback.error !== undefined) return refused('denied', { code: oauthErrorCode(callback.error) });
      if (!code) return refused('no_code');
      const person = await identity.verify(code, redirectUri);
      if ('refused' in person) return refused(person.refused, person.data);
      const signedIn = await accounts.signIn(person, callback.cookieSession, invite);
      // (The failure page shows what it knows a text for; the fragment says nothing but the reason.)
      if ('failed' in signedIn) return { redirectUrl: `${refused(signedIn.failed).redirectUrl}#${signedIn.failed}` };
      const joinResult = (result: string): string => config.publicBaseUrl + ACCOUNT_PATH + JOIN_RESULT_QUERY + result;
      if ('refused' in signedIn) {
        // Stryker disable next-line StringLiteral: log text
        log.warn('joining an account refused', { reason: signedIn.refused });
        return { redirectUrl: joinResult(signedIn.refused) };
      }
      return { ...signedIn, redirectUrl: invite === undefined ? config.publicBaseUrl + CONNECTED_PATH : joinResult(JOINED) };
    },
  };
}
