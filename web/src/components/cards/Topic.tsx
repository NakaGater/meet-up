/** Header of a topic (議題): number, title, state, time used against the time-box. */
import type { JSX } from 'preact';
import { useNow } from '../../hooks.js';
import { statusLabel } from '../../labels.js';
import { formatClock, isOverTime, topicSeconds } from '../../time.js';
import { ClockIcon } from '../icons.js';
import { EditForm } from './EditForm.js';
import { CardToolbar, type ItemProps } from './parts.js';
import { t } from '../../i18n/lang.js';

/** `7:40 / 予定 8 分`, ticking while the topic is active; marked when over the time-box. */
export function TopicTime({ item, ctx }: ItemProps): JSX.Element {
  const wall = useNow(ctx.clock, 1000);
  const now = ctx.model.replaying ? ctx.model.now : wall;
  return (
    <span class="ttime" data-over={isOverTime(item, now)}>
      {ClockIcon}
      {formatClock(topicSeconds(item, now))}
      {item.plannedMinutes > 0 && t().topic.planned(item.plannedMinutes)}
      <span class="sr">{isOverTime(item, now) ? t().topic.over : ''}</span>
    </span>
  );
}

export interface TopicHeaderProps extends ItemProps {
  onSelect?: (event: MouseEvent) => void;
}

export function TopicHeader({ item, ctx, onSelect }: TopicHeaderProps): JSX.Element {
  const { model, store } = ctx;
  const select = (): void => store.select([item.id]);
  if (model.editing === item.id) {
    return (
      <header class="th" data-id={item.id}>
        <EditForm item={item} ctx={ctx} />
      </header>
    );
  }
  return (
    <header
      class="th"
      role="group"
      aria-label={t().topic.header(item.text)}
      data-id={item.id}
      data-selected={model.selection.has(item.id)}
      tabIndex={0}
      onClick={onSelect ?? select}
      onDblClick={() => store.startEdit(item.id)}
      onKeyDown={(event) => event.key === 'Enter' && select()}
    >
      <span class="tn">{model.numberOf(item.id)}</span>
      <h2 class="tti">{item.text}</h2>
      <span class="tst" data-status={item.status}>
        {statusLabel('topic', item.status)}
      </span>
      <TopicTime item={item} ctx={ctx} />
      <CardToolbar item={item} ctx={ctx} />
    </header>
  );
}
