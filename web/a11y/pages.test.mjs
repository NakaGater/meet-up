// Automated accessibility checks of the built static pages (dist/web): the landing page, its demo (demo.html, which the
// landing page shows in a frame), the drafts of the legal pages and the two pages a sign-in ends on, in both colour schemes, at a desktop width, at 360 px
// and at 320 px (WCAG 2.2 AA, axe-core in real headless Chromium).
// These pages keep no theme of their own: the colour scheme comes from the system preference (prefers-color-scheme), which is what is emulated here.
// Run with `npm run a11y` (it builds the site first).
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { axeSource, launch, serve, site, TAGS, THEMES } from './support.mjs';

const PAGES = ['welcome.html', 'welcome.en.html', 'demo.html', 'demo.html?lang=en', 'terms.html', 'privacy.html', 'tokushoho.html', 'connected.html', 'connect-failed.html'];
const WIDTHS = [1000, 360, 320];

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

/** Opens a page. Motion is reduced unless `motion` is true (the demo then plays as soon as it is in view). */
async function open(name, theme, width, motion = false, locale = 'ja-JP') {
  const context = await browser.newContext({ viewport: { width, height: 800 }, locale, colorScheme: theme, reducedMotion: motion ? 'no-preference' : 'reduce' });
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => message.type() === 'error' && problems.push(`console: ${message.text()}`));
  page.on('requestfailed', (request) => problems.push(`request failed: ${request.url()}`));
  page.on('response', (response) => response.status() >= 400 && problems.push(`${response.status()}: ${response.url()}`));
  await page.goto(`${server.origin}/${name}`, { waitUntil: 'load' });
  // The demo draws itself: it is there once its controls are.
  if (name.startsWith('demo.html')) await page.locator('.demo-bar button').first().waitFor();
  // (A picture further down the page loads when it comes near the view: it is not waited for here.)
  await page.evaluate(() => Promise.all([...document.images].filter((image) => image.loading !== 'lazy').map((image) => image.decode().catch(() => undefined))));
  return { page, problems, close: () => context.close() };
}

describe('the icons of the built site', () => {
  it('every page names them and nothing is left to substitute; each file is there', () => {
    const pages = readdirSync(site).filter((name) => name.endsWith('.html'));
    assert.equal(pages.length, 10);
    for (const name of pages) {
      const html = readFileSync(`${site}/${name}`, 'utf8');
      assert.ok(!html.includes('{{icons}}'), name);
      const icons = [...html.matchAll(/<link rel="(?:icon|apple-touch-icon)" href="\.\/([^"]+)"/g)].map((match) => match[1]);
      assert.deepEqual(icons, ['favicon.ico', 'favicon.svg', 'apple-touch-icon.png'], name);
      for (const icon of icons) assert.ok(existsSync(`${site}/${icon}`), `${name}: ${icon}`);
    }
  });
});

describe('axe-core on the static pages, light and dark, wide, 360 px and 320 px', () => {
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
            const results = await page.evaluate(async (tags) => {
              const found = await window.axe.run(document, { runOnly: { type: 'tag', values: tags }, resultTypes: ['violations', 'incomplete'] });
              // Two things on the demo's board that axe cannot measure, each with its reason (see `undecided`).
              for (const rule of found.violations) for (const node of rule.nodes) node.inBoard = Boolean(document.querySelector(node.target.join(' '))?.closest('.demo-board'));
              for (const rule of found.incomplete) for (const node of rule.nodes) {
                const element = document.querySelector(node.target.join(' '));
                node.hatched = Boolean(element?.closest('.demo-board .ifoot[data-status="tentative"]'));
                node.scrolledOut = Boolean(element?.closest('.demo-note-scroll'));
              }
              return found;
            }, TAGS);
            // A contrast check that could not decide is not a pass, with two exceptions on the demo: the footer of a tentative
            // decision is hatched with a 7 % tint (a gradient, which axe does not measure; the text colours are those of the
            // plain surface, which is measured elsewhere), and a line of the note that is scrolled out of its box is "obscured"
            // (the lines in view, of the same colours, are measured).
            const excused = (node, message) => (node.hatched && /background gradient/.test(message)) || (node.scrolledOut && /partially obscured/.test(message));
            const undecided = results.incomplete.filter((rule) => rule.id === 'color-contrast').flatMap((rule) => rule.nodes.map((node) => ({ node, message: node.any.map((check) => check.message).join(' ') })).filter(({ node, message }) => !excused(node, message)).map(({ node, message }) => `${node.target.join(' ')}: ${message}`));
            assert.deepEqual(problems, [], 'the page logged errors or loaded something that failed');
            assert.deepEqual(undecided, [], 'colour contrast could not be decided for these nodes');
            // Two findings are about the board's own components, the same in the product, and neither is a WCAG 2.2 AA failure:
            // the question of an issue is an h3 under the meeting's h1 (best practice "heading-order"), and the time on a card is
            // a button named 「根拠の発話を見る（5:05）」 that shows 5:05 (the experimental "label-content-name-mismatch" does not
            // find the time between the full-width brackets). On the demo's board they are listed here instead of being hidden.
            const known = (rule) => ['heading-order', 'label-content-name-mismatch'].includes(rule.id) && rule.nodes.every((node) => node.inBoard);
            assert.deepEqual(results.violations.filter((rule) => !known(rule)).map((rule) => `${rule.id}: ${rule.help}\n    ${rule.nodes.map((node) => `${node.target.join(' ')}\n      ${node.failureSummary}`).join('\n    ')}`), []);
            assert.equal(await page.locator('h1').count(), 1, 'exactly one h1');
            for (const landmark of ['main', 'header', 'footer']) assert.ok((await page.locator(landmark).count()) >= (name.startsWith('welcome') || landmark === 'main' ? 1 : 0), `a ${landmark} landmark`);
            const { scroll, client } = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
            assert.ok(scroll <= client, `the page scrolls sideways at ${width} px (content ${scroll} px wide in ${client} px)`);
          } finally {
            await close();
          }
        });
      }
    }
  }
});

describe('the landing page by keyboard and by its content', () => {
  it('reaches every call to action and every footer link with Tab, each with a visible focus ring; the demo can be skipped', async () => {
    const { page, close } = await open('welcome.html', 'light', 1000);
    try {
      // (Once the page's script has run: without it the header shows its call to action all the time.)
      await page.waitForFunction(() => getComputedStyle(document.querySelector('.lp-head-cta')).visibility === 'hidden');
      const reached = [];
      for (let step = 0; step < 80; step++) {
        await page.keyboard.press('Tab');
        const focused = await page.evaluate(() => {
          const element = document.activeElement;
          if (!element || element === document.body) return undefined;
          const style = getComputedStyle(element);
          return { tag: element.tagName, text: element.textContent.trim(), href: element.getAttribute('href'), ring: style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 2 };
        });
        if (focused === undefined) break;
        assert.notEqual(focused.tag, 'IFRAME', 'the link before the demo skips it: Tab does not have to go through the board');
        assert.ok(focused.ring, `"${focused.text}" has no visible focus ring`);
        reached.push(focused);
        // The link right before the demo leads past it.
        if (focused.href === '#after-demo') await page.keyboard.press('Enter');
      }
      const hrefs = reached.map((item) => item.href);
      for (const href of ['#main', '#demo', '#features', '#pricing', '#faq', '#after-demo', './terms.html', './privacy.html', './tokushoho.html', './account.html']) assert.ok(hrefs.includes(href), `Tab never reached ${href} (reached ${hrefs.join(', ')})`);
      // In the hero, with the Free plan and at the end. (The one of the header is hidden while the one of the hero is in view: see below.)
      const starts = reached.filter((item) => item.href === '/oauth/notion/start');
      assert.deepEqual(starts.map((item) => item.text), ['無料で始める', '無料で始める', '無料で始める']);
      assert.equal(reached.filter((item) => item.tag === 'SUMMARY').length, 9, 'the text of the demo and every question open by keyboard');
    } finally {
      await close();
    }
  });

  it('has targets of at least 24 px, described pictures, the headline, all four plans and the beta wording', async () => {
    for (const width of [360, 320]) {
      const { page, close } = await open('welcome.html', 'light', width);
      try {
        const small = await page.evaluate(() => [...document.querySelectorAll('a.btn, button, nav a, summary')].map((element) => ({ text: element.textContent.trim(), box: element.getBoundingClientRect() })).filter(({ box }) => box.height > 0 && box.height < 24).map(({ text, box }) => `${text} (${box.height}px)`));
        assert.deepEqual(small, []);
        const alts = await page.locator('main img').evaluateAll((images) => images.map((image) => image.alt));
        assert.equal(alts.length, 4);
        for (const alt of alts) assert.ok(alt.length > 30, `a picture of the board says what it shows: "${alt}"`);
        assert.equal((await page.locator('h1').innerText()).replace(/\s/g, ''), '何が決まったか、パッと見える。');
        const text = await page.locator('body').innerText();
        for (const expected of ['¥0', '¥980', '¥4,980', '¥14,800', '予定価格・ベータ期間中は無料でお試しいただけます（変更の可能性があります）']) assert.ok(text.includes(expected), `${expected} is on the page`);
        assert.equal(await page.locator('a, button', { hasText: /購入|申し込|契約/ }).count(), 0, 'there is no buy button: billing is not implemented');
      } finally {
        await close();
      }
    }
  });

  it('shows the dark pictures in the dark scheme and the light ones in the light scheme', async () => {
    for (const theme of THEMES) {
      const { page, problems, close } = await open('welcome.html', theme, 1000);
      try {
        // (The pictures load when they come near the view.)
        for (const image of await page.locator('main img').all()) {
          await image.scrollIntoViewIfNeeded();
          await image.evaluate((element) => element.decode());
          assert.match(await image.evaluate((element) => element.currentSrc), new RegExp(`/welcome-[a-z]+-${theme}\\.webp$`));
          assert.ok(await image.evaluate((element) => element.naturalWidth > 0));
        }
        assert.deepEqual(problems, []);
      } finally {
        await close();
      }
    }
  });

  it('shows the header call to action only once the one of the hero has left the view', async () => {
    const { page, close } = await open('welcome.html', 'light', 1000);
    try {
      const visibility = (value) => page.waitForFunction((expected) => getComputedStyle(document.querySelector('.lp-head-cta')).visibility === expected, value);
      await visibility('hidden');
      await page.locator('#pricing').scrollIntoViewIfNeeded();
      await visibility('visible');
      // It is the same sign-in link, reachable by keyboard, in a header that stays at the top.
      await page.locator('.lp-head-cta').focus();
      assert.equal(await page.evaluate(() => document.activeElement.getAttribute('href')), '/oauth/notion/start');
      const box = await page.locator('.lp-head').boundingBox();
      assert.equal(Math.round(box.y), 0);
      await page.evaluate(() => scrollTo(0, 0));
      await visibility('hidden');
    } finally {
      await close();
    }
  });
});

describe('the landing page in English', () => {
  it('has the headline, all four plans, the beta wording, described pictures in both schemes, and a demo that speaks English', async () => {
    for (const theme of THEMES) {
      const { page, problems, close } = await open('welcome.en.html', theme, 320, false, 'en-US');
      try {
        assert.equal((await page.locator('h1').innerText()).replace(/\s+/g, ' '), 'See what was decided, at a glance.');
        const text = await page.locator('body').innerText();
        for (const expected of ['¥0', '¥980', '¥4,980', '¥14,800', 'Planned prices. Free to try during the beta (prices may change).']) assert.ok(text.includes(expected), `${expected} is on the page`);
        const images = await page.locator('main img').all();
        assert.equal(images.length, 4);
        for (const image of images) {
          await image.scrollIntoViewIfNeeded();
          await image.evaluate((element) => element.decode());
          assert.match(await image.evaluate((element) => element.currentSrc), new RegExp(`/welcome-en-[a-z]+-${theme}\\.webp$`));
          assert.ok((await image.getAttribute('alt')).length > 30);
        }
        await page.locator('.lp-frame').scrollIntoViewIfNeeded();
        const frame = page.frameLocator('.lp-frame iframe');
        await frame.getByRole('button', { name: 'Skip to the end' }).or(frame.getByRole('button', { name: 'Play', exact: true })).first().waitFor();
        assert.equal(await frame.locator('html').getAttribute('lang'), 'en');
        assert.equal(await frame.locator('.demo-board .top button[aria-label="Share"]').isVisible(), false);
        assert.deepEqual(problems, []);
      } finally {
        await close();
      }
    }
  });

  it('leaves the demo of the Japanese page Japanese for a browser that asks for English, and follows that browser when the demo is opened alone', async () => {
    const japanese = await open('welcome.html', 'light', 1000, false, 'en-US');
    try {
      await japanese.page.locator('.lp-frame').scrollIntoViewIfNeeded();
      await japanese.page.frameLocator('.lp-frame iframe').getByRole('button', { name: '再生' }).waitFor();
    } finally {
      await japanese.close();
    }
    const alone = await open('demo.html', 'light', 1000, false, 'en-US');
    try {
      await alone.page.getByRole('button', { name: 'Play', exact: true }).waitFor();
      assert.deepEqual([await alone.page.title(), await alone.page.locator('html').getAttribute('lang')], ['Patto demo: a meeting note turning into a board', 'en']);
    } finally {
      await alone.close();
    }
  });
});

describe('the pages a sign-in ends on, in Japanese and English', () => {
  it('show the reason the address names in both languages, and no other reason', async () => {
    const reasons = { signups: ['新規登録を一時的に停止しています', 'New sign-ups are paused'], membership: ['アカウントのメンバーから外されました', 'You were removed from the account'] };
    for (const named of ['', ...Object.keys(reasons)]) {
      for (const width of [1000, 320]) {
        const { page, problems, close } = await open(named ? `connect-failed.html#${named}` : 'connect-failed.html', 'light', width);
        try {
          const text = await page.locator('body').innerText();
          for (const [reason, words] of Object.entries(reasons)) for (const word of words) assert.equal(text.includes(word), reason === named, `#${named}: "${word}"`);
          assert.ok(text.includes('何も変更されていません') && text.includes('Nothing was changed'));
          assert.deepEqual(problems, []);
        } finally {
          await close();
        }
      }
    }
  });

  it('can be scrolled to their end in a window too low for both languages', async () => {
    for (const name of ['connected.html', 'connect-failed.html']) {
      const { page, close } = await open(name, 'light', 320);
      try {
        await page.setViewportSize({ width: 320, height: 300 });
        await page.mouse.wheel(0, 2000);
        await page.waitForFunction(() => scrollY > 0 && document.querySelector('main').getBoundingClientRect().bottom <= innerHeight + 1);
      } finally {
        await close();
      }
    }
  });
});

describe('the demo of the landing page', () => {
  const state = (frame) => frame.locator('.demo').evaluate((demo) => ({ status: demo.dataset.status, played: demo.querySelector('progress').value, total: demo.querySelector('progress').max, cards: demo.querySelectorAll('.demo-board [data-id]').length, lines: demo.querySelectorAll('.demo-lines li').length }));
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));

  it('starts only when it comes into view, takes no focus, and holds while it is out of view', async () => {
    const { page, problems, close } = await open('welcome.html', 'light', 1000, true);
    try {
      const frame = page.frameLocator('.lp-frame iframe');
      await frame.locator('.demo-bar button').first().waitFor();
      // At the top of the page the demo is below the fold: it has not started.
      assert.equal(await page.evaluate(() => scrollY), 0);
      assert.equal((await state(frame)).status, 'idle');
      await page.locator('.lp-frame').scrollIntoViewIfNeeded();
      await frame.locator('.demo[data-status="playing"]').waitFor();
      await frame.locator('.demo-board [data-id]').first().waitFor();
      assert.equal(await page.evaluate(() => document.activeElement === document.body), true, 'the demo does not take the focus');
      // Out of view it holds; back in view it goes on by itself.
      await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
      await frame.locator('.demo[data-status="paused"]').waitFor();
      const held = await state(frame);
      await wait(1500);
      assert.deepEqual(await state(frame), held);
      await page.locator('.lp-frame').scrollIntoViewIfNeeded();
      await frame.locator('.demo[data-status="playing"]').waitFor();
      assert.deepEqual(problems, []);
    } finally {
      await close();
    }
  });

  it('pauses, plays and replays by keyboard; while it plays the board is shown, paused it is used', async () => {
    const { page, problems, close } = await open('demo.html', 'light', 1000, true);
    try {
      await page.locator('.demo[data-status="playing"]').waitFor();
      await page.locator('.demo-board [data-id]').first().waitFor();
      assert.equal(await page.locator('.demo-board').evaluate((board) => board.inert), true);
      // The first Tab stop is the pause button (WCAG 2.2.2).
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), '一時停止');
      await page.keyboard.press('Enter');
      const paused = await state(page);
      assert.equal(paused.status, 'paused');
      await wait(1500);
      assert.deepEqual(await state(page), paused, 'nothing moves while paused');
      assert.equal(await page.locator('.demo-board').evaluate((board) => board.inert), false);
      // The same button, still focused, plays on.
      assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), '再生');
      await page.keyboard.press('Enter');
      await page.waitForFunction((played) => document.querySelector('.demo progress').value > played, paused.played);
      // The next button takes the story to its end: the finished board, and the invitation to use it.
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), '最後まで進める');
      await page.keyboard.press('Enter');
      const done = await state(page);
      assert.equal(done.status, 'done');
      assert.equal(done.played, done.total);
      assert.match(await page.locator('.demo-caption').innerText(), /このボードは本物です/);
      assert.ok((await page.locator('.demo-board').innerText()).includes('仮決定'));
      await page.getByRole('button', { name: 'もう一度再生' }).press('Enter');
      await page.locator('.demo[data-status="playing"]').waitFor();
      assert.ok((await state(page)).played < done.total);
      assert.deepEqual(problems, []);
    } finally {
      await close();
    }
  });

  it('lets the visitor confirm the tentative decision the story leaves open', async () => {
    const { page, problems, close } = await open('demo.html', 'light', 1000, true);
    try {
      await page.getByRole('button', { name: '最後まで進める' }).click();
      const board = page.locator('.demo-board');
      await board.getByRole('button', { name: /確定/ }).first().click();
      await page.waitForFunction(() => !document.querySelector('.demo-board').innerText.includes('仮決定'));
      assert.deepEqual(problems, []);
    } finally {
      await close();
    }
  });

  it('shows no motion to a visitor who asked for none: the finished board, and a play button', async () => {
    for (const width of [1000, 360]) {
      const { page, problems, close } = await open('demo.html', 'light', width);
      try {
        const first = await state(page);
        assert.equal(first.status, 'done');
        assert.equal(first.played, first.total);
        assert.ok(first.cards > 0 && first.lines > 0);
        assert.deepEqual(await page.locator('.demo-bar button').allInnerTexts(), ['再生']);
        await wait(1200);
        assert.deepEqual(await state(page), first);
        assert.deepEqual(await page.evaluate(() => document.getAnimations().filter((animation) => animation.playState === 'running').length), 0);
        // Asked for, it plays.
        await page.getByRole('button', { name: '再生' }).click();
        await page.locator('.demo[data-status="playing"]').waitFor();
        assert.deepEqual(problems, []);
      } finally {
        await close();
      }
    }
  });
});
