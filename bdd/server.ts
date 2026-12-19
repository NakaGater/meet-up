/**
 * The server the Gherkin scenarios run against: the local runtime of src/local/server.ts (in-memory fakes,
 * Notion simulator, offline DemoSummarizer) with fast pacing, started as its own process so that the
 * runner can stop it by pid. Environment:
 *   PORT           port to listen on (the runner passes a free one)
 *   ADMIN_KEY      admin bearer key (>= 32 characters)
 *   MS_PER_SECOND  real milliseconds per scheduled "second" (tick interval; default 200)
 * Logs go to stdout as JSON lines (the runner stores them for the scenarios).
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { jsonLogger } from '../src/adapters/system.js';
import { defaultConfig } from '../src/app/config.js';
import { startLocalServer } from '../src/local/server.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const env = process.env;

const server = await startLocalServer({
  port: Number(env.PORT || 0),
  webRoot: path.join(root, 'dist/web'),
  msPerSecond: Number(env.MS_PER_SECOND || 200),
  log: jsonLogger((line) => console.log(line)),
  config: {
    adminKey: env.ADMIN_KEY as string,
    pollIntervalSeconds: 1,
    summarize: { minChars: 1, maxWaitSeconds: 0 },
    // Once the recording stopped, the meeting ends with the first poll that finds no new transcript.
    // A huddle without notes has no transcript to settle on: it ends once the grace period after its end is over.
    lifecycle: { ...defaultConfig().lifecycle, settleSeconds: 0, endGraceSeconds: 3 },
    // Real seconds (the clock is not scaled): a poll chain silent for 1 + 1 s counts as dead.
    chainStaleSeconds: 1,
    tickLeaseSeconds: 1,
  },
});
console.log(JSON.stringify({ level: 'info', message: 'local-server-ready', url: server.url }));

const stop = (): void => {
  void server.close().then(() => process.exit(0));
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
