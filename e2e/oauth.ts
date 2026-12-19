/**
 * The public Notion connection (OAuth): O1 a customer connects a Notion workspace in the browser, and from
 * then on what Notion reports of that workspace is that customer's org's and nobody else's.
 *
 * Notion is played by the local server's simulator: its authorize page (`/dev/notion/oauth/authorize`,
 * which consents at once for the workspace named in `workspace`) and its token endpoint; the real install
 * routes, the real OAuth client, the real webhook route and the real gateway run against it. Every
 * customer workspace is a simulated Notion of its own that only a token issued by an install opens: a
 * board link found in it was written with that org's token.
 */
import { randomUUID } from 'node:crypto';
import { check, equal, eventually, http, visible } from './harness.js';
import type { BoardLink, BrowserContext, Line, Page } from './harness.js';
import { BASE, LINE, boardWhere, cardOf, lines, parseBoardUrl, sim, snapshot, type Env, type Scenario } from './world.js';

const COOKIE = '__Host-meetup-oauth';

/** A dev request about a customer's simulated workspace. */
async function dev(pathname: string, body: Record<string, unknown>): Promise<Record<string, any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const answer = await http('POST', `${BASE}${pathname}`, body);
  check(answer.status === 200, `POST ${pathname} answered ${answer.status}: ${JSON.stringify(answer.body)}`);
  return answer.body as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
}
const linksIn = async (workspace: string): Promise<BoardLink[]> => (await dev('/dev/workspace/state', { workspace })).boardLinks as BoardLink[];
/** Notion's signed event for the page, naming the workspace; resolves with what the webhook route did with it. */
const notify = async (workspace: string, pageId: string): Promise<string> => {
  const delivered = await dev('/dev/webhook', { pageId, workspace });
  equal(delivered.status, 200, 'the signed event is accepted');
  equal(delivered.event.workspace_id, workspace, 'the event names its workspace');
  return delivered.response.result as string;
};

/**
 * The user of `workspace` consents at the simulated Notion in this browser context: the context is where the
 * state cookie lives. (The simulator's authorize page is told the workspace through its query; a real Notion
 * asks the user.) Resolves with the page the browser ended on.
 */
async function connectInBrowser(env: Env, context: BrowserContext, workspace: string): Promise<Page> {
  // The first step with the context's own HTTP client (it shares the browser's cookies), so that the redirect
  // to Notion can be given the workspace before the browser follows it.
  const started = await context.request.get(`${BASE}/oauth/notion/start`, { maxRedirects: 0 });
  equal(started.status(), 302, 'the install starts with a redirect to Notion');
  const cookies = (await context.cookies()) as Array<{ name: string; httpOnly: boolean; secure: boolean; sameSite: string; path: string }>;
  const cookie = cookies.find((found) => found.name === COOKIE);
  check(cookie, 'the browser holds the state cookie');
  equal([cookie.httpOnly, cookie.secure, cookie.sameSite, cookie.path], [true, true, 'Lax', '/'], 'the state cookie is HttpOnly, Secure, SameSite=Lax, for the whole host');
  return env.open(`${started.headers().location}&workspace=${workspace}`, { context, board: false });
}

export const oauth: Scenario[] = [
  {
    id: 'O1',
    title: 'public Notion connection: a workspace connected in the browser gets its boards in its own org with its own token; a forged callback connects nothing; events of another workspace never touch it',
    async run(env) {
      const [workspaceA, workspaceB] = [randomUUID(), randomUUID()];

      // --- A's admin connects the workspace, in a browser.
      const contextA = await env.context();
      const connected = await connectInBrowser(env, contextA, workspaceA);
      equal(connected.url(), `${BASE}/connected.html`, 'the browser ends on the page that says it worked, with nothing in its URL');
      await visible(connected.getByRole('heading', { name: '接続できました', level: 1 }), 'the "connected" page');
      const cookies = (await contextA.cookies()) as Array<{ name: string }>;
      check(!cookies.some((cookie) => cookie.name === COOKIE), 'the state cookie is gone once the install is over');
      const chain = (await env.recorded()).filter((request) => request.page === 1).map((request) => new URL(request.url));
      const callback = chain.find((url) => url.pathname === '/oauth/notion/callback');
      check(callback, 'the browser came back from Notion to the callback');
      check(callback.searchParams.get('code'), 'with a code');
      const state = callback.searchParams.get('state') ?? '';
      check(state.length >= 22, 'the state has at least 128 bits (22 base64url characters)');
      for (const request of await env.recorded()) {
        if (new URL(request.url).pathname !== '/oauth/notion/callback') check(!String(request.referer).includes('code='), `no request carries the callback URL as its referrer: ${request.url}`);
      }

      // --- A meeting is recorded in A's workspace: Notion's event creates its board, linked in A's workspace.
      const { pageId, blockId } = await dev('/dev/meetings', { workspace: workspaceA, title: '顧客 A の定例' });
      equal(await notify(workspaceA, pageId), 'page_changed', "the event of A's workspace is acted on");
      const [linkA] = await eventually("the board link in A's workspace", () => linksIn(workspaceA), (links) => links.length === 1);
      equal([linkA?.pageId, linkA?.blockId], [pageId, blockId], 'the link is on the page of the meeting');
      equal(await sim.boardLinks(pageId), [], "nothing was written to the deployment's own Notion workspace");
      const meetingA = parseBoardUrl((linkA as BoardLink).url);
      equal((await snapshot(meetingA)).meeting.status, 'live', "A's board is live");

      // The transcript is read from A's workspace (with A's token): what is said there becomes cards, live.
      const board = await env.open((linkA as BoardLink).url, { name: '佐藤', view: 'outline' });
      await visible(board.getByRole('banner').getByRole('heading', { name: '顧客 A の定例', level: 1 }), "the board header shows the title of A's meeting");
      for (const line of lines(1, LINE.issue1) as Line[]) await dev('/dev/transcript', { workspace: workspaceA, blockId, ...line });
      await boardWhere(meetingA, "the lines said in A's workspace digested", cardOf(LINE.issue1));

      // --- Somebody forges a callback for B: consent given elsewhere, opened in a browser that never began an install.
      const started = await fetch(`${BASE}/oauth/notion/start`, { redirect: 'manual' });
      const consent = await fetch(`${started.headers.get('location')}&workspace=${workspaceB}`, { redirect: 'manual' });
      const forged = consent.headers.get('location') as string;
      check(new URL(forged).searchParams.get('code'), 'the simulated Notion issued a code for B');
      const victim = await env.open(forged, { board: false });
      equal(victim.url(), `${BASE}/connect-failed.html`, 'a callback without the state cookie of this browser ends on the page that says it did not work');
      await visible(victim.getByRole('heading', { level: 1 }), 'the "not connected" page');

      // --- B's workspace is not connected: its events are nobody's, even for the very ids of A's meeting.
      await dev('/dev/meetings', { workspace: workspaceB, pageId, blockId, title: '顧客 B の定例' });
      const before = await snapshot(meetingA);
      equal(await notify(workspaceB, pageId), 'ignore', 'the event of a workspace that no org connected is ignored');
      equal(await linksIn(workspaceB), [], "nothing was written to B's workspace");
      equal(await linksIn(workspaceA), [linkA], "A's workspace is as it was");
      equal((await snapshot(meetingA)).meeting.revision, before.meeting.revision, "A's board is as it was");

      // --- B connects (in its own browser): the same page and block ids get a board of their own, in B's org.
      const contextB = await env.context();
      equal((await connectInBrowser(env, contextB, workspaceB)).url(), `${BASE}/connected.html`, 'B is connected');
      equal(await notify(workspaceB, pageId), 'page_changed', "the event of B's workspace is acted on now");
      const [linkB] = await eventually("the board link in B's workspace", () => linksIn(workspaceB), (links) => links.length === 1);
      const meetingB = parseBoardUrl((linkB as BoardLink).url);
      check(meetingB.meetingId !== meetingA.meetingId, 'the same block id in two workspaces is two meetings');
      equal((await snapshot(meetingB)).meeting.title, '顧客 B の定例', "B's board is of B's meeting");
      equal((await http('GET', `${BASE}/api/meetings/${meetingB.meetingId}`, undefined, { authorization: `Bearer ${meetingA.key}` })).status, 404, "A's key opens nothing of B");
      equal(await linksIn(workspaceA), [linkA], "A's workspace still has its one link");

      // --- What happens in one workspace stays there: A's recording ends, B's goes on.
      await dev('/dev/end', { workspace: workspaceA, blockId });
      await boardWhere(meetingA, "A's meeting ended", (found) => found.meeting.status === 'ended');
      await visible(board.getByRole('banner').getByText('終了', { exact: true }), 'the board shows that the meeting ended');
      equal((await snapshot(meetingB)).meeting.status, 'live', "B's meeting is still live");
      await dev('/dev/end', { workspace: workspaceB, blockId });
      await boardWhere(meetingB, "B's meeting ended", (found) => found.meeting.status === 'ended');
    },
  },
];
