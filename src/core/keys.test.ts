import { describe, expect, it } from 'vitest';
import { InvalidKeyError, MAX_SEQ, keyPart, seqPart } from './keys.js';
import type { KeyKind } from './keys.js';

const refused = (run: () => unknown, kind: string): void => {
  let error: unknown;
  try {
    run();
  } catch (thrown) {
    error = thrown;
  }
  expect(error).toBeInstanceOf(InvalidKeyError);
  expect(error).toMatchObject({ kind, name: 'InvalidKeyError', message: `Invalid ${kind}` });
};

describe('what may become part of a storage key', () => {
  it.each<[KeyKind, string]>([
    ['meeting id', `Az09_-${'x'.repeat(58)}`],
    ['item id', `Az09_-${'i'.repeat(34)}`],
    ['connection id', `Az09_=+/-${'c'.repeat(119)}`],
    ['source key', `notion:Az09_-${'s'.repeat(147)}`],
    ['source key', 'slack:T0123ABCD-C0123456789ABCDEFGHJ-176722560000-000001'],
    // The key of an account's meeting: the longest org id there is, and a block id.
    ['source key', `org:${'o'.repeat(58)}Az09_-:notion:99999999-2222-4333-8444-555555555555`],
    ['config key', `Az09._:-${'k'.repeat(192)}`],
    ['config key prefix', ''],
    ['config key prefix', `Az09._:-${'k'.repeat(192)}`],
  ])('accepts a %s up to its longest length: %s', (kind, value) => {
    expect(keyPart(kind, value)).toBe(value);
  });

  it.each<[KeyKind, string[]]>([
    ['meeting id', ['', 'm#1', 'm1#META', '#m1', 'a b', 'é', 'm1\n', 'a:b', 'x'.repeat(65)]],
    ['item id', ['', 'i#1', 'i 1', '#i1', 'i1#', 'x'.repeat(41)]],
    ['connection id', ['', 'c#1', '#c1', 'c1#', 'c 1', 'x'.repeat(129)]],
    [
      'source key',
      ['', 'notion', 'notion:', ':b1', 'Notion:b1', 'notion:b#1', 'x notion:b1', 'notion:b1 x', 'notion:b1:c', 'org:notion:b1', 'org::notion:b1', 'org:a#b:notion:b1', 'org:a:b:notion:c', 'team:a:notion:b1', 'xorg:a:notion:b1', 'org:a:notion:b1:c', `notion:${'x'.repeat(154)}`],
    ],
    ['config key', ['', 'k#1', 'k 1', '#k', 'k#', 'x'.repeat(201)]],
    ['config key prefix', ['k#', '#k', 'k k', 'x'.repeat(201)]],
  ])('refuses as a %s whatever could end, leave or widen a key', (kind, values) => {
    for (const value of values) refused(() => keyPart(kind, value), kind);
    refused(() => keyPart(kind, ['m1'] as unknown as string), kind);
  });

  it('writes a sequence number as 8 digits, and refuses what is not one', () => {
    expect(seqPart('revision', 0)).toBe('00000000');
    expect(seqPart('revision', 42)).toBe('00000042');
    expect(seqPart('revision', MAX_SEQ)).toBe('99999999');
    for (const value of [-1, 1.5, MAX_SEQ + 1, Number.NaN, Infinity]) refused(() => seqPart('segment sequence', value), 'segment sequence');
  });
});
