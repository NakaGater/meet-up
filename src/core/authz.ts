/**
 * Authorisation of the account use cases: who may do what, in one table (docs/architecture.html, ADR-23).
 * Pure: the use cases (src/app/accounts) establish who is asking and ask `can`; nothing else decides.
 *
 * What is NOT decided here: whether there is a session at all (`unauthorized`), whether the request came
 * from a page of this site (`forbidden`, before anything is read), and what the state of the account
 * allows (`conflict` while its deletion is scheduled). Those are not questions of role.
 */
export type Role = 'owner' | 'member';

/** What the decision may depend on besides the role. */
export interface AccessContext {
  /**
   * The action is about what is the caller's own: the watched resource the caller reads themself
   * (`resources.remove`), or the caller as the reader to be (`resources.setReader`).
   */
  own?: boolean;
}

interface Rule {
  roles: readonly Role[];
  /** A role that is not listed may still act on what is its own. */
  own?: true;
}

const EVERY_MEMBER: Rule = { roles: ['owner', 'member'] };
const OWNERS: Rule = { roles: ['owner'] };
const OWNERS_OR_OWN: Rule = { roles: ['owner'], own: true };

/** Every account use case that is decided here, and who may. */
const RULES = {
  'account.read': EVERY_MEMBER,
  'session.end': EVERY_MEMBER,
  'resources.list': EVERY_MEMBER,
  'resources.add': EVERY_MEMBER,
  'resources.remove': OWNERS_OR_OWN,
  'resources.setReader': OWNERS_OR_OWN,
  'meetings.listOwn': EVERY_MEMBER,
  'connection.remove': EVERY_MEMBER,
  'members.list': EVERY_MEMBER,
  'members.remove': OWNERS,
  'members.setRole': OWNERS,
  'account.leave': EVERY_MEMBER,
  'invites.list': OWNERS,
  'invites.create': OWNERS,
  'invites.revoke': OWNERS,
  'account.deletionPreview': OWNERS,
  'account.delete': OWNERS,
  'account.cancelDeletion': OWNERS,
  'account.deleteNow': OWNERS,
  'links.rotateAll': OWNERS,
  'interest.set': EVERY_MEMBER,
  'billing.manage': OWNERS,
};
export type AccountAction = keyof typeof RULES;

/** Whether somebody with `role` in an account may do `action` there. */
export function can(role: Role, action: AccountAction, context: AccessContext = {}): boolean {
  const rule: Rule = RULES[action];
  return rule.roles.includes(role) || (rule.own === true && context.own === true);
}
