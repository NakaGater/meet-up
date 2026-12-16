// Stryker disable all: CLI entry point. It only reads flags/environment, wires `startLocalServer` and prints
// usage text; the server, the simulator endpoints and the summarizer it wires are tested on their own, and the
// whole runtime is exercised by the E2E suite (e2e/).
/**
 * `npm run dev`            local server on 127.0.0.1:PORT (default 8787) with the Notion simulator
 * `npm run dev -- --demo`  additionally plays the scripted demo meeting (DEMO_SCRIPT) through the simulator
 *
 * Environment:
 *   PORT                 port to listen on (default 8787)
 *   ADMIN_KEY            bearer key of the admin API, at least 32 characters (default: a random key per run, printed once)
 *   WEB_ROOT             directory of the built web board (default dist/web, built when missing)
 *   DEMO_LINE_MS         pause between the lines of the demo meeting (default 2500)
 *   ANTHROPIC_API_KEY    use Claude (Anthropic API) instead of the offline rule-based summarizer
 *   LLM_PROVIDER=bedrock use Claude on Amazon Bedrock instead (needs AWS credentials)
 *   LLM_MODEL, LLM_TOOL_CHOICE, LLM_FINAL_MODEL   as in production (see src/adapters/claude.ts)
 *   NOTION_TOKEN         use the real Notion API instead of the simulator
 *   NODE_ENV=production  turns the /dev/* endpoints off
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClaudeSummarizer } from '../adapters/claude.js';
import { HttpNotionGateway } from '../adapters/notion-http.js';
import { jsonLogger } from '../adapters/system.js';
import { defaultConfig, MIN_ADMIN_KEY_LENGTH } from '../app/config.js';
import type { AppConfig } from '../app/config.js';
import type { NotionGateway, Summarizer } from '../core/ports.js';
import { DEMO_SCRIPT } from './demo-script.js';
import { startLocalServer } from './server.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const env = process.env;
const webRoot = env.WEB_ROOT ? path.resolve(env.WEB_ROOT) : path.join(root, 'dist/web');
const demo = process.argv.includes('--demo');
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

if (env.ADMIN_KEY && env.ADMIN_KEY.length < MIN_ADMIN_KEY_LENGTH) {
  console.error(`ADMIN_KEY must have at least ${MIN_ADMIN_KEY_LENGTH} characters (unset it to get a random key per run).`);
  process.exit(1);
}

if (!existsSync(path.join(webRoot, 'index.html'))) {
  console.log(`${webRoot} has no index.html - building the web board...`);
  const built = spawnSync(process.execPath, [path.join(root, 'scripts/build-web.mjs')], {
    stdio: 'inherit',
    env: { ...env, API_BASE_URL: '', WS_URL: '' },
  });
  if (built.status !== 0) process.exit(built.status ?? 1);
}

const useClaude = Boolean(env.ANTHROPIC_API_KEY) || env.LLM_PROVIDER === 'bedrock';
const summarizer: Summarizer | undefined = useClaude
  ? createClaudeSummarizer({ ...env, LLM_PROVIDER: env.LLM_PROVIDER || 'anthropic' })
  : undefined;
const notion: NotionGateway | undefined = env.NOTION_TOKEN
  ? new HttpNotionGateway({ token: env.NOTION_TOKEN, fetch, sleep })
  : undefined;

const port = Number(env.PORT || 8787);
// Offline everything is instant and free, so the board follows the transcript closely;
// with the real services keep the production pacing (Notion rate limits, LLM cost).
const pacing: Partial<AppConfig> =
  useClaude || notion
    ? {}
    : {
        pollIntervalSeconds: 2,
        summarize: { minChars: 1, maxWaitSeconds: 0 },
        lifecycle: { ...defaultConfig().lifecycle, settleSeconds: 4 },
      };
const base = `http://localhost:${port}`;

const server = await startLocalServer({
  port,
  webRoot,
  summarizer,
  notion,
  log: jsonLogger((line) => console.log(line)),
  config: { publicBaseUrl: base, ...(env.ADMIN_KEY ? { adminKey: env.ADMIN_KEY } : {}), ...pacing },
});

async function dev(method: string, pathname: string, body?: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${server.url}${pathname}`, { method, body: body === undefined ? undefined : JSON.stringify(body) });
  return (await response.json()) as Record<string, unknown>;
}

// The one place the admin key is shown (SEC-7); it is never logged.
console.log(`
meet-up local server: ${base}   (loopback only)
  summarizer: ${useClaude ? 'Claude' : 'offline rule-based demo summarizer'}
  Notion:     ${notion ? 'real API (NOTION_TOKEN); the /dev simulator endpoints are not connected' : 'simulator (/dev/*)'}
  admin key:  ${server.adminKey}${env.ADMIN_KEY ? '' : '   (random for this run)'}

Try it (each command prints JSON; copy pageId/blockId from the first one):
  curl -s -X POST ${base}/dev/meetings -d '{"title":"週次定例"}'
  curl -s -X POST ${base}/dev/webhook -d '{"pageId":"<pageId>"}'          # arms the handshake as admin, then a signed Notion webhook -> meeting detected
  curl -s ${base}/dev/state                                               # the board link posted to the Notion page
  curl -s -X POST ${base}/dev/transcript -d '{"blockId":"<blockId>","speaker":"田中","text":"次の議題は、リリース時期です。"}'
  curl -s -X POST ${base}/dev/transcript/edit -d '{"blockId":"<blockId>","sourceId":"<sourceId>","text":"..."}'
  curl -s -X POST ${base}/dev/end -d '{"blockId":"<blockId>"}'
  curl -s -X POST ${base}/dev/disconnect                                   # drop all WebSockets (reconnect test)
  curl -s -X POST ${base}/dev/chain/kill -d '{"meetingId":"<meetingId>"}'  # lose the meeting's queued tick (its polling stops)
  curl -s -X POST ${base}/dev/sweep                                        # the periodic sweep: detects missed meetings, repairs dead tick chains
  curl -s -X POST ${base}/api/meetings -H 'authorization: Bearer <admin key>' -d '{"title":"手動の会議"}'   # push-source meeting
`);

if (demo && notion) {
  console.log('--demo drives the Notion simulator; unset NOTION_TOKEN to use it.');
} else if (demo) {
  const lineDelayMs = Number(env.DEMO_LINE_MS || 2500);
  const { pageId, blockId } = await dev('POST', '/dev/meetings', { title: DEMO_SCRIPT.title });
  await dev('POST', '/dev/webhook', { pageId });
  const { boardLinks } = (await dev('GET', '/dev/state')) as { boardLinks: Array<{ blockId: string; url: string }> };
  const link = boardLinks.find((posted) => posted.blockId === blockId);
  console.log(`Demo meeting "${DEMO_SCRIPT.title}" detected. Open the board:\n\n  ${link?.url}\n`);
  await sleep(lineDelayMs * 2);
  for (const line of DEMO_SCRIPT.lines) {
    console.log(`  ${line.speaker}: ${line.text}`);
    await dev('POST', '/dev/transcript', { blockId, ...line });
    await sleep(lineDelayMs);
  }
  await dev('POST', '/dev/end', { blockId });
  console.log('\nDemo meeting ended. The server keeps running (Ctrl-C to stop).');
}
