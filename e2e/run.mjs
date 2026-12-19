// End-to-end runner (`npm run e2e`): builds the web bundle, starts the local runtime (e2e/server.ts: in-memory
// fakes, Notion simulator, offline summarizer) on a free port, runs e2e/suite.ts against it, stops the server
// by pid and exits non-zero when anything failed. `npm run e2e -- G1 V2` runs only the scenarios whose id starts
// with one of the arguments. The suite writes reports/e2e.json and the documentation screenshots.
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { buildWeb, root, startStack } from './stack.mjs';

mkdirSync(path.join(root, 'reports'), { recursive: true });
buildWeb();

let code = 1;
let stack;
try {
  stack = await startStack();
  console.log(`E2E server pid ${stack.pid} on ${stack.baseUrl}`);
  const suite = spawn(process.execPath, ['--import', 'tsx', path.join(root, 'e2e/suite.ts'), ...process.argv.slice(2)], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, E2E_BASE_URL: stack.baseUrl, E2E_ADMIN_KEY: stack.adminKey, E2E_SERVER_LOG: stack.serverLog },
  });
  code = await new Promise((resolve) => suite.once('exit', (status) => resolve(status ?? 1)));
} catch (error) {
  console.error(String(error instanceof Error ? error.stack : error));
} finally {
  await stack?.stop();
}
process.exit(code);
