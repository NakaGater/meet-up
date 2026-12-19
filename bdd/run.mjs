// Runner of the Gherkin scenarios (`npm run bdd`, also `npm run e2e`): builds the web bundle, starts the local runtime
// (bdd/server.ts: the product's app layer, router and screens on in-memory fakes, a Notion and a Slack simulator and an
// offline summarizer) as its own process on a free port, runs Cucumber (features/**/*.feature, step definitions in
// features/steps) against it, and stops the server by pid.
//
//   npm run bdd                          every scenario
//   npm run bdd -- --tags "@N1"          by tag (a scenario id, an area, a spec id: "@board and not @slow")
//   npm run bdd -- --name "Slack"        by scenario name (regular expression)
//   npm run bdd -- features/notion       by file or directory
//   npm run bdd:check                    dry run (no server, no browser): fails on undefined, ambiguous or unused steps
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Builds the web bundle the server serves (exits the process when the build fails). */
function buildWeb() {
  const build = spawnSync(process.execPath, [path.join(root, 'scripts/build-web.mjs')], {
    cwd: root,
    stdio: 'inherit',
    // Same-origin endpoints: the local server answers /config.json itself, but keep the build neutral anyway.
    env: { ...process.env, API_BASE_URL: '', WS_URL: '' },
  });
  if (build.status !== 0) process.exit(build.status ?? 1);
}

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

/**
 * Starts the local server (the log goes to `logFile`) and resolves once it is ready:
 * `{ baseUrl, adminKey, serverLog, pid, stop() }`. `stop()` ends the server we started, by its pid.
 */
async function startStack({ logFile = 'reports/bdd-server.log' } = {}) {
  const serverLog = path.join(root, logFile);
  mkdirSync(path.dirname(serverLog), { recursive: true });
  const port = await freePort();
  const adminKey = `bdd-${randomBytes(24).toString('hex')}`;
  writeFileSync(serverLog, '');
  const logFd = openSync(serverLog, 'a');
  const server = spawn(process.execPath, ['--import', 'tsx', path.join(root, 'bdd/server.ts')], {
    cwd: root,
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env, PORT: String(port), ADMIN_KEY: adminKey, MS_PER_SECOND: process.env.MS_PER_SECOND ?? '200' },
  });
  closeSync(logFd);
  let serverExited = false;
  server.once('exit', () => (serverExited = true));

  /** Stops the server we started, by its pid (TERM first, KILL when it does not go). */
  async function stop() {
    if (serverExited) return;
    const gone = new Promise((resolve) => server.once('exit', resolve));
    process.kill(server.pid, 'SIGTERM');
    const timer = setTimeout(() => !serverExited && process.kill(server.pid, 'SIGKILL'), 5000);
    await gone;
    clearTimeout(timer);
  }

  try {
    const deadline = Date.now() + 30_000;
    for (;;) {
      if (serverExited) throw new Error(`the local server exited before it was ready:\n${readFileSync(serverLog, 'utf8')}`);
      if (readFileSync(serverLog, 'utf8').includes('local-server-ready')) break;
      if (Date.now() > deadline) throw new Error(`the local server was not ready after 30 s:\n${readFileSync(serverLog, 'utf8')}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } catch (error) {
    await stop();
    throw error;
  }
  return { baseUrl: `http://127.0.0.1:${port}`, adminKey, serverLog, pid: server.pid, stop };
}

const args = process.argv.slice(2);
const check = args[0] === '--check';
const cucumber = path.join(root, 'node_modules/@cucumber/cucumber/bin/cucumber.js');
const run = (extra, env) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', cucumber, ...extra], { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } });
    child.once('exit', (status) => resolve(status ?? 1));
  });

mkdirSync(path.join(root, 'reports'), { recursive: true });

if (check) {
  // No system under test is needed to read the steps: the World only wants its coordinates to be set.
  const usage = path.join(root, 'reports/bdd-usage.json');
  rmSync(usage, { force: true });
  const code = await run(['--dry-run', '--strict', '--format', `usage-json:${usage}`, '--format', 'summary', ...args.slice(1)], {
    E2E_BASE_URL: 'http://127.0.0.1:0',
    E2E_ADMIN_KEY: 'dry-run',
    E2E_SERVER_LOG: path.join(root, 'reports/bdd-server.log'),
  });
  if (code !== 0) process.exit(code);
  // `--dry-run` flags undefined and ambiguous steps; steps that no scenario uses are found in the usage report.
  const entries = existsSync(usage) ? JSON.parse(readFileSync(usage, 'utf8')) : [];
  const unused = entries.filter((entry) => !entry.matches || entry.matches.length === 0).map((entry) => `${entry.patternType === 'CucumberExpression' ? '' : '/'}${entry.pattern}`);
  if (unused.length > 0) {
    console.error(`\n${unused.length} step definition(s) are used by no scenario:\n  ${unused.join('\n  ')}`);
    process.exit(1);
  }
  console.log(`\nbdd:check passed: ${entries.length} step definitions, every one used; no undefined or ambiguous step.`);
  process.exit(0);
}

buildWeb();
let code = 1;
let stack;
try {
  stack = await startStack({ logFile: 'reports/bdd-server.log' });
  console.log(`Local server pid ${stack.pid} on ${stack.baseUrl}`);
  code = await run(args, { E2E_BASE_URL: stack.baseUrl, E2E_ADMIN_KEY: stack.adminKey, E2E_SERVER_LOG: stack.serverLog });
} catch (error) {
  console.error(String(error instanceof Error ? error.stack : error));
} finally {
  await stack?.stop();
}
process.exit(code);
