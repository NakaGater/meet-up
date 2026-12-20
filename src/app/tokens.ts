/** What may be stored as the access token of a connection. */

/** Longest access token of a connection (AWS KMS encrypts at most 4096 bytes directly; a token is far shorter). */
export const MAX_CONNECTION_TOKEN_LENGTH = 2048;
/** Printable ASCII without the space: one character is one byte, and nothing a header could be split with. */
const CONNECTION_TOKEN = /^[\x21-\x7e]+$/;
/** Whether `value` may be stored as a token (see `App.storeConnection`). */
export function isConnectionToken(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_CONNECTION_TOKEN_LENGTH && CONNECTION_TOKEN.test(value);
}
