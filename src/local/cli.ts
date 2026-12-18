/**
 * The logic of `npm run dev` (src/local/main.ts is only the process wiring around it): which settings the
 * environment asks for, the web board build when it is missing, which summarizer and Notion gateway to use,
 * the pacing, the start-up banner and the scripted `--demo` meeting.
 *
 * `npm run dev`            local server on 127.0.0.1:PORT (default 8787) with the Notion simulator
 * `npm run dev -- --demo`  additionally plays the scripted demo meeting (DEMO_SCRIPT) through the simulator
 * `npm run dev -- --demo-slack`  plays the same meeting as a Slack huddle, through the Slack simulator
 *                          (the server always has Slack huddles on, for its simulated workspace only)
 * `npm run dev -- --transcript <file> [--speed <n>] [--names <file>]`  replays a real transcript file (see USAGE)
 *
 * Environment:
 *   PORT                 port to listen on (default 8787)
 *   ADMIN_KEY            bearer key of the admin API, at least 32 characters (default: a random key per run, printed once)
 *   WEB_ROOT             directory of the built web board (default dist/web, built when missing)
 *   DEMO_LINE_MS         pause between the lines of the demo meeting (default 2500)
 *   ANTHROPIC_API_KEY    use Claude (Anthropic API) instead of the offline rule-based summarizer
 *   LLM_PROVIDER=bedrock use Claude on Amazon Bedrock instead (needs AWS credentials)
 *   LLM_MODEL, LLM_TOOL_CHOICE, LLM_FINAL_MODEL   as in production (see src/adapters/claude.ts)
 *   NOTION_TOKEN         use the real Notion API instead of the simulator; the server then runs the sweep itself every 60 s
 *                        (production: EventBridge), because a Notion webhook cannot reach localhost
 *   NOTION_ONLY_PAGE     with NOTION_TOKEN (required, or NOTION_ALL_PAGES): the page id(s) (32 hex digits from the page URL; comma or
 *                        space separated) whose meeting notes the server may look at. Meeting notes in any other page are not
 *                        detected, get no board and are never written to (src/local/only-pages.ts)
 *   NOTION_ALL_PAGES=true  with NOTION_TOKEN and no NOTION_ONLY_PAGE: deliberately watch every page the integration can see
 *   NOTION_RESULTS_ENABLED / NOTION_EMBED_ENABLED   as in production (`false` / `true`; src/handlers/bootstrap.ts)
 *   NODE_ENV=production  turns the /dev/* endpoints off
 */
import path from 'node:path';
import { createClaudeSummarizer } from '../adapters/claude.js';
import { HttpNotionGateway } from '../adapters/notion-http.js';
import { jsonLogger } from '../adapters/system.js';
import { defaultConfig, MIN_ADMIN_KEY_LENGTH } from '../app/config.js';
import type { AppConfig } from '../app/config.js';
import { notionSwitchesFromEnv } from '../handlers/bootstrap.js';
import type { Summarizer } from '../core/ports.js';
import { DEMO_SCRIPT } from './demo-script.js';
import type { DemoScript } from './demo-script.js';
import { onlyPages, pagePolicyFromEnv } from './only-pages.js';
import { startLocalServer } from './server.js';
import type { LocalServer } from './server.js';
import {
  DEFAULT_SPEED,
  LONG_GAP_SECONDS,
  LONG_GAP_WALL_MS,
  MAX_SPEED,
  MAX_TRANSCRIPT_BYTES,
  MIN_SPEED,
  labelSpeakers,
  parseNames,
  parseSpeed,
  parseTranscript,
  progressPercent,
  replayWaits,
} from './transcript-file.js';
import type { Utterance } from './transcript-file.js';

export interface CliDeps {
  env: Record<string, string | undefined>;
  argv: string[];
  /** Root of the repository (where `scripts/build-web.mjs` and `dist/web` are). */
  root: string;
  print(line: string): void;
  printError(line: string): void;
  sleep(ms: number): Promise<void>;
  fetch: typeof fetch;
  exists(file: string): boolean;
  /** The content of a text file (UTF-8); throws when it cannot be read. */
  readFile(file: string): string;
  /** Runs the web build script (`node <script>` with this environment); resolves its exit status (null: killed). */
  buildWeb(script: string, env: Record<string, string | undefined>): number | null;
  /** Default: the real server and Claude summarizer; replaced in tests. */
  startServer?: typeof startLocalServer;
  makeSummarizer?: typeof createClaudeSummarizer;
  script?: DemoScript;
  /** Calls `fn` every `ms` milliseconds until the returned function is called.  */
  every(ms: number, fn: () => void): () => void;
}

/** How often the local server runs the sweep against the real Notion (production: EventBridge, every minute). */
export const SWEEP_INTERVAL_MS = 60_000;

/** The result of `runLocal`: the server that is now running, or the exit status the process should end with. */
export type CliResult = { server: LocalServer; exitCode?: undefined } | { exitCode: number; server?: undefined };

/** Offline everything is instant and free, so the board follows the transcript closely. */
const OFFLINE_PACING: Partial<AppConfig> = {
  pollIntervalSeconds: 2,
  summarize: { minChars: 1, maxWaitSeconds: 0 },
  lifecycle: { ...defaultConfig().lifecycle, settleSeconds: 4 },
};

// Stryker disable StringLiteral: help text; what it must say is pinned by tests
const USAGE = `Usage: npm run dev -- [--demo | --demo-slack | --transcript <file> [--speed <n>] [--names <file>]]

  --transcript <file>  replay a real transcript through the local board. One utterance per line:
                         [H:MM:SS] <speaker id> <text>      ([MM:SS] and a missing speaker id are fine;
                         a line without a timestamp continues the previous utterance)
                       Speakers are shown as 話者A, 話者B ... in order of first appearance.
  --speed <n>          replay speed, ${MIN_SPEED} to ${MAX_SPEED} (default ${DEFAULT_SPEED}); 1 = real time, which shows the true live behaviour.
                       A silence longer than ${LONG_GAP_SECONDS} s of the meeting waits ${LONG_GAP_WALL_MS / 1000} s at most.
  --names <file>       JSON object of speaker id (or its last U... part) -> display name
  Without ANTHROPIC_API_KEY (or LLM_PROVIDER=bedrock) the offline summarizer only matches the demo script's patterns
  and produces little from a real transcript. With Claude the transcript text is sent to the LLM provider.
  --help               this text`;
// Stryker restore StringLiteral

/** The value after `flag` in argv: undefined when the flag is absent; '' when it has no value. */
function flagValue(argv: string[], flag: string): string | undefined {
  if (!argv.includes(flag)) return undefined;
  const value = argv[argv.indexOf(flag) + 1];
  return value === undefined || value.startsWith('--') ? '' : value;
}

interface Replay {
  title: string;
  utterances: Utterance[];
  speed: number;
}

/** Reads and checks everything `--transcript` needs; the one-line message to fail with otherwise. Reads nothing when not asked for. */
function loadReplay(deps: CliDeps): Replay | string | undefined {
  const { argv, env } = deps;
  const file = flagValue(argv, '--transcript');
  const speedArg = flagValue(argv, '--speed');
  const namesArg = flagValue(argv, '--names');
  if (file === undefined) {
    return speedArg !== undefined || namesArg !== undefined ? '--speed and --names need --transcript <file>. See --help.' : undefined;
  }
  if (file === '') return '--transcript needs a file. See --help.';
  if (argv.includes('--demo') || argv.includes('--demo-slack')) return '--transcript cannot be combined with --demo or --demo-slack.';
  if (env.NOTION_TOKEN) return '--transcript drives the Notion simulator; unset NOTION_TOKEN to use it.';
  const speed = parseSpeed(speedArg);
  if (speed === undefined) return `--speed must be a number from ${MIN_SPEED} to ${MAX_SPEED}. See --help.`;
  if (namesArg === '') return '--names needs a file. See --help.';

  let content: string;
  try {
    content = deps.readFile(file);
  } catch {
    return `Cannot read the transcript file ${file}.`;
  }
  if (Buffer.byteLength(content) > MAX_TRANSCRIPT_BYTES) return `The transcript file is larger than ${MAX_TRANSCRIPT_BYTES / 1024 / 1024} MB.`;
  const utterances = parseTranscript(content);
  if (utterances.length === 0) return 'No utterances found in the transcript file (expected lines like "[0:04:13] <speaker id> <text>").';

  let names: ReadonlyMap<string, string> | undefined;
  if (namesArg !== undefined) {
    let namesContent: string;
    try {
      namesContent = deps.readFile(namesArg);
    } catch {
      return `Cannot read the names file ${namesArg}.`;
    }
    const parsed = parseNames(namesContent);
    if ('error' in parsed) return `The names file ${parsed.error}.`;
    names = parsed;
  }
  return { title: path.basename(file, path.extname(file)), utterances: labelSpeakers(utterances, names), speed };
}

export async function runLocal(deps: CliDeps): Promise<CliResult> {
  const { env } = deps;
  if (deps.argv.includes('--help')) {
    deps.print(USAGE);
    return { exitCode: 0 };
  }
  if (env.ADMIN_KEY && env.ADMIN_KEY.length < MIN_ADMIN_KEY_LENGTH) {
    deps.printError(`ADMIN_KEY must have at least ${MIN_ADMIN_KEY_LENGTH} characters (unset it to get a random key per run).`);
    return { exitCode: 1 };
  }

  const replay = loadReplay(deps);
  if (typeof replay === 'string') {
    deps.printError(replay);
    return { exitCode: 1 };
  }

  // Safe by default: a real workspace is only looked at where the person said so (or said "everything" on purpose).
  const pages = pagePolicyFromEnv(env);
  if (env.NOTION_TOKEN && pages.kind === 'unset') {
    deps.printError(
      'With NOTION_TOKEN, set NOTION_ONLY_PAGE=<page id(s)> (the 32 hex digits in the page URL) so only those pages are looked at, or NOTION_ALL_PAGES=true to deliberately watch every page the integration can see.',
    );
    return { exitCode: 1 };
  }

  const webRoot = env.WEB_ROOT ? path.resolve(env.WEB_ROOT) : path.join(deps.root, 'dist/web');
  if (!deps.exists(path.join(webRoot, 'index.html'))) {
    deps.print(`${webRoot} has no index.html - building the web board...`);
    const status = deps.buildWeb(path.join(deps.root, 'scripts/build-web.mjs'), { ...env, API_BASE_URL: '', WS_URL: '' });
    if (status !== 0) return { exitCode: status ?? 1 };
  }

  const useClaude = Boolean(env.ANTHROPIC_API_KEY) || env.LLM_PROVIDER === 'bedrock';
  const summarizer: Summarizer | undefined = useClaude
    ? (deps.makeSummarizer ?? createClaudeSummarizer)({ ...env, LLM_PROVIDER: env.LLM_PROVIDER || 'anthropic' })
    : undefined;
  const realNotion = env.NOTION_TOKEN ? new HttpNotionGateway({ token: env.NOTION_TOKEN, fetch: deps.fetch, sleep: deps.sleep }) : undefined;
  const notion = realNotion && pages.kind === 'list' ? onlyPages(realNotion, pages.pageIds) : realNotion;
  const switches = notionSwitchesFromEnv(env);
  const port = Number(env.PORT || 8787);
  const base = `http://localhost:${port}`;

  const server = await (deps.startServer ?? startLocalServer)({
    port,
    webRoot,
    summarizer,
    notion,
    log: jsonLogger(deps.print),
    // With the real services keep the production pacing (Notion rate limits, LLM cost).
    config: { publicBaseUrl: base, ...(env.ADMIN_KEY ? { adminKey: env.ADMIN_KEY } : {}), ...switches, ...(useClaude || notion ? {} : OFFLINE_PACING) },
  });

  deps.print(
    banner({
      base,
      adminKey: server.adminKey,
      randomKey: !env.ADMIN_KEY,
      useClaude,
      realNotion: notion !== undefined,
      notionResults: switches.notionResultsEnabled,
      notionEmbed: switches.notionEmbedEnabled,
      onlyPages: pages.kind === 'list' ? pages.pageIds.length : undefined,
    }),
  );
  if (notion) startSweeping(server, deps);

  const lineDelayMs = Number(env.DEMO_LINE_MS || 2500);
  if (deps.argv.includes('--demo')) {
    if (notion) deps.print('--demo drives the Notion simulator; unset NOTION_TOKEN to use it.');
    else await playDemo(server, deps, lineDelayMs, notionStage);
  }
  // (The Slack side is always the simulator: there is no real Slack to talk to from a loopback server.)
  if (deps.argv.includes('--demo-slack')) await playDemo(server, deps, lineDelayMs, slackStage);
  if (replay) await playTranscript(server, deps, lineDelayMs, replay, useClaude);
  return { server };
}

export interface BannerFacts {
  base: string;
  adminKey: string;
  randomKey: boolean;
  useClaude: boolean;
  realNotion: boolean;
  notionResults: boolean;
  notionEmbed: boolean;
  /** The number of pages on the NOTION_ONLY_PAGE list; undefined: every page the integration can see. */
  onlyPages: number | undefined;
}

/**
 * With the real Notion nothing calls the sweep (a Notion webhook cannot reach localhost, and there is no EventBridge), so it
 * runs here: right away, then every minute, until the server closes. A failure prints one line (its kind, never its content)
 * and the timer goes on; a run that is still going is not started twice. A meeting it detects prints its board link once.
 */
function startSweeping(server: LocalServer, deps: CliDeps): void {
  let running = false;
  const sweep = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      for (const created of await server.app.sweep()) deps.print(`Meeting detected. Open the board:\n\n  ${created.url}\n`);
    } catch (error) {
      deps.printError(`sweep failed: ${error instanceof Error ? error.name : 'Error'}`);
    } finally {
      running = false;
    }
  };
  const stop = deps.every(SWEEP_INTERVAL_MS, () => void sweep());
  const close = server.close.bind(server);
  server.close = async () => {
    stop();
    await close();
  };
  void sweep();
}

/** What the person at the terminal needs to know: where it runs, with what, and the (one-time) admin key (SEC-7). */
export function banner(facts: BannerFacts): string {
  const { base } = facts;
  return `
meet-up local server: ${base}   (loopback only)
  summarizer: ${facts.useClaude ? 'Claude' : 'offline rule-based demo summarizer'}${facts.useClaude || !facts.realNotion ? '' : ' (produces little from a real meeting; set ANTHROPIC_API_KEY or LLM_PROVIDER=bedrock)'}
  Notion:     ${facts.realNotion ? 'real API (NOTION_TOKEN); the /dev simulator endpoints are not connected' : 'simulator (/dev/*)'}${realNotionLine(facts)}
  Slack:      simulator (/dev/slack/*); huddles are on for its workspace only
  admin key:  ${facts.adminKey}${facts.randomKey ? '   (random for this run)' : ''}
${examples(base)}`;
}

const realNotionLine = (facts: BannerFacts): string =>
  facts.realNotion
    ? `\n              pages: ${facts.onlyPages === undefined ? 'ALL visible to the integration' : `only ${facts.onlyPages} listed`}\n              sweep every ${SWEEP_INTERVAL_MS / 1000} s; results write-back ${facts.notionResults ? 'on' : 'off'}; embed ${facts.notionEmbed ? 'on' : 'off'}`
    : '';

/** Copy-paste commands for the simulator; each `/dev/...` line is a real endpoint (a test makes sure of that). */
// Stryker disable next-line StringLiteral: usage text; that every endpoint it names exists is tested
const examples = (base: string): string => `
Try it (each command prints JSON; copy pageId/blockId from the first one):
  curl -s -X POST ${base}/dev/meetings -d '{"title":"週次定例"}'
  curl -s -X POST ${base}/dev/webhook -d '{"pageId":"<pageId>"}'          # arms the handshake as admin, then a signed Notion webhook -> meeting detected
  curl -s ${base}/dev/state                                               # the board link posted to the Notion page
  curl -s -X POST ${base}/dev/transcript -d '{"blockId":"<blockId>","speaker":"田中","text":"次の議題は、リリース時期です。"}'
  curl -s -X POST ${base}/dev/transcript/edit -d '{"blockId":"<blockId>","sourceId":"<sourceId>","text":"..."}'
  curl -s -X POST ${base}/dev/end -d '{"blockId":"<blockId>"}'
  curl -s -X POST ${base}/dev/slack/huddles -d '{"name":"設計レビュー"}'     # a Slack huddle starts; the signed event -> meeting detected (copy channelId/messageTs)
  curl -s -X POST ${base}/dev/slack/transcript -d '{"channelId":"<channelId>","messageTs":"<messageTs>","speaker":"田中","text":"次の議題は、リリース時期です。"}'
  curl -s -X POST ${base}/dev/slack/end -d '{"channelId":"<channelId>","messageTs":"<messageTs>"}'   # the huddle ends; the meeting ends after the settle time
  curl -s -X POST ${base}/dev/disconnect                                   # drop all WebSockets (reconnect test)
  curl -s -X POST ${base}/dev/chain/kill -d '{"meetingId":"<meetingId>"}'  # lose the meeting's queued tick (its polling stops)
  curl -s -X POST ${base}/dev/sweep                                        # the periodic sweep: detects missed meetings, repairs dead tick chains
  curl -s -X POST ${base}/api/meetings -H 'authorization: Bearer <admin key>' -d '{"title":"手動の会議"}'   # push-source meeting
`;

type Dev = (method: string, pathname: string, body?: unknown) => Promise<Record<string, unknown>>;

/** Where the demo meeting is played: how it starts there, where its board link shows up, how a line is said and how it ends. */
interface Stage {
  /** Starts the meeting and has it detected. Returns the board link that was posted for it (undefined: none was). */
  open(dev: Dev, title: string): Promise<{ link: string | undefined; say(line: DemoScript['lines'][number]): Promise<unknown>; end(): Promise<unknown> }>;
}

/** A Notion page with a meeting-notes block, detected through a signed webhook. */
const notionStage: Stage = {
  async open(dev, title) {
    const { pageId, blockId } = await dev('POST', '/dev/meetings', { title });
    await dev('POST', '/dev/webhook', { pageId });
    const { boardLinks } = (await dev('GET', '/dev/state')) as { boardLinks: Array<{ blockId: string; url: string }> };
    return {
      link: boardLinks.find((posted) => posted.blockId === blockId)?.url,
      say: (line) => dev('POST', '/dev/transcript', { blockId, ...line }),
      end: () => dev('POST', '/dev/end', { blockId }),
    };
  },
};

/** A Slack huddle, detected through a signed event; the link is what the bot replied in the huddle thread. */
const slackStage: Stage = {
  async open(dev, title) {
    const { channelId, messageTs } = await dev('POST', '/dev/slack/huddles', { name: title });
    const { slackLinks } = (await dev('GET', '/dev/state')) as { slackLinks: Array<{ channelId: string; messageTs: string; text: string }> };
    const reply = slackLinks.find((posted) => posted.channelId === channelId && posted.messageTs === messageTs);
    return {
      link: reply && /https?:\/\/\S+/.exec(reply.text)?.[0],
      say: (line) => dev('POST', '/dev/slack/transcript', { channelId, messageTs, ...line }),
      end: () => dev('POST', '/dev/slack/end', { channelId, messageTs }),
    };
  },
};

type Meeting = Awaited<ReturnType<Stage['open']>>;

/** Detects a meeting on a stage of the simulators and says where its board is; waits for the person to open it. */
async function openBoard(server: LocalServer, deps: CliDeps, lineDelayMs: number, stage: Stage, title: string): Promise<Meeting> {
  const dev: Dev = async (method, pathname, body) => {
    const response = await deps.fetch(`${server.url}${pathname}`, { method, body: JSON.stringify(body) }); // no body stays no body
    return (await response.json()) as Record<string, unknown>;
  };
  const meeting = await stage.open(dev, title);
  if (meeting.link === undefined) throw new Error('The demo meeting was not detected: no board link was posted for it');
  deps.print(`Demo meeting "${title}" detected. Open the board:\n\n  ${meeting.link}\n`);
  await deps.sleep(lineDelayMs * 2);
  return meeting;
}

/** Plays the scripted demo meeting on a stage of the simulators: detect it, say every line, end it. */
async function playDemo(server: LocalServer, deps: CliDeps, lineDelayMs: number, stage: Stage): Promise<void> {
  const script = deps.script ?? DEMO_SCRIPT;
  const meeting = await openBoard(server, deps, lineDelayMs, stage, script.title);
  for (const line of script.lines) {
    deps.print(`  ${line.speaker}: ${line.text}`);
    await meeting.say(line);
    await deps.sleep(lineDelayMs);
  }
  await meeting.end();
  deps.print('\nDemo meeting ended. The server keeps running (Ctrl-C to stop).');
}

/** Replays a real transcript through the Notion simulator at its own spacing. Prints counts only, never a word of the file. */
async function playTranscript(server: LocalServer, deps: CliDeps, lineDelayMs: number, replay: Replay, useClaude: boolean): Promise<void> {
  const { utterances } = replay;
  deps.print(
    useClaude
      ? 'The transcript text will be sent to the LLM provider (Claude) for summarizing.'
      : 'The offline summarizer only matches the demo script\'s patterns: expect little on the board from a real transcript (set ANTHROPIC_API_KEY for Claude).',
  );
  const meeting = await openBoard(server, deps, lineDelayMs, notionStage, replay.title);
  const waits = replayWaits(utterances, replay.speed);
  for (const [index, utterance] of utterances.entries()) {
    if ((waits[index] as number) > 0) await deps.sleep(waits[index] as number);
    await meeting.say({ speaker: utterance.speaker, text: utterance.text });
    const percent = progressPercent(index + 1, utterances.length);
    if (percent !== undefined) deps.print(`  ${percent}% (${index + 1}/${utterances.length} utterances)`);
  }
  await meeting.end();
  deps.print(`\nReplay finished: ${utterances.length} utterances sent. The server keeps running (Ctrl-C to stop).`);
}
