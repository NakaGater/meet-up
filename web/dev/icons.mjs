// Renders the icons from web/logo.svg and web/favicon.svg with headless Chromium:
//   node web/dev/icons.mjs
// web/icon-192.png, icon-512.png, logo-1024.png (store listings) and apple-touch-icon.png are logo.svg (opaque);
// web/favicon.ico is favicon.svg at 32 px (an .ico may hold a PNG as it is, so no other tool is needed).
// Every wait has a limit and it exits non-zero when a file could not be written. Run it again after either SVG changes.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { launch, root } from '../a11y/support.mjs';

const RUN_MS = 60_000;
setTimeout(() => {
  console.error(`icons: not finished after ${RUN_MS / 1000} s`);
  process.exit(1);
}, RUN_MS).unref();

const web = path.join(root, 'web');

/** `name` of web/ as a PNG `size` pixels square; what the SVG leaves empty stays transparent. */
async function render(browser, name, size) {
  const svg = await readFile(path.join(web, name));
  const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
  page.setDefaultTimeout(15_000);
  await page.setContent(`<body style="margin:0"><img width="${size}" height="${size}" src="data:image/svg+xml;base64,${svg.toString('base64')}">`);
  await page.locator('img').evaluate((image) => image.decode());
  const png = await page.screenshot({ omitBackground: true });
  await page.close();
  return png;
}

/** An .ico of one picture: the 6-byte header, one 16-byte directory entry, the PNG. */
function ico(png, size) {
  const head = Buffer.alloc(22);
  head.writeUInt16LE(1, 2); // an icon
  head.writeUInt16LE(1, 4); // of one picture
  head.writeUInt8(size, 6);
  head.writeUInt8(size, 7);
  head.writeUInt16LE(1, 10); // colour planes
  head.writeUInt16LE(32, 12); // bits per pixel
  head.writeUInt32LE(png.length, 14);
  head.writeUInt32LE(head.length, 18);
  return Buffer.concat([head, png]);
}

let browser;
try {
  browser = await launch();
  for (const [file, size] of [['icon-192.png', 192], ['icon-512.png', 512], ['apple-touch-icon.png', 180], ['logo-1024.png', 1024]]) {
    await writeFile(path.join(web, file), await render(browser, 'logo.svg', size));
    console.log(file);
  }
  await writeFile(path.join(web, 'favicon.ico'), ico(await render(browser, 'favicon.svg', 32), 32));
  console.log('favicon.ico');
} catch (error) {
  console.error(`icons: ${error.message}`);
  process.exitCode = 1;
} finally {
  await browser?.close();
}
