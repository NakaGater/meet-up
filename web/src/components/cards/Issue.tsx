/**
 * An issue (論点) is not a card but a frame: `IssueHeader` (number, status, xor / any, axis, question,
 * reconsider suggestion, toolbar) on top and `DecisionFooter` (決定 / 仮決定, what was chosen, who confirmed,
 * why, and the confirm chip) below; the view places the options and arguments in between.
 */
import type { JSX } from 'preact';
import { KIND_LABEL, OPTION_MODE_LABEL, statusLabel } from '../../labels.js';
import { decisionText } from '../../model.js';
import { BoltIcon, CheckIcon, SparkIcon } from '../icons.js';
import { EditForm } from './EditForm.js';
import { Avatar, Badges, CardToolbar, ConfirmChip, Evidence, type ItemProps } from './parts.js';

const MODE_CHIP = { xor: OPTION_MODE_LABEL.xor, any: OPTION_MODE_LABEL.any, '': '' } as const;

export interface IssueHeaderProps extends ItemProps {
  /** Replaces the default click behaviour (select only this issue). */
  onSelect?: (event: MouseEvent) => void;
}

export function IssueHeader({ item, ctx, onSelect }: IssueHeaderProps): JSX.Element {
  const { model, store } = ctx;
  const select = (): void => store.select([item.id]);
  if (model.editing === item.id) {
    return (
      <header class="ih" data-id={item.id}>
        <EditForm item={item} ctx={ctx} />
      </header>
    );
  }
  return (
    <header
      class="ih"
      role="group"
      aria-label={`論点の見出し：${item.text}`}
      data-id={item.id}
      data-selected={model.selection.has(item.id)}
      tabIndex={0}
      onClick={onSelect ?? select}
      onDblClick={() => store.startEdit(item.id)}
      onKeyDown={(event) => event.key === 'Enter' && select()}
    >
      <div class="ih1">
        <span class="ino">
          {KIND_LABEL.issue} {model.numberOf(item.id)}
        </span>
        <span class="st" data-status={item.status}>
          {statusLabel('issue', item.status)}
        </span>
        <span class="relc" data-mode={item.optionMode}>
          {MODE_CHIP[item.optionMode]}
        </span>
        {item.axis && (
          <span class="axis">
            {BoltIcon}対立軸：{item.axis}
          </span>
        )}
        <Badges item={item} ctx={ctx} />
        <Evidence item={item} ctx={ctx} />
      </div>
      <h3 class="iq">{item.text}</h3>
      {item.reconsider && (
        <p class="recon" role="note">
          <b>再検討の提案：</b>
          {item.reconsider}
          <button
            type="button"
            class="btn"
            disabled={model.replaying}
            onClick={() => void store.execute({ op: 'dismiss_reconsider', id: item.id, baseVersion: item.version })}
          >
            提案を閉じる
          </button>
        </p>
      )}
      <CardToolbar item={item} ctx={ctx} />
    </header>
  );
}

const DECISION = { decided: '決定', tentative: '仮決定' } as const;
// Stryker disable next-line ObjectLiteral: decorative, aria-hidden icons — the word next to them carries the meaning.
const DECISION_ICON = { decided: CheckIcon, tentative: SparkIcon } as const;

/** Nothing for an issue that is neither decided nor tentative. */
export function DecisionFooter({ item, ctx }: ItemProps): JSX.Element | null {
  if (item.status !== 'decided' && item.status !== 'tentative') return null;
  return (
    <div class="ifoot" data-status={item.status}>
      <div class="dl">
        <span class="dk">
          {DECISION_ICON[item.status]}
          {DECISION[item.status]}
        </span>
        <b>{decisionText(ctx.model, item)}</b>
        {item.confirmedBy && (
          <span class="by">
            <Avatar name={item.confirmedBy} />
            {item.confirmedBy}が確定
          </span>
        )}
      </div>
      {item.rationale && <p class="dr">理由：{item.rationale}</p>}
      {item.status === 'tentative' && <ConfirmChip item={item} ctx={ctx} />}
      {item.status === 'decided' && (
        <button
          type="button"
          class="btn reopen"
          title="決定を取り消して、議論中（収束中）に戻します"
          disabled={ctx.model.replaying}
          onClick={() => void ctx.store.execute({ op: 'update', id: item.id, baseVersion: item.version, fields: { status: 'converging' } })}
        >
          決定を見直す
        </button>
      )}
    </div>
  );
}
