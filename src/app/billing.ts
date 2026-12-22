/**
 * Paid subscriptions: the way to the payment provider's pages, the webhook that brings the state of a
 * subscription back, and what the life of an account does to its subscription. The provider is behind the
 * `BillingGateway` port (`Deps.billing`); absent = billing is off, and nothing here does or shows anything.
 *
 * What is stored: per account ONE row (`BillingRow`: the provider's ids of the customer and the
 * subscription, its state, plan, period end and whether it ends then) and, system-wide, which account a
 * customer was made for. No e-mail address, no name, nothing of a card: the provider collects those on its
 * own pages and sends its own receipts.
 *
 * The rules.
 *  - An account has at most one subscription. Its plan is written from what the provider says of that
 *    subscription NOW (asked at every event): never from what an event carries.
 *  - Whose an event is: the account OUR mapping names for the event's customer, and only while that account's
 *    row names the same customer and the provider says the subscription is that customer's. An event that
 *    completes a purchase and names another account than that is refused.
 *  - While the provider retries a failed payment (`past_due`) the plan stays; in every other state but
 *    `active` the account is on the free plan (`entitles`).
 *  - The operator's own setting of a plan (`App.setAccountPlan`) holds until the next event of the account's
 *    subscription: with a subscription, the subscription decides. The hours an operator added are never touched.
 *  - Scheduling the deletion of an account ends its subscription at once; erasing the account deletes the
 *    customer at the provider. Cancelling the deletion brings nothing back.
 */
import { BillingError, billingView, isOver, isPaidPlan, planOfRow, withSubscription } from '../core/billing.js';
import type { BillingRow, BillingView } from '../core/billing.js';
import type { Accounts, SessionCaller } from './accounts.js';
import type { Deps } from './app.js';
import {
  BILLING_CUSTOMER_PREFIX,
  BILLING_EVENT_PREFIX,
  BILLING_EVENT_SECONDS,
  BILLING_KEY,
  BILLING_PAGES_PREFIX,
  BILLING_PAGES_TTL_SECONDS,
  MAX_BILLING_PAGES_PER_DAY,
  ORG_DELETION_PREFIX,
} from './config.js';
import type { AppConfig } from './config.js';
import { AppError } from './errors.js';
import type { Metering } from './metering.js';

/** What refusing a new purchase says while the account has a subscription: it is changed in the portal. */
export const SUBSCRIBED = 'the account has a subscription';
/** What refusing the portal says for an account that never went to a payment page. */
export const NO_CUSTOMER = 'the account has no customer';
/** The one log line of a webhook request that the provider did not sign (the operator's alarm counts it). */
export const BILLING_REFUSED = 'billing webhook refused';
/** Where the provider sends the browser back to: the plan section of the account screen. */
export const BILLING_RETURN_PATH = '/account.html#plan';
export const CHECKOUT_SUCCESS_PATH = '/account.html?checkout=success#plan';
export const CHECKOUT_CANCEL_PATH = '/account.html?checkout=cancelled#plan';

/**
 * The state of the accounts' subscriptions, as the account use cases and the routes below need it. With no
 * provider (`deps.billing` absent) there is none: nothing is asked, stored or shown.
 */
export function createSubscriptions(deps: Pick<Deps, 'billing' | 'config' | 'log'>, metering: Pick<Metering, 'planOf' | 'setPlan'>) {
  const { billing: gateway, config: system, log } = deps;

  /** Asks the provider. What it refuses or cannot do is `busy` for the caller, with one line for the operator (a status and a code: nothing of the request). */
  async function ask<T>(call: (provider: NonNullable<typeof gateway>) => Promise<T>): Promise<T> {
    try {
      return await call(gateway as NonNullable<typeof gateway>);
    } catch (error) {
      if (!(error instanceof BillingError)) throw error;
      // Stryker disable next-line StringLiteral: log text
      log.error('the payment provider did not do what was asked', { status: error.status, code: error.code });
      throw new AppError('busy');
    }
  }

  async function rowOf(orgId: string): Promise<BillingRow | undefined> {
    const stored = await system.forOrg(orgId).get(BILLING_KEY);
    return stored === undefined ? undefined : (JSON.parse(stored) as BillingRow);
  }

  /**
   * Writes the plan the stored row gives the account, and again while the row changes meanwhile: whichever
   * of two events writes last, the plan is the one of the row that is stored. The added hours stay.
   */
  async function applyPlan(orgId: string): Promise<void> {
    const space = system.forOrg(orgId);
    for (;;) {
      const stored = await space.get(BILLING_KEY);
      // (An account that was erased meanwhile gets no plan back.)
      if (stored === undefined) return;
      const { extraSeconds } = await metering.planOf(orgId);
      await metering.setPlan(orgId, { plan: planOfRow(JSON.parse(stored) as BillingRow), extraSeconds });
      if ((await space.get(BILLING_KEY)) === stored) return;
    }
  }

  /**
   * Brings the row and the plan of account `orgId` up to what the provider says NOW of subscription `named`
   * (absent: the one the account has), for an event of customer `customerId`. With `end`, or while the
   * deletion of the account is scheduled, a subscription that is not over is ended first.
   */
  async function sync(orgId: string, customerId: string, named: string | undefined, end: boolean): Promise<void> {
    const space = system.forOrg(orgId);
    // Stryker disable next-line BooleanLiteral: equivalent, every way out of the loop below that reaches its use assigns it first
    let unknownPrice = false;
    for (;;) {
      const stored = await space.get(BILLING_KEY);
      const row = stored === undefined ? undefined : (JSON.parse(stored) as BillingRow);
      // The customer is not (any more) the account's: the event is nobody's.
      if (row?.customerId !== customerId) return ignored();
      const id = named ?? row.subscriptionId;
      // (News of an invoice before anything named the subscription: there is none to ask about yet.)
      if (id === undefined) return;
      let subscription = await ask((provider) => provider.subscription(id));
      // The provider says whose a subscription is: one of another customer gives this account nothing.
      if (subscription?.customerId !== customerId) return ignored();
      if (row.subscriptionId !== undefined && row.subscriptionId !== id) {
        // Late news of a subscription that is over: the one the account has stays.
        if (isOver(subscription.status)) return;
        const current = await ask((provider) => provider.subscription(row.subscriptionId as string));
        if (current !== undefined && !isOver(current.status)) {
          // Two payment pages were paid: the account keeps the subscription it has, the second one ends here.
          await ask((provider) => provider.cancelSubscription(id));
          // Stryker disable next-line StringLiteral: log text
          log.error('a second subscription of an account was paid and cancelled: refund its payment at the payment provider', { orgId });
          return;
        }
      }
      if ((end || (await system.get(ORG_DELETION_PREFIX + orgId)) !== undefined) && !isOver(subscription.status)) {
        subscription = await ask((provider) => provider.cancelSubscription(id));
      }
      unknownPrice = subscription.plan === undefined;
      if (await space.replace(BILLING_KEY, stored as string, JSON.stringify(withSubscription(row, subscription)))) break;
    }
    // Stryker disable next-line StringLiteral: log text
    if (unknownPrice) log.error('a subscription has a price that is none of the plans: the plan of the account was left as it is', { orgId });
    await applyPlan(orgId);
  }

  function ignored(): void {
    // Stryker disable next-line StringLiteral: log text
    log.warn('billing event ignored: it is not of a customer and subscription of an account here');
  }

  return {
    enabled: gateway !== undefined,
    ask,
    rowOf,
    sync,
    ignored,

    /** What a member is shown of the account's billing; undefined while billing is off. */
    async view(orgId: string): Promise<BillingView | undefined> {
      return gateway === undefined ? undefined : billingView(await rowOf(orgId));
    },

    /** Ends the subscription of account `orgId` at the provider, at once (`busy` when that cannot be done now). */
    async end(orgId: string): Promise<void> {
      if (gateway === undefined) return;
      const row = await rowOf(orgId);
      if (row?.status === undefined || isOver(row.status)) return;
      await sync(orgId, row.customerId, undefined, true);
    },

    /** Deletes the customer of account `orgId` at the provider, and all that is stored of it (`busy` when that cannot be done now). */
    async forget(orgId: string): Promise<void> {
      if (gateway === undefined) return;
      const row = await rowOf(orgId);
      if (row === undefined) return;
      await ask((provider) => provider.deleteCustomer(row.customerId));
      await system.delete(BILLING_CUSTOMER_PREFIX + row.customerId);
      await system.forOrg(orgId).delete(BILLING_KEY);
    },
  };
}

export type Subscriptions = ReturnType<typeof createSubscriptions>;

export function createBilling(
  deps: Pick<Deps, 'billing' | 'config' | 'clock' | 'log'>,
  config: Pick<AppConfig, 'publicBaseUrl'>,
  accounts: Pick<Accounts, 'permitted'>,
  subscriptions: Subscriptions,
) {
  const { billing: gateway, config: system, clock, log } = deps;
  const { ask, rowOf, sync, ignored } = subscriptions;
  const site = config.publicBaseUrl;

  /** The owner of an account in use that the request is from (`not_found` while billing is off, before anybody is looked at). */
  async function owner(caller: SessionCaller): Promise<string> {
    if (gateway === undefined) throw new AppError('not_found');
    return (await accounts.permitted(caller, 'billing.manage')).orgId;
  }

  /** Counts one more page of the provider opened for the account today. */
  async function count(orgId: string): Promise<void> {
    const opened = await system.forOrg(orgId).increment(BILLING_PAGES_PREFIX + clock.now().slice(0, 10), BILLING_PAGES_TTL_SECONDS);
    if (opened > MAX_BILLING_PAGES_PER_DAY) throw new AppError('rate_limited');
  }

  /**
   * The address the browser is sent to: only ever the one the provider answered with, and only an https
   * one (or a page of this site: the local simulation). Anything else is a failure, not a redirect.
   */
  function page(url: string): { url: string } {
    let parsed: URL | undefined;
    try {
      parsed = new URL(url);
    } catch {
      // (Not an address at all.)
    }
    if (parsed !== undefined && (parsed.protocol === 'https:' || parsed.origin === new URL(site).origin)) return { url };
    // Stryker disable next-line StringLiteral: log text
    log.error('the payment provider answered with an address the browser is not sent to');
    throw new AppError('busy');
  }

  /** The customer of the account: the one it has, or a new one (two first purchases at once end with one row). */
  async function customerOf(orgId: string, row: BillingRow | undefined): Promise<string> {
    if (row !== undefined) return row.customerId;
    const customerId = await ask((provider) => provider.createCustomer(orgId));
    // What leads from the customer to the account first: a row never names a customer that leads nowhere.
    await system.set(BILLING_CUSTOMER_PREFIX + customerId, orgId);
    await system.forOrg(orgId).setIfAbsent(BILLING_KEY, JSON.stringify({ customerId, rev: 0 } satisfies BillingRow));
    return ((await rowOf(orgId)) as BillingRow).customerId;
  }

  return {
    /**
     * Owner only (`POST /api/account/checkout`). Begins the purchase of paid plan `plan` and resolves with
     * the address of the provider's payment page. `not_found` while billing is off; `invalid` for what is
     * no paid plan; `conflict` with SUBSCRIBED while the account has a subscription that is not over (it
     * is changed in the portal) and, like every account write, while its deletion is scheduled;
     * `rate_limited` beyond MAX_BILLING_PAGES_PER_DAY pages a day; `busy` when the provider cannot be asked.
     * Nothing changes the plan here: only the provider's word that the subscription is paid does.
     */
    async startCheckout(caller: SessionCaller, plan: unknown): Promise<{ url: string }> {
      const orgId = await owner(caller);
      if (!isPaidPlan(plan)) throw new AppError('invalid');
      const row = await rowOf(orgId);
      if (row?.status !== undefined && !isOver(row.status)) throw new AppError('conflict', SUBSCRIBED);
      await count(orgId);
      const customerId = await customerOf(orgId, row);
      return page(await ask((provider) => provider.createCheckout({ customerId, accountId: orgId, plan, successUrl: site + CHECKOUT_SUCCESS_PATH, cancelUrl: site + CHECKOUT_CANCEL_PATH })));
    },

    /**
     * Owner only (`POST /api/account/billing-portal`). Resolves with the address of the provider's portal
     * for the account's customer (plan change, card, invoices, cancellation). `not_found` while billing is
     * off; `conflict` with NO_CUSTOMER for an account that never went to a payment page; otherwise as `startCheckout`.
     */
    async openBillingPortal(caller: SessionCaller): Promise<{ url: string }> {
      const orgId = await owner(caller);
      const row = await rowOf(orgId);
      if (row === undefined) throw new AppError('conflict', NO_CUSTOMER);
      await count(orgId);
      return page(await ask((provider) => provider.createPortal({ customerId: row.customerId, returnUrl: site + BILLING_RETURN_PATH })));
    },

    /**
     * The provider's webhook (`POST /webhooks/stripe`; no session: the signature is the credential).
     * `not_found` while billing is off. `rawBody` must be signed by the provider, not long ago (`invalid`
     * otherwise, with one log line and before anything is parsed, read or stored). An event that is about
     * no subscription is acknowledged and nothing else. Every other one is acted on once (its id is
     * remembered for BILLING_EVENT_SECONDS): the state of the subscription is asked of the provider and
     * stored (see the rules above). When the provider cannot be asked the answer is `busy` and the event
     * is not remembered, so that the provider's next delivery of it is acted on.
     */
    async handleBillingWebhook(rawBody: string, signatureHeader: string | undefined): Promise<void> {
      if (gateway === undefined) throw new AppError('not_found');
      if (!gateway.verify(rawBody, signatureHeader, Date.parse(clock.now()))) {
        log.warn(BILLING_REFUSED);
        throw new AppError('invalid');
      }
      const event = gateway.eventOf(rawBody);
      if (event === undefined) return;
      const mark = BILLING_EVENT_PREFIX + event.id;
      if (!(await system.setIfAbsent(mark, clock.now(), BILLING_EVENT_SECONDS))) return;
      try {
        const orgId = await system.get(BILLING_CUSTOMER_PREFIX + event.customerId);
        // A customer nobody here made.
        if (orgId === undefined) return ignored();
        if (event.accountId !== undefined && event.accountId !== orgId) {
          // Stryker disable next-line StringLiteral: log text
          log.error('billing event refused: the purchase names another account than the one its customer was made for', { orgId });
          return;
        }
        await sync(orgId, event.customerId, event.subscriptionId, false);
      } catch (error) {
        await system.delete(mark);
        throw error;
      }
    },
  };
}

export type Billing = ReturnType<typeof createBilling>;
