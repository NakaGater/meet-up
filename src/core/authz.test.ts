import { describe, expect, it } from 'vitest';
import { can } from './authz.js';
import type { AccountAction } from './authz.js';

/** The table, written out: what a member may do (an owner may do everything). */
const MEMBER: Record<AccountAction, 'always' | 'own' | 'never'> = {
  'account.read': 'always',
  'session.end': 'always',
  'resources.list': 'always',
  'resources.add': 'always',
  'resources.remove': 'own',
  'resources.setReader': 'own',
  'meetings.listOwn': 'always',
  'connection.remove': 'always',
  'members.list': 'always',
  'members.remove': 'never',
  'members.setRole': 'never',
  'account.leave': 'always',
  'invites.list': 'never',
  'invites.create': 'never',
  'invites.revoke': 'never',
  'account.deletionPreview': 'never',
  'account.delete': 'never',
  'account.cancelDeletion': 'never',
  'account.deleteNow': 'never',
  'links.rotateAll': 'never',
  'interest.set': 'always',
  'billing.manage': 'never',
};

const ACCOUNT_ACTIONS = Object.keys(MEMBER) as AccountAction[];

describe('can (authorisation table of the account use cases)', () => {
  it.each(ACCOUNT_ACTIONS)('an owner may %s, whatever it is about', (action) => {
    expect(can('owner', action)).toBe(true);
    expect(can('owner', action, { own: false })).toBe(true);
    expect(can('owner', action, { own: true })).toBe(true);
  });

  it.each(ACCOUNT_ACTIONS)('a member may %s as the table says', (action) => {
    const rule = MEMBER[action];
    expect(can('member', action)).toBe(rule === 'always');
    expect(can('member', action, { own: false })).toBe(rule === 'always');
    expect(can('member', action, { own: true })).toBe(rule !== 'never');
  });

  it('refuses a role it does not know, and has no answer for an action it does not know', () => {
    expect(can('guest' as never, 'account.read')).toBe(false);
    expect(can('guest' as never, 'resources.remove', { own: false })).toBe(false);
    expect(() => can('owner', 'nothing' as never)).toThrow(TypeError);
  });
});
