import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import type { BoardSnapshot } from '../../../../src/core/types.js';
import type { Ctx } from '../ctx.js';
import { Button } from '../../ui/Button.js';
import { Banner } from '../../ui/Banner.js';
import { Link } from '../../ui/Link.js';
import { PLANS_LINK, plansHref, stopNotice, warningText } from '../../usage.js';

const BUDGET = 'AI による自動更新は、利用上限に達したため止まっています。手作業での編集は続けられます。';

/** 「プランを見る」, in a tab of its own: the meeting goes on in this one. */
function PlansLink({ href }: { href: string }): JSX.Element {
  return (
    <Link href={href} external>
      {PLANS_LINK}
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
        {what}
        {still}
      </p>
      <p class="banner-next">
        {offer} <PlansLink href={plansUrl} />
      </p>
    </div>
  );
}

const ENDED = { live: '', ended: 'この会議は終了しました。AI による更新は止まっています。' } as const;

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
            閉じる
          </Button>
        </Banner>
      )}
      {access === 'retrying' && (
        <Banner tone="info">再接続しています…</Banner>
      )}
      {access === 'denied' && (
        <Banner tone="warning" role="alert">
          アクセスできませんでした。通信状況とリンクを確認してください。
          <Button onClick={() => void store.refresh()}>
            もう一度試す
          </Button>
        </Banner>
      )}
      {model.replaying && (
        <Banner tone="inverse">
          過去の時点を表示中
          <Button onClick={() => store.replayTo(null)}>
            ライブに戻る
          </Button>
        </Banner>
      )}
      <Banner tone="warning">
        {live.aiPaused === 'budget' && BUDGET}
        {live.aiPaused === 'plan' && <StopNotice cause={live.stopCause} paidPlans={board.paidPlans === true} plansUrl={plansUrl} />}
      </Banner>
      <Banner tone="info">{ENDED[live.status]}</Banner>
    </>
  );
}
