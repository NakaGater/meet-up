// Stryker disable all: CLI entry point. It only reads flags/environment, wires `startLocalServer` and prints
// usage text; the server, the simulator endpoints and the summarizer it wires are tested on their own, and the
// whole runtime is exercised by the E2E suite (e2e/).
/**
 * `npm run dev`            local server on PORT (default 8787) with the Notion simulator
 * `npm run dev -- --demo`  additionally plays a scripted Japanese sprint-planning meeting
 *
 * Environment:
 *   PORT                 port to listen on (default 8787)
 *   ADMIN_KEY            bearer key of the admin API (default "dev-admin")
 *   ANTHROPIC_API_KEY    use Claude (Anthropic API) instead of the offline rule-based summarizer
 *   LLM_PROVIDER=bedrock use Claude on Amazon Bedrock instead (needs AWS credentials)
 *   NOTION_TOKEN         use the real Notion API instead of the simulator
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeSummarizer, createLlmClient } from '../adapters/claude.js';
import { HttpNotionGateway } from '../adapters/notion-http.js';
import { jsonLogger } from '../adapters/system.js';
import { defaultConfig } from '../app/config.js';
import type { AppConfig } from '../app/config.js';
import type { NotionGateway, Summarizer } from '../core/ports.js';
import { startLocalServer } from './server.js';

interface DemoScript {
  title: string;
  lines: Array<{ speaker: string; text: string }>;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const webRoot = path.join(root, 'dist/web');
const env = process.env;
const demo = process.argv.includes('--demo');
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

if (!existsSync(path.join(webRoot, 'index.html'))) {
  console.log('dist/web not found - building the web board...');
  const built = spawnSync(process.execPath, [path.join(root, 'scripts/build-web.mjs')], {
    stdio: 'inherit',
    env: { ...env, API_BASE_URL: '', WS_URL: '' },
  });
  if (built.status !== 0) process.exit(built.status ?? 1);
}

const useClaude = Boolean(env.ANTHROPIC_API_KEY) || env.LLM_PROVIDER === 'bedrock';
let summarizer: Summarizer | undefined;
if (useClaude) {
  const llm = createLlmClient({ ...env, LLM_PROVIDER: env.LLM_PROVIDER || 'anthropic' });
  summarizer = new ClaudeSummarizer(llm.client, llm.model);
}
const notion: NotionGateway | undefined = env.NOTION_TOKEN
  ? new HttpNotionGateway({ token: env.NOTION_TOKEN, fetch, sleep })
  : undefined;

const port = Number(env.PORT || 8787);
const adminKey = env.ADMIN_KEY || 'dev-admin';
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

const server = await startLocalServer({
  port,
  webRoot,
  summarizer,
  notion,
  log: jsonLogger((line) => console.log(line)),
  config: { publicBaseUrl: `http://localhost:${port}`, adminKey, ...pacing },
});
const base = `http://localhost:${port}`;

async function dev(pathname: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${server.url}${pathname}`, { method: 'POST', body: JSON.stringify(body) });
  return (await response.json()) as Record<string, unknown>;
}

console.log(`
meet-up local server: ${base}
  summarizer: ${useClaude ? 'Claude' : 'offline rule-based demo summarizer'}
  Notion:     ${notion ? 'real API (NOTION_TOKEN); the /dev simulator endpoints are not connected' : 'simulator (/dev/*)'}
  admin key:  ${adminKey}

Try it (each command prints JSON; copy pageId/blockId from the first one):
  curl -s -X POST ${base}/dev/meetings -d '{"title":"週次定例"}'
  curl -s -X POST ${base}/dev/webhook -d '{"pageId":"<pageId>"}'          # signed Notion webhook -> meeting detected
  curl -s ${base}/dev/state                                               # board links (edit + view-only) posted to the Notion page
  curl -s -X POST ${base}/dev/transcript -d '{"blockId":"<blockId>","speaker":"田中","text":"リリースは金曜に決定です。"}'
  curl -s -X POST ${base}/dev/transcript/edit -d '{"blockId":"<blockId>","sourceId":"<sourceId>","text":"..."}'
  curl -s -X POST ${base}/dev/end -d '{"blockId":"<blockId>"}'
  curl -s -X POST ${base}/dev/disconnect                                   # drop all WebSockets (reconnect test)
  curl -s -X POST ${base}/dev/chain/kill -d '{"meetingId":"<meetingId>"}'  # lose the meeting's queued tick (its polling stops)
  curl -s -X POST ${base}/dev/sweep                                        # the periodic sweep: detects missed meetings, repairs dead tick chains
  curl -s -X POST ${base}/api/meetings -H 'authorization: Bearer ${adminKey}' -d '{"title":"手動の会議"}'   # push-source meeting
`);

if (demo && notion) {
  console.log('--demo drives the Notion simulator; unset NOTION_TOKEN to use it.');
} else if (demo) {
  const script = JSON.parse(readFileSync(path.join(here, 'demo-script.json'), 'utf8')) as DemoScript;
  const lineDelayMs = Number(env.DEMO_LINE_MS || 2500);
  const { pageId, blockId } = await dev('/dev/meetings', { title: script.title });
  await dev('/dev/webhook', { pageId });
  const link = server.world.notion.boardLinks.at(-1);
  console.log(
    `Demo meeting "${script.title}" detected. Open the board:\n\n  edit link:      ${link?.editUrl}\n  view-only link: ${link?.viewUrl}\n`,
  );
  await sleep(lineDelayMs * 2);
  for (const line of script.lines) {
    console.log(`  ${line.speaker}: ${line.text}`);
    await dev('/dev/transcript', { blockId, ...line });
    await sleep(lineDelayMs);
  }
  await dev('/dev/end', { blockId });
  console.log('\nDemo meeting ended. The server keeps running (Ctrl-C to stop).');
}
