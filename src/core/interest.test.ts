import { describe, expect, it } from 'vitest';
import { MAX_EMAIL_LENGTH, isEmailAddress, maskEmail } from './interest.js';

describe('isEmailAddress: a conservative rule for an address a person typed', () => {
  it('takes ordinary addresses', () => {
    for (const value of ['a@example.com', 'taro.yamada+meet@mail.example.co.jp', 'A_b%c-d@x-y.example', 'x@a.bc', '0@0.jp', `${'a'.repeat(64)}@example.com`, `a@${'b'.repeat(63)}.com`, `a@b.${'c'.repeat(63)}`]) {
      expect(isEmailAddress(value), value).toBe(true);
    }
  });

  it('refuses what is not a string', () => {
    for (const value of [undefined, null, 0, 42, true, ['a@example.com'], { email: 'a@example.com' }]) expect(isEmailAddress(value)).toBe(false);
  });

  it('refuses what is not one address of that shape', () => {
    const refused = [
      '',
      'a',
      '@example.com',
      'a@',
      'a@example',
      'a@example.',
      'a@.com',
      'a@example..com',
      'a@@example.com',
      'a b@example.com',
      'a@exa mple.com',
      ' a@example.com',
      'a@example.com ',
      'a@example.com\n',
      'x\na@example.com',
      'a@example.com,b@example.com',
      'あ@example.com',
      'a@例え.jp',
      'a@example.c',
      'a@example.c0m',
      'a@example.com.',
      'a@exa_mple.com',
      '"a"@example.com',
      'a<b@example.com',
      'a@example.com>',
      `${'a'.repeat(65)}@example.com`,
      `a@${'b'.repeat(64)}.com`,
      `a@b.${'c'.repeat(64)}`,
    ];
    for (const value of refused) expect(isEmailAddress(value), JSON.stringify(value)).toBe(false);
  });

  it('refuses an address of more than 254 characters, and takes one of exactly 254', () => {
    expect(MAX_EMAIL_LENGTH).toBe(254);
    const label = 'b'.repeat(60);
    const domain = `${label}.${label}.${label}.${label}`; // 243 characters
    const exact = `${'a'.repeat(254 - 1 - domain.length - 4)}@${domain}.com`;
    expect(exact).toHaveLength(254);
    expect(isEmailAddress(exact)).toBe(true);
    expect(isEmailAddress(`a${exact}`)).toBe(false);
  });
});

describe('maskEmail: what is shown of a stored address', () => {
  it('keeps the first character and the domain', () => {
    expect(maskEmail('alice@example.com')).toBe('a***@example.com');
    expect(maskEmail('x@a.bc')).toBe('x***@a.bc');
    expect(maskEmail('Taro.Yamada+meet@mail.example.co.jp')).toBe('T***@mail.example.co.jp');
  });
});
