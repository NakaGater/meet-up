/** The Stripe simulator, driven through the REAL gateway: it answers the way src/adapters/stripe-http.ts assumes Stripe does. */
import { describe, expect, it } from 'vitest';
import { BillingError } from '../core/billing.js';
import { HttpStripeGateway } from '../adapters/stripe-http.js';
import { StripeSimulator } from './stripe-sim.js';

const T0 = Date.parse('2026-01-15T03:00:00.000Z');
const URLS = { successUrl: 'https://board.example/account.html?checkout=success#plan', cancelUrl: 'https://board.example/account.html?checkout=cancelled#plan' };
const ASKED = { language: 'ja' as const, ...URLS };

function setup(options: ConstructorParameters<typeof StripeSimulator>[1] = {}) {
  let now = T0;
  const sim = new StripeSimulator(() => now, options);
  const gateway = new HttpStripeGateway({ secretKey: sim.secretKey, webhookSecret: sim.webhookSecret, prices: sim.prices, fetch: sim.fetch });
  return { sim, gateway, advance: (seconds: number) => (now += seconds * 1000), now: () => now };
}
async function failure(promise: Promise<unknown>): Promise<BillingError> {
  try {
    await promise;
  } catch (error) {
    return error as BillingError;
  }
  throw new Error('expected a failure');
}
/** A customer of account `account` who paid for `plan`. */
async function subscribed(s: ReturnType<typeof setup>, account = 'org_a', plan: 'personal' | 'team' | 'business' = 'team') {
  const customerId = await s.gateway.createCustomer(account);
  const url = await s.gateway.createCheckout({ customerId, accountId: account, plan, ...ASKED });
  const subscription = s.sim.pay(url);
  return { customerId, url, subscriptionId: subscription.id };
}
const types = (s: ReturnType<typeof setup>): string[] => s.sim.take().map((delivery) => (JSON.parse(delivery.body) as { type: string }).type);

describe('the API', () => {
  it('answers only who presents the secret key', async () => {
    const s = setup();
    const stranger = new HttpStripeGateway({ secretKey: 'sk_other', webhookSecret: '', prices: s.sim.prices, fetch: s.sim.fetch });
    expect(await failure(stranger.createCustomer('org_a'))).toMatchObject({ status: 401 });
    expect(s.sim.customers).toEqual([]);
  });

  it('has a secret key, a signing secret and three prices of its own, or the ones it is given', () => {
    const s = setup();
    expect(s.sim.secretKey).toMatch(/^sk_test_/);
    expect(s.sim.webhookSecret).toMatch(/^whsec_/);
    expect(s.sim.prices).toEqual({ personal: 'price_simPersonal', team: 'price_simTeam', business: 'price_simBusiness' });
    const given = setup({ secretKey: 'sk_x', webhookSecret: 'whsec_x', prices: { personal: 'price_1', team: 'price_2', business: 'price_3' } });
    expect([given.sim.secretKey, given.sim.webhookSecret, given.sim.prices.team]).toEqual(['sk_x', 'whsec_x', 'price_2']);
  });

  it('keeps every request it got: the method, the path, the headers and the form', async () => {
    const s = setup();
    await s.gateway.createCustomer('org_a');
    expect(s.sim.requests).toEqual([{ method: 'POST', path: '/v1/customers', headers: expect.objectContaining({ 'stripe-version': '2024-06-20', 'idempotency-key': expect.stringMatching(/^[0-9a-f-]{36}$/) }), form: { 'metadata[account]': 'org_a' } }]);
  });

  it('refuses a POST without an idempotency key, and answers a key it saw before with the answer it gave then', async () => {
    const s = setup();
    const post = (key: string | undefined) => s.sim.fetch('https://api.stripe.com/v1/customers', { method: 'POST', headers: { authorization: `Bearer ${s.sim.secretKey}`, ...(key === undefined ? {} : { 'idempotency-key': key }) }, body: 'metadata[account]=org_a' });
    expect((await post(undefined)).status).toBe(400);
    const first = (await (await post('k1')).json()) as { id: string };
    const again = (await (await post('k1')).json()) as { id: string };
    const other = (await (await post('k2')).json()) as { id: string };
    expect(again.id).toBe(first.id);
    expect(other.id).not.toBe(first.id);
    expect(s.sim.customers.map((customer) => customer.id)).toEqual([first.id, other.id]);
  });

  it('makes a new customer every time the gateway asks for one: an account whose customer was deleted gets another, not the answer of before', async () => {
    const s = setup();
    const first = await s.gateway.createCustomer('org_a');
    await s.gateway.deleteCustomer(first);
    const second = await s.gateway.createCustomer('org_a');
    expect(second).not.toBe(first);
    expect(s.sim.customers).toEqual([{ id: first, account: 'org_a', deleted: true }, { id: second, account: 'org_a', deleted: false }]);
    // It can be bought for.
    expect(await s.gateway.createCheckout({ customerId: second, accountId: 'org_a', plan: 'team', ...ASKED })).toContain('/checkout/');
  });

  it('answers 404 to what is no route of it, and does nothing', async () => {
    const s = setup();
    const { customerId } = await subscribed(s);
    s.sim.take();
    const paths = [
      ['GET', '/v1/customers'],
      ['GET', `/v1/customers/${customerId}`],
      ['GET', '/v1/charges/ch_1'],
      ['PUT', '/v1/subscriptions/sub_sim1'],
      ['POST', '/v1/subscriptions/sub_sim1'],
      ['GET', '/v2/subscriptions/sub_sim1'],
      ['GET', '/x/v1/subscriptions/sub_sim1'],
      ['GET', '/v1/subscriptions/sub_sim1/items'],
      ['DELETE', '/v1/subscriptions/sub_sim1/items'],
      ['DELETE', `/v1/customers/${customerId}/sources`],
      ['GET', '/v1/checkout/sessions'],
      ['DELETE', '/v1/subscriptions'],
    ] as const;
    for (const [method, path] of paths) {
      const response = await s.sim.fetch(`https://api.stripe.com${path}`, { method, headers: { authorization: `Bearer ${s.sim.secretKey}`, 'idempotency-key': path } });
      expect([method, path, response.status, await response.json()]).toEqual([method, path, 404, { error: { type: 'invalid_request_error', code: 'resource_missing' } }]);
    }
    expect(s.sim.customers[0]).toMatchObject({ deleted: false });
    expect(s.sim.subscriptions[0]).toMatchObject({ status: 'active' });
    expect(s.sim.take()).toEqual([]);
  });

  it('answers in the shapes of Stripe: the object made, or an error with a type and a code', async () => {
    const s = setup();
    const ask = async (method: string, path: string, body?: string, key = 'sk'): Promise<unknown[]> => {
      const authorization = `Bearer ${key === 'sk' ? s.sim.secretKey : key}`;
      const response = await s.sim.fetch(`https://api.stripe.com${path}`, { method, headers: { authorization, ...(body === undefined ? {} : { 'idempotency-key': `${path} ${body}` }) }, body });
      return [response.status, await response.json()];
    };
    const error = (code: string) => ({ error: { type: 'invalid_request_error', code } });
    expect(await ask('GET', '/v1/subscriptions/sub_sim1', undefined, 'sk_other')).toEqual([401, error('api_key_invalid')]);
    expect(await ask('POST', '/v1/customers')).toEqual([400, error('idempotency_key_missing')]);
    expect(await ask('POST', '/v1/customers', 'metadata[account]=org_a')).toEqual([200, { id: 'cus_sim1', object: 'customer', metadata: { account: 'org_a' } }]);
    const session = `customer=cus_sim1&client_reference_id=org_a&line_items[0][price]=${s.sim.prices.team}&success_url=https://a.example/&cancel_url=https://b.example/`;
    expect(await ask('POST', '/v1/checkout/sessions', `mode=payment&${session}`)).toEqual([400, error('parameter_invalid')]);
    expect(await ask('POST', '/v1/checkout/sessions', `mode=subscription&${session}`)).toEqual([200, { id: 'cs_sim1', object: 'checkout.session', url: 'https://stripe.test/checkout/cs_sim1' }]);
    expect(await ask('POST', '/v1/billing_portal/sessions', 'customer=cus_sim1&return_url=https://a.example/')).toEqual([200, { id: 'bps_sim1', object: 'billing_portal.session', url: 'https://stripe.test/portal/bps_sim1' }]);
    expect(await ask('POST', '/v1/billing_portal/sessions', 'customer=cus_none')).toEqual([400, error('resource_missing')]);
    expect(await ask('DELETE', '/v1/customers/cus_sim1')).toEqual([200, { id: 'cus_sim1', object: 'customer', deleted: true }]);
  });

  it('answers every request with the status of an outage while one is set', async () => {
    const s = setup();
    s.sim.outage = 503;
    expect(await failure(s.gateway.createCustomer('org_a'))).toMatchObject({ status: 503, code: 'api_error' });
    expect(s.sim.customers).toEqual([]);
    s.sim.outage = undefined;
    expect(await s.gateway.createCustomer('org_a')).toBe('cus_sim1');
  });
});

describe('customers', () => {
  it('are made with the account they are labelled with, each with an id of its own', async () => {
    const s = setup();
    expect(await s.gateway.createCustomer('org_a')).toBe('cus_sim1');
    expect(await s.gateway.createCustomer('org_b')).toBe('cus_sim2');
    expect(s.sim.customers).toEqual([{ id: 'cus_sim1', account: 'org_a', deleted: false }, { id: 'cus_sim2', account: 'org_b', deleted: false }]);
  });

  it('are deleted with their subscriptions, which end at once (and Stripe says so); a customer that is gone is 404', async () => {
    const s = setup();
    const { customerId, subscriptionId } = await subscribed(s);
    s.sim.take();
    // (A subscription of the customer that had ended before is not ended, or spoken of, again.)
    const earlier = s.sim.pay(await s.gateway.createCheckout({ customerId, accountId: 'org_a', plan: 'personal', ...ASKED }));
    await s.gateway.cancelSubscription(earlier.id);
    s.sim.take();
    await s.gateway.deleteCustomer(customerId);
    expect(s.sim.customers[0]).toMatchObject({ deleted: true });
    expect((await s.gateway.subscription(subscriptionId))?.status).toBe('canceled');
    expect(types(s)).toEqual(['customer.subscription.deleted']);
    const again = await s.sim.fetch(`https://api.stripe.com/v1/customers/${customerId}`, { method: 'DELETE', headers: { authorization: `Bearer ${s.sim.secretKey}` } });
    expect(again.status).toBe(404);
    const unknown = await s.sim.fetch('https://api.stripe.com/v1/customers/cus_none', { method: 'DELETE', headers: { authorization: `Bearer ${s.sim.secretKey}` } });
    expect(unknown.status).toBe(404);
    // A subscription that had ended before is not ended again.
    expect(types(s)).toEqual([]);
  });

  it('leaves the subscriptions of other customers alone', async () => {
    const s = setup();
    const a = await subscribed(s, 'org_a');
    const b = await subscribed(s, 'org_b');
    await s.gateway.deleteCustomer(a.customerId);
    expect((await s.gateway.subscription(b.subscriptionId))?.status).toBe('active');
  });
});

describe('Checkout', () => {
  it('gives a payment page for a customer and a price, with an address of its own on the pages of the simulator', async () => {
    const s = setup({ pagesUrl: 'http://127.0.0.1:1/dev/stripe' });
    const customerId = await s.gateway.createCustomer('org_a');
    const url = await s.gateway.createCheckout({ customerId, accountId: 'org_a', plan: 'business', ...ASKED });
    expect(url).toBe('http://127.0.0.1:1/dev/stripe/checkout/cs_sim1');
    expect(s.sim.sessions).toEqual([{ id: 'cs_sim1', url, customerId, account: 'org_a', price: 'price_simBusiness', ...URLS, paid: false }]);
    expect(await s.gateway.createCheckout({ customerId, accountId: 'org_a', plan: 'team', ...ASKED })).toBe('http://127.0.0.1:1/dev/stripe/checkout/cs_sim2');
    // (Its pages are at stripe.test unless it is told where.)
    const plain = setup();
    expect(await plain.gateway.createCheckout({ customerId: await plain.gateway.createCustomer('org_a'), accountId: 'org_a', plan: 'team', ...ASKED })).toBe('https://stripe.test/checkout/cs_sim1');
  });

  it('refuses a customer it does not know or that was deleted, a price that is none of its own, and anything but a subscription', async () => {
    const s = setup();
    expect(await failure(s.gateway.createCheckout({ customerId: 'cus_none', accountId: 'org_a', plan: 'team', ...ASKED }))).toMatchObject({ status: 400, code: 'resource_missing' });
    const customerId = await s.gateway.createCustomer('org_a');
    const strange = new HttpStripeGateway({ secretKey: s.sim.secretKey, webhookSecret: '', prices: { ...s.sim.prices, team: 'price_unknown' }, fetch: s.sim.fetch });
    expect(await failure(strange.createCheckout({ customerId, accountId: 'org_a', plan: 'team', ...ASKED }))).toMatchObject({ status: 400, code: 'resource_missing' });
    const payment = await s.sim.fetch('https://api.stripe.com/v1/checkout/sessions', { method: 'POST', headers: { authorization: `Bearer ${s.sim.secretKey}`, 'idempotency-key': 'p' }, body: new URLSearchParams({ mode: 'payment', customer: customerId, 'line_items[0][price]': s.sim.prices.team }).toString() });
    expect(payment.status).toBe(400);
    await s.gateway.deleteCustomer(customerId);
    expect(await failure(s.gateway.createCheckout({ customerId, accountId: 'org_a', plan: 'team', ...ASKED }))).toMatchObject({ status: 400, code: 'resource_missing' });
    expect(s.sim.sessions).toEqual([]);
  });

  it('counts time in whole seconds, as Stripe does, whatever the clock says', async () => {
    const s = setup();
    s.advance(0.789);
    await subscribed(s);
    expect(s.sim.subscriptions[0]?.periodEnd).toBe(Date.parse('2026-02-15T03:00:00.000Z') / 1000);
    expect((await s.gateway.subscription('sub_sim1'))?.currentPeriodEnd).toBe('2026-02-15T03:00:00.000Z');
  });

  it('paying makes the subscription: active, of the price that was bought, paid until the same day of the next month; Stripe says so in three events', async () => {
    const s = setup();
    const { url, customerId } = await subscribed(s, 'org_a', 'team');
    expect(s.sim.subscriptions).toEqual([{ id: 'sub_sim1', customerId, account: 'org_a', price: 'price_simTeam', status: 'active', cancelAtPeriodEnd: false, periodEnd: Date.parse('2026-02-15T03:00:00.000Z') / 1000 }]);
    expect(await s.gateway.subscription('sub_sim1')).toEqual({ id: 'sub_sim1', customerId, status: 'active', plan: 'team', currentPeriodEnd: '2026-02-15T03:00:00.000Z', cancelAtPeriodEnd: false });
    expect(s.sim.sessions[0]).toMatchObject({ url, paid: true });
    const deliveries = s.sim.take();
    expect(deliveries.map((delivery) => (JSON.parse(delivery.body) as { type: string }).type)).toEqual(['checkout.session.completed', 'customer.subscription.created', 'invoice.paid']);
    expect(s.gateway.eventOf(deliveries[0]?.body as string)).toEqual({ id: 'evt_sim1', customerId, subscriptionId: 'sub_sim1', accountId: 'org_a' });
    expect(s.gateway.eventOf(deliveries[1]?.body as string)).toEqual({ id: 'evt_sim2', customerId, subscriptionId: 'sub_sim1' });
    expect(s.gateway.eventOf(deliveries[2]?.body as string)).toEqual({ id: 'evt_sim3', customerId });
    expect(s.sim.take()).toEqual([]);
  });

  it('a page is paid by its address or its id, once; nobody pays a page that is not there, or for a customer that is gone', async () => {
    const s = setup();
    const customerId = await s.gateway.createCustomer('org_a');
    const url = await s.gateway.createCheckout({ customerId, accountId: 'org_a', plan: 'team', ...ASKED });
    expect(s.sim.pay('cs_sim1').id).toBe('sub_sim1');
    expect(() => s.sim.pay(url)).toThrow('no open payment page');
    expect(() => s.sim.pay('cs_none')).toThrow('no open payment page');
    const second = await s.gateway.createCheckout({ customerId, accountId: 'org_a', plan: 'team', ...ASKED });
    await s.gateway.deleteCustomer(customerId);
    expect(() => s.sim.pay(second)).toThrow('no open payment page');
    expect(s.sim.subscriptions).toHaveLength(1);
  });
});

describe('the customer portal', () => {
  it('gives a page for a customer that leads back to where it is told; not for a customer it does not have', async () => {
    const s = setup();
    const customerId = await s.gateway.createCustomer('org_a');
    const url = await s.gateway.createPortal({ language: 'ja', customerId, returnUrl: 'https://board.example/account.html#plan' });
    expect(url).toBe('https://stripe.test/portal/bps_sim1');
    expect(s.sim.portals).toEqual([{ id: 'bps_sim1', url, customerId, returnUrl: 'https://board.example/account.html#plan' }]);
    expect(await failure(s.gateway.createPortal({ language: 'ja', customerId: 'cus_none', returnUrl: 'https://board.example/' }))).toMatchObject({ status: 400, code: 'resource_missing' });
    await s.gateway.deleteCustomer(customerId);
    expect(await failure(s.gateway.createPortal({ language: 'ja', customerId, returnUrl: 'https://board.example/' }))).toMatchObject({ status: 400 });
  });
});

describe('the language of a page', () => {
  it('is what the simulator was asked for, for the payment page and for the portal', async () => {
    const s = setup();
    const customerId = await s.gateway.createCustomer('org_a');
    await s.gateway.createCheckout({ customerId, accountId: 'org_a', plan: 'team', ...URLS, language: 'en' });
    await s.gateway.createPortal({ customerId, returnUrl: 'https://board.example/', language: 'en' });
    expect(s.sim.requests.slice(1).map((request) => request.form.locale)).toEqual(['en', 'en']);
  });
});

describe('a subscription', () => {
  it('is not there for an id nobody has', async () => {
    expect(await setup().gateway.subscription('sub_none')).toBeUndefined();
  });

  it('is cancelled at once through the API, and Stripe says so; one that ended is not there to cancel', async () => {
    const s = setup();
    const { subscriptionId } = await subscribed(s);
    s.sim.take();
    expect(await s.gateway.cancelSubscription(subscriptionId)).toMatchObject({ id: subscriptionId, status: 'canceled' });
    expect(types(s)).toEqual(['customer.subscription.deleted']);
    expect(await failure(s.gateway.cancelSubscription(subscriptionId))).toMatchObject({ status: 404, code: 'resource_missing' });
    expect(await failure(s.gateway.cancelSubscription('sub_none'))).toMatchObject({ status: 404 });
    expect(types(s)).toEqual([]);
  });

  it('changes the way Stripe or the customer changes it, with the events that are named', async () => {
    const s = setup();
    const { subscriptionId, customerId } = await subscribed(s);
    s.sim.take();
    s.sim.change(subscriptionId, { status: 'past_due' }, 'invoice.payment_failed', 'customer.subscription.updated');
    expect((await s.gateway.subscription(subscriptionId))?.status).toBe('past_due');
    const [failed, updated] = s.sim.take();
    expect(JSON.parse(failed?.body as string)).toMatchObject({ type: 'invoice.payment_failed', data: { object: { object: 'invoice', customer: customerId, subscription: subscriptionId } } });
    expect(JSON.parse(updated?.body as string)).toMatchObject({ type: 'customer.subscription.updated', data: { object: { object: 'subscription', id: subscriptionId, status: 'past_due' } } });
    s.sim.change(subscriptionId, { cancelAtPeriodEnd: true, price: s.sim.prices.business, periodEnd: 1_800_000_000 });
    expect(await s.gateway.subscription(subscriptionId)).toMatchObject({ plan: 'business', cancelAtPeriodEnd: true, status: 'past_due', currentPeriodEnd: new Date(1_800_000_000_000).toISOString() });
    expect(s.sim.take()).toEqual([]);
    expect(() => s.sim.change('sub_none', {})).toThrow('no such subscription');
  });
});

describe('an event', () => {
  it('is signed with the signing secret at the time it is made, and has an id of its own', async () => {
    const s = setup();
    await subscribed(s);
    const [first, second] = s.sim.take();
    expect(s.gateway.verify(first?.body as string, first?.signature, s.now())).toBe(true);
    expect(first?.signature).toMatch(new RegExp(`^t=${T0 / 1000},v1=[0-9a-f]{64}$`));
    expect((JSON.parse(first?.body as string) as { id: string; created: number }).created).toBe(T0 / 1000);
    expect((JSON.parse(second?.body as string) as { id: string }).id).not.toBe((JSON.parse(first?.body as string) as { id: string }).id);
    s.advance(301);
    expect(s.gateway.verify(first?.body as string, first?.signature, s.now())).toBe(false);
    expect(s.gateway.verify(first?.body as string, s.sim.sign(first?.body as string), s.now())).toBe(true);
  });

  it('carries the object as Stripe would send it: the session with its reference, the subscription with its state', async () => {
    const s = setup();
    const { customerId } = await subscribed(s, 'org_a', 'personal');
    const [completed, created] = s.sim.take().map((delivery) => JSON.parse(delivery.body) as Record<string, unknown>);
    expect(completed).toMatchObject({ object: 'event', data: { object: { id: 'cs_sim1', object: 'checkout.session', mode: 'subscription', status: 'complete', customer: customerId, subscription: 'sub_sim1', client_reference_id: 'org_a' } } });
    expect(created).toMatchObject({ data: { object: { id: 'sub_sim1', customer: customerId, status: 'active', cancel_at_period_end: false, items: { object: 'list', data: [{ id: 'si_sub_sim1', price: { id: 'price_simPersonal' } }] }, metadata: { account: 'org_a' } } } });
    // An event of an invoice is about the invoice, which has an id of its own and names the customer and the subscription.
    s.sim.change('sub_sim1', {}, 'invoice.paid', 'invoice.payment_failed');
    expect(s.sim.take().map((delivery) => (JSON.parse(delivery.body) as { data: unknown }).data)).toEqual([
      { object: { id: 'in_sim4', object: 'invoice', customer: customerId, subscription: 'sub_sim1' } },
      { object: { id: 'in_sim5', object: 'invoice', customer: customerId, subscription: 'sub_sim1' } },
    ]);
  });
});
