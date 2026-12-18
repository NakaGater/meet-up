import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { defaultConfig, MIN_ADMIN_KEY_LENGTH } from '../app/config.js';
import { banner, runLocal } from './cli.js';
import type { CliDeps, CliResult } from './cli.js';
import type { DemoScript } from './demo-script.js';
import { startLocalServer } from './server.js';
import type { LocalServer, LocalServerOptions } from './server.js';

let sandbox: string;
let webRoot: string;
const running: LocalServer[] = [];

beforeAll(async () => {
  sandbox = await mkdtemp(path.join(tmpdir(), 'meet-up-cli-'));
  webRoot = path.join(sandbox, 'web');
  await mkdir(webRoot);
  await writeFile(path.join(webRoot, 'index.html'), '<!doctype html><title>board</title>');
});
afterAll(async () => {
  await rm(sandbox, { recursive: true, force: true });
});
afterEach(async () => {
  await Promise.all(running.splice(0).map((server) => server.close()));
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

interface Harness {
  deps: CliDeps;
  out: string[];
  errors: string[];
  sleeps: number[];
  builds: Array<{ script: string; env: Record<string, string | undefined> }>;
  /** The options the server was started with. */
  started: LocalServerOptions[];
  /** The environments the Claude summarizer was asked for. */
  summarizers: Array<Record<string, string | undefined>>;
  /** Requests that went out to Notion. */
  notionRequests: Array<{ url: string; authorization: string | undefined }>;
  /** The repeating timers asked for (`every`), with how often they fire, and whether they were stopped. */
  timers: Array<{ ms: number; fire: () => void; stopped: boolean }>;
}

async function harness(env: Record<string, string | undefined> = {}, over: Partial<CliDeps> = {}): Promise<Harness> {
  const h: Harness = { deps: undefined as unknown as CliDeps, out: [], errors: [], sleeps: [], builds: [], started: [], summarizers: [], notionRequests: [], timers: [] };
  const port = await freePort();
  const realFetch = fetch;
  h.deps = {
    env: { PORT: String(port), WEB_ROOT: webRoot, ...env },
    argv: ['node', 'main.ts'],
    root: sandbox,
    print: (line) => void h.out.push(line),
    printError: (line) => void h.errors.push(line),
    sleep: async (ms) => void h.sleeps.push(ms),
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).startsWith('https://api.notion.com')) {
        h.notionRequests.push({ url: String(url), authorization: (init?.headers as Record<string, string>).Authorization });
        return new Response('{}');
      }
      return realFetch(url, init);
    }) as typeof fetch,
    every: (ms, fn) => {
      const timer = { ms, fire: fn, stopped: false };
      h.timers.push(timer);
      return () => void (timer.stopped = true);
    },
    exists: () => true,
    readFile: (file) => readFileSync(file, 'utf8'),
    buildWeb: (script, buildEnv) => {
      h.builds.push({ script, env: buildEnv });
      return 0;
    },
    startServer: async (options) => {
      h.started.push(options);
      return startLocalServer({ ...options, msPerSecond: 10 });
    },
    makeSummarizer: ((summarizerEnv: Record<string, string | undefined>) => {
      h.summarizers.push(summarizerEnv);
      return { summarize: async () => ({ summary: '', nextUp: '', ops: [] }) };
    }) as unknown as CliDeps['makeSummarizer'],
    ...over,
  };
  return h;
}

async function run(h: Harness): Promise<LocalServer> {
  const result = await runLocal(h.deps);
  if (result.server === undefined) throw new Error(`expected a running server, got exit ${result.exitCode}`);
  running.push(result.server);
  return result.server;
}

/** A page id as the person copies it from the Notion page URL. */
const LISTED_PAGE = '11111111222243338444555555555555';
const ONLY = { NOTION_ONLY_PAGE: LISTED_PAGE };

const text = (h: Harness): string => h.out.join('\n');

describe('the admin key', () => {
  it('refuses a key shorter than the minimum, says so and does not start a server', async () => {
    const h = await harness({ ADMIN_KEY: 'x'.repeat(MIN_ADMIN_KEY_LENGTH - 1) });
    const result: CliResult = await runLocal(h.deps);
    expect(result).toEqual({ exitCode: 1 });
    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]).toContain('ADMIN_KEY');
    expect(h.errors[0]).toContain(String(MIN_ADMIN_KEY_LENGTH));
    expect(h.started).toEqual([]);
  });

  it('uses a key of the minimum length as it is, and does not call it random', async () => {
    const key = 'k'.repeat(MIN_ADMIN_KEY_LENGTH);
    const h = await harness({ ADMIN_KEY: key });
    const server = await run(h);
    expect(server.adminKey).toBe(key);
    expect(text(h)).toContain(key);
    expect(text(h)).not.toMatch(/random/);
  });

  it('prints a random key once when none is given, and that key opens the admin API', async () => {
    const h = await harness();
    const server = await run(h);
    expect(server.adminKey.length).toBeGreaterThanOrEqual(MIN_ADMIN_KEY_LENGTH);
    expect(text(h).split(server.adminKey)).toHaveLength(2);
    expect(text(h)).toMatch(/random/);
    const created = await fetch(`${server.url}/api/meetings`, { method: 'POST', headers: { authorization: `Bearer ${server.adminKey}` }, body: '{}' });
    expect(created.status).toBe(201);
  });
});

describe('the web board', () => {
  it('serves the directory in WEB_ROOT and builds nothing when it has an index.html', async () => {
    const h = await harness();
    const server = await run(h);
    expect(h.builds).toEqual([]);
    expect(await (await fetch(`${server.url}/`)).text()).toContain('<title>board</title>');
  });

  it('defaults to dist/web below the repository root', async () => {
    const asked: string[] = [];
    const h = await harness({ WEB_ROOT: undefined }, { exists: (file) => (asked.push(file), true) });
    await run(h);
    expect(asked).toEqual([path.join(sandbox, 'dist/web/index.html')]);
    expect(h.started[0]?.webRoot).toBe(path.join(sandbox, 'dist/web'));
  });

  it('builds it first when there is no index.html, for the board to use its own origin for the API', async () => {
    const h = await harness({ SOME_SETTING: 'kept', API_BASE_URL: 'https://elsewhere', WS_URL: 'wss://elsewhere' }, { exists: () => false });
    await run(h);
    expect(h.builds).toHaveLength(1);
    expect(h.builds[0]?.script).toBe(path.join(sandbox, 'scripts/build-web.mjs'));
    expect(h.builds[0]?.env).toMatchObject({ SOME_SETTING: 'kept', API_BASE_URL: '', WS_URL: '' });
    expect(text(h)).toContain(webRoot);
  });

  it.each([
    [2, 2],
    [127, 127],
    [null, 1],
  ])('stops with the status of a failed build (%s -> exit %s) and starts no server', async (status, exitCode) => {
    const h = await harness({}, { exists: () => false, buildWeb: () => status });
    expect(await runLocal(h.deps)).toEqual({ exitCode });
    expect(h.started).toEqual([]);
  });
});

describe('the server it starts', () => {
  it('listens on PORT, tells the board its own URL, and defaults to port 8787', async () => {
    const h = await harness();
    const server = await run(h);
    expect(new URL(server.url).port).toBe(h.deps.env.PORT);
    expect(h.started[0]?.config?.publicBaseUrl).toBe(`http://localhost:${h.deps.env.PORT}`);
    expect(text(h)).toContain(`http://localhost:${h.deps.env.PORT}`);
    // No PORT: 8787 (only what it asks the server for is checked, so nothing is bound to the fixed port).
    const fallback = await harness({ PORT: undefined }, { startServer: async (options) => (h.started.push(options), startLocalServer({ ...options, port: 0 })) });
    running.push((await runLocal(fallback.deps)).server as LocalServer);
    expect(h.started.at(-1)?.port).toBe(8787);
  });

  it('logs as JSON lines through print', async () => {
    const h = await harness();
    const server = await run(h);
    expect(server.url).toBeDefined();
    h.started[0]?.log?.info('hello', { a: 1 });
    expect(JSON.parse(h.out.at(-1) as string)).toEqual({ level: 'info', message: 'hello', a: 1 });
  });

  it('follows the transcript closely offline, and keeps the production pacing with the real services', async () => {
    const offline = await harness();
    await run(offline);
    const config = offline.started[0]?.config;
    expect(config?.pollIntervalSeconds).toBeLessThan(defaultConfig().pollIntervalSeconds);
    expect(config?.summarize).toEqual({ minChars: 1, maxWaitSeconds: 0 });
    expect(config?.lifecycle?.settleSeconds).toBeLessThan(defaultConfig().lifecycle.settleSeconds);
    expect(config?.lifecycle).toEqual({ ...defaultConfig().lifecycle, settleSeconds: config?.lifecycle?.settleSeconds });

    for (const real of [{ ANTHROPIC_API_KEY: 'sk-test' }, { LLM_PROVIDER: 'bedrock' }, { NOTION_TOKEN: 'ntn_x', ...ONLY }]) {
      const h = await harness(real);
      await run(h);
      expect(Object.keys(h.started[0]?.config ?? {}).sort()).toEqual(['notionEmbedEnabled', 'notionResultsEnabled', 'publicBaseUrl']);
    }
  });
});

describe('the summarizer', () => {
  it('is the offline summarizer unless Claude is asked for', async () => {
    const h = await harness();
    await run(h);
    expect(h.summarizers).toEqual([]);
    expect(h.started[0]?.summarizer).toBeUndefined();
    expect(text(h)).toMatch(/summarizer:\s+offline/);
  });

  it('is Claude on the Anthropic API when an API key is given, with the environment as it was', async () => {
    const h = await harness({ ANTHROPIC_API_KEY: 'sk-test', LLM_MODEL: 'm-1' });
    await run(h);
    expect(h.summarizers).toHaveLength(1);
    expect(h.summarizers[0]).toMatchObject({ ANTHROPIC_API_KEY: 'sk-test', LLM_MODEL: 'm-1', LLM_PROVIDER: 'anthropic' });
    expect(h.started[0]?.summarizer).toBeDefined();
    expect(text(h)).toMatch(/summarizer:\s+Claude/);
  });

  it('is Claude on Bedrock when asked for, and an explicit provider is not overridden', async () => {
    const h = await harness({ LLM_PROVIDER: 'bedrock' });
    await run(h);
    expect(h.summarizers[0]).toMatchObject({ LLM_PROVIDER: 'bedrock' });
    const both = await harness({ ANTHROPIC_API_KEY: 'sk-test', LLM_PROVIDER: 'bedrock' });
    await run(both);
    expect(both.summarizers[0]).toMatchObject({ LLM_PROVIDER: 'bedrock' });
  });

  it('is Claude only for a provider it knows: any other provider alone does not switch it on', async () => {
    const h = await harness({ LLM_PROVIDER: 'anthropic' });
    await run(h);
    expect(h.summarizers).toEqual([]);
  });
});

describe('Notion', () => {
  it('is the simulator unless NOTION_TOKEN is given', async () => {
    const h = await harness();
    await run(h);
    expect(h.started[0]?.notion).toBeUndefined();
    expect(text(h)).toMatch(/Notion:\s+simulator/);
  });

  it('is the real API with that token when NOTION_TOKEN is given', async () => {
    const h = await harness({ NOTION_TOKEN: 'ntn_secret', ...ONLY });
    const server = await run(h);
    expect(text(h)).toMatch(/Notion:\s+real API/);
    // Asking the board to bind a Notion page makes the server talk to Notion, with the token.
    await fetch(`${server.url}/api/meetings`, {
      method: 'POST',
      headers: { authorization: `Bearer ${server.adminKey}` },
      body: JSON.stringify({ notionPage: '11111111-2222-4333-8444-555555555555' }),
    });
    expect(h.notionRequests.length).toBeGreaterThan(0);
    expect(h.notionRequests.every((request) => request.authorization === 'Bearer ntn_secret')).toBe(true);
  });
});

describe('the sweep against the real Notion', () => {
  /** Runs with NOTION_TOKEN; `sweeps` answers each call of the server's sweep (a function that throws makes it fail). */
  async function sweeping(sweeps: Array<() => Promise<Array<{ meetingId: string; url: string }>>>, env: Record<string, string> = {}) {
    const h = await harness({ NOTION_TOKEN: 'ntn_x', ...ONLY, ...env });
    let calls = 0;
    const start = h.deps.startServer as NonNullable<CliDeps['startServer']>;
    h.deps.startServer = async (options) => {
      const server = await start(options);
      server.app = { ...server.app, sweep: async () => (sweeps[calls++] ?? (async () => []))() };
      return server;
    };
    const server = await run(h);
    const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
    await settle();
    return { h, server, calls: () => calls, settle };
  }

  it('runs right after start-up, then every 60 seconds, like the schedule of production', async () => {
    const { h, calls, settle } = await sweeping([]);
    expect(calls()).toBe(1);
    expect(h.timers.map((timer) => timer.ms)).toEqual([60_000]);
    h.timers[0]?.fire();
    await settle();
    expect(calls()).toBe(2);
  });

  it('prints the board link of a meeting it detected', async () => {
    const { h } = await sweeping([async () => [{ meetingId: 'm1', url: 'http://localhost:1/#/m/m1/key' }]]);
    expect(text(h)).toContain('http://localhost:1/#/m/m1/key');
  });

  it('prints a failure as one line without its content, and keeps going', async () => {
    const { h, calls, settle } = await sweeping([
      async () => {
        throw new TypeError('secret meeting title');
      },
      async () => {
        throw 'not an error object';
      },
    ]);
    h.timers[0]?.fire();
    await settle();
    expect(calls()).toBe(2);
    expect(h.errors).toEqual(['sweep failed: TypeError', 'sweep failed: Error']);
    expect(h.errors.join('')).not.toContain('secret');
  });

  it('does not start a sweep while the previous one is still running', async () => {
    let finish = (): void => undefined;
    const { h, calls, settle } = await sweeping([() => new Promise((resolve) => (finish = () => resolve([])))]);
    h.timers[0]?.fire();
    await settle();
    expect(calls()).toBe(1);
    finish();
    await settle();
    h.timers[0]?.fire();
    await settle();
    expect(calls()).toBe(2);
  });

  it('stops when the server closes', async () => {
    const { h, server } = await sweeping([]);
    expect(h.timers[0]?.stopped).toBe(false);
    await server.close();
    expect(h.timers[0]?.stopped).toBe(true);
  });

  it('is not there without NOTION_TOKEN (the simulator is swept by hand)', async () => {
    const h = await harness({ ANTHROPIC_API_KEY: 'sk-test' });
    await run(h);
    expect(h.timers).toEqual([]);
    expect(text(h)).not.toMatch(/sweep every/);
  });

  it('is announced with the results and embed switches and the summarizer', async () => {
    const defaults = await harness({ NOTION_TOKEN: 'ntn_x', ...ONLY });
    await run(defaults);
    expect(text(defaults)).toMatch(/sweep every 60 s; results write-back on; embed off/);
    expect(text(defaults)).toMatch(/summarizer:\s+offline.*produces little from a real meeting.*ANTHROPIC_API_KEY/);
    const switched = await harness({ NOTION_TOKEN: 'ntn_x', ...ONLY, ANTHROPIC_API_KEY: 'sk', NOTION_RESULTS_ENABLED: 'false', NOTION_EMBED_ENABLED: 'true' });
    await run(switched);
    expect(text(switched)).toMatch(/sweep every 60 s; results write-back off; embed on/);
    expect(text(switched)).toMatch(/summarizer:\s+Claude\s*$/m);
  });

  it('passes the two switches to the app the way the Lambda bootstrap reads them', async () => {
    const off = await harness({ NOTION_RESULTS_ENABLED: 'false', NOTION_EMBED_ENABLED: 'true' });
    await run(off);
    expect(off.started[0]?.config).toMatchObject({ notionResultsEnabled: false, notionEmbedEnabled: true });
    const odd = await harness({ NOTION_RESULTS_ENABLED: 'no', NOTION_EMBED_ENABLED: '1' });
    await run(odd);
    expect(odd.started[0]?.config).toMatchObject({ notionResultsEnabled: true, notionEmbedEnabled: false });
  });
});

describe('the start-up banner', () => {
  it('names every simulator endpoint it suggests, and each of them exists', async () => {
    const h = await harness();
    const server = await run(h);
    const suggested = text(h)
      .split('\n')
      .filter((line) => line.includes('curl') && line.includes('/dev/'));
    expect(suggested.length).toBeGreaterThanOrEqual(11);
    for (const line of suggested) {
      const method = line.includes('-X POST') ? 'POST' : 'GET';
      const pathname = /\/dev\/[a-z/]+/.exec(line)?.[0] as string;
      const answer = await fetch(`${server.url}${pathname}`, { method, body: method === 'POST' ? '{}' : undefined });
      const body = (await answer.json()) as { error?: string };
      expect(body.error, `${method} ${pathname}`).not.toBe('unknown dev endpoint');
    }
  });

  it('is built from the facts it is given', () => {
    const facts = { base: 'http://localhost:1', adminKey: 'ADMIN-KEY-1', randomKey: true, useClaude: false, realNotion: false, notionResults: true, notionEmbed: false, onlyPages: undefined };
    expect(banner(facts)).toContain('http://localhost:1/dev/state');
    expect(banner(facts)).toContain('ADMIN-KEY-1');
    expect(banner({ ...facts, randomKey: false })).not.toMatch(/random/);
    expect(banner({ ...facts, randomKey: false })).toMatch(/admin key:\s+ADMIN-KEY-1\s*$/m);
    expect(banner(facts)).toMatch(/admin key:\s+ADMIN-KEY-1\s+\(random/);
    expect(banner(facts)).toMatch(/^  Notion:     simulator \(\/dev\/\*\)\n  Slack:/m);
    expect(banner(facts)).toMatch(/^\s+Slack:\s+simulator \(\/dev\/slack\/\*\)/m);
    for (const endpoint of ['/dev/slack/huddles', '/dev/slack/transcript', '/dev/slack/end']) expect(banner(facts)).toContain(`http://localhost:1${endpoint}`);
  });
});

const script: DemoScript = {
  title: 'Demo title',
  lines: [
    { speaker: '佐藤', text: 'Let us begin' },
    { speaker: '鈴木', text: 'Agreed' },
  ],
};

async function waitUntilEnded(server: LocalServer, meetingId: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const stored = await server.world.meetings.getMeeting(meetingId);
    if (stored?.status === 'ended') break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect((await server.world.meetings.getMeeting(meetingId))?.status).toBe('ended');
}

describe('--demo-slack', () => {
  const argv = ['node', 'main.ts', '--demo-slack'];

  it('plays the script as a Slack huddle: detected from the signed event, every line said at the pace asked for, then it ends', async () => {
    const h = await harness({ DEMO_LINE_MS: '40' }, { script, argv });
    const server = await run(h);
    const shown = text(h);
    const { replies } = server.world.slack;
    expect(replies).toHaveLength(1);
    const url = /http:\S+/.exec(replies[0]?.text as string)?.[0] as string;
    expect(url).toMatch(new RegExp(`^${h.started[0]?.config?.publicBaseUrl}/#/m/[\\w-]+/[\\w-]+$`));
    // The board link is shown on a line of its own, without the words of the Slack reply around it.
    expect(shown.split('\n')).toContain(`  ${url}`);
    expect(shown).toContain('Demo title');
    expect(shown.indexOf('鈴木: Agreed')).toBeGreaterThan(shown.indexOf('佐藤: Let us begin'));
    expect(h.sleeps).toEqual([80, 40, 40]);
    const meetingId = url.split('/').at(-2) as string;
    await waitUntilEnded(server, meetingId);
    const meeting = await server.world.meetings.getMeeting(meetingId);
    expect(meeting).toMatchObject({ title: 'Demo title', source: { type: 'slack', channelId: replies[0]?.channelId, messageTs: replies[0]?.messageTs } });
    expect((await server.world.meetings.listSegments(meetingId)).map((segment) => [segment.speaker, segment.text])).toEqual([
      ['佐藤', 'Let us begin'],
      ['鈴木', 'Agreed'],
    ]);
    expect(shown).toMatch(/Demo meeting ended/);
    // Nothing of it went through the Notion simulator.
    expect(server.world.notion.boardLinks).toEqual([]);
  });

  it('opens the link of its own huddle, whatever else the Slack simulator holds', async () => {
    const h = await harness({}, { script, argv });
    const realFetch = h.deps.fetch;
    h.deps.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const response = await realFetch(url, init);
      if (!String(url).endsWith('/dev/state')) return response;
      const state = (await response.json()) as { slackLinks: Array<{ channelId: string; messageTs: string; text: string }> };
      const [own] = state.slackLinks;
      const others = [
        { channelId: 'C0OTHER', messageTs: own?.messageTs, text: 'https://other-channel.example/board' },
        { channelId: own?.channelId, messageTs: '1.000001', text: 'https://other-huddle.example/board' },
      ];
      return Response.json({ boardLinks: [], slackLinks: [...others, ...state.slackLinks] });
    }) as typeof fetch;
    const server = await run(h);
    expect(text(h)).not.toContain('other-');
    expect(text(h)).toContain(/http:\S+/.exec(server.world.slack.replies[0]?.text as string)?.[0] as string);
  });

  it.each([
    ['no reply at all', () => []],
    ['a reply that holds no link', (own: Record<string, unknown>) => [{ ...own, text: 'no link here' }]],
  ])('stops with an error when the huddle thread shows %s', async (_case, replies) => {
    const h = await harness({}, { script, argv });
    const realFetch = h.deps.fetch;
    const start = h.deps.startServer as NonNullable<CliDeps['startServer']>;
    h.deps.startServer = async (options) => {
      const server = await start(options);
      running.push(server);
      return server;
    };
    h.deps.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const response = await realFetch(url, init);
      if (!String(url).endsWith('/dev/state')) return response;
      const state = (await response.json()) as { slackLinks: Array<Record<string, unknown>> };
      return Response.json({ boardLinks: [], slackLinks: replies(state.slackLinks[0] as Record<string, unknown>) });
    }) as typeof fetch;
    await expect(runLocal(h.deps)).rejects.toThrow(/not detected/);
    expect(h.sleeps).toEqual([]);
  });

  it('is played by --demo-slack only, and --demo plays no huddle', async () => {
    const demo = await harness({ DEMO_LINE_MS: '1' }, { script, argv: ['node', 'main.ts', '--demo'] });
    expect((await run(demo)).world.slack.replies).toEqual([]);
    const both = await harness({ DEMO_LINE_MS: '1' }, { script, argv: ['node', 'main.ts', '--demo', '--demo-slack'] });
    const server = await run(both);
    expect(server.world.slack.replies).toHaveLength(1);
    expect(server.world.notion.boardLinks).toHaveLength(1);
    expect(both.sleeps).toEqual([2, 1, 1, 2, 1, 1]);
  });

  it('plays the huddle also while Notion is the real one (the Slack side is always the simulator)', async () => {
    const h = await harness({ NOTION_TOKEN: 'ntn_x', ...ONLY, DEMO_LINE_MS: '1' }, { script, argv });
    const server = await run(h);
    expect(server.world.slack.replies).toHaveLength(1);
    expect(h.sleeps).toEqual([2, 1, 1]);
  });
});

describe('--demo', () => {

  it('does not play unless asked', async () => {
    const h = await harness({}, { script });
    const server = await run(h);
    expect(h.sleeps).toEqual([]);
    expect((await (await fetch(`${server.url}/dev/state`)).json()) as { boardLinks: unknown[] }).toEqual({ boardLinks: [], slackLinks: [], pages: {} });
  });

  it('plays the script through the simulator: the meeting is detected, every line is said at the pace asked for, then it ends', async () => {
    const h = await harness({ DEMO_LINE_MS: '40' }, { script, argv: ['node', 'main.ts', '--demo'] });
    const server = await run(h);
    const shown = text(h);
    const state = (await (await fetch(`${server.url}/dev/state`)).json()) as { boardLinks: Array<{ url: string }> };
    expect(state.boardLinks).toHaveLength(1);
    expect(shown).toContain('Demo title');
    expect(shown).toContain(state.boardLinks[0]?.url as string);
    // Every line was said, in order, and the pauses are the ones asked for: a longer one first, then one per line.
    expect(shown.indexOf('佐藤: Let us begin')).toBeGreaterThan(-1);
    expect(shown.indexOf('鈴木: Agreed')).toBeGreaterThan(shown.indexOf('佐藤: Let us begin'));
    expect(h.sleeps).toEqual([80, 40, 40]);
    // The simulator got the lines and the end of the recording: the meeting is ended on the next ticks.
    const meetingId = server.world.notion.boardLinks[0]?.url.split('/').at(-2) as string;
    expect(meetingId).toBeDefined();
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const stored = await server.world.meetings.getMeeting(meetingId);
      if (stored?.status === 'ended') break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect((await server.world.meetings.getMeeting(meetingId))?.status).toBe('ended');
    expect((await server.world.meetings.getMeeting(meetingId))?.title).toBe('Demo title');
    expect(shown).toMatch(/Demo meeting ended/);
    expect((await server.world.meetings.listSegments(meetingId)).map((segment) => segment.text)).toEqual(['Let us begin', 'Agreed']);
  });

  it('opens the link of its own meeting, whatever else the simulator holds', async () => {
    const h = await harness({}, { script, argv: ['node', 'main.ts', '--demo'] });
    const realFetch = h.deps.fetch;
    h.deps.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const response = await realFetch(url, init);
      if (!String(url).endsWith('/dev/state')) return response;
      const state = (await response.json()) as { boardLinks: unknown[] };
      return Response.json({ boardLinks: [{ blockId: 'someone-else', url: 'https://other.example/board' }, ...state.boardLinks] });
    }) as typeof fetch;
    const server = await run(h);
    expect(text(h)).not.toContain('other.example');
    expect(text(h)).toContain(server.world.notion.boardLinks[0]?.url as string);
  });

  it('stops with an error when the simulator shows no board link for the demo meeting', async () => {
    const h = await harness({}, { script, argv: ['node', 'main.ts', '--demo'] });
    const realFetch = h.deps.fetch;
    const start = h.deps.startServer as NonNullable<CliDeps['startServer']>;
    h.deps.startServer = async (options) => {
      const server = await start(options);
      running.push(server);
      return server;
    };
    h.deps.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith('/dev/state')) return Response.json({ boardLinks: [] });
      return realFetch(url, init);
    }) as typeof fetch;
    await expect(runLocal(h.deps)).rejects.toThrow(/not detected/);
  });

  it('paces the demo by 2.5 seconds a line unless told otherwise', async () => {
    const h = await harness({}, { script, argv: ['node', 'main.ts', '--demo'] });
    await run(h);
    expect(h.sleeps).toEqual([5000, 2500, 2500]);
  });

  it('plays nothing against the real Notion, and says so', async () => {
    const h = await harness({ NOTION_TOKEN: 'ntn_x', ...ONLY }, { script, argv: ['node', 'main.ts', '--demo'] });
    const server = await run(h);
    expect(h.sleeps).toEqual([]);
    expect(text(h)).toContain('--demo');
    expect(server.world.notion.boardLinks).toEqual([]);
  });
});

describe('--transcript', () => {
  const ID_A = 'E01AAAAAAAA-R0BBBBBBBBB-U05CCCCCCCC';
  const ID_B = 'U07DDDDDDD';
  const lines = [
    `[0:00:00] ${ID_A} 最初の発言です。`,
    `[0:00:10] ${ID_B} 二番目の発言です。`,
    '続きの文です。',
    `[0:00:20] ${ID_A} 三番目です。`,
    '[0:02:20]  誰かの発言です。',
  ];
  let counter = 0;
  async function file(content: string, name = `定例会 ${(counter += 1)}.txt`): Promise<string> {
    const file = path.join(sandbox, name);
    await writeFile(file, content);
    return file;
  }
  const withArgs = (...args: string[]) => ({ argv: ['node', 'main.ts', ...args] });

  async function meetingOf(server: LocalServer) {
    const meetingId = server.world.notion.boardLinks[0]?.url.split('/').at(-2) as string;
    for (let attempt = 0; attempt < 200 && (await server.world.meetings.getMeeting(meetingId))?.status !== 'ended'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const meeting = await server.world.meetings.getMeeting(meetingId);
    const segments = await server.world.meetings.listSegments(meetingId);
    return { meetingId, meeting, said: segments.map((segment) => [segment.speaker, segment.text]) };
  }

  async function failsWith(h: Harness, message: RegExp): Promise<void> {
    expect(await runLocal(h.deps)).toEqual({ exitCode: 1 });
    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]).toMatch(message);
    expect(h.started).toEqual([]);
    expect(text(h)).toBe('');
  }

  it('replays the utterances in order under stable labels, titled after the file, then ends the meeting', async () => {
    const h = await harness({}, withArgs('--transcript', await file(lines.join('\n'), '週次定例.txt')));
    const server = await run(h);
    const { meetingId, meeting, said } = await meetingOf(server);
    expect(meeting?.title).toBe('週次定例');
    expect(said).toEqual([
      ['話者A', '最初の発言です。'],
      ['話者B', '二番目の発言です。 続きの文です。'],
      ['話者A', '三番目です。'],
      ['', '誰かの発言です。'],
    ]);
    for (let attempt = 0; attempt < 200 && (await server.world.meetings.getMeeting(meetingId))?.status !== 'ended'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect((await server.world.meetings.getMeeting(meetingId))?.status).toBe('ended');
  });

  it('prints the board URL as --demo does, progress as counts only, and one line when done; nothing of the file', async () => {
    const h = await harness({}, withArgs('--transcript', await file(lines.join('\n'))));
    const server = await run(h);
    const shown = text(h);
    expect(shown).toContain(server.world.notion.boardLinks[0]?.url as string);
    expect(shown).toMatch(/Open the board/);
    expect(h.out.filter((line) => line.includes('%'))).toEqual([
      '  25% (1/4 utterances)',
      '  50% (2/4 utterances)',
      '  75% (3/4 utterances)',
      '  100% (4/4 utterances)',
    ]);
    expect(h.out.filter((line) => /Replay finished/.test(line))).toHaveLength(1);
    expect(h.out.at(-1)).toContain('4 utterances');
    for (const secret of [ID_A, ID_B, 'U05CCCCCCCC', '発言', '話者', '続きの文']) expect(shown).not.toContain(secret);
    expect(h.errors).toEqual([]);
  });

  it('reports progress about every tenth of a longer file', async () => {
    const long = Array.from({ length: 20 }, (_, index) => `[0:00:${String(index).padStart(2, '0')}] ${ID_A} 発言${index}`).join('\n');
    const h = await harness({}, withArgs('--transcript', await file(long)));
    await run(h);
    expect(h.out.filter((line) => line.includes('%')).map((line) => line.trim().split(' ')[0])).toEqual(
      ['10%', '20%', '30%', '40%', '50%', '60%', '70%', '80%', '90%', '100%'],
    );
  });

  it('waits as the file spaces its utterances, divided by 20 unless --speed says otherwise', async () => {
    const source = await file(lines.join('\n'));
    const byDefault = await harness({}, withArgs('--transcript', source));
    await run(byDefault);
    // the pause before the board is opened, then 10 s, 10 s and 120 s (capped) of the meeting
    expect(byDefault.sleeps).toEqual([5000, 500, 500, 5000]);
    const realTime = await harness({}, withArgs('--transcript', source, '--speed', '1'));
    await run(realTime);
    expect(realTime.sleeps).toEqual([5000, 10000, 10000, 5000]);
    const fast = await harness({}, withArgs('--speed', '0.5', '--transcript', source));
    await run(fast);
    expect(fast.sleeps).toEqual([5000, 20000, 20000, 5000]);
  });

  it('names the speakers it is given names for, by whole id or last part, and the others keep their letters', async () => {
    const names = await file(JSON.stringify({ [ID_B]: '田中', U05CCCCCCCC: '佐藤' }), 'names.json');
    const h = await harness({}, withArgs('--transcript', await file(lines.join('\n')), '--names', names));
    const { said } = await meetingOf(await run(h));
    expect(said.map(([speaker]) => speaker)).toEqual(['佐藤', '田中', '佐藤', '']);
  });

  it('keeps the letters when the names file knows none of the speakers', async () => {
    const unmapped = await harness({}, withArgs('--transcript', await file(lines.join('\n')), '--names', await file('{"U99ZZZ":"x"}', 'other.json')));
    expect((await meetingOf(await run(unmapped))).said.map(([speaker]) => speaker)).toEqual(['話者A', '話者B', '話者A', '']);
  });

  it('says on the offline summarizer that it only matches the demo script, and with Claude that the text goes to the provider', async () => {
    const source = await file(lines.join('\n'));
    const offline = await harness({}, withArgs('--transcript', source));
    await run(offline);
    expect(text(offline)).toMatch(/offline summarizer only matches the demo script/);
    expect(text(offline)).not.toMatch(/sent to the LLM provider/);
    for (const real of [{ ANTHROPIC_API_KEY: 'sk-test' }, { LLM_PROVIDER: 'bedrock' }]) {
      const claude = await harness(real, withArgs('--transcript', source));
      await run(claude);
      expect(h_lines(claude, /sent to the LLM provider/)).toHaveLength(1);
      expect(text(claude)).not.toMatch(/only matches the demo script/);
      // production pacing is kept: only the public URL and the Notion switches are configured
      expect(Object.keys(claude.started[0]?.config ?? {}).sort()).toEqual(['notionEmbedEnabled', 'notionResultsEnabled', 'publicBaseUrl']);
    }
  });

  it.each([
    [['--transcript', '/nonexistent/file.txt'], /Cannot read the transcript file/],
    [['--transcript'], /needs a file/],
    [['--transcript', '--speed', '5'], /needs a file/],
    [['--speed', '5'], /need --transcript/],
    [['--names', 'x.json'], /need --transcript/],
  ])('refuses %j with one line and exit code 1, before the server starts', async (args, message) => {
    await failsWith(await harness({}, withArgs(...args)), message);
  });

  it.each(['0.05', '1001', 'fast', '0', ''])('refuses --speed %j', async (speed) => {
    await failsWith(await harness({}, withArgs('--transcript', await file(lines.join('\n')), '--speed', speed)), /--speed must be a number from 0\.1 to 1000/);
  });

  it('refuses --speed without a value', async () => {
    await failsWith(await harness({}, withArgs('--transcript', await file(lines.join('\n')), '--speed')), /--speed must be a number/);
  });

  it('refuses a file without utterances, and one larger than 5 MB', async () => {
    await failsWith(await harness({}, withArgs('--transcript', await file('\n  \nただの文\n'))), /No utterances found/);
    await failsWith(await harness({}, withArgs('--transcript', await file('[0:00:01] ' + 'x'.repeat(5 * 1024 * 1024)))), /larger than 5 MB/);
    const justFits = await harness({}, withArgs('--transcript', await file('[0:00:01] ' + 'x'.repeat(5 * 1024 * 1024 - 10))));
    const ok = await runLocal(justFits.deps);
    expect(ok.server).toBeDefined();
    running.push(ok.server as LocalServer);
  });

  it('refuses a names file that cannot be read or is not an object of names', async () => {
    const source = await file(lines.join('\n'));
    await failsWith(await harness({}, withArgs('--transcript', source, '--names', '/nonexistent/names.json')), /Cannot read the names file/);
    await failsWith(await harness({}, withArgs('--transcript', source, '--names')), /--names needs a file/);
    await failsWith(await harness({}, withArgs('--transcript', source, '--names', await file('nope'))), /names file is not valid JSON/);
    await failsWith(await harness({}, withArgs('--transcript', source, '--names', await file('[1]'))), /names file must be a JSON object/);
  });

  it.each(['--demo', '--demo-slack'])('cannot be combined with %s', async (other) => {
    await failsWith(await harness({}, withArgs('--transcript', await file(lines.join('\n')), other)), /cannot be combined/);
  });

  it('cannot be combined with NOTION_TOKEN', async () => {
    await failsWith(await harness({ NOTION_TOKEN: 'ntn_x' }, withArgs('--transcript', await file(lines.join('\n')))), /NOTION_TOKEN/);
  });

  it('plays nothing without --transcript, and reads no file', async () => {
    const h = await harness({}, { readFile: () => { throw new Error('read'); } });
    await run(h);
    expect(h.sleeps).toEqual([]);
  });

  it('prints the usage for --help and starts nothing', async () => {
    const h = await harness({}, withArgs('--help'));
    expect(await runLocal(h.deps)).toEqual({ exitCode: 0 });
    expect(h.started).toEqual([]);
    for (const part of ['--transcript', '--speed', '--names', '30 s', '5 s', '1 = real time', 'LLM provider', 'offline summarizer']) expect(text(h)).toContain(part);
    expect(h.errors).toEqual([]);
  });
});

function h_lines(h: Harness, pattern: RegExp): string[] {
  return h.out.filter((line) => pattern.test(line));
}

describe('which pages of a real Notion workspace are looked at', () => {
  const OTHER_PAGE = 'ffffffffffffffffffffffffffffffff';
  const hyphen = (id: string): string => `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;

  /** Asks the server to bind a Notion page, which makes it look the page up in Notion; the requests that went out. */
  async function lookUp(h: Harness, server: LocalServer, page: string): Promise<string[]> {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); // the sweep at start-up is done
    const before = h.notionRequests.length;
    await fetch(`${server.url}/api/meetings`, { method: 'POST', headers: { authorization: `Bearer ${server.adminKey}` }, body: JSON.stringify({ notionPage: hyphen(page) }) });
    return h.notionRequests.slice(before).map((request) => request.url);
  }

  it('refuses to start with NOTION_TOKEN and neither NOTION_ONLY_PAGE nor NOTION_ALL_PAGES, in one line', async () => {
    for (const extra of [{}, { NOTION_ONLY_PAGE: '' }, { NOTION_ONLY_PAGE: ' , ' }, { NOTION_ALL_PAGES: 'false' }, { NOTION_ALL_PAGES: '1' }]) {
      const h = await harness({ NOTION_TOKEN: 'ntn_x', ...extra });
      expect(await runLocal(h.deps)).toEqual({ exitCode: 1 });
      expect(h.errors).toHaveLength(1);
      expect(h.errors[0]).toContain('NOTION_ONLY_PAGE=<page id(s)>');
      expect(h.errors[0]).toContain('32 hex digits');
      expect(h.errors[0]).toContain('NOTION_ALL_PAGES=true');
      expect(h.errors[0]).not.toContain('\n');
      expect(h.started).toEqual([]);
      expect(h.notionRequests).toEqual([]);
    }
  });

  it('does not ask for either without NOTION_TOKEN (the simulator has no real pages)', async () => {
    const h = await harness();
    await run(h);
    expect(h.errors).toEqual([]);
    expect(text(h)).not.toMatch(/pages:/);
  });

  it('wraps the real gateway with the list: a page outside it is not even looked up, a listed one is (any spelling of its id)', async () => {
    for (const listed of [LISTED_PAGE, hyphen(LISTED_PAGE), LISTED_PAGE.toUpperCase(), `${OTHER_PAGE.replace(/f/g, 'e')} ${LISTED_PAGE}`]) {
      const h = await harness({ NOTION_TOKEN: 'ntn_x', NOTION_ONLY_PAGE: listed });
      const server = await run(h);
      await new Promise((resolve) => setImmediate(resolve));
      const startup = h.notionRequests.length; // the first sweep
      expect(await lookUp(h, server, OTHER_PAGE)).toEqual([]);
      expect((await lookUp(h, server, LISTED_PAGE)).length).toBeGreaterThan(0);
      expect(h.notionRequests.length).toBeGreaterThan(startup);
    }
  });

  it('watches every page with NOTION_ALL_PAGES=true and no list (the gateway is not wrapped)', async () => {
    const h = await harness({ NOTION_TOKEN: 'ntn_x', NOTION_ALL_PAGES: 'true' });
    const server = await run(h);
    expect((await lookUp(h, server, OTHER_PAGE)).length).toBeGreaterThan(0);
    expect(text(h)).toMatch(/pages:\s+ALL visible to the integration/);
  });

  it('lets the list win when both are given', async () => {
    const h = await harness({ NOTION_TOKEN: 'ntn_x', NOTION_ONLY_PAGE: LISTED_PAGE, NOTION_ALL_PAGES: 'true' });
    const server = await run(h);
    expect(await lookUp(h, server, OTHER_PAGE)).toEqual([]);
    expect(text(h)).toMatch(/pages:\s+only 1 listed/);
    expect(text(h)).not.toMatch(/ALL visible/);
  });

  it('says in the banner how many pages are listed, on the real-Notion line block only', async () => {
    const h = await harness({ NOTION_TOKEN: 'ntn_x', NOTION_ONLY_PAGE: `${LISTED_PAGE},${OTHER_PAGE} ${'a'.repeat(32)}` });
    await run(h);
    expect(text(h)).toMatch(/pages:\s+only 3 listed\n\s+sweep every 60 s/);
  });

  it('shows the pages line in banner() only for the real Notion', () => {
    const facts = { base: 'http://localhost:1', adminKey: 'K', randomKey: false, useClaude: false, notionResults: true, notionEmbed: false };
    expect(banner({ ...facts, realNotion: false, onlyPages: undefined })).not.toMatch(/pages:/);
    expect(banner({ ...facts, realNotion: false, onlyPages: 2 })).not.toMatch(/pages:/);
    expect(banner({ ...facts, realNotion: true, onlyPages: 2 })).toMatch(/pages: only 2 listed/);
    expect(banner({ ...facts, realNotion: true, onlyPages: undefined })).toMatch(/pages: ALL visible to the integration/);
  });

  describe('end to end, through the sweep of the real server against a fake Notion', () => {
    const PAGE_A = LISTED_PAGE;
    const PAGE_B = OTHER_PAGE;
    const meetingNote = (blockId: string, pageId: string) => ({
      object: 'block',
      id: hyphen(blockId),
      type: 'meeting_notes',
      parent: { type: 'page_id', page_id: hyphen(pageId) },
      last_edited_time: new Date().toISOString(),
      meeting_notes: { title: [{ plain_text: 'Meeting' }], status: 'transcription_in_progress', children: { transcript_block_id: hyphen('c'.repeat(32)) } },
    });
    const BLOCK_A = 'a'.repeat(32);
    const BLOCK_B = 'b'.repeat(32);

    async function sweepAgainst(env: Record<string, string>) {
      const requests: Array<{ method: string; path: string }> = [];
      const h = await harness({ NOTION_TOKEN: 'ntn_x', ...env });
      h.deps.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const target = new URL(String(url));
        if (target.hostname !== 'api.notion.com') return fetch(url, init);
        const method = init?.method ?? 'GET';
        requests.push({ method, path: target.pathname });
        const json = (body: unknown): Response => new Response(JSON.stringify(body));
        if (method === 'POST' && target.pathname === '/v1/blocks/meeting_notes/query') return json({ results: [meetingNote(BLOCK_B, PAGE_B), meetingNote(BLOCK_A, PAGE_A)] });
        if (method === 'PATCH') return json({ results: [{ id: hyphen('d'.repeat(32)) }] });
        const about = (id: string): boolean => target.pathname.includes(id) || target.pathname.includes(hyphen(id));
        if (method === 'GET' && target.pathname.endsWith('/children')) {
          return json({ results: about(PAGE_A) ? [meetingNote(BLOCK_A, PAGE_A)] : about(PAGE_B) ? [meetingNote(BLOCK_B, PAGE_B)] : [] });
        }
        if (method === 'GET' && about(BLOCK_A)) return json(meetingNote(BLOCK_A, PAGE_A));
        if (method === 'GET' && about(BLOCK_B)) return json(meetingNote(BLOCK_B, PAGE_B));
        if (method === 'GET') return json({ object: 'block', id: hyphen('f'.repeat(32)), type: 'paragraph', paragraph: {} });
        return json({});
      }) as typeof fetch;
      const server = await run(h);
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
      return { h, server, requests };
    }

    const writes = (requests: Array<{ method: string; path: string }>) => requests.filter((request) => request.method !== 'GET' && !request.path.endsWith('/query'));

    it('creates a meeting only for the listed page and writes only there; the other page gets no board and no request at all', async () => {
      const { h, requests } = await sweepAgainst({ NOTION_ONLY_PAGE: PAGE_A });
      const detected = h.out.filter((line) => line.includes('Meeting detected'));
      expect(detected).toHaveLength(1);
      expect(writes(requests).length).toBeGreaterThan(0);
      for (const request of requests) expect(request.path).not.toContain(hyphen(PAGE_B));
      expect(requests.map((request) => request.path)).not.toContain('/v1/blocks/meeting_notes/query');
      expect(requests.map((request) => request.path).join('\n')).not.toContain(BLOCK_B);
      expect(requests.map((request) => request.path).join('\n')).not.toContain(hyphen(BLOCK_B));
      expect(h.errors).toEqual([]);
    });

    it('does nothing at all (no meeting, no write) when only the unlisted page has a meeting note', async () => {
      const { h, requests } = await sweepAgainst({ NOTION_ONLY_PAGE: 'e'.repeat(32) });
      expect(h.out.filter((line) => line.includes('Meeting detected'))).toEqual([]);
      expect(writes(requests)).toEqual([]);
      // only the listed page is read: never the workspace-wide query, never the page that has the note
      expect(requests.length).toBeGreaterThan(0);
      for (const request of requests) {
        expect(request.method).toBe('GET');
        expect(request.path).toContain(hyphen('e'.repeat(32)));
      }
    });

    it('sees both meetings with NOTION_ALL_PAGES=true (the switch really widens it)', async () => {
      const { h } = await sweepAgainst({ NOTION_ALL_PAGES: 'true' });
      expect(h.out.filter((line) => line.includes('Meeting detected'))).toHaveLength(2);
    });
  });
});
