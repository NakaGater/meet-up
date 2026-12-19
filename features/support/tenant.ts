/** Who and where a scenario's Notion sign-ins happen: one customer workspace, two users, a browser each. */
import { randomUUID } from 'node:crypto';
import { check } from '../../e2e/harness.js';
import type { BoardLink, BrowserContext, Page } from '../../e2e/harness.js';
import { signInInBrowser, type Cookie } from '../../e2e/oauth.js';
import type { MeetUpWorld } from './world.js';

/** Who and where this scenario's sign-ins happen. */
export interface Tenant {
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
  state.pages[who] = await signInInBrowser(world.env, context, state.workspace, state.users[who]);
  world.pages.set(`利用者${who}`, state.pages[who] as Page);
}


export const cookiesOf = async (world: MeetUpWorld, who: 'A' | 'B'): Promise<Cookie[]> => (await tenant(world).contexts[who]!.cookies()) as Cookie[];
