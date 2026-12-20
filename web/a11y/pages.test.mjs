// Automated accessibility checks of the built static pages (dist/web): the landing page and the drafts of the legal pages,
// in both colour schemes, at a desktop width and at 320 px (WCAG 2.2 AA, axe-core in real headless Chromium).
// The static pages run no script: the colour scheme comes from the system preference (prefers-color-scheme), which is what is emulated here.
// Run with `npm run a11y` (it builds the site first).
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { axeSource, launch, serve, site, TAGS, THEMES } from './support.mjs';

const PAGES = ['welcome.html', 'terms.html', 'privacy.html', 'tokushoho.html'];
const WIDTHS = [1000, 320];

let server;
let browser;
let axe;

before(async () => {
  assert.ok(existsSync(`${site}/welcome.html`), 'dist/web is missing: run `node scripts/build-web.mjs` first (npm run a11y does)');
  server = await serve(site);
  browser = await launch();
  axe = axeSource();
});
after(async () => {
  await browser?.close();
  await server?.close();
});

async function open(name, theme, width) {
  const context = await browser.newContext({ viewport: { width, height: 800 }, colorScheme: theme, reducedMotion: 'reduce' });
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => message.type() === 'error' && problems.push(`console: ${message.text()}`));
  page.on('requestfailed', (request) => problems.push(`request failed: ${request.url()}`));
  page.on('response', (response) => response.status() >= 400 && problems.push(`${response.status()}: ${response.url()}`));
  await page.goto(`${server.origin}/${name}`, { waitUntil: 'load' });
  await page.evaluate(() => Promise.all([...document.images].map((image) => image.decode().catch(() => undefined))));
  return { page, problems, close: () => context.close() };
}

describe('axe-core on the static pages, light and dark, wide and 320 px', () => {
  for (const name of PAGES) {
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        it(`${name} [${theme}, ${width}px]`, async () => {
          const { page, problems, close } = await open(name, theme, width);
          try {
            assert.equal(await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches), theme === 'dark');
            // The page really is in the scheme: the background is dark only in the dark scheme.
            const background = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
            const lightness = background.match(/\d+/g).slice(0, 3).map(Number).reduce((a, b) => a + b, 0) / 3;
            assert.ok(theme === 'dark' ? lightness < 80 : lightness > 200, `the ${theme} page has the background ${background}`);
            await page.evaluate(axe);
            const results = await page.evaluate((tags) => window.axe.run(document, { runOnly: { type: 'tag', values: tags }, resultTypes: ['violations', 'incomplete'] }), TAGS);
            const undecided = results.incomplete.filter((rule) => rule.id === 'color-contrast').flatMap((rule) => rule.nodes.map((node) => `${node.target.join(' ')}: ${node.any.map((check) => check.message).join(' ')}`));
            assert.deepEqual(problems, [], 'the page logged errors or loaded something that failed');
            assert.deepEqual(undecided, [], 'colour contrast could not be decided for these nodes');
            assert.deepEqual(results.violations.map((rule) => `${rule.id}: ${rule.help}\n    ${rule.nodes.map((node) => `${node.target.join(' ')}\n      ${node.failureSummary}`).join('\n    ')}`), []);
            assert.equal(await page.locator('h1').count(), 1, 'exactly one h1');
            for (const landmark of ['main', 'header', 'footer']) assert.ok((await page.locator(landmark).count()) >= (name === 'welcome.html' || landmark === 'main' ? 1 : 0), `a ${landmark} landmark`);
            if (width === 320) {
              const { scroll, client } = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
              assert.ok(scroll <= client, `the page scrolls sideways at 320 px (content ${scroll} px wide in ${client} px)`);
            }
          } finally {
            await close();
          }
        });
      }
    }
  }
});

describe('the landing page by keyboard and by its content', () => {
  it('reaches the sign-in button and every footer link with Tab, each with a visible focus ring', async () => {
    const { page, close } = await open('welcome.html', 'light', 1000);
    try {
      const reached = [];
      for (let step = 0; step < 20; step++) {
        await page.keyboard.press('Tab');
        const focused = await page.evaluate(() => {
          const element = document.activeElement;
          if (!element || element === document.body) return undefined;
          const style = getComputedStyle(element);
          return { text: element.textContent.trim(), href: element.getAttribute('href'), ring: style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 2 };
        });
        if (focused === undefined) break;
        assert.ok(focused.ring, `"${focused.text}" has no visible focus ring`);
        reached.push(focused);
      }
      const hrefs = reached.map((item) => item.href);
      for (const href of ['/oauth/notion/start', './terms.html', './privacy.html', './tokushoho.html', './account.html']) assert.ok(hrefs.includes(href), `Tab never reached ${href} (reached ${hrefs.join(', ')})`);
      assert.equal(reached.find((item) => item.href === '/oauth/notion/start').text, 'Notion でサインイン');
    } finally {
      await close();
    }
  });

  it('has targets of at least 24 px, a described picture, the headline, all four plans and the beta wording', async () => {
    const { page, close } = await open('welcome.html', 'light', 320);
    try {
      const small = await page.evaluate(() => [...document.querySelectorAll('a.btn, button, nav a')].map((element) => ({ text: element.textContent.trim(), box: element.getBoundingClientRect() })).filter(({ box }) => box.height < 24).map(({ text, box }) => `${text} (${box.height}px)`));
      assert.deepEqual(small, []);
      assert.match(await page.locator('main img').getAttribute('alt'), /ボード/);
      const text = await page.locator('body').innerText();
      for (const expected of ['¥0', '¥980', '¥4,980', '¥14,800', '予定価格・ベータ期間中は無料でお試しいただけます（変更の可能性があります）']) assert.ok(text.includes(expected), `${expected} is on the page`);
      assert.equal(await page.locator('a, button', { hasText: /購入|申し込|契約/ }).count(), 0, 'there is no buy button: billing is not implemented');
    } finally {
      await close();
    }
  });

  it('shows the dark picture in the dark scheme and the light one in the light scheme', async () => {
    for (const [theme, file] of [['light', 'welcome-board-light.png'], ['dark', 'welcome-board-dark.png']]) {
      const { page, close } = await open('welcome.html', theme, 1000);
      try {
        assert.ok((await page.locator('main img').evaluate((image) => image.currentSrc)).endsWith(file));
      } finally {
        await close();
      }
    }
  });
});
