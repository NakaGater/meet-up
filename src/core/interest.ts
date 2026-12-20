/**
 * The one e-mail address the service keeps (pure rules): the address a signed-in person typed in to be
 * told when paid plans begin. Nobody's address is stored by signing in; this one only because its owner
 * entered it for exactly this, and until they take it back.
 */

/** The longest address taken (the longest one that can be delivered to). */
export const MAX_EMAIL_LENGTH = 254;

/**
 * Conservative on purpose: one `local@domain` of plain ASCII, a local part of up to 64 of the usual
 * characters, labels of letters, digits and hyphens, and a top-level name of letters. Addresses outside
 * this (quoted local parts, internationalised names) are refused rather than guessed at.
 */
const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.)+[A-Za-z]{2,63}$/;

export function isEmailAddress(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_EMAIL_LENGTH && EMAIL.test(value);
}

/** `a***@example.com`: the first character and the domain, which is all that is ever shown of a stored address. */
export function maskEmail(email: string): string {
  return `${email.slice(0, 1)}***${email.slice(email.indexOf('@'))}`;
}
