import { describe, expect, it } from 'vitest';
import { DEFAULT_ORG_ID, InvalidOrgIdError, InvalidUserIdError, isOrgId, isUserId, MAX_ORG_ID_LENGTH, orgId, OrgNotConnectedError, userId } from './org.js';

describe('org ids', () => {
  it.each([DEFAULT_ORG_ID, 'default', 'a', 'Z', '0', 'org_1', 'org-1', '-', '_', 'AbC-123_xyz', 'x'.repeat(64)])('takes %s for an org id', (value) => {
    expect(isOrgId(value)).toBe(true);
    expect(orgId(value)).toBe(value);
  });

  it('allows an id of at most 64 characters', () => {
    expect(MAX_ORG_ID_LENGTH).toBe(64);
    expect(isOrgId('x'.repeat(MAX_ORG_ID_LENGTH))).toBe(true);
    expect(isOrgId('x'.repeat(MAX_ORG_ID_LENGTH + 1))).toBe(false);
  });

  // Whatever separates the parts of a storage key, or could be read as another key, is not part of an org id.
  it.each([
    '',
    'a#b',
    '#',
    'default#x',
    'a/b',
    '../default',
    'a:b',
    'a.b',
    'a b',
    ' a',
    'a ',
    'a\n',
    '\ta',
    'a\u0000',
    'é',
    'ａ',
    'a*',
    'a%23b',
    'x'.repeat(65),
    'x'.repeat(10_000),
  ])('refuses %j', (value) => {
    expect(isOrgId(value)).toBe(false);
    expect(() => orgId(value)).toThrow(InvalidOrgIdError);
  });

  it.each([undefined, null, 0, 42, true, ['default'], { toString: () => 'default' }, new String('default')])('refuses %j, which is not text', (value) => {
    expect(isOrgId(value)).toBe(false);
    expect(() => orgId(value)).toThrow(InvalidOrgIdError);
  });

  it('says what was wrong without repeating the value', () => {
    let thrown: unknown;
    try {
      orgId('secret#value');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ name: 'InvalidOrgIdError', message: 'Invalid org id' });
    expect(thrown).toBeInstanceOf(Error);
  });
});

describe('OrgNotConnectedError', () => {
  it('is an error of its own name whose message says what is missing, and names nobody', () => {
    const error = new OrgNotConnectedError();
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('OrgNotConnectedError');
    expect(error.message).toBe('The org has no connection to this workspace');
  });
});

describe('a user id', () => {
  it.each(['a', 'user-1', 'a1a1a1a1-0000-4000-8000-0000000000a1', 'x'.repeat(MAX_ORG_ID_LENGTH)])('%j is one: the characters and the length of an org id', (value) => {
    expect(isUserId(value)).toBe(true);
    expect(userId(value)).toBe(value);
  });

  it.each(['', 'a#b', 'a/b', 'a:b', 'a.b', 'a b', 'a\n', 'notion#user', 'x'.repeat(MAX_ORG_ID_LENGTH + 1), undefined, null, 7, ['a'], { id: 'a' }])('%j is none, and is refused without being repeated', (value) => {
    expect(isUserId(value)).toBe(false);
    let thrown: unknown;
    try {
      userId(value);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(InvalidUserIdError);
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(InvalidOrgIdError);
    expect(thrown).toMatchObject({ name: 'InvalidUserIdError', message: 'Invalid user id' });
  });
});
