/**
 * Steps about paid subscriptions: the suite's server takes payments while a scenario says so (through the simulated
 * Stripe of the local runtime), what the payment service holds is read from the simulator, and what happens to a
 * subscription there (a failed payment, its end, a cancellation at the end of the period) is played by the simulator,
 * which then delivers Stripe's signed events to the app's webhook.
 */
import { Given, Then, When } from '@cucumber/cucumber';
import { createHmac } from 'node:crypto';
import { BASE } from '../support/app.js';
import { check, equal, http } from '../support/harness.js';
import { api, dev, pageOf, tenant } from '../support/tenant.js';
import type { MeetUpWorld } from '../support/world.js';

/** The browser of the person is the one of the scenario's own sign-in: B is the second user of the workspace. */
const who = (name: string): 'A' | 'B' => (name.endsWith('B') ? 'B' : 'A');
const PLAN_ADDRESS = `${BASE}/account.html#plan`;

interface SimSubscription {
  id: string;
  customerId: string;
  account: string;
  status: string;
}

/** The account of the person's sign-in. */
const accountOf = async (world: MeetUpWorld, name: string): Promise<string> => {
  const me = await api(pageOf(world, who(name)), 'GET', '/api/me');
  check(me.body?.account, `GET /api/me answered ${me.status}: ${JSON.stringify(me.body)}`);
  return me.body.account.id as string;
};

/** What the simulated Stripe holds for the account. */
async function subscriptionsOf(world: MeetUpWorld, name: string): Promise<SimSubscription[]> {
  const account = await accountOf(world, name);
  const state = (await http('GET', `${BASE}/dev/stripe/state`)).body as { subscriptions: SimSubscription[] };
  return state.subscriptions.filter((subscription) => subscription.account === account);
}

/** Something happens to the account's subscription at Stripe, and Stripe tells the app. */
async function atStripe(world: MeetUpWorld, name: string, change: Record<string, unknown>): Promise<void> {
  const [subscription] = await subscriptionsOf(world, name);
  check(subscription, `the account of ${name} has a subscription at the payment service`);
  const { delivered } = await dev('/dev/stripe/subscription', { id: subscription.id, ...change });
  equal(delivered, [200], "the app accepted the payment service's signed event");
}

/** The suite's server takes payments until the scenario is over (scenarios run one after the other). */
Given('有料プランの決済が有効になっている', async function (this: MeetUpWorld) {
  await dev('/dev/billing', { on: true });
  this.cleanups.push(async () => void (await dev('/dev/billing', { on: false })));
});

Then('{person}のアカウントのプランは{text}である', async function (this: MeetUpWorld, name: string, plan: string) {
  const me = (await api(pageOf(this, who(name)), 'GET', '/api/me')).body as { account: { plan: string }; billing?: Record<string, unknown> };
  equal(me.account.plan, plan, `the plan of the account of ${name}`);
  check(me.billing, 'the screen is told that payments are taken');
  // The screen learns the state of the subscription and nothing that names it at the payment service.
  equal(JSON.stringify(me).match(/cus_|sub_|cs_|price_/g), null, 'no id of the payment service reaches the browser');
});

Then('{person}の画面のアドレスはアカウント画面だけで、申し込みの結果の印は残っていない', function (this: MeetUpWorld, name: string) {
  equal(this.page(name).url(), `${BASE}/account.html`, 'the outcome is taken out of the address: a reload does not say it again');
});

Then('決済サービスには、{person}のアカウントの契約が1件あり、状態は{text}である', async function (this: MeetUpWorld, name: string, status: string) {
  equal((await subscriptionsOf(this, name)).map((subscription) => subscription.status), [status], `the subscriptions of the account of ${name} at the payment service`);
});

Then('決済サービスには、{person}のアカウントの契約はない', async function (this: MeetUpWorld, name: string) {
  equal(await subscriptionsOf(this, name), [], `the account of ${name} has no subscription at the payment service`);
});

Then('{person}のブラウザは決済サービスの管理ページを経て、アカウント画面の「プランと利用状況」の欄に戻っている', async function (this: MeetUpWorld, name: string) {
  const page = this.page(name);
  await page.waitForURL(PLAN_ADDRESS);
  const visited = (await this.env.recorded()).map((request) => new URL(request.url).pathname);
  check(visited.some((pathname) => pathname.startsWith('/dev/stripe/portal/')), "the browser was at the payment service's own page");
  // The app is asked first, and answers with the address: the browser never builds it.
  check(visited.includes('/api/account/billing-portal'), 'the address came from the app');
});

When('決済サービスで、{person}のアカウントの契約が期間の終わりに解約されることになる', async function (this: MeetUpWorld, name: string) {
  await atStripe(this, name, { cancelAtPeriodEnd: true });
});

When('決済サービスで、{person}のアカウントの契約の支払いが失敗する', async function (this: MeetUpWorld, name: string) {
  await atStripe(this, name, { status: 'past_due', event: 'invoice.payment_failed' });
});

When('決済サービスで、{person}のアカウントの契約が終わる', async function (this: MeetUpWorld, name: string) {
  await atStripe(this, name, { status: 'canceled', event: 'customer.subscription.deleted' });
});

Then('{person}が画面を通さずにプランの申し込みと管理画面を要求しても、どちらも権限がないと断られる', async function (this: MeetUpWorld, name: string) {
  const page = pageOf(this, who(name));
  const checkout = await api(page, 'POST', '/api/account/checkout', { plan: 'personal' });
  const portal = await api(page, 'POST', '/api/account/billing-portal');
  equal([checkout.status, checkout.body.error, portal.status, portal.body.error], [403, 'forbidden', 403, 'forbidden'], 'a member is refused both, like every other thing only an owner does');
});

/** Somebody who knows the ids (they are not secrets) but not the signing secret. */
When('だれかが、{person}のアカウントの契約がビジネスプランになったという通知を、自分で作った署名で送る', async function (this: MeetUpWorld, name: string) {
  const [subscription] = await subscriptionsOf(this, name);
  check(subscription, `the account of ${name} has a subscription at the payment service`);
  const body = JSON.stringify({
    id: 'evt_forged',
    type: 'customer.subscription.updated',
    data: { object: { id: subscription.id, object: 'subscription', customer: subscription.customerId, status: 'active', metadata: { plan: 'business' } } },
  });
  const t = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', 'whsec_guessed').update(`${t}.${body}`).digest('hex');
  tenant(this).me = await http('POST', `${BASE}/webhooks/stripe`, body, { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${signature}` });
});

Then('その通知は、理由を明かさずに断られる', function (this: MeetUpWorld) {
  const answer = tenant(this).me;
  equal([answer?.status, answer?.body], [400, { error: 'invalid', message: 'invalid' }], 'the forged event is refused with nothing but that');
});
