// Builds the dev fixture harness into dist/web-dev (open dist/web-dev/index.html; nothing here is deployed).
import { cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const out = path.join(root, 'dist/web-dev');
await rm(out, { recursive: true, force: true });
await mkdir(path.join(out, 'assets'), { recursive: true });
await build({
  entryPoints: [path.join(root, 'web/dev/main.tsx')],
  outfile: path.join(out, 'assets/app.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  sourcemap: 'inline',
  jsx: 'automatic',
  jsxImportSource: 'preact',
  logLevel: 'warning',
});
await cp(path.join(root, 'web/index.html'), path.join(out, 'index.html'));
await cp(path.join(root, 'web/styles.css'), path.join(out, 'styles.css'));
console.log('dist/web-dev ready');
