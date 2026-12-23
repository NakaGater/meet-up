// Builds the web frontend into dist/web:
//   web/src/main.tsx -> dist/web/assets/app.js (esbuild bundle), index.html, account.html (+ assets/account.js), styles.css, connected.html, connect-failed.html, terms.html, privacy.html, tokushoho.html (drafts), welcome.html and welcome.en.html (the landing page in Japanese and English, + assets/welcome.js) with its pictures, demo.html (+ assets/demo.js: the demo the landing page shows in a frame),
//   styles.css = web/tokens.css (the design tokens) + web/styles.css; the product name in the pages comes from web/src/ui/brand.json; the icons and the logo (web/favicon.*, *.png, logo.svg) are copied as they are,
//   config.json {apiBaseUrl, wsUrl} from optional env API_BASE_URL / WS_URL
//   (empty values make the app fall back to same-origin endpoints).
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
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
  ['web/src/demo/main.tsx', 'assets/demo.js'],
  ['web/src/welcome/main.ts', 'assets/welcome.js'],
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
// The address of the site, for the one thing that must be absolute: the picture of a link preview (SITE_URL=https://… ; without it the path is relative to the root of the site).
const origin = (process.env.SITE_URL ?? '').replace(/\/+$/, '');
// The icons every page names ({{icons}}): made from the app's mark by web/dev/icons.mjs.
const icons = [
  '<link rel="icon" href="./favicon.ico" sizes="32x32" />',
  '<link rel="icon" href="./favicon.svg" type="image/svg+xml" />',
  '<link rel="apple-touch-icon" href="./apple-touch-icon.png" />',
].join('\n    ');
const page = async (name) => {
  const html = (await readFile(path.join(root, 'web', name), 'utf8')).replaceAll('{{icons}}', icons).replaceAll('{{name}}', brand.name).replaceAll('{{boardName}}', brand.boardName).replaceAll('{{origin}}', origin);
  await writeFile(path.join(out, name), html);
};
// The pages the install of the Notion connection ends on (connected.html, connect-failed.html) are static: no script, nothing of the install in them.
for (const name of ['index.html', 'account.html', 'connected.html', 'connect-failed.html', 'terms.html', 'privacy.html', 'tokushoho.html', 'welcome.html', 'welcome.en.html', 'demo.html']) await page(name);
// The landing page's pictures (web/welcome-*: the board in each theme, picked with prefers-color-scheme, and the picture of a link preview; web/dev/lp-shots.mjs takes the Japanese ones, welcome-en-* are their English counterparts).
for (const name of (await readdir(path.join(root, 'web'))).filter((file) => /^welcome-[a-z-]+\.(png|webp)$/.test(file))) await copyFile(path.join(root, 'web', name), path.join(out, name));
// The icons, and the logo for store listings and for whoever links to the site.
for (const name of ['favicon.ico', 'favicon.svg', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'logo.svg', 'logo-1024.png']) await copyFile(path.join(root, 'web', name), path.join(out, name));
// One stylesheet for the pages: the tokens first, then the rules that use them.
// The static pages run no script, so they cannot set data-theme: the dark tokens also apply by the system preference to a page that has not been given a theme (the board and the account screen set it themselves).
const tokens = await readFile(path.join(root, 'web/tokens.css'), 'utf8');
const darkTokens = tokens.slice(tokens.lastIndexOf(':root[data-theme="dark"]')).replace(':root[data-theme="dark"]', ':root:not([data-theme])');
const css = `${tokens}\n@media (prefers-color-scheme: dark) {\n${darkTokens}\n}\n${await readFile(path.join(root, 'web/styles.css'), 'utf8')}`;
await writeFile(path.join(out, 'styles.css'), (await transform(css, { loader: 'css', minify: true })).code);

const config = { apiBaseUrl: process.env.API_BASE_URL ?? '', wsUrl: process.env.WS_URL ?? '' };
await writeFile(path.join(out, 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
console.log(`dist/web ready (config: ${JSON.stringify(config)})`);
