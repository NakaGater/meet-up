/** Small pieces shared by every card: avatar, badges, stamps, evidence link, confirm chip, toolbar. */
import type { JSX } from 'preact';
import type { BoardItem, Stamp } from '../../../../src/core/types.js';
import { STAMP_LABEL } from '../../labels.js';
import { hueOf, initialOf } from '../../model.js';
import { clockAt } from '../../time.js';
import type { Ctx } from '../ctx.js';
import { CheckIcon, LockIcon, PinIcon, QuestionIcon, QuoteIcon, SparkIcon, ThumbIcon, WarnIcon, XIcon } from '../icons.js';

export interface ItemProps {
  item: BoardItem;
  ctx: Ctx;
}

/** Initial of a participant on their own colour; `?` on a dashed circle when the name is unknown. */
export function Avatar({ name }: { name: string }): JSX.Element {
  return (
    <span class="av" data-name={name} title={name || '話者不明'} style={{ '--h': hueOf(name) }}>
      {initialOf(name)}
    </span>
  );
}

const CONFIDENCE_BADGE = { low: '要確認', high: '' } as const;

/** 要確認 (AI unsure) / 確認済み / 未回答 / 編集済み (locked) / 位置固定 (pinned). */
export function Badges({ item, ctx }: ItemProps): JSX.Element {
  return (
    <span class="badges">
      <span class="bd" data-tone="low">
        {CONFIDENCE_BADGE[item.confidence]}
      </span>
      {item.confirmedBy && (
        <span class="bd" data-tone="ok" title={`${item.confirmedBy}が確認`}>
          {CheckIcon}確認済み
        </span>
      )}
      {ctx.model.unanswered.has(item.id) && (
        <span class="bd" data-tone="unanswered" title="この懸念にまだ誰も応えていません">
          未回答
        </span>
      )}
      {item.lockedFields.length > 0 && (
        <span class="bd" data-tone="lock" title="手動で編集済み（AI は上書きしません）">
          {LockIcon}
          <span class="sr">編集済み</span>
        </span>
      )}
      {item.pos && (
        <span class="bd" data-tone="lock" title="位置を固定中（自動配置の対象外）">
          {PinIcon}
          <span class="sr">位置固定</span>
        </span>
      )}
    </span>
  );
}

const STAMPS: ReadonlyArray<readonly [Stamp, JSX.Element]> = [
  ['like', ThumbIcon],
  ['question', QuestionIcon],
  ['warn', WarnIcon],
];

/** Stamp toggles: the ones in use are always shown, all three once the card is selected. */
export function Stamps({ item, ctx }: ItemProps): JSX.Element {
  const { model, store } = ctx;
  const selected = model.selection.has(item.id);
  return (
    <span class="stamps">
      {STAMPS.map(([stamp, icon]) => {
        const names = item.reactions[stamp] ?? [];
        const mine = names.includes(model.me);
        return (
          (selected || names.length > 0) && (
            <button
              type="button"
              class="rx"
              data-stamp={stamp}
              aria-pressed={mine}
              aria-label={`${STAMP_LABEL[stamp]} ${names.length}`}
              title={names.join('、')}
              disabled={model.replaying}
              onClick={() => void store.execute({ op: 'react', id: item.id, stamp, on: !mine })}
            >
              {icon}
              {names.length}
            </button>
          )
        );
      })}
    </span>
  );
}

const ORIGIN_NOTE = { human: '手書き', ai: '' } as const;

/**
 * When the card came up (meeting clock). For a card with evidence it is a button that opens the transcript
 * at the utterances it was derived from; human-made cards say so instead.
 */
export function Evidence({ item, ctx }: ItemProps): JSX.Element {
  const { model, store } = ctx;
  const when = ORIGIN_NOTE[item.origin] || clockAt(model.meeting.createdAt, item.createdAt);
  if (item.evidence.length === 0) return <span class="tm">{when}</span>;
  return (
    <button type="button" class="tm" aria-label={`根拠の発話を見る（${when}）`} title="根拠の発話を見る" onClick={() => store.showEvidence(item.id)}>
      {QuoteIcon}
      {when}
    </button>
  );
}

const CHIP = {
  decision: { group: '決定の確認', question: 'これは決定で合っていますか？', yes: '確定', no: 'まだ' },
  content: { group: '内容の確認', question: 'この内容で合っていますか？', yes: '合っている', no: '違う' },
} as const;

/**
 * The one-click check: a tentative issue becomes a decision (確定) or goes back to converging (まだ); any
 * other low-confidence card is confirmed (合っている) or withdrawn (違う). The same chip appears on the
 * card, in the inbox and in the focus view; pressing it anywhere has the same effect.
 */
export function ConfirmChip({ item, ctx }: ItemProps): JSX.Element {
  const { model, store } = ctx;
  const words = item.kind === 'issue' ? CHIP.decision : CHIP.content;
  const answer = (op: 'confirm' | 'reject') => () => void store.execute({ op, id: item.id, baseVersion: item.version });
  return (
    <div class="chip-q" role="group" aria-label={words.group}>
      <span class="cq">
        {SparkIcon}
        {words.question}
      </span>
      <span class="cbtn">
        <button type="button" class="btn" data-tone="yes" disabled={model.replaying} onClick={answer('confirm')}>
          {CheckIcon}
          {words.yes}
        </button>
        <button type="button" class="btn" disabled={model.replaying} onClick={answer('reject')}>
          {XIcon}
          {words.no}
        </button>
      </span>
    </div>
  );
}

/** Actions on the selected card. Hidden while replaying (the past cannot be edited). */
export function CardToolbar({ item, ctx }: ItemProps): JSX.Element | null {
  const { model, store } = ctx;
  if (!model.selection.has(item.id) || model.replaying) return null;
  return (
    <div class="cardbar" role="toolbar" aria-label="カードの操作">
      <button type="button" class="btn" onClick={() => store.startEdit(item.id)}>
        編集
      </button>
      {item.lockedFields.length > 0 && (
        <button
          type="button"
          class="btn"
          title="手動で編集した欄を、AI が更新できる状態に戻します"
          onClick={() => void store.execute({ op: 'unlock', id: item.id, baseVersion: item.version, fields: item.lockedFields })}
        >
          AIに戻す
        </button>
      )}
      {item.pos && (
        <button type="button" class="btn" onClick={() => void store.execute({ op: 'unpin', id: item.id })}>
          自動配置に戻す
        </button>
      )}
      <button type="button" class="btn" data-tone="danger" onClick={() => void store.execute({ op: 'delete', id: item.id, baseVersion: item.version })}>
        削除
      </button>
    </div>
  );
}
