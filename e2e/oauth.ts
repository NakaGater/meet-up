/**
 * Sign in with Notion (the public connection, OAuth): O1 a person signs in in the browser and gets an
 * account, registers a page, and from then on a meeting note that starts in that page gets its board, read
 * and written with that person's own connection; a second account, even one in the same Notion workspace,
 * cannot take the page.
 *
 * Notion is played by the local server's simulator: its authorize page (`/dev/notion/oauth/authorize`,
 * which consents at once for the workspace and the user named in its query) and its token endpoint; the
 * real sign-in routes, the real OAuth client, the real session routes, the real webhook route and the real
 * gateway run against it. A customer workspace is a simulated Notion that only a token issued by a sign-in
 * opens: a board link found in it was written with such a token.
 */
import { randomUUID } from 'node:crypto';
import { check, equal, eventually, http, visible } from './harness.js';
import type { BoardLink, BrowserContext, Line, Page } from './harness.js';
import { BASE, LINE, boardWhere, cardOf, lines, parseBoardUrl, sim, snapshot, type Env, type Scenario } from './world.js';

export const COOKIE = '__Host-meetup-oauth';
export const SESSION = '__Host-meetup-session';
export type Cookie = { name: string; value: string; httpOnly: boolean; secure: boolean; sameSite: string; path: string; expires: number };

/** A dev request about a customer's simulated workspace. */
export async function dev(pathname: string, body: Record<string, unknown>): Promise<Record<string, any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const answer = await http('POST', `${BASE}${pathname}`, body);
  check(answer.status === 200, `POST ${pathname} answered ${answer.status}: ${JSON.stringify(answer.body)}`);
  return answer.body as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
}
export const linksIn = async (workspace: string): Promise<BoardLink[]> => (await dev('/dev/workspace/state', { workspace })).boardLinks as BoardLink[];
/** Notion's signed event for the page, naming the workspace; resolves with what the webhook route did with it. */
export const notify = async (workspace: string, pageId: string): Promise<string> => {
  const delivered = await dev('/dev/webhook', { pageId, workspace });
  equal(delivered.status, 200, 'the signed event is accepted');
  equal(delivered.event.workspace_id, workspace, 'the event names its workspace');
  return delivered.response.result as string;
};

/**
 * `user` of `workspace` consents at the simulated Notion in this browser context: the context is where the
 * cookies live. (The simulator's authorize page is told who and where through its query; a real Notion
 * asks the user.) Resolves with the page the browser ended on.
 */
export async function signInInBrowser(env: Env, context: BrowserContext, workspace: string, user: string): Promise<Page> {
  // The first step with the context's own HTTP client (it shares the browser's cookies), so that the redirect
  // to Notion can be given the workspace before the browser follows it.
  const started = await context.request.get(`${BASE}/oauth/notion/start`, { maxRedirects: 0 });
  equal(started.status(), 302, 'the sign-in starts with a redirect to Notion');
  const cookie = ((await context.cookies()) as Cookie[]).find((found) => found.name === COOKIE);
  check(cookie, 'the browser holds the state cookie');
  equal([cookie.httpOnly, cookie.secure, cookie.sameSite, cookie.path], [true, true, 'Lax', '/'], 'the state cookie is HttpOnly, Secure, SameSite=Lax, for the whole host');
  return env.open(`${started.headers().location}&workspace=${workspace}&user=${user}`, { context, board: false });
}

/**
 * A request of the signed-in person, made by a page of the site itself (`fetch` in the browser: the session
 * cookie and the Origin are the browser's doing); `header: false` leaves out the header that only a page of
 * the site can send.
 */
export async function api(page: Page, method: string, pathname: string, body?: unknown, header = true): Promise<{ status: number; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return page.evaluate(
    async ([method, pathname, payload, header]: readonly [string, string, string | null, boolean]) => {
      const response = await fetch(pathname as string, {
        method: method as string,
        headers: { ...(header ? { 'x-requested-with': 'meetup' } : {}), ...(payload === null ? {} : { 'content-type': 'application/json' }) },
        ...(payload === null ? {} : { body: payload as string }),
      });
      const text = await response.text();
      return { status: response.status, body: text === '' ? null : JSON.parse(text) };
    },
    [method, pathname, body === undefined ? null : JSON.stringify(body), header] as const,
  );
}

export const oauth: Scenario[] = [
  {
    id: 'O1',
    title: 'sign in with Notion: a person signs in, registers a page, and a meeting note in that page gets its board with their own connection; a forged callback signs nobody in; a second account cannot take the page',
    async run(env) {
      const workspace = randomUUID();
      const [userA, userB] = [randomUUID(), randomUUID()];
      // The refusals this scenario provokes on purpose: not signed in, a forged request, a page that cannot be registered.
      env.allowConsole(/status of (401|403|404|409)/);

      // --- A signs in, in a browser.
      const contextA = await env.context();
      const pageA = await signInInBrowser(env, contextA, workspace, userA);
      equal(pageA.url(), `${BASE}/connected.html`, 'the browser ends on the page that says it worked, with nothing in its URL');
      await visible(pageA.getByRole('heading', { name: '接続できました', level: 1 }), 'the "connected" page');
      const cookies = (await contextA.cookies()) as Cookie[];
      check(!cookies.some((cookie) => cookie.name === COOKIE), 'the state cookie is gone once the sign-in is over');
      const session = cookies.find((cookie) => cookie.name === SESSION);
      check(session, 'the browser holds a session cookie');
      equal([session.httpOnly, session.secure, session.sameSite, session.path], [true, true, 'Lax', '/'], 'the session cookie is HttpOnly, Secure, SameSite=Lax, for this host only');
      check(session.value.length >= 43, 'the session id has at least 256 bits (43 base64url characters)');
      const days = (session.expires - Date.now() / 1000) / 86400;
      check(days > 29 && days <= 30, `the session cookie lasts 30 days (${days})`);
      equal(await pageA.evaluate(() => document.cookie), '', 'no script of the page can read a cookie');
      const chain = (await env.recorded()).filter((request) => request.page === 1).map((request) => new URL(request.url));
      const callback = chain.find((url) => url.pathname === '/oauth/notion/callback');
      check(callback, 'the browser came back from Notion to the callback');
      check(callback.searchParams.get('code'), 'with a code');
      const state = callback.searchParams.get('state') ?? '';
      check(state.length >= 22, 'the state has at least 128 bits (22 base64url characters)');
      for (const request of await env.recorded()) {
        if (new URL(request.url).pathname !== '/oauth/notion/callback') check(!String(request.referer).includes('code='), `no request carries the callback URL as its referrer: ${request.url}`);
        check(!request.url.includes(session.value), `no URL carries the session id: ${new URL(request.url).pathname}`);
      }
      const me = await api(pageA, 'GET', '/api/me');
      equal([me.status, me.body.user.id, me.body.account.role, me.body.account.plan, me.body.notion], [200, userA, 'owner', 'free', { connected: true }], 'A is signed in to an account of their own, with their Notion connection');
      check(!JSON.stringify(me.body).includes(session.value), 'what the account says of itself holds no session id');

      // --- A meeting note is being recorded in a page of A's workspace that nobody registered: nothing happens.
      const { pageId, blockId } = await dev('/dev/meetings', { workspace, title: '顧客 A の定例' });
      equal(await notify(workspace, pageId), 'ignore', 'an event about a page that nobody registered is ignored');
      equal(await linksIn(workspace), [], 'no board for a page that nobody registered');

      // --- A registers the page: only a page of the site can, and only a page A's connection can read.
      equal((await api(pageA, 'POST', '/api/watched-pages', { page: pageId }, false)).status, 403, 'a request without the header a page of the site sends is refused');
      equal((await api(pageA, 'POST', '/api/watched-pages', { page: randomUUID() })).status, 404, "a page A's connection cannot read is not registered");
      const registered = await api(pageA, 'POST', '/api/watched-pages', { page: `https://www.notion.so/Weekly-${pageId.replaceAll('-', '')}` });
      equal([registered.status, registered.body.pages.map((page: { pageId: string; readerId: string }) => [page.pageId, page.readerId])], [200, [[pageId, userA]]], 'A registered the page, by its URL, and is the one who reads it');

      // --- From now on the meeting note in that page gets its board, linked in the page.
      equal(await notify(workspace, pageId), 'page_changed', 'the event about the registered page is acted on');
      const [linkA] = await eventually("the board link in A's page", () => linksIn(workspace), (links) => links.length === 1);
      equal([linkA?.pageId, linkA?.blockId], [pageId, blockId], 'the link is on the page of the meeting');
      equal(await sim.boardLinks(pageId), [], "nothing was written to the deployment's own Notion workspace");
      const meetingA = parseBoardUrl((linkA as BoardLink).url);
      equal((await snapshot(meetingA)).meeting.status, 'live', "A's board is live");
      const mine = await api(pageA, 'GET', '/api/my/meetings');
      equal(mine.body.meetings.map((meeting: Record<string, string>) => [meeting.id, meeting.title, meeting.state, meeting.pageId]), [[meetingA.meetingId, '顧客 A の定例', 'live', pageId]], 'A finds the meeting among their own');
      check(!JSON.stringify(mine.body).includes(meetingA.key), 'the list of meetings holds no key of a board: the link in the Notion page is the way in');

      // The transcript is read with A's connection: what is said there becomes cards, live. A participant needs no sign-in.
      const board = await env.open((linkA as BoardLink).url, { name: '佐藤', view: 'outline' });
      await visible(board.getByRole('banner').getByRole('heading', { name: '顧客 A の定例', level: 1 }), "the board header shows the title of A's meeting");
      for (const line of lines(1, LINE.issue1) as Line[]) await dev('/dev/transcript', { workspace, blockId, ...line });
      await boardWhere(meetingA, "the lines said in A's page digested", cardOf(LINE.issue1));

      // --- Somebody forges a callback: consent given elsewhere, opened in a browser that never began a sign-in.
      const started = await fetch(`${BASE}/oauth/notion/start`, { redirect: 'manual' });
      const consent = await fetch(`${started.headers.get('location')}&workspace=${workspace}&user=${userB}`, { redirect: 'manual' });
      const forged = consent.headers.get('location') as string;
      check(new URL(forged).searchParams.get('code'), 'the simulated Notion issued a code for B');
      const victim = await env.open(forged, { board: false });
      equal(victim.url(), `${BASE}/connect-failed.html`, 'a callback without the state cookie of this browser ends on the page that says it did not work');
      await visible(victim.getByRole('heading', { level: 1 }), 'the "not connected" page');
      equal((await api(victim, 'GET', '/api/me')).status, 401, 'and nobody is signed in in that browser');

      // --- B signs in (in a browser of their own), in the SAME Notion workspace: an account of their own.
      const contextB = await env.context();
      const pageB = await signInInBrowser(env, contextB, workspace, userB);
      equal(pageB.url(), `${BASE}/connected.html`, 'B is signed in');
      const meB = await api(pageB, 'GET', '/api/me');
      check(meB.body.account.id !== me.body.account.id, 'B has an account of their own');
      equal([(await api(pageB, 'GET', '/api/watched-pages')).body, (await api(pageB, 'GET', '/api/my/meetings')).body], [{ pages: [] }, { meetings: [] }], "B sees nothing of A's pages and meetings");

      // B can read the page too, and cannot take it: one account watches a page. Nothing says whose it is.
      const before = await snapshot(meetingA);
      const refused = await api(pageB, 'POST', '/api/watched-pages', { page: pageId });
      equal([refused.status, refused.body], [409, { error: 'conflict', message: 'this page cannot be registered' }], 'the second account cannot register the page, and learns nothing of who watches it');
      equal((await api(pageB, 'DELETE', `/api/watched-pages/${pageId}`)).status, 404, "nor remove it from A's account");
      equal((await api(pageA, 'GET', '/api/watched-pages')).body.pages.length, 1, 'A still watches the page');
      equal(await notify(workspace, pageId), 'page_changed', "an event about the page is still A's");
      equal(await linksIn(workspace), [linkA], 'and made no second board');
      equal((await snapshot(meetingA)).meeting.revision, before.meeting.revision, "A's board is as it was");

      // --- B registers a page of their own: its meeting note gets a board in B's account.
      const other = await dev('/dev/meetings', { workspace, title: '顧客 B の定例' });
      equal((await api(pageB, 'POST', '/api/watched-pages', { page: other.pageId })).status, 200, 'B registered another page');
      equal(await notify(workspace, other.pageId), 'page_changed', "the event about B's page is acted on");
      const links = await eventually('the second board link', () => linksIn(workspace), (found) => found.length === 2);
      const linkB = links.find((link) => link.pageId === other.pageId) as BoardLink;
      const meetingB = parseBoardUrl(linkB.url);
      equal((await snapshot(meetingB)).meeting.title, '顧客 B の定例', "B's board is of B's meeting");
      equal((await http('GET', `${BASE}/api/meetings/${meetingB.meetingId}`, undefined, { authorization: `Bearer ${meetingA.key}` })).status, 404, "A's key opens nothing of B");
      equal((await api(pageA, 'GET', '/api/my/meetings')).body.meetings.length, 1, "A's list holds A's meeting only");
      equal((await api(pageB, 'GET', '/api/my/meetings')).body.meetings.map((meeting: { id: string }) => meeting.id), [meetingB.meetingId], "B's list holds B's meeting only");

      // --- What happens in one page stays there: A's recording ends, B's goes on.
      await dev('/dev/end', { workspace, blockId });
      await boardWhere(meetingA, "A's meeting ended", (found) => found.meeting.status === 'ended');
      await visible(board.getByRole('banner').getByText('終了', { exact: true }), 'the board shows that the meeting ended');
      equal((await snapshot(meetingB)).meeting.status, 'live', "B's meeting is still live");
      await dev('/dev/end', { workspace, blockId: other.blockId });
      await boardWhere(meetingB, "B's meeting ended", (found) => found.meeting.status === 'ended');

      // --- A signs out: the cookie is cleared, and the session is over on the server.
      equal((await api(pageA, 'POST', '/api/session/sign-out')).status, 204, 'A signed out');
      check(!((await contextA.cookies()) as Cookie[]).some((cookie) => cookie.name === SESSION), 'the session cookie is gone');
      equal((await api(pageA, 'GET', '/api/me')).status, 401, 'A is signed out');
      equal((await http('GET', `${BASE}/api/me`, undefined, { cookie: `${SESSION}=${session.value}` })).status, 401, 'the old session id is worth nothing any more, whoever sends it');
      equal((await api(pageB, 'GET', '/api/me')).status, 200, 'B is still signed in');
    },
  },
];
