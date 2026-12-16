import { describe, expect, it, vi } from 'vitest';
import { cached, forgetExcept, type Cached } from './cache.js';

describe('cached', () => {
  it('makes a value once and returns it while every input is identical', () => {
    const cache = new Map<string, Cached<object>>();
    const make = vi.fn(() => ({}));
    const shared = { a: 1 };
    const first = cached(cache, 'k', [1, 'x', shared, NaN], make);
    expect(cached(cache, 'k', [1, 'x', shared, NaN], make)).toBe(first);
    expect(make).toHaveBeenCalledTimes(1);
  });
  it.each([
    [[2, 'x']],
    [[1, 'y']],
  ])('makes a new value when an input differs (%j)', (inputs) => {
    const cache = new Map<string, Cached<object>>();
    const first = cached(cache, 'k', [1, 'x'], () => ({}));
    const second = cached(cache, 'k', inputs, () => ({}));
    expect(second).not.toBe(first);
    expect(cached(cache, 'k', inputs, () => ({}))).toBe(second);
  });
  it('compares objects by identity, not by content', () => {
    const cache = new Map<string, Cached<object>>();
    const first = cached(cache, 'k', [{ a: 1 }], () => ({}));
    expect(cached(cache, 'k', [{ a: 1 }], () => ({}))).not.toBe(first);
  });
  it('keeps one value per key', () => {
    const cache = new Map<string, Cached<string>>();
    expect(cached(cache, 'a', [1], () => 'A')).toBe('A');
    expect(cached(cache, 'b', [1], () => 'B')).toBe('B');
    expect(cached(cache, 'a', [1], () => 'other')).toBe('A');
  });
});

describe('forgetExcept', () => {
  it('makes again what it forgot, and keeps what it was told to keep', () => {
    const cache = new Map<string, Cached<object>>();
    const kept = cached(cache, 'a', [1], () => ({}));
    const dropped = cached(cache, 'b', [1], () => ({}));
    forgetExcept(cache, new Set(['a', 'c']));
    expect(cached(cache, 'a', [1], () => ({}))).toBe(kept);
    expect(cached(cache, 'b', [1], () => ({}))).not.toBe(dropped);
    expect(cache.size).toBe(2);
  });
  it('forgets everything for an empty keep list', () => {
    const cache = new Map<string, Cached<number>>();
    cached(cache, 'a', [1], () => 1);
    forgetExcept(cache, new Set());
    expect(cache.size).toBe(0);
  });
});
