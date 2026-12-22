/**
 * Paid subscriptions, through the app's public surface, with the real Stripe gateway on the simulated
 * Stripe: the way to the payment page and to the portal, the webhook that brings the state back, and what
 * the life of an account does to its subscription. The account's plan is only ever what Stripe says of its
 * subscription NOW: no event is believed for what it carries, and none moves a plan onto an account that
 * did not begin the purchase.
 */
import { describe, expect, it } from 'vitest';
import { SUBSCRIPTION_STATUSES } from '../core/billing.js';
import { DELETION_SCHEDULED } from './accounts.js';
import { HttpStripeGateway } from '../adapters/stripe-http.js';
import { BILLING_REFUND, BILLING_REFUSED, NO_CUSTOMER, SUBSCRIBED } from './billing.js';
import { BILLING_BUDGET_MS, BILLING_OVERDUE_SECONDS, BILLING_RECONCILE_ROWS, MAX_BILLING_PAGES_PER_DAY } from './config.js';
import { ADMIN, SITE, TOKEN_A, TOKEN_B, USER_A, USER_B, attemptSignIn, deleteForGood, expectAppError, failure, inviteToken, joinAs, joinUrl, justBefore, keys, setup, signIn, twoPeople, userIdOf, writing } from './accounts.test.helper.js';
import type { Person, World } from './accounts.test.helper.js';
import type { StripeDelivery } from '../local/stripe-sim.js';

const on = (): World => setup({}, { billing: true });
const T0 = '2026-01-01T00:00:00.000Z';
const NEXT_MONTH = '2026-02-01T00:00:00.000Z';

const send = (w: World, delivery: StripeDelivery): Promise<void> => w.app.handleBillingWebhook(delivery.body, delivery.signature);
/** Stripe sends everything it has to say, oldest first. */
async function deliverAll(w: World): Promise<void> {
  for (const delivery of w.stripe.take()) await send(w, delivery);
}
/** The owner goes to the payment page and pays; Stripe tells the app. */
async function subscribe(w: World, owner: Person, plan = 'team'): Promise<string> {
  const { url } = await w.app.startCheckout(owner.write, plan);
  const { id } = w.stripe.pay(url);
  await deliverAll(w);
  return id;
}
const me = async (w: World, person: Person) => (await w.app.me(person.read)).account;
const planOf = async (w: World, person: Person) => (await me(w, person)).plan;
const billingOf = async (w: World, person: Person) => (await w.app.me(person.read)).billing;
const row = async (w: World, person: Person) => JSON.parse((await w.config.forOrg(person.orgId).get('billing')) as string) as Record<string, unknown>;
/** What a test puts in the place of a request stays in its place under a deadline too. */
const standIn = (w: World): void => {
  w.stripeGateway.within = () => w.stripeGateway;
};
const apiCalls = (w: World): string[] => w.stripe.requests.map((request) => `${request.method} ${request.path}`);
const errors = (w: World) => w.log.entries.filter((entry) => entry.level === 'error');
const warned = (w: World) => w.log.entries.filter((entry) => entry.level === 'warn');
/** An event Stripe did not send, signed as if it had (whoever holds the signing secret can; nobody else). */
function signed(w: World, type: string, object: Record<string, unknown>, id = 'evt_made1'): StripeDelivery {
  const body = JSON.stringify({ id, object: 'event', type, data: { object } });
  return { body, signature: w.stripe.sign(body) };
}
const stripeSub = (w: World, id: string) => w.stripe.subscriptions.find((entry) => entry.id === id);
/** The plan that is stored for an account (asked of the store: no session is needed, however long ago the person signed in). */
const storedPlan = async (w: World, orgId: string) => (JSON.parse((await w.config.forOrg(orgId).get('plan')) as string) as { plan: string }).plan;
/** The line that tells the operator to refund a payment, for account `orgId`: the account and nothing else. */
const refundLine = (orgId: string) => ({ level: 'error', message: BILLING_REFUND, data: { orgId } });
/**
 * From now on every deadline the app asks the gateway for is noted (resolves to them), and whatever is
 * asked about a subscription WITHOUT one fails. With `signal`, Stripe does not answer what is asked within
 * a deadline: such a request ends when `signal` aborts (the deadline has passed), or never.
 */
function deadlines(w: World, signal?: AbortSignal): number[] {
  const asked: number[] = [];
  const within = w.stripeGateway.within.bind(w.stripeGateway);
  const { secretKey, webhookSecret, prices } = w.stripe;
  const silent = (() => new Promise((_resolve, reject) => (signal as AbortSignal).addEventListener('abort', () => reject(new Error('aborted'))))) as unknown as typeof fetch;
  w.stripeGateway.within = (ms) => {
    asked.push(ms);
    return signal === undefined ? within(ms) : new HttpStripeGateway({ secretKey, webhookSecret, prices, fetch: silent, abortAfter: () => signal });
  };
  for (const method of ['subscription', 'cancelSubscription'] as const) {
    w.stripeGateway[method] = async () => {
      throw new Error('asked without a deadline');
    };
  }
  return asked;
}

describe('while billing is off (no payment provider is configured)', () => {
  it('nothing of it is there: no way to a payment page, no portal, no webhook, and the account screen is told nothing of billing', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    await expectAppError(w.app.startCheckout(a.write, 'team'), 'not_found');
    await expectAppError(w.app.openBillingPortal(a.write), 'not_found');
    // (Before anybody is looked at: the routes are not there.)
    await expectAppError(w.app.startCheckout(writing(undefined), 'team'), 'not_found');
    const [delivery] = [signed(w, 'invoice.paid', { customer: 'cus_sim1' })];
    await expectAppError(send(w, delivery as StripeDelivery), 'not_found');
    expect('billing' in (await w.app.me(a.read))).toBe(false);
    expect(w.stripe.requests).toEqual([]);
    expect(await keys(w, a.orgId)).not.toContain('billing');
  });

  it('an account is scheduled for deletion and erased as before', async () => {
    const w = setup();
    const a = await signIn(w, USER_A, TOKEN_A);
    await deleteForGood(w, a);
    expect(await w.config.forOrg(a.orgId).get('member:' + USER_A)).toBeUndefined();
    expect(errors(w)).toEqual([]);
  });

  it('an account that has a subscription from a time when billing was on is not scheduled for deletion: its subscription cannot be ended, the operator is told, and nothing was changed', async () => {
    const before = on();
    const a = await signIn(before, USER_A, TOKEN_A);
    const id = await subscribe(before, a);
    // The same stores, an app without the provider.
    const w = setup({}, { stores: () => before });
    const again = await signIn(w, USER_A, TOKEN_A);
    before.stripe.requests.length = 0;
    w.fromNowOn();
    await expectAppError(w.app.deleteAccount(again.write), 'busy');
    expect(before.stripe.requests).toEqual([]);
    expect(errors(w)).toEqual([{ level: 'error', message: expect.stringContaining('billing is off'), data: undefined }]);
    expect((await w.app.me(again.read)).account.deletion).toBeUndefined();
    expect(await w.config.list('deletion:org:')).toEqual([]);
    // With billing on again it is.
    await before.app.deleteAccount(again.write);
    expect(stripeSub(before, id)?.status).toBe('canceled');
  });

  it('an account that has a customer from a time when billing was on is not erased, by its owner or by the sweep: the customer is still there, the operator is told, and the sweep comes back to it', async () => {
    const before = on();
    const a = await signIn(before, USER_A, TOKEN_A);
    await before.app.startCheckout(a.write, 'team');
    const w = setup({}, { stores: () => before });
    const again = await signIn(w, USER_A, TOKEN_A);
    // (Nothing to end: no subscription.)
    await w.app.deleteAccount(again.write);
    const back = await signIn(w, USER_A, TOKEN_A);
    w.fromNowOn();
    await expectAppError(w.app.deleteAccountNow(back.write), 'busy');
    expect(errors(w)).toEqual([{ level: 'error', message: expect.stringContaining('billing is off'), data: undefined }]);
    w.clock.advance(31 * 24 * 3600);
    w.fromNowOn();
    await w.app.sweep();
    expect(errors(w)).toEqual([{ level: 'error', message: expect.stringContaining('billing is off'), data: undefined }, { level: 'error', message: 'erasing an account failed', data: { orgId: a.orgId } }]);
    expect(await w.config.forOrg(a.orgId).get('member:' + USER_A)).toBeDefined();
    expect(await row(w, a)).toStrictEqual({ customerId: 'cus_sim1', rev: 0 });
    expect(before.stripe.customers).toEqual([{ id: 'cus_sim1', account: a.orgId, deleted: false }]);
    // With billing on again the sweep erases it, customer and all.
    await before.app.sweep();
    expect(before.stripe.customers[0]?.deleted).toBe(true);
    expect(await w.config.forOrg(a.orgId).get('member:' + USER_A)).toBeUndefined();
  });

  it('the sweep asks about no subscription', async () => {
    const before = on();
    const a = await signIn(before, USER_A, TOKEN_A);
    await subscribe(before, a);
    const w = setup({}, { stores: () => before });
    before.stripe.requests.length = 0;
    w.clock.advance(40 * 24 * 3600);
    const reads: string[] = [];
    justBefore(w, undefined, 'list', 'billing:', async () => void reads.push('list'));
    await w.app.sweep();
    expect(before.stripe.requests).toEqual([]);
    expect(reads).toEqual([]);
  });

  it('a board says nothing of paid plans being open', async () => {
    const w = setup();
    const { meetingId, url } = await w.app.createMeetingManually(ADMIN, { title: 'Standup' });
    const [id, key] = [meetingId, url.split('/').at(-1) as string];
    expect('paidPlans' in (await w.app.getSnapshot(id, key))).toBe(false);
  });
});

describe('the way to the payment page', () => {
  it('gives the owner the address of a payment page of the provider, for the plan asked for and bound to the account', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const { url } = await w.app.startCheckout(a.write, 'team');
    expect(url).toBe('https://stripe.test/checkout/cs_sim1');
    expect(w.stripe.customers).toEqual([{ id: 'cus_sim1', account: a.orgId, deleted: false }]);
    expect(w.stripe.sessions).toEqual([
      { id: 'cs_sim1', url, customerId: 'cus_sim1', account: a.orgId, price: w.stripe.prices.team, successUrl: `${SITE}/account.html?checkout=success#plan`, cancelUrl: `${SITE}/account.html?checkout=cancelled#plan`, paid: false },
    ]);
  });

  it('stores the customer the provider made for the account, and which account that customer is: nothing else, and nothing of a person', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.app.startCheckout(a.write, 'personal');
    expect(await row(w, a)).toStrictEqual({ customerId: 'cus_sim1', rev: 0 });
    expect(await w.config.list('billing:customer:')).toEqual([{ key: 'billing:customer:cus_sim1', value: a.orgId }]);
    // Opening a payment page changes no plan.
    expect(await planOf(w, a)).toBe('free');
    expect(await billingOf(w, a)).toStrictEqual({});
    // What Stripe was sent: the account id, a price, the addresses to come back to. No name, no user id.
    const sent = JSON.stringify(w.stripe.requests);
    expect(sent).not.toContain(USER_A);
    expect(sent).not.toContain(TOKEN_A);
  });

  it('uses the same customer for every purchase of the account', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.app.startCheckout(a.write, 'team');
    await w.app.startCheckout(a.write, 'business');
    expect(w.stripe.customers).toHaveLength(1);
    expect(w.stripe.sessions.map((session) => [session.customerId, session.price])).toEqual([['cus_sim1', w.stripe.prices.team], ['cus_sim1', w.stripe.prices.business]]);
    expect(apiCalls(w)).toEqual(['POST /v1/customers', 'POST /v1/checkout/sessions', 'POST /v1/checkout/sessions']);
  });

  it('two first purchases of one account at the same moment end with ONE customer row: the second uses what the first stored', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    // (A provider that would make a second customer for the second request.)
    let made = 0;
    standIn(w);
    w.stripeGateway.createCustomer = async () => `cus_race${(made += 1)}`;
    const customers: string[] = [];
    w.stripeGateway.createCheckout = async (input) => (customers.push(input.customerId), 'https://stripe.test/checkout/x');
    justBefore(w, a.orgId, 'setIfAbsent', 'billing', () => w.app.startCheckout(a.write, 'team'));
    await w.app.startCheckout(a.write, 'team');
    expect(customers).toEqual(['cus_race2', 'cus_race2']);
    expect(await row(w, a)).toStrictEqual({ customerId: 'cus_race2', rev: 0 });
  });

  it('is for a paid plan: the free one, an unknown one and what is no plan are refused, and nothing is asked of the provider', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    for (const plan of ['free', 'enterprise', 'Team', '', undefined, null, 3, ['team'], { plan: 'team' }]) await expectAppError(w.app.startCheckout(a.write, plan), 'invalid');
    expect(w.stripe.requests).toEqual([]);
    expect(await keys(w, a.orgId)).not.toContain('billing');
  });

  it('needs a session, and a request sent by a page of this site: whoever is not signed in learns nothing from what they sent', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    await expectAppError(w.app.startCheckout(writing(undefined), 'team'), 'unauthorized');
    await expectAppError(w.app.startCheckout(writing('no-session'), 'nonsense'), 'unauthorized');
    await expectAppError(w.app.startCheckout(a.read, 'team'), 'forbidden');
    await expectAppError(w.app.startCheckout({ ...a.write, origin: 'https://evil.example' }, 'team'), 'forbidden');
    await expectAppError(w.app.openBillingPortal(writing(undefined)), 'unauthorized');
    await expectAppError(w.app.openBillingPortal(a.read), 'forbidden');
    expect(w.stripe.requests).toEqual([]);
  });

  it('is for owners: a member is refused like for everything only an owner may do, before anything is asked of the provider', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const b = await joinAs(w, a, USER_B, TOKEN_B);
    await expectAppError(w.app.startCheckout(b.write, 'team'), 'forbidden');
    await expectAppError(w.app.startCheckout(b.write, 'no plan'), 'forbidden');
    await expectAppError(w.app.openBillingPortal(b.write), 'forbidden');
    expect(w.stripe.requests).toEqual([]);
    // A member is shown the state of the account's billing all the same.
    await subscribe(w, a);
    expect(await billingOf(w, b)).toEqual({ status: 'active', currentPeriodEnd: NEXT_MONTH, cancelAtPeriodEnd: false });
  });

  it('is refused while the deletion of the account is scheduled', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.app.deleteAccount(a.write);
    const again = await signIn(w, USER_A, TOKEN_A);
    expect((await expectAppError(w.app.startCheckout(again.write, 'team'), 'conflict')).message).toBe(DELETION_SCHEDULED);
    expect((await expectAppError(w.app.openBillingPortal(again.write), 'conflict')).message).toBe(DELETION_SCHEDULED);
    expect(w.stripe.requests).toEqual([]);
  });

  it('is refused while the account has a subscription that is not over (that one is ended first, in the portal), and open again once it is', async () => {
    for (const status of SUBSCRIPTION_STATUSES) {
      const w = on();
      const a = await signIn(w, USER_A, TOKEN_A);
      const id = await subscribe(w, a);
      w.stripe.change(id, { status }, 'customer.subscription.updated');
      await deliverAll(w);
      const before = w.stripe.sessions.length;
      if (status === 'canceled' || status === 'incomplete_expired') {
        expect((await w.app.startCheckout(a.write, 'personal')).url).toBe('https://stripe.test/checkout/cs_sim2');
        // The same customer buys again.
        expect(w.stripe.customers).toHaveLength(1);
      } else {
        expect((await expectAppError(w.app.startCheckout(a.write, 'personal'), 'conflict')).message).toBe(SUBSCRIBED);
        expect(w.stripe.sessions).toHaveLength(before);
      }
    }
  });

  it(`opens at most ${MAX_BILLING_PAGES_PER_DAY} pages of the provider per account and day (payment pages and the portal together), whoever of its owners asks`, async () => {
    const w = on();
    const { a, b } = await twoPeople(w);
    expect(MAX_BILLING_PAGES_PER_DAY).toBe(20);
    for (let n = 1; n < MAX_BILLING_PAGES_PER_DAY; n += 1) await w.app.startCheckout(a.write, 'team');
    await w.app.openBillingPortal(a.write);
    await expectAppError(w.app.startCheckout(a.write, 'team'), 'rate_limited');
    await expectAppError(w.app.openBillingPortal(a.write), 'rate_limited');
    expect(w.stripe.sessions).toHaveLength(MAX_BILLING_PAGES_PER_DAY - 1);
    expect(w.stripe.portals).toHaveLength(1);
    // Another account is not held back by it, and the next day (UTC) the count starts again.
    await w.app.startCheckout(b.write, 'team');
    w.clock.advance(24 * 3600);
    await w.app.startCheckout(a.write, 'team');
    // The count goes by itself, two days after it began.
    expect(await w.config.forOrg(a.orgId).counter('billing:pages:2026-01-01')).toBe(MAX_BILLING_PAGES_PER_DAY + 2);
    w.clock.advance(24 * 3600);
    expect(await w.config.forOrg(a.orgId).counter('billing:pages:2026-01-01')).toBe(0);
  });

  it('counts only what is asked of the provider: a refusal uses up nothing', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    for (let n = 0; n < MAX_BILLING_PAGES_PER_DAY + 5; n += 1) await expectAppError(w.app.startCheckout(a.write, 'free'), 'invalid');
    for (let n = 0; n < MAX_BILLING_PAGES_PER_DAY + 5; n += 1) await expectAppError(w.app.openBillingPortal(a.write), 'conflict');
    await w.app.startCheckout(a.write, 'team');
  });

  it('answers "busy" when the provider does not answer, stores nothing, and logs the status and nothing else', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    w.stripe.outage = 503;
    w.fromNowOn();
    await expectAppError(w.app.startCheckout(a.write, 'team'), 'busy');
    expect(await keys(w, a.orgId)).not.toContain('billing');
    expect(await w.config.list('billing:customer:')).toEqual([]);
    expect(errors(w)).toEqual([{ level: 'error', message: expect.any(String), data: { status: 503, code: 'api_error' } }]);
    w.stripe.outage = undefined;
    expect((await w.app.startCheckout(a.write, 'team')).url).toBe('https://stripe.test/checkout/cs_sim1');
  });

  it('hands on no address but an https one or one of this site: anything else the provider answers is a failure', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    standIn(w);
    for (const url of ['http://evil.example/pay', 'javascript:alert(1)', 'not an address', '//evil.example', 'ftp://stripe.test/x', `${SITE}.evil.example/`.replace('https', 'http')]) {
      w.stripeGateway.createCheckout = async () => url;
      w.stripeGateway.createPortal = async () => url;
      await expectAppError(w.app.startCheckout(a.write, 'team'), 'busy');
      await expectAppError(w.app.openBillingPortal(a.write), 'busy');
    }
    expect(errors(w).every((entry) => !JSON.stringify(entry).includes('evil'))).toBe(true);
    expect(errors(w).length).toBeGreaterThan(0);
    for (const url of ['https://checkout.stripe.com/c/pay/cs_1', `${SITE}/dev/stripe/checkout/cs_1`]) {
      w.stripeGateway.createCheckout = async () => url;
      expect(await w.app.startCheckout(a.write, 'team')).toEqual({ url });
    }
    // (A site served over plain http, the local one, may be sent to its own pages.)
    const local = setup({ publicBaseUrl: 'http://127.0.0.1:8787' }, { billing: true });
    const c = { write: { session: (await attemptSignIn(local, USER_A, TOKEN_A)).session, origin: 'http://127.0.0.1:8787', requestedWith: 'meetup' } };
    standIn(local);
    local.stripeGateway.createCheckout = async () => 'http://127.0.0.1:8787/dev/stripe/checkout/cs_1';
    expect(await local.app.startCheckout(c.write, 'team')).toEqual({ url: 'http://127.0.0.1:8787/dev/stripe/checkout/cs_1' });
    local.stripeGateway.createCheckout = async () => 'http://127.0.0.1:9999/x';
    await expectAppError(local.app.startCheckout(c.write, 'team'), 'busy');
  });

  it('a failure that is not the provider\'s is not dressed up as one', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    standIn(w);
    w.stripeGateway.createCustomer = async () => {
      throw new TypeError('a bug');
    };
    expect(await failure(w.app.startCheckout(a.write, 'team'))).toBeInstanceOf(TypeError);
  });
});

describe('the portal', () => {
  it('gives the owner of an account that has a customer the address of the provider\'s portal, which leads back to the plan section', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    await subscribe(w, a);
    expect(await w.app.openBillingPortal(a.write)).toEqual({ url: 'https://stripe.test/portal/bps_sim1' });
    expect(w.stripe.portals).toEqual([{ id: 'bps_sim1', url: 'https://stripe.test/portal/bps_sim1', customerId: 'cus_sim1', returnUrl: `${SITE}/account.html#plan` }]);
  });

  it('is not there for an account that never went to a payment page', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    expect((await expectAppError(w.app.openBillingPortal(a.write), 'conflict')).message).toBe(NO_CUSTOMER);
    expect(w.stripe.requests).toEqual([]);
  });

  it('opens for the customer of the account of the caller, never another one', async () => {
    const w = on();
    const { a, b } = await twoPeople(w);
    await subscribe(w, a);
    await subscribe(w, b);
    await w.app.openBillingPortal(b.write);
    expect(w.stripe.portals.map((portal) => portal.customerId)).toEqual(['cus_sim2']);
  });

  it('answers "busy" when the provider does not answer', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    await subscribe(w, a);
    w.stripe.outage = 500;
    await expectAppError(w.app.openBillingPortal(a.write), 'busy');
  });
});

describe('the webhook: a request that Stripe did not sign', () => {
  it('is refused as invalid before anything is read, stored or asked: a forged body changes nothing', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.app.startCheckout(a.write, 'business');
    w.stripe.pay('cs_sim1');
    const [completed] = w.stripe.take();
    w.stripe.requests.length = 0;
    w.fromNowOn();
    const reads: string[] = [];
    for (const method of ['get', 'setIfAbsent', 'set', 'list'] as const) justBefore(w, undefined, method, '', async () => void reads.push(method));
    const body = (completed as StripeDelivery).body;
    const forgeries: Array<string | undefined> = [undefined, '', 'nonsense', `t=${Date.parse(T0) / 1000},v1=${'0'.repeat(64)}`, (completed as StripeDelivery).signature.replace(/.$/, 'x'), (completed as StripeDelivery).signature.replace('v1=', 'v0=')];
    for (const signature of forgeries) await expectAppError(w.app.handleBillingWebhook(body, signature), 'invalid');
    // The right signature of another body is none for this one.
    await expectAppError(w.app.handleBillingWebhook(body.replace('org_', 'org-'), (completed as StripeDelivery).signature), 'invalid');
    expect(reads).toEqual([]);
    expect(w.stripe.requests).toEqual([]);
    expect(await planOf(w, a)).toBe('free');
    // One line per refusal for the operator, with nothing of the request in it.
    expect(warned(w)).toEqual(forgeries.concat('x').map(() => ({ level: 'warn', message: BILLING_REFUSED, data: undefined })));
    expect(BILLING_REFUSED).toBe('billing webhook refused');
  });

  it('is refused when it was signed more than five minutes ago, or is dated more than five minutes ahead (a recorded request is not replayed)', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.app.startCheckout(a.write, 'team');
    w.stripe.pay('cs_sim1');
    const deliveries = w.stripe.take();
    w.clock.advance(301);
    for (const delivery of deliveries) await expectAppError(send(w, delivery), 'invalid');
    expect(await planOf(w, a)).toBe('free');
    w.clock.advance(-602);
    for (const delivery of deliveries) await expectAppError(send(w, delivery), 'invalid');
    w.clock.advance(301 + 300);
    for (const delivery of deliveries) await send(w, delivery);
    expect(await planOf(w, a)).toBe('team');
  });
});

describe('the webhook: what Stripe says', () => {
  it('a paid Checkout makes the plan of the account the one that was bought, and the account screen is told the state: no id of anything', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const id = await subscribe(w, a, 'team');
    expect(await planOf(w, a)).toBe('team');
    expect(await billingOf(w, a)).toStrictEqual({ status: 'active', currentPeriodEnd: NEXT_MONTH, cancelAtPeriodEnd: false });
    expect(JSON.stringify(await w.app.me(a.read))).not.toMatch(/cus_|sub_|cs_/);
    expect(await row(w, a)).toStrictEqual({ customerId: 'cus_sim1', rev: expect.any(Number), subscriptionId: id, status: 'active', plan: 'team', currentPeriodEnd: NEXT_MONTH, cancelAtPeriodEnd: false });
    // The usage of the month is the plan's now: hours, no count of meetings.
    expect((await me(w, a)).usage).toMatchObject({ limitSeconds: 40 * 3600 });
  });

  it('each of the three plans is bought by its own price', async () => {
    for (const plan of ['personal', 'team', 'business']) {
      const w = on();
      const a = await signIn(w, USER_A, TOKEN_A);
      await subscribe(w, a, plan);
      expect(await planOf(w, a)).toBe(plan);
    }
  });

  it('is the plan of that account alone', async () => {
    const w = on();
    const { a, b } = await twoPeople(w);
    await w.app.startCheckout(b.write, 'personal');
    await subscribe(w, a, 'business');
    expect(await planOf(w, a)).toBe('business');
    expect(await planOf(w, b)).toBe('free');
    expect(await billingOf(w, b)).toStrictEqual({});
  });

  it('events come in any order, and more than once: the state is the same in the end', async () => {
    const orders = [[0, 1, 2], [2, 1, 0], [1, 0, 2], [2, 0, 1], [1, 2, 0], [0, 2, 1], [0, 0, 1, 1, 2, 2], [2, 2, 2]];
    for (const order of orders) {
      const w = on();
      const a = await signIn(w, USER_A, TOKEN_A);
      await w.app.startCheckout(a.write, 'team');
      w.stripe.pay('cs_sim1');
      const deliveries = w.stripe.take();
      for (const index of order) await send(w, deliveries[index] as StripeDelivery);
      // (An invoice alone names no subscription: until another event did, there is none to ask about.)
      expect(await planOf(w, a)).toBe(order.every((index) => index === 2) ? 'free' : 'team');
    }
  });

  it('news of an invoice before any subscription of the account was named asks nothing of Stripe, and is no event to warn about', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.app.startCheckout(a.write, 'team');
    const asked = w.stripe.requests.length;
    await send(w, signed(w, 'invoice.paid', { customer: 'cus_sim1' }));
    expect(w.stripe.requests).toHaveLength(asked);
    expect([warned(w), errors(w)]).toEqual([[], []]);
    expect(await billingOf(w, a)).toStrictEqual({});
  });

  it('an event is acted on once: Stripe\'s second delivery of it asks nothing and changes nothing', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.app.startCheckout(a.write, 'team');
    w.stripe.pay('cs_sim1');
    const [completed] = w.stripe.take() as [StripeDelivery];
    await send(w, completed);
    const before = await row(w, a);
    w.stripe.requests.length = 0;
    await send(w, completed);
    // Signed again later (a redelivery carries a new signature of the same event).
    w.clock.advance(3600);
    await w.app.handleBillingWebhook(completed.body, w.stripe.sign(completed.body));
    expect(w.stripe.requests).toEqual([]);
    expect(await row(w, a)).toEqual(before);
    // The memory of it lasts a week, as long as Stripe may send it again and longer.
    expect(await w.config.list('billing:event:')).toEqual([{ key: 'billing:event:evt_sim1', value: T0 }]);
    w.clock.advance(7 * 24 * 3600 - 3601);
    expect(await w.config.list('billing:event:')).toHaveLength(1);
    w.clock.advance(1);
    expect(await w.config.list('billing:event:')).toEqual([]);
  });

  it('is never believed for what it carries: the state is what Stripe says of the subscription when it is asked', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.app.startCheckout(a.write, 'team');
    const { id } = w.stripe.pay('cs_sim1');
    const [, created] = w.stripe.take() as [StripeDelivery, StripeDelivery];
    // The event says "active, team"; by the time it arrives the subscription has ended.
    w.stripe.change(id, { status: 'canceled' });
    await send(w, created);
    expect(await planOf(w, a)).toBe('free');
    expect((await billingOf(w, a))?.status).toBe('canceled');
    // And an event that claims more than was paid for gets the account nothing.
    w.stripe.change(id, { status: 'active' });
    await send(w, signed(w, 'customer.subscription.updated', { id, customer: 'cus_sim1', status: 'active', items: { data: [{ price: { id: w.stripe.prices.business } }] } }));
    expect(await planOf(w, a)).toBe('team');
  });

  it('an event of another kind, or one that is no event, is acknowledged and nothing else: not even remembered', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.app.startCheckout(a.write, 'team');
    w.stripe.requests.length = 0;
    for (const delivery of [signed(w, 'customer.created', { id: 'cus_sim1', customer: 'cus_sim1' }), signed(w, 'charge.succeeded', { customer: 'cus_sim1' }), signed(w, 'invoice.paid', { customer: 'not a customer' })]) await send(w, delivery);
    for (const body of ['', 'not json', '[]', '{}']) await w.app.handleBillingWebhook(body, w.stripe.sign(body));
    expect(w.stripe.requests).toEqual([]);
    expect(await w.config.list('billing:event:')).toEqual([]);
    expect(await planOf(w, a)).toBe('free');
  });

  it('while Stripe retries a failed payment the paid plan stays; when the subscription ends, the account is back on the free plan', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const id = await subscribe(w, a, 'team');
    w.stripe.change(id, { status: 'past_due' }, 'invoice.payment_failed', 'customer.subscription.updated');
    await deliverAll(w);
    expect(await planOf(w, a)).toBe('team');
    expect((await billingOf(w, a))?.status).toBe('past_due');
    w.stripe.change(id, { status: 'canceled' }, 'customer.subscription.deleted');
    await deliverAll(w);
    expect(await planOf(w, a)).toBe('free');
    expect(await billingOf(w, a)).toEqual({ status: 'canceled', currentPeriodEnd: NEXT_MONTH, cancelAtPeriodEnd: false });
    expect((await me(w, a)).usage).toMatchObject({ meetingsLimit: 5 });
  });

  it('a payment that goes through after all brings the state back to paid, by the invoice event alone', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const id = await subscribe(w, a);
    w.stripe.change(id, { status: 'past_due' }, 'invoice.payment_failed');
    await deliverAll(w);
    expect((await billingOf(w, a))?.status).toBe('past_due');
    w.stripe.change(id, { status: 'active', periodEnd: Date.parse('2026-03-01T00:00:00.000Z') / 1000 }, 'invoice.paid');
    await deliverAll(w);
    expect(await billingOf(w, a)).toEqual({ status: 'active', currentPeriodEnd: '2026-03-01T00:00:00.000Z', cancelAtPeriodEnd: false });
  });

  it('every state that does not give the plan leaves the account on the free one', async () => {
    for (const status of SUBSCRIPTION_STATUSES) {
      const w = on();
      const a = await signIn(w, USER_A, TOKEN_A);
      const id = await subscribe(w, a, 'business');
      w.stripe.change(id, { status }, 'customer.subscription.updated');
      await deliverAll(w);
      expect(await planOf(w, a)).toBe(status === 'active' || status === 'past_due' ? 'business' : 'free');
      expect((await billingOf(w, a))?.status).toBe(status);
    }
  });

  it('what the customer does in the portal arrives the same way: another plan, and an end at the end of the period', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const id = await subscribe(w, a, 'personal');
    w.stripe.change(id, { price: w.stripe.prices.business }, 'customer.subscription.updated');
    await deliverAll(w);
    expect(await planOf(w, a)).toBe('business');
    w.stripe.change(id, { cancelAtPeriodEnd: true }, 'customer.subscription.updated');
    await deliverAll(w);
    expect(await planOf(w, a)).toBe('business');
    expect(await billingOf(w, a)).toEqual({ status: 'active', currentPeriodEnd: NEXT_MONTH, cancelAtPeriodEnd: true });
  });

  it('a price that is none of the three plans gives no paid plan while it lasts, whatever plan the subscription gave before, and the operator is told once per event (the state is kept up all the same)', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const id = await subscribe(w, a, 'personal');
    w.fromNowOn();
    w.stripe.change(id, { price: 'price_somethingElse', cancelAtPeriodEnd: true }, 'customer.subscription.updated');
    await deliverAll(w);
    expect(await planOf(w, a)).toBe('free');
    expect('plan' in (await row(w, a))).toBe(false);
    expect(await billingOf(w, a)).toEqual({ status: 'active', currentPeriodEnd: NEXT_MONTH, cancelAtPeriodEnd: true });
    expect(errors(w)).toEqual([{ level: 'error', message: expect.stringContaining('price'), data: { orgId: a.orgId } }]);
    // A price of ours again gives its plan again.
    w.stripe.change(id, { price: w.stripe.prices.team }, 'customer.subscription.updated');
    await deliverAll(w);
    expect(await planOf(w, a)).toBe('team');
    expect(errors(w)).toHaveLength(1);
    // It ends like any other.
    w.stripe.change(id, { status: 'canceled' }, 'customer.subscription.deleted');
    await deliverAll(w);
    expect(await planOf(w, a)).toBe('free');
  });

  it('when Stripe cannot be asked, the answer is "busy" and the event is not taken for done: Stripe\'s next delivery of it is acted on', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.app.startCheckout(a.write, 'team');
    w.stripe.pay('cs_sim1');
    const deliveries = w.stripe.take();
    w.stripe.outage = 503;
    w.fromNowOn();
    for (const delivery of deliveries.slice(0, 2)) await expectAppError(send(w, delivery), 'busy');
    expect(await w.config.list('billing:event:')).toEqual([]);
    expect(await planOf(w, a)).toBe('free');
    expect(errors(w)).toEqual([1, 2].map(() => ({ level: 'error', message: expect.any(String), data: { status: 503, code: 'api_error' } })));
    w.stripe.outage = undefined;
    await send(w, deliveries[0] as StripeDelivery);
    expect(await planOf(w, a)).toBe('team');
  });

  it('a failure of the store is not taken for done either, and is not dressed up', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.app.startCheckout(a.write, 'team');
    w.stripe.pay('cs_sim1');
    const [completed] = w.stripe.take() as [StripeDelivery];
    justBefore(w, a.orgId, 'replace', 'billing', async () => {
      throw new Error('store down');
    });
    expect(await failure(send(w, completed))).toMatchObject({ message: 'store down' });
    expect(await w.config.list('billing:event:')).toEqual([]);
    await send(w, completed);
    expect(await planOf(w, a)).toBe('team');
  });

  it('a subscription Stripe does not know, of a customer of an account here, changes nothing, and the operator is told (the key and the events are not of the same mode): no quiet warning', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.app.startCheckout(a.write, 'team');
    w.fromNowOn();
    await send(w, signed(w, 'customer.subscription.created', { id: 'sub_none', customer: 'cus_sim1' }));
    expect(await row(w, a)).toStrictEqual({ customerId: 'cus_sim1', rev: 0 });
    expect(errors(w)).toEqual([{ level: 'error', message: expect.stringContaining('does not know'), data: { orgId: a.orgId } }]);
    expect(warned(w)).toEqual([]);
    // (Acknowledged: Stripe does not send it again and again.)
    expect(await w.config.list('billing:event:')).toHaveLength(1);
  });

  it('an event whose handling stopped half-way without a failure (the function died while Stripe was asked) is acted on when Stripe sends it again', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const id = await subscribe(w, a, 'team');
    w.stripe.change(id, { status: 'canceled' }, 'customer.subscription.deleted');
    const [ended] = w.stripe.take() as [StripeDelivery];
    // The first delivery never gets its answer from Stripe, and nothing ends it.
    const within = w.stripeGateway.within;
    deadlines(w, new AbortController().signal);
    void send(w, ended);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await w.config.list('billing:event:evt_sim4')).toEqual([]);
    w.stripeGateway.within = within;
    delete (w.stripeGateway as Partial<typeof w.stripeGateway>).subscription;
    await send(w, ended);
    expect((await billingOf(w, a))?.status).toBe('canceled');
    expect(await planOf(w, a)).toBe('free');
    expect(await w.config.list('billing:event:evt_sim4')).toHaveLength(1);
  });

  it('everything one event asks of Stripe shares one deadline of ten seconds, inside the time the function has: when it passes, the answer is "busy" and the event is not taken for done', async () => {
    expect(BILLING_BUDGET_MS).toBe(10_000);
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    // Two payment pages are paid: the event of the second one asks about both subscriptions and ends one (three requests).
    await w.app.startCheckout(a.write, 'team');
    await w.app.startCheckout(a.write, 'business');
    w.stripe.pay('cs_sim1');
    await deliverAll(w);
    const second = w.stripe.pay('cs_sim2').id;
    const [completed, created] = w.stripe.take() as [StripeDelivery, StripeDelivery];
    const asked = deadlines(w);
    w.stripe.requests.length = 0;
    await send(w, completed);
    expect(asked).toEqual([BILLING_BUDGET_MS]);
    expect(apiCalls(w)).toEqual(['GET /v1/subscriptions/sub_sim2', 'GET /v1/subscriptions/sub_sim1', 'DELETE /v1/subscriptions/sub_sim2']);
    expect(stripeSub(w, second)?.status).toBe('canceled');
    // Stripe does not answer in time.
    const deadline = new AbortController();
    const late = deadlines(w, deadline.signal);
    w.fromNowOn();
    const sending = send(w, created);
    await new Promise((resolve) => setTimeout(resolve, 5));
    deadline.abort();
    await expectAppError(sending, 'busy');
    expect(late).toEqual([BILLING_BUDGET_MS]);
    expect(errors(w)).toEqual([{ level: 'error', message: expect.any(String), data: { status: 0, code: 'network' } }]);
    expect(await w.config.list('billing:event:evt_sim5')).toEqual([]);
  });
});

describe('a purchase and the time the function has', () => {
  it('the customer and the payment page of a first purchase are asked for within one deadline of ten seconds: when it passes the answer is "busy" and nothing was made', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const deadline = new AbortController();
    const asked = deadlines(w, deadline.signal);
    const starting = w.app.startCheckout(a.write, 'team');
    await new Promise((resolve) => setTimeout(resolve, 5));
    deadline.abort();
    await expectAppError(starting, 'busy');
    expect(asked).toEqual([BILLING_BUDGET_MS]);
    expect(apiCalls(w)).toEqual([]);
  });

  it('so is the payment page of an account that has its customer already', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.app.startCheckout(a.write, 'team');
    w.stripe.requests.length = 0;
    const deadline = new AbortController();
    const asked = deadlines(w, deadline.signal);
    const starting = w.app.startCheckout(a.write, 'team');
    await new Promise((resolve) => setTimeout(resolve, 5));
    deadline.abort();
    await expectAppError(starting, 'busy');
    expect(asked).toEqual([BILLING_BUDGET_MS]);
    expect(apiCalls(w)).toEqual([]);
  });
});

describe('the webhook: whose event it is', () => {
  it('an event of a customer nobody here made is acknowledged and ignored, with one line for the operator', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    await subscribe(w, a);
    w.fromNowOn();
    w.stripe.requests.length = 0;
    await send(w, signed(w, 'customer.subscription.updated', { id: 'sub_sim1', customer: 'cus_stranger' }));
    expect(w.stripe.requests).toEqual([]);
    expect(warned(w)).toEqual([{ level: 'warn', message: expect.any(String), data: undefined }]);
    expect(await planOf(w, a)).toBe('team');
  });

  it('a paid Checkout that names another account than the one its customer was made for moves no plan anywhere', async () => {
    const w = on();
    const { a, b } = await twoPeople(w);
    // B pays for a subscription with B's own customer; the event is made to say it was begun for A.
    await w.app.startCheckout(a.write, 'team');
    await w.app.startCheckout(b.write, 'business');
    const { id } = w.stripe.pay('cs_sim2');
    w.stripe.take();
    w.fromNowOn();
    await send(w, signed(w, 'checkout.session.completed', { customer: 'cus_sim2', subscription: id, client_reference_id: a.orgId }));
    expect(await planOf(w, a)).toBe('free');
    expect(await planOf(w, b)).toBe('free');
    expect(errors(w)).toEqual([{ level: 'error', message: expect.any(String), data: { orgId: b.orgId } }]);
    // The same event, saying what is true, is B's.
    await send(w, signed(w, 'checkout.session.completed', { customer: 'cus_sim2', subscription: id, client_reference_id: b.orgId }, 'evt_made2'));
    expect(await planOf(w, b)).toBe('business');
    expect(await planOf(w, a)).toBe('free');
  });

  it('an event that names the subscription of another customer gives the account nothing: Stripe says whose it is', async () => {
    const w = on();
    const { a, b } = await twoPeople(w);
    await w.app.startCheckout(a.write, 'personal');
    const paid = await subscribe(w, b, 'business');
    w.fromNowOn();
    for (const [index, type] of ['customer.subscription.created', 'customer.subscription.updated', 'checkout.session.completed'].entries()) {
      await send(w, signed(w, type, { id: paid, subscription: paid, customer: 'cus_sim1' }, `evt_made${index}`));
    }
    expect(await planOf(w, a)).toBe('free');
    expect(await row(w, a)).toStrictEqual({ customerId: 'cus_sim1', rev: 0 });
    expect(warned(w)).toHaveLength(3);
  });

  it('a customer whose row is another customer\'s (a purchase that lost the race for the account) is nobody\'s', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.app.startCheckout(a.write, 'team');
    // What leads from a second customer to the account, without the account having it.
    await w.config.set('billing:customer:cus_other', a.orgId);
    await send(w, signed(w, 'customer.subscription.created', { id: 'sub_sim1', customer: 'cus_other' }));
    expect(await row(w, a)).toStrictEqual({ customerId: 'cus_sim1', rev: 0 });
    // And a customer that leads to an account without any row.
    await w.config.set('billing:customer:cus_lost', 'org_gone');
    await send(w, signed(w, 'customer.subscription.created', { id: 'sub_sim1', customer: 'cus_lost' }, 'evt_made2'));
    expect(warned(w).length).toBe(2);
  });
});

describe('the webhook: one subscription per account', () => {
  it('late news of a subscription that is over does not touch the one the account has now', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const first = await subscribe(w, a, 'personal');
    w.stripe.change(first, { status: 'canceled' }, 'customer.subscription.deleted');
    const [late] = w.stripe.take() as [StripeDelivery];
    await send(w, signed(w, 'customer.subscription.updated', { id: first, customer: 'cus_sim1' }));
    expect(await planOf(w, a)).toBe('free');
    const second = await subscribe(w, a, 'business');
    expect(second).not.toBe(first);
    expect(await planOf(w, a)).toBe('business');
    await send(w, late);
    expect(await planOf(w, a)).toBe('business');
    expect((await row(w, a)).subscriptionId).toBe(second);
  });

  it('a second subscription that is paid while the first one is not over is cancelled at once, and the operator is told to refund it', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    // Two payment pages are open (two tabs), and both are paid.
    await w.app.startCheckout(a.write, 'team');
    await w.app.startCheckout(a.write, 'business');
    const first = w.stripe.pay('cs_sim1').id;
    await deliverAll(w);
    const second = w.stripe.pay('cs_sim2').id;
    w.fromNowOn();
    await deliverAll(w);
    expect(stripeSub(w, second)?.status).toBe('canceled');
    expect(stripeSub(w, first)?.status).toBe('active');
    expect(await planOf(w, a)).toBe('team');
    expect((await row(w, a)).subscriptionId).toBe(first);
    expect(errors(w)).toEqual([refundLine(a.orgId)]);
    expect(BILLING_REFUND).toMatch(/^a subscription was paid for and cancelled at once: refund/);
  });

  it('a second subscription that is paid while the first one was never paid for takes its place: the unpaid one is ended, and nobody loses what they paid for', async () => {
    for (const status of ['incomplete', 'unpaid', 'paused', 'trialing'] as const) {
      const w = on();
      const a = await signIn(w, USER_A, TOKEN_A);
      await w.app.startCheckout(a.write, 'personal');
      await w.app.startCheckout(a.write, 'business');
      const first = w.stripe.pay('cs_sim1').id;
      w.stripe.change(first, { status });
      await deliverAll(w);
      expect(await planOf(w, a)).toBe('free');
      const second = w.stripe.pay('cs_sim2').id;
      w.fromNowOn();
      await deliverAll(w);
      expect(stripeSub(w, first)?.status).toBe('canceled');
      expect(stripeSub(w, second)?.status).toBe('active');
      expect(await planOf(w, a)).toBe('business');
      expect((await row(w, a)).subscriptionId).toBe(second);
      expect(errors(w)).toEqual([]);
    }
  });

  it('of two subscriptions of which neither gives a plan the account keeps the one it has', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.app.startCheckout(a.write, 'personal');
    await w.app.startCheckout(a.write, 'business');
    const first = w.stripe.pay('cs_sim1').id;
    w.stripe.change(first, { status: 'incomplete' });
    await deliverAll(w);
    const second = w.stripe.pay('cs_sim2').id;
    w.stripe.change(second, { status: 'incomplete' });
    await deliverAll(w);
    expect(stripeSub(w, first)?.status).toBe('incomplete');
    expect(stripeSub(w, second)?.status).toBe('canceled');
    expect((await row(w, a)).subscriptionId).toBe(first);
  });

  it('a new subscription takes the place of one that is over, also when Stripe has not said yet that it is', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const first = await subscribe(w, a, 'personal');
    // The first one ends at Stripe; the event about it is still on its way when the second one is paid.
    w.stripe.change(first, { status: 'canceled' });
    await w.config.forOrg(a.orgId).set('billing', JSON.stringify({ ...(await row(w, a)), status: 'canceled' }));
    await w.app.startCheckout(a.write, 'team');
    await w.config.forOrg(a.orgId).set('billing', JSON.stringify({ ...(await row(w, a)), status: 'active' }));
    const second = w.stripe.pay('cs_sim2').id;
    await deliverAll(w);
    expect(stripeSub(w, second)?.status).toBe('active');
    expect(await planOf(w, a)).toBe('team');
    expect((await row(w, a)).subscriptionId).toBe(second);
  });

  it('a second one whose first is gone from Stripe altogether takes its place', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.app.startCheckout(a.write, 'team');
    await w.config.forOrg(a.orgId).set('billing', JSON.stringify({ customerId: 'cus_sim1', rev: 5, subscriptionId: 'sub_gone', status: 'canceled', plan: 'personal', currentPeriodEnd: T0, cancelAtPeriodEnd: false }));
    await w.app.startCheckout(a.write, 'team');
    const { id } = w.stripe.pay('cs_sim2');
    await deliverAll(w);
    expect(await row(w, a)).toMatchObject({ subscriptionId: id, plan: 'team', rev: 8 });
  });
});

describe('the webhook: events that arrive at the same moment', () => {
  it('converge on what Stripe said last: an answer that was overtaken is asked for again, never stored over the newer one', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const id = await subscribe(w, a, 'team');
    w.stripe.change(id, { status: 'past_due' }, 'customer.subscription.updated');
    const [first] = w.stripe.take() as [StripeDelivery];
    // The first event was answered "past_due"; before it is stored, the subscription ends and the event about THAT is handled completely.
    justBefore(w, a.orgId, 'replace', 'billing', async () => {
      w.stripe.change(id, { status: 'canceled' }, 'customer.subscription.deleted');
      await deliverAll(w);
    });
    await send(w, first);
    expect((await billingOf(w, a))?.status).toBe('canceled');
    expect(await planOf(w, a)).toBe('free');
  });

  it('never take a row for the one that was read because it looks the same: every write is a revision of its own', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const id = await subscribe(w, a, 'team');
    const before = (await row(w, a)).rev as number;
    w.stripe.change(id, {}, 'customer.subscription.updated', 'customer.subscription.updated');
    await deliverAll(w);
    expect((await row(w, a)).rev).toBe(before + 2);
  });

  it('leave the plan at what the stored state says, whichever of them writes the plan last', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const id = await subscribe(w, a, 'team');
    w.stripe.change(id, { price: w.stripe.prices.business }, 'customer.subscription.updated');
    const [first] = w.stripe.take() as [StripeDelivery];
    // The first event stored "business" and is about to write the plan; the second one stores "personal" and writes it first.
    justBefore(w, a.orgId, 'set', 'plan', async () => {
      w.stripe.change(id, { price: w.stripe.prices.personal }, 'customer.subscription.updated');
      await deliverAll(w);
    });
    await send(w, first);
    expect((await row(w, a)).plan).toBe('personal');
    expect(await planOf(w, a)).toBe('personal');
  });

  it('an account that is erased while an event is handled gets no row and no plan back', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const id = await subscribe(w, a, 'team');
    w.stripe.change(id, { cancelAtPeriodEnd: true }, 'customer.subscription.updated');
    const [event] = w.stripe.take() as [StripeDelivery];
    justBefore(w, a.orgId, 'replace', 'billing', () => deleteForGood(w, a));
    await send(w, event);
    expect(await keys(w, a.orgId)).not.toContain('billing');
    expect(await keys(w, a.orgId)).not.toContain('plan');
  });

  it('an account that is erased after the state was stored, before its plan is written, gets no plan back either', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const id = await subscribe(w, a, 'team');
    w.stripe.change(id, { cancelAtPeriodEnd: true }, 'customer.subscription.updated');
    const [event] = w.stripe.take() as [StripeDelivery];
    // (The row is read once more after it was stored, to write the plan it gives: the account goes right before that.)
    justBefore(w, a.orgId, 'replace', 'billing', async () => justBefore(w, a.orgId, 'get', 'billing', () => deleteForGood(w, a)));
    await send(w, event);
    expect(await keys(w, a.orgId)).not.toContain('billing');
    expect(await keys(w, a.orgId)).not.toContain('plan');
  });
});

describe('the operator\'s own setting of a plan', () => {
  it('works as before for an account without a subscription, and holds', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.app.setAccountPlan(ADMIN, a.orgId, { plan: 'business', extraHours: 3 });
    expect(await planOf(w, a)).toBe('business');
    // Going to a payment page and coming back without paying changes nothing of it.
    await w.app.startCheckout(a.write, 'personal');
    expect(await planOf(w, a)).toBe('business');
    expect(await billingOf(w, a)).toStrictEqual({});
  });

  it('holds until the next event of the subscription of the account: with a subscription, the subscription decides the plan', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const id = await subscribe(w, a, 'personal');
    await w.app.setAccountPlan(ADMIN, a.orgId, { plan: 'business' });
    expect(await planOf(w, a)).toBe('business');
    w.stripe.change(id, {}, 'invoice.paid');
    await deliverAll(w);
    expect(await planOf(w, a)).toBe('personal');
  });

  it('keeps the extra hours it gave through every change of the subscription: billing writes the plan and nothing else', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    await w.app.setAccountPlan(ADMIN, a.orgId, { plan: 'free', extraHours: 7 });
    const id = await subscribe(w, a, 'personal');
    expect((await me(w, a)).usage).toMatchObject({ limitSeconds: (10 + 7) * 3600 });
    w.stripe.change(id, { status: 'canceled' }, 'customer.subscription.deleted');
    await deliverAll(w);
    expect(JSON.parse((await w.config.forOrg(a.orgId).get('plan')) as string)).toEqual({ plan: 'free', extraSeconds: 7 * 3600 });
  });
});

describe('deleting the account', () => {
  it('ends the subscription at Stripe at once when the deletion is scheduled: nothing is charged for an account that is going', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const id = await subscribe(w, a, 'team');
    await w.app.deleteAccount(a.write);
    expect(stripeSub(w, id)?.status).toBe('canceled');
    const again = await signIn(w, USER_A, TOKEN_A);
    expect(await planOf(w, again)).toBe('free');
    expect((await billingOf(w, again))?.status).toBe('canceled');
    // What Stripe then says of it changes nothing. (The owner asked for this end: nothing is to be refunded.)
    await deliverAll(w);
    expect(await planOf(w, again)).toBe('free');
    expect(errors(w)).toEqual([]);
  });

  it('the deletion is marked as scheduled before the subscription is ended: a payment page that is paid in that very moment is not left running', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const { url } = await w.app.startCheckout(a.write, 'team');
    // (Scheduling the deletion looks at the account's subscription: right then the open page is paid, and Stripe says so.)
    justBefore(w, a.orgId, 'get', 'billing', async () => {
      w.stripe.pay(url);
      await deliverAll(w);
    });
    await w.app.deleteAccount(a.write);
    expect(w.stripe.subscriptions.map((entry) => entry.status)).toEqual(['canceled']);
    expect(errors(w)).toEqual([refundLine(a.orgId)]);
  });

  it('cancelling the deletion does not bring the subscription back: the account goes on with the free plan, and can subscribe again', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const id = await subscribe(w, a, 'team');
    await w.app.deleteAccount(a.write);
    await deliverAll(w);
    const again = await signIn(w, USER_A, TOKEN_A);
    await w.app.cancelDeletion(again.write);
    expect(await planOf(w, again)).toBe('free');
    expect(stripeSub(w, id)?.status).toBe('canceled');
    const second = await subscribe(w, again, 'personal');
    expect(second).not.toBe(id);
    expect(await planOf(w, again)).toBe('personal');
    expect(w.stripe.customers).toHaveLength(1);
  });

  it('is not scheduled while the subscription cannot be ended: the owner is told to try again, and nothing was changed', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const id = await subscribe(w, a, 'team');
    w.stripe.outage = 503;
    await expectAppError(w.app.deleteAccount(a.write), 'busy');
    expect((await w.app.me(a.read)).account.deletion).toBeUndefined();
    expect(await w.config.list('deletion:org:')).toEqual([]);
    expect(await planOf(w, a)).toBe('team');
    // (Still signed in, still connected: nothing of the deletion was done.)
    expect((await w.app.me(a.read)).notion.connected).toBe(true);
    w.stripe.outage = undefined;
    await w.app.deleteAccount(a.write);
    expect(stripeSub(w, id)?.status).toBe('canceled');
  });

  it('asks nothing of Stripe for an account without a subscription, or with one that is over', async () => {
    const w = on();
    const { a, b } = await twoPeople(w);
    await w.app.startCheckout(a.write, 'team');
    const id = await subscribe(w, b);
    w.stripe.change(id, { status: 'canceled' }, 'customer.subscription.deleted');
    await deliverAll(w);
    w.stripe.requests.length = 0;
    await w.app.deleteAccount(a.write);
    expect(apiCalls(w)).toEqual([]);
    await w.app.deleteAccount(b.write);
    expect(apiCalls(w)).toEqual([]);
  });

  it('a subscription that is paid for after the deletion was scheduled (a payment page that was still open) is cancelled when Stripe reports it, and the operator is told once to refund it', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const { url } = await w.app.startCheckout(a.write, 'team');
    await w.app.deleteAccount(a.write);
    const { id } = w.stripe.pay(url);
    w.fromNowOn();
    await deliverAll(w);
    expect(stripeSub(w, id)?.status).toBe('canceled');
    expect(errors(w)).toEqual([refundLine(a.orgId)]);
    const again = await signIn(w, USER_A, TOKEN_A);
    expect(await planOf(w, again)).toBe('free');
    // (An account that is in use keeps what it pays for.)
    const b = await signIn(w, USER_B, TOKEN_B);
    const kept = await subscribe(w, b);
    expect(stripeSub(w, kept)?.status).toBe('active');
  });

  it('a subscription that begins after the deletion was scheduled and was not paid for is cancelled too: there is nothing to refund', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const { url } = await w.app.startCheckout(a.write, 'team');
    await w.app.deleteAccount(a.write);
    const { id } = w.stripe.pay(url);
    w.stripe.change(id, { status: 'incomplete' });
    await deliverAll(w);
    expect(stripeSub(w, id)?.status).toBe('canceled');
    expect(errors(w)).toEqual([]);
  });

  it('when Stripe cannot end the subscription that was paid for after the deletion was scheduled, nothing is said of a refund yet: Stripe sends the event again', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const { url } = await w.app.startCheckout(a.write, 'team');
    await w.app.deleteAccount(a.write);
    w.stripe.pay(url);
    const [completed] = w.stripe.take() as [StripeDelivery];
    const within = w.stripeGateway.within.bind(w.stripeGateway);
    w.stripeGateway.within = (ms) => {
      const provider = within(ms);
      // (What the gateway answers when Stripe cannot be asked: a failure of its own kind.)
      provider.cancelSubscription = () => w.stripeGateway.cancelSubscription('not an id');
      return provider;
    };
    await expectAppError(send(w, completed), 'busy');
    expect(errors(w).map((entry) => entry.message)).not.toContain(BILLING_REFUND);
  });

  it('erasing the account deletes the customer at Stripe, and what led from the customer to the account', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    await subscribe(w, a);
    await deleteForGood(w, a);
    expect(w.stripe.customers).toEqual([{ id: 'cus_sim1', account: a.orgId, deleted: true }]);
    expect(await w.config.list('billing:')).toEqual([{ key: 'billing:event:evt_sim1', value: T0 }, { key: 'billing:event:evt_sim2', value: T0 }, { key: 'billing:event:evt_sim3', value: T0 }]);
    expect(await keys(w, a.orgId)).not.toContain('billing');
    // Whatever Stripe still says of that customer is nobody's.
    w.fromNowOn();
    await deliverAll(w);
    await send(w, signed(w, 'invoice.paid', { customer: 'cus_sim1' }));
    expect(await keys(w, a.orgId)).not.toContain('billing');
    expect(errors(w)).toEqual([]);
  });

  it('the erasure by the sweep deletes the customer too; while Stripe cannot be reached the account waits for the next sweep, and keeps no other waiting', async () => {
    const w = on();
    const { a, b } = await twoPeople(w);
    await subscribe(w, a);
    await w.app.deleteAccount(a.write);
    await w.app.deleteAccount(b.write);
    w.clock.advance(31 * 24 * 3600);
    w.stripe.outage = 503;
    await w.app.sweep();
    expect(w.stripe.customers[0]?.deleted).toBe(false);
    // B (no customer) is erased all the same.
    expect(await w.config.list('deletion:org:')).toEqual([{ key: `deletion:org:${a.orgId}`, value: expect.any(String) }]);
    w.stripe.outage = undefined;
    await w.app.sweep();
    expect(w.stripe.customers[0]?.deleted).toBe(true);
    expect(await w.config.list('deletion:org:')).toEqual([]);
    expect(await w.config.list('billing:customer:')).toEqual([]);
  });

  it('"delete now" answers "busy" while Stripe cannot be reached, and finishes when it can', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    await subscribe(w, a);
    await w.app.deleteAccount(a.write);
    const again = await signIn(w, USER_A, TOKEN_A);
    w.stripe.outage = 503;
    await expectAppError(w.app.deleteAccountNow(again.write), 'busy');
    w.stripe.outage = undefined;
    await w.app.deleteAccountNow(again.write);
    expect(w.stripe.customers[0]?.deleted).toBe(true);
  });

  it('an empty account that is given up by joining another one takes its customer with it', async () => {
    const w = on();
    const { a, b } = await twoPeople(w);
    await w.app.startCheckout(b.write, 'team');
    const invite = await inviteToken(w, a);
    await signIn(w, USER_B, TOKEN_B, { invite });
    expect(w.stripe.customers).toEqual([{ id: 'cus_sim1', account: b.orgId, deleted: true }]);
    expect(await w.config.list('billing:customer:')).toEqual([]);
    expect(await w.config.list('deletion:org:')).toEqual([]);
    expect(errors(w)).toEqual([]);
    // Somebody who had no account gives up none: nothing is marked, nothing fails.
    await joinAs(w, a, userIdOf(3), 'ntn_NEWCOMER');
    expect(await w.config.list('deletion:org:')).toEqual([]);
    expect(errors(w)).toEqual([]);
  });

  it('an account with a subscription that is not over is not given up by joining another one, also while that subscription gives it no plan; once it is over, it is', async () => {
    const w = on();
    const { a, b } = await twoPeople(w);
    const id = await subscribe(w, b, 'team');
    for (const status of ['incomplete', 'unpaid', 'paused', 'trialing'] as const) {
      w.stripe.change(id, { status }, 'customer.subscription.updated');
      await deliverAll(w);
      expect(await planOf(w, b)).toBe('free');
      expect(await attemptSignIn(w, USER_B, TOKEN_B, { invite: await inviteToken(w, a) })).toEqual({ redirectUrl: joinUrl('plan') });
    }
    expect(w.stripe.customers[0]?.deleted).toBe(false);
    expect(stripeSub(w, id)?.status).toBe('trialing');
    w.stripe.change(id, { status: 'canceled' }, 'customer.subscription.deleted');
    await deliverAll(w);
    await joinAs(w, a, USER_B, TOKEN_B);
    expect(w.stripe.customers[0]?.deleted).toBe(true);
  });

  it('while Stripe cannot be reached, a person joins all the same: the account they gave up is due for deletion at once, and the sweep erases it and its customer when Stripe answers again', async () => {
    const w = on();
    const { a, b } = await twoPeople(w);
    await w.app.startCheckout(b.write, 'team');
    const invite = await inviteToken(w, a);
    w.stripe.outage = 503;
    w.fromNowOn();
    const joined = await signIn(w, USER_B, TOKEN_B, { invite });
    expect(joined.orgId).toBe(a.orgId);
    const now = w.clock.now();
    expect(await w.config.list('deletion:org:')).toEqual([{ key: `deletion:org:${b.orgId}`, value: JSON.stringify({ scheduledAt: now, purgeAt: now }) }]);
    expect(errors(w)).toEqual([{ level: 'error', message: expect.any(String), data: { status: 503, code: 'api_error' } }, { level: 'error', message: 'erasing an account failed', data: { orgId: b.orgId } }]);
    expect(w.stripe.customers[0]?.deleted).toBe(false);
    w.stripe.outage = undefined;
    await w.app.sweep();
    expect(w.stripe.customers[0]?.deleted).toBe(true);
    expect(await w.config.list('deletion:org:')).toEqual([]);
    expect(await keys(w, b.orgId)).not.toContain('billing');
  });

  it('a payment page of an account that is paid in the very moment the account is given up by joining: the subscription ends with the customer, and the operator is told to refund it', async () => {
    const w = on();
    const { a, b } = await twoPeople(w);
    const { url } = await w.app.startCheckout(b.write, 'team');
    const invite = await inviteToken(w, a);
    // (Joining looks at the billing of the account that is given up, finds no subscription, and comes to erase it: right before that the page is paid.)
    justBefore(w, b.orgId, 'get', 'billing', async () =>
      justBefore(w, b.orgId, 'get', 'billing', async () => {
        w.stripe.pay(url);
        await deliverAll(w);
      }),
    );
    w.fromNowOn();
    await signIn(w, USER_B, TOKEN_B, { invite });
    expect(w.stripe.subscriptions.map((entry) => entry.status)).toEqual(['canceled']);
    expect(errors(w)).toEqual([refundLine(b.orgId)]);
  });

  it('a payment page that is paid after joining found the account empty, before the account is marked as going: the subscription ends with the customer, and the operator is told to refund it', async () => {
    const w = on();
    const { a, b } = await twoPeople(w);
    const { url } = await w.app.startCheckout(b.write, 'team');
    const invite = await inviteToken(w, a);
    justBefore(w, undefined, 'set', `deletion:org:${b.orgId}`, async () => {
      w.stripe.pay(url);
      await deliverAll(w);
      expect(await storedPlan(w, b.orgId)).toBe('team');
    });
    w.fromNowOn();
    await signIn(w, USER_B, TOKEN_B, { invite });
    expect(w.stripe.subscriptions.map((entry) => entry.status)).toEqual(['canceled']);
    expect(w.stripe.customers[0]?.deleted).toBe(true);
    expect(errors(w)).toEqual([refundLine(b.orgId)]);
  });

  it('a payment that Stripe reports only after the account was given up or erased (its customer is gone here): the operator is told to refund it, by the event that completes the purchase and by no other', async () => {
    const w = on();
    const { a, b } = await twoPeople(w);
    const { url } = await w.app.startCheckout(b.write, 'team');
    w.stripe.pay(url);
    await joinAs(w, a, USER_B, TOKEN_B);
    expect(w.stripe.subscriptions.map((entry) => entry.status)).toEqual(['canceled']);
    w.fromNowOn();
    const asked = w.stripe.requests.length;
    await deliverAll(w);
    expect(errors(w)).toEqual([refundLine(b.orgId)]);
    // (The other three: about the subscription, its invoice and its end. Nobody's.)
    expect(warned(w)).toHaveLength(3);
    expect(w.stripe.requests).toHaveLength(asked);
    // Acted on once.
    expect(await w.config.list('billing:event:')).toHaveLength(4);
  });
});

describe('the sweep: what no event brought', () => {
  const DAY = 24 * 3600;
  /** `count` accounts, each with a paid subscription (customer `cus_sim<n>`, subscription `sub_sim<n>`). */
  async function payers(w: World, count: number): Promise<Person[]> {
    const people: Person[] = [];
    for (let n = 1; n <= count; n += 1) {
      const person = await signIn(w, userIdOf(n), `ntn_PAYER-${n}`);
      await subscribe(w, person);
      people.push(person);
    }
    return people;
  }

  it('a subscription that ended at Stripe without the event ever arriving: a day after the end of the paid period the sweep asks Stripe, and the account is back on the free plan', async () => {
    expect(BILLING_OVERDUE_SECONDS).toBe(DAY);
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const id = await subscribe(w, a, 'team');
    w.stripe.change(id, { status: 'canceled' });
    w.stripe.requests.length = 0;
    // The paid period ends on NEXT_MONTH (31 days on); until a day after it, nothing is asked.
    w.clock.advance(31 * DAY + BILLING_OVERDUE_SECONDS);
    await w.app.sweep();
    expect(apiCalls(w)).toEqual([]);
    expect(await storedPlan(w, a.orgId)).toBe('team');
    w.clock.advance(1);
    const asked = deadlines(w);
    await w.app.sweep();
    expect(apiCalls(w)).toEqual([`GET /v1/subscriptions/${id}`]);
    expect(asked).toEqual([BILLING_BUDGET_MS]);
    expect(await row(w, a)).toMatchObject({ status: 'canceled', subscriptionId: id });
    expect(await storedPlan(w, a.orgId)).toBe('free');
    // Done: the next sweep asks nothing.
    await w.app.sweep();
    expect(apiCalls(w)).toHaveLength(1);
    expect(errors(w)).toEqual([]);
  });

  it('a subscription that was renewed without the event ever arriving is brought up to date too, and so is a plan that is not the one the subscription gives', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const id = await subscribe(w, a, 'team');
    w.stripe.change(id, { periodEnd: Date.parse('2026-03-01T00:00:00.000Z') / 1000 });
    await w.config.forOrg(a.orgId).set('plan', JSON.stringify({ plan: 'free', extraSeconds: 0 }));
    w.clock.advance(32 * DAY + 1);
    await w.app.sweep();
    expect(await row(w, a)).toMatchObject({ status: 'active', currentPeriodEnd: '2026-03-01T00:00:00.000Z' });
    expect(await storedPlan(w, a.orgId)).toBe('team');
    // Up to date: nothing more is asked until that period is over for a day.
    w.stripe.requests.length = 0;
    await w.app.sweep();
    expect(apiCalls(w)).toEqual([]);
  });

  it('asks about no account whose subscription gives no plan, or that has none: an ended one, an unpaid one, a customer that never bought', async () => {
    const w = on();
    const [a, b, c] = (await payers(w, 2)).concat(await signIn(w, userIdOf(3), 'ntn_PAYER-3')) as [Person, Person, Person];
    await w.app.startCheckout(c.write, 'team');
    // (And what leads from a customer to an account that has no billing at all: a purchase that stopped half-way.)
    await w.config.set('billing:customer:cus_lost', 'org_gone');
    w.stripe.change('sub_sim1', { status: 'canceled' }, 'customer.subscription.deleted');
    w.stripe.change('sub_sim2', { status: 'unpaid' }, 'customer.subscription.updated');
    await deliverAll(w);
    w.stripe.requests.length = 0;
    w.clock.advance(400 * DAY);
    await w.app.sweep();
    expect(apiCalls(w)).toEqual([]);
    expect([await row(w, a), await row(w, b)]).toMatchObject([{ status: 'canceled' }, { status: 'unpaid' }]);
  });

  it('looks at five accounts per sweep, taking turns from where the last sweep stopped: every account gets its turn, however many there are', async () => {
    expect(BILLING_RECONCILE_ROWS).toBe(5);
    const w = on();
    const people = await payers(w, 7);
    for (const subscription of w.stripe.subscriptions) w.stripe.change(subscription.id, { status: 'canceled' });
    w.clock.advance(32 * DAY + 1);
    const plans = () => Promise.all(people.map((person) => storedPlan(w, person.orgId)));
    await w.app.sweep();
    expect(await plans()).toEqual(['free', 'free', 'free', 'free', 'free', 'team', 'team']);
    expect(await w.config.get('billing.reconcileCursor')).toBe('5');
    // The second sweep: the last two, and on from the first.
    w.stripe.change('sub_sim1', { status: 'active' });
    await w.config.forOrg((people[0] as Person).orgId).set('billing', JSON.stringify({ ...(await row(w, people[0] as Person)), status: 'active' }));
    w.stripe.change('sub_sim4', { status: 'active' });
    await w.config.forOrg((people[3] as Person).orgId).set('billing', JSON.stringify({ ...(await row(w, people[3] as Person)), status: 'active' }));
    w.stripe.requests.length = 0;
    await w.app.sweep();
    expect(apiCalls(w)).toEqual(['GET /v1/subscriptions/sub_sim6', 'GET /v1/subscriptions/sub_sim7', 'GET /v1/subscriptions/sub_sim1']);
    expect(await plans()).toEqual(['team', 'free', 'free', 'free', 'free', 'free', 'free']);
    expect(await w.config.get('billing.reconcileCursor')).toBe('3');
    w.stripe.requests.length = 0;
    await w.app.sweep();
    expect(apiCalls(w)).toEqual(['GET /v1/subscriptions/sub_sim4', 'GET /v1/subscriptions/sub_sim1']);
    expect(await w.config.get('billing.reconcileCursor')).toBe('1');
  });

  it('with fewer accounts than one sweep looks at, each is looked at once per sweep; with no customer at all nothing is kept', async () => {
    const w = on();
    await w.app.sweep();
    expect(await w.config.get('billing.reconcileCursor')).toBeUndefined();
    await payers(w, 2);
    for (const subscription of w.stripe.subscriptions) w.stripe.change(subscription.id, { status: 'canceled' });
    w.clock.advance(32 * DAY + 1);
    w.stripe.requests.length = 0;
    await w.app.sweep();
    expect(apiCalls(w)).toEqual(['GET /v1/subscriptions/sub_sim1', 'GET /v1/subscriptions/sub_sim2']);
    expect(await w.config.get('billing.reconcileCursor')).toBe('0');
  });

  it('an account that cannot be brought up to date now (Stripe does not answer) fails no sweep and keeps no other waiting: the operator is told which, and its next turn comes', async () => {
    const w = on();
    const [a, b] = (await payers(w, 2)) as [Person, Person];
    for (const subscription of w.stripe.subscriptions) w.stripe.change(subscription.id, { status: 'canceled' });
    w.clock.advance(32 * DAY + 1);
    // Stripe answers nothing about the first one.
    const within = w.stripeGateway.within.bind(w.stripeGateway);
    w.stripeGateway.within = (ms) => {
      const provider = within(ms);
      const subscription = provider.subscription.bind(provider);
      provider.subscription = (id) => (id === 'sub_sim1' ? w.stripeGateway.cancelSubscription('not an id') : subscription(id));
      return provider;
    };
    w.fromNowOn();
    await w.app.sweep();
    expect(errors(w)).toEqual([{ level: 'error', message: expect.any(String), data: { status: 0, code: 'invalid_id' } }, { level: 'error', message: expect.stringContaining('asking again'), data: { orgId: a.orgId } }]);
    expect([await storedPlan(w, a.orgId), await storedPlan(w, b.orgId)]).toEqual(['team', 'free']);
    w.stripeGateway.within = within;
    await w.app.sweep();
    expect(await storedPlan(w, a.orgId)).toBe('free');
  });

  it('an account whose deletion is scheduled and whose subscription went on all the same (it could not be ended then) has it ended, and the operator is told to refund what was taken since', async () => {
    const w = on();
    const a = await signIn(w, USER_A, TOKEN_A);
    const id = await subscribe(w, a, 'team');
    // (The mark of the deletion, without its subscription having been ended: a function that died in between.)
    await w.config.set(`deletion:org:${a.orgId}`, JSON.stringify({ scheduledAt: T0, purgeAt: '2027-01-01T00:00:00.000Z' }));
    w.clock.advance(32 * DAY + 1);
    w.fromNowOn();
    await w.app.sweep();
    expect(stripeSub(w, id)?.status).toBe('canceled');
    expect(errors(w)).toEqual([refundLine(a.orgId)]);
    expect(await storedPlan(w, a.orgId)).toBe('free');
  });
});

describe('a board', () => {
  it('is told that paid plans can be bought, so that it does not say they are in preparation', async () => {
    const w = on();
    const { meetingId, url } = await w.app.createMeetingManually(ADMIN, { title: 'Standup' });
    const [id, key] = [meetingId, url.split('/').at(-1) as string];
    const snapshot = await w.app.getSnapshot(id, key);
    expect(snapshot.paidPlans).toBe(true);
    expect(snapshot.meeting.id).toBe(id);
  });
});
