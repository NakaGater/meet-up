// Takes the landing page's pictures (web/welcome-*.webp, web/welcome-og.png) from the built demo (dist/web/demo.html):
// the real board, driven by the demo's own controls, in both colour schemes. Run after `node scripts/build-web.mjs`:
//   node web/dev/lp-shots.mjs
// Nothing here is deployed; the pictures it writes are (scripts/build-web.mjs copies them).
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { launch, root, serve, site } from '../a11y/support.mjs';

const WIDTH = 800;
const HEIGHT = 500;
/** The caption the demo shows when the step a picture is taken at has been played. */
const AFTER = { open: '決まっていないことは「未決」として残ります。', action: 'アクションには、担当と期限が付きます。', tentative: 'AI は「仮決定」として提案するだけです。決定にできるのは人だけです。' };
const SHOTS = [
  { name: 'map', view: 'map', until: AFTER.open },
  { name: 'decide', view: 'focus', until: AFTER.tentative, top: true },
  { name: 'outline', view: 'outline', until: AFTER.action, open: '選択肢と根拠', reveal: '[data-id="i8"]' },
  { name: 'catchup', view: 'focus', until: AFTER.action, press: 'ここまでの要点' },
];

const server = await serve(site);
const browser = await launch();

/** Opens the demo, plays it until `until` is on the screen, and holds it there. */
async function stage(context, view, until) {
  const page = await context.newPage();
  await page.goto(`${server.origin}/demo.html?view=${view}`);
  await page.getByText(until, { exact: true }).waitFor({ timeout: 60000 });
  await page.getByRole('button', { name: '一時停止', exact: true }).click();
  await page.waitForTimeout(1200);
  return page;
}

/** A PNG as WebP (the browser encodes it: no other tool is needed). */
async function webp(page, png) {
  const data = await page.evaluate(async (source) => {
    const image = await createImageBitmap(await (await fetch(source)).blob());
    const canvas = new OffscreenCanvas(image.width, image.height);
    canvas.getContext('2d').drawImage(image, 0, 0);
    const blob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.86 });
    return [...new Uint8Array(await blob.arrayBuffer())];
  }, `data:image/png;base64,${png.toString('base64')}`);
  return Buffer.from(data);
}

for (const theme of (process.env.THEME ?? 'light,dark').split(',')) {
  // The board takes what the note leaves (30 %, at least 220 px) under the bar: the window is sized so that the board is WIDTH x HEIGHT.
  const context = await browser.newContext({ viewport: { width: Math.round(WIDTH / 0.7), height: HEIGHT + 60 }, deviceScaleFactor: 2, colorScheme: theme });
  for (const shot of SHOTS) {
    const page = await stage(context, shot.view, shot.until);
    const bar = await page.locator('.demo-bar').boundingBox();
    await page.setViewportSize({ width: Math.round(WIDTH / 0.7), height: Math.ceil(HEIGHT + bar.height) });
    if (shot.press) await page.getByRole('button', { name: shot.press }).first().click();
    // The story follows the newest card; a picture is about one thing, which it shows from its beginning.
    if (shot.top) await page.locator('.demo-board *').evaluateAll((elements) => elements.forEach((element) => element.scrollTo(0, 0)));
    if (shot.open) await page.locator('.demo-board summary', { hasText: shot.open }).first().click();
    if (shot.reveal) await page.locator(shot.reveal).first().evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(900);
    const png = await page.locator('.demo-board').screenshot();
    const file = path.join(root, 'web', `welcome-${shot.name}-${theme}.webp`);
    await writeFile(file, await webp(page, png));
    console.log(file);
    await page.close();
  }
  await context.close();
}

// The picture of a link preview (1200 x 630): the note and the board with the AI's tentative decision.
const context = await browser.newContext({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1, colorScheme: 'light' });
const page = await stage(context, 'focus', AFTER.tentative);
await page.locator('.demo-board *').evaluateAll((elements) => elements.forEach((element) => element.scrollTo(0, 0)));
await page.waitForTimeout(600);
await page.screenshot({ path: path.join(root, 'web/welcome-og.png') });
await browser.close();
await server.close();
