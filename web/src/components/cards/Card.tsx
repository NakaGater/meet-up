/**
 * One card, the same in every view. `layout="card"` is the sticky-note look of the map, `layout="row"` the
 * flat row of the outline; both carry the same content and controls:
 *  header  kind (icon + word; options: letter + 決定 / 仮決定 / 不採用 / 撤回 seal) and badges
 *  body    text, detail, reason (options), the low-confidence check 「この内容で合っていますか？」
 *  footer  speaker, owner / due and the done checkbox (actions, open questions), stamps, time / evidence
 *  toolbar 編集 / AIに戻す / 自動配置に戻す / 削除 once selected (click, or Enter on the focused card)
 * While `model.editing` names the card, the inline editor replaces the content.
 */
import type { JSX } from 'preact';
import type { BoardItem, ItemKind } from '../../../../src/core/types.js';
import { DONE_TOGGLE, KIND_LABEL } from '../../labels.js';
import { standing } from '../../model.js';
import type { Ctx } from '../ctx.js';
import { ActionIcon, ClockIcon, EditIcon, FactIcon, IssueIcon, LinkIcon, MinusIcon, NoteIcon, OpenIcon, OptionIcon, ParkingIcon, PlusIcon, TextIcon, UserIcon, WarnIcon } from '../icons.js';
import { EditForm } from './EditForm.js';
import { Avatar, Badges, CardToolbar, ConfirmChip, Evidence, Stamps, type ItemProps } from './parts.js';

// Stryker disable next-line ObjectLiteral: decorative, aria-hidden icons — the kind is always given in words next to them.
export const KIND_ICON: Record<ItemKind, JSX.Element> = {
  topic: TextIcon,
  issue: IssueIcon,
  option: OptionIcon,
  pro: PlusIcon,
  con: MinusIcon,
  fact: FactIcon,
  risk: WarnIcon,
  open_question: OpenIcon,
  action_item: ActionIcon,
  parking: ParkingIcon,
  note: NoteIcon,
  link: LinkIcon,
};

const SEAL = { chosen: '決定', tentative: '仮決定', rejected: '不採用', withdrawn: '撤回', open: '' } as const;

export interface CardProps {
  item: BoardItem;
  ctx: Ctx;
  /** 'row' = flat outline row; otherwise the sticky-note look. */
  layout?: 'card' | 'row';
  /** Replaces the default click behaviour (select only this card), e.g. for shift-click multi-selection on the map. */
  onSelect?: (event: MouseEvent) => void;
  /** Shows a quiet 編集 button on hover / focus, for views that look read-only otherwise (the shared screen). */
  editHint?: boolean;
}

/** Owner / due of an action or open question, the gaps called out, and the done checkbox. */
function Task({ item, ctx, toggle }: ItemProps & { toggle: NonNullable<(typeof DONE_TOGGLE)[ItemKind]> }): JSX.Element {
  const [open, closed, label] = toggle;
  const done = item.status === closed;
  return (
    <>
      <label class="check">
        <input
          type="checkbox"
          checked={done}
          disabled={ctx.model.replaying}
          onChange={() => void ctx.store.execute({ op: 'update', id: item.id, baseVersion: item.version, fields: { status: done ? open : closed } })}
        />
        {label}
      </label>
      <span class="meta">
        {UserIcon}
        {item.owner}
        <em>{item.owner ? null : '担当未定'}</em>
      </span>
      <span class="meta">
        {ClockIcon}
        {item.due}
        <em>{item.due ? null : '期限なし'}</em>
      </span>
    </>
  );
}

export function Card({ item, ctx, layout, onSelect, editHint }: CardProps): JSX.Element {
  const { model, store } = ctx;
  const select = (): void => store.select([item.id]);
  const toggle = DONE_TOGGLE[item.kind];
  const check = model.nudges.some((nudge) => nudge.kind === 'low_confidence' && nudge.targetId === item.id);
  return (
    <article
      class="card"
      data-id={item.id}
      data-kind={item.kind}
      data-layout={layout}
      data-origin={item.origin}
      data-confidence={item.confidence}
      data-status={item.status}
      data-standing={standing(model, item)}
      data-selected={model.selection.has(item.id)}
      aria-label={`${KIND_LABEL[item.kind]}：${item.text}`}
      tabIndex={0}
      onClick={onSelect ?? select}
      onDblClick={() => store.startEdit(item.id)}
      onKeyDown={(event) => event.key === 'Enter' && select()}
    >
      {model.editing === item.id ? (
        <EditForm item={item} ctx={ctx} />
      ) : (
        <div class="cb">
          <header class="kh">
            {KIND_ICON[item.kind]}
            <span class="letter">{model.letterOf(item.id)}</span>
            <span class="kl">{KIND_LABEL[item.kind]}</span>
            <span class="seal" data-standing={standing(model, item)}>
              {SEAL[standing(model, item)]}
            </span>
            <Badges item={item} ctx={ctx} />
          </header>
          <p class="tx">{item.text}</p>
          <p class="sub">{item.detail}</p>
          {item.rejectedReason && <p class="why">理由：{item.rejectedReason}</p>}
          {check && <ConfirmChip item={item} ctx={ctx} />}
          <footer class="cf">
            {toggle && <Task item={item} ctx={ctx} toggle={toggle} />}
            {item.speaker && (
              <span class="who">
                <Avatar name={item.speaker} />
                {item.speaker}
              </span>
            )}
            <Stamps item={item} ctx={ctx} />
            <Evidence item={item} ctx={ctx} />
          </footer>
          <CardToolbar item={item} ctx={ctx} />
          {editHint && !model.replaying && !model.selection.has(item.id) && (
            <button
              type="button"
              class="edithint"
              aria-label={`「${item.text}」を編集`}
              title="編集"
              onClick={(event) => {
                event.stopPropagation();
                store.startEdit(item.id);
              }}
            >
              {EditIcon}
            </button>
          )}
        </div>
      )}
    </article>
  );
}
