/**
 * Facilitation hints (要確認 / 進行のヒント) derived from the board and the clock. Pure and browser-safe.
 *
 * Decisions where the contract is silent:
 *  - Only visible items produce nudges (deleted items and items below a deleted ancestor never do).
 *  - "Undecided issue" = status 'diverging' or 'converging' ('deferred' was put off on purpose).
 *  - low_confidence and unanswered_concern skip items that are, or hang under, a rejected / withdrawn option
 *    (confirming them is pointless). low_confidence covers low-confidence AI links too.
 *  - unanswered_concern looks at the nearest issue above the con (its parent, or its parent option's parent).
 *  - "Older than 5 min" is measured from `createdAt` (`opts.graceSeconds`, default 300).
 *  - `since`: `activeSince` for over_time, `createdAt` for the age-based nudges (unanswered_concern and
 *    missing_owner), `updatedAt` otherwise.
 *  - Order: by kind in the order of `NudgeKind`, then by item order. `id` is `${kind}:${targetId}`.
 */
import type { BoardItem } from './types.js';
import { elapsedSeconds, isHidden } from './view.js';

export type NudgeKind =
  | 'confirm_decision' | 'low_confidence' | 'over_time' | 'looping'
  | 'unanswered_concern' | 'missing_owner' | 'missing_due' | 'reconsider';

export interface Nudge {
  /** Stable: kind + target. */
  id: string;
  kind: NudgeKind;
  targetId: string;
  since: string;
}

export interface NudgeOptions {
  /** Age in seconds after which an unanswered concern / unowned open question is reported (default 300). */
  graceSeconds?: number;
}

export const LOOPING_REVISITS = 3;
const DEFAULT_GRACE_SECONDS = 300;

type Since = 'updatedAt' | 'createdAt' | 'activeSince';

export function deriveNudges(items: BoardItem[], now: string, opts: NudgeOptions = {}): Nudge[] {
  const grace = opts.graceSeconds ?? DEFAULT_GRACE_SECONDS;
  const byId = new Map(items.map((item) => [item.id, item]));
  const visible = [...byId.values()].filter((item) => !isHidden(item, byId)).sort((a, b) => a.order - b.order);
  const answered = new Set(visible.filter((item) => item.linkType === 'answers').map((item) => item.to));
  const parentOf = (item: BoardItem): BoardItem | undefined => byId.get(item.parentId);
  const isOld = (item: BoardItem): boolean => elapsedSeconds(item.createdAt, now) > grace;
  const isUndecided = (item: BoardItem | undefined): boolean => item?.status === 'diverging' || item?.status === 'converging';
  const isDropped = (item: BoardItem | undefined): boolean => item?.status === 'rejected' || item?.status === 'withdrawn';
  /** Visible items are never in a parent cycle, so the walk ends. */
  const isMoot = (item: BoardItem | undefined): boolean => item !== undefined && (isDropped(item) || isMoot(parentOf(item)));
  const issueAbove = (item: BoardItem): BoardItem | undefined => {
    const parent = parentOf(item);
    return parent?.kind === 'option' ? parentOf(parent) : parent;
  };

  const rules: Array<[NudgeKind, Since, (item: BoardItem) => boolean]> = [
    ['confirm_decision', 'updatedAt', (item) => item.status === 'tentative'],
    ['low_confidence', 'updatedAt', (item) => item.confidence === 'low' && item.origin === 'ai' && item.kind !== 'issue' && !isMoot(item)],
    [
      'over_time',
      'activeSince',
      (item) => item.status === 'active' && item.plannedMinutes > 0 && item.activeSeconds + elapsedSeconds(item.activeSince, now) > item.plannedMinutes * 60,
    ],
    ['looping', 'updatedAt', (item) => isUndecided(item) && item.revisits >= LOOPING_REVISITS],
    ['unanswered_concern', 'createdAt', (item) => item.kind === 'con' && isUndecided(issueAbove(item)) && isOld(item) && !answered.has(item.id) && !isMoot(item)],
    ['missing_owner', 'createdAt', (item) => item.owner === '' && (item.status === 'todo' || (item.kind === 'open_question' && item.status === 'open' && isOld(item)))],
    ['missing_due', 'updatedAt', (item) => item.status === 'todo' && item.due === ''],
    ['reconsider', 'updatedAt', (item) => item.reconsider !== ''],
  ];
  return rules.flatMap(([kind, since, applies]) =>
    visible.filter(applies).map((item) => ({ id: `${kind}:${item.id}`, kind, targetId: item.id, since: item[since] })),
  );
}
