/**
 * Steps about the board embedded in a Notion page (ADR-18). They start a second board server in this process (the same local
 * runtime as the suite's, with `frameAncestors` naming the allowed origin) and two pages on other origins that frame a board.
 */
import { Given, Then, When } from '@cucumber/cucumber';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, equal, eventually, http, NotionSimulator, visible } from '../support/harness.js';
import type { Page } from '../support/harness.js';
import { BASE, detectedMeeting, join } from '../support/app.js';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { startLocalServer } from '../../src/local/server.js';
import type { MeetUpWorld } from '../support/world.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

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

interface Embed {
  framed: string;
  allowed: Awaited<ReturnType<typeof framingServer>>;
  other: Awaited<ReturnType<typeof framingServer>>;
  board: Awaited<ReturnType<typeof startLocalServer>>;
  sim: NotionSimulator;
  pageId: string;
  link: { url: string; calloutBlockIds: string[]; embed?: boolean };
  key: string;
  inside: Page;
}
const embed = (world: MeetUpWorld): Embed => world.recall<Embed>('embed');

Given('ボードを枠で表示する別オリジンのページが、許可する側と許可しない側に1つずつ用意されている', async function (this: MeetUpWorld) {
  const state = { framed: '' } as Embed;
  state.allowed = await framingServer(() => state.framed);
  state.other = await framingServer(() => state.framed);
  this.cleanups.push(() => state.allowed.close(), () => state.other.close());
  this.remember('embed', state);
});

Given('埋め込みを有効にし、許可する側のオリジンの枠だけを認めたボードのサーバーが動いている', async function (this: MeetUpWorld) {
  const state = embed(this);
  state.board = await startLocalServer({
    webRoot: path.join(root, 'dist/web'),
    msPerSecond: 200,
    frameAncestors: [state.allowed.origin],
    config: { notionEmbedEnabled: true, pollIntervalSeconds: 1, summarize: { minChars: 1, maxWaitSeconds: 0 } },
  });
  this.cleanups.push(() => state.board.close());
  state.sim = new NotionSimulator(state.board.url);
});

Given('そのサーバーのNotionで{text}の会議ノートの文字起こしが始まっている', async function (this: MeetUpWorld, title: string) {
  embed(this).pageId = (await embed(this).sim.startRecording(title)).pageId;
});

When('そのサーバーにNotionが署名付きの更新通知を届ける', async function (this: MeetUpWorld) {
  equal((await embed(this).sim.notify(embed(this).pageId)).status, 200, 'signed webhook accepted');
});

Then('Notionのページにはボードのリンクと同じリンクの埋め込みブロックが貼られる', async function (this: MeetUpWorld) {
  const state = embed(this);
  const [link] = (await eventually('board link posted', () => state.sim.boardLinks(state.pageId), (found) => found.length === 1)) as Array<Embed['link']>;
  check(link !== undefined && link.embed === true && link.calloutBlockIds.length === 2, `the page got the link and an embed block: ${JSON.stringify(link)}`);
  check(link.url.startsWith(`${state.board.url}/#/m/`), 'the embed carries the board link');
  state.link = link;
  state.key = link.url.slice(link.url.lastIndexOf('/') + 1);
  state.framed = link.url;
});

/* ---------- inside a frame of the allowed origin ---------- */

const frameOf = (page: Page) => page.frameLocator('iframe[title="board"]');

When('許可する側のページを開き、枠の中のボードに{person}として参加する', async function (this: MeetUpWorld, name: string) {
  const state = embed(this);
  state.inside = await this.env.open(state.allowed.origin, { board: false });
  await join(frameOf(state.inside), name);
});

When('ブラウザがサードパーティのストレージを遮断している状態で、許可する側のページを開き、枠の中のボードに{person}として参加する', async function (this: MeetUpWorld, name: string) {
  // A browser that blocks third-party storage throws on the very access to localStorage inside a frame:
  // the framed board still opens (it only cannot remember the display name).
  const blocking = await this.env.context();
  // (A string, not a function: the transpiler would add helpers the page does not have.)
  await blocking.addInitScript(
    "if (window.top !== window) Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('The operation is insecure.', 'SecurityError'); } });",
  );
  const state = embed(this);
  state.inside = await this.env.open(state.allowed.origin, { board: false, context: blocking });
  await join(frameOf(state.inside), name);
});

Then('枠の中のボードのヘッダーに会議名{text}が表示される', async function (this: MeetUpWorld, title: string) {
  await visible(frameOf(embed(this).inside).getByRole('banner').getByRole('heading', { name: title, level: 1 }), 'the board header inside the frame');
});

Then('枠の中のボードのヘッダーに{text}と表示される', async function (this: MeetUpWorld, text: string) {
  await visible(frameOf(embed(this).inside).getByRole('banner').getByText(text), `${text} inside the frame`);
});

Then('枠にはエラーページではなくボードが表示されている', async function (this: MeetUpWorld) {
  check(!(await frameRefused(embed(this).inside)), 'the frame shows the board, not an error page');
});

Then('枠の中のボードは自分のAPIと通信し、どの通信のRefererにも鍵はなく、鍵が現れるURLは枠自身のものだけである', async function (this: MeetUpWorld) {
  const state = embed(this);
  // Nothing the framed board asked for told anybody its key: no Referer carries it, and it is in no URL but the frame's own.
  const recorded = await this.env.recorded();
  check(recorded.some((request) => request.url.startsWith(`${state.board.url}/api/meetings/`)), 'the framed board talked to its own API');
  check(recorded.every((request) => !(request.referer ?? '').includes(state.key)), 'no request carried the key in a Referer');
  check(recorded.filter((request) => request.url.includes(state.key)).every((request) => request.url === state.link.url), 'the key is in no requested URL (a fragment is never sent)');
});

/* ---------- everything else is refused ---------- */

When('許可しない側のページを開く', async function (this: MeetUpWorld) {
  embed(this).inside = await this.env.open(embed(this).other.origin, { board: false });
});

Then('ブラウザはその枠の表示を拒否する', async function (this: MeetUpWorld) {
  await eventually('the frame on another origin to be refused', () => frameRefused(embed(this).inside), (refused) => refused);
});

Then('ほかのオリジンの枠にボードはない', async function (this: MeetUpWorld) {
  equal(await frameOf(embed(this).inside).getByRole('form', { name: '表示名の入力' }).count(), 0, 'no board in the frame of another origin');
});

When('埋め込みを有効にしていないボードの会議を、許可する側のページが枠で表示する', async function (this: MeetUpWorld) {
  const state = embed(this);
  state.framed = (await detectedMeeting('N2 埋め込みなし')).url;
  state.inside = await this.env.open(state.allowed.origin, { board: false });
});

Then('ブラウザは許可する側の枠でもその表示を拒否する', async function (this: MeetUpWorld) {
  await eventually('the frame of a board without the option to be refused', () => frameRefused(embed(this).inside), (refused) => refused);
});

Then('埋め込みを有効にしていないボードは、どんな枠も禁じている', async function () {
  equal((await http('GET', `${BASE}/`)).headers['x-frame-options'], 'DENY', 'without the option the board forbids every frame');
});

Then('埋め込みを有効にしたサーバーでも、APIの応答はどんな枠も禁じている', async function (this: MeetUpWorld) {
  equal((await http('GET', `${embed(this).board.url}/api/meetings/x`)).headers['x-frame-options'], 'DENY', 'with the option, API answers still forbid every frame');
});
