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
}

async function harness(env: Record<string, string | undefined> = {}, over: Partial<CliDeps> = {}): Promise<Harness> {
  const h: Harness = { deps: undefined as unknown as CliDeps, out: [], errors: [], sleeps: [], builds: [], started: [], summarizers: [], notionRequests: [] };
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
    exists: () => true,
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

    for (const real of [{ ANTHROPIC_API_KEY: 'sk-test' }, { LLM_PROVIDER: 'bedrock' }, { NOTION_TOKEN: 'ntn_x' }]) {
      const h = await harness(real);
      await run(h);
      expect(Object.keys(h.started[0]?.config ?? {}).sort()).toEqual(['publicBaseUrl']);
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
    const h = await harness({ NOTION_TOKEN: 'ntn_secret' });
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
    const facts = { base: 'http://localhost:1', adminKey: 'ADMIN-KEY-1', randomKey: true, useClaude: false, realNotion: false };
    expect(banner(facts)).toContain('http://localhost:1/dev/state');
    expect(banner(facts)).toContain('ADMIN-KEY-1');
    expect(banner({ ...facts, randomKey: false })).not.toMatch(/random/);
    expect(banner({ ...facts, randomKey: false })).toMatch(/admin key:\s+ADMIN-KEY-1\s*$/m);
    expect(banner(facts)).toMatch(/admin key:\s+ADMIN-KEY-1\s+\(random/);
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
    const h = await harness({ NOTION_TOKEN: 'ntn_x', DEMO_LINE_MS: '1' }, { script, argv });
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
    expect((await (await fetch(`${server.url}/dev/state`)).json()) as { boardLinks: unknown[] }).toEqual({ boardLinks: [], slackLinks: [] });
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
    const h = await harness({ NOTION_TOKEN: 'ntn_x' }, { script, argv: ['node', 'main.ts', '--demo'] });
    const server = await run(h);
    expect(h.sleeps).toEqual([]);
    expect(text(h)).toContain('--demo');
    expect(server.world.notion.boardLinks).toEqual([]);
  });
});
