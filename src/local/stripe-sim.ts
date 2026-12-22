/**
 * Stripe simulator: customers, payment pages, subscriptions and the events about them, behind the two
 * faces the system talks to.
 *
 *  - `fetch` plays the REST API (`/v1/…`), so the REAL gateway (src/adapters/stripe-http.ts) runs against
 *    it: there is no second implementation of the `BillingGateway` port that could drift away from it.
 *  - `pay` / `change` are what a customer does on Stripe's pages and what Stripe does by itself; every
 *    event Stripe would send for it waits in the outbox (`take`), signed with the signing secret.
 *
 * It behaves the way src/adapters/stripe-http.ts ASSUMES Stripe behaves: it proves that the system is
 * consistent with those assumptions, not that they are true. Used by the unit tests (`createMemoryWorld`),
 * the local dev server (`/dev/stripe/*`) and the Gherkin scenarios.
 */
import { createHmac } from 'node:crypto';
import type { PaidPlan, SubscriptionStatus } from '../core/billing.js';

export interface StripeSimOptions {
  secretKey?: string;
  webhookSecret?: string;
  prices?: Record<PaidPlan, string>;
  /** Where the payment pages and the portal are (no trailing slash). Default: `https://stripe.test`. */
  pagesUrl?: string;
}

export interface SimCustomer {
  id: string;
  /** `metadata.account`. */
  account: string;
  deleted: boolean;
}

export interface SimSession {
  id: string;
  url: string;
  customerId: string;
  /** `client_reference_id`. */
  account: string;
  price: string;
  successUrl: string;
  cancelUrl: string;
  paid: boolean;
}

export interface SimSubscription {
  id: string;
  customerId: string;
  account: string;
  price: string;
  status: SubscriptionStatus;
  cancelAtPeriodEnd: boolean;
  /** Seconds since the epoch. */
  periodEnd: number;
}

export interface SimPortal {
  id: string;
  url: string;
  customerId: string;
  returnUrl: string;
}

export interface StripeRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  form: Record<string, string>;
}

/** A webhook request as Stripe would send it. */
export interface StripeDelivery {
  body: string;
  /** The `Stripe-Signature` header. */
  signature: string;
}

type Json = Record<string, unknown>;
interface Answer {
  status: number;
  body: Json;
}

const ok = (body: Json): Answer => ({ status: 200, body });
const refused = (status: number, code: string): Answer => ({ status, body: { error: { type: 'invalid_request_error', code } } });
const MISSING = refused(400, 'resource_missing');
const NOT_FOUND = refused(404, 'resource_missing');

export class StripeSimulator {
  readonly secretKey: string;
  readonly webhookSecret: string;
  readonly prices: Record<PaidPlan, string>;
  readonly customers: SimCustomer[] = [];
  readonly sessions: SimSession[] = [];
  readonly subscriptions: SimSubscription[] = [];
  readonly portals: SimPortal[] = [];
  /** Every request the API got. */
  readonly requests: StripeRequest[] = [];
  /** While set, the API answers every request with this status (Stripe is down). */
  outage: number | undefined;
  private readonly pagesUrl: string;
  private readonly answered = new Map<string, Answer>();
  private readonly outbox: StripeDelivery[] = [];
  private events = 0;

  constructor(
    private readonly nowMs: () => number,
    options: StripeSimOptions = {},
  ) {
    this.secretKey = options.secretKey ?? 'sk_test_simulated';
    this.webhookSecret = options.webhookSecret ?? 'whsec_simulated';
    this.prices = options.prices ?? { personal: 'price_simPersonal', team: 'price_simTeam', business: 'price_simBusiness' };
    this.pagesUrl = options.pagesUrl ?? 'https://stripe.test';
  }

  /** The REST API. */
  readonly fetch = (async (input: string, init: RequestInit = {}): Promise<Response> => {
    const { method = 'GET', body } = init;
    const headers = init.headers as Record<string, string>;
    const path = new URL(input).pathname;
    const form = Object.fromEntries(new URLSearchParams(String(body ?? '')));
    this.requests.push({ method, path, headers, form });
    const answer = this.answer(method, path, headers, form);
    return Response.json(answer.body, { status: answer.status });
  }) as typeof fetch;

  private answer(method: string, path: string, headers: Record<string, string>, form: Record<string, string>): Answer {
    if (headers.authorization !== `Bearer ${this.secretKey}`) return refused(401, 'api_key_invalid');
    if (this.outage !== undefined) return { status: this.outage, body: { error: { type: 'api_error' } } };
    if (method !== 'POST') return this.route(method, path, form);
    // A POST is made once per idempotency key: the same key gets the answer it got before.
    const key = headers['idempotency-key'];
    if (key === undefined) return refused(400, 'idempotency_key_missing');
    const before = this.answered.get(key);
    if (before !== undefined) return before;
    const answer = this.route(method, path, form);
    this.answered.set(key, answer);
    return answer;
  }

  private route(method: string, path: string, form: Record<string, string>): Answer {
    // The three that make something are addressed whole; the three about one thing by its kind and id.
    const { kind, id } = /^\/v1\/(?<kind>subscriptions|customers)\/(?<id>[^/]+)$/.exec(path)?.groups ?? {};
    const calls: Record<string, (() => Answer) | undefined> = {
      'POST /v1/customers': () => this.createCustomer(form),
      'POST /v1/checkout/sessions': () => this.createSession(form),
      'POST /v1/billing_portal/sessions': () => this.createPortal(form),
      'GET subscriptions': () => this.found(id as string),
      'DELETE subscriptions': () => this.cancel(id as string),
      'DELETE customers': () => this.deleteCustomer(id as string),
    };
    return (calls[`${method} ${kind ?? path}`] ?? (() => NOT_FOUND))();
  }

  private customer(id: string | undefined): SimCustomer | undefined {
    return this.customers.find((customer) => customer.id === id && !customer.deleted);
  }

  private createCustomer(form: Record<string, string>): Answer {
    const customer = { id: `cus_sim${this.customers.length + 1}`, account: form['metadata[account]'] as string, deleted: false };
    this.customers.push(customer);
    return ok({ id: customer.id, object: 'customer', metadata: { account: customer.account } });
  }

  private createSession(form: Record<string, string>): Answer {
    const customer = this.customer(form.customer);
    const price = form['line_items[0][price]'] as string;
    if (form.mode !== 'subscription') return refused(400, 'parameter_invalid');
    if (customer === undefined || !Object.values(this.prices).includes(price)) return MISSING;
    const id = `cs_sim${this.sessions.length + 1}`;
    const session = { id, url: `${this.pagesUrl}/checkout/${id}`, customerId: customer.id, account: form.client_reference_id as string, price, successUrl: form.success_url as string, cancelUrl: form.cancel_url as string, paid: false };
    this.sessions.push(session);
    return ok({ id, object: 'checkout.session', url: session.url });
  }

  private createPortal(form: Record<string, string>): Answer {
    const customer = this.customer(form.customer);
    if (customer === undefined) return MISSING;
    const id = `bps_sim${this.portals.length + 1}`;
    const portal = { id, url: `${this.pagesUrl}/portal/${id}`, customerId: customer.id, returnUrl: form.return_url as string };
    this.portals.push(portal);
    return ok({ id, object: 'billing_portal.session', url: portal.url });
  }

  private found(id: string): Answer {
    const subscription = this.subscriptions.find((entry) => entry.id === id);
    return subscription === undefined ? NOT_FOUND : ok(subscriptionObject(subscription));
  }

  /** Ends a subscription that has not ended, and says so. */
  private end(subscription: SimSubscription): void {
    subscription.status = 'canceled';
    this.emit('customer.subscription.deleted', subscription);
  }

  private cancel(id: string): Answer {
    const subscription = this.subscriptions.find((entry) => entry.id === id && entry.status !== 'canceled');
    if (subscription === undefined) return NOT_FOUND;
    this.end(subscription);
    return ok(subscriptionObject(subscription));
  }

  private deleteCustomer(id: string): Answer {
    const customer = this.customer(id);
    if (customer === undefined) return NOT_FOUND;
    customer.deleted = true;
    for (const subscription of this.subscriptions.filter((entry) => entry.customerId === id && entry.status !== 'canceled')) this.end(subscription);
    return ok({ id, object: 'customer', deleted: true });
  }

  /**
   * The customer pays on the payment page (`page`: its address or its id): the subscription begins, and
   * Stripe says so (`checkout.session.completed`, `customer.subscription.created`, `invoice.paid`).
   */
  pay(page: string): SimSubscription {
    const session = this.sessions.find((entry) => (entry.url === page || entry.id === page) && !entry.paid && this.customer(entry.customerId) !== undefined);
    if (session === undefined) throw new Error('no open payment page');
    session.paid = true;
    const end = new Date(this.nowMs());
    end.setUTCMonth(end.getUTCMonth() + 1);
    const subscription: SimSubscription = { id: `sub_sim${this.subscriptions.length + 1}`, customerId: session.customerId, account: session.account, price: session.price, status: 'active', cancelAtPeriodEnd: false, periodEnd: Math.floor(end.getTime() / 1000) };
    this.subscriptions.push(subscription);
    this.deliver('checkout.session.completed', { id: session.id, object: 'checkout.session', mode: 'subscription', status: 'complete', customer: session.customerId, subscription: subscription.id, client_reference_id: session.account });
    this.emit('customer.subscription.created', subscription);
    this.emit('invoice.paid', subscription);
    return subscription;
  }

  /**
   * The subscription changes (a payment fails, the customer cancels in the portal, Stripe ends it), and
   * Stripe sends the events named (`invoice.*` about its invoice, any other about the subscription itself).
   */
  change(id: string, to: Partial<Pick<SimSubscription, 'status' | 'cancelAtPeriodEnd' | 'price' | 'periodEnd'>>, ...events: string[]): void {
    const subscription = this.subscriptions.find((entry) => entry.id === id);
    if (subscription === undefined) throw new Error('no such subscription');
    Object.assign(subscription, to);
    for (const type of events) this.emit(type, subscription);
  }

  private emit(type: string, subscription: SimSubscription): void {
    this.deliver(type, type.startsWith('invoice.') ? { id: `in_sim${this.events + 1}`, object: 'invoice', customer: subscription.customerId, subscription: subscription.id } : subscriptionObject(subscription));
  }

  private deliver(type: string, object: Json): void {
    this.events += 1;
    const body = JSON.stringify({ id: `evt_sim${this.events}`, object: 'event', type, created: Math.floor(this.nowMs() / 1000), data: { object } });
    this.outbox.push({ body, signature: this.sign(body) });
  }

  /** The `Stripe-Signature` header of `body`, signed now. */
  sign(body: string): string {
    const time = Math.floor(this.nowMs() / 1000);
    return `t=${time},v1=${createHmac('sha256', this.webhookSecret).update(`${time}.${body}`).digest('hex')}`;
  }

  /** The events Stripe has to send, oldest first: they are taken out of the outbox. */
  take(): StripeDelivery[] {
    return this.outbox.splice(0);
  }
}

/** A subscription as the API (and an event) shows it. */
function subscriptionObject(subscription: SimSubscription): Json {
  const { id, customerId, account, price, status, cancelAtPeriodEnd, periodEnd } = subscription;
  return { id, object: 'subscription', customer: customerId, status, cancel_at_period_end: cancelAtPeriodEnd, current_period_end: periodEnd, items: { object: 'list', data: [{ id: `si_${id}`, price: { id: price } }] }, metadata: { account } };
}
