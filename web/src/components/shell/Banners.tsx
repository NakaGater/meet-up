import type { JSX } from 'preact';
import { USAGE_LIMIT_NOTICE } from '../../../../src/core/plans.js';
import type { BoardSnapshot } from '../../../../src/core/types.js';
import type { Ctx } from '../ctx.js';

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
        <div class="banner" data-tone="quiet" role="status">
          再接続しています…
        </div>
      )}
      {access === 'denied' && (
        <div class="banner" role="alert">
          アクセスできませんでした。通信状況とリンクを確認してください。
          <button type="button" class="btn" onClick={() => void store.refresh()}>
            もう一度試す
          </button>
        </div>
      )}
      {model.replaying && (
        <div class="banner" data-tone="replay" role="status">
          過去の時点を表示中
          <button type="button" class="btn" onClick={() => store.replayTo(null)}>
            ライブに戻る
          </button>
        </div>
      )}
      <div class="banner" role="status">
        {AI_PAUSED[live.aiPaused]}
      </div>
      <div class="banner" data-tone="quiet" role="status">
        {ENDED[live.status]}
      </div>
    </>
  );
}
