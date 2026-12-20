// Shared by the accessibility checks: serves the static Storybook (dist/storybook) and drives it with headless Chromium.
// Playwright is not a dependency of the repo (CI installs it with the browser, like the bdd job); it is found the way features/support/harness.ts finds it.
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const storybook = path.join(root, 'dist/storybook');
/** The built static site (scripts/build-web.mjs): the landing page and the legal drafts are checked there. */
export const site = path.join(root, 'dist/web');
const GLOBAL_PLAYWRIGHT = '/opt/node-tools/node_modules/playwright';
export const THEMES = ['light', 'dark'];

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };

/** Serves a built directory (default dist/storybook) on a free local port; resolves to `{ origin, close }`. A path that is not a file answers the directory's index.html. */
export function serve(dir = storybook) {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const file = path.join(dir, path.normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, ''));
    const target = existsSync(file) && statSync(file).isFile() ? file : path.join(dir, 'index.html');
    response.writeHead(200, { 'content-type': TYPES[path.extname(target)] ?? 'application/octet-stream' });
    createReadStream(target).pipe(response);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ origin: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((done) => server.close(done)) }));
  });
}

export async function launch() {
  let playwright;
  try {
    playwright = await import('playwright');
  } catch {
    playwright = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || GLOBAL_PLAYWRIGHT);
  }
  return (playwright.chromium ?? playwright.default.chromium).launch();
}

/** The stories of the built Storybook: [{ id, title, name }]. */
export function stories() {
  if (!existsSync(path.join(storybook, 'index.json'))) throw new Error('dist/storybook is missing: run `npm run storybook:build` first (npm run a11y does)');
  const { entries } = JSON.parse(readFileSync(path.join(storybook, 'index.json'), 'utf8'));
  return Object.values(entries).filter((entry) => entry.type === 'story');
}

export const axeSource = () => readFileSync(path.join(root, 'node_modules/axe-core/axe.min.js'), 'utf8');

/** Opens one story, in a theme, and waits until it has rendered. `options.reducedMotion` turns prefers-reduced-motion on. */
export async function openStory(browser, origin, id, theme = 'light', options = {}) {
  const context = await browser.newContext({ viewport: { width: options.width ?? 1000, height: options.height ?? 800 }, reducedMotion: options.reducedMotion ? 'reduce' : 'no-preference', deviceScaleFactor: options.scale ?? 1 });
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => message.type() === 'error' && problems.push(`console: ${message.text()}`));
  await page.goto(`${origin}/iframe.html?id=${id}&viewMode=story&globals=theme:${theme}`);
  // `attached`, not visible: a story that is only a modal has a body without any size of its own.
  await page.waitForSelector('body.sb-show-main', { state: 'attached', timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('#storybook-root')?.childElementCount > 0 && document.documentElement.dataset.theme !== undefined);
  await page.evaluate(() => document.fonts.ready);
  return { page, context, problems, close: () => context.close() };
}

/** What is checked: WCAG 2.0 / 2.1 / 2.2 level A and AA, plus axe's best practices. */
export const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];
