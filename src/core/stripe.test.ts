/** Stripe's shapes (pure): the signature of a webhook request, the events that matter, a subscription as the API returns it. */
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { STRIPE_EVENT_TYPES, STRIPE_TOLERANCE_SECONDS, parseStripeEvent, parseStripeSubscription, stripeId, verifyStripeSignature } from './stripe.js';

const SECRET = 'whsec_test_0123456789abcdefghijklmnopqrstuv';
const NOW = Date.parse('2026-01-01T00:00:00.000Z');
const T = NOW / 1000;
const BODY = '{"id":"evt_1","type":"invoice.paid"}';
const mac = (body: string, t: number | string = T, secret = SECRET): string => createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
const header = (body: string, t: number | string = T, secret = SECRET): string => `t=${t},v1=${mac(body, t, secret)}`;
const verified = (body: string, value: string | undefined, secret = SECRET, now = NOW): boolean => verifyStripeSignature(body, value, secret, now);

describe('the signature of a webhook request', () => {
  it('is the HMAC-SHA256 of "<t>.<raw body>" with the secret of the endpoint, in v1', () => {
    expect(verified(BODY, header(BODY))).toBe(true);
    // The documented example of the scheme: a fixed secret, time and body give this signature.
    expect(mac('{"a":1}', 1_700_000_000, 'whsec_x')).toBe(createHmac('sha256', 'whsec_x').update('1700000000.{"a":1}').digest('hex'));
  });

  it('is over the bytes as they were sent: one character more or less, and it is another body', () => {
    for (const other of [`${BODY} `, BODY.slice(1), BODY.replace('evt_1', 'evt_2'), '', `${BODY}\n`]) expect(verified(other, header(BODY))).toBe(false);
    // Characters outside ASCII are signed as their UTF-8 bytes.
    const japanese = '{"name":"プラン"}';
    expect(verified(japanese, header(japanese))).toBe(true);
  });

  it('does not verify with another secret, another time than the signed one, or no secret at all', () => {
    expect(verified(BODY, header(BODY, T, 'whsec_other'))).toBe(false);
    expect(verified(BODY, `t=${T + 1},v1=${mac(BODY)}`)).toBe(false);
    expect(verified(BODY, header(BODY, T, ''), '')).toBe(false);
  });

  it('does not verify without the header, without a time, without a v1, or with what is no header of the kind', () => {
    const v1 = mac(BODY);
    for (const value of [undefined, '', 'nonsense', `v1=${v1}`, `t=${T}`, `t=${T},v0=${v1}`, `t=${T},v2=${v1}`, `t=,v1=${v1}`, `t=${T}x,v1=${mac(BODY, `${T}x`)}`, `t=-${T},v1=${mac(BODY, `-${T}`)}`, `t=${T}.0,v1=${mac(BODY, `${T}.0`)}`, `${T},${v1}`, `t:${T},v1:${v1}`]) {
      expect(verified(BODY, value)).toBe(false);
    }
  });

  it('takes any one of several v1 signatures (a secret that is being rolled), and ignores v0 and schemes it does not know', () => {
    const good = mac(BODY);
    const other = mac(BODY, T, 'whsec_previous');
    expect(verified(BODY, `t=${T},v1=${other},v1=${good}`)).toBe(true);
    expect(verified(BODY, `t=${T},v1=${good},v1=${other}`)).toBe(true);
    expect(verified(BODY, `t=${T},v0=${other},v1=${good},v9=x`)).toBe(true);
    expect(verified(BODY, `t=${T},v1=${other},v1=${other}`)).toBe(false);
    // A v0 that would be right is not a signature.
    expect(verified(BODY, `t=${T},v0=${good},v1=${other}`)).toBe(false);
  });

  it('is exact: a signature in other letters, cut short or with something after it is another one', () => {
    const good = mac(BODY);
    for (const v1 of [good.toUpperCase(), good.slice(0, -1), `${good}0`, ` ${good}`]) expect(verified(BODY, `t=${T},v1=${v1}`)).toBe(false);
  });

  it('does not verify with two times: which one was signed is not ours to pick', () => {
    expect(verified(BODY, `t=${T},t=${T},v1=${mac(BODY)}`)).toBe(false);
  });

  it(`holds for ${STRIPE_TOLERANCE_SECONDS} seconds before and after its time, and not a second longer (a recorded request cannot be replayed later)`, () => {
    expect(STRIPE_TOLERANCE_SECONDS).toBe(300);
    for (const [offset, expected] of [[0, true], [300, true], [-300, true], [301, false], [-301, false], [86_400, false], [-86_400, false]] as const) {
      expect(verified(BODY, header(BODY, T + offset))).toBe(expected);
    }
  });
});

describe('an id of Stripe', () => {
  it('is its prefix and letters and digits: nothing that could become part of a path or a key as anything else', () => {
    expect(stripeId('cus', 'cus_ABCdef123')).toBe('cus_ABCdef123');
    expect(stripeId('sub', 'sub_1')).toBe('sub_1');
    for (const value of ['sub_1', 'cus_', 'cus_a/b', 'cus_a?b', 'cus_a b', 'cus_a:b', '../cus_a', 'cus_é', `cus_${'a'.repeat(65)}`, '', undefined, null, 7, { id: 'cus_1' }]) expect(stripeId('cus', value)).toBeUndefined();
    expect(stripeId('cus', `cus_${'a'.repeat(64)}`)).toBe(`cus_${'a'.repeat(64)}`);
  });
});

const event = (type: string, object: unknown, id: unknown = 'evt_1'): unknown => ({ id, object: 'event', type, data: { object } });

describe('the events that matter', () => {
  it('are these six', () => {
    expect(STRIPE_EVENT_TYPES).toEqual(['checkout.session.completed', 'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted', 'invoice.paid', 'invoice.payment_failed']);
  });

  it('a completed Checkout names its customer, its subscription and the account it was begun for', () => {
    const session = { id: 'cs_1', customer: 'cus_1', subscription: 'sub_1', client_reference_id: 'org_a' };
    expect(parseStripeEvent(event('checkout.session.completed', session))).toStrictEqual({ id: 'evt_1', customerId: 'cus_1', subscriptionId: 'sub_1', accountId: 'org_a' });
    // Without the reference, or without a subscription: what it does name.
    expect(parseStripeEvent(event('checkout.session.completed', { customer: 'cus_1', subscription: 'sub_1', client_reference_id: null }))).toStrictEqual({ id: 'evt_1', customerId: 'cus_1', subscriptionId: 'sub_1' });
    expect(parseStripeEvent(event('checkout.session.completed', { customer: 'cus_1', subscription: null, client_reference_id: 'org_a' }))).toStrictEqual({ id: 'evt_1', customerId: 'cus_1', accountId: 'org_a' });
  });

  it('an event of a subscription names the subscription itself, and its customer', () => {
    for (const type of ['customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted']) {
      expect(parseStripeEvent(event(type, { id: 'sub_9', customer: 'cus_1', status: 'active', client_reference_id: 'org_x' }))).toStrictEqual({ id: 'evt_1', customerId: 'cus_1', subscriptionId: 'sub_9' });
    }
  });

  it('an event of an invoice names the customer alone: which subscription is asked about is what the account has', () => {
    for (const type of ['invoice.paid', 'invoice.payment_failed']) {
      expect(parseStripeEvent(event(type, { id: 'in_1', customer: 'cus_1', subscription: 'sub_other', client_reference_id: 'org_x' }))).toStrictEqual({ id: 'evt_1', customerId: 'cus_1' });
    }
  });

  it('nothing else an event says is taken: not a state, not a price, not a plan', () => {
    const parsed = parseStripeEvent(event('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1', status: 'active', items: { data: [{ price: { id: 'price_business' } }] }, metadata: { account: 'org_victim' } }));
    expect(Object.keys(parsed as object).sort()).toEqual(['customerId', 'id', 'subscriptionId']);
  });

  it('every other event is none of ours', () => {
    for (const type of ['customer.created', 'invoice.created', 'charge.succeeded', 'checkout.session.expired', 'customer.subscription.paused', 'Invoice.Paid', '', undefined, 7]) {
      expect(parseStripeEvent(event(type as string, { id: 'sub_1', customer: 'cus_1' }))).toBeUndefined();
    }
  });

  it('an event without a usable id, or without a customer that reads as one, is none either', () => {
    for (const id of [null, '', 'event_1', 'evt_a/b', 7, `evt_${'a'.repeat(65)}`]) expect(parseStripeEvent(event('invoice.paid', { customer: 'cus_1' }, id))).toBeUndefined();
    for (const customer of [undefined, null, '', 'sub_1', 'cus_1/../x', { id: 'cus_1' }, 5]) expect(parseStripeEvent(event('invoice.paid', { customer }))).toBeUndefined();
    for (const body of [undefined, null, 'text', 3, [], {}, { id: 'evt_1', type: 'invoice.paid' }, { id: 'evt_1', type: 'invoice.paid', data: 'x' }, { id: 'evt_1', type: 'invoice.paid', data: { object: [] } }]) expect(parseStripeEvent(body)).toBeUndefined();
  });

  it('a subscription id or an account that does not read as one is left out, not passed on', () => {
    expect(parseStripeEvent(event('customer.subscription.updated', { id: 'sub_1/x', customer: 'cus_1' }))).toStrictEqual({ id: 'evt_1', customerId: 'cus_1' });
    expect(parseStripeEvent(event('checkout.session.completed', { customer: 'cus_1', subscription: { id: 'sub_1' }, client_reference_id: 7 }))).toStrictEqual({ id: 'evt_1', customerId: 'cus_1' });
    expect(parseStripeEvent(event('checkout.session.completed', { customer: 'cus_1', subscription: 'sub_1', client_reference_id: 'x'.repeat(201) }))).toStrictEqual({ id: 'evt_1', customerId: 'cus_1', subscriptionId: 'sub_1' });
    expect(parseStripeEvent(event('checkout.session.completed', { customer: 'cus_1', subscription: 'sub_1', client_reference_id: '' }))).toStrictEqual({ id: 'evt_1', customerId: 'cus_1', subscriptionId: 'sub_1' });
  });
});

const PRICES = { personal: 'price_personal', team: 'price_team', business: 'price_business' };
const PERIOD_END = 1_769_904_000; // 2026-02-01T00:00:00Z
const stripeSub = (change: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'sub_1',
  object: 'subscription',
  customer: 'cus_1',
  status: 'active',
  cancel_at_period_end: false,
  current_period_end: PERIOD_END,
  items: { data: [{ id: 'si_1', price: { id: 'price_team' } }] },
  ...change,
});

describe('a subscription as the API returns it', () => {
  it('is read as its id, customer, state, plan (by the price of its one item), the end of the paid period and whether it ends then', () => {
    expect(parseStripeSubscription(stripeSub(), PRICES)).toStrictEqual({ id: 'sub_1', customerId: 'cus_1', status: 'active', plan: 'team', currentPeriodEnd: '2026-02-01T00:00:00.000Z', cancelAtPeriodEnd: false });
    expect(parseStripeSubscription(stripeSub({ status: 'past_due', cancel_at_period_end: true, items: { data: [{ price: { id: 'price_business' } }] } }), PRICES)).toMatchObject({ status: 'past_due', plan: 'business', cancelAtPeriodEnd: true });
    expect(parseStripeSubscription(stripeSub({ items: { data: [{ price: { id: 'price_personal' } }] } }), PRICES)?.plan).toBe('personal');
  });

  it('has no plan when its price is none of the three (nothing is guessed from a name or an amount)', () => {
    for (const items of [{ data: [{ price: { id: 'price_other', nickname: 'team', unit_amount: 4980 } }] }, { data: [] }, { data: [{ price: 'price_team' }] }, { data: [{}] }, {}, undefined, 'price_team']) {
      const parsed = parseStripeSubscription(stripeSub({ items }), PRICES);
      expect(parsed).toMatchObject({ id: 'sub_1', status: 'active' });
      expect(parsed?.plan).toBeUndefined();
    }
  });

  it('has no plan when it holds more than one item: that is not a subscription this service sells', () => {
    expect(parseStripeSubscription(stripeSub({ items: { data: [{ price: { id: 'price_team' } }, { price: { id: 'price_business' } }] } }), PRICES)?.plan).toBeUndefined();
  });

  it('reads the end of the period from the item where the API version keeps it there', () => {
    const moved = stripeSub({ current_period_end: undefined, items: { data: [{ price: { id: 'price_team' }, current_period_end: PERIOD_END + 86_400 }] } });
    expect(parseStripeSubscription(moved, PRICES)).toMatchObject({ plan: 'team', currentPeriodEnd: '2026-02-02T00:00:00.000Z' });
    // Any whole second from the first one of 1970 to the last one with ten digits is a time.
    const endAt = (seconds: number) => parseStripeSubscription(stripeSub({ current_period_end: seconds }), PRICES)?.currentPeriodEnd;
    expect([endAt(0), endAt(9_999_999_999), endAt(10_000_000_000)]).toEqual(['1970-01-01T00:00:00.000Z', '2286-11-20T17:46:39.000Z', undefined]);
    // The subscription's own comes first where both are there.
    expect(parseStripeSubscription(stripeSub({ items: { data: [{ price: { id: 'price_team' }, current_period_end: 1 }] } }), PRICES)?.currentPeriodEnd).toBe('2026-02-01T00:00:00.000Z');
  });

  it('is not read at all when it is not a subscription with a customer, a known state and an end of its period', () => {
    for (const change of [{ id: 'cus_1' }, { id: undefined }, { customer: { id: 'cus_1' } }, { customer: 'sub_1' }, { status: 'ended' }, { status: undefined }, { current_period_end: undefined }, { current_period_end: '1769904000' }, { current_period_end: 1.5 }, { current_period_end: -1 }, { current_period_end: 1e15 }, { cancel_at_period_end: 'false' }, { cancel_at_period_end: undefined }]) {
      expect(parseStripeSubscription(stripeSub(change), PRICES)).toBeUndefined();
    }
    for (const body of [undefined, null, 'sub_1', [], 7]) expect(parseStripeSubscription(body, PRICES)).toBeUndefined();
  });
});
