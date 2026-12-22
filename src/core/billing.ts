/**
 * Paid subscriptions, the rules (pure): which state of a subscription gives an account its paid plan, what
 * is kept of a subscription, and what a person is shown of it. Nothing here knows the payment provider:
 * its shapes are src/core/stripe.ts, its API src/adapters/stripe-http.ts, the use cases src/app/billing.ts.
 */
import { DEFAULT_PLAN, PLAN_IDS } from './plans.js';
import type { PlanId } from './plans.js';

/** A plan that is paid for. */
export type PaidPlan = Exclude<PlanId, 'free'>;
export const PAID_PLANS = PLAN_IDS.filter((id): id is PaidPlan => id !== DEFAULT_PLAN);

export function isPaidPlan(value: unknown): value is PaidPlan {
  return PAID_PLANS.some((id) => id === value);
}

/** The states a subscription can be in (the payment provider's names). */
export const SUBSCRIPTION_STATUSES = ['incomplete', 'incomplete_expired', 'trialing', 'active', 'past_due', 'canceled', 'unpaid', 'paused'] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

export function isSubscriptionStatus(value: unknown): value is SubscriptionStatus {
  return SUBSCRIPTION_STATUSES.some((status) => status === value);
}

/**
 * Whether a subscription in this state gives its plan: while it is paid (`active`), and while a payment
 * failed and the provider is trying again (`past_due`). In every other state the account is on the free plan.
 */
export function entitles(status: SubscriptionStatus | undefined): boolean {
  return status === 'active' || status === 'past_due';
}

/** Whether a subscription in this state is over for good: only then may the account begin another one. */
export function isOver(status: SubscriptionStatus): boolean {
  return status === 'canceled' || status === 'incomplete_expired';
}

/** A subscription as the payment provider says it is now. */
export interface Subscription {
  id: string;
  /** The customer it belongs to (the provider's id). */
  customerId: string;
  status: SubscriptionStatus;
  /** The plan its price stands for; undefined for a price that is none of the plans'. */
  plan: PaidPlan | undefined;
  /** When the period that is paid for ends (ISO). */
  currentPeriodEnd: string;
  /** It ends with that period instead of being renewed. */
  cancelAtPeriodEnd: boolean;
}

/**
 * ALL that is stored of an account's billing: the provider's id of the customer, and of its subscription
 * (once there is one) the id, the state, the plan, the end of the paid period and whether it ends then.
 * No name, no e-mail address, nothing of a card. `rev` counts the writes of the row: no two of them are
 * ever equal, so that a compare-and-swap never takes an old row for the one it read.
 */
export interface BillingRow {
  customerId: string;
  rev: number;
  subscriptionId?: string;
  status?: SubscriptionStatus;
  plan?: PaidPlan;
  currentPeriodEnd?: string;
  cancelAtPeriodEnd?: boolean;
}

/** The row once the subscription is as `subscription` says. A price that is no plan gives the row none: the account is on the free plan while it lasts. */
export function withSubscription(row: BillingRow, subscription: Subscription): BillingRow {
  const { plan } = subscription;
  return {
    customerId: row.customerId,
    rev: row.rev + 1,
    subscriptionId: subscription.id,
    status: subscription.status,
    ...(plan === undefined ? {} : { plan }),
    currentPeriodEnd: subscription.currentPeriodEnd,
    cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
  };
}

/** The plan the account has by its subscription. */
export function planOfRow(row: BillingRow): PlanId {
  return entitles(row.status) && row.plan !== undefined ? row.plan : DEFAULT_PLAN;
}

/** What a member of the account is shown of its billing: no id of anything. */
export interface BillingView {
  status?: SubscriptionStatus;
  currentPeriodEnd?: string;
  cancelAtPeriodEnd?: boolean;
}

export function billingView(row: BillingRow | undefined): BillingView {
  if (row?.status === undefined) return {};
  return { status: row.status, currentPeriodEnd: row.currentPeriodEnd as string, cancelAtPeriodEnd: row.cancelAtPeriodEnd as boolean };
}

/**
 * An event of the payment provider that is about a subscription, reduced to what is acted on: which event
 * it is (to act on it once), whose it says it is, and which subscription to ask the provider about. Nothing
 * else an event says is ever used: the state is asked for, not taken from the event.
 */
export interface BillingEvent {
  id: string;
  customerId: string;
  /** The subscription the event names (absent: the one the account has). */
  subscriptionId?: string;
  /** The account the event says the purchase was begun for (only the event that completes a purchase says so). */
  accountId?: string;
}

/** The payment provider did not do what was asked. Carries a status and a short code: never a body, a key or an id. */
export class BillingError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`payment provider: ${status} ${code}`);
    this.name = 'BillingError';
  }
}
