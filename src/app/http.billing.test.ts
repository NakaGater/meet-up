/** The routes of paid subscriptions, through the router: what a browser and the payment provider get back. */
import { describe, expect, it } from 'vitest';
import { SITE, TOKEN_A, TOKEN_B, USER_A, USER_B, joinAs, setup, signIn } from './accounts.test.helper.js';
import type { Person, World } from './accounts.test.helper.js';
import { route } from './http.js';
import type { HttpResponse } from './http.js';

const SESSION = '__Host-meetup-session';
const WEBHOOK = '/webhooks/stripe';

function world(billing = true) {
  const w = setup({}, { billing });
  const errors: unknown[] = [];
  const send = (method: string, path: string, headers: Record<string, string | undefined>, body = ''): Promise<HttpResponse> =>
    route(w.app, { method, path, query: {}, headers, body }, (error) => errors.push(error));
  /** A request as a page of the site sends it for the person. */
  const as = (person: Person, method: string, path: string, body?: unknown, headers: Record<string, string | undefined> = {}): Promise<HttpResponse> =>
    send(method, path, { cookie: `${SESSION}=${person.session}`, origin: SITE, 'x-requested-with': 'meetup', ...headers }, body === undefined ? '' : JSON.stringify(body));
  /** Stripe sends everything it has to say; resolves with the statuses it was answered. */
  const deliver = async (): Promise<number[]> => {
    const statuses = [];
    for (const { body, signature } of w.stripe.take()) statuses.push((await send('POST', WEBHOOK, { 'stripe-signature': signature }, body)).status);
    return statuses;
  };
  return { ...w, errors, send, as, deliver };
}
const json = (response: HttpResponse): unknown => JSON.parse(response.body);
const owner = (w: World): Promise<Person> => signIn(w, USER_A, TOKEN_A);

describe('POST /api/account/checkout', () => {
  it('answers 200 with the address of the payment page, and nothing else', async () => {
    const w = world();
    const a = await owner(w);
    const response = await w.as(a, 'POST', '/api/account/checkout', { plan: 'team' });
    expect(response.status).toBe(200);
    expect(json(response)).toEqual({ url: 'https://stripe.test/checkout/cs_sim1' });
    expect(response.headers['cache-control']).toBe('no-store');
    expect('cookies' in response).toBe(false);
    expect(w.errors).toEqual([]);
  });

  it('reads the plan from the body and from nowhere else: 400 for a body without one, for one that is no JSON, and for no paid plan', async () => {
    const w = world();
    const a = await owner(w);
    for (const body of [undefined, {}, { plan: 'free' }, { plans: 'team' }, ['team'], 'team']) {
      const response = await w.as(a, 'POST', '/api/account/checkout', body);
      expect([body, response.status]).toEqual([body, 400]);
    }
    expect((await w.send('POST', '/api/account/checkout', { cookie: `${SESSION}=${a.session}`, origin: SITE, 'x-requested-with': 'meetup' }, '{oops')).status).toBe(400);
    expect(w.stripe.requests).toEqual([]);
  });

  it('answers 401 without a session, 403 to a request that no page of this site sent and to a member, 409 while a subscription runs, 429 beyond the day\'s pages, 503 while the provider is down', async () => {
    const w = world();
    const a = await owner(w);
    const b = await joinAs(w, a, USER_B, TOKEN_B);
    const body = JSON.stringify({ plan: 'team' });
    expect((await w.send('POST', '/api/account/checkout', { origin: SITE, 'x-requested-with': 'meetup' }, body)).status).toBe(401);
    expect((await w.as(a, 'POST', '/api/account/checkout', { plan: 'team' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await w.as(a, 'POST', '/api/account/checkout', { plan: 'team' }, { 'x-requested-with': undefined })).status).toBe(403);
    const member = await w.as(b, 'POST', '/api/account/checkout', { plan: 'team' });
    expect([member.status, json(member)]).toEqual([403, { error: 'forbidden', message: 'forbidden' }]);
    expect(w.stripe.requests).toEqual([]);
    w.stripe.outage = 503;
    const down = await w.as(a, 'POST', '/api/account/checkout', { plan: 'team' });
    expect([down.status, down.headers['retry-after']]).toEqual([503, expect.any(String)]);
    w.stripe.outage = undefined;
    w.stripe.pay((json(await w.as(a, 'POST', '/api/account/checkout', { plan: 'team' })) as { url: string }).url);
    expect(await w.deliver()).toEqual([200, 200, 200]);
    const again = await w.as(a, 'POST', '/api/account/checkout', { plan: 'business' });
    expect([again.status, json(again)]).toEqual([409, { error: 'conflict', message: 'the account has a subscription' }]);
    for (let n = 0; n < 18; n += 1) await w.as(a, 'POST', '/api/account/billing-portal');
    const limited = await w.as(a, 'POST', '/api/account/billing-portal');
    expect([limited.status, limited.headers['retry-after']]).toEqual([429, expect.any(String)]);
    expect(w.errors).toEqual([]);
  });

  it('exists as POST only, and not at all while billing is off (404 before anybody is looked at)', async () => {
    const w = world();
    const a = await owner(w);
    for (const method of ['GET', 'PUT', 'DELETE']) expect((await w.as(a, method, '/api/account/checkout', { plan: 'team' })).status).toBe(404);
    for (const method of ['GET', 'PUT', 'DELETE']) expect((await w.as(a, method, '/api/account/billing-portal')).status).toBe(404);
    const off = world(false);
    const c = await owner(off);
    expect((await off.as(c, 'POST', '/api/account/checkout', { plan: 'team' })).status).toBe(404);
    expect((await off.as(c, 'POST', '/api/account/billing-portal')).status).toBe(404);
    expect((await off.send('POST', '/api/account/checkout', {}, '')).status).toBe(404);
  });
});

describe('POST /api/account/billing-portal', () => {
  it('answers 200 with the address of the portal once the account has a customer, 409 before', async () => {
    const w = world();
    const a = await owner(w);
    const before = await w.as(a, 'POST', '/api/account/billing-portal');
    expect([before.status, json(before)]).toEqual([409, { error: 'conflict', message: 'the account has no customer' }]);
    await w.as(a, 'POST', '/api/account/checkout', { plan: 'team' });
    const response = await w.as(a, 'POST', '/api/account/billing-portal');
    expect([response.status, json(response)]).toEqual([200, { url: 'https://stripe.test/portal/bps_sim1' }]);
    expect((await w.send('POST', '/api/account/billing-portal', {}, '')).status).toBe(403);
    expect((await w.send('POST', '/api/account/billing-portal', { origin: SITE, 'x-requested-with': 'meetup' }, '')).status).toBe(401);
  });
});

describe('the language of the payment service\'s pages', () => {
  /** The language Stripe was asked for, on the payment page and on the portal, when the browser sends `body` with what each route needs. */
  async function asked(body: Record<string, unknown>): Promise<unknown[]> {
    const w = world();
    const a = await owner(w);
    expect((await w.as(a, 'POST', '/api/account/checkout', { plan: 'team', ...body })).status).toBe(200);
    expect((await w.as(a, 'POST', '/api/account/billing-portal', body)).status).toBe(200);
    return w.stripe.requests.filter((request) => request.path.endsWith('/sessions')).map((request) => request.form.locale);
  }

  it('is English for the page of somebody who reads the site in English', async () => {
    expect(await asked({ language: 'en' })).toEqual(['en', 'en']);
  });

  it.each([['ja'], [undefined], [''], ['fr'], ['EN'], ['en-US'], ['en; drop'], [123], [null], [['en']], [{ toString: 'en' }]])('is Japanese for %j, and nothing of what was sent reaches Stripe', async (language) => {
    expect(await asked({ language })).toEqual(['ja', 'ja']);
  });

  it('is Japanese for the portal asked with no body, or with one that is no JSON', async () => {
    const w = world();
    const a = await owner(w);
    await w.as(a, 'POST', '/api/account/checkout', { plan: 'team' });
    expect((await w.as(a, 'POST', '/api/account/billing-portal')).status).toBe(200);
    expect((await w.send('POST', '/api/account/billing-portal', { cookie: `${SESSION}=${a.session}`, origin: SITE, 'x-requested-with': 'meetup' }, '{oops')).status).toBe(200);
    expect(w.stripe.requests.filter((request) => request.path === '/v1/billing_portal/sessions').map((request) => request.form.locale)).toEqual(['ja', 'ja']);
  });
});

describe('GET /api/me', () => {
  it('says the state of the billing of the account while billing is on, and no id of anything at the provider', async () => {
    const w = world();
    const a = await owner(w);
    expect((json(await w.as(a, 'GET', '/api/me')) as Record<string, unknown>).billing).toEqual({});
    w.stripe.pay((json(await w.as(a, 'POST', '/api/account/checkout', { plan: 'personal' })) as { url: string }).url);
    await w.deliver();
    const me = await w.as(a, 'GET', '/api/me');
    expect(json(me)).toMatchObject({ account: { plan: 'personal' }, billing: { status: 'active', currentPeriodEnd: '2026-02-01T00:00:00.000Z', cancelAtPeriodEnd: false } });
    expect(me.body).not.toMatch(/cus_|sub_|cs_/);
    const off = world(false);
    expect('billing' in (json(await off.as(await owner(off), 'GET', '/api/me')) as object)).toBe(false);
  });
});

describe('POST /webhooks/stripe', () => {
  it('acknowledges a signed event with 200 and an empty object, and the plan is the one that was paid for', async () => {
    const w = world();
    const a = await owner(w);
    w.stripe.pay((json(await w.as(a, 'POST', '/api/account/checkout', { plan: 'business' })) as { url: string }).url);
    const [first] = w.stripe.take();
    const response = await w.send('POST', WEBHOOK, { 'stripe-signature': first?.signature }, first?.body);
    expect([response.status, json(response)]).toEqual([200, { ok: true }]);
    expect((json(await w.as(a, 'GET', '/api/me')) as { account: { plan: string } }).account.plan).toBe('business');
    expect(w.errors).toEqual([]);
  });

  it('answers 400 without a detail to whatever Stripe did not sign, and changes nothing', async () => {
    const w = world();
    const a = await owner(w);
    w.stripe.pay((json(await w.as(a, 'POST', '/api/account/checkout', { plan: 'business' })) as { url: string }).url);
    const [first] = w.stripe.take() as [{ body: string; signature: string }];
    const before = await w.config.list('');
    w.stripe.requests.length = 0;
    const attempts: Array<[Record<string, string | undefined>, string]> = [
      [{}, first.body],
      [{ 'stripe-signature': '' }, first.body],
      [{ 'stripe-signature': first.signature.replace(/.$/, '0') === first.signature ? first.signature.replace(/.$/, '1') : first.signature.replace(/.$/, '0') }, first.body],
      [{ 'stripe-signature': first.signature }, `${first.body} `],
      // The signature in a header of another name is none.
      [{ 'x-stripe-signature': first.signature }, first.body],
      [{ 'stripe-signature': first.signature }, '{oops'],
    ];
    for (const [headers, body] of attempts) {
      const response = await w.send('POST', WEBHOOK, headers, body);
      expect([response.status, json(response)]).toEqual([400, { error: 'invalid', message: 'invalid' }]);
    }
    expect(await w.config.list('')).toEqual(before);
    expect(w.stripe.requests).toEqual([]);
    expect((json(await w.as(a, 'GET', '/api/me')) as { account: { plan: string } }).account.plan).toBe('free');
    expect(w.errors).toEqual([]);
  });

  it('answers 200 to a signed event it has nothing to do with, and to a signed body that is no event', async () => {
    const w = world();
    for (const body of [JSON.stringify({ id: 'evt_1', type: 'charge.succeeded', data: { object: {} } }), '{oops', '']) {
      expect((await w.send('POST', WEBHOOK, { 'stripe-signature': w.stripe.sign(body) }, body)).status).toBe(200);
    }
  });

  it('answers 503 while Stripe cannot be asked, so that Stripe sends the event again', async () => {
    const w = world();
    const a = await owner(w);
    w.stripe.pay((json(await w.as(a, 'POST', '/api/account/checkout', { plan: 'team' })) as { url: string }).url);
    const [first] = w.stripe.take() as [{ body: string; signature: string }];
    w.stripe.outage = 500;
    const response = await w.send('POST', WEBHOOK, { 'stripe-signature': first.signature }, first.body);
    expect([response.status, json(response)]).toEqual([503, { error: 'busy', message: 'busy' }]);
    w.stripe.outage = undefined;
    expect((await w.send('POST', WEBHOOK, { 'stripe-signature': first.signature }, first.body)).status).toBe(200);
    expect((json(await w.as(a, 'GET', '/api/me')) as { account: { plan: string } }).account.plan).toBe('team');
  });

  it('exists at exactly that path and method, and not at all while billing is off', async () => {
    const w = world();
    const body = '{}';
    const headers = { 'stripe-signature': w.stripe.sign(body) };
    for (const [method, path] of [['GET', WEBHOOK], ['PUT', WEBHOOK], ['POST', '/webhooks/stripe/'], ['POST', '/webhooks/stripe/x'], ['POST', '/api/webhooks/stripe']] as const) {
      expect([method, path, (await w.send(method, path, headers, body)).status]).toEqual([method, path, 404]);
    }
    const off = world(false);
    expect((await off.send('POST', WEBHOOK, headers, body)).status).toBe(404);
    expect((await off.send('POST', WEBHOOK, {}, body)).status).toBe(404);
  });
});
