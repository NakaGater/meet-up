// Automated accessibility checks of every story of the design system, in both themes (WCAG 2.2 AA).
// axe-core runs inside real headless Chromium against the built Storybook (dist/storybook), so colour contrast is evaluated
// from the real rendering (jsdom cannot do that) and target sizes from the real layout.
// Run with `npm run a11y` (it builds the Storybook first).
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { axeSource, launch, openStory, serve, stories, THEMES } from './support.mjs';

/** What is checked: WCAG 2.0 / 2.1 / 2.2 level A and AA, plus axe's best practices. */
export const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];
/**
 * The page-level rules that are about a whole page, not a component: a story is a fragment in an isolated frame, so it has no
 * landmarks, no h1 and no skip link of its own (the product's pages have them, and the e2e checks them). Nothing else is switched off.
 */
export const PAGE_LEVEL_RULES = ['region', 'landmark-one-main', 'page-has-heading-one', 'bypass'];

const describeNode = (node) => `${node.target.join(' ')}\n      ${node.failureSummary?.replaceAll('\n', '\n      ')}\n      ${node.html.slice(0, 160)}`;

let server;
let browser;
let axe;
const all = stories();
/** Rules axe really evaluated (passes or violations) per rule, over the whole sweep: proves contrast and target size were not skipped. */
const evaluated = new Map();
const ran = new Set();

before(async () => {
  server = await serve();
  browser = await launch();
  axe = axeSource();
});
after(async () => {
  await browser?.close();
  await server?.close();
});

describe('axe-core on every story, light and dark', () => {
  for (const story of all) {
    for (const theme of THEMES) {
      it(`${story.title} / ${story.name} [${theme}]`, async () => {
        const opened = await openStory(browser, server.origin, story.id, theme);
        try {
          // Colours are measured at rest, not on the way in (a dialog fades in): every animation that ends is awaited.
          await opened.page.evaluate(() => Promise.all(document.getAnimations().filter((animation) => Number.isFinite(animation.effect?.getComputedTiming().endTime)).map((animation) => animation.finished.catch(() => undefined))));
          await opened.page.evaluate(axe);
          const results = await opened.page.evaluate(
            async ({ tags, off }) => {
              const found = await window.axe.run(document, { runOnly: { type: 'tag', values: tags }, rules: Object.fromEntries(off.map((id) => [id, { enabled: false }])), resultTypes: ['violations', 'passes', 'incomplete'] });
              // Which undecided nodes are in a low-confidence card (its hatched background is a gradient, which axe cannot measure).
              for (const rule of found.incomplete) for (const node of rule.nodes) node.hatched = Boolean(document.querySelector(node.target.join(' '))?.closest('[data-confidence="low"]'));
              return found;
            },
            { tags: TAGS, off: PAGE_LEVEL_RULES },
          );
          ran.add(`${story.id}:${theme}`);
          for (const rule of [...results.violations, ...results.passes]) evaluated.set(rule.id, (evaluated.get(rule.id) ?? 0) + rule.nodes.length);
          // A contrast check that could not decide ("incomplete") is not a pass: the colours must be knowable.
          // One exception, with its reason: the hatch of a low-confidence card is a 5 % gradient that axe reports as "cannot determine";
          // tokens.test.ts checks the worst case of that hatch (every text colour on the card with the hatch at full strength) instead.
          const undecided = results.incomplete.filter((rule) => rule.id === 'color-contrast').flatMap((rule) => rule.nodes.filter((node) => !(node.hatched && /background gradient/.test(node.any.map((check) => check.message).join(' ')))).map(describeNode));
          assert.deepEqual(opened.problems, [], 'the story logged errors');
          assert.deepEqual(undecided, [], 'colour contrast could not be decided for these nodes');
          assert.deepEqual(results.violations.map((rule) => `${rule.id}: ${rule.help}\n    ${rule.nodes.map(describeNode).join('\n    ')}`), []);
        } finally {
          await opened.close();
        }
      });
    }
  }

  it('ran every story in both themes (a story cannot opt out)', () => {
    assert.ok(all.length >= 25, `only ${all.length} stories found`);
    assert.deepEqual([...ran].sort(), all.flatMap((story) => THEMES.map((theme) => `${story.id}:${theme}`)).sort());
  });

  it('really evaluated colour contrast and target size (they were not skipped)', () => {
    assert.ok((evaluated.get('color-contrast') ?? 0) > 100, `colour contrast was evaluated on ${evaluated.get('color-contrast') ?? 0} nodes`);
    assert.ok((evaluated.get('target-size') ?? 0) > 20, `target size was evaluated on ${evaluated.get('target-size') ?? 0} nodes`);
    for (const rule of ['label', 'button-name', 'aria-valid-attr-value', 'aria-required-children', 'aria-allowed-attr', 'link-name', 'focus-order-semantics']) {
      assert.ok(evaluated.has(rule) || rule === 'focus-order-semantics', `${rule} was never evaluated`);
    }
  });

  it('would fail on a low-contrast page (the check itself is alive)', async () => {
    const page = await browser.newPage();
    await page.setContent('<main><p style="color:#bbbbbb;background:#ffffff">薄い文字です。読みにくい。</p></main>');
    await page.evaluate(axe);
    const results = await page.evaluate(() => window.axe.run(document, { runOnly: { type: 'rule', values: ['color-contrast'] } }));
    await page.close();
    assert.equal(results.violations.length, 1);
    assert.match(results.violations[0].nodes[0].failureSummary, /contrast of 1\.9/);
  });
});
