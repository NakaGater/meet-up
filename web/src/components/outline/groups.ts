/** How the outline groups what hangs under a topic (pure). */
import type { ItemKind } from '../../../../src/core/types.js';
import type { BoardView, TreeNode } from '../../../../src/core/view.js';
import { visibleCards } from '../../model.js';
import { t } from '../../i18n/lang.js';

type SectionKey = 'decided' | 'issue' | 'open' | 'action' | 'premise' | 'parking' | 'note';

/** Sections in reading order: what was decided first, then what is still moving, then the take-aways. */
const ORDER: ReadonlyArray<readonly [SectionKey, string]> = [
  ['decided', 'decision'],
  ['issue', 'issue'],
  ['open', 'open_question'],
  ['action', 'action_item'],
  ['premise', 'fact'],
  ['parking', 'parking'],
  ['note', 'note'],
];
/** The sections, each with its heading in the page's language. */
export const SECTIONS: ReadonlyArray<{ key: SectionKey; label: string; tone: string }> = ORDER.map(([key, tone]) => ({
  key,
  get label() {
    return t().outline.section[key];
  },
  tone,
}));

const SECTION_OF: Record<ItemKind, SectionKey> = {
  issue: 'issue',
  open_question: 'open',
  action_item: 'action',
  fact: 'premise',
  risk: 'premise',
  parking: 'parking',
  note: 'note',
  option: 'note',
  pro: 'note',
  con: 'note',
  topic: 'note',
  link: 'note',
};

const DECIDED: readonly string[] = ['decided', 'tentative'];

export function sectionOf(node: TreeNode): SectionKey {
  return node.item.kind === 'issue' && DECIDED.includes(node.item.status) ? 'decided' : SECTION_OF[node.item.kind];
}

export interface Section {
  key: SectionKey;
  label: string;
  tone: string;
  nodes: TreeNode[];
}

/** The non-empty sections of a topic's (or the topic-less) children. */
export function group(children: TreeNode[]): Section[] {
  return SECTIONS.map((section) => ({ ...section, nodes: children.filter((node) => sectionOf(node) === section.key) })).filter((section) => section.nodes.length > 0);
}

export interface Tally {
  decided: number;
  tentative: number;
  /** Issues still moving plus unresolved open questions. */
  open: number;
  /** Actions not done yet. */
  actions: number;
}

const MOVING: readonly string[] = ['diverging', 'converging', 'deferred'];

export function tally(view: BoardView): Tally {
  const cards = visibleCards(view);
  const count = (kind: ItemKind, statuses: readonly string[]): number => cards.filter((item) => item.kind === kind && statuses.includes(item.status)).length;
  return {
    decided: count('issue', ['decided']),
    tentative: count('issue', ['tentative']),
    open: count('issue', MOVING) + count('open_question', ['open']),
    actions: count('action_item', ['todo']),
  };
}
