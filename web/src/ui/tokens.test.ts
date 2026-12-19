// @vitest-environment node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { colorOf, contrast, luminance, mix, parseHex, parseTokens, resolveToken, shareOf, toHex, type Theme } from './tokens.js';

const web = join(import.meta.dirname, '../..');
const tokensCss = readFileSync(join(web, 'tokens.css'), 'utf8');
const stylesCss = readFileSync(join(web, 'styles.css'), 'utf8');
const tokens = parseTokens(tokensCss);

describe('colour arithmetic', () => {
  it('parses hex colours (long and short) and writes them back', () => {
    expect(parseHex('#ff8000')).toEqual([1, 128 / 255, 0]);
    expect(parseHex('#fff')).toEqual([1, 1, 1]);
    expect(toHex([1, 128 / 255, 0])).toBe('#ff8000');
    expect(toHex([0, 0, 0.0196])).toBe('#000005');
    expect(() => parseHex('red')).toThrow('not a hex colour: red');
    expect(() => parseHex('#ff80')).toThrow('not a hex colour');
    expect(() => parseHex('#ggg')).toThrow('not a hex colour');
  });
  it('knows the luminance and contrast of black and white', () => {
    expect(luminance([0, 0, 0])).toBe(0);
    expect(luminance([1, 1, 1])).toBeCloseTo(1, 10);
    expect(luminance([1, 0, 0])).toBeCloseTo(0.2126, 4);
    expect(luminance([0, 1, 0])).toBeCloseTo(0.7152, 4);
    expect(luminance([0, 0, 1])).toBeCloseTo(0.0722, 4);
    expect(luminance([0.02, 0.02, 0.02])).toBeCloseTo(0.02 / 12.92, 6);
    expect(contrast([0, 0, 0], [1, 1, 1])).toBeCloseTo(21, 6);
    expect(contrast([1, 1, 1], [0, 0, 0])).toBeCloseTo(21, 6);
    expect(contrast([0.5, 0.5, 0.5], [0.5, 0.5, 0.5])).toBe(1);
    // the WCAG reference value for #777 on white
    expect(contrast(parseHex('#777777'), [1, 1, 1])).toBeCloseTo(4.48, 2);
  });
  it('mixes like color-mix in srgb', () => {
    expect(mix([1, 0, 0], [0, 0, 1], 0.25)).toEqual([0.25, 0, 0.75]);
    expect(mix([1, 1, 1], [0, 0, 0], 0)).toEqual([0, 0, 0]);
  });
});

describe('reading the tokens file', () => {
  it('has a light and a dark value for the colours that change', () => {
    expect(tokens.light.get('--c-bg')).toBe('#f4f2ed');
    expect(tokens.dark.get('--c-bg')).toBe('#141518');
    // what the dark theme does not override is the same
    expect(tokens.dark.get('--sp-8')).toBe('8px');
    expect(tokens.light.has('--c-bg')).toBe(true);
  });
  it('follows var() references, per theme', () => {
    expect(resolveToken(tokens.light, '--kind-pro')).toBe('#18764f');
    expect(resolveToken(tokens.dark, '--kind-pro')).toBe('#5cc797');
    expect(colorOf(tokens.light, '--c-text')).toEqual(parseHex('#1e1d1a'));
    expect(shareOf(tokens.light, '--tint')).toBeCloseTo(0.11);
    expect(shareOf(tokens.dark, '--tint')).toBeCloseTo(0.16);
  });
  it('rejects an unknown token and a loop', () => {
    expect(() => resolveToken(tokens.light, '--nope')).toThrow('unknown token --nope');
    expect(() => resolveToken(new Map([['--a', 'var(--missing)']]), '--a')).toThrow('unknown token --missing');
    expect(() => resolveToken(new Map([['--a', 'var(--b)'], ['--b', 'var(--a)']]), '--a')).toThrow('refers to itself');
  });
  it('ignores comments', () => {
    const parsed = parseTokens(':root { /* --x: #000000; */ --y: #111111; }\n:root[data-theme="dark"] { --y: #222222; }');
    expect(parsed.light.has('--x')).toBe(false);
    expect(parsed.light.get('--y')).toBe('#111111');
    expect(parsed.dark.get('--y')).toBe('#222222');
  });
});

describe('contrast (WCAG 2.2 AA) of the colours the product uses', () => {
  const surfaces = ['--c-bg', '--c-canvas', '--c-surface', '--c-surface-sunken', '--c-surface-raised'];
  const kinds = ['--kind-issue', '--kind-pro', '--kind-con', '--kind-decision', '--kind-open', '--kind-action', '--kind-fact', '--kind-parking', '--kind-note'];
  const themes: Theme[] = ['light', 'dark'];
  const ratio = (theme: Theme, fg: string, bg: string): number => contrast(colorOf(tokens[theme], fg), colorOf(tokens[theme], bg));

  describe.each(themes)('%s', (theme) => {
    it.each(surfaces.flatMap((surface) => ['--c-text', '--c-text-secondary', '--c-muted'].map((text) => [text, surface] as const)))('%s on %s is at least 4.5:1', (text, surface) => {
      expect(ratio(theme, text, surface)).toBeGreaterThanOrEqual(4.5);
    });
    it.each(['--c-accent', '--c-danger', '--c-success', '--c-warning', '--c-live', ...kinds])('%s as text on the surfaces is at least 4.5:1', (role) => {
      for (const surface of surfaces) expect(ratio(theme, role, surface)).toBeGreaterThanOrEqual(4.5);
    });
    it.each(kinds)('text on a card tinted with %s is at least 4.5:1', (kind) => {
      const t = tokens[theme];
      const card = mix(colorOf(t, kind), colorOf(t, '--c-surface'), shareOf(t, '--tint'));
      for (const text of ['--c-text', '--c-text-secondary', '--c-muted', kind]) expect(contrast(colorOf(t, text), card)).toBeGreaterThanOrEqual(4.5);
    });
    it('text on a low-confidence card, with its hatch at full strength, is at least 4.5:1', () => {
      const t = tokens[theme];
      for (const kind of kinds) {
        const card = mix(colorOf(t, kind), colorOf(t, '--c-surface'), shareOf(t, '--tint'));
        // the hatch is `color-mix(in srgb, var(--x) N%, transparent)` over the card
        const [, hatchColour, hatchShare] = /var\((--[a-z0-9-]+)\) (\d+)%/.exec(resolveToken(t, '--c-hatch')) as RegExpExecArray;
        const hatched = mix(colorOf(t, hatchColour as string), card, Number(hatchShare) / 100);
        for (const text of ['--c-text', '--c-text-secondary', '--c-muted', kind]) expect(contrast(colorOf(t, text), hatched)).toBeGreaterThanOrEqual(4.5);
      }
    });
    it('text on a human note card is at least 4.5:1', () => {
      for (const text of ['--c-text', '--c-text-secondary', '--c-muted']) expect(ratio(theme, text, '--c-note-bg')).toBeGreaterThanOrEqual(4.5);
    });
    it.each([
      ['--c-on-accent', '--c-accent'],
      ['--c-on-accent', '--c-danger'],
      ['--c-on-live', '--c-live'],
      ['--c-bg', '--c-text'],
      ['--c-surface', '--c-muted'],
    ])('%s on %s (solid fills) is at least 4.5:1', (fg, bg) => {
      expect(ratio(theme, fg, bg)).toBeGreaterThanOrEqual(4.5);
    });
    it('the focus ring and the border of a form control are at least 3:1 on every surface (WCAG 1.4.11)', () => {
      for (const surface of surfaces) {
        expect(ratio(theme, '--c-focus', surface)).toBeGreaterThanOrEqual(3);
        expect(ratio(theme, '--c-border-control', surface)).toBeGreaterThanOrEqual(3);
      }
    });
  });
});

describe('web/styles.css uses tokens, not literals', () => {
  const css = stylesCss.replace(/\/\*[\s\S]*?\*\//g, '');
  /** Declarations as [property, value]. */
  const declarations = [...css.matchAll(/(?<=[{;]\s*)([a-z-]+)\s*:\s*([^;{}]*)/g)].map((found) => [found[1], found[2]] as [string, string]);
  const valuesOf = (match: RegExp): Array<[string, string]> => declarations.filter(([property]) => match.test(property as string));

  it('finds the declarations it is meant to check', () => {
    expect(declarations.length).toBeGreaterThan(1500);
  });
  it('has no colour literal (hex, rgb, hsl with numbers)', () => {
    const literal = /#[0-9a-fA-F]{3,8}\b(?!\))|\brgba?\(\s*\d|\bhsla?\(\s*\d|\bhsl\(var\(--h\)\s+\d/;
    const offenders = declarations.filter(([, value]) => literal.test(value.replace(/url\([^)]*\)/g, '')));
    expect(offenders).toEqual([]);
  });
  it('has no font-size, spacing, radius, z-index, duration, easing, weight or family literal', () => {
    const px = /\d\.?\d*px/;
    const checks: Array<[string, RegExp, RegExp]> = [
      ['font-size', /^font-size$/, px],
      ['spacing', /^(padding|margin)(-[a-z]+)?$|^(row-|column-)?gap$/, px],
      ['border-radius', /^border-radius$|^border-[a-z]+-[a-z]+-radius$/, px],
      ['z-index', /^z-index$/, /\d/],
      ['duration', /^(transition|animation)(-duration|-delay)?$/, /(^|[\s,])\d*\.?\d+m?s\b/],
      ['easing', /^(transition|animation)(-timing-function)?$/, /cubic-bezier/],
      ['font-weight', /^font-weight$/, /\b\d{3}\b/],
    ];
    const offenders = checks.flatMap(([name, property, literal]) => valuesOf(property).filter(([, value]) => literal.test(value.replace(/var\(--[a-z0-9-]+\)/g, ''))).map(([p, v]) => `${name}: ${p}: ${v}`));
    expect(valuesOf(/^font-family$/).filter(([, value]) => !value.startsWith('var(--font-'))).toEqual([]);
    expect(offenders).toEqual([]);
  });
  it('has no raw colour in a box-shadow', () => {
    expect(valuesOf(/^box-shadow$/).filter(([, value]) => /#[0-9a-f]{3}|rgba?\(/i.test(value))).toEqual([]);
  });
  it('uses only custom properties that are defined (in the tokens, or locally in styles.css)', () => {
    // `--h` (the hue of a person's avatar) is set per element from the participant's name, in the components.
    const defined = new Set(['--h', ...tokens.light.keys(), ...[...css.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((found) => found[1] as string)]);
    const used = new Set([...css.matchAll(/var\((--[a-z0-9-]+)/g)].map((found) => found[1] as string));
    expect([...used].filter((name) => !defined.has(name))).toEqual([]);
  });
  it('defines no token of its own in :root (that is the tokens file\'s job)', () => {
    expect(css).not.toMatch(/:root\s*\{/);
  });
  it('uses only the four breakpoints of the tokens', () => {
    const allowed = ['--bp-phone', '--bp-compact', '--bp-tablet', '--bp-wide'].map((name) => resolveToken(tokens.light, name));
    const widths = [...css.matchAll(/@media \(max-width: (\d+px)\)/g)].map((found) => found[1] as string);
    expect(widths.length).toBeGreaterThan(4);
    expect(widths.filter((width) => !allowed.includes(width))).toEqual([]);
  });
  it('shortens every animation and transition under prefers-reduced-motion', () => {
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{[^}]*animation-duration: var\(--dur-instant\) !important[^}]*transition-duration: var\(--dur-instant\) !important/);
  });
});

describe('the tokens file', () => {
  it('writes its colours as hex (or rgba for translucent ones), so a rename of a role is one edit', () => {
    const colours = [...tokens.light].filter(([name]) => /^--(c|kind)-/.test(name) && !/^var\(/.test(tokens.light.get(name) as string));
    for (const [name, value] of colours) expect(value, name).toMatch(/^#[0-9a-f]{3,6}$|^rgba\(|^color-mix\(/);
  });
  it('overrides in dark only tokens that exist in light', () => {
    const darkBlock = tokensCss.slice(tokensCss.indexOf(':root[data-theme="dark"]'));
    const names = [...darkBlock.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(--[a-z0-9-]+)\s*:/g)].map((found) => found[1] as string);
    expect(names.length).toBeGreaterThan(20);
    expect(names.filter((name) => !tokens.light.has(name))).toEqual([]);
  });
});

describe('the product name is written in one place', () => {
  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sources(path);
      return /\.(ts|tsx|html|css|mjs|json)$/.test(name) && !/\.(test|stories)\.|\.kit\./.test(name) ? [path] : [];
    });
  }
  it('is in brand.json and nowhere else in web/ (outside the tests)', () => {
    const name = (JSON.parse(readFileSync(join(web, 'src/ui/brand.json'), 'utf8')) as { name: string }).name;
    const offenders = sources(web).filter((file) => !file.endsWith('brand.json') && readFileSync(file, 'utf8').includes(name));
    expect(offenders).toEqual([]);
  });
});
