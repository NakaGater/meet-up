/**
 * The account screen's pure rules: which links may be shown, what a refusal says in words, what the screen
 * shows after an answer. No browser, no network.
 */
import type { Result } from './client.js';

/** Only addresses at the Notion web app are rendered as links; anything else the API says is shown as text. */
const NOTION_URL = /^https:\/\/www\.notion\.so\/[^\s<>"'\\]*$/;

/** `url` when it is a plain address at https://www.notion.so/, else undefined. */
export function notionHref(url: unknown): string | undefined {
  return typeof url === 'string' && NOTION_URL.test(url) ? url : undefined;
}

/** The word a person types to delete the account (a fixed word, so that a stray click cannot do it). */
export const DELETE_WORD = '削除';

/** Typed with the spaces around it that a keyboard or an input method may add. */
export function isDeleteWord(typed: string): boolean {
  return typed.trim() === DELETE_WORD;
}

/** The number of pages an account may watch (the server's limit; the server decides, this is for the words). */
export const PAGE_LIMIT = 20;

/** Where signing in begins: a fixed path of this site. */
export const SIGN_IN_PATH = '/oauth/notion/start';

/** What the person asked for, as far as the words of a failure are concerned. */
export type Action = 'load' | 'add' | 'remove' | 'meetings' | 'signOut' | 'disconnect' | 'deleteAccount';

const TRY_LATER = 'しばらくしてから、もう一度お試しください。';

const BY_ACTION: Record<Action, string> = {
  load: '読み込めませんでした。',
  add: 'ページを登録できませんでした。',
  remove: '登録を外せませんでした。',
  meetings: '会議の一覧を読み込めませんでした。',
  signOut: 'サインアウトできませんでした。',
  disconnect: 'Notion との接続を外せませんでした。',
  deleteAccount: 'アカウントを削除できませんでした。',
};

/**
 * The words for a refusal. `status` is the HTTP status (0: no usable answer, e.g. no connection) and `code`
 * the `error` the server named, which tells the two 409 apart. A 401 is not worded here: it ends the session
 * on the screen (`viewAfter`).
 */
export function failureText(action: Action, status: number, code?: string): string {
  if (action === 'add') {
    if (status === 400) return 'Notion のページの URL かページ ID を入力してください。';
    if (status === 404) {
      return 'このページは、いまの Notion 接続では読み取れませんでした。Notion でそのページを開き、「共有」から meet-up の接続を招待してから、もう一度お試しください。';
    }
    if (status === 409) {
      return code === 'full'
        ? `登録できるページは ${PAGE_LIMIT} 件までです。使わないページの登録を外してから、もう一度お試しください。`
        : 'このページは登録できません。';
    }
  }
  if (action === 'remove' && status === 404) return 'このページはすでに登録されていません。';
  if (status === 503) return `${BY_ACTION[action]}Notion かサーバーが混み合っています。${TRY_LATER}`;
  if (status === 429) return `${BY_ACTION[action]}操作が続いたため受け付けられませんでした。${TRY_LATER}`;
  if (status === 0) return `${BY_ACTION[action]}通信状況を確認して、もう一度お試しください。`;
  return `${BY_ACTION[action]}${TRY_LATER}`;
}

export interface Me {
  name: string;
  plan: string;
  notionConnected: boolean;
}

/** What the whole screen shows. */
export type View =
  | { kind: 'loading' }
  /** Not signed in; `notice` says why or what just happened (session over, account deleted, signed out). */
  | { kind: 'out'; notice?: string | undefined }
  /** The API answers 404: the feature is off in this deployment. */
  | { kind: 'off' }
  | { kind: 'failed'; text: string }
  | { kind: 'in'; me: Me };

/** The screen once `GET /api/me` answered. */
export function viewAfterMe(result: Result<Me>): View {
  if (result.ok) return { kind: 'in', me: result.data };
  if (result.status === 401) return { kind: 'out' };
  if (result.status === 404) return { kind: 'off' };
  return { kind: 'failed', text: failureText('load', result.status, result.code) };
}

/** What a 401 on any other request says: the session is over, and the screen goes back to the signed-out view. */
export const SESSION_OVER_NOTICE = 'サインインの有効期限が切れました。もう一度サインインしてください。';

/** The plan as a person reads it. */
export function planLabel(plan: string): string {
  return plan === 'free' ? '無料プラン' : plan;
}

/** The state of a meeting as a person reads it. */
export function stateLabel(state: string): string {
  if (state === 'live') return '進行中';
  if (state === 'ended') return '終了';
  return state;
}
