// Guard: every component in web/src/ui has a story (and so an a11y run in web/a11y), and no story opts out of the checks.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const dir = path.dirname(fileURLToPath(import.meta.url));
const read = (name: string): string => readFileSync(path.join(dir, name), 'utf8');
const files = readdirSync(dir);
const components = files.filter((f) => f.endsWith('.tsx') && !f.endsWith('.stories.tsx') && !f.endsWith('.test.tsx'));
/** Not a component: only the SVG paths other components draw. */
const EXEMPT = new Set(['icons.tsx']);
const storyFiles = (): string[] => [
  ...files.filter((f) => f.endsWith('.stories.tsx')),
  ...readdirSync(path.join(dir, 'foundations')).map((f) => `foundations/${f}`),
  ...readdirSync(path.join(dir, 'examples')).map((f) => `examples/${f}`),
].filter((f) => f.endsWith('.stories.tsx'));

describe('every ui component has a story', () => {
  for (const file of components.filter((f) => !EXEMPT.has(f))) {
    const base = file.replace('.tsx', '');
    it(`${file} has ${base}.stories.tsx that uses each exported component`, () => {
      expect(files).toContain(`${base}.stories.tsx`);
      const story = read(`${base}.stories.tsx`);
      const exported = [...read(file).matchAll(/^export function ([A-Z]\w*)/gm)].map((m) => m[1] as string);
      for (const name of exported) expect(story, `${name} is not shown in ${base}.stories.tsx`).toMatch(new RegExp(`(<${name}[\\s/>]|component:\\s*${name}\\b)`));
    });
  }
  it('knows every component file (a new exemption must be added here on purpose)', () => {
    expect([...EXEMPT].every((f) => components.includes(f))).toBe(true);
  });
});

describe('no story opts out of the accessibility run', () => {
  for (const file of storyFiles()) {
    it(file, () => {
      const text = read(file);
      expect(text).not.toMatch(/a11y\s*:\s*\{/);
      expect(text).not.toMatch(/skip-a11y|disable:\s*true|tags:\s*\[[^\]]*(skip|!a11y)/);
    });
  }
  it('there are stories to check', () => {
    expect(storyFiles().length).toBeGreaterThan(15);
  });
});
