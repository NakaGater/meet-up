/**
 * Parameter types of the step vocabulary: what a person says on the page. Cards are named by their kind word
 * and their text; the cards of the scripted demo meeting (src/local/demo-script.ts) also have short names, so
 * that a feature reads "選択肢カード「A案」" instead of quoting the whole sentence of the demo line.
 */
import { defineParameterType } from '@cucumber/cucumber';
import { DEMO_SCRIPT } from '../../src/local/demo-script.js';
import { LINE, VIEW_LABEL, cardText, type ViewName } from '../../e2e/world.js';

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
  return line === undefined ? name : cardText(line);
};

/** 「…」 : the text of a card, a heading or a button as the page shows it (or the short name of a demo card). */
defineParameterType({ name: 'text', regexp: /「([^」]*)」/, transformer: (inner: string) => resolveText(inner), useForSnippets: false });

/** The three views of the board. */
defineParameterType({
  name: 'view',
  regexp: /マップ|フォーカス|アウトライン/,
  transformer: (word: string): ViewName => (Object.entries(VIEW_LABEL).find(([, label]) => label === word)?.[0] ?? 'map') as ViewName,
  useForSnippets: false,
});

/** The kind word of a card (the beginning of its accessible name 「種類：本文」). */
defineParameterType({
  name: 'kind',
  regexp: /選択肢|賛成の根拠|懸念・反対|前提・事実|リスク|アクション|未決|メモ|パーキングロット/,
  transformer: (word: string) => word,
  useForSnippets: false,
});

/** The title of the demo meeting. */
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
