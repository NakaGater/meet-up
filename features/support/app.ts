/**
 * What the steps talk to: the server (started by bdd/run.mjs), the Notion simulator, the demo meeting, the
 * locators of the board, and `Env` - one per scenario - which owns the browser contexts of that scenario and
 * fails it on anything unexpected: console errors, uncaught page exceptions, JavaScript dialogs, server errors.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BoardItem, BoardSnapshot, HumanOp } from '../../src/core/types.js';
import { DEMO_SCRIPT } from '../../src/local/demo-script.js';
import { NotionSimulator, check, equal, eventually, http, visible } from './harness.js';
import type { Browser, BrowserContext, Json, Line, Locator, Page } from './harness.js';

export const BASE = process.env.E2E_BASE_URL as string;
export const ADMIN_KEY = process.env.E2E_ADMIN_KEY as string;
const SERVER_LOG = process.env.E2E_SERVER_LOG as string;
check(BASE && ADMIN_KEY && SERVER_LOG, 'E2E_BASE_URL, E2E_ADMIN_KEY and E2E_SERVER_LOG are set (run through `npm run bdd`)');

export const sim = new NotionSimulator(BASE);

/* ---------- the demo meeting ---------- */

/** Lines `from`..`to` of the demo meeting (1-based, inclusive). */
export const lines = (from: number, to: number = from): Line[] => DEMO_SCRIPT.lines.slice(from - 1, to);
/** The text of the card a line becomes: the line without its closing full stop. */
export const cardText = (n: number): string => (DEMO_SCRIPT.lines[n - 1] as Line).text.replace(/[。.]+$/, '');

/** Demo lines whose cards the tests refer to. */
export const LINE = {
  issue1: 2,
  optionA: 4,
  optionB: 5,
  proA: 6,
  conA: 7,
  fact: 9,
  risk: 13,
  decideA: 14,
  action1: 15,
  issue2: 17,
  conMail: 21,
  decideBoth: 23,
  open2: 25,
} as const;

/* ---------- meetings ---------- */

export interface Meeting {
  pageId: string;
  blockId: string;
  meetingId: string;
  key: string;
  /** The board link as posted into Notion: `<base>/#/m/<meetingId>/<key>`. */
  url: string;
}

export function parseBoardUrl(url: string): { meetingId: string; key: string } {
  const found = /^(.+)\/#\/m\/([^/]+)\/([^/]+)$/.exec(url);
  check(found, `board URL has the form <base>/#/m/<meetingId>/<key>: ${url}`);
  equal(found[1], BASE, 'board URL points at this server');
  return { meetingId: found[2] as string, key: found[3] as string };
}

/** Records a simulated Notion meeting and lets the app detect it through the signed webhook. */
export async function detectedMeeting(title: string): Promise<Meeting> {
  const { pageId, blockId } = await sim.startRecording(title);
  equal((await sim.notify(pageId)).status, 200, 'signed webhook accepted');
  const links = await eventually(`board link posted for "${title}"`, () => sim.boardLinks(pageId), (found) => found.length > 0);
  equal(links.length, 1, 'exactly one board link posted into the Notion page');
  const url = (links[0] as { url: string }).url;
  return { pageId, blockId, url, ...parseBoardUrl(url) };
}

/** A Slack huddle whose board link the app replied with in the huddle thread. */
export interface Huddle {
  channelId: string;
  messageTs: string;
  meetingId: string;
  key: string;
  url: string;
}

async function slackDev(pathname: string, body: unknown): Promise<Json['body']> {
  const answer = await http('POST', `${BASE}${pathname}`, body);
  check(answer.status === 200, `POST ${pathname} answered ${answer.status}: ${JSON.stringify(answer.body)}`);
  return answer.body;
}

/** The board links the app replied with, per huddle thread, as the Slack simulator holds them. */
export async function slackLinks(huddle: { channelId: string; messageTs: string }): Promise<string[]> {
  const { body } = await http('GET', `${BASE}/dev/state`);
  return (body.slackLinks as Array<{ channelId: string; messageTs: string; text: string }>)
    .filter((reply) => reply.channelId === huddle.channelId && reply.messageTs === huddle.messageTs)
    .map((reply) => /https?:\/\/\S+/.exec(reply.text)?.[0] ?? '');
}

/** Starts a Slack huddle; the app detects it from the signed event and replies with the board link in the thread. */
export async function startHuddle(options: { name?: string; notes?: 'file' | 'canvas' | 'canvas_info' | 'off'; late?: boolean } = {}): Promise<Huddle> {
  const started = (await slackDev('/dev/slack/huddles', options)) as { channelId: string; messageTs: string; status: number };
  equal(started.status, 200, 'the signed Slack event was accepted');
  const links = await eventually('the board link replied in the huddle thread', () => slackLinks(started), (found) => found.length > 0);
  equal(links.length, 1, 'exactly one board link replied in the huddle thread');
  const url = links[0] as string;
  return { channelId: started.channelId, messageTs: started.messageTs, url, ...parseBoardUrl(url) };
}

/** Lines said in the huddle. */
export async function huddleSay(huddle: Huddle, ...spoken: Line[]): Promise<void> {
  for (const line of spoken) await slackDev('/dev/slack/transcript', { channelId: huddle.channelId, messageTs: huddle.messageTs, ...line });
}

export async function endHuddle(huddle: Huddle): Promise<void> {
  await slackDev('/dev/slack/end', { channelId: huddle.channelId, messageTs: huddle.messageTs });
}

export const authHeader = (key: string): Record<string, string> => ({ authorization: `Bearer ${key}` });

export async function snapshot(meeting: { meetingId: string; key: string }): Promise<BoardSnapshot> {
  const answer = await http('GET', `${BASE}/api/meetings/${meeting.meetingId}`, undefined, authHeader(meeting.key));
  equal(answer.status, 200, `snapshot of ${meeting.meetingId} readable`);
  return answer.body as BoardSnapshot;
}

/** Waits until the stored board satisfies `accept` (what the AI has digested so far). */
export async function boardWhere(meeting: { meetingId: string; key: string }, what: string, accept: (board: BoardSnapshot) => boolean): Promise<BoardSnapshot> {
  return eventually(what, () => snapshot(meeting), accept);
}

export const live = (board: BoardSnapshot, kind?: BoardItem['kind']): BoardItem[] =>
  board.items.filter((item) => !item.deleted && (kind === undefined || item.kind === kind));
export const byText = (board: BoardSnapshot, text: string): BoardItem => {
  const found = board.items.find((item) => !item.deleted && item.text === text);
  check(found, `a card "${text}" is on the board`);
  return found;
};

/** Speaks the lines and waits until the AI has digested them (`done` holds for the stored board). */
export async function speak(meeting: Meeting, spoken: Line[], done: (board: BoardSnapshot) => boolean, what = 'the spoken lines digested'): Promise<string[]> {
  const ids = await sim.say(meeting.blockId, ...spoken);
  await boardWhere(meeting, what, done);
  return ids;
}

const hasCard = (n: number) => (board: BoardSnapshot): boolean => board.items.some((item) => !item.deleted && item.text === cardText(n));
/** Waits for the card of demo line `n` to be on the board. */
export const cardOf = hasCard;
export const decisionMade = (board: BoardSnapshot): boolean => live(board, 'issue').some((issue) => issue.status === 'tentative' || issue.status === 'decided');

/** Direct API write, as a participant's browser would do it. */
export async function op(meeting: Meeting, humanOp: HumanOp, editor = 'api'): Promise<Json> {
  return http('POST', `${BASE}/api/meetings/${meeting.meetingId}/ops`, { editor, op: humanOp }, authHeader(meeting.key));
}

/* ---------- per-scenario environment ---------- */

export const DESKTOP = { viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 };
export const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
export type ViewName = 'map' | 'focus' | 'outline';
export const VIEW_LABEL: Record<ViewName, string> = { map: 'マップ', focus: 'フォーカス', outline: 'アウトライン' };

export interface Recorded {
  page: number;
  method: string;
  url: string;
  referer: string | undefined;
}

export interface OpenOptions {
  /** Display name to join with (the name form is filled in); omit when the context already has one. */
  name?: string;
  view?: ViewName;
  device?: typeof DESKTOP | typeof PHONE;
  /** Join with this context (shares localStorage and permissions) instead of a fresh one. */
  context?: BrowserContext;
  colorScheme?: 'light' | 'dark';
  /** The browser's language (default ja-JP). */
  locale?: string;
  /** Do not wait for the board (the link is expected to lead somewhere else). */
  board?: boolean;
  /** Install the observer that notes whether the page ever showed 再接続中… (window.__sawReconnecting). */
  watchReconnect?: boolean;
}

export class Env {
  private readonly contexts: BrowserContext[] = [];
  private readonly pages: Page[] = [];
  private readonly problems: string[] = [];
  private readonly allowed: RegExp[] = [];
  private readonly pending: Array<Promise<void>> = [];
  readonly requests: Recorded[] = [];
  private readonly logOffset = readFileSync(SERVER_LOG, 'utf8').length;

  constructor(private readonly browser: Browser) {}

  /** Console errors matching `pattern` are expected in this scenario (e.g. the 404 of a wrong key). */
  allowConsole(pattern: RegExp): void {
    this.allowed.push(pattern);
  }

  async context(options: Pick<OpenOptions, 'device' | 'colorScheme' | 'locale'> = {}): Promise<BrowserContext> {
    const context = await this.browser.newContext({ locale: options.locale ?? 'ja-JP', timezoneId: 'Asia/Tokyo', colorScheme: options.colorScheme ?? 'light', ...(options.device ?? DESKTOP) });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
    this.contexts.push(context);
    return context;
  }

  private watch(page: Page, index: number): void {
    page.on('console', (message: { type(): string; text(): string }) => {
      if (message.type() !== 'error') return;
      const text = message.text();
      if (!this.allowed.some((pattern) => pattern.test(text))) this.problems.push(`console error on page ${index}: ${text}`);
    });
    page.on('pageerror', (error: Error) => this.problems.push(`uncaught exception on page ${index}: ${error.stack ?? error}`));
    page.on('dialog', (dialog: { type(): string; message(): string; dismiss(): Promise<void> }) => {
      this.problems.push(`unexpected JavaScript ${dialog.type()} dialog on page ${index}: ${dialog.message()}`);
      void dialog.dismiss();
    });
    page.on('request', (request: { method(): string; url(): string; allHeaders(): Promise<Record<string, string>> }) => {
      const record: Recorded = { page: index, method: request.method(), url: request.url(), referer: undefined };
      this.requests.push(record);
      this.pending.push(
        request.allHeaders().then(
          (headers) => void (record.referer = headers.referer),
          () => undefined,
        ),
      );
    });
    page.on('websocket', (socket: { url(): string }) => this.requests.push({ page: index, method: 'WS', url: socket.url(), referer: undefined }));
  }

  /** Opens a board link in a (new) browser context; joins with `name` when given. */
  async open(target: { url: string } | string, options: OpenOptions = {}): Promise<Page> {
    const context = options.context ?? (await this.context(options));
    const page: Page = await context.newPage();
    this.pages.push(page);
    this.watch(page, this.pages.length);
    if (options.watchReconnect) {
      await page.addInitScript(() => {
        const w = window as unknown as { __sawReconnecting: boolean };
        w.__sawReconnecting = false;
        new MutationObserver(() => {
          if ([...document.querySelectorAll('[role="status"]')].some((node) => (node.textContent ?? '').includes('再接続中'))) w.__sawReconnecting = true;
        }).observe(document, { subtree: true, childList: true, characterData: true });
      });
    }
    const url = typeof target === 'string' ? target : target.url;
    await page.goto(options.view ? `${url}/${options.view}` : url);
    if (options.name) await join(page, options.name);
    if (options.board !== false) {
      await visible(page.getByRole('banner').getByRole('heading', { level: 1 }), 'the board header (meeting title)');
    }
    return page;
  }

  /** Everything the pages requested so far (headers resolved). */
  async recorded(): Promise<Recorded[]> {
    await Promise.all(this.pending);
    return this.requests;
  }

  /** Problems recorded so far: browser console, exceptions, dialogs, and errors the server logged. */
  problemsSoFar(): string[] {
    const server = readFileSync(SERVER_LOG, 'utf8')
      .slice(this.logOffset)
      .split('\n')
      .filter((line) => /"level":"error"/.test(line))
      .map((line) => `server error: ${line}`);
    return [...this.problems, ...server];
  }

  async screenshotFailures(dir: string, id: string, mkdir: (path: string) => void, log: (line: string) => void): Promise<void> {
    mkdir(dir);
    for (const [index, page] of this.pages.entries()) {
      const file = `${dir}/${id}-page${index + 1}.png`;
      const done = await page.screenshot({ path: file, fullPage: true }).then(() => true, () => false);
      if (done) log(`      failure screenshot ${file}`);
    }
  }

  async close(): Promise<void> {
    await Promise.all(this.contexts.splice(0).map((context) => context.close().catch(() => undefined)));
  }
}

/* ---------- page helpers (role / label / text locators only) ---------- */

/** Fills in the name form that stands before every board for a new browser profile. */
export async function join(page: Page, name: string): Promise<void> {
  const form = page.getByRole('form', { name: /^(表示名の入力|Enter your name)$/ });
  await visible(form, 'the display-name form');
  await form.getByRole('textbox', { name: /^(表示名|Your name)$/ }).fill(name);
  await form.getByRole('button', { name: /^(参加する|Join)$/ }).click();
}

export const escapeRe = (text: string): RegExp['source'] => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The view the page shows (the `main` landmark carries its name). */
export const viewLabel = (page: Page, view: ViewName): Locator => page.getByRole('main', { name: VIEW_LABEL[view], exact: true });
/** Top-bar view switch. */
export const viewButton = (page: Page, view: ViewName): Locator => page.getByRole('navigation', { name: '表示の切り替え' }).getByRole('button', { name: VIEW_LABEL[view], exact: true });
/** A card by kind word and exact text (the article's accessible name is 「種類：本文」). */
export const card = (page: Page, kind: string, text: string): Locator => page.getByRole('article', { name: `${kind}：${text}`, exact: true });
/** The outline's block for an issue (named 「論点 n：問い」), found by its question. */
export const issueBlock = (page: Page, question: string): Locator => page.getByRole('region', { name: new RegExp(`^論点 \\d+：${escapeRe(question)}$`) });
export const topicBlock = (page: Page, title: string): Locator => page.getByRole('region', { name: new RegExp(`^議題 \\d+：${escapeRe(title)}$`) });
/** An issue frame on the map (named 「論点：問い」). */
export const issueFrame = (page: Page, question: string): Locator => page.getByRole('group', { name: `論点：${question}`, exact: true });

/** Waits until the locator's bounding box stopped moving (camera glides, layout animations). */
export async function settled(locator: Locator, what: string): Promise<{ x: number; y: number; width: number; height: number }> {
  let previous = '';
  const box = await eventually(
    `${what} to stand still`,
    async () => {
      const current = (await locator.first().boundingBox()) as { x: number; y: number; width: number; height: number } | null;
      const key = JSON.stringify(current);
      const same = current !== null && key === previous;
      previous = key;
      return same ? current : null;
    },
    (value) => value !== null,
  );
  return box as { x: number; y: number; width: number; height: number };
}

export async function clipboardText(page: Page): Promise<string> {
  return page.evaluate(() => navigator.clipboard.readText());
}

/** Where the documentation screenshots go (E2E_SHOTS_DIR overrides, so that CI does not rewrite tracked files). */
export const SHOTS = process.env.E2E_SHOTS_DIR ?? path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'), 'docs/assets/screenshots');
