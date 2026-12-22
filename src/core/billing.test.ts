/** Paid subscriptions, the rules (pure): which state of a subscription gives the paid plan, what is kept of it, what a person is shown. */
import { describe, expect, it } from 'vitest';
import { BillingError, PAID_PLANS, SUBSCRIPTION_STATUSES, billingView, entitles, isOver, isPaidPlan, isSubscriptionStatus, planOfRow, withSubscription } from './billing.js';
import type { BillingRow, Subscription } from './billing.js';

const END = '2026-02-01T00:00:00.000Z';
const sub = (change: Partial<Subscription> = {}): Subscription => ({ id: 'sub_1', customerId: 'cus_1', status: 'active', plan: 'team', currentPeriodEnd: END, cancelAtPeriodEnd: false, ...change });
const CUSTOMER: BillingRow = { customerId: 'cus_1', rev: 0 };

describe('the plans that are paid for', () => {
  it('are every plan but the free one', () => {
    expect(PAID_PLANS).toEqual(['personal', 'team', 'business']);
    for (const plan of PAID_PLANS) expect(isPaidPlan(plan)).toBe(true);
    for (const value of ['free', 'Team', 'enterprise', '', undefined, null, 3, ['team']]) expect(isPaidPlan(value)).toBe(false);
  });
});

describe('the state of a subscription', () => {
  it('is one of the states the payment provider names, and nothing else', () => {
    expect(SUBSCRIPTION_STATUSES).toEqual(['incomplete', 'incomplete_expired', 'trialing', 'active', 'past_due', 'canceled', 'unpaid', 'paused']);
    for (const status of SUBSCRIPTION_STATUSES) expect(isSubscriptionStatus(status)).toBe(true);
    for (const value of ['Active', 'ended', '', undefined, null, 1]) expect(isSubscriptionStatus(value)).toBe(false);
  });

  it('gives the paid plan while it is paid, and while a failed payment is being retried: in no other state', () => {
    expect(SUBSCRIPTION_STATUSES.filter(entitles)).toEqual(['active', 'past_due']);
  });

  it('is over for good once it is cancelled or was never paid: only then may another one be begun', () => {
    expect(SUBSCRIPTION_STATUSES.filter(isOver)).toEqual(['incomplete_expired', 'canceled']);
  });
});

describe('what is kept of a subscription', () => {
  it('is its id, state, plan, the end of the paid period and whether it ends then: next to the customer, one revision on', () => {
    expect(withSubscription(CUSTOMER, sub())).toStrictEqual({ customerId: 'cus_1', rev: 1, subscriptionId: 'sub_1', status: 'active', plan: 'team', currentPeriodEnd: END, cancelAtPeriodEnd: false });
  });

  it('replaces what was kept before, and never repeats a revision (so no two writes are ever the same row)', () => {
    const first = withSubscription(CUSTOMER, sub());
    const second = withSubscription(first, sub({ status: 'past_due', plan: 'business', cancelAtPeriodEnd: true, currentPeriodEnd: '2026-03-01T00:00:00.000Z' }));
    expect(second).toStrictEqual({ customerId: 'cus_1', rev: 2, subscriptionId: 'sub_1', status: 'past_due', plan: 'business', currentPeriodEnd: '2026-03-01T00:00:00.000Z', cancelAtPeriodEnd: true });
    expect(withSubscription(second, sub()).rev).toBe(3);
  });

  it('has no plan when the price is not one of the plans, whatever plan it had before (nothing is guessed, nothing is kept)', () => {
    const known = withSubscription(CUSTOMER, sub({ plan: 'business' }));
    const other = withSubscription(known, sub({ plan: undefined, status: 'past_due' }));
    expect(other).toMatchObject({ status: 'past_due', rev: 2 });
    expect('plan' in other).toBe(false);
  });
});

describe('the plan an account has by its subscription', () => {
  it('is the free one without a subscription', () => {
    expect(planOfRow(CUSTOMER)).toBe('free');
  });

  it('is the plan of the subscription while that gives it, the free one in every other state', () => {
    for (const status of SUBSCRIPTION_STATUSES) {
      expect(planOfRow(withSubscription(CUSTOMER, sub({ status, plan: 'business' })))).toBe(status === 'active' || status === 'past_due' ? 'business' : 'free');
    }
  });

  it('is the free one for a subscription whose price is not one of the plans, also when it was one before', () => {
    expect(planOfRow(withSubscription(CUSTOMER, sub({ plan: undefined })))).toBe('free');
    expect(planOfRow(withSubscription(withSubscription(CUSTOMER, sub({ plan: 'business' })), sub({ plan: undefined })))).toBe('free');
  });
});

describe('a failure of the payment provider', () => {
  it('says the status and the code, and nothing else', () => {
    const error = new BillingError(503, 'api_error');
    expect([error.name, error.message, error.status, error.code]).toEqual(['BillingError', 'payment provider: 503 api_error', 503, 'api_error']);
  });
});

describe('what a person is shown of it', () => {
  it('is nothing but that billing is there, for an account that never subscribed', () => {
    expect(billingView(undefined)).toStrictEqual({});
    expect(billingView(CUSTOMER)).toStrictEqual({});
  });

  it('is the state, the end of the paid period and whether it ends then: no id of anything', () => {
    const row = withSubscription(CUSTOMER, sub({ status: 'past_due', cancelAtPeriodEnd: true }));
    expect(billingView(row)).toStrictEqual({ status: 'past_due', currentPeriodEnd: END, cancelAtPeriodEnd: true });
    expect(JSON.stringify(billingView(row))).not.toMatch(/cus_|sub_/);
  });
});
