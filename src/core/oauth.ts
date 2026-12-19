/**
 * The OAuth flow of the public Notion connection ("Sign in with Notion") and the cookies of a browser
 * that goes through it: what does not depend on I/O.
 */

/** Longest OAuth error code that is passed on; what Notion sends beyond the specification's alphabet is not. */
const ERROR_CODE = /^[a-z_]{1,64}$/;

/**
 * An OAuth error code as the specification spells them (`invalid_client`, `access_denied`, …), or
 * 'unknown' for anything else: an error field is text from outside and could quote anything.
 */
export function oauthErrorCode(value: unknown): string {
  return typeof value === 'string' && ERROR_CODE.test(value) ? value : 'unknown';
}

/**
 * The exchange of an authorization code failed. `status` is the HTTP status of the answer (0 when there
 * was none) and `code` a short code: the OAuth error Notion named (see `oauthErrorCode`), 'network' when
 * nothing answered in time, 'malformed' for an answer without a token, a workspace or the person who authorised. Neither the client
 * secret, the code nor anything else of the request or the answer is ever part of it.
 */
export class OAuthExchangeError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super('The authorization code could not be exchanged');
    this.name = 'OAuthExchangeError';
  }
}

/** Name of the cookie that holds the `state` of the install a browser began (`__Host-`: this host only, HTTPS only, path `/`). */
export const OAUTH_COOKIE = '__Host-meetup-oauth';

/**
 * The `Set-Cookie` value for the state cookie: not readable by scripts, sent over HTTPS only, and with a
 * top-level navigation from another site (which the return from Notion is) but with no other cross-site
 * request. `maxAgeSeconds` 0 removes the cookie.
 */
export function stateCookie(state: string, maxAgeSeconds: number): string {
  return hostCookie(OAUTH_COOKIE, state, maxAgeSeconds);
}

/** Name of the cookie that holds the id of a signed-in browser's session (`__Host-`, like the state cookie). */
export const SESSION_COOKIE = '__Host-meetup-session';

/** The `Set-Cookie` value for the session cookie, with the attributes of the state cookie. `maxAgeSeconds` 0 removes it. */
export function sessionCookie(sessionId: string, maxAgeSeconds: number): string {
  return hostCookie(SESSION_COOKIE, sessionId, maxAgeSeconds);
}

function hostCookie(name: string, value: string, maxAgeSeconds: number): string {
  return `${name}=${value}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax`;
}

/** The value of cookie `name` in a `Cookie` header (the first one of that name); undefined when there is none. */
export function cookieValue(header: string | undefined, name: string): string | undefined {
  if (header === undefined) return undefined;
  for (const part of header.split(';')) {
    const pieces = part.split('=');
    if (pieces.length > 1 && (pieces[0] as string).trim() === name) return pieces.slice(1).join('=').trim();
  }
  return undefined;
}
