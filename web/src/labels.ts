/** Words shown for the domain vocabulary (one place, shared by every view). */
import type { NudgeKind } from '../../src/core/nudges.js';
import type { EditableField, ItemKind, ItemStatus, Stamp } from '../../src/core/types.js';

export const KIND_LABEL: Record<ItemKind, string> = {
  topic: '議題',
  issue: '論点',
  option: '選択肢',
  pro: '賛成の根拠',
  con: '懸念・反対',
  fact: '前提・事実',
  risk: 'リスク',
  open_question: '未決',
  action_item: 'アクション',
  parking: 'パーキングロット',
  note: 'メモ',
  link: '関係',
};

/** Status vocabulary per kind, in the order offered when editing. Kinds without a status have none. */
export const STATUS_LABELS: Record<ItemKind, Partial<Record<ItemStatus, string>>> = {
  topic: { pending: 'これから', active: '議論中', done: '済' },
  issue: { diverging: '発散中', converging: '収束中', tentative: '仮決定', decided: '決定', deferred: '持ち越し' },
  option: { open: '検討中', rejected: '不採用', withdrawn: '撤回' },
  open_question: { open: '未決', resolved: '解決済み' },
  action_item: { todo: '未完了', done: '完了' },
  pro: {},
  con: {},
  fact: {},
  risk: {},
  parking: {},
  note: {},
  link: {},
};

export function statusLabel(kind: ItemKind, status: ItemStatus): string {
  return STATUS_LABELS[kind][status] ?? '';
}

export const OPTION_MODE_LABEL = { xor: '排反・どれか 1 つ', any: '両立可・組み合わせられる' } as const;

export const FIELD_LABEL: Record<EditableField, string> = {
  text: '内容',
  detail: '補足',
  status: '状態',
  owner: '担当',
  due: '期限',
  parentId: '親',
  optionMode: '選択肢の関係',
  axis: '対立軸',
  chosen: '決定した選択肢',
  rationale: '決定の理由',
  rejectedReason: '不採用・撤回の理由',
  speaker: '発言者',
  plannedMinutes: '予定時間（分）',
};

export const STAMP_LABEL: Record<Stamp, string> = { like: '同意', question: '質問', warn: '懸念' };

export const NUDGE_LABEL: Record<NudgeKind, string> = {
  confirm_decision: '決定の確認',
  low_confidence: '聞き取りに自信がない項目',
  over_time: '予定時間を超過',
  looping: '堂々巡りの気配',
  unanswered_concern: '答えられていない懸念',
  missing_owner: '担当が決まっていません',
  missing_due: '期限が決まっていません',
  reconsider: '再検討の提案',
};

export const VIEW_LABEL = { map: 'マップ', focus: 'フォーカス', outline: 'アウトライン' } as const;
export const VIEW_HINT = { map: 'マップ：議論の全体像（M）', focus: 'フォーカス：いま決めること（F）', outline: 'アウトライン：決定と宿題の一覧（O）' } as const;
export const THEME_LABEL = { system: 'システムに合わせる', light: 'ライト', dark: 'ダーク' } as const;
export const PANEL_LABEL = { inbox: '要確認', transcript: '文字起こし', catchup: 'ここまでの要点' } as const;
export const TICK_LABEL = { tentative: '仮決定', decided: '決定', reverted: '撤回', topic: '議題' } as const;

/** The status a "done" checkbox switches between, for the kinds that have one: [open, closed, checkbox label]. */
export const DONE_TOGGLE: Partial<Record<ItemKind, readonly [ItemStatus, ItemStatus, string]>> = {
  action_item: ['todo', 'done', '完了'],
  open_question: ['open', 'resolved', '解決済み'],
};
