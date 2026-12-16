/**
 * The board as the views read it: one derived, read-only object per state (pure). Every view — map, focus,
 * outline, inbox — renders from the same `BoardModel`, so the same card shows the same words everywhere.
 */
import { deriveNudges, type Nudge } from '../../src/core/nudges.js';
import type { BoardItem, BoardSnapshot } from '../../src/core/types.js';
import { buildView, optionState, type BoardView, type TreeNode } from '../../src/core/view.js';
import { isReplay, replayEvent, shownBoard, type AppState, type Peer } from './state.js';

export interface BoardModel {
  meeting: BoardSnapshot['meeting'];
  /** All items of the shown board, tombstones included. */
  items: BoardItem[];
  view: BoardView;
  /** True while a past revision is shown: nothing can be edited. */
  replaying: boolean;
  /** The moment the shown board belongs to (ISO): the wall clock when live, the time of the replayed event otherwise. */
  now: string;
  /** This user's display name. */
  me: string;
  selection: ReadonlySet<string>;
  /** Card whose inline editor is open ('' none). */
  editing: string;
  /** The other participants (name, canvas cursor, selected card). */
  peers: Peer[];
  /** Open facilitation hints, minus the ones this user dismissed. */
  nudges: Nudge[];
  /** Cons nobody has answered yet (ids). */
  unanswered: ReadonlySet<string>;
  /** 1-based number of a topic or issue (0 when unknown): 「議題 2」「論点 3」. */
  numberOf(id: string): number;
  /** Letter of an option within its issue: A, B, C … ('' when unknown). */
  letterOf(id: string): string;
  /** The visible node of a card with its children, if any. */
  node(id: string): TreeNode | undefined;
}

const views = new WeakMap<BoardItem[], BoardView>();

/** `buildView`, computed once per item list. */
export function viewOf(items: BoardItem[]): BoardView {
  let view = views.get(items);
  if (!view) {
    view = buildView(items);
    views.set(items, view);
  }
  return view;
}

function flatten(nodes: TreeNode[]): TreeNode[] {
  return nodes.flatMap((node) => [node, ...flatten(node.children)]);
}

/** Every visible card (no links), topics first to last, each followed by what hangs below it. */
export function visibleCards(view: BoardView): BoardItem[] {
  return flatten([...view.topics, ...view.unassigned]).map((node) => node.item);
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** A, B … Z, then 27, 28 … */
export function optionLetter(index: number): string {
  return ALPHABET.charAt(index) || String(index + 1);
}

export function buildModel(state: AppState, wallClock: string): BoardModel | undefined {
  const board = shownBoard(state);
  if (!board) return undefined;
  const view = viewOf(board.items);
  const replaying = isReplay(state);
  const now = replaying ? (replayEvent(state)?.at ?? board.meeting.createdAt) : wallClock;
  const nodes = new Map(flatten([...view.topics, ...view.unassigned]).map((node) => [node.item.id, node]));
  const numbers = new Map<string, number>();
  view.topics.forEach((topic, index) => numbers.set(topic.item.id, index + 1));
  [...nodes.values()]
    .filter((node) => node.item.kind === 'issue')
    .sort((a, b) => a.item.order - b.item.order)
    .forEach((node, index) => numbers.set(node.item.id, index + 1));
  const letters = new Map<string, string>();
  for (const node of nodes.values()) {
    node.children.filter((child) => child.item.kind === 'option').forEach((child, index) => letters.set(child.item.id, optionLetter(index)));
  }
  const all = deriveNudges(board.items, now);
  return {
    meeting: board.meeting,
    items: board.items,
    view,
    replaying,
    now,
    me: state.name,
    selection: new Set(state.selection),
    editing: state.editing,
    peers: state.peers,
    nudges: all.filter((nudge) => !state.dismissed.includes(nudge.id)),
    unanswered: new Set(all.filter((nudge) => nudge.kind === 'unanswered_concern').map((nudge) => nudge.targetId)),
    numberOf: (id) => numbers.get(id) ?? 0,
    letterOf: (id) => letters.get(id) ?? '',
    node: (id) => nodes.get(id),
  };
}

/** How an option stands in its issue ('open' when it has no issue above it). */
export function standing(model: BoardModel, option: BoardItem): 'chosen' | 'tentative' | 'rejected' | 'withdrawn' | 'open' {
  const issue = model.view.byId.get(option.parentId);
  if (!issue) return 'open';
  const state = optionState(option, issue);
  return state === 'chosen' && issue.status === 'tentative' ? 'tentative' : state;
}

/** What was decided on an issue, in words: the chosen options, or the issue's own detail when it has none. */
export function decisionText(model: BoardModel, issue: BoardItem): string {
  const chosen = (model.node(issue.id)?.children ?? []).filter((child) => issue.chosen.includes(child.item.id)).map((child) => child.item.text);
  return chosen.join('、') || issue.detail;
}

/** A stable hue (0–359) for a participant's avatar, derived from the name. */
export function hueOf(name: string): number {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + (char.codePointAt(0) as number)) % 360;
  return hash;
}

/** First character of a name (by code point), or '?' when unknown. */
export function initialOf(name: string): string {
  return [...name.trim()][0] ?? '?';
}
