// End-to-end suite entry (`npm run e2e`): builds the web board, then runs e2e/suite.ts under tsx.
// The suite starts the local runtime in-process and drives real Chromium through Playwright.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function run(args, env = process.env) {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit', env });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

// Same-origin endpoints: the local server answers /config.json itself, but keep the build neutral anyway.
run([path.join(root, 'scripts/build-web.mjs')], { ...process.env, API_BASE_URL: '', WS_URL: '' });
run([path.join(root, 'node_modules/tsx/dist/cli.mjs'), path.join(root, 'e2e/suite.ts'), ...process.argv.slice(2)]);
