/** The Stripe gateway: exactly what is sent to Stripe, what is read of its answers, and that nothing secret leaves a failure. */
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { BillingError } from '../core/billing.js';
import { HttpStripeGateway, STRIPE_API_URL, STRIPE_DEADLINE_MS, STRIPE_VERSION } from './stripe-http.js';
import type { StripeOptions } from './stripe-http.js';

const KEY = 'sk_test_SECRET-KEY-do-not-leak';
const HOOK = 'whsec_SIGNING-SECRET-do-not-leak';
const PRICES = { personal: 'price_personal', team: 'price_team', business: 'price_business' };
const NOW = Date.parse('2026-01-01T00:00:00.000Z');
const SUB = { id: 'sub_1', object: 'subscription', customer: 'cus_1', status: 'active', cancel_at_period_end: false, current_period_end: 1_769_904_000, items: { data: [{ price: { id: 'price_team' } }] } };
const READ = { id: 'sub_1', customerId: 'cus_1', status: 'active', plan: 'team', currentPeriodEnd: '2026-02-01T00:00:00.000Z', cancelAtPeriodEnd: false };

interface Call {
  url: string;
  init: RequestInit;
}

function setup(answer: Response | Error | (() => Response), options: Partial<StripeOptions> = {}) {
  const calls: Call[] = [];
  const deadlines: number[] = [];
  const controller = new AbortController();
  const gateway = new HttpStripeGateway({
    secretKey: KEY,
    webhookSecret: HOOK,
    prices: PRICES,
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (typeof answer === 'function') return answer();
      if (answer instanceof Error) throw answer;
      return answer;
    }) as typeof fetch,
    abortAfter: (ms) => {
      deadlines.push(ms);
      return controller.signal;
    },
    ...options,
  });
  const only = (): Call => {
    expect(calls).toHaveLength(1);
    return calls[0] as Call;
  };
  const headers = (): Record<string, string> => only().init.headers as Record<string, string>;
  const form = (): Record<string, string> => Object.fromEntries(new URLSearchParams(only().init.body as string));
  return { gateway, calls, deadlines, signal: controller.signal, only, headers, form };
}

async function failure(promise: Promise<unknown>): Promise<BillingError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(BillingError);
    return error as BillingError;
  }
  throw new Error('expected the call to fail');
}

const CHECKOUT = { customerId: 'cus_1', accountId: 'org_a', plan: 'team', language: 'ja', successUrl: 'https://board.example/account.html?checkout=success#plan', cancelUrl: 'https://board.example/account.html?checkout=cancelled#plan' } as const;
const PORTAL = { customerId: 'cus_1', returnUrl: 'https://board.example/account.html#plan', language: 'ja' } as const;

describe('every request', () => {
  it('goes to the Stripe API with the secret key as a bearer token, the pinned API version, a deadline, and follows no redirect', async () => {
    const s = setup(Response.json(SUB));
    await s.gateway.subscription('sub_1');
    expect(STRIPE_API_URL).toBe('https://api.stripe.com');
    expect(STRIPE_VERSION).toBe('2024-06-20');
    expect(s.only().url).toBe('https://api.stripe.com/v1/subscriptions/sub_1');
    expect(s.headers()).toEqual({ authorization: `Bearer ${KEY}`, 'stripe-version': '2024-06-20' });
    expect(s.only().init.method).toBe('GET');
    expect(s.only().init.body).toBeUndefined();
    expect(s.only().init.redirect).toBe('error');
    expect(s.deadlines).toEqual([STRIPE_DEADLINE_MS]);
    expect(STRIPE_DEADLINE_MS).toBe(8000);
    expect(s.only().init.signal).toBe(s.signal);
  });

  it('uses the built-in deadline when none is given', async () => {
    const calls: RequestInit[] = [];
    const gateway = new HttpStripeGateway({ secretKey: KEY, webhookSecret: HOOK, prices: PRICES, fetch: (async (_url: string, init: RequestInit) => (calls.push(init), Response.json(SUB))) as typeof fetch });
    await gateway.subscription('sub_1');
    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(calls[0]?.signal?.aborted).toBe(false);
  });

  it('shares ONE deadline with every other request of the gateway it was asked for "within" a time: together they take no longer', async () => {
    const s = setup(() => Response.json(SUB));
    const within = s.gateway.within(10_000);
    expect(s.deadlines).toEqual([10_000]);
    await within.subscription('sub_1');
    await within.cancelSubscription('sub_1');
    await within.createCustomer('org_a').catch(() => undefined);
    // No deadline of its own for any of them: the one that was made when the time began.
    expect(s.deadlines).toEqual([10_000]);
    expect(s.calls.map((call) => call.init.signal)).toEqual([s.signal, s.signal, s.signal]);
    expect(s.calls.map((call) => (call.init.headers as Record<string, string>).authorization)).toEqual([1, 2, 3].map(() => `Bearer ${KEY}`));
    // The gateway itself goes on with a deadline per request.
    await s.gateway.subscription('sub_1');
    expect(s.deadlines).toEqual([10_000, STRIPE_DEADLINE_MS]);
  });

  it('"within" a time uses the built-in deadline when none is given: once the time is over, nothing more is asked', async () => {
    const signals: AbortSignal[] = [];
    const gateway = new HttpStripeGateway({ secretKey: KEY, webhookSecret: HOOK, prices: PRICES, fetch: (async (_url: string, init: RequestInit) => (signals.push(init.signal as AbortSignal), Response.json(SUB))) as typeof fetch });
    const within = gateway.within(1);
    await within.subscription('sub_1');
    await new Promise((resolve) => setTimeout(resolve, 20));
    await within.subscription('sub_1');
    expect(signals[1]).toBe(signals[0]);
    expect(signals[0]?.aborted).toBe(true);
  });

  it('that writes is a form with an idempotency key', async () => {
    const s = setup(Response.json({ id: 'cus_1' }));
    await s.gateway.createCustomer('org_a');
    expect(s.only().init.method).toBe('POST');
    expect(s.headers()).toEqual({ authorization: `Bearer ${KEY}`, 'stripe-version': '2024-06-20', 'content-type': 'application/x-www-form-urlencoded', 'idempotency-key': expect.any(String) });
    expect(typeof s.only().init.body).toBe('string');
  });

  it('can be pointed at another server (the simulator)', async () => {
    const s = setup(Response.json(SUB), { apiUrl: 'http://127.0.0.1:1/dev/stripe' });
    await s.gateway.subscription('sub_1');
    expect(s.only().url).toBe('http://127.0.0.1:1/dev/stripe/v1/subscriptions/sub_1');
  });
});

describe('a failure', () => {
  it('of the connection is a BillingError with status 0 and the code "network"', async () => {
    const s = setup(new Error(`connect ECONNREFUSED with ${KEY}`));
    const error = await failure(s.gateway.subscription('sub_1'));
    expect(error).toMatchObject({ status: 0, code: 'network', name: 'BillingError' });
  });

  it('of Stripe is a BillingError with the status and Stripe\'s code (its type where it names no code), and nothing else of the answer', async () => {
    const body = { error: { type: 'card_error', code: 'resource_missing', message: `No such customer for key ${KEY}: alice@example.com`, param: 'customer' } };
    const withCode = await failure(setup(Response.json(body, { status: 400 })).gateway.createCustomer('org_a'));
    expect(withCode).toMatchObject({ status: 400, code: 'resource_missing' });
    expect(`${withCode.message} ${JSON.stringify(withCode)} ${String(withCode.stack)}`).not.toMatch(/sk_test|alice|No such/);
    const typed = await failure(setup(Response.json({ error: { type: 'api_error' } }, { status: 500 })).gateway.createCustomer('org_a'));
    expect(typed).toMatchObject({ status: 500, code: 'api_error' });
  });

  it('never carries a code that is not a plain word: whatever else Stripe (or something in between) answered reads as "error"', async () => {
    for (const answer of [Response.json({ error: { code: `key ${KEY}` } }, { status: 401 }), Response.json({ error: { code: 7, type: ['x'] } }, { status: 401 }), Response.json({ error: 'text' }, { status: 401 }), Response.json(null, { status: 401 }), new Response('<html>bad gateway</html>', { status: 401 }), Response.json({ error: { code: 'a'.repeat(65) } }, { status: 401 })]) {
      expect(await failure(setup(answer).gateway.createCustomer('org_a'))).toMatchObject({ status: 401, code: 'error' });
    }
  });

  it('is what an answer that is no JSON is, even with a good status', async () => {
    expect(await failure(setup(new Response('ok', { status: 200 })).gateway.createCustomer('org_a'))).toMatchObject({ status: 200, code: 'malformed' });
  });
});

describe('createCustomer', () => {
  it('makes a customer that carries the account id and nothing of a person, and resolves with its id', async () => {
    const s = setup(Response.json({ id: 'cus_NEW1', object: 'customer', email: null }));
    expect(await s.gateway.createCustomer('org_a')).toBe('cus_NEW1');
    expect(s.only().url).toBe('https://api.stripe.com/v1/customers');
    expect(s.form()).toEqual({ 'metadata[account]': 'org_a' });
  });

  it('asks with a key of its own every time: an answer is never the one an earlier request for the account got (a failure, a customer that is gone since)', async () => {
    const a = setup(Response.json({ id: 'cus_1' }));
    await a.gateway.createCustomer('org_a');
    const again = setup(Response.json({ id: 'cus_1' }));
    await again.gateway.createCustomer('org_a');
    expect(a.headers()['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(again.headers()['idempotency-key']).not.toBe(a.headers()['idempotency-key']);
  });

  it('fails as malformed when the answer names no customer id', async () => {
    for (const body of [{}, { id: 'sub_1' }, { id: 7 }, [], { id: 'cus_a/b' }]) expect(await failure(setup(Response.json(body)).gateway.createCustomer('org_a'))).toMatchObject({ status: 200, code: 'malformed' });
  });
});

describe('createCheckout', () => {
  it('begins a subscription Checkout for the customer: one price, quantity one, card only, in Japanese, bound to the account, and back to the two addresses', async () => {
    const s = setup(Response.json({ id: 'cs_1', url: 'https://checkout.stripe.com/c/pay/cs_1' }));
    expect(await s.gateway.createCheckout(CHECKOUT)).toBe('https://checkout.stripe.com/c/pay/cs_1');
    expect(s.only().url).toBe('https://api.stripe.com/v1/checkout/sessions');
    expect(s.form()).toEqual({
      mode: 'subscription',
      customer: 'cus_1',
      client_reference_id: 'org_a',
      'line_items[0][price]': 'price_team',
      'line_items[0][quantity]': '1',
      'payment_method_types[0]': 'card',
      locale: 'ja',
      success_url: CHECKOUT.successUrl,
      cancel_url: CHECKOUT.cancelUrl,
      'subscription_data[metadata][account]': 'org_a',
    });
  });

  it('takes the price of the plan asked for', async () => {
    for (const plan of ['personal', 'team', 'business'] as const) {
      const s = setup(Response.json({ url: 'https://checkout.stripe.com/x' }));
      await s.gateway.createCheckout({ ...CHECKOUT, plan });
      expect(s.form()['line_items[0][price]']).toBe(`price_${plan}`);
    }
  });

  it('asks with a key of its own every time: two requests are two payment pages', async () => {
    const a = setup(Response.json({ url: 'https://checkout.stripe.com/a' }));
    const b = setup(Response.json({ url: 'https://checkout.stripe.com/b' }));
    await a.gateway.createCheckout(CHECKOUT);
    await b.gateway.createCheckout(CHECKOUT);
    expect(a.headers()['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(a.headers()['idempotency-key']).not.toBe(b.headers()['idempotency-key']);
    const fixed = setup(Response.json({ url: 'https://checkout.stripe.com/a' }), { newKey: () => 'key-1' });
    await fixed.gateway.createCheckout(CHECKOUT);
    expect(fixed.headers()['idempotency-key']).toBe('key-1');
  });

  it('fails as malformed when the answer names no address', async () => {
    for (const body of [{}, { url: null }, { url: 7 }, { url: '' }]) expect(await failure(setup(Response.json(body)).gateway.createCheckout(CHECKOUT))).toMatchObject({ code: 'malformed' });
  });
});

describe('the language of Stripe\'s own pages', () => {
  it('is the one asked for, on the payment page and in the portal', async () => {
    for (const language of ['ja', 'en'] as const) {
      const checkout = setup(Response.json({ url: 'https://checkout.stripe.com/x' }));
      await checkout.gateway.createCheckout({ ...CHECKOUT, language });
      const portal = setup(Response.json({ url: 'https://billing.stripe.com/x' }));
      await portal.gateway.createPortal({ ...PORTAL, language });
      expect([checkout.form().locale, portal.form().locale]).toEqual([language, language]);
    }
  });
});

describe('createPortal', () => {
  it('opens the customer portal for the customer, in Japanese, leading back to the address given', async () => {
    const s = setup(Response.json({ id: 'bps_1', url: 'https://billing.stripe.com/p/session/x' }));
    expect(await s.gateway.createPortal(PORTAL)).toBe('https://billing.stripe.com/p/session/x');
    expect(s.only().url).toBe('https://api.stripe.com/v1/billing_portal/sessions');
    expect(s.only().init.method).toBe('POST');
    expect(s.form()).toEqual({ customer: 'cus_1', return_url: PORTAL.returnUrl, locale: 'ja' });
    expect(s.headers()['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('fails as malformed when the answer names no address', async () => {
    expect(await failure(setup(Response.json({ id: 'bps_1' })).gateway.createPortal(PORTAL))).toMatchObject({ code: 'malformed' });
  });
});

describe('subscription', () => {
  it('reads the subscription as it is now', async () => {
    expect(await setup(Response.json(SUB)).gateway.subscription('sub_1')).toEqual(READ);
  });

  it('is undefined when Stripe knows none with this id (404), and a failure for every other refusal', async () => {
    expect(await setup(Response.json({ error: { code: 'resource_missing' } }, { status: 404 })).gateway.subscription('sub_1')).toBeUndefined();
    expect(await failure(setup(Response.json({ error: { type: 'api_error' } }, { status: 500 })).gateway.subscription('sub_1'))).toMatchObject({ status: 500 });
    expect(await failure(setup(Response.json({ error: { type: 'invalid_request_error' } }, { status: 400 })).gateway.subscription('sub_1'))).toMatchObject({ status: 400 });
  });

  it('asks nothing for what is no subscription id: nothing but an id ever becomes part of the address', async () => {
    for (const id of ['', 'cus_1', 'sub_1/../../customers/cus_2', 'sub_1?expand[]=customer', 'sub_ 1']) {
      const s = setup(Response.json(SUB));
      expect(await s.gateway.subscription(id)).toBeUndefined();
      expect(s.calls).toEqual([]);
    }
  });

  it('fails as malformed for an answer that is no subscription', async () => {
    expect(await failure(setup(Response.json({ id: 'sub_1' })).gateway.subscription('sub_1'))).toMatchObject({ status: 200, code: 'malformed' });
  });
});

describe('cancelSubscription', () => {
  it('ends the subscription at once and resolves with what it is afterwards', async () => {
    const s = setup(Response.json({ ...SUB, status: 'canceled' }));
    expect(await s.gateway.cancelSubscription('sub_1')).toEqual({ ...READ, status: 'canceled' });
    expect(s.only().url).toBe('https://api.stripe.com/v1/subscriptions/sub_1');
    expect(s.only().init.method).toBe('DELETE');
    expect(s.only().init.body).toBeUndefined();
    expect(s.headers()).toEqual({ authorization: `Bearer ${KEY}`, 'stripe-version': '2024-06-20' });
  });

  it('fails for what is no subscription id (without asking), for a refusal, and for an answer that is no subscription', async () => {
    const none = setup(Response.json(SUB));
    expect(await failure(none.gateway.cancelSubscription('cus_1/x'))).toMatchObject({ status: 0, code: 'invalid_id' });
    expect(none.calls).toEqual([]);
    expect(await failure(setup(Response.json({ error: { code: 'resource_missing' } }, { status: 404 })).gateway.cancelSubscription('sub_1'))).toMatchObject({ status: 404, code: 'resource_missing' });
    expect(await failure(setup(Response.json({ deleted: true })).gateway.cancelSubscription('sub_1'))).toMatchObject({ code: 'malformed' });
  });
});

describe('deleteCustomer', () => {
  it('deletes the customer', async () => {
    const s = setup(Response.json({ id: 'cus_1', object: 'customer', deleted: true }));
    await s.gateway.deleteCustomer('cus_1');
    expect(s.only().url).toBe('https://api.stripe.com/v1/customers/cus_1');
    expect(s.only().init.method).toBe('DELETE');
  });

  it('is fine with a customer that is gone already (404), and fails for every other refusal', async () => {
    await setup(Response.json({ error: { code: 'resource_missing' } }, { status: 404 })).gateway.deleteCustomer('cus_1');
    expect(await failure(setup(Response.json({ error: { type: 'api_error' } }, { status: 503 })).gateway.deleteCustomer('cus_1'))).toMatchObject({ status: 503, code: 'api_error' });
  });

  it('fails for what is no customer id, without asking', async () => {
    const s = setup(Response.json({}));
    expect(await failure(s.gateway.deleteCustomer('sub_1'))).toMatchObject({ status: 0, code: 'invalid_id' });
    expect(s.calls).toEqual([]);
  });
});

describe('a webhook request', () => {
  const body = JSON.stringify({ id: 'evt_1', type: 'customer.subscription.updated', data: { object: { id: 'sub_1', customer: 'cus_1' } } });
  const sign = (text: string, secret = HOOK, t = NOW / 1000): string => `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${text}`).digest('hex')}`;

  it('verifies with the signing secret of the endpoint, and with no other', () => {
    const { gateway } = setup(Response.json({}));
    expect(gateway.verify(body, sign(body), NOW)).toBe(true);
    expect(gateway.verify(body, sign(body, KEY), NOW)).toBe(false);
    expect(gateway.verify(`${body} `, sign(body), NOW)).toBe(false);
    expect(gateway.verify(body, undefined, NOW)).toBe(false);
    expect(gateway.verify(body, sign(body), NOW + 301_000)).toBe(false);
  });

  it('is read as the event it carries; what is no JSON, or no event that matters, is none', () => {
    const { gateway, calls } = setup(Response.json({}));
    expect(gateway.eventOf(body)).toEqual({ id: 'evt_1', customerId: 'cus_1', subscriptionId: 'sub_1' });
    expect(gateway.eventOf('{"id":"evt_1","type":"charge.succeeded","data":{"object":{"customer":"cus_1"}}}')).toBeUndefined();
    for (const text of ['', 'not json', '{', 'null', '[]']) expect(gateway.eventOf(text)).toBeUndefined();
    expect(calls).toEqual([]);
  });
});
