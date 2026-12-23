/** Words shown for the domain vocabulary (one place, shared by every view), in the page's language. */
import type { ItemKind, ItemStatus } from '../../src/core/types.js';
import { localized } from './i18n/lang.js';

export const KIND_LABEL = localized((m) => m.kind);

/** Status vocabulary per kind, in the order offered when editing. Kinds without a status have none. */
export const STATUS_LABELS = localized((m) => m.status);

export function statusLabel(kind: ItemKind, status: ItemStatus): string {
  return STATUS_LABELS[kind][status] ?? '';
}

export const OPTION_MODE_LABEL = localized((m) => m.optionMode);
export const FIELD_LABEL = localized((m) => m.field);
export const STAMP_LABEL = localized((m) => m.stamp);
export const NUDGE_LABEL = localized((m) => m.nudge);
export const VIEW_LABEL = localized((m) => m.view);
export const VIEW_HINT = localized((m) => m.viewHint);
export const THEME_LABEL = localized((m) => m.theme);
export const PANEL_LABEL = localized((m) => m.panelName);
export const TICK_LABEL = localized((m) => m.tick);

/** The status a "done" checkbox switches between, for the kinds that have one: [open, closed, checkbox label]. */
export const DONE_TOGGLE: Partial<Record<ItemKind, readonly [ItemStatus, ItemStatus, string]>> = localized((m) => ({
  action_item: ['todo', 'done', m.doneToggle.action_item] as const,
  open_question: ['open', 'resolved', m.doneToggle.open_question] as const,
}));
