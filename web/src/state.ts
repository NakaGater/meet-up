import type { BoardItem, BoardPatch, BoardSnapshot, ItemKind } from '../../src/core/types.js';

export const KINDS: ItemKind[] = ['topic', 'decision', 'open_question', 'action_item'];

export const KIND_LABEL: Record<ItemKind, string> = {
  topic: '進捗',
  decision: '決定事項',
  open_question: '未決事項',
  action_item: 'アクションアイテム',
};

/** Status vocabulary per kind, in display order. */
export const STATUS_LABELS: Record<ItemKind, Record<string, string>> = {
  topic: { pending: '未着手', active: '議論中', done: '完了' },
  decision: { decided: '決定' },
  open_question: { open: '未決', resolved: '解決済み' },
  action_item: { todo: '未完了', done: '完了' },
};

export const ORIGIN_LABEL: Record<BoardItem['origin'], string> = { ai: 'AI作成', human: '手動追加' };

export function statusLabel(kind: ItemKind, status: string): string {
  return STATUS_LABELS[kind][status] ?? status;
}

/** `label: value`, or nothing when there is no value. */
export function labeled(label: string, value: string): string {
  return value ? `${label}: ${value}` : '';
}

/** A freshly fetched snapshot replaces local state unless it is older than what we already have. */
export function applySnapshot(prev: BoardSnapshot | undefined, next: BoardSnapshot): BoardSnapshot {
  return prev && next.meeting.revision < prev.meeting.revision ? prev : next;
}

/** Upserts one item by id; an older version never replaces a newer one. */
export function mergeItem(state: BoardSnapshot, item: BoardItem): BoardSnapshot {
  const existing = state.items.find((i) => i.id === item.id);
  if (!existing) return { ...state, items: [...state.items, item] };
  if (item.version < existing.version) return state;
  return { ...state, items: state.items.map((i) => (i === existing ? item : i)) };
}

/**
 * Applies a pushed patch. Stale patches (revision <= local) leave the state untouched (same reference).
 * `gap` tells the caller that revisions were skipped and a snapshot must be re-fetched.
 */
export function applyPatch(state: BoardSnapshot, patch: BoardPatch): { state: BoardSnapshot; gap: boolean } {
  const local = state.meeting.revision;
  if (patch.revision <= local) return { state, gap: false };
  const merged = patch.items.reduce(mergeItem, state);
  return {
    state: { ...merged, meeting: { ...state.meeting, ...patch.meeting, revision: patch.revision } },
    gap: patch.revision > local + 1,
  };
}

/** Live (non-deleted) items of one kind in board order. */
export function itemsOfKind(state: BoardSnapshot, kind: ItemKind): BoardItem[] {
  return state.items.filter((i) => i.kind === kind && !i.deleted).sort((a, b) => a.order - b.order);
}

/** Deleted items (tombstones) of every kind in board order; they can be restored. */
export function deletedItems(state: BoardSnapshot): BoardItem[] {
  return state.items.filter((i) => i.deleted).sort((a, b) => a.order - b.order);
}

export function progress(state: BoardSnapshot): { done: number; total: number } {
  const topics = itemsOfKind(state, 'topic');
  return { done: topics.filter((t) => t.status === 'done').length, total: topics.length };
}

/** Name of the live topic an item is attached to ('' when none). */
export function topicName(state: BoardSnapshot, topicId: string): string {
  return itemsOfKind(state, 'topic').find((t) => t.id === topicId)?.text ?? '';
}

const CLOSED = ['done', 'resolved'];

function markdownLine(state: BoardSnapshot, item: BoardItem): string {
  const box = item.kind === 'decision' ? '' : CLOSED.includes(item.status) ? '[x] ' : '[ ] ';
  const meta = [
    item.kind === 'topic' ? statusLabel(item.kind, item.status) : labeled('トピック', topicName(state, item.topicId)),
    labeled('担当', item.owner),
    labeled('期限', item.due),
  ]
    .filter((part) => part)
    .join(' / ');
  return `- ${box}${item.text}${meta && `（${meta}）`}${item.detail && `\n  ${item.detail}`}`;
}

/** The whole board as a Markdown document. */
export function toMarkdown(state: BoardSnapshot): string {
  const { done, total } = progress(state);
  const section = (kind: ItemKind, suffix: string): string[] => {
    const lines = itemsOfKind(state, kind).map((item) => markdownLine(state, item));
    return [`## ${KIND_LABEL[kind]}${suffix}`, lines.join('\n') || '（なし）', ''];
  };
  return [
    `# ${state.meeting.title}`,
    '',
    '## 全体サマリー',
    state.meeting.summary || '（なし）',
    '',
    ...KINDS.flatMap((kind) => section(kind, kind === 'topic' ? `（${done}/${total} 完了）` : '')),
  ].join('\n');
}
