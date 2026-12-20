/** Steps about the landing page (web/welcome.html): the first page a new person sees. */
import { When } from '@cucumber/cucumber';
import { BASE } from '../support/app.js';
import { tenant } from '../support/tenant.js';
import type { MeetUpWorld } from '../support/world.js';

/**
 * The person opens the landing page in a browser of their own, signed in nowhere. Notion is the local server's simulator, whose
 * authorize page needs to be told which workspace and user consent: that is added to the one request that goes there
 * (the sign-in button itself is the real one, pressed by the person).
 */
When('{person}が紹介ページを開く', async function (this: MeetUpWorld, name: string) {
  const state = tenant(this);
  const who = name.endsWith('B') ? 'B' : 'A';
  const context = await this.env.context();
  state.contexts[who] = context;
  await context.route('**/dev/notion/oauth/authorize?*', (route: { request(): { url(): string }; continue(options: { url: string }): Promise<void> }) => route.continue({ url: `${route.request().url()}&workspace=${state.workspace}&user=${state.users[who]}` }));
  const page = await this.env.open(`${BASE}/welcome.html`, { context, board: false });
  state.pages[who] = page;
  this.pages.set(name, page);
});
