/**
 * Replay of stored board events (議論の流れ). Pure and browser-safe.
 *
 * Decisions where the contract is silent:
 *  - Events are applied in ascending `revision` whatever their order in the input; `upToRevision` is
 *    inclusive; omitted = all events.
 *  - The folded `meeting` is the merge of the events' meeting fields, with `revision` set to the revision of
 *    the last applied event (absent when no event was applied). Items are returned in board order.
 *  - `timeline` reports, per changed item: 'tentative' / 'decided' when an item reaches that status,
 *    'reverted' when it leaves tentative / decided for anything else (including being deleted), and 'topic'
 *    when a topic becomes active. A deleted item counts as having no status.
 */
import type { BoardEvent, BoardItem, BoardSnapshot } from './types.js';

export interface ReplayState {
  items: BoardItem[];
  meeting: Partial<BoardSnapshot['meeting']>;
}

export type TickKind = 'tentative' | 'decided' | 'reverted' | 'topic';

export interface TimelineTick {
  at: string;
  revision: number;
  kind: TickKind;
  /** The issue or topic concerned, and its headline at that moment. */
  itemId: string;
  text: string;
  by: string;
}

function inOrder(events: BoardEvent[]): BoardEvent[] {
  return [...events].sort((a, b) => a.revision - b.revision);
}

export function foldEvents(events: BoardEvent[], upToRevision = Infinity): ReplayState {
  const byId = new Map<string, BoardItem>();
  let meeting: ReplayState['meeting'] = {};
  for (const event of inOrder(events)) {
    if (event.revision > upToRevision) break;
    for (const item of event.items) byId.set(item.id, item);
    meeting = { ...meeting, ...event.meeting, revision: event.revision };
  }
  return { items: [...byId.values()].sort((a, b) => a.order - b.order), meeting };
}

function statusOf(item: BoardItem | undefined): string | undefined {
  return item && !item.deleted ? item.status : undefined;
}

function tickKind(was: string | undefined, is: string | undefined): TickKind | undefined {
  if (is === was) return undefined;
  if (is === 'tentative' || is === 'decided') return is;
  if (was === 'tentative' || was === 'decided') return 'reverted';
  return is === 'active' ? 'topic' : undefined;
}

export function timeline(events: BoardEvent[]): TimelineTick[] {
  const byId = new Map<string, BoardItem>();
  const ticks: TimelineTick[] = [];
  for (const event of inOrder(events)) {
    for (const item of event.items) {
      const kind = tickKind(statusOf(byId.get(item.id)), statusOf(item));
      if (kind) ticks.push({ at: event.at, revision: event.revision, kind, itemId: item.id, text: item.text, by: event.by });
      byId.set(item.id, item);
    }
  }
  return ticks;
}
