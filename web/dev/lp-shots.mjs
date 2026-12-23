// Takes the landing page's pictures (web/welcome-*.webp, web/welcome-og.png) and the still picture of the demo without
// scripts (web/welcome-board-*.png, Japanese only) from the built demo (dist/web/demo.html):
// the real board, driven by the demo's own controls, in both colour schemes. Run after `npm run build:web`:
//   node web/dev/lp-shots.mjs                 the Japanese pictures
//   node web/dev/lp-shots.mjs --lang en       the English ones (welcome-en-*), framed the same way
//   node web/dev/lp-shots.mjs --out <dir>     write somewhere else than web/ (to compare before replacing)
// It serves dist/web itself (no dev server), every wait has a limit, and it exits non-zero when a picture could not be taken.
// Nothing here is deployed; the pictures it writes are (scripts/build-web.mjs copies them).
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { launch, root, serve, site } from '../a11y/support.mjs';

const WIDTH = 800;
const HEIGHT = 500;
/** The still picture of demo.html: the board as large as this (with its scale: 1600 x 1125 pixels). */
const STILL = { width: 1280, height: 900, scale: 1.25 };
/** The limit of one wait; the story reaches its last pictured step in about half of it. */
const STEP_MS = 60_000;
/** The limit of the whole run. */
const RUN_MS = 480_000;

// What each language waits for and presses: the captions of web/src/demo/script(.en).ts and the words of web/src/i18n.
const WORDS = {
  ja: {
    locale: 'ja-JP',
    prefix: 'welcome-',
    pause: '一時停止',
    fit: '全体を表示',
    options: '選択肢と根拠',
    catchup: 'ここまでの要点',
    after: { open: '決まっていないことは「未決」として残ります。', action: 'アクションには、担当と期限が付きます。', tentative: 'AI は「仮決定」として提案するだけです。決定にできるのは人だけです。' },
  },
  en: {
    locale: 'en-US',
    prefix: 'welcome-en-',
    pause: 'Pause',
    options: 'Options and arguments',
    catchup: 'Catch up',
    after: { open: 'What isn’t settled yet stays on as an open question.', action: 'Action items come with an owner and a due date.', tentative: 'The AI only proposes it as tentative. Only a person can make it a decision.' },
  },
};

const { values } = parseArgs({ options: { lang: { type: 'string', default: 'ja' }, out: { type: 'string', default: path.join(root, 'web') } } });
const words = WORDS[values.lang];
if (!words) throw new Error(`--lang takes ${Object.keys(WORDS).join(' or ')}, not "${values.lang}"`);
const out = path.resolve(values.out);

const SHOTS = [
  { name: 'map', view: 'map', until: words.after.open },
  { name: 'decide', view: 'focus', until: words.after.tentative, top: true },
  { name: 'outline', view: 'outline', until: words.after.action, open: words.options, reveal: '[data-id="i8"]' },
  { name: 'catchup', view: 'focus', until: words.after.action, press: words.catchup },
];

/** `promise`, or a failure naming what was waited for (for the waits Playwright puts no limit on). */
function within(ms, what, promise) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`gave up after ${ms / 1000} s: ${what}`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** Opens the demo, plays it until `until` is on the screen, and holds it there. */
async function stage(context, origin, view, until) {
  const page = await context.newPage();
  const url = `${origin}/demo.html?view=${view}&lang=${values.lang}`;
  await page.goto(url);
  await page
    .getByText(until, { exact: true })
    .waitFor({ timeout: STEP_MS })
    .catch((error) => {
      throw new Error(`${url} never showed the caption "${until}" (the script or the wording changed?)\n${error.message}`);
    });
  await page.getByRole('button', { name: words.pause, exact: true }).click();
  await page.waitForTimeout(1200);
  return page;
}

/** A PNG as WebP (the browser encodes it: no other tool is needed). */
async function webp(page, png) {
  const data = await within(
    STEP_MS,
    'encoding a picture as WebP',
    page.evaluate(async (source) => {
      const image = await createImageBitmap(await (await fetch(source)).blob());
      const canvas = new OffscreenCanvas(image.width, image.height);
      canvas.getContext('2d').drawImage(image, 0, 0);
      const blob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.86 });
      return [...new Uint8Array(await blob.arrayBuffer())];
    }, `data:image/png;base64,${png.toString('base64')}`),
  );
  return Buffer.from(data);
}

async function newContext(browser, options) {
  const context = await browser.newContext({ locale: words.locale, ...options });
  context.setDefaultTimeout(STEP_MS);
  return context;
}

async function take(browser, origin) {
  await mkdir(out, { recursive: true });
  for (const theme of (process.env.THEME ?? 'light,dark').split(',')) {
    // The board takes what the note leaves (30 %, at least 220 px) under the bar: the window is sized so that the board is WIDTH x HEIGHT.
    const context = await newContext(browser, { viewport: { width: Math.round(WIDTH / 0.7), height: HEIGHT + 60 }, deviceScaleFactor: 2, colorScheme: theme });
    for (const shot of SHOTS) {
      const page = await stage(context, origin, shot.view, shot.until);
      const bar = await page.locator('.demo-bar').boundingBox();
      await page.setViewportSize({ width: Math.round(WIDTH / 0.7), height: Math.ceil(HEIGHT + bar.height) });
      if (shot.press) await page.getByRole('button', { name: shot.press }).first().click();
      // The story follows the newest card; a picture is about one thing, which it shows from its beginning.
      if (shot.top) await page.locator('.demo-board *').evaluateAll((elements) => elements.forEach((element) => element.scrollTo(0, 0)));
      if (shot.open) await page.locator('.demo-board summary', { hasText: shot.open }).first().click();
      if (shot.reveal) await page.locator(shot.reveal).first().evaluate((element) => element.scrollIntoView({ block: 'center' }));
      await page.waitForTimeout(900);
      const png = await page.locator('.demo-board').screenshot();
      const file = path.join(out, `${words.prefix}${shot.name}-${theme}.webp`);
      await writeFile(file, await webp(page, png));
      console.log(file);
      await page.close();
    }
    await context.close();
  }

  // What demo.html shows without scripts: the finished meeting on the map (a visitor who asked for reduced motion is shown it at once).
  if (values.lang === 'ja') {
    for (const theme of (process.env.THEME ?? 'light,dark').split(',')) {
      const context = await newContext(browser, { viewport: { width: Math.round(STILL.width / 0.7), height: STILL.height + 60 }, deviceScaleFactor: STILL.scale, colorScheme: theme, reducedMotion: 'reduce' });
      const page = await context.newPage();
      await page.goto(`${origin}/demo.html?view=map&lang=ja`);
      await page.locator('.demo-board .card').first().waitFor();
      const bar = await page.locator('.demo-bar').boundingBox();
      await page.setViewportSize({ width: Math.round(STILL.width / 0.7), height: Math.ceil(STILL.height + bar.height) });
      // The whole meeting, not only the card the story ended on.
      await page.getByRole('button', { name: words.fit, exact: true }).click();
      await page.waitForTimeout(1500);
      const file = path.join(out, `welcome-board-${theme}.png`);
      // (Cut to the size itself: 70 % of a whole-numbered window is a fraction of a pixel off.)
      const board = await page.locator('.demo-board').boundingBox();
      await page.screenshot({ path: file, clip: { x: board.x, y: board.y, width: STILL.width, height: STILL.height } });
      console.log(file);
      await context.close();
    }
  }

  // The picture of a link preview (1200 x 630): the note and the board with the AI's tentative decision.
  const context = await newContext(browser, { viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1, colorScheme: 'light' });
  const page = await stage(context, origin, 'focus', words.after.tentative);
  await page.locator('.demo-board *').evaluateAll((elements) => elements.forEach((element) => element.scrollTo(0, 0)));
  await page.waitForTimeout(600);
  const file = path.join(out, `${words.prefix}og.png`);
  await page.screenshot({ path: file });
  console.log(file);
  await context.close();
}

// Whatever still hangs (a browser that does not start or close) ends the process here.
setTimeout(() => {
  console.error(`lp-shots: not finished after ${RUN_MS / 1000} s`);
  process.exit(1);
}, RUN_MS).unref();

const server = await serve(site);
let browser;
try {
  browser = await within(STEP_MS, 'starting the browser', launch());
  await take(browser, server.origin);
} catch (error) {
  console.error(`lp-shots: ${error.message}`);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await server.close();
}
