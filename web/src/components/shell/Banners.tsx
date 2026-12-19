import type { JSX } from 'preact';
import { USAGE_LIMIT_NOTICE } from '../../../../src/core/plans.js';
import type { BoardSnapshot } from '../../../../src/core/types.js';
import type { Ctx } from '../ctx.js';
import { Button } from '../../ui/Button.js';
import { Banner } from '../../ui/Banner.js';

const AI_PAUSED = {
  '': '',
  budget: 'AI による自動更新は、利用上限に達したため止まっています。手作業での編集は続けられます。',
  plan: `${USAGE_LIMIT_NOTICE}。手作業での編集は続けられます。`,
} as const;

const ENDED = { live: '', ended: 'この会議は終了しました。AI による更新は止まっています。' } as const;

/** Standing notices under the top bar: replaying the past, AI paused, meeting over. Empty ones take no space. */
export function Banners({ ctx }: { ctx: Ctx }): JSX.Element {
  const { model, store } = ctx;
  const live = (store.getState().board as BoardSnapshot).meeting;
  const access = store.getState().access;
  return (
    <>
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
      <Banner tone="warning">{AI_PAUSED[live.aiPaused]}</Banner>
      <Banner tone="info">{ENDED[live.status]}</Banner>
    </>
  );
}
