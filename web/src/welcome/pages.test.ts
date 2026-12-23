// @vitest-environment jsdom
// The landing page is two hand-written files (ADR-27): these hold them together, so that one cannot change without the other.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const web = join(import.meta.dirname, '../..');
const parse = (name: string): Document => new DOMParser().parseFromString(readFileSync(join(web, name), 'utf8'), 'text/html');
const ja = parse('welcome.html');
const en = parse('welcome.en.html');
const JAPANESE = /[\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]/;

const all = (page: Document, selector: string, attribute: string): string[] => [...page.querySelectorAll(selector)].map((element) => element.getAttribute(attribute) ?? '');
const meta = (page: Document, name: string): string => page.querySelector(`meta[name="${name}"], meta[property="${name}"]`)?.getAttribute('content') ?? '';
/** The tags and classes of everything in the body, in order: the frame the words hang on. */
const skeleton = (page: Document): string[] => [...page.body.querySelectorAll('*')].filter((element) => !element.matches('.lp-lang, .lp-nb, .lp-keep, wbr')).map((element) => `${element.tagName} ${element.className && typeof element.className === 'string' ? element.className : ''} ${element.getAttribute('data-kind') ?? ''}`);
const links = (page: Document): string[] => all(page, 'body a:not(.lp-lang)', 'href');

describe('the landing page in Japanese and in English', () => {
  it('has the same sections, in the same order, built of the same parts', () => {
    expect(all(en, 'section', 'id')).toEqual(all(ja, 'section', 'id'));
    expect(all(en, '[id]', 'id')).toEqual(all(ja, '[id]', 'id'));
    expect(skeleton(en)).toEqual(skeleton(ja));
  });
  it('leads to the same places (but for the link to the other language)', () => {
    expect(links(en)).toEqual(links(ja));
    expect(links(en)).toContain('/oauth/notion/start');
  });
  it('states the same prices', () => {
    const prices = (page: Document): string[] => [...page.querySelectorAll('.lp-price')].map((element) => (element.textContent as string).split(' ')[0] as string);
    expect(prices(en)).toEqual(prices(ja));
    expect(prices(en)).toEqual(['¥0', '¥980', '¥4,980', '¥14,800']);
  });
  it('links from the header to the other page, named in its own language', () => {
    const link = (page: Document): unknown[] => [...page.querySelectorAll('header a.lp-lang')].map((a) => [a.getAttribute('href'), a.getAttribute('hreflang'), a.getAttribute('lang'), a.textContent]);
    expect(link(ja)).toEqual([['./welcome.en.html', 'en', 'en', 'English']]);
    expect(link(en)).toEqual([['./welcome.html', 'ja', 'ja', '日本語']]);
  });
  it('tells a search engine which page is which', () => {
    const alternates = [
      ['ja', '{{origin}}/welcome.html'],
      ['en', '{{origin}}/welcome.en.html'],
      ['x-default', '{{origin}}/welcome.html'],
    ];
    for (const page of [ja, en]) expect([...page.querySelectorAll('link[rel="alternate"]')].map((a) => [a.getAttribute('hreflang'), a.getAttribute('href')])).toEqual(alternates);
    expect(all(ja, 'link[rel="canonical"]', 'href')).toEqual(['{{origin}}/welcome.html']);
    expect(all(en, 'link[rel="canonical"]', 'href')).toEqual(['{{origin}}/welcome.en.html']);
    expect([ja.documentElement.lang, en.documentElement.lang]).toEqual(['ja', 'en']);
    // While the legal pages are drafts neither page is offered to search engines; they change together.
    expect(meta(en, 'robots')).toBe(meta(ja, 'robots'));
  });
  it('has an English title, description and link preview', () => {
    expect(en.title).toBe('{{name}} — See what was decided, at a glance.');
    expect(meta(en, 'og:title')).toBe(en.title);
    for (const name of ['description', 'og:description', 'og:image:alt']) expect(meta(en, name).length, name).toBeGreaterThan(40);
    expect(meta(en, 'og:image')).toBe('{{origin}}/welcome-en-og.png');
  });
  it('leaves no Japanese on the English page but the link to the Japanese one, and shows the demo and pictures in English', () => {
    const copy = en.cloneNode(true) as Document;
    copy.querySelector('.lp-lang')?.remove();
    expect(copy.documentElement.outerHTML.split('\n').filter((line) => JAPANESE.test(line))).toEqual([]);
    expect(all(en, 'iframe', 'src')).toEqual(['./demo.html?lang=en']);
    expect(all(ja, 'iframe', 'src')).toEqual(['./demo.html?lang=ja']);
    const pictures = (page: Document): string[] => [...all(page, 'img', 'src'), ...all(page, 'source', 'srcset')];
    expect(pictures(en)).toEqual(pictures(ja).map((path) => path.replace('./welcome-', './welcome-en-')));
    for (const path of [...pictures(en), './welcome-en-og.png']) expect(existsSync(join(web, path)), path).toBe(true);
  });
});
