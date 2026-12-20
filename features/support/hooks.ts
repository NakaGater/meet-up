/**
 * Lifecycle: one Chromium for the whole run, one `Env` per scenario (its own browser contexts), and the same
 * strictness as the old runner: a scenario fails on any console error, uncaught exception, JavaScript dialog or
 * server-side error it provoked, unless it declared the console errors as expected with a tag.
 */
import { After, AfterAll, Before, BeforeAll, Status, setDefaultTimeout, setWorldConstructor } from '@cucumber/cucumber';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChromium, type Browser } from './harness.js';
import { Env } from './app.js';
import { MeetUpWorld } from './world.js';

setWorldConstructor(MeetUpWorld);
// The old runner allowed a scenario 90 s; the longest ones (the end of a meeting, a Notion rewrite) need most of it.
setDefaultTimeout(90_000);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** Console errors that a scenario provokes on purpose; named by a tag on the scenario (see the quality page). */
export const EXPECTED_CONSOLE_ERRORS: Record<string, RegExp> = {
  '@expects-refusals': /status of (401|403|404)/,
  '@expects-not-found-or-unauthorized': /status of (401|404)/,
  '@expects-refusals-and-conflict': /status of (401|403|404|409)/,
  '@expects-conflict': /status of 409/,
  '@expects-throttling': /status of (429|503)/,
  '@expects-invalid-input': /status of 400/,
  '@expects-frame-refusal': /frame-ancestors|Refused to (frame|display)|X-Frame-Options/i,
};

let browser: Browser | undefined;

BeforeAll(async () => {
  browser = await launchChromium();
});

AfterAll(async () => {
  await browser?.close();
});

Before(async function (this: MeetUpWorld, scenario) {
  this.env = new Env(browser as Browser);
  for (const tag of scenario.pickle.tags) {
    const expected = EXPECTED_CONSOLE_ERRORS[tag.name];
    if (expected) this.env.allowConsole(expected);
  }
});

After(async function (this: MeetUpWorld, scenario) {
  const problems = this.env.problemsSoFar();
  const failed = scenario.result?.status === Status.FAILED;
  if (failed) {
    const id = scenario.pickle.tags.map((tag) => tag.name.slice(1)).find((name) => /^[A-Z]\d+[a-z]?$/.test(name)) ?? 'scenario';
    await this.env.screenshotFailures(path.join(root, 'reports/bdd'), id, (dir) => mkdirSync(dir, { recursive: true }), (line) => this.log(line.trim()));
    if (problems.length > 0) this.log(`also recorded:\n  ${problems.join('\n  ')}`);
  }
  for (const cleanup of this.cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  await this.env.close();
  if (!failed && problems.length > 0) throw new Error(`unexpected problems during the scenario:\n  ${problems.join('\n  ')}`);
});
