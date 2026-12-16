/** What the focus view shows (pure): the issue under discussion, its topic, and the hints that concern it. */
import type { Nudge } from '../../../../src/core/nudges.js';
import type { BoardItem } from '../../../../src/core/types.js';
import { visibleCards, type BoardModel } from '../../model.js';

/** The topic being discussed (the last one marked active). */
export function activeTopic(model: BoardModel): BoardItem | undefined {
  return model.view.topics.findLast((topic) => topic.item.status === 'active')?.item;
}

/** The card itself and everything above it, nearest first. */
export function lineage(model: BoardModel, id: string): BoardItem[] {
  const chain: BoardItem[] = [];
  for (let current = model.node(id)?.item; current; current = model.node(current.parentId)?.item) chain.push(current);
  return chain;
}

export function topicOf(model: BoardModel, id: string): BoardItem | undefined {
  return lineage(model, id).find((item) => item.kind === 'topic');
}

const UNDECIDED: readonly string[] = ['diverging', 'converging', 'tentative'];

/**
 * The issue under discussion: the most recently updated undecided issue of the active topic; when there is
 * none, of the whole board; when everything is decided, the most recently updated issue.
 */
export function liveIssue(model: BoardModel): BoardItem | undefined {
  const issues = visibleCards(model.view).filter((item) => item.kind === 'issue');
  const undecided = issues.filter((item) => UNDECIDED.includes(item.status));
  const topic = activeTopic(model);
  const here = undecided.filter((item) => topicOf(model, item.id) === topic);
  const pool = [here, undecided, issues].find((list) => list.length > 0) ?? issues;
  return pool.reduce<BoardItem | undefined>((latest, item) => (latest && latest.updatedAt > item.updatedAt ? latest : item), undefined);
}

/** The pinned issue while it exists, else the issue under discussion. */
export function focusIssue(model: BoardModel, pin: string): BoardItem | undefined {
  const pinned = model.node(pin)?.item;
  return pinned?.kind === 'issue' ? pinned : liveIssue(model);
}

/** The hints about `scope` or anything below it (all hints when there is no scope). */
export function nudgesWithin(model: BoardModel, scope: BoardItem | undefined): Nudge[] {
  return model.nudges.filter((nudge) => !scope || lineage(model, nudge.targetId).includes(scope));
}
