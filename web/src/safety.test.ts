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
const files = [...sources(join(root, 'src')), ...sources(join(root, 'dev')), join(root, 'index.html')];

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
    const offenders = files.filter((file) => file.endsWith('.tsx') && /\b(href|src|action|formAction|xlinkHref)\s*=/.test(readFileSync(file, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
