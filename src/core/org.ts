/**
 * Organisations (tenants). Every meeting belongs to exactly one, for good (`Meeting.orgId`), and whatever
 * is stored per customer is stored under the org's id. An org id therefore becomes part of storage keys:
 * it is checked here, once, with one rule for every adapter.
 */

/**
 * The organisation of the deployment as it was before there were organisations: every meeting created
 * without one belongs to it, and a meeting stored without `orgId` reads as its.
 */
export const DEFAULT_ORG_ID = 'default';

/** Longest org id. */
export const MAX_ORG_ID_LENGTH = 64;

/** Letters, digits, `_` and `-`: nothing that separates the parts of a key (`#`, `:`, `/`, `.`), no whitespace. */
const ORG_ID = /^[A-Za-z0-9_-]+$/;

/** A value that is not an org id was about to be used as one. The value itself is never put in the message. */
export class InvalidOrgIdError extends Error {
  constructor() {
    super('Invalid org id');
    this.name = 'InvalidOrgIdError';
  }
}

export function isOrgId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_ORG_ID_LENGTH && ORG_ID.test(value);
}

/** `value` when it is an org id; `InvalidOrgIdError` otherwise. */
export function orgId(value: unknown): string {
  if (!isOrgId(value)) throw new InvalidOrgIdError();
  return value;
}

/**
 * A user of an org (account): the person a connection belongs to. A user id becomes part of storage keys
 * and of the encryption context of a token like an org id does, and is held to the same rule (the id of
 * a Notion user, a dashed UUID, fits it).
 */
export class InvalidUserIdError extends Error {
  constructor() {
    super('Invalid user id');
    this.name = 'InvalidUserIdError';
  }
}

export function isUserId(value: unknown): value is string {
  return isOrgId(value);
}

/** `value` when it is a user id; `InvalidUserIdError` otherwise. */
export function userId(value: unknown): string {
  if (!isUserId(value)) throw new InvalidUserIdError();
  return value;
}

/**
 * Something needs the workspace of an org's user who has no connection to it. Like a missing token, it fails
 * what was about to be done; nobody else's connection is used in its place.
 */
export class OrgNotConnectedError extends Error {
  constructor() {
    super('The org has no connection to this workspace');
    this.name = 'OrgNotConnectedError';
  }
}
