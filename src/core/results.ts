/**
 * The results of a meeting as a short, neutral list of blocks (pure; no Notion types here): what is
 * written back into the meeting's page when the meeting ends, so that decisions and actions live where
 * the meeting note lives and stay there when the board is gone.
 *
 * Layout (the words are those of the board and of its Markdown export, see view.ts; shown here in Japanese,
 * an English meeting has them in English):
 *   heading   📋 会議の結果（meet-up）            <- the marker people recognise the section by
 *   paragraph only when the AI was stopped at a usage limit: ONE line saying so, ending in the link to the
 *             plans (no link when the operator's shared pool was the cause: nothing the customer can change)
 *   paragraph how the section is maintained (then also where the board is: the section never grows by the
 *             line above, see MAX_NOTE_BLOCKS)
 *   paragraph the final summary
 *   heading   決定事項   + one bullet per tentative / decided issue ("論点 → 選んだ選択肢（仮決定）（理由：…）")
 *   heading   未決事項   + one bullet per issue that is still open or deferred, and per open question
 *   heading   アクション + one to-do per action item ("内容（担当：x、期限：y）", ticked when done)
 *   paragraph where the board is (unless it was said above)
 *
 * Decisions:
 *  - Only what the board shows counts: deleted cards and what hangs under them are left out.
 *  - A list holds at most RESULT_LIST_MAX entries, then one line saying how many more the board has; an
 *    empty list says so. Every text is one line of at most NOTE_TEXT_MAX characters, cut with `…`. So a
 *    section never has more than MAX_NOTE_BLOCKS blocks, whatever the board holds.
 *  - Board text is untrusted: it only ever becomes the `text` of a block, never a block type or a URL.
 *    The one URL of a section is the address of the plans, which the caller makes from the deployment's
 *    own configuration.
 *  - The section holds NO link to the board. The server keeps only the hash of the meeting key, so it
 *    cannot write a working link at the end of a meeting; and the one link on the page (the callout next
 *    to the meeting block) is the one that is rewritten when the key is rotated and removed with the board.
 */
import { boardText, languageOf, type Language } from './language.js';
import type { StopReason } from './plans.js';
import type { BoardItem, Meeting } from './types.js';
import { buildView, decisions, isHidden, MARKDOWN_WORDS, optionState } from './view.js';

/** A block of a note, as neutral as the board: the adapter of a workspace turns it into its own blocks. */
export type NoteBlock =
  | { type: 'heading'; level: 2 | 3; text: string }
  /** `link`: words after the text that lead to `url` (never made from board text). */
  | { type: 'paragraph'; text: string; link?: { text: string; url: string } }
  | { type: 'bullet'; text: string }
  | { type: 'todo'; text: string; checked: boolean };

/** Longest text of one block (Notion: 2,000 characters per rich text). */
export const NOTE_TEXT_MAX = 2000;
/** Most blocks of one results section (Notion: 100 children per append). */
export const MAX_NOTE_BLOCKS = 100;
/** Most entries of one list of the section; what is beyond is counted in one more line. */
export const RESULT_LIST_MAX = 30;

/** The words of the section that are its own; the rest are those of the Markdown export (view.ts). */
interface ResultsWords {
  heading: string;
  notice: string;
  noSummary: string;
  none: string;
  board: string;
  /** The notice and where the board is, as one paragraph. */
  noticeAndBoard: string;
  /** What the line of a stopped meeting says, by the cause where it is not the account's month (the usual one). */
  stopped: string;
  stoppedBy: Partial<Record<StopReason, string>>;
  plansLink: string;
  /** Added to the address of the plans: which language of the page is asked for. */
  plansQuery: string;
  more: (count: number) => string;
  /** A decision's reason, and the options still on the table, after the text of their issue. */
  reason: (why: string) => string;
  options: (options: string) => string;
}

export const RESULTS_HEADING = '📋 会議の結果（meet-up）';
export const RESULTS_NOTICE =
  'ライブ議事ボードの内容から自動で書き込まれた欄です。会議の終了後にボードを変更すると書き直されるため、この欄を直接編集しても残りません。';
export const RESULTS_NO_SUMMARY = '（サマリーはありません）';
export const RESULTS_NONE = 'なし';
export const RESULTS_BOARD = 'ボード全体は、このページの「ライブ議事ボード」のリンクから開けます（ボードが残っている間）。';
export const RESULTS_STOPPED = '今月の利用上限に達したため、AI による整理は途中で止まりました。';
export const RESULTS_PLANS_LINK = 'プランを見る';

const NOTICE_EN = 'This section was written automatically from the live meeting board. It is rewritten when the board changes after the meeting, so edits made here are not kept.';
const BOARD_EN = 'Open the whole board with the “Live meeting board” link on this page (while the board still exists).';

const WORDS: Record<Language, ResultsWords> = {
  ja: {
    heading: RESULTS_HEADING,
    notice: RESULTS_NOTICE,
    noSummary: RESULTS_NO_SUMMARY,
    none: RESULTS_NONE,
    board: RESULTS_BOARD,
    noticeAndBoard: `${RESULTS_NOTICE}${RESULTS_BOARD}`,
    stopped: RESULTS_STOPPED,
    stoppedBy: {
      meeting_time: 'この会議の AI 利用時間が無料プランの上限（60 分）に達したため、AI による整理は途中で止まりました。',
      system: '無料プラン全体の利用が上限に達していたため、AI による整理は途中で止まりました。',
    },
    plansLink: RESULTS_PLANS_LINK,
    plansQuery: '',
    more: (count) => `…ほか ${count} 件（ボードを参照）`,
    reason: (why) => `（理由：${why}）`,
    options: (options) => ` 選択肢：${options}`,
  },
  en: {
    heading: '📋 Meeting results (meet-up)',
    notice: NOTICE_EN,
    noSummary: '(No summary)',
    none: 'None',
    board: BOARD_EN,
    noticeAndBoard: `${NOTICE_EN} ${BOARD_EN}`,
    // (The stopped lines end in a space: the link to the plans follows them.)
    stopped: 'The AI stopped partway because this month’s usage limit was reached. ',
    stoppedBy: {
      meeting_time: 'The AI stopped partway because this meeting reached the free plan’s limit of 60 minutes of AI time. ',
      system: 'The AI stopped partway because the free plan as a whole had reached its usage limit. ',
    },
    plansLink: 'See plans',
    plansQuery: '&lang=en',
    more: (count) => `…and ${count} more (see the board)`,
    reason: (why) => ` (reason: ${why})`,
    options: (options) => ` Options: ${options}`,
  },
};

/** The one line of a meeting whose AI was stopped at a limit. `plansUrl` '' = no link. */
function stoppedLine(words: ResultsWords, cause: StopReason | undefined, plansUrl: string): NoteBlock {
  // (A cause that is not known, or has no words of its own, reads as the account's month.)
  const text = words.stoppedBy[cause as StopReason] ?? words.stopped;
  // The shared pool is not the customer's to change: no way forward is offered for it.
  return cause === 'system' || plansUrl === '' ? { type: 'paragraph', text } : { type: 'paragraph', text, link: { text: words.plansLink, url: plansUrl + words.plansQuery } };
}

/** One line of at most NOTE_TEXT_MAX characters; a longer one is cut (never inside a surrogate pair) and ends with `…`. */
export function noteText(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  if (line.length <= NOTE_TEXT_MAX) return line;
  const kept = line.slice(0, NOTE_TEXT_MAX - 1);
  return `${/[\uD800-\uDBFF]$/.test(kept) ? kept.slice(0, -1) : kept}…`;
}

/** A heading and its list: the first RESULT_LIST_MAX entries, then how many more there are; `なし` for none. */
function section<B extends NoteBlock>(words: ResultsWords, title: string, entries: B[]): NoteBlock[] {
  const more = entries.length - RESULT_LIST_MAX;
  return [
    { type: 'heading', level: 3, text: title },
    ...entries.slice(0, RESULT_LIST_MAX),
    ...(entries.length === 0 ? [{ type: 'paragraph' as const, text: words.none }] : []),
    ...(more > 0 ? [{ type: 'paragraph' as const, text: words.more(more) }] : []),
  ];
}

/**
 * The results section of `meeting` with the cards `items` (all stored items, tombstones included), in the
 * language of what the board says (language.ts: Japanese for a board without words).
 * `plansUrl`: where the line of a stopped meeting leads ('' = nowhere).
 */
export function resultsBlocks(meeting: Pick<Meeting, 'summary'> & Partial<Pick<Meeting, 'usageLimited' | 'usageStop'>>, items: BoardItem[], plansUrl = ''): NoteBlock[] {
  const language = languageOf(boardText(meeting.summary, items));
  const words = WORDS[language];
  const shared = MARKDOWN_WORDS[language];
  const view = buildView(items);
  const cards = [...view.byId.values()].filter((item) => !isHidden(item, view.byId)).sort((a, b) => a.order - b.order);
  const optionsOf = (issue: BoardItem): BoardItem[] => cards.filter((item) => item.kind === 'option' && item.parentId === issue.id);
  const bullet = (text: string): NoteBlock => ({ type: 'bullet', text: noteText(text) });
  const meta = (item: BoardItem): string => shared.meta(item.owner, item.due);

  const decided = decisions(view).map((issue) => {
    const chosen = optionsOf(issue).filter((option) => optionState(option, issue) === 'chosen');
    const what = chosen.map((option) => option.text).join(shared.and) || issue.detail;
    const tentative = issue.status === 'tentative' ? shared.tentative : '';
    return bullet(`${issue.text}${what && ` → ${what}`}${tentative}${issue.rationale && words.reason(issue.rationale)}`);
  });

  const open = cards.flatMap((item) => {
    if (item.kind === 'open_question') return item.status === 'open' ? [bullet(`${item.text}${meta(item)}`)] : [];
    const state = item.kind === 'issue' ? shared.state[item.status] : undefined;
    if (!state) return [];
    const options = optionsOf(item).filter((option) => option.status === 'open').map((option) => option.text);
    return [bullet(`${item.text}${state}${options.length > 0 ? words.options(options.join(' / ')) : ''}`)];
  });

  const actions = cards
    .filter((item) => item.kind === 'action_item')
    .map((item): NoteBlock => ({ type: 'todo', text: noteText(`${item.text}${meta(item)}`), checked: item.status === 'done' }));

  return [
    { type: 'heading', level: 2, text: words.heading },
    ...(meeting.usageLimited ? [stoppedLine(words, meeting.usageStop, plansUrl), { type: 'paragraph' as const, text: words.noticeAndBoard }] : [{ type: 'paragraph' as const, text: words.notice }]),
    { type: 'paragraph', text: noteText(meeting.summary) || words.noSummary },
    ...section(words, shared.section.decided, decided),
    ...section(words, shared.section.open, open),
    ...section(words, shared.section.action, actions),
    ...(meeting.usageLimited ? [] : [{ type: 'paragraph' as const, text: words.board }]),
  ];
}
