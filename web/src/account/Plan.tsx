/**
 * The plan section of the account screen: the plan the account is on, what it used this month (in words
 * and as a bar), what is said shortly before or at a limit, and the plans there are with their prices.
 * Where payments are taken (`me.billing`), an owner chooses a plan here and is sent to the payment
 * service's own pages for everything else; where they are not, the one thing somebody can do is leave an
 * address to be told when paid plans begin. Calm on purpose: a state and an offer, never an alarm.
 */
import { Fragment } from 'preact';
import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import { PLAN_PRICE_NOTE } from '../../../src/core/plans.js';
import { EMAIL_INVALID, INTEREST_CONSENT, MANAGE_BILLING, PAID_PLANS, PLAN_CHANGE_NOTE, authorizeHref, billingFacts, billingNotice, canManageBilling, canSubscribe, failureText, planLabel, planRows, usageFacts, usageMeters, usageNotice, usageWarningNotice } from './account.js';
import type { Me } from './account.js';
import type { AccountClient, Result } from './client.js';
import { Problem, useBusy, useOnce } from './parts.js';
import type { Refused } from './parts.js';
import { Notice } from '../ui/Banner.js';
import { Button } from '../ui/Button.js';
import { Card } from '../ui/Card.js';
import { SelectField, TextField } from '../ui/Field.js';
import { Link } from '../ui/Link.js';
import { Stack } from '../ui/Stack.js';
import { plansHref } from '../usage.js';

/** The id the section is linked by (`/account.html#plan`). */
export const PLAN_SECTION_ID = 'plan';

interface Props {
  client: AccountClient;
  me: Me;
  onMe(me: Me): void;
  refused: Refused;
  /** The page was opened for this section (`#plan`): it is brought into view. */
  reveal: boolean;
  /** The address of this site, and the way to send the browser elsewhere (the payment service's pages). */
  origin: string | undefined;
  go(url: string): void;
  /** What to say to somebody who comes back from the payment page. */
  checkout: string | undefined;
}

export function PlanSection({ client, me, onMe, refused, reveal, origin, go, checkout }: Props): JSX.Element {
  const { usage } = me;
  /** Payments are taken here. */
  const selling = me.billing !== undefined;
  const choosing = canSubscribe(me);
  const owner = me.role === 'owner';
  const notice = owner ? billingNotice(me.billing) : undefined;
  const [busy, run] = useBusy();
  const [problem, setProblem] = useState<string>();
  /** Asks the server for a page of the payment service and sends the browser there: only to an address a browser may be sent to. */
  const leaveFor = (action: 'checkout' | 'portal', ask: () => Promise<Result<string>>): Promise<void> =>
    run(async () => {
      const result = await ask();
      if (!result.ok) return setProblem(refused(action, result));
      const address = authorizeHref(result.data, origin);
      setProblem(address === undefined ? failureText(action, 0) : undefined);
      if (address !== undefined) go(address);
    });
  /** The lines of the usage, each with its bar when it has a limit. */
  const facts = usage === undefined ? [] : usageFacts(usage).map((fact) => ({ ...fact, meter: usageMeters(usage).find((entry) => entry.term === fact.term) }));
  const limit = me.usage === undefined ? '' : usageNotice(me.usage);
  const warning = me.usage === undefined ? '' : usageWarningNotice(me.usage);
  useOnce(() => {
    if (reveal) (document.getElementById(PLAN_SECTION_ID) as HTMLElement).scrollIntoView();
  });
  return (
    <Card as="section" id={PLAN_SECTION_ID} aria-labelledby="acct-plan">
      <h2 id="acct-plan">プランと利用状況</h2>
      <dl class="acct-facts">
        <dt>現在のプラン</dt>
        <dd>{planLabel(me.plan)}</dd>
        {facts.map(({ term, text, meter }) => {
          return (
            <Fragment key={term}>
              <dt>{term}</dt>
              <dd>
                {text}
                {meter !== undefined && <progress class="acct-meter" max={meter.max} value={meter.value} aria-label={`${term} ${text}`} />}
              </dd>
            </Fragment>
          );
        })}
        {billingFacts(me.billing).map(({ term, text }) => (
          <Fragment key={term}>
            <dt>{term}</dt>
            <dd>{text}</dd>
          </Fragment>
        ))}
      </dl>
      {selling && checkout !== undefined && (
        <Notice tone="info" role="status">
          {checkout}
        </Notice>
      )}
      {notice !== undefined && (
        <Notice tone={notice.tone} role="status">
          {notice.text}
        </Notice>
      )}
      {limit !== '' && (
        <Notice tone="warning" role="status">
          {limit}
        </Notice>
      )}
      {warning !== '' && (
        <Notice tone="info" role="status">
          {warning}
        </Notice>
      )}
      <h3 id="acct-plans">プランの一覧</h3>
      <div class="acct-scroll">
        <table class="acct-plans" aria-labelledby="acct-plans" aria-describedby={selling ? undefined : 'acct-price-note'}>
          <thead>
            <tr>
              <th scope="col">プラン</th>
              <th scope="col">{selling ? '月額（税込）' : '予定価格'}</th>
              <th scope="col">AI による整理</th>
              {choosing && <th scope="col">お申し込み</th>}
            </tr>
          </thead>
          <tbody>
            {planRows(me.plan).map((row) => (
              <tr key={row.id}>
                <th scope="row">
                  {row.name}
                  {row.current && <span class="acct-now">現在のプラン</span>}
                </th>
                <td>{row.price}</td>
                <td>{row.allows}</td>
                {choosing && (
                  <td>
                    {row.id !== 'free' && !row.current && (
                      <Button disabled={busy} aria-label={`${row.name}：このプランにする`} onClick={() => void leaveFor('checkout', () => client.checkout(row.id))}>
                        このプランにする
                      </Button>
                    )}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!selling && (
        <p class="muted" id="acct-price-note">
          {PLAN_PRICE_NOTE}
        </p>
      )}
      <p class="muted">
        AI の利用時間は、AI が会議の整理に実際に使った時間で数えます（誰も発言していない時間は数えません）。
        {selling ? 'お支払いはクレジットカードで、Stripe の決済ページで行います。毎月自動で更新され、いつでも解約できます。' : '有料プランのお申し込みは、まだできません。'} <Link href={plansHref('', 'account')}>料金のページを見る</Link>
      </p>
      {canManageBilling(me) && (
        <>
          <p class="muted">カードの変更・領収書の確認・解約は、決済サービス（Stripe）の画面で行えます。{PLAN_CHANGE_NOTE}</p>
          <p>
            <Button disabled={busy} onClick={() => void leaveFor('portal', () => client.billingPortal())}>
              {MANAGE_BILLING}
            </Button>
          </p>
        </>
      )}
      {selling && !owner && <p class="muted">プランの申し込み・解約は、アカウントのオーナーが行えます。</p>}
      {problem !== undefined && <Problem text={problem} />}
      <Interest client={client} me={me} onMe={onMe} refused={refused} open={!selling} />
    </Card>
  );
}

/**
 * "Tell me when paid plans begin": the form, or what was registered and the way to take it back. Where
 * plans can be bought (`open` false) no address is asked for any more; one that was left before is still
 * shown, so that it can be taken back.
 */
function Interest({ client, me, onMe, refused, open }: Pick<Props, 'client' | 'me' | 'onMe' | 'refused'> & { open: boolean }): JSX.Element | null {
  const [email, setEmail] = useState('');
  const [plan, setPlan] = useState('');
  const [busy, run] = useBusy();
  /** What is wrong with the address (said at the field), or with the request (said under the form). */
  const [invalid, setInvalid] = useState(false);
  const [problem, setProblem] = useState<string>();
  /** What just happened, said once. */
  const [done, setDone] = useState<string>();
  const register = (event: Event): Promise<void> => {
    event.preventDefault();
    return run(async () => {
      const result = await client.setPlanInterest(email, plan);
      setDone(undefined);
      setInvalid(!result.ok && result.status === 400);
      setProblem(result.ok || result.status === 400 ? undefined : refused('interest', result));
      if (!result.ok) return;
      setEmail('');
      onMe({ ...me, planInterest: result.data });
    });
  };
  const withdraw = (): Promise<void> =>
    run(async () => {
      const result = await client.removePlanInterest();
      setProblem(result.ok ? undefined : refused('withdraw', result));
      if (!result.ok) return;
      setDone('お知らせの登録を取り消しました。保存していたメールアドレスは削除しました。');
      const { planInterest: _removed, ...rest } = me;
      onMe(rest);
    });
  const registered = me.planInterest;
  if (registered === undefined && !open) return done === undefined ? null : <p role="status">{done}</p>;
  return (
    <div class="acct-interest">
      <h3>有料プランが始まったら知らせる</h3>
      {registered !== undefined ? (
        <>
          <p role="status">
            <strong>{registered.email}</strong> に、有料プランの開始をお知らせします。{registered.plan !== undefined && `関心のあるプラン：${planLabel(registered.plan)}。`}
          </p>
          <p class="muted">このメールアドレスは、このお知らせのためだけに保存しています。取り消すと、すぐに削除されます。</p>
          <p>
            <Button disabled={busy} onClick={() => void withdraw()}>
              取り消す
            </Button>
          </p>
        </>
      ) : (
        <form class="acct-add" noValidate onSubmit={(event) => void register(event)}>
          {done !== undefined && <p role="status">{done}</p>}
          <p class="muted">有料プランのお申し込みが始まったときに、メールで 1 度お知らせします。登録は任意で、料金はかかりません。</p>
          <TextField id="acct-email" label="メールアドレス" type="email" required autocomplete="email" inputMode="email" maxLength={254} value={email} error={invalid ? EMAIL_INVALID : undefined} onInput={(event) => setEmail(event.currentTarget.value)} />
          <SelectField id="acct-interest-plan" label="関心のあるプラン（任意）" value={plan} onChange={(event) => setPlan(event.currentTarget.value)}>
            <option value="">まだ決めていない</option>
            {PAID_PLANS.map((id) => (
              <option key={id} value={id}>
                {planLabel(id)}
              </option>
            ))}
          </SelectField>
          <p class="muted">{INTEREST_CONSENT}</p>
          <Stack direction="row" wrap align="center" gap={8}>
            <Button type="submit" disabled={busy || email === ''}>
              知らせてもらう
            </Button>
          </Stack>
        </form>
      )}
      {problem !== undefined && <Problem text={problem} />}
    </div>
  );
}
