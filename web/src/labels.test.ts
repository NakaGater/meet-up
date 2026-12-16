import { describe, expect, it } from 'vitest';
import { DONE_TOGGLE, FIELD_LABEL, KIND_LABEL, NUDGE_LABEL, OPTION_MODE_LABEL, PANEL_LABEL, STAMP_LABEL, STATUS_LABELS, statusLabel, THEME_LABEL, TICK_LABEL, VIEW_HINT, VIEW_LABEL } from './labels.js';

describe('labels', () => {
  it('names every kind of card', () => {
    expect(KIND_LABEL).toEqual({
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
    });
  });

  it('names the statuses per kind', () => {
    expect(STATUS_LABELS).toEqual({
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
    });
    expect(statusLabel('topic', 'done')).toBe('済');
    expect(statusLabel('action_item', 'done')).toBe('完了');
    expect(statusLabel('issue', 'done')).toBe('');
    expect(statusLabel('fact', '')).toBe('');
  });

  it('names option modes, fields, stamps and hints', () => {
    expect(OPTION_MODE_LABEL).toEqual({ xor: '排反・どれか 1 つ', any: '両立可・組み合わせられる' });
    expect(FIELD_LABEL).toEqual({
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
    });
    expect(STAMP_LABEL).toEqual({ like: '同意', question: '質問', warn: '懸念' });
    expect(NUDGE_LABEL).toEqual({
      confirm_decision: '決定の確認',
      low_confidence: '聞き取りに自信がない項目',
      over_time: '予定時間を超過',
      looping: '堂々巡りの気配',
      unanswered_concern: '答えられていない懸念',
      missing_owner: '担当が決まっていません',
      missing_due: '期限が決まっていません',
      reconsider: '再検討の提案',
    });
  });

  it('names views, themes, panels and timeline marks', () => {
    expect(VIEW_LABEL).toEqual({ map: 'マップ', focus: 'フォーカス', outline: 'アウトライン' });
    expect(VIEW_HINT).toEqual({ map: 'マップ：議論の全体像（M）', focus: 'フォーカス：いま決めること（F）', outline: 'アウトライン：決定と宿題の一覧（O）' });
    expect(THEME_LABEL).toEqual({ system: 'システムに合わせる', light: 'ライト', dark: 'ダーク' });
    expect(PANEL_LABEL).toEqual({ inbox: '要確認', transcript: '文字起こし', catchup: 'ここまでの要点' });
    expect(TICK_LABEL).toEqual({ tentative: '仮決定', decided: '決定', reverted: '撤回', topic: '議題' });
  });
  it('knows which kinds have a done checkbox', () => {
    expect(DONE_TOGGLE).toEqual({ action_item: ['todo', 'done', '完了'], open_question: ['open', 'resolved', '解決済み'] });
  });
});
