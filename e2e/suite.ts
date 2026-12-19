/**
 * End-to-end acceptance suite for the v2 product (discussion map). It runs against the local runtime that
 * e2e/run.mjs started (production router, app and WebSocket lifecycle + in-memory stores + Notion simulator +
 * rule-based summarizer) and drives the real web board in Chromium.
 *
 *   npm run e2e              all scenarios
 *   npm run e2e -- G1 V2     only the scenarios whose id starts with G1 or V2
 *
 *   G1 auto-start   G2 realtime   G3 sharing   G4 editing   G5 meeting end   G6 resilience   G7 limits
 *   V1 map   V2 decision flow   V3 replay   V4 presence   V5 summary + catch-up   V6 keys + deletion   V7 keyboard + a11y
 *   V8 map add   V9 focus add + edit hint   V10 reopen a decision   V11 transcript follows the meeting
 *   H1 Slack huddle live   H2 huddle ends   H3 late / no notes   H4 delivered twice
 *   N1 results written to the Notion page   N2 board embedded in the Notion page (framing allowed / refused)
 *   O1 public Notion connection (OAuth install in the browser, events routed to the org of their workspace)
 *   A1 account screen (sign in, register a page, remove it, sign out)
 *   A2 usage limit (the sixth meeting of a free account: board with the AI stopped, notice on the board and the account screen)
 *   A3 a team (invite link, joining, handing a page over, leaving, the scheduled deletion of the account)
 *   S1 documentation screenshots
 *
 * Scenarios are independent: each records its own simulated meeting and gets its own browser contexts. A scenario
 * fails on any console error, uncaught exception, JavaScript dialog or server-side error it provoked, unless it
 * declared the console error as expected. The result is written to reports/e2e.json.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { account } from './account.js';
import { goals } from './goals.js';
import { notion } from './notion.js';
import { oauth } from './oauth.js';
import { shots } from './shots.js';
import { slack } from './slack.js';
import { v2 } from './v2.js';
import { launchChromium } from './harness.js';
import { Env, type Scenario } from './world.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAILURES = path.join(root, 'reports/e2e');
const SCENARIO_TIMEOUT_MS = 90_000;

const SCENARIOS: Scenario[] = [...goals, ...v2, ...slack, ...notion, ...oauth, ...account, ...shots];

const wanted = process.argv.slice(2).map((arg) => arg.toUpperCase());
const selected = SCENARIOS.filter((scenario) => wanted.length === 0 || wanted.some((prefix) => scenario.id.toUpperCase().startsWith(prefix)));
if (selected.length === 0) {
  console.error(`no scenario matches ${wanted.join(' ')}; known: ${SCENARIOS.map((scenario) => scenario.id).join(' ')}`);
  process.exit(2);
}

interface Result {
  id: string;
  name: string;
  status: 'passed' | 'failed' | 'skipped';
  durationMs: number;
  error?: string;
}

const results: Result[] = [];
const started = Date.now();
const browser = await launchChromium();

for (const scenario of selected) {
  const env = new Env(browser);
  const begun = Date.now();
  let failure: unknown;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      scenario.run(env),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`scenario took longer than ${SCENARIO_TIMEOUT_MS / 1000} s`)), SCENARIO_TIMEOUT_MS);
      }),
    ]);
    const problems = env.problemsSoFar();
    if (problems.length > 0) throw new Error(`unexpected problems during the scenario:\n  ${problems.join('\n  ')}`);
  } catch (error) {
    failure = error;
    // The cause first; what else went wrong in the browser or the server usually explains it.
    const problems = env.problemsSoFar();
    if (problems.length > 0 && !String(error).includes('unexpected problems')) failure = new Error(`${String(error instanceof Error ? error.message : error)}\n  also recorded:\n  ${problems.join('\n  ')}`, { cause: error });
  } finally {
    clearTimeout(timer);
  }
  const durationMs = Date.now() - begun;
  if (failure === undefined) {
    console.log(`PASS  ${scenario.id}  ${scenario.title}  (${durationMs} ms)`);
    results.push({ id: scenario.id, name: scenario.title, status: 'passed', durationMs });
  } else {
    const message = failure instanceof Error ? failure.message : String(failure);
    console.log(`FAIL  ${scenario.id}  ${scenario.title}\n${message.replace(/^/gm, '      ')}`);
    await env.screenshotFailures(FAILURES, scenario.id, (dir) => mkdirSync(dir, { recursive: true }), console.log);
    results.push({ id: scenario.id, name: scenario.title, status: 'failed', durationMs, error: message });
  }
  await env.close();
}

await browser.close();
const count = (status: Result['status']): number => results.filter((result) => result.status === status).length;
const totals = { total: results.length, passed: count('passed'), failed: count('failed'), skipped: count('skipped'), durationMs: Date.now() - started };
mkdirSync(path.join(root, 'reports'), { recursive: true });
writeFileSync(
  path.join(root, 'reports/e2e.json'),
  `${JSON.stringify({ ...totals, finishedAt: new Date().toISOString(), totals, scenarios: results }, null, 2)}\n`,
);
const failed = results.filter((result) => result.status === 'failed').map((result) => result.id);
console.log(`\nE2E: ${totals.passed} passed, ${totals.failed} failed, ${totals.skipped} skipped in ${(totals.durationMs / 1000).toFixed(1)} s${failed.length > 0 ? `  FAILED: ${failed.join(' ')}` : ''}`);
process.exit(totals.failed === 0 ? 0 : 1);
