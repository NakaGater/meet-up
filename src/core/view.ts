/**
 * Shared view model over the flat item list (pure; imported by the server and the web bundle, so no
 * node: imports here).
 *
 * Decisions where the contract is silent:
 *  - Hostile / corrupt data never loops: an item whose parent chain contains a cycle is hidden; a link
 *    whose end is missing, hidden or itself a link is hidden.
 *  - A visible item whose `parentId` names nothing in the tree (unknown id, or a link) is shown as a root.
 *  - Duplicate ids: the last item wins. Children and roots are sorted by `order`.
 *  - `optionState`: 'chosen' only while the issue is tentative / decided and lists the option; otherwise
 *    the option's own status ('rejected' / 'withdrawn'), else 'open'.
 *  - `toMarkdown`: its fixed words are in the language asked for (`MARKDOWN_WORDS`; the user's text is never
 *    translated). Sections 決定事項 / 未決事項 / アクション / 前提・リスク / パーキングロット; empty sections and an
 *    empty summary are omitted; inside a section, cards without a topic come first, then one `###` block per
 *    topic that has entries. An item belongs to the topic whose subtree holds it. Resolved open questions,
 *    pro / con arguments, notes and links are not exported. Every user text is collapsed to one line and
 *    every Markdown-significant character is backslash-escaped (bare URLs, `www.` and e-mail autolinks are
 *    broken too), so content can never add structure, HTML or links.
 */
import type { Language } from './language.js';
import type { BoardItem, BoardSnapshot } from './types.js';

export interface TreeNode {
  item: BoardItem;
  children: TreeNode[];
}

export interface BoardView {
  /** Visible topics by order, each with its visible descendants. */
  topics: TreeNode[];
  /** Visible roots that are not topics (issues / cards without a topic). */
  unassigned: TreeNode[];
  /** Visible links. */
  links: BoardItem[];
  /** All items including hidden ones. */
  byId: Map<string, BoardItem>;
}

/** Whole seconds from `since` to `now` (ISO times); 0 when either is unparsable or `now` is earlier. */
export function elapsedSeconds(since: string, now: string): number {
  return Math.max(0, Math.floor((Date.parse(now) - Date.parse(since)) / 1000) || 0);
}

/** Hidden = deleted, or below a deleted ancestor; a link is also hidden when either end is not a visible card. */
export function isHidden(item: BoardItem, byId: Map<string, BoardItem>): boolean {
  const seen = new Set<string>();
  for (let current: BoardItem | undefined = item; current; current = byId.get(current.parentId)) {
    if (current.deleted || seen.has(current.id)) return true;
    seen.add(current.id);
  }
  if (item.kind !== 'link') return false;
  return [item.from, item.to].some((id) => {
    const end = byId.get(id);
    return !end || end.kind === 'link' || isHidden(end, byId);
  });
}

export function buildView(items: BoardItem[]): BoardView {
  const byId = new Map(items.map((item) => [item.id, item]));
  const visible = [...byId.values()].filter((item) => !isHidden(item, byId)).sort((a, b) => a.order - b.order);
  const nodes = new Map<string, TreeNode>();
  for (const item of visible) if (item.kind !== 'link') nodes.set(item.id, { item, children: [] });
  const roots: TreeNode[] = [];
  for (const node of nodes.values()) (nodes.get(node.item.parentId)?.children ?? roots).push(node);
  return {
    topics: roots.filter((node) => node.item.kind === 'topic'),
    unassigned: roots.filter((node) => node.item.kind !== 'topic'),
    links: visible.filter((item) => item.kind === 'link'),
    byId,
  };
}

/** Nodes of the given trees, depth first, parents before children. */
function flatten(nodes: TreeNode[]): TreeNode[] {
  return nodes.flatMap((node) => [node, ...flatten(node.children)]);
}

function isDecision(item: BoardItem): boolean {
  return item.status === 'tentative' || item.status === 'decided';
}

/** Visible issues that are tentative or decided, by order. */
export function decisions(view: BoardView): BoardItem[] {
  return flatten([...view.topics, ...view.unassigned])
    .map((node) => node.item)
    .filter(isDecision)
    .sort((a, b) => a.order - b.order);
}

export function optionState(option: BoardItem, issue: BoardItem): 'chosen' | 'rejected' | 'withdrawn' | 'open' {
  if (isDecision(issue) && issue.chosen.includes(option.id)) return 'chosen';
  return option.status === 'rejected' || option.status === 'withdrawn' ? option.status : 'open';
}

/** One line of user text with every Markdown-significant character neutralised. */
function esc(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\\`*_[\](){}<>~|&#!@=+-]|:(?=\/\/)|(?<=www)\.|(?<=\d)\./gi, '\\$&');
}

/** The fixed words of minutes written out: the Markdown export, and the results section (results.ts). */
export interface MarkdownWords {
  section: Record<'decided' | 'open' | 'action' | 'premise' | 'parking', string>;
  /** What follows the text of an issue that is still open. */
  state: Partial<Record<BoardItem['status'], string>>;
  tentative: string;
  dropped: Record<'rejected' | 'withdrawn', (text: string, reason: string) => string>;
  /** Owner and due date after a card, with only the parts that are set. */
  meta: (owner: string, due: string) => string;
  /** Between the chosen options of a decision. */
  and: string;
  /** Before the reason of a decision, and before the options still on the table. */
  reason: string;
  options: string;
  fact: string;
  risk: string;
}

const set = (parts: string[]): string[] => parts.filter(Boolean);
/** `text` followed by the reason it was dropped for, if one is written. */
const droppedJa = (label: string) => (text: string, reason: string) => `${label}「${text}」${reason && `：${reason}`}`;
const droppedEn = (label: string) => (text: string, reason: string) => `${label}: “${text}”${reason && ` (${reason})`}`;

export const MARKDOWN_WORDS: Record<Language, MarkdownWords> = {
  ja: {
    section: { decided: '決定事項', open: '未決事項', action: 'アクション', premise: '前提・リスク', parking: 'パーキングロット' },
    state: { diverging: '（発散中）', converging: '（収束中）', deferred: '（持ち越し）' },
    tentative: '（仮決定）',
    dropped: { rejected: droppedJa('不採用'), withdrawn: droppedJa('撤回') },
    meta: (owner, due) => {
      const parts = set([owner && `担当：${owner}`, due && `期限：${due}`]);
      return parts.length > 0 ? `（${parts.join('、')}）` : '';
    },
    and: '、',
    reason: '理由：',
    options: '選択肢：',
    fact: '前提：',
    risk: 'リスク：',
  },
  en: {
    section: { decided: 'Decisions', open: 'Open questions', action: 'Action items', premise: 'Facts and risks', parking: 'Parking lot' },
    state: { diverging: ' (diverging)', converging: ' (converging)', deferred: ' (deferred)' },
    tentative: ' (tentative)',
    dropped: { rejected: droppedEn('Rejected'), withdrawn: droppedEn('Withdrawn') },
    meta: (owner, due) => {
      const parts = set([owner && `owner: ${owner}`, due && `due: ${due}`]);
      return parts.length > 0 ? ` (${parts.join(', ')})` : '';
    },
    and: ', ',
    reason: 'Reason: ',
    options: 'Options: ',
    fact: 'Fact: ',
    risk: 'Risk: ',
  },
};

const meta = (item: BoardItem, words: MarkdownWords): string => words.meta(esc(item.owner), esc(item.due));

function decisionLines({ item, children }: TreeNode, words: MarkdownWords): string[] {
  if (!isDecision(item)) return [];
  const options = children.filter((child) => child.item.kind === 'option').map((child) => ({ option: child.item, state: optionState(child.item, item) }));
  const what = options.filter((o) => o.state === 'chosen').map((o) => esc(o.option.text)).join(words.and) || esc(item.detail);
  const lines = [`- **${esc(item.text)}**${what && ` → ${what}`}${item.status === 'tentative' ? words.tentative : ''}`];
  if (item.rationale) lines.push(`  - ${words.reason}${esc(item.rationale)}`);
  for (const { option, state } of options) {
    if (state === 'rejected' || state === 'withdrawn') lines.push(`  - ${words.dropped[state](esc(option.text), esc(option.rejectedReason))}`);
  }
  return lines;
}

function openLines({ item, children }: TreeNode, words: MarkdownWords): string[] {
  if (item.kind === 'open_question' && item.status === 'open') return [`- ${esc(item.text)}${meta(item, words)}`];
  const state = item.kind === 'issue' ? words.state[item.status] : undefined;
  if (!state) return [];
  const options = children.filter((child) => child.item.kind === 'option' && child.item.status === 'open').map((child) => esc(child.item.text));
  return [`- ${esc(item.text)}${state}`, ...(options.length > 0 ? [`  - ${words.options}${options.join(' / ')}`] : [])];
}

const byKind =
  (prefixes: Partial<Record<BoardItem['kind'], (item: BoardItem, words: MarkdownWords) => string>>) =>
  ({ item }: TreeNode, words: MarkdownWords): string[] => {
    const prefix = prefixes[item.kind];
    return prefix ? [`- ${prefix(item, words)}${esc(item.text)}${meta(item, words)}`] : [];
  };

const SECTIONS: ReadonlyArray<{ title: keyof MarkdownWords['section']; lines: (node: TreeNode, words: MarkdownWords) => string[] }> = [
  { title: 'decided', lines: decisionLines },
  { title: 'open', lines: openLines },
  { title: 'action', lines: byKind({ action_item: (item) => (item.status === 'done' ? '[x] ' : '[ ] ') }) },
  { title: 'premise', lines: byKind({ fact: (_item, words) => words.fact, risk: (_item, words) => words.risk }) },
  { title: 'parking', lines: byKind({ parking: () => '' }) },
];

/** Meeting minutes as Markdown (see the file comment for the layout and escaping rules). */
export function toMarkdown(meeting: BoardSnapshot['meeting'], view: BoardView, words: MarkdownWords = MARKDOWN_WORDS.ja): string {
  const blocks = [`# ${esc(meeting.title)}`, esc(meeting.summary)];
  const groups = [{ heading: '', nodes: flatten(view.unassigned) }, ...view.topics.map((topic) => ({ heading: `### ${esc(topic.item.text)}`, nodes: flatten(topic.children) }))];
  for (const section of SECTIONS) {
    const body = groups.flatMap(({ heading, nodes }) => {
      const lines = nodes.flatMap((node) => section.lines(node, words));
      return lines.length > 0 ? [heading, lines.join('\n')] : [];
    });
    if (body.length > 0) blocks.push(`## ${words.section[section.title]}`, ...body);
  }
  return `${blocks.filter(Boolean).join('\n\n')}\n`;
}
