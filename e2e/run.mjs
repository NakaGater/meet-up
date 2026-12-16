// End-to-end runner (`npm run e2e`): builds the web bundle, starts the local runtime (e2e/server.ts: in-memory
// fakes, Notion simulator, offline summarizer) on a free port, runs e2e/suite.ts against it, stops the server
// by pid and exits non-zero when anything failed. `npm run e2e -- G1 V2` runs only the scenarios whose id starts
// with one of the arguments. The suite writes reports/e2e.json and the documentation screenshots.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverLog = path.join(root, 'reports/e2e-server.log');
mkdirSync(path.join(root, 'reports'), { recursive: true });

const build = spawnSync(process.execPath, [path.join(root, 'scripts/build-web.mjs')], {
  cwd: root,
  stdio: 'inherit',
  // Same-origin endpoints: the local server answers /config.json itself, but keep the build neutral anyway.
  env: { ...process.env, API_BASE_URL: '', WS_URL: '' },
});
if (build.status !== 0) process.exit(build.status ?? 1);

/** A port the operating system just handed out (nothing else listens on it right now). */
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

const port = await freePort();
const adminKey = `e2e-${randomBytes(24).toString('hex')}`;
writeFileSync(serverLog, '');
const logFd = openSync(serverLog, 'a');
const server = spawn(process.execPath, ['--import', 'tsx', path.join(root, 'e2e/server.ts')], {
  cwd: root,
  stdio: ['ignore', logFd, logFd],
  env: { ...process.env, PORT: String(port), ADMIN_KEY: adminKey, MS_PER_SECOND: process.env.MS_PER_SECOND ?? '200' },
});
closeSync(logFd);
let serverExited = false;
server.once('exit', () => (serverExited = true));

/** Stops the server we started, by its pid (TERM first, KILL when it does not go). */
async function stopServer() {
  if (serverExited) return;
  const gone = new Promise((resolve) => server.once('exit', resolve));
  process.kill(server.pid, 'SIGTERM');
  const timer = setTimeout(() => !serverExited && process.kill(server.pid, 'SIGKILL'), 5000);
  await gone;
  clearTimeout(timer);
}

async function waitUntilReady() {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (serverExited) throw new Error(`the E2E server exited before it was ready:\n${readFileSync(serverLog, 'utf8')}`);
    if (readFileSync(serverLog, 'utf8').includes('e2e-server-ready')) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`the E2E server was not ready after 30 s:\n${readFileSync(serverLog, 'utf8')}`);
}

let code = 1;
try {
  await waitUntilReady();
  const baseUrl = `http://127.0.0.1:${port}`;
  console.log(`E2E server pid ${server.pid} on ${baseUrl}`);
  const suite = spawn(process.execPath, ['--import', 'tsx', path.join(root, 'e2e/suite.ts'), ...process.argv.slice(2)], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, E2E_BASE_URL: baseUrl, E2E_ADMIN_KEY: adminKey, E2E_SERVER_LOG: serverLog },
  });
  code = await new Promise((resolve) => suite.once('exit', (status) => resolve(status ?? 1)));
} catch (error) {
  console.error(String(error instanceof Error ? error.stack : error));
} finally {
  await stopServer();
}
process.exit(code);
