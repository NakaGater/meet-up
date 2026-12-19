// The local system under test, shared by the two runners (`npm run e2e`: e2e/run.mjs, `npm run bdd`: bdd/run.mjs):
// builds the web bundle, starts the local runtime (e2e/server.ts: in-memory fakes, Notion simulator, offline
// summarizer) as its own process on a free port, waits until it is ready and stops it by pid.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Builds the web bundle the server serves (exits the process when the build fails). */
export function buildWeb() {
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
 * Starts the E2E server (the log goes to `reports/e2e-server.log`, or `logFile`) and resolves once it is ready:
 * `{ baseUrl, adminKey, serverLog, pid, stop() }`. `stop()` ends the server we started, by its pid.
 */
export async function startStack({ logFile = 'reports/e2e-server.log' } = {}) {
  const serverLog = path.join(root, logFile);
  mkdirSync(path.dirname(serverLog), { recursive: true });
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
      if (serverExited) throw new Error(`the E2E server exited before it was ready:\n${readFileSync(serverLog, 'utf8')}`);
      if (readFileSync(serverLog, 'utf8').includes('e2e-server-ready')) break;
      if (Date.now() > deadline) throw new Error(`the E2E server was not ready after 30 s:\n${readFileSync(serverLog, 'utf8')}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } catch (error) {
    await stop();
    throw error;
  }
  return { baseUrl: `http://127.0.0.1:${port}`, adminKey, serverLog, pid: server.pid, stop };
}
