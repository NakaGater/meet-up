/**
 * The meeting the landing page's demo plays (fictional): what is said, and what the AI makes of it, as the
 * operations the real AI answers with (`AiResult`). Lines are `s1`, `s2` … and cards `i1`, `i2` … in the order
 * they appear, as the server numbers them. The story: a topic, a question with two exclusive options, a reason
 * for and a concern against, a fact, an open question, the AI's tentative decision, a person confirming it, an
 * action with an owner and a due date; then a second question that ends on a tentative decision nobody has
 * confirmed, which is left to the visitor.
 */
import type { AiResult } from '../../../src/core/types.js';

export interface DemoStep {
  /** Pause before the step, in ms. */
  wait: number;
  /** The meeting's clock at the step, in seconds from its start. */
  at: number;
  /** What the step shows, in words (shown under the controls); '' keeps what was there. */
  caption: string;
  say?: { speaker: string; text: string };
  ai?: AiResult;
  /** A participant confirms the card (the tentative decision of an issue). */
  confirm?: { editor: string; id: string };
  /** A participant selects a card ('' = none). */
  presence?: { name: string; selection: string };
  /** The card the step is about: brought into view while the story plays. */
  show?: string;
}

// Stryker disable all: demo content (data); what it turns into on the board is pinned by script.test.ts
export const DEMO_TITLE = '定期購入 リリース判定';
/** The name the visitor edits under. */
export const DEMO_VISITOR = 'あなた';

const LINE = 1500;
const THINK = 1100;

export const DEMO_SCRIPT: DemoStep[] = [
  { wait: 700, at: 4, caption: '会議が始まりました。Notion が文字起こしを書いていきます。', say: { speaker: '佐藤', text: 'では始めます。まず、リリース時期を決めましょう。' } },
  { wait: THINK, at: 9, caption: 'AI が議題を立てました。', ai: { ops: [{ op: 'add', kind: 'topic', text: 'リリース時期', status: 'active', evidence: ['s1'] }] } },
  { wait: LINE, at: 31, caption: '', say: { speaker: '佐藤', text: '11月に全店で一斉に出すか、5店舗で試してから広げるか、どちらにしますか？' } },
  {
    wait: THINK,
    at: 38,
    caption: '問いは「論点」に、案は「選択肢」になります。',
    ai: {
      nextUp: '定期購入をいつリリースするか',
      ops: [
        { op: 'add', kind: 'issue', parentId: 'i1', text: '定期購入をいつリリースするか', optionMode: 'xor', evidence: ['s2'] },
        { op: 'add', kind: 'option', parentId: 'i2', text: '11月24日に全店で一斉リリース', speaker: '佐藤', evidence: ['s2'] },
        { op: 'add', kind: 'option', parentId: 'i2', text: '5店舗で試してから段階リリース', speaker: '佐藤', evidence: ['s2'] },
      ],
    },
  },
  { wait: LINE, at: 74, caption: '', say: { speaker: '鈴木', text: '一斉リリースなら、年末商戦に間に合います。' } },
  { wait: 500, at: 96, caption: '', say: { speaker: '田中', text: 'ただ、決済の結合テストが終わらない懸念があります。' } },
  {
    wait: THINK,
    at: 103,
    caption: '賛成の根拠と懸念が、選択肢ごとに並びます。',
    show: 'i6',
    ai: {
      ops: [
        { op: 'add', kind: 'pro', parentId: 'i3', text: '年末商戦に間に合う', speaker: '鈴木', evidence: ['s3'] },
        { op: 'add', kind: 'con', parentId: 'i3', text: '決済の結合テストが終わらない', speaker: '田中', evidence: ['s4'] },
      ],
    },
  },
  { wait: LINE, at: 141, caption: '', say: { speaker: '田中', text: '段階リリースなら、不具合の影響を5店舗に抑えられます。' } },
  { wait: 500, at: 163, caption: '', say: { speaker: '高橋', text: 'ただ、どの5店舗にするかは、まだ決まっていません。' } },
  {
    wait: THINK,
    at: 170,
    caption: '決まっていないことは「未決」として残ります。',
    show: 'i8',
    ai: {
      ops: [
        { op: 'add', kind: 'pro', parentId: 'i4', text: '不具合の影響を5店舗に抑えられる', speaker: '田中', evidence: ['s5'] },
        { op: 'add', kind: 'open_question', parentId: 'i2', text: 'どの5店舗で試すか', speaker: '高橋', evidence: ['s6'] },
      ],
    },
  },
  { wait: LINE, at: 214, caption: '', say: { speaker: '佐藤', text: 'では、段階リリースでいきましょう。品質を優先します。' } },
  {
    wait: THINK,
    at: 221,
    caption: 'AI は「仮決定」として提案するだけです。決定にできるのは人だけです。',
    show: 'i2',
    ai: { nextUp: '', ops: [{ op: 'update', id: 'i2', fields: { status: 'tentative', chosen: 'i4', rationale: '品質を優先する' }, evidence: ['s7'] }] },
    presence: { name: '佐藤', selection: 'i2' },
  },
  { wait: 2600, at: 236, caption: '佐藤さんが「確定」を押しました。仮決定が、決定になりました。', confirm: { editor: '佐藤', id: 'i2' }, presence: { name: '佐藤', selection: '' } },
  { wait: 1900, at: 252, caption: '', say: { speaker: '田中', text: '5店舗の選定は私が持ちます。今週金曜までに出します。' } },
  {
    wait: THINK,
    at: 259,
    caption: 'アクションには、担当と期限が付きます。',
    show: 'i9',
    ai: { ops: [{ op: 'add', kind: 'action_item', parentId: 'i2', text: '試す5店舗を選ぶ', owner: '田中', due: '今週金曜', evidence: ['s8'] }] },
  },
  { wait: LINE, at: 298, caption: '', say: { speaker: '佐藤', text: '次の議題は、告知です。メールとアプリ通知、どうしますか？' } },
  {
    wait: THINK,
    at: 305,
    caption: '次の議題に移りました。ボードは会議についていきます。',
    show: 'i11',
    ai: {
      nextUp: '告知をどの手段で行うか',
      ops: [
        { op: 'update', id: 'i1', fields: { status: 'done' } },
        { op: 'add', kind: 'topic', text: '告知', status: 'active', evidence: ['s9'] },
        { op: 'add', kind: 'issue', parentId: 'i10', text: '告知をどの手段で行うか', optionMode: 'any', evidence: ['s9'] },
        { op: 'add', kind: 'option', parentId: 'i11', text: '既存会員へメールで一斉配信', evidence: ['s9'] },
        { op: 'add', kind: 'option', parentId: 'i11', text: 'アプリ通知で初回割引を知らせる', evidence: ['s9'] },
      ],
    },
  },
  { wait: LINE, at: 341, caption: '', say: { speaker: '山本', text: 'アプリ通知は開封率が高いです。両方でいきましょう。' } },
  {
    wait: THINK,
    at: 348,
    caption: 'この仮決定は、まだ誰も確定していません。「確定」を押してみてください。',
    show: 'i11',
    ai: {
      nextUp: '',
      ops: [
        { op: 'add', kind: 'pro', parentId: 'i13', text: '開封率が高い', speaker: '山本', evidence: ['s10'] },
        { op: 'update', id: 'i11', fields: { status: 'tentative', chosen: 'i12,i13', rationale: 'メールとアプリ通知を組み合わせる' }, evidence: ['s10'] },
      ],
    },
  },
];
