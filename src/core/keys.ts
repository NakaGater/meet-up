/**
 * What may become part of a storage key (pure): one rule per kind of value, for every adapter. The real
 * table builds its keys from these values, so a hostile id can neither reach another partition nor another
 * kind of row; the in-memory fakes refuse exactly the same values, so that a key the table would refuse
 * cannot pass a test that runs on a fake.
 */

/** A value that must not become part of a storage key. The value itself is never put in the message. */
export class InvalidKeyError extends Error {
  constructor(readonly kind: string) {
    super(`Invalid ${kind}`);
    this.name = 'InvalidKeyError';
  }
}

/** Per kind of value: allowed characters (whole string) and longest length. */
const KEY_PARTS = {
  'meeting id': { pattern: /^[A-Za-z0-9_-]+$/, max: 64 },
  'item id': { pattern: /^[A-Za-z0-9_-]+$/, max: 40 },
  // API Gateway connection ids are base64 text.
  'connection id': { pattern: /^[A-Za-z0-9_=+/-]+$/, max: 128 },
  // `<source type>:<id in the source>`, e.g. `notion:<block uuid>`; an account's begins with `org:<org id>:`.
  'source key': { pattern: /^(org:[A-Za-z0-9_-]+:)?[a-z]+:[A-Za-z0-9_-]+$/, max: 160 },
  'config key': { pattern: /^[A-Za-z0-9._:-]+$/, max: 200 },
  // A prefix may be empty (everything) and need not be a complete key.
  'config key prefix': { pattern: /^[A-Za-z0-9._:-]*$/, max: 200 },
} as const;

export type KeyKind = keyof typeof KEY_PARTS;

/** `value` when it may become part of a key as a `kind`; `InvalidKeyError` otherwise. */
export function keyPart(kind: KeyKind, value: string): string {
  const { pattern, max } = KEY_PARTS[kind];
  if (typeof value !== 'string' || value.length > max || !pattern.test(value)) throw new InvalidKeyError(kind);
  return value;
}

/** Sequence numbers and revisions are stored as 8 digits so that they sort as numbers. */
const SEQ_DIGITS = 8;
export const MAX_SEQ = 99_999_999;

/** A sequence number / revision as a fixed-width sort-key part; `InvalidKeyError` for what is not one. */
export function seqPart(kind: string, value: number): string {
  if (!Number.isInteger(value) || value < 0 || value > MAX_SEQ) throw new InvalidKeyError(kind);
  return String(value).padStart(SEQ_DIGITS, '0');
}
