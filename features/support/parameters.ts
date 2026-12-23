/**
 * Parameter types of the step vocabulary: what a person says on the page. Cards are named by their kind word
 * and their text; the cards of the scripted demo meeting (src/local/demo-script.ts) also have short names, so
 * that a feature reads "選択肢カード「A案」" instead of quoting the whole sentence of the demo line.
 *
 * `thing` names a part of the page the way a person points at it ("論点「リリース時期の問い」の「決定の確認」の枠",
 * "「保存」ボタン"), and `screen` is a person's whole screen or such a part of it; the steps ("が表示される",
 * "を押す", "に「…」と表示される") are written once for all of them.
 */
import { defineParameterType } from '@cucumber/cucumber';
import { DEMO_SCRIPT } from '../../src/local/demo-script.js';
import { KIND_LABEL } from '../../web/src/labels.js';
import type { BoardItem, BoardSnapshot } from '../../src/core/types.js';
import { LINE, VIEW_LABEL, card, cardText, escapeRe, issueBlock, issueFrame, topicBlock, type ViewName } from './app.js';
import type { Locator, Page } from './harness.js';
import type { MeetUpWorld } from './world.js';

/** Short names of the cards of the demo meeting -> the demo line they come from. */
export const DEMO_CARDS: Record<string, number> = {
  リリース時期の問い: LINE.issue1,
  A案: LINE.optionA,
  B案: LINE.optionB,
  A案の利点: LINE.proA,
  A案の懸念: LINE.conA,
  売上データの事実: LINE.fact,
  返金対応のリスク: LINE.risk,
  テスト増員のアクション: LINE.action1,
  告知手段の問い: LINE.issue2,
  メール案の懸念: LINE.conMail,
  メール案: 18,
  予算上限の未決: LINE.open2,
  受付時間の問い: 32,
};

/** The text of a card: a demo card's short name stands for the text of its line; anything else is the text itself. */
export const resolveText = (name: string): string => {
  const line = DEMO_CARDS[name];
  return line === undefined ? (name === 'デモ会議' ? DEMO_SCRIPT.title : name) : cardText(line);
};

/** 「…」 : the text of a card, a heading or a button as the page shows it (or the short name of a demo card). */
defineParameterType({ name: 'text', regexp: /「([^」]*)」/, transformer: (inner: string) => resolveText(inner), useForSnippets: false });

/** The three views of the board. */
defineParameterType({
  name: 'view',
  regexp: /マップ|フォーカス|アウトライン/,
  transformer: (word: string | null) => Object.entries(VIEW_LABEL).find(([, label]) => label === word)?.[0] as ViewName | undefined, // null: a regexp step whose view group did not match
  useForSnippets: false,
});

/** The kind word of a card (the beginning of its accessible name 「種類：本文」). */
defineParameterType({
  name: 'kind',
  regexp: /選択肢|賛成の根拠|懸念・反対|前提・事実|リスク|アクション|未決|メモ|パーキングロット/,
  transformer: (word: string) => word,
  useForSnippets: false,
});

/** Where the add form of a card opens: the selection bar of the map, or the focus view. */
defineParameterType({ name: 'place', regexp: /選択バー|フォーカス表示/, transformer: (word: string) => word, useForSnippets: false });

/** The title of the demo meeting (the demo meeting is called 「デモ会議」 in a feature). */
export const DEMO_TITLE = DEMO_SCRIPT.title;

/**
 * A participant: a name as it is typed into the name form, or between 『』 when it holds spaces or markup
 * (the hostile display name of a security scenario).
 */
defineParameterType({
  name: 'person',
  regexp: /『([^』]+)』|([^\s「」『』]+?)/,
  transformer: (quoted: string | undefined, plain: string | undefined) => (quoted ?? plain) as string,
  useForSnippets: false,
});

/** The kind word of a card, or 論点 (an issue is a card of the map too). */
const KINDS = '選択肢|賛成の根拠|懸念・反対|前提・事実|リスク|アクション|未決|メモ|パーキングロット';
const name = '「([^」]*)」';

/** Where a `thing` is looked for: the page, or a part of it that an earlier `の` named. */
export type Root = Page | Locator;
/** What the step knows when it finds a thing: the person's page and what earlier steps remembered. */
export interface Where {
  world: MeetUpWorld;
  person: string;
}
/** A part of the page, as a person points at it. `item` names a card, issue or topic of the board (for the stored board). */
export interface Thing {
  at(root: Root, where: Where): Locator;
  /** The accessible name the focus shows when it is on this thing. */
  focusLabel?: string;
  /** The kind and text of the board item this thing stands for. */
  item?: { kind: string; text: string };
}

const SHAPES: Array<{ pattern: string; build(captured: string[]): Thing }> = [
  { pattern: `(${KINDS})カード${name}と(${KINDS})カード${name}をつなぐ${name}の線`, build: ([, a, , b, type]) => ({ at: (root) => root.getByRole('button', { name: `${type}：${resolveText(a as string)} ⇄ ${resolveText(b as string)}`, exact: true }) }) },
  { pattern: `(${KINDS})カード${name}`, build: ([kind, text]) => ({ at: (root) => card(root as Page, kind as string, resolveText(text as string)), focusLabel: `${kind}：${resolveText(text as string)}`, item: { kind: kind as string, text: resolveText(text as string) } }) },
  { pattern: `カード${name}`, build: ([text]) => ({ at: (root) => root.getByRole('article', { name: new RegExp(`：${escapeRe(resolveText(text as string))}$`) }), item: { kind: '', text: resolveText(text as string) } }) },
  { pattern: `注記`, build: () => ({ at: (root) => root.getByRole('note') }) },
  { pattern: `論点の枠${name}`, build: ([text]) => ({ at: (root) => issueFrame(root as Page, resolveText(text as string)) }) },
  { pattern: `論点の編集欄`, build: () => ({ at: (root) => (root as Page).getByRole('form', { name: '論点を編集' }) }) },
  { pattern: `論点${name}`, build: ([text]) => ({ at: (root) => issueBlock(root as Page, resolveText(text as string)), item: { kind: '論点', text: resolveText(text as string) } }) },
  { pattern: `議題${name}`, build: ([text]) => ({ at: (root) => topicBlock(root as Page, resolveText(text as string)), item: { kind: '議題', text: resolveText(text as string) } }) },
  { pattern: `副見出し${name}`, build: ([text]) => ({ at: (root) => root.getByRole('heading', { level: 2, name: resolveText(text as string) }) }) },
  { pattern: `会議名${name}`, build: ([text]) => ({ at: (root) => root.getByRole('banner').getByRole('heading', { name: resolveText(text as string), level: 1 }) }) },
  { pattern: `見出し${name}`, build: ([text]) => ({ at: (root) => root.getByRole('heading', { name: resolveText(text as string), exact: true }) }) },
  { pattern: `警告${name}`, build: ([text]) => ({ at: (root) => root.getByRole('alert').filter({ hasText: text as string }) }) },
  { pattern: `ダイアログ${name}`, build: ([text]) => ({ at: (root) => root.getByRole('dialog', { name: text as string }) }) },
  { pattern: `タブパネル${name}`, build: ([text]) => ({ at: (root) => root.getByRole('tabpanel', { name: text as string }) }) },
  { pattern: `(${KINDS})の編集欄`, build: ([kind]) => ({ at: (root) => root.getByRole('form', { name: `${kind}を編集` }) }) },
  { pattern: `(${KINDS})のカード`, build: ([kind]) => ({ at: (root) => root.getByRole('article', { name: new RegExp(`^${kind}：`) }) }) },
  { pattern: `議題の枠`, build: () => ({ at: (root) => root.getByRole('group', { name: /^議題/ }) }) },
  { pattern: `ヘッダー`, build: () => ({ at: (root) => root.getByRole('banner') }) },
  { pattern: `${name}ボタン`, build: ([text]) => ({ at: (root) => root.getByRole('button', { name: resolveText(text as string), exact: true }), focusLabel: text as string }) },
  { pattern: `${name}を含むボタン`, build: ([text]) => ({ at: (root) => root.getByRole('button', { name: new RegExp(escapeRe(resolveText(text as string))) }).first() }) },
  { pattern: `${name}で終わるボタン`, build: ([text]) => ({ at: (root) => root.getByRole('button', { name: new RegExp(`${escapeRe(text as string)}$`) }) }) },
  { pattern: `${name}リンク`, build: ([text]) => ({ at: (root) => root.getByRole('link', { name: text as string }) }) },
  { pattern: `${name}メニュー項目`, build: ([text]) => ({ at: (root) => root.getByRole('menuitem', { name: text as string }).or(root.getByRole('menuitemradio', { name: text as string })) }) },
  { pattern: `${name}チェック`, build: ([text]) => ({ at: (root) => root.getByRole('checkbox', { name: text as string }) }) },
  { pattern: `${name}スライダー`, build: ([text]) => ({ at: (root) => root.getByRole('slider', { name: new RegExp(`^${escapeRe(text as string)}`) }) }) },
  { pattern: `項目`, build: () => ({ at: (root) => root.getByRole('listitem') }) },
  { pattern: `セクション`, build: () => ({ at: (root) => root.getByRole('region') }) },
  { pattern: `${name}タブ`, build: ([text]) => ({ at: (root) => root.getByRole('tab', { name: text as string }) }) },
  { pattern: `${name}欄`, build: ([text]) => ({ at: (root) => root.getByLabel(text as string) }) },
  { pattern: `${name}の枠`, build: ([text]) => ({ at: (root) => root.getByLabel(text as string, { exact: true }) }) },
];

/** A `thing` is one shape, or several joined by の ("ダイアログ「共有」の「危険な操作」の枠の「完全に削除する」ボタン"): each narrows the one before. */
const ANY_SHAPE = SHAPES.map((shape) => shape.pattern.replace(/\((?!\?)/g, '(?:')).join('|');
const THING = `(?:${ANY_SHAPE})(?:の(?:${ANY_SHAPE}))*`;

export function parseThing(source: string): Thing {
  const parts: Thing[] = [];
  let rest = source;
  while (rest !== '') {
    const found = SHAPES.map((shape) => ({ shape, match: new RegExp(`^(?:${shape.pattern})`).exec(rest) })).find((candidate) => candidate.match);
    if (!found?.match) throw new Error(`not a thing of the page: ${source}`);
    const captured = new RegExp(`^(?:${found.shape.pattern})`).exec(rest) as RegExpExecArray;
    parts.push(found.shape.build(captured.slice(1)));
    rest = rest.slice(captured[0].length).replace(/^の/, '');
  }
  const last = parts.at(-1) as Thing;
  return { ...last, at: (root, where) => parts.reduce<Root>((scope, part) => part.at(scope, where), root) as Locator };
}

defineParameterType({ name: 'thing', regexp: new RegExp(THING), transformer: (source: string) => parseThing(source), useForSnippets: false });

/** A person's whole screen, or one thing on it ("画面", "画面の論点「…」"). */
defineParameterType({
  name: 'screen',
  regexp: new RegExp(`画面(?:の(?:${THING}))?`),
  transformer: (source: string): Thing => (source === '画面' ? { at: (root) => root as Locator } : parseThing(source.slice('画面の'.length))),
  useForSnippets: false,
});

/** 「n行目」 or 「n行目からm行目」 of the demo meeting, as [from, to]. */
defineParameterType({
  name: 'lines',
  regexp: /\d+行目(?:から\d+行目)?/,
  transformer: (source: string): [number, number] => {
    const [from, to] = source.match(/\d+/g)!.map(Number) as [number, number | undefined];
    return [from, to ?? from];
  },
  useForSnippets: false,
});

/**
 * What the server keeps of a card or an issue, said the way a person would say it. `read` gives the stored value as a
 * word of the feature; `expect` turns the word of the feature into what is stored (when they differ).
 */
export interface Attribute {
  read(board: BoardSnapshot, item: BoardItem): string;
  expect?(word: string): string;
}

/** The words of an issue's state in a feature, and what is stored. */
export const STATUS: Record<string, BoardItem['status']> = { 収束中: 'converging', 仮決定: 'tentative', 決定済み: 'decided', 持ち越し: 'deferred', 不採用: 'rejected', 完了: 'done' };
const textOf = (board: BoardSnapshot, id: string): string => board.items.find((item) => item.id === id)?.text ?? '';

export const ATTRIBUTES: Record<string, Attribute> = {
  状態: { read: (_board, item) => item.status, expect: (word) => STATUS[word] ?? word },
  種類: { read: (_board, item) => KIND_LABEL[item.kind] },
  理由: { read: (_board, item) => item.rejectedReason },
  確定者: { read: (_board, item) => item.confirmedBy },
  選ばれた案: { read: (board, item) => item.chosen.map((id) => textOf(board, id)).join('、') },
  差し戻された根拠の数: { read: (_board, item) => String(item.rejectedEvidence.length) },
  再検討の提案: { read: (_board, item) => item.reconsider },
  位置: { read: (_board, item) => (item.pos === null ? '自動配置' : '固定') },
  結びつき先: { read: (board, item) => textOf(board, item.parentId) },
  確かさ: { read: (_board, item) => (item.confidence === 'high' ? '確か' : '要確認') },
  作成者: { read: (_board, item) => (item.origin === 'human' ? '人' : 'AI') },
  状態の固定: { read: (_board, item) => (item.lockedFields.includes('status') ? '固定' : '解除') },
};

/** What the server keeps of the meeting as a whole. */
export const MEETING_ATTRIBUTES: Record<string, (board: BoardSnapshot) => string> = {
  状態: (board) => ({ live: '進行中', ended: '終了済み' })[board.meeting.status] ?? board.meeting.status,
  タイトル: (board) => board.meeting.title,
  要約: (board) => board.meeting.summary,
  次に決めること: (board) => board.meeting.nextUp,
  要約の固定: (board) => (board.meeting.summaryLocked ? '固定' : 'AIに任せる'),
  AIの状態: (board) => (board.meeting.aiPaused === 'plan' ? '無料プランの上限で停止' : '動作中'),
  終了時刻: (board) => (board.meeting.endedAt === '' ? '記録なし' : '記録あり'),
  履歴の消去: (board) => (board.meeting.historyClearedAt === '' ? 'まだ' : '済み'),
};

defineParameterType({ name: 'attribute', regexp: new RegExp(Object.keys(ATTRIBUTES).sort((a, b) => b.length - a.length).join('|')), transformer: (word: string) => ({ word, ...(ATTRIBUTES[word] as Attribute) }), useForSnippets: false });
defineParameterType({ name: 'meetingAttribute', regexp: new RegExp(Object.keys(MEETING_ATTRIBUTES).sort((a, b) => b.length - a.length).join('|')), transformer: (word: string) => ({ word, read: MEETING_ATTRIBUTES[word] as (board: BoardSnapshot) => string }), useForSnippets: false });

/** What the AI is waited for after lines are said: a card of the demo meeting appears, a decision is made. */
defineParameterType({
  name: 'digestion',
  regexp: /\d+行目のカードがボードに出る|いずれかの論点が仮決定になる|二つの論点が仮決定になる|\d+行目のカードがボードに出て、論点「[^」]*」に再検討の提案が書かれる/,
  transformer: (source: string): ((board: BoardSnapshot) => boolean) => {
    const line = Number(/^\d+/.exec(source)?.[0]);
    const shown = (board: BoardSnapshot) => board.items.some((item) => !item.deleted && item.text === cardText(line));
    const question = /論点「([^」]*)」/.exec(source)?.[1];
    if (question) return (board) => shown(board) && board.items.some((item) => !item.deleted && item.text === resolveText(question) && item.reconsider !== '');
    if (source.startsWith('いずれか')) return (board) => board.items.some((item) => !item.deleted && item.kind === 'issue' && (item.status === 'tentative' || item.status === 'decided'));
    if (source.startsWith('二つ')) return (board) => board.items.filter((item) => !item.deleted && item.kind === 'issue' && item.status === 'tentative').length === 2;
    return shown;
  },
  useForSnippets: false,
});
