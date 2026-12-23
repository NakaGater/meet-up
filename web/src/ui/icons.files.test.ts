// @vitest-environment jsdom
// The icon files of the site: they are the app's own mark in the token colours, and every page names them.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render } from 'preact';
import { describe, expect, it } from 'vitest';
import { BrandMark } from './Wordmark.js';

const web = join(import.meta.dirname, '../..');
const read = (name: string): string => readFileSync(join(web, name), 'utf8');

/** The geometry of the mark's elements (paint left out). */
const shapes = (elements: Element[]): unknown[] => elements.map((element) => [element.tagName, ...['x', 'y', 'width', 'height', 'rx', 'd', 'stroke-width', 'stroke-linecap'].map((name) => element.getAttribute(name))]);
const token = (name: string): string => new RegExp(`${name}: (#[0-9a-f]{6});`).exec(read('tokens.css'))?.[1] as string;

describe('logo.svg and favicon.svg', () => {
  const holder = document.createElement('div');
  render(BrandMark, holder);
  const mark = [...holder.querySelectorAll('rect, path')];

  it.each(['logo.svg', 'favicon.svg'])('%s is the mark itself, in ink on paper', (name) => {
    const svg = new DOMParser().parseFromString(read(name), 'image/svg+xml').documentElement;
    const [tile, ...drawn] = [...svg.querySelectorAll('rect, path')];
    expect(shapes(drawn)).toEqual(shapes(mark));
    expect(drawn.map((element) => element.getAttribute('stroke'))).toEqual(mark.map(() => token('--c-text')));
    expect(tile?.getAttribute('fill')).toBe(token('--c-bg'));
    // Square, and the tile fills it.
    const [x, y, width, height] = (svg.getAttribute('viewBox') as string).split(' ');
    expect(width).toBe(height);
    expect(['x', 'y', 'width', 'height'].map((key) => tile?.getAttribute(key))).toEqual([x, y, width, height]);
  });
});

describe('the pages', () => {
  const pages = readdirSync(web).filter((name) => name.endsWith('.html'));
  it.each(pages)('%s names the icons in its head (scripts/build-web.mjs writes them there)', (name) => {
    expect(/<head>([\s\S]*)<\/head>/.exec(read(name))?.[1]).toContain('{{icons}}');
  });
});
