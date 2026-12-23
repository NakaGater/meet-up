/**
 * The payment provider (`BillingGateway`) as Stripe: plain HTTPS requests to its REST API with `fetch`
 * (no SDK), form-encoded, with a pinned API version, a deadline, and an idempotency key on every POST.
 *
 * What is sent to Stripe: the account id (as a label of the customer and of the purchase), the price of a
 * plan, the language of the page (`ja` or `en`), and the addresses of this site to come back to. Nothing of a person: Stripe asks for the e-mail
 * address and the card on its own pages, and keeps them.
 *
 * The secret key, the signing secret and the text of Stripe's answers never leave this file: a failure is
 * a `BillingError` that carries a status and a short code.
 *
 * Run once against Stripe's test mode (2026-12-22): every request below was accepted and its answer read
 * (`POST /v1/customers`, `POST /v1/checkout/sessions`, `POST /v1/billing_portal/sessions`, `GET` /
 * `DELETE /v1/subscriptions/{id}`, `DELETE /v1/customers/{id}`, 404 for what is unknown or gone).
 * STILL UNVERIFIED: a payment made on the hosted page, a delivery to the webhook with Stripe's own
 * signature, and the events `checkout.session.completed`, `customer.subscription.updated` / `.deleted`
 * and `invoice.payment_failed` as Stripe sends them (events come in the account's API version, not STRIPE_VERSION).
 */
import { randomUUID } from 'node:crypto';
import { BillingError } from '../core/billing.js';
import type { BillingEvent, PaidPlan, Subscription } from '../core/billing.js';
import type { Language } from '../core/language.js';
import type { BillingGateway } from '../core/ports.js';
import { parseStripeEvent, parseStripeSubscription, stripeId, verifyStripeSignature } from '../core/stripe.js';

export const STRIPE_API_URL = 'https://api.stripe.com';
/** The API version every request names: answers keep this shape whatever the account's default becomes. */
export const STRIPE_VERSION = '2024-06-20';
/** Deadline of one request. (Requests that share a deadline: `within`.) */
export const STRIPE_DEADLINE_MS = 8000;

export interface StripeOptions {
  /** The secret API key (`sk_…` or a restricted `rk_…`). */
  secretKey: string;
  /** The signing secret of the webhook endpoint (`whsec_…`). */
  webhookSecret: string;
  /** The price (`price_…`) of each paid plan. */
  prices: Record<PaidPlan, string>;
  fetch: typeof fetch;
  /** Default: Stripe's. (The local server points it at its simulator.) */
  apiUrl?: string;
  /** Makes the signal that aborts a request after `ms` milliseconds. Default: `AbortSignal.timeout`. */
  abortAfter?: (ms: number) => AbortSignal;
  /** Makes the idempotency key of a request that writes. Default: a random UUID. */
  newKey?: () => string;
}

type Json = Record<string, unknown>;

const defaultAbort = (ms: number): AbortSignal => AbortSignal.timeout(ms);

/** A code as it may be carried on: a plain word. */
const CODE = /^[a-z_]{1,64}$/;

export class HttpStripeGateway implements BillingGateway {
  constructor(private readonly options: StripeOptions) {}

  /**
   * One request. `form` makes it a POST, with an idempotency key of its own: an answer is never the one
   * of an earlier request. Resolves with the status and the JSON of the answer; rejects when there was no
   * answer, or none that is a JSON object.
   */
  private async call(method: 'GET' | 'POST' | 'DELETE', path: string, form?: Record<string, string>): Promise<{ status: number; body: Json }> {
    const { secretKey, apiUrl = STRIPE_API_URL, abortAfter = defaultAbort, newKey = randomUUID } = this.options;
    let status: number;
    let body: unknown;
    try {
      const response = await this.options.fetch(`${apiUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${secretKey}`,
          'stripe-version': STRIPE_VERSION,
          ...(form === undefined ? {} : { 'content-type': 'application/x-www-form-urlencoded', 'idempotency-key': newKey() }),
        },
        ...(form === undefined ? {} : { body: new URLSearchParams(form).toString() }),
        // The key goes to the API and nowhere it may point to.
        redirect: 'error',
        signal: abortAfter(STRIPE_DEADLINE_MS),
      });
      status = response.status;
      body = await response.json().catch(() => undefined);
    } catch {
      throw new BillingError(0, 'network');
    }
    if (typeof body !== 'object' || body === null) throw new BillingError(status, status === 200 ? 'malformed' : 'error');
    return { status, body: body as Json };
  }

  /** The answer of a request that must succeed. */
  private async done(method: 'GET' | 'POST' | 'DELETE', path: string, form?: Record<string, string>): Promise<Json> {
    const { status, body } = await this.call(method, path, form);
    if (status !== 200) throw refusal(status, body);
    return body;
  }

  /** The subscription an answer is, which it must be. */
  private read(body: Json): Subscription {
    const subscription = parseStripeSubscription(body, this.options.prices);
    if (subscription === undefined) throw new BillingError(200, 'malformed');
    return subscription;
  }

  async createCustomer(accountId: string): Promise<string> {
    const id = stripeId('cus', (await this.done('POST', '/v1/customers', { 'metadata[account]': accountId })).id);
    if (id === undefined) throw new BillingError(200, 'malformed');
    return id;
  }

  async createCheckout(input: { customerId: string; accountId: string; plan: PaidPlan; language: Language; successUrl: string; cancelUrl: string }): Promise<string> {
    const { customerId, accountId, plan, language, successUrl, cancelUrl } = input;
    return pageOf(
      await this.done('POST', '/v1/checkout/sessions', {
        mode: 'subscription',
        customer: customerId,
        client_reference_id: accountId,
        'line_items[0][price]': this.options.prices[plan],
        'line_items[0][quantity]': '1',
        'payment_method_types[0]': 'card',
        // (Stripe names its locales as `Language` does.)
        locale: language,
        success_url: successUrl,
        cancel_url: cancelUrl,
        'subscription_data[metadata][account]': accountId,
      }),
    );
  }

  async createPortal(input: { customerId: string; language: Language; returnUrl: string }): Promise<string> {
    return pageOf(await this.done('POST', '/v1/billing_portal/sessions', { customer: input.customerId, return_url: input.returnUrl, locale: input.language }));
  }

  async subscription(id: string): Promise<Subscription | undefined> {
    if (stripeId('sub', id) === undefined) return undefined;
    const { status, body } = await this.call('GET', `/v1/subscriptions/${id}`);
    if (status === 404) return undefined;
    if (status !== 200) throw refusal(status, body);
    return this.read(body);
  }

  async cancelSubscription(id: string): Promise<Subscription> {
    if (stripeId('sub', id) === undefined) throw new BillingError(0, 'invalid_id');
    return this.read(await this.done('DELETE', `/v1/subscriptions/${id}`));
  }

  async deleteCustomer(id: string): Promise<void> {
    if (stripeId('cus', id) === undefined) throw new BillingError(0, 'invalid_id');
    const { status, body } = await this.call('DELETE', `/v1/customers/${id}`);
    if (status !== 200 && status !== 404) throw refusal(status, body);
  }

  within(ms: number): HttpStripeGateway {
    const signal = (this.options.abortAfter ?? defaultAbort)(ms);
    return new HttpStripeGateway({ ...this.options, abortAfter: () => signal });
  }

  verify(rawBody: string, signatureHeader: string | undefined, nowMs: number): boolean {
    return verifyStripeSignature(rawBody, signatureHeader, this.options.webhookSecret, nowMs);
  }

  eventOf(rawBody: string): BillingEvent | undefined {
    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      // No JSON: no event.
    }
    return parseStripeEvent(body);
  }
}

/** What a refusal of Stripe is carried on as: the status, and its code (or its type) when that is a plain word. */
function refusal(status: number, body: Json): BillingError {
  const { code, type } = Object(body.error) as Json;
  const named = [code, type].find((value) => typeof value === 'string' && CODE.test(value));
  return new BillingError(status, (named as string | undefined) ?? 'error');
}

/** The address of the page an answer names, which it must. */
function pageOf(body: Json): string {
  if (typeof body.url !== 'string' || body.url === '') throw new BillingError(200, 'malformed');
  return body.url;
}
