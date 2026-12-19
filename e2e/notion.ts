/**
 * Notion as the place a meeting lives in: N1 the results of a meeting are written into its Notion page and
 * kept true afterwards; N2 the board shown inside the Notion page (the embedded board, ADR-18): it renders
 * in a frame of an allowed origin and nowhere else.
 *
 * N2 needs a board server that is deployed "with the embedded board" and pages on other origins that frame
 * it. It starts them itself, in this process, on loopback ports: the board server is the same local runtime
 * as the suite's, with `frameAncestors` naming ONE of the two framing origins. (Origins that differ only in
 * their port are different origins, which is all `frame-ancestors` looks at; they are the same site, so the
 * scenario says nothing about third-party storage partitioning. See ADR-18 for that.)
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RESULTS_HEADING } from '../src/core/results.js';
import type { NoteBlock } from '../src/core/results.js';
import { startLocalServer } from '../src/local/server.js';
import { NotionSimulator, check, equal, eventually, http, visible } from './harness.js';
import type { Page } from './harness.js';
import { BASE, LINE, byText, cardOf, cardText, detectedMeeting, issueBlock, join, lines, op, sim, snapshot, speak, boardWhere, type Scenario } from './world.js';
import { DEMO_SCRIPT } from '../src/local/demo-script.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ISSUE1 = cardText(LINE.issue1);

export interface PageBlock {
  id: string;
  block: NoteBlock;
  ours: boolean;
}

/** The blocks at the end of a simulated Notion page (what the app wrote there, and what others did). */
export async function pageBlocks(baseUrl: string, pageId: string): Promise<PageBlock[]> {
  const { body } = await http('GET', `${baseUrl}/dev/state`);
  return ((body.pages as Record<string, PageBlock[]>)[pageId] ?? []) as PageBlock[];
}

export const textsOf = (blocks: PageBlock[]): string[] => blocks.map((entry) => entry.block.text);
export const sections = (blocks: PageBlock[]): number => blocks.filter((entry) => entry.block.type === 'heading' && entry.block.text === RESULTS_HEADING).length;

/** A page on its own origin that shows `src()` in a frame, like a Notion page shows an embed block. */
export async function framingServer(src: () => string): Promise<{ origin: string; close(): Promise<void> }> {
  const server: Server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(`<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>framing page</title></head><body><h1>meeting note</h1><iframe title="board" src="${src()}" width="1200" height="800"></iframe></body></html>`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

/** Whether the frame of the framing page was refused by the browser (it shows the browser's error page, not the board). */
export async function frameRefused(page: Page): Promise<boolean> {
  const [, frame] = page.frames() as Array<{ url(): string }>;
  return frame !== undefined && frame.url().startsWith('chrome-error://');
}

export const notion: Scenario[] = [
  {
    id: 'N1',
    title: 'results in Notion: when the meeting ends its summary, decisions, open issues and actions are written into the page once, and rewritten in place when the board changes afterwards',
    async run(env) {
      const meeting = await detectedMeeting(DEMO_SCRIPT.title);
      await speak(meeting, lines(1, LINE.action1), cardOf(LINE.action1));
      const page = await env.open(meeting, { name: '佐藤', view: 'outline' });
      await issueBlock(page, ISSUE1).getByRole('group', { name: '決定の確認' }).getByRole('button', { name: '確定' }).click();
      await boardWhere(meeting, 'the decision is confirmed', (board) => byText(board, ISSUE1).status === 'decided');
      equal(await pageBlocks(BASE, meeting.pageId), [], 'nothing is written to the page while the meeting is live');

      await sim.stopRecording(meeting.blockId);
      const ended = await boardWhere(meeting, 'the meeting ended', (board) => board.meeting.status === 'ended');
      const written = await eventually('the results section in the Notion page', () => pageBlocks(BASE, meeting.pageId), (blocks) => sections(blocks) === 1);
      check(written.every((entry) => entry.ours), 'every block of the section is one the app created');
      const texts = textsOf(written);
      equal(texts[0], RESULTS_HEADING, 'the section starts with its marker');
      check(texts.includes(ended.meeting.summary.replace(/\s+/g, ' ').trim()), `the final summary is in the section: ${JSON.stringify(texts)}`);
      for (const title of ['決定事項', '未決事項', 'アクション']) check(texts.includes(title), `the section has the list ${title}`);
      const decision = texts.find((text) => text.startsWith(`${ISSUE1} → `));
      check(decision !== undefined && !decision.includes('（仮決定）'), `the confirmed decision is listed with what was chosen: ${JSON.stringify(texts)}`);
      const todos = written.filter((entry) => entry.block.type === 'todo');
      check(todos.some((entry) => entry.block.text.startsWith(cardText(LINE.action1))), `the action is a to-do of the page: ${JSON.stringify(todos)}`);
      check(!JSON.stringify(written).includes(meeting.key), 'the section does not repeat the key of the board link');
      equal((await sim.boardLinks(meeting.pageId)).length, 1, 'the page still has its one board link');

      // After the meeting somebody reopens the decision and adds an action: the section follows, in place.
      const issue = byText(await snapshot(meeting), ISSUE1);
      equal((await op(meeting, { op: 'update', id: issue.id, baseVersion: issue.version, fields: { status: 'converging' } })).status, 200, 'the decision is reopened after the end');
      equal((await op(meeting, { op: 'add', kind: 'action_item', text: '会議後に足した宿題', owner: '田中', due: '金曜' })).status, 200, 'an action is added after the end');
      const rewritten = await eventually(
        'the section rewritten for the changed board',
        () => pageBlocks(BASE, meeting.pageId),
        (blocks) => textsOf(blocks).includes('会議後に足した宿題（担当：田中、期限：金曜）'),
        30_000,
      );
      equal(sections(rewritten), 1, 'still exactly one results section in the page');
      check(!rewritten.some((entry) => written.some((old) => old.id === entry.id)), 'the blocks of the earlier section are gone');
      check(textsOf(rewritten).some((text) => text.startsWith(`${ISSUE1}（収束中）`)), `the reopened decision is listed as open again: ${JSON.stringify(textsOf(rewritten))}`);
      check(!textsOf(rewritten).some((text) => text.startsWith(`${ISSUE1} → `)), 'and no longer as a decision');
    },
  },
  {
    id: 'N2',
    title: 'embedded board: with the option on, the Notion page gets an embed block and the board renders in a frame of the allowed origin; any other origin, and a board without the option, is refused',
    async run(env) {
      let framed = '';
      const allowed = await framingServer(() => framed);
      const other = await framingServer(() => framed);
      const board = await startLocalServer({
        webRoot: path.join(root, 'dist/web'),
        msPerSecond: 200,
        frameAncestors: [allowed.origin],
        config: { notionEmbedEnabled: true, pollIntervalSeconds: 1, summarize: { minChars: 1, maxWaitSeconds: 0 } },
      });
      try {
        const embedSim = new NotionSimulator(board.url);
        const { pageId } = await embedSim.startRecording('N2 埋め込み定例');
        equal((await embedSim.notify(pageId)).status, 200, 'signed webhook accepted');
        const [link] = (await eventually('board link posted', () => embedSim.boardLinks(pageId), (found) => found.length === 1)) as Array<{ url: string; calloutBlockIds: string[]; embed?: boolean }>;
        check(link !== undefined && link.embed === true && link.calloutBlockIds.length === 2, `the page got the link and an embed block: ${JSON.stringify(link)}`);
        check(link.url.startsWith(`${board.url}/#/m/`), 'the embed carries the board link');
        const key = link.url.slice(link.url.lastIndexOf('/') + 1);
        framed = link.url;

        // In a frame of the allowed origin the board works: join, see the meeting, and edit.
        const inside = await env.open(allowed.origin, { board: false });
        const frame = inside.frameLocator('iframe[title="board"]');
        await join(frame, '佐藤');
        await visible(frame.getByRole('banner').getByRole('heading', { name: 'N2 埋め込み定例', level: 1 }), 'the board header inside the frame');
        await visible(frame.getByRole('banner').getByText('LIVE'), 'the LIVE pill inside the frame');
        check(!(await frameRefused(inside)), 'the frame shows the board, not an error page');
        // Nothing the framed board asked for told anybody its key: no Referer carries it, and it is in no URL but the frame's own.
        const recorded = await env.recorded();
        check(recorded.some((request) => request.url.startsWith(`${board.url}/api/meetings/`)), 'the framed board talked to its own API');
        check(recorded.every((request) => !(request.referer ?? '').includes(key)), 'no request carried the key in a Referer');
        check(recorded.filter((request) => request.url.includes(key)).every((request) => request.url === link.url), 'the key is in no requested URL (a fragment is never sent)');

        // A browser that blocks third-party storage throws on the very access to localStorage inside a frame:
        // the framed board still opens (it only cannot remember the display name).
        const blocking = await env.context();
        // (A string, not a function: the suite's transpiler would add helpers the page does not have.)
        await blocking.addInitScript(
          "if (window.top !== window) Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('The operation is insecure.', 'SecurityError'); } });",
        );
        const noStorage = await env.open(allowed.origin, { board: false, context: blocking });
        const blockedFrame = noStorage.frameLocator('iframe[title="board"]');
        await join(blockedFrame, '鈴木');
        await visible(blockedFrame.getByRole('banner').getByRole('heading', { name: 'N2 埋め込み定例', level: 1 }), 'the board header inside a frame without storage');

        // Any other origin is refused by the browser.
        env.allowConsole(/frame-ancestors|Refused to (frame|display)|X-Frame-Options/i);
        const outside = await env.open(other.origin, { board: false });
        await eventually('the frame on another origin to be refused', () => frameRefused(outside), (refused) => refused);
        equal(await outside.frameLocator('iframe[title="board"]').getByRole('form', { name: '表示名の入力' }).count(), 0, 'no board in the frame of another origin');

        // A board that is not deployed with the option (the suite's own server) is refused everywhere, the allowed origin included.
        framed = (await detectedMeeting('N2 埋め込みなし')).url;
        const strict = await env.open(allowed.origin, { board: false });
        await eventually('the frame of a board without the option to be refused', () => frameRefused(strict), (refused) => refused);
        equal((await http('GET', `${BASE}/`)).headers['x-frame-options'], 'DENY', 'without the option the board forbids every frame');
        equal((await http('GET', `${board.url}/api/meetings/x`)).headers['x-frame-options'], 'DENY', 'with the option, API answers still forbid every frame');
      } finally {
        await Promise.all([board.close(), allowed.close(), other.close()]);
      }
    },
  },
];
