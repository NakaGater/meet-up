/**
 * "ここまでの要点": what a late joiner needs to catch up on, derived purely from the current board (no
 * history, no transcript). Hidden (deleted) cards never appear.
 */
import { isHidden } from '../../../../src/core/view.js';
import type { BoardItem, BoardSnapshot } from '../../../../src/core/types.js';
import { viewOf, visibleCards } from '../../model.js';
import { t } from '../../i18n/lang.js';

export interface DigestEntry {
  id: string;
  text: string;
  /** What was decided (chosen options, or the decision written on the issue); the owner/due line for an action. */
  note: string;
}

export interface Digest {
  summary: string;
  /** The topic under discussion now ('' = none). */
  topic: string;
  /** What should be decided next, as the AI put it ('' = nothing). */
  nextUp: string;
  decided: DigestEntry[];
  tentative: DigestEntry[];
  questions: DigestEntry[];
  actions: DigestEntry[];
}

/** The chosen options' words, or — for a decision without options — the issue's own detail. */
function decisionNote(issue: BoardItem, byId: Map<string, BoardItem>): string {
  const chosen = issue.chosen
    .map((id) => byId.get(id))
    .filter((option): option is BoardItem => option !== undefined && option.kind === 'option' && !isHidden(option, byId))
    .map((option) => option.text);
  return t().list(chosen) || issue.detail;
}

/** 「担当：x ・ 期限：y」 with only the parts that are set. */
function who(item: BoardItem): string {
  return [item.owner && t().catchup.owner(item.owner), item.due && t().catchup.due(item.due)].filter((part): part is string => part !== '').join(t().catchup.separator);
}

/** Of several topics marked active, the one that became active last (ties: the later on the board). */
function currentTopic(items: BoardItem[]): string {
  const active = items.filter((item) => item.kind === 'topic' && item.status === 'active');
  active.sort((a, b) => a.activeSince.localeCompare(b.activeSince));
  return active.at(-1)?.text ?? '';
}

export function digest(meeting: Pick<BoardSnapshot['meeting'], 'summary' | 'nextUp'>, items: BoardItem[]): Digest {
  const view = viewOf(items);
  const cards = visibleCards(view);
  const entry = (item: BoardItem, note: string): DigestEntry => ({ id: item.id, text: item.text, note });
  const decisions = (status: 'decided' | 'tentative'): DigestEntry[] =>
    cards.filter((item) => item.kind === 'issue' && item.status === status).map((item) => entry(item, decisionNote(item, view.byId)));
  return {
    summary: meeting.summary,
    topic: currentTopic(cards),
    nextUp: meeting.nextUp,
    decided: decisions('decided'),
    tentative: decisions('tentative'),
    questions: cards.filter((item) => item.kind === 'open_question' && item.status === 'open').map((item) => entry(item, who(item))),
    actions: cards.filter((item) => item.kind === 'action_item' && item.status !== 'done').map((item) => entry(item, who(item))),
  };
}

/** True when there is nothing to catch up on yet. */
export function isEmpty(value: Digest): boolean {
  return [value.summary, value.topic, value.nextUp].every((text) => text === '') && [value.decided, value.tentative, value.questions, value.actions].every((list) => list.length === 0);
}
