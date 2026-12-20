/**
 * The plan section of the account screen: the plan the account is on, what it used this month (in words
 * and as a bar), what is said shortly before or at a limit, the plans there are with their planned prices,
 * and the one thing somebody can do about it while nothing can be bought: leave an address to be told when
 * paid plans begin. Calm on purpose: a state and an offer, never an alarm.
 */
import { Fragment } from 'preact';
import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import { PLAN_PRICE_NOTE } from '../../../src/core/plans.js';
import { EMAIL_INVALID, INTEREST_CONSENT, PAID_PLANS, planLabel, planRows, usageFacts, usageMeters, usageNotice, usageWarningNotice } from './account.js';
import type { Me } from './account.js';
import type { AccountClient } from './client.js';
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
  reveal?: boolean;
}

export function PlanSection({ client, me, onMe, refused, reveal = false }: Props): JSX.Element {
  const facts = me.usage === undefined ? [] : usageFacts(me.usage);
  const meters = me.usage === undefined ? [] : usageMeters(me.usage);
  const limit = me.usage === undefined ? '' : usageNotice(me.usage);
  const warning = me.usage === undefined ? '' : usageWarningNotice(me.usage);
  useOnce(() => {
    if (reveal) document.getElementById(PLAN_SECTION_ID)?.scrollIntoView();
  });
  return (
    <Card as="section" id={PLAN_SECTION_ID} aria-labelledby="acct-plan">
      <h2 id="acct-plan">プランと利用状況</h2>
      <dl class="acct-facts">
        <dt>現在のプラン</dt>
        <dd>{planLabel(me.plan)}</dd>
        {facts.map(({ term, text }) => {
          const meter = meters.find((entry) => entry.term === term);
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
      </dl>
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
        <table class="acct-plans" aria-labelledby="acct-plans" aria-describedby="acct-price-note">
          <thead>
            <tr>
              <th scope="col">プラン</th>
              <th scope="col">予定価格</th>
              <th scope="col">AI による整理</th>
            </tr>
          </thead>
          <tbody>
            {planRows(me.plan).map((row) => (
              <tr key={row.id} data-current={row.current || undefined}>
                <th scope="row">
                  {row.name}
                  {row.current && <span class="acct-now">現在のプラン</span>}
                </th>
                <td>{row.price}</td>
                <td>{row.allows}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p class="muted" id="acct-price-note">
        {PLAN_PRICE_NOTE}
      </p>
      <p class="muted">
        AI の利用時間は、AI が会議の整理に実際に使った時間で数えます（誰も発言していない時間は数えません）。有料プランのお申し込みは、まだできません。{' '}
        <Link href={plansHref('', 'account')}>料金のページを見る</Link>
      </p>
      <Interest client={client} me={me} onMe={onMe} refused={refused} />
    </Card>
  );
}

/** "Tell me when paid plans begin": the form, or what was registered and the way to take it back. */
function Interest({ client, me, onMe, refused }: Omit<Props, 'reveal'>): JSX.Element {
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
      const result = await client.setPlanInterest(email.trim(), plan);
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
            <Button type="submit" disabled={busy || email.trim() === ''}>
              知らせてもらう
            </Button>
          </Stack>
        </form>
      )}
      {problem !== undefined && <Problem text={problem} />}
    </div>
  );
}
