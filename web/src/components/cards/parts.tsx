/** Small pieces shared by every card: avatar, badges, stamps, evidence link, confirm chip, toolbar. */
import type { JSX } from 'preact';
import type { BoardItem, Stamp } from '../../../../src/core/types.js';
import { STAMP_LABEL } from '../../labels.js';
import { hueOf, initialOf } from '../../model.js';
import { clockAt } from '../../time.js';
import type { Ctx } from '../ctx.js';
import { CheckIcon, LockIcon, PinIcon, QuestionIcon, QuoteIcon, SparkIcon, ThumbIcon, WarnIcon, XIcon } from '../icons.js';
import { Badge } from '../../ui/Badge.js';
import { Button } from '../../ui/Button.js';
import { t } from '../../i18n/lang.js';

export interface ItemProps {
  item: BoardItem;
  ctx: Ctx;
}

/** Initial of a participant on their own colour; `?` on a dashed circle when the name is unknown. */
export function Avatar({ name }: { name: string }): JSX.Element {
  return (
    <span class="av" data-name={name} title={name || t().card.unknownSpeaker} style={{ '--h': hueOf(name) }}>
      {initialOf(name)}
    </span>
  );
}

/** 要確認 (AI unsure) / 確認済み / 未回答 / 編集済み (locked) / 位置固定 (pinned). */
export function Badges({ item, ctx }: ItemProps): JSX.Element {
  return (
    <span class="badges">
      <Badge tone="warning">{item.confidence === 'low' && t().card.needsCheck}</Badge>
      {item.confirmedBy && (
        <Badge tone="success" title={t().card.confirmedBy(item.confirmedBy)}>
          {CheckIcon}{t().card.confirmed}
        </Badge>
      )}
      {ctx.model.unanswered.has(item.id) && (
        <Badge tone="danger" title={t().card.unansweredTitle}>
          {t().card.unanswered}
        </Badge>
      )}
      {item.lockedFields.length > 0 && (
        <Badge tone="neutral" title={t().card.editedTitle}>
          {LockIcon}
          <span class="sr">{t().card.edited}</span>
        </Badge>
      )}
      {item.pos && (
        <Badge tone="neutral" title={t().card.pinnedTitle}>
          {PinIcon}
          <span class="sr">{t().card.pinned}</span>
        </Badge>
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
              title={t().list(names)}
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

/**
 * When the card came up (meeting clock). For a card with evidence it is a button that opens the transcript
 * at the utterances it was derived from; human-made cards say so instead.
 */
export function Evidence({ item, ctx }: ItemProps): JSX.Element {
  const { model, store } = ctx;
  const when = item.origin === 'human' ? t().card.handwritten : clockAt(model.meeting.createdAt, item.createdAt);
  if (item.evidence.length === 0) return <span class="tm">{when}</span>;
  return (
    <button type="button" class="tm" aria-label={t().card.evidenceAt(when)} title={t().card.evidence} onClick={() => store.showEvidence(item.id)}>
      {QuoteIcon}
      {when}
    </button>
  );
}

/**
 * The one-click check: a tentative issue becomes a decision (確定) or goes back to converging (まだ); any
 * other low-confidence card is confirmed (合っている) or withdrawn (違う). The same chip appears on the
 * card, in the inbox and in the focus view; pressing it anywhere has the same effect.
 */
export function ConfirmChip({ item, ctx }: ItemProps): JSX.Element {
  const { model, store } = ctx;
  const words = item.kind === 'issue' ? t().card.checkDecision : t().card.checkContent;
  const answer = (op: 'confirm' | 'reject') => () => void store.execute({ op, id: item.id, baseVersion: item.version });
  return (
    <div class="chip-q" role="group" aria-label={words.group}>
      <span class="cq">
        {SparkIcon}
        {words.question}
      </span>
      <span class="cbtn">
        <Button variant="accent" disabled={model.replaying} onClick={answer('confirm')}>
          {CheckIcon}
          {words.yes}
        </Button>
        <Button disabled={model.replaying} onClick={answer('reject')}>
          {XIcon}
          {words.no}
        </Button>
      </span>
    </div>
  );
}

/** Actions on the selected card. Hidden while replaying (the past cannot be edited). */
export function CardToolbar({ item, ctx }: ItemProps): JSX.Element | null {
  const { model, store } = ctx;
  if (!model.selection.has(item.id) || model.replaying) return null;
  return (
    <div class="cardbar" role="toolbar" aria-label={t().card.toolbar}>
      <Button onClick={() => store.startEdit(item.id)}>
        {t().common.edit}
      </Button>
      {item.lockedFields.length > 0 && (
        <Button title={t().card.unlockTitle} onClick={() => void store.execute({ op: 'unlock', id: item.id, baseVersion: item.version, fields: item.lockedFields })}>
          {t().card.unlock}
        </Button>
      )}
      {item.pos && (
        <Button onClick={() => void store.execute({ op: 'unpin', id: item.id })}>
          {t().common.autoPlace}
        </Button>
      )}
      <Button variant="danger" onClick={() => void store.execute({ op: 'delete', id: item.id, baseVersion: item.version })}>
        {t().common.delete}
      </Button>
    </div>
  );
}
