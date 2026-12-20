// Builds the web frontend into dist/web:
//   web/src/main.tsx -> dist/web/assets/app.js (esbuild bundle), index.html, account.html (+ assets/account.js), styles.css, connected.html, connect-failed.html, terms.html, privacy.html, tokushoho.html (drafts), welcome.html (the landing page) with its two pictures,
//   styles.css = web/tokens.css (the design tokens) + web/styles.css; the product name in the pages comes from web/src/ui/brand.json,
//   config.json {apiBaseUrl, wsUrl} from optional env API_BASE_URL / WS_URL
//   (empty values make the app fall back to same-origin endpoints).
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, transform } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'dist/web');

await rm(out, { recursive: true, force: true });
await mkdir(path.join(out, 'assets'), { recursive: true });

// Two entries: the board (web/src/main.tsx) and the account screen (web/src/account/main.tsx), each its own bundle.
for (const [entry, outfile] of [
  ['web/src/main.tsx', 'assets/app.js'],
  ['web/src/account/main.tsx', 'assets/account.js'],
]) await build({
  entryPoints: [path.join(root, entry)],
  outfile: path.join(out, outfile),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  sourcemap: false, // never deployed: source maps would publish the source next to the bundle
  jsx: 'automatic',
  jsxImportSource: 'preact',
  logLevel: 'info',
});

// The product's name is written in one place (web/src/ui/brand.json); the static pages carry {{name}} / {{boardName}} for it.
const brand = JSON.parse(await readFile(path.join(root, 'web/src/ui/brand.json'), 'utf8'));
const page = async (name) => {
  const html = (await readFile(path.join(root, 'web', name), 'utf8')).replaceAll('{{name}}', brand.name).replaceAll('{{boardName}}', brand.boardName);
  await writeFile(path.join(out, name), html);
};
// The pages the install of the Notion connection ends on (connected.html, connect-failed.html) are static: no script, nothing of the install in them.
for (const name of ['index.html', 'account.html', 'connected.html', 'connect-failed.html', 'terms.html', 'privacy.html', 'tokushoho.html', 'welcome.html']) await page(name);
// The landing page's pictures (a board in each theme, picked with prefers-color-scheme).
for (const name of ['welcome-board-light.png', 'welcome-board-dark.png']) await copyFile(path.join(root, 'web', name), path.join(out, name));
// One stylesheet for the pages: the tokens first, then the rules that use them.
// The static pages run no script, so they cannot set data-theme: the dark tokens also apply by the system preference to a page that has not been given a theme (the board and the account screen set it themselves).
const tokens = await readFile(path.join(root, 'web/tokens.css'), 'utf8');
const darkTokens = tokens.slice(tokens.lastIndexOf(':root[data-theme="dark"]')).replace(':root[data-theme="dark"]', ':root:not([data-theme])');
const css = `${tokens}\n@media (prefers-color-scheme: dark) {\n${darkTokens}\n}\n${await readFile(path.join(root, 'web/styles.css'), 'utf8')}`;
await writeFile(path.join(out, 'styles.css'), (await transform(css, { loader: 'css', minify: true })).code);

const config = { apiBaseUrl: process.env.API_BASE_URL ?? '', wsUrl: process.env.WS_URL ?? '' };
await writeFile(path.join(out, 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
console.log(`dist/web ready (config: ${JSON.stringify(config)})`);
