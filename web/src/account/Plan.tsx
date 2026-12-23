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
import { language, t } from '../i18n/lang.js';
import { PAID_PLANS, authorizeHref, billingFacts, billingNotice, canManageBilling, canSubscribe, failureText, planChangeNote, planLabel, planRows, usageFacts, usageMeters, usageNotice, usageWarningNotice } from './account.js';
import type { Me } from './account.js';
import type { AccountClient, Result } from './client.js';
import { Problem, useBusy, useOnce, useSaid } from './parts.js';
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
  const [problem, setProblem] = useSaid();
  /** Asks the server for a page of the payment service and sends the browser there: only to an address a browser may be sent to. */
  const leaveFor = (action: 'checkout' | 'portal', ask: () => Promise<Result<string>>): Promise<void> =>
    run(async () => {
      const result = await ask();
      if (!result.ok) return setProblem(refused(action, result));
      const address = authorizeHref(result.data, origin);
      setProblem(address === undefined ? () => failureText(action, 0) : undefined);
      if (address !== undefined) go(address);
    });
  /** The lines of the usage, each with its bar when it has a limit. */
  const facts = usage === undefined ? [] : usageFacts(usage).map((fact) => ({ ...fact, meter: usageMeters(usage).find((entry) => entry.term === fact.term) }));
  const limit = me.usage === undefined ? '' : usageNotice(me.usage);
  const warning = me.usage === undefined ? '' : usageWarningNotice(me.usage);
  useOnce(() => {
    if (reveal) (document.getElementById(PLAN_SECTION_ID) as HTMLElement).scrollIntoView();
  });
  const words = t().account.plan;
  return (
    <Card as="section" id={PLAN_SECTION_ID} aria-labelledby="acct-plan">
      <h2 id="acct-plan">{words.heading}</h2>
      <dl class="acct-facts">
        <dt>{words.current}</dt>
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
      <h3 id="acct-plans">{words.list}</h3>
      <div class="acct-scroll">
        <table class="acct-plans" aria-labelledby="acct-plans" aria-describedby={selling ? undefined : 'acct-price-note'}>
          <thead>
            <tr>
              <th scope="col">{words.columnPlan}</th>
              <th scope="col">{selling ? words.columnPrice : words.columnPlanned}</th>
              <th scope="col">{words.columnAllows}</th>
              {choosing && <th scope="col">{words.columnChoose}</th>}
            </tr>
          </thead>
          <tbody>
            {planRows(me.plan).map((row) => (
              <tr key={row.id}>
                <th scope="row">
                  {row.name}
                  {row.current && <span class="acct-now">{words.current}</span>}
                </th>
                <td>{row.price}</td>
                <td>{row.allows}</td>
                {choosing && (
                  <td>
                    {row.id !== 'free' && !row.current && (
                      <Button disabled={busy} aria-label={words.chooseOf(row.name)} onClick={() => void leaveFor('checkout', () => client.checkout(row.id, language.getState()))}>
                        {words.choose}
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
          {words.priceNote}
        </p>
      )}
      <p class="muted">
        {t().usage.sentences(words.metering, selling ? words.payment : words.notYet)} <Link href={plansHref('', 'account')}>{words.pricingPage}</Link>
      </p>
      {canManageBilling(me) && (
        <>
          <p class="muted">{t().usage.sentences(words.manageNote, planChangeNote())}</p>
          <p>
            <Button disabled={busy} onClick={() => void leaveFor('portal', () => client.billingPortal(language.getState()))}>
              {words.manage}
            </Button>
          </p>
        </>
      )}
      {selling && !owner && <p class="muted">{words.ownerOnly}</p>}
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
  const [problem, setProblem] = useSaid();
  /** What just happened, said once. */
  const [done, setDone] = useSaid();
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
      setDone(() => t().account.interest.withdrawn);
      const { planInterest: _removed, ...rest } = me;
      onMe(rest);
    });
  const registered = me.planInterest;
  if (registered === undefined && !open) return done === undefined ? null : <p role="status">{done}</p>;
  const words = t().account.interest;
  return (
    <div class="acct-interest">
      <h3>{words.heading}</h3>
      {registered !== undefined ? (
        <>
          <p role="status">
            {words.beforeAddress}<strong>{registered.email}</strong>{words.afterAddress}{registered.plan !== undefined && words.about(planLabel(registered.plan))}
          </p>
          <p class="muted">{words.stored}</p>
          <p>
            <Button disabled={busy} onClick={() => void withdraw()}>
              {words.withdraw}
            </Button>
          </p>
        </>
      ) : (
        <form class="acct-add" noValidate onSubmit={(event) => void register(event)}>
          {done !== undefined && <p role="status">{done}</p>}
          <p class="muted">{words.intro}</p>
          <TextField id="acct-email" label={words.email} type="email" required autocomplete="email" inputMode="email" maxLength={254} value={email} error={invalid ? words.invalid : undefined} onInput={(event) => setEmail(event.currentTarget.value)} />
          <SelectField id="acct-interest-plan" label={words.plan} value={plan} onChange={(event) => setPlan(event.currentTarget.value)}>
            <option value="">{words.undecided}</option>
            {PAID_PLANS.map((id) => (
              <option key={id} value={id}>
                {planLabel(id)}
              </option>
            ))}
          </SelectField>
          <p class="muted">{words.consent}</p>
          <Stack direction="row" wrap align="center" gap={8}>
            <Button type="submit" disabled={busy || email === ''}>
              {words.submit}
            </Button>
          </Stack>
        </form>
      )}
      {problem !== undefined && <Problem text={problem} />}
    </div>
  );
}
