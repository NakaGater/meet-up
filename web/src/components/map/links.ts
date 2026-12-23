/** Relations between cards as the map words them, and which ones can still be added between two cards (pure). */
import type { BoardItem, LinkType } from '../../../../src/core/types.js';
import type { BoardView } from '../../../../src/core/view.js';
import { localized } from '../../i18n/lang.js';

const ORDER: readonly LinkType[] = ['opposes', 'supports', 'blocks', 'leads', 'answers'];

/** In the order offered: [type, name, what it means]. */
export const LINK_TYPES: ReadonlyArray<readonly [LinkType, string, string]> = localized((m) => ORDER.map((type) => [type, m.relation[type].name, m.relation[type].meaning] as const));

export function linkLabel(type: LinkType | ''): string {
  return LINK_TYPES.find(([candidate]) => candidate === type)?.[1] ?? '';
}

const joins = (link: BoardItem, from: string, to: string): boolean => link.from === from && link.to === to;

/**
 * The relation types that can be added from `from` to `to`: none between a card and itself or when an end is
 * not a visible card, and never a second relation of the same type (対立 has no direction).
 */
export function availableLinkTypes(view: BoardView, from: string, to: string): LinkType[] {
  const ends = [from, to].map((id) => view.byId.get(id));
  if (from === to || ends.some((end) => !end || end.kind === 'link' || end.deleted)) return [];
  return LINK_TYPES.map(([type]) => type).filter(
    (type) => !view.links.some((link) => link.linkType === type && (joins(link, from, to) || (type === 'opposes' && joins(link, to, from)))),
  );
}

/** 「A ⇄ B」 for 対立, 「A → B」 otherwise (texts of the two ends). */
export function linkSentence(view: BoardView, link: Pick<BoardItem, 'from' | 'to' | 'linkType'>): string {
  const text = (id: string): string => view.byId.get(id)?.text ?? '';
  return `${text(link.from)} ${link.linkType === 'opposes' ? '⇄' : '→'} ${text(link.to)}`;
}
