import { describe, expect, it } from 'vitest';
import { OAUTH_COOKIE, OAuthExchangeError, SESSION_COOKIE, cookieValue, oauthErrorCode, sessionCookie, stateCookie } from './oauth.js';

describe('oauthErrorCode', () => {
  it('passes on an error code spelled like the specification spells them', () => {
    expect(oauthErrorCode('invalid_client')).toBe('invalid_client');
    expect(oauthErrorCode('access_denied')).toBe('access_denied');
    expect(oauthErrorCode('a')).toBe('a');
    expect(oauthErrorCode('x'.repeat(64))).toBe('x'.repeat(64));
  });

  it('passes on nothing else: text from outside could quote anything', () => {
    for (const value of ['', 'x'.repeat(65), 'Invalid_Client', 'invalid client', 'secret=abc', 'code\ninjected', 'invalid_client!', '!invalid_client', 5, null, undefined, { error: 'x' }, ['invalid_client']]) {
      expect(oauthErrorCode(value)).toBe('unknown');
    }
  });
});

describe('OAuthExchangeError', () => {
  it('carries a status and a code, and a message that says nothing of either side', () => {
    const error = new OAuthExchangeError(401, 'invalid_client');
    expect(error).toBeInstanceOf(Error);
    expect({ name: error.name, status: error.status, code: error.code, message: error.message }).toEqual({
      name: 'OAuthExchangeError',
      status: 401,
      code: 'invalid_client',
      message: 'The authorization code could not be exchanged',
    });
  });
});

describe('the state cookie', () => {
  it('is bound to this host over HTTPS, hidden from scripts, and sent with a top-level navigation from another site only', () => {
    expect(OAUTH_COOKIE).toBe('__Host-meetup-oauth');
    expect(stateCookie('st4te', 600)).toBe('__Host-meetup-oauth=st4te; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax');
  });

  it('is removed by a maximum age of zero', () => {
    expect(stateCookie('', 0)).toBe('__Host-meetup-oauth=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax');
  });
});

describe('cookieValue', () => {
  it('finds the cookie among the others, whatever surrounds it', () => {
    expect(cookieValue('a=1; __Host-meetup-oauth=st4te; b=2', OAUTH_COOKIE)).toBe('st4te');
    expect(cookieValue('__Host-meetup-oauth=st4te', OAUTH_COOKIE)).toBe('st4te');
    expect(cookieValue('a=1;__Host-meetup-oauth=st4te', OAUTH_COOKIE)).toBe('st4te');
    expect(cookieValue('  __Host-meetup-oauth  =  st4te  ; a=1', OAUTH_COOKIE)).toBe('st4te');
  });

  it('keeps a value that holds an equals sign whole, and reads an empty one as empty', () => {
    expect(cookieValue('k=a=b==', 'k')).toBe('a=b==');
    expect(cookieValue('k=', 'k')).toBe('');
  });

  it('takes the first cookie of the name', () => {
    expect(cookieValue('k=first; k=second', 'k')).toBe('first');
  });

  it('finds nothing in no header, an empty one, one without the cookie, or one that only resembles it', () => {
    expect(cookieValue(undefined, 'k')).toBeUndefined();
    expect(cookieValue('', 'k')).toBeUndefined();
    expect(cookieValue('a=1; b=2', 'k')).toBeUndefined();
    expect(cookieValue('k', 'k')).toBeUndefined();
    expect(cookieValue('a=1; k; b=2', 'k')).toBeUndefined();
    // A name is the whole name: neither a longer one nor a value that reads like it counts, nor a part without a value.
    expect(cookieValue('kk=1; xk=2; a=k; k', 'k')).toBeUndefined();
    expect(cookieValue('=k', 'k')).toBeUndefined();
    expect(cookieValue('k', '')).toBeUndefined();
  });
});

describe('the session cookie', () => {
  it('is bound to this host over HTTPS for every path, hidden from scripts, and not sent with a request another site makes (only with a navigation)', () => {
    expect(SESSION_COOKIE).toBe('__Host-meetup-session');
    expect(sessionCookie('s3ssion', 2592000)).toBe('__Host-meetup-session=s3ssion; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax');
    // No Domain attribute: a __Host- cookie must not have one, and a subdomain never gets it.
    expect(sessionCookie('s3ssion', 1)).not.toMatch(/domain/i);
  });

  it('is removed by a maximum age of zero, and is found among the cookies of a request under its own name only', () => {
    expect(sessionCookie('', 0)).toBe('__Host-meetup-session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax');
    expect(cookieValue(`${OAUTH_COOKIE}=state; ${SESSION_COOKIE}=sess`, SESSION_COOKIE)).toBe('sess');
    expect(cookieValue(`${OAUTH_COOKIE}=state; meetup-session=sess`, SESSION_COOKIE)).toBeUndefined();
  });
});
