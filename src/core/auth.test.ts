import { describe, expect, it } from 'vitest';
import { accessFor, hashKey, safeEqual } from './auth.js';
import { meeting } from './fixture.test.helper.js';

const withHash = (editKeyHash: string) => ({ ...meeting, editKeyHash });

describe('hashKey', () => {
  it('is the SHA-256 hex digest of the key', () => {
    expect(hashKey('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(hashKey('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });
});

describe('accessFor', () => {
  const m = withHash(hashKey('edit-key'));

  it('grants edit for the edit key', () => {
    expect(accessFor(m, 'edit-key')).toBe('edit');
  });

  it('grants nothing for a wrong or missing key', () => {
    expect(accessFor(m, 'edit-keY')).toBe('none');
    expect(accessFor(m, undefined)).toBe('none');
  });

  it('never accepts the stored hash itself as a key', () => {
    expect(accessFor(m, m.editKeyHash)).toBe('none');
  });

  it('never grants access for an empty key, even if the stored hash is the hash of the empty string', () => {
    expect(accessFor(withHash(hashKey('')), '')).toBe('none');
  });

  it('treats a malformed stored hash as non-matching instead of failing', () => {
    expect(accessFor(withHash(''), 'k')).toBe('none');
    expect(accessFor(withHash('short'), 'k')).toBe('none');
  });
});

describe('safeEqual', () => {
  it('is true only for identical strings of any length', () => {
    expect(safeEqual('secret', 'secret')).toBe(true);
    expect(safeEqual('', '')).toBe(true);
    expect(safeEqual('secret', 'secreT')).toBe(false);
    expect(safeEqual('secret', 'secret-and-more')).toBe(false);
    expect(safeEqual('', 'x')).toBe(false);
  });
});
