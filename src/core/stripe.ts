/**
 * Stripe's shapes (pure): the signature of a webhook request, the events that are acted on, and a
 * subscription as the API returns it. Every parser takes `unknown` (untrusted JSON) and never throws:
 * whatever is missing or has another shape than expected reads as "none".
 *
 * Nobody has run this against the real Stripe: the shapes are the documented ones (API version
 * STRIPE_VERSION in src/adapters/stripe-http.ts). This module and that adapter are the only places that
 * know them.
 */
import { createHmac } from 'node:crypto';
import { safeEqual } from './auth.js';
import { PAID_PLANS, isSubscriptionStatus } from './billing.js';
import type { BillingEvent, PaidPlan, Subscription } from './billing.js';
import { isOrgId } from './org.js';

type Json = Record<string, unknown>;

/** The value as an object, or an empty object when it is not one. */
function record(value: unknown): Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {};
}

/** A request whose time is further than this from our clock is refused (replay protection; Stripe's own default). */
export const STRIPE_TOLERANCE_SECONDS = 300;

const UNIX_SECONDS = /^\d{1,12}$/;

/**
 * Verifies a webhook request: `Stripe-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(endpoint secret,
 * "<t>.<raw body>")>[,v1=…][,v0=…]`. Any ONE `v1` that is right verifies (Stripe sends several while a
 * secret is rolled); `v0` and every other scheme are ignored. Fails closed: an empty secret, a missing
 * header, no time or more than one, a time that is not a plain number of seconds or lies more than
 * STRIPE_TOLERANCE_SECONDS before or after `nowMs` never verifies. Every candidate is compared, each in
 * constant time (both sides are hashed to a fixed length first).
 */
export function verifyStripeSignature(rawBody: string, signatureHeader: string | undefined, secret: string, nowMs: number): boolean {
  const parts = String(signatureHeader)
    .split(',')
    .map((part) => [part.slice(0, part.indexOf('=')), part.slice(part.indexOf('=') + 1)] as const);
  const valuesOf = (name: string): string[] => parts.filter(([key]) => key === name).map(([, value]) => value);
  const times = valuesOf('t');
  const time = String(times[0]);
  if (secret === '' || times.length !== 1 || !UNIX_SECONDS.test(time)) return false;
  if (!(Math.abs(nowMs / 1000 - Number(time)) <= STRIPE_TOLERANCE_SECONDS)) return false;
  const expected = createHmac('sha256', secret).update(`${time}.${rawBody}`).digest('hex');
  return valuesOf('v1')
    .map((candidate) => safeEqual(candidate, expected))
    .includes(true);
}

const ID_TAIL = /^[A-Za-z0-9]{1,64}$/;

/**
 * `value` when it is an id of Stripe of kind `prefix` (`cus_…`, `sub_…`, `evt_…`): the prefix, then letters
 * and digits. Only such a value ever becomes part of a request path or of a storage key.
 */
export function stripeId(prefix: 'cus' | 'sub' | 'evt', value: unknown): string | undefined {
  return typeof value === 'string' && value.startsWith(`${prefix}_`) && ID_TAIL.test(value.slice(prefix.length + 1)) ? value : undefined;
}

/** The events that are acted on (the webhook endpoint at Stripe is set up to send exactly these). */
export const STRIPE_EVENT_TYPES = ['checkout.session.completed', 'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted', 'invoice.paid', 'invoice.payment_failed'] as const;

/**
 * What an event says that is acted on; undefined for an event of another type, and for one without a
 * usable id or customer. Only ids are taken, and only where the type of the event has them: the customer
 * of the object, the subscription (the object itself, or the one a completed Checkout names) and the
 * account a completed Checkout was begun for (`client_reference_id`).
 */
export function parseStripeEvent(body: unknown): BillingEvent | undefined {
  const { id, type, data } = record(body);
  const object = record(record(data).object);
  const eventId = stripeId('evt', id);
  const customerId = stripeId('cus', object.customer);
  if (eventId === undefined || customerId === undefined || !STRIPE_EVENT_TYPES.some((known) => known === type)) return undefined;
  const event: BillingEvent = { id: eventId, customerId };
  const completed = type === 'checkout.session.completed';
  const subscriptionId = stripeId('sub', completed ? object.subscription : String(type).startsWith('customer.subscription.') ? object.id : undefined);
  if (subscriptionId !== undefined) event.subscriptionId = subscriptionId;
  if (completed && isOrgId(object.client_reference_id)) event.accountId = object.client_reference_id;
  return event;
}

/** The latest time of a period end that is read (the year 2286): anything later is no time in seconds. */
const MAX_UNIX_SECONDS = 9_999_999_999;

function isoOfSeconds(value: unknown): string | undefined {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_UNIX_SECONDS ? new Date((value as number) * 1000).toISOString() : undefined;
}

/**
 * A subscription object of the API; undefined for what is not one (an id, a customer id, a known state,
 * `cancel_at_period_end` and the end of the current period are required). `prices`: the price of each
 * paid plan. The plan is that of the price of the subscription's ONE item; a subscription with another
 * price, or with more or fewer items, has none. The end of the period is the subscription's own
 * (`current_period_end`), or its item's where the API version keeps it there.
 */
export function parseStripeSubscription(body: unknown, prices: Record<PaidPlan, string>): Subscription | undefined {
  const { id, customer, status, cancel_at_period_end: cancelAtPeriodEnd, current_period_end: periodEnd, items } = record(body);
  const subscriptionId = stripeId('sub', id);
  const customerId = stripeId('cus', customer);
  const listed = record(items).data;
  const [item, ...others] = Array.isArray(listed) ? (listed as unknown[]) : [];
  const currentPeriodEnd = isoOfSeconds(periodEnd ?? record(item).current_period_end);
  if (subscriptionId === undefined || customerId === undefined || !isSubscriptionStatus(status) || typeof cancelAtPeriodEnd !== 'boolean' || currentPeriodEnd === undefined) return undefined;
  const priceId = others.length === 0 ? record(record(item).price).id : undefined;
  return { id: subscriptionId, customerId, status, plan: PAID_PLANS.find((plan) => prices[plan] === priceId), currentPeriodEnd, cancelAtPeriodEnd };
}
