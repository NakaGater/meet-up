import type { JSX } from 'preact';
import type { Nudge, NudgeKind } from '../../../../src/core/nudges.js';
import type { BoardItem } from '../../../../src/core/types.js';
import { KIND_LABEL, NUDGE_LABEL } from '../../labels.js';
import { decisionText } from '../../model.js';
import { clockAt } from '../../time.js';
import { ConfirmChip } from '../cards/parts.js';
import type { ViewProps } from '../ctx.js';
import { XIcon } from '../icons.js';
import { IconButton } from '../../ui/IconButton.js';
import { t } from '../../i18n/lang.js';

const ORDER = Object.keys(NUDGE_LABEL) as NudgeKind[];
/** Hints answered with the one-click check. */
const CONFIRMABLE: readonly NudgeKind[] = ['confirm_decision', 'low_confidence'];

function Entry({ nudge, ctx, ui }: ViewProps & { nudge: Nudge }): JSX.Element {
  const { model, store } = ctx;
  const item = model.view.byId.get(nudge.targetId) as BoardItem;
  return (
    <li class="pitem" data-nudge={nudge.kind}>
      <div class="pk">
        {KIND_LABEL[item.kind]}
        <span class="tm">{clockAt(model.meeting.createdAt, nudge.since)}</span>
        <IconButton label={t().panel.dismiss} title={t().panel.dismissTitle} onClick={() => store.dismissNudge(nudge.id)}>
          {XIcon}
        </IconButton>
      </div>
      <button type="button" class="pgo" title={t().common.jump} onClick={() => ui.jump(item.id)}>
        {item.text}
      </button>
      <p class="pwhy">{nudge.kind === 'confirm_decision' ? decisionText(model, item) : item.reconsider}</p>
      {CONFIRMABLE.includes(nudge.kind) && <ConfirmChip item={item} ctx={ctx} />}
    </li>
  );
}

/** Hints grouped by what they ask for; each entry jumps to its card, can be answered in place, or put away. */
export function NudgeList({ nudges, ctx, ui }: ViewProps & { nudges: Nudge[] }): JSX.Element {
  return (
    <>
      {ORDER.map((kind) => ({ kind, list: nudges.filter((nudge) => nudge.kind === kind) }))
        .filter((group) => group.list.length > 0)
        .map((group) => (
          <section key={group.kind} aria-label={NUDGE_LABEL[group.kind]}>
            <h4>
              {NUDGE_LABEL[group.kind]}
              <span>{group.list.length}</span>
            </h4>
            <ul>
              {group.list.map((nudge) => (
                <Entry key={nudge.id} nudge={nudge} ctx={ctx} ui={ui} />
              ))}
            </ul>
          </section>
        ))}
    </>
  );
}
