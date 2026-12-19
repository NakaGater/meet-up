import { describe, expect, it } from 'vitest';
import { contrast, luminance, parseHex, parseTokens, resolveToken } from './tokens.js';

describe('parseTokens', () => {
  const css = `
    .before { --z: 9; }
    /* a comment with a token: --c: 3; and a block :root { --w: 1; } */
    :root {
      --a: #111111; /* note */
      --b : 2px ;
      --c:3;
      --d: var(--a);
      --e: 4 /* trailing */;
    }
    :root[data-theme="dark"] {
      --a: #eeeeee;
      --f: 5;
    }
  `;
  const { light, dark } = parseTokens(css);
  it('reads each declaration, trimmed, whatever the spacing', () => {
    expect(light.get('--a')).toBe('#111111');
    expect(light.get('--b')).toBe('2px');
    expect(light.get('--c')).toBe('3');
    expect(light.get('--d')).toBe('var(--a)');
    expect(light.get('--e')).toBe('4');
  });
  it('ignores comments, and whatever comes before the :root block', () => {
    for (const map of [light, dark]) {
      expect(map.has('--z')).toBe(false);
      expect(map.has('--w')).toBe(false);
    }
  });
  it('the dark theme is the light one with the dark block on top', () => {
    expect(dark.get('--a')).toBe('#eeeeee');
    expect(dark.get('--f')).toBe('5');
    expect(dark.get('--b')).toBe('2px');
    expect(light.has('--f')).toBe(false);
  });
});

describe('resolveToken', () => {
  const chain = (length: number, last: string): Map<string, string> => {
    const map = new Map<string, string>();
    for (let i = 0; i < length; i++) map.set(`--t${i}`, `var(--t${i + 1})`);
    map.set(`--t${length}`, last);
    return map;
  };
  it('follows references', () => {
    expect(resolveToken(chain(3, '#fff'), '--t0')).toBe('#fff');
  });
  it('follows up to seven references and no more', () => {
    expect(resolveToken(chain(7, '#fff'), '--t0')).toBe('#fff');
    expect(() => resolveToken(chain(8, '#fff'), '--t0')).toThrow('refers to itself');
  });
  it('a loop is reported', () => {
    expect(() => resolveToken(new Map([['--a', 'var(--a)']]), '--a')).toThrow('refers to itself');
  });
  it('only a whole var() is a reference', () => {
    expect(resolveToken(new Map([['--a', 'var(--b) x'], ['--b', '1']]), '--a')).toBe('var(--b) x');
    expect(resolveToken(new Map([['--a', 'x var(--b)'], ['--b', '1']]), '--a')).toBe('x var(--b)');
  });
  it('names the missing token', () => {
    expect(() => resolveToken(new Map(), '--nope')).toThrow('unknown token --nope');
    expect(() => resolveToken(new Map([['--a', 'var(--nope)']]), '--a')).toThrow('unknown token --nope');
  });
});

describe('colour arithmetic', () => {
  it('reads short and long hex, and nothing else', () => {
    expect(parseHex('#fff')).toEqual([1, 1, 1]);
    expect(parseHex('#000000')).toEqual([0, 0, 0]);
    expect(() => parseHex('x#fff')).toThrow('not a hex colour');
    expect(() => parseHex('#fffx')).toThrow('not a hex colour');
  });
  it('uses the linear part of the sRGB curve up to its threshold, inclusive', () => {
    expect(luminance([0.03928, 0.03928, 0.03928])).toBeCloseTo(0.03928 / 12.92, 8);
  });
  it('contrast of black on white is 21', () => {
    expect(contrast([0, 0, 0], [1, 1, 1])).toBeCloseTo(21, 5);
    expect(contrast([1, 1, 1], [0, 0, 0])).toBeCloseTo(21, 5);
  });
});
