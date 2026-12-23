import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import type { BoardSnapshot } from '../../../../src/core/types.js';
import type { Ctx } from '../ctx.js';
import { Button } from '../../ui/Button.js';
import { Banner } from '../../ui/Banner.js';
import { Link } from '../../ui/Link.js';
import { plansHref, stopNotice, warningText } from '../../usage.js';
import { t } from '../../i18n/lang.js';

/** 「プランを見る」, in a tab of its own: the meeting goes on in this one. */
function PlansLink({ href }: { href: string }): JSX.Element {
  return (
    <Link href={href} external>
      {t().usage.plansLink}
    </Link>
  );
}

/**
 * The AI stopped at a limit of the account's plan: first what stopped and what goes on as before, then one
 * calm line about the paid plans and the way to them.
 */
function StopNotice({ cause, paidPlans, plansUrl }: { cause: BoardSnapshot['meeting']['stopCause']; paidPlans: boolean; plansUrl: string }): JSX.Element {
  const { what, still, offer } = stopNotice(cause, paidPlans);
  return (
    <div class="banner-body">
      <p>
        {t().usage.sentences(what, still)}
      </p>
      <p class="banner-next">
        {offer} <PlansLink href={plansUrl} />
      </p>
    </div>
  );
}

/** Standing notices under the top bar: a limit that is near, replaying the past, AI paused, meeting over. Empty ones take no space. */
export function Banners({ ctx, plansUrl = plansHref('', 'board') }: { ctx: Ctx; /** Where 「プランを見る」 leads. */ plansUrl?: string }): JSX.Element {
  const { model, store } = ctx;
  const board = store.getState().board as BoardSnapshot;
  const live = board.meeting;
  const access = store.getState().access;
  /** The warning the person closed ('' = none to close: no warning is no banner): it stays closed until there is another one to give. */
  const [closed, setClosed] = useState('');
  const warning = warningText(live.usageWarning);
  return (
    <>
      {warning !== closed && (
        <Banner tone="info">
          <span>
            {warning}
          </span>
          <PlansLink href={plansUrl} />
          <Button variant="ghost" size="sm" onClick={() => setClosed(warning)}>
            {t().common.close}
          </Button>
        </Banner>
      )}
      {access === 'retrying' && (
        <Banner tone="info">{t().common.reconnecting}</Banner>
      )}
      {access === 'denied' && (
        <Banner tone="warning" role="alert">
          {t().banner.denied}
          <Button onClick={() => void store.refresh()}>
            {t().common.retry}
          </Button>
        </Banner>
      )}
      {model.replaying && (
        <Banner tone="inverse">
          {t().banner.replaying}
          <Button onClick={() => store.replayTo(null)}>
            {t().common.backToLive}
          </Button>
        </Banner>
      )}
      <Banner tone="warning">
        {live.aiPaused === 'budget' && t().banner.budget}
        {live.aiPaused === 'plan' && <StopNotice cause={live.stopCause} paidPlans={board.paidPlans === true} plansUrl={plansUrl} />}
      </Banner>
      <Banner tone="info">{live.status === 'ended' && t().banner.ended}</Banner>
    </>
  );
}
