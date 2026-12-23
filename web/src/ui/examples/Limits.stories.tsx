import type { Meta, StoryObj } from '@storybook/preact-vite';
import type { JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { StopReason, UsageWarning } from '../../../../src/core/plans.js';
import { PlanSection } from '../../account/Plan.js';
import { CHECKOUT_CANCELLED, CHECKOUT_DONE, failureText } from '../../account/account.js';
import type { Me } from '../../account/account.js';
import type { AccountClient } from '../../account/client.js';
import type { Ctx } from '../../components/ctx.js';
import { Banners } from '../../components/shell/Banners.js';
import { language } from '../../i18n/lang.js';

/**
 * What a person sees of the limits of a plan: the quiet warning before one, the notice at one (by its cause),
 * and the plan section of the account screen. The real components, with canned data.
 */
const meta: Meta = { title: '利用上限とプラン', parameters: { layout: 'padded' } } satisfies Meta;
export default meta;
type Story = StoryObj;

/** The notices of a board whose meeting stands like this. */
function board(meeting: { aiPaused?: 'plan' | 'budget'; stopCause?: StopReason; usageWarning?: UsageWarning }, paidPlans = false): JSX.Element {
  const state = { board: { meeting: { status: 'live', aiPaused: '', stopCause: '', usageWarning: '', ...meeting }, ...(paidPlans ? { paidPlans } : {}) }, access: 'ok' };
  return <Banners ctx={{ model: { replaying: false }, store: { getState: () => state } } as unknown as Ctx} />;
}

export const OneLeft: Story = { name: 'ボード：あと 1 件', render: () => board({ usageWarning: 'one_left' }) };
export const LastOne: Story = { name: 'ボード：今月最後の 1 件', render: () => board({ usageWarning: 'last_one' }) };
export const HoursNear: Story = { name: 'ボード：利用時間の 80%', render: () => board({ usageWarning: 'hours' }) };
export const StoppedMonth: Story = { name: 'ボード：今月の上限で停止', render: () => board({ aiPaused: 'plan', stopCause: 'meetings' }) };
export const StoppedMeeting: Story = { name: 'ボード：1 件あたりの上限で停止', render: () => board({ aiPaused: 'plan', stopCause: 'meeting_time' }) };
export const StoppedPool: Story = { name: 'ボード：無料プラン全体の上限で停止', render: () => board({ aiPaused: 'plan', stopCause: 'system' }) };
/** The same notice where paid plans can be bought: they are not "in preparation". */
export const StoppedMonthPaid: Story = { name: 'ボード：今月の上限で停止（有料プランあり）', render: () => board({ aiPaused: 'plan', stopCause: 'meetings' }, true) };

const END = '2026-12-31T15:00:00.000Z';
const FREE: Me = { id: 'u', name: '田中', plan: 'free', role: 'owner', notionConnected: true, usage: { usedSeconds: 4800, meetingsUsed: 2, meetingsLimit: 5, periodEnd: END } };

/** The section over a server that takes every address but `status` (0 = takes all). */
function Section({ me: first, status = 0, checkout }: { me: Me; status?: number; checkout?: string }): JSX.Element {
  const [me, setMe] = useState(first);
  const client = {
    // (The payment service's pages are elsewhere: the story goes nowhere.)
    checkout: async () => ({ ok: false, status: 503 }),
    billingPortal: async () => ({ ok: false, status: 503 }),
    setPlanInterest: async (email: string, plan: string) => (status === 0 ? { ok: true, data: { email: `${email.slice(0, 1)}***@${email.split('@')[1] ?? ''}`, registeredAt: END, ...(plan === '' ? {} : { plan }) } } : { ok: false, status }),
    removePlanInterest: async () => ({ ok: true, data: null }),
  } as unknown as AccountClient;
  return (
    <div class="acct" style={{ margin: 0 }}>
      <PlanSection client={client} me={me} onMe={setMe} reveal={false} origin={undefined} go={() => undefined} checkout={checkout} refused={(action, result) => () => failureText(action, result.status, result.code)} />
    </div>
  );
}

export const PlanEmpty: Story = { name: 'アカウント：プラン（未登録）', render: () => <Section me={FREE} /> };
export const PlanWarned: Story = {
  name: 'アカウント：あと 1 件',
  render: () => <Section me={{ ...FREE, usage: { usedSeconds: 9000, meetingsUsed: 4, meetingsLimit: 5, warning: 'one_left', periodEnd: END } }} />,
};
export const PlanAtLimit: Story = {
  name: 'アカウント：上限に達した',
  render: () => <Section me={{ ...FREE, usage: { usedSeconds: 12_000, meetingsUsed: 5, meetingsLimit: 5, periodEnd: END } }} />,
};
export const PlanRegistered: Story = {
  name: 'アカウント：お知らせを登録済み',
  render: () => <Section me={{ ...FREE, planInterest: { email: 't***@example.com', plan: 'team', registeredAt: END } }} />,
};
export const PlanPaid: Story = {
  name: 'アカウント：有料プランの利用時間',
  render: () => <Section me={{ ...FREE, plan: 'team', usage: { usedSeconds: 118_800, limitSeconds: 144_000, warning: 'hours', periodEnd: END } }} />,
};
/** Type an address and send it: the server answers that it is not one (the error is said at the field). */
export const PlanRefused: Story = { name: 'アカウント：メールアドレスの誤り', render: () => <Section me={FREE} status={400} /> };

/** Where payments are taken (the server says so with `billing`). */
const RENEWS = '2027-01-14T15:00:00.000Z';
const TEAM: Me = { ...FREE, plan: 'team', usage: { usedSeconds: 43_200, limitSeconds: 144_000, periodEnd: END } };
export const BillingChoose: Story = { name: '決済あり：プランを選ぶ', render: () => <Section me={{ ...FREE, billing: {} }} /> };
export const BillingBack: Story = { name: '決済あり：決済ページから戻った', render: () => <Section me={{ ...FREE, billing: {} }} checkout={CHECKOUT_DONE} /> };
export const BillingBackCancelled: Story = { name: '決済あり：決済をやめて戻った', render: () => <Section me={{ ...FREE, billing: {} }} checkout={CHECKOUT_CANCELLED} /> };
export const BillingActive: Story = { name: '決済あり：契約中', render: () => <Section me={{ ...TEAM, billing: { status: 'active', currentPeriodEnd: RENEWS, cancelAtPeriodEnd: false } }} /> };
export const BillingPastDue: Story = { name: '決済あり：お支払いを確認できない', render: () => <Section me={{ ...TEAM, billing: { status: 'past_due', currentPeriodEnd: RENEWS, cancelAtPeriodEnd: false } }} /> };
export const BillingEnding: Story = { name: '決済あり：期間の終わりに解約', render: () => <Section me={{ ...TEAM, billing: { status: 'active', currentPeriodEnd: RENEWS, cancelAtPeriodEnd: true } }} /> };
export const BillingEnded: Story = { name: '決済あり：解約後', render: () => <Section me={{ ...FREE, billing: { status: 'canceled', currentPeriodEnd: RENEWS, cancelAtPeriodEnd: false } }} /> };
export const BillingMember: Story = { name: '決済あり：メンバーが見る', render: () => <Section me={{ ...TEAM, role: 'member', billing: { status: 'active', currentPeriodEnd: RENEWS, cancelAtPeriodEnd: false } }} /> };

/** The plan section in English (the page's language is put back when the story is left). */
function InEnglish({ me }: { me: Me }): JSX.Element {
  useState(() => language.set('en'));
  useEffect(() => () => language.set('ja'), []);
  return <Section me={me} />;
}
export const EnglishFree: Story = { name: 'English: free plan', render: () => <InEnglish me={{ ...FREE, billing: {} }} /> };
export const EnglishActive: Story = { name: 'English: subscribed', render: () => <InEnglish me={{ ...TEAM, billing: { status: 'active', currentPeriodEnd: RENEWS, cancelAtPeriodEnd: false } }} /> };
export const EnglishPastDue: Story = { name: 'English: payment not confirmed', render: () => <InEnglish me={{ ...TEAM, billing: { status: 'past_due', currentPeriodEnd: RENEWS, cancelAtPeriodEnd: false } }} /> };
