// Build the unpacked extension into extension/dist:  node extension/build.mjs
import { build } from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, 'dist');

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
await build({
  entryPoints: ['content', 'background', 'options'].map((name) => join(here, 'src', `${name}.ts`)),
  outdir: dist,
  bundle: true,
  format: 'iife',
  target: 'chrome120',
  legalComments: 'none',
  logLevel: 'info',
});
for (const file of ['manifest.json', 'options.html', 'panel.css']) await cp(join(here, file), join(dist, file));
console.log(`extension built -> ${dist}`);
