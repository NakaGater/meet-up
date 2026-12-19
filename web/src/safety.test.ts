// @vitest-environment node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** Every non-test source file of the web client (and its dev harness and page). */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx|html|mjs)$/.test(name) && !/\.test\./.test(name) ? [path] : [];
  });
}
const root = join(import.meta.dirname, '..');
const files = [...sources(join(root, 'src')), ...sources(join(root, 'dev')), join(root, 'index.html'), join(root, 'account.html')];
/** The one component that makes links: the account screen (links to Notion, and the way in). */
const LINKING = join(root, 'src/account/AccountPage.tsx');

describe('rendered text is never interpreted as markup or code', () => {
  it('finds the sources it is meant to check', () => {
    expect(files.length).toBeGreaterThan(40);
  });
  it.each([
    ['dangerouslySetInnerHTML', /dangerouslySetInnerHTML/],
    ['innerHTML / outerHTML', /\b(inner|outer)HTML\b/],
    ['insertAdjacentHTML', /insertAdjacentHTML/],
    ['document.write', /document\s*\.\s*write(ln)?\b/],
    ['eval', /\beval\s*\(/],
    ['new Function / Function()', /\bnew\s+Function\b|\bFunction\s*\(/],
    ['string timers', /\bset(Timeout|Interval)\s*\(\s*['"`]/],
    ['javascript: / data: URLs', /javascript\s*:|['"`]data\s*:text\/html/i],
    ['DOMParser / createContextualFragment', /DOMParser|createContextualFragment/],
  ])('uses no %s', (_name, pattern) => {
    const offenders = files.filter((file) => pattern.test(readFileSync(file, 'utf8')));
    expect(offenders).toEqual([]);
  });
  it('builds no href / src / action from data (the only link is the stylesheet in the page)', () => {
    const offenders = files.filter((file) => file !== LINKING && file.endsWith('.tsx') && /\b(href|src|action|formAction|xlinkHref)\s*=/.test(readFileSync(file, 'utf8')));
    expect(offenders).toEqual([]);
  });
  it('lets the account screen make links only from the validated Notion address or the fixed sign-in path', () => {
    const source = readFileSync(LINKING, 'utf8');
    const attributes = [...source.matchAll(/\b(href|src|action|formAction|xlinkHref)\s*=\s*(\{[^}]*\}|"[^"]*")/g)].map((found) => `${found[1]}=${found[2]}`);
    // (`NotionLink` takes the address the API gave as its `href` prop and links only what `notionHref` lets through.)
    expect(attributes.sort()).toEqual(['href={SIGN_IN_PATH}', 'href={SIGN_IN_PATH}', 'href={meeting.notionUrl}', 'href={page.notionUrl}', 'href={safe}']);
    expect(source).toMatch(/const safe = notionHref\(href\)/);
  });
});
