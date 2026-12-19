// Gherkin runner (`npm run bdd`): the executable end-to-end tests. Like e2e/run.mjs it builds the web bundle and
// starts the local runtime (shared start-up code: e2e/stack.mjs), then runs Cucumber (features/**/*.feature, step
// definitions in features/steps) against it and stops the server by pid.
//
//   npm run bdd                          every scenario
//   npm run bdd -- --tags "@N1"          by tag (the old e2e id, an area, a spec id: "@board and not @slow")
//   npm run bdd -- --name "Slack"        by scenario name (regular expression)
//   npm run bdd -- features/notion       by file or directory
//   npm run bdd:check                    dry run (no server, no browser): fails on undefined, ambiguous or unused steps
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { buildWeb, root, startStack } from '../e2e/stack.mjs';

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
    E2E_SERVER_LOG: path.join(root, 'reports/e2e-server.log'),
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
  console.log(`E2E server pid ${stack.pid} on ${stack.baseUrl}`);
  code = await run(args, { E2E_BASE_URL: stack.baseUrl, E2E_ADMIN_KEY: stack.adminKey, E2E_SERVER_LOG: stack.serverLog });
} catch (error) {
  console.error(String(error instanceof Error ? error.stack : error));
} finally {
  await stack?.stop();
}
process.exit(code);
