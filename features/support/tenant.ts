/** Who and where a scenario's Notion sign-ins happen: one customer workspace, two users, a browser each. */
import { randomUUID } from 'node:crypto';
import { BASE, type Env } from './app.js';
import { check, equal, http } from './harness.js';
import type { BoardLink, BrowserContext, Page } from './harness.js';
import type { MeetUpWorld } from './world.js';

/** Who and where this scenario's sign-ins happen. */
export interface Tenant {
  /** The server the sign-ins go to when it is not the suite's own (a scenario that needs a setting of its own starts one). */
  base?: string;
  workspace: string;
  users: { A: string; B: string };
  contexts: Partial<Record<'A' | 'B', BrowserContext>>;
  pages: Partial<Record<'A' | 'B', Page>>;
  meAccountId?: string;
  session?: Cookie;
  note?: { pageId: string; blockId: string };
  linkA?: BoardLink;
  meetingA?: { meetingId: string; key: string };
  meetingB?: { meetingId: string; key: string };
  noteB?: { pageId: string; blockId: string };
  me?: { status: number; body: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
  forgedVictim?: Page;
  forgedCodeIssued?: boolean;
}
export const tenant = (world: MeetUpWorld): Tenant => world.recall<Tenant>('tenant');
export const pageOf = (world: MeetUpWorld, who: 'A' | 'B'): Page => {
  const page = tenant(world).pages[who];
  check(page, `user ${who} has signed in`);
  return page;
};


/** A customer workspace with its users (the scenario's own: nothing is shared with another scenario). */
export function newTenant(world: MeetUpWorld): Tenant {
  return world.remember('tenant', { workspace: randomUUID(), users: { A: randomUUID(), B: randomUUID() }, contexts: {}, pages: {} } satisfies Tenant);
}

export async function signIn(world: MeetUpWorld, who: 'A' | 'B'): Promise<void> {
  const state = tenant(world);
  const context = await world.env.context();
  state.contexts[who] = context;
  state.pages[who] = await signInInBrowser(world.env, context, state.workspace, state.users[who], state.base);
  world.pages.set(`利用者${who}`, state.pages[who] as Page);
}


export const cookiesOf = async (world: MeetUpWorld, who: 'A' | 'B'): Promise<Cookie[]> => (await tenant(world).contexts[who]!.cookies()) as Cookie[];

/* ---------- signing in with the simulated Notion, and the requests of a signed-in person ---------- */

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
export async function signInInBrowser(env: Env, context: BrowserContext, workspace: string, user: string, base = BASE): Promise<Page> {
  // The first step with the context's own HTTP client (it shares the browser's cookies), so that the redirect
  // to Notion can be given the workspace before the browser follows it.
  const started = await context.request.get(`${base}/oauth/notion/start`, { maxRedirects: 0 });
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
