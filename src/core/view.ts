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
 *  - `toMarkdown`: sections 決定事項 / 未決事項 / アクション / 前提・リスク / パーキングロット; empty sections and an
 *    empty summary are omitted; inside a section, cards without a topic come first, then one `###` block per
 *    topic that has entries. An item belongs to the topic whose subtree holds it. Resolved open questions,
 *    pro / con arguments, notes and links are not exported. Every user text is collapsed to one line and
 *    every Markdown-significant character is backslash-escaped (bare URLs, `www.` and e-mail autolinks are
 *    broken too), so content can never add structure, HTML or links.
 */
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
  const ms = Date.parse(now) - Date.parse(since);
  return ms > 0 ? Math.floor(ms / 1000) : 0;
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

const ISSUE_STATE: Partial<Record<BoardItem['status'], string>> = { diverging: '発散中', converging: '収束中', deferred: '持ち越し' };
const DROPPED = { rejected: '不採用', withdrawn: '撤回' } as const;

/** 「（担当：x、期限：y）」 with only the parts that are set. */
function meta(item: BoardItem): string {
  const parts = [item.owner && `担当：${esc(item.owner)}`, item.due && `期限：${esc(item.due)}`].filter(Boolean);
  return parts.length > 0 ? `（${parts.join('、')}）` : '';
}

function decisionLines({ item, children }: TreeNode): string[] {
  if (!isDecision(item)) return [];
  const options = children.filter((child) => child.item.kind === 'option').map((child) => ({ option: child.item, state: optionState(child.item, item) }));
  const what = options.filter((o) => o.state === 'chosen').map((o) => esc(o.option.text)).join('、') || esc(item.detail);
  const lines = [`- **${esc(item.text)}**${what && ` → ${what}`}${item.status === 'tentative' ? '（仮決定）' : ''}`];
  if (item.rationale) lines.push(`  - 理由：${esc(item.rationale)}`);
  for (const { option, state } of options) {
    if (state === 'rejected' || state === 'withdrawn') {
      lines.push(`  - ${DROPPED[state]}「${esc(option.text)}」${option.rejectedReason && `：${esc(option.rejectedReason)}`}`);
    }
  }
  return lines;
}

function openLines({ item, children }: TreeNode): string[] {
  if (item.kind === 'open_question' && item.status === 'open') return [`- ${esc(item.text)}${meta(item)}`];
  const state = item.kind === 'issue' ? ISSUE_STATE[item.status] : undefined;
  if (!state) return [];
  const options = children.filter((child) => child.item.kind === 'option' && child.item.status === 'open').map((child) => esc(child.item.text));
  return [`- ${esc(item.text)}（${state}）`, ...(options.length > 0 ? [`  - 選択肢：${options.join(' / ')}`] : [])];
}

const byKind =
  (prefixes: Partial<Record<BoardItem['kind'], (item: BoardItem) => string>>) =>
  ({ item }: TreeNode): string[] => {
    const prefix = prefixes[item.kind];
    return prefix ? [`- ${prefix(item)}${esc(item.text)}${meta(item)}`] : [];
  };

const SECTIONS: ReadonlyArray<{ title: string; lines: (node: TreeNode) => string[] }> = [
  { title: '決定事項', lines: decisionLines },
  { title: '未決事項', lines: openLines },
  { title: 'アクション', lines: byKind({ action_item: (item) => (item.status === 'done' ? '[x] ' : '[ ] ') }) },
  { title: '前提・リスク', lines: byKind({ fact: () => '前提：', risk: () => 'リスク：' }) },
  { title: 'パーキングロット', lines: byKind({ parking: () => '' }) },
];

/** Meeting minutes as Markdown (see the file comment for the layout and escaping rules). */
export function toMarkdown(meeting: BoardSnapshot['meeting'], view: BoardView): string {
  const blocks = [`# ${esc(meeting.title)}`, esc(meeting.summary)];
  const groups = [{ heading: '', nodes: flatten(view.unassigned) }, ...view.topics.map((topic) => ({ heading: `### ${esc(topic.item.text)}`, nodes: flatten(topic.children) }))];
  for (const section of SECTIONS) {
    const body = groups.flatMap(({ heading, nodes }) => {
      const lines = nodes.flatMap(section.lines);
      return lines.length > 0 ? [heading, lines.join('\n')] : [];
    });
    if (body.length > 0) blocks.push(`## ${section.title}`, ...body);
  }
  return `${blocks.filter(Boolean).join('\n\n')}\n`;
}
