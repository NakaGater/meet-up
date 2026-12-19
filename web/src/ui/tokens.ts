/**
 * Reads web/tokens.css (the single source of the design tokens) and does the colour arithmetic the foundations
 * page and the contrast tests need: resolving `var(--x)`, mixing like `color-mix(in srgb, …)`, WCAG contrast.
 * Pure: no DOM, no browser.
 */

export type Theme = 'light' | 'dark';
export type Rgb = readonly [number, number, number];
/** Custom property name (with the leading dashes) to its value as written. */
export type TokenMap = ReadonlyMap<string, string>;

const DECLARATION = /(--[a-z0-9-]+)\s*:\s*([^;]+);/g;

const withoutComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '');

function declarations(block: string): Array<[string, string]> {
  return [...block.matchAll(DECLARATION)].map((found) => [found[1] as string, (found[2] as string).trim()]);
}

/** The tokens of each theme: `light` is the `:root` block, `dark` is `light` with the `:root[data-theme="dark"]` block on top. */
export function parseTokens(source: string): Record<Theme, TokenMap> {
  const css = withoutComments(source);
  const dark = css.indexOf(':root[data-theme="dark"]');
  const lightBlock = css.slice(css.indexOf(':root {'), dark);
  const darkBlock = css.slice(dark);
  const light = new Map(declarations(lightBlock));
  return { light, dark: new Map([...light, ...declarations(darkBlock)]) };
}

/** The value of `name`, following `var(--other)` references. */
export function resolveToken(tokens: TokenMap, name: string): string {
  let value = tokens.get(name);
  if (value === undefined) throw new Error(`unknown token ${name}`);
  for (let hops = 0; hops < 8; hops++) {
    const next = /^var\((--[a-z0-9-]+)\)$/.exec(value);
    if (!next) return value;
    value = tokens.get(next[1] as string);
    if (value === undefined) throw new Error(`unknown token ${next[1]}`);
  }
  throw new Error(`token ${name} refers to itself`);
}

/** `#rrggbb` or `#rgb` to channels 0..1. */
export function parseHex(hex: string): Rgb {
  const digits = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex)?.[1];
  if (digits === undefined) throw new Error(`not a hex colour: ${hex}`);
  const full = digits.length === 3 ? [...digits].map((digit) => digit + digit).join('') : digits;
  return [0, 2, 4].map((at) => parseInt(full.slice(at, at + 2), 16) / 255) as unknown as Rgb;
}

export function toHex(color: Rgb): string {
  return `#${color.map((channel) => Math.round(channel * 255).toString(16).padStart(2, '0')).join('')}`;
}

/** The colour of a token as channels. */
export const colorOf = (tokens: TokenMap, name: string): Rgb => parseHex(resolveToken(tokens, name));

/** `color-mix(in srgb, top amount, bottom)`: `amount` of `top` over `bottom` (0..1). */
export function mix(top: Rgb, bottom: Rgb, amount: number): Rgb {
  return top.map((channel, index) => channel * amount + (bottom[index] as number) * (1 - amount)) as unknown as Rgb;
}

const linear = (channel: number): number => (channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);

/** WCAG relative luminance. */
export function luminance([red, green, blue]: Rgb): number {
  return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
}

/** WCAG contrast ratio, 1..21. */
export function contrast(a: Rgb, b: Rgb): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

/** The percentage in a token such as `--tint: 11%`, as 0..1. */
export const shareOf = (tokens: TokenMap, name: string): number => parseFloat(resolveToken(tokens, name)) / 100;
