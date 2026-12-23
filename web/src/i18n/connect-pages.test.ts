// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The pages the sign-in ends on have no script, so they cannot tell the language of the reader: each says everything in both.
const read = (name: string): Document => new DOMParser().parseFromString(readFileSync(`web/${name}`, 'utf8'), 'text/html');
const texts = (nodes: Iterable<Element>): string[] => [...nodes].map((node) => (node.textContent ?? '').trim());
/** The words of the page, in the order they are read: the Japanese ones, and the English ones after them. */
function inBoth(page: Document): { ja: string[]; en: string[] } {
  const all = [...page.querySelectorAll('main h1, main h2, main p')];
  const english = all.findIndex((node) => node.closest('[lang="en"]'));
  expect(all.slice(english).every((node) => node.closest('[lang="en"]'))).toBe(true);
  return { ja: texts(all.slice(0, english)), en: texts(all.slice(english)) };
}

describe('the page a sign-in that worked ends on', () => {
  const page = read('connected.html');

  it('says everything in Japanese, then in English, without a script', () => {
    expect([page.documentElement.lang, page.querySelectorAll('script').length]).toEqual(['ja', 0]);
    expect(inBoth(page)).toEqual({
      ja: ['接続できました', 'Notion のワークスペースを {{name}} に接続しました。このタブは閉じて構いません。', 'アカウント画面を開く', '共有したページで AI ミーティングノートの録音を始めると、そのページに{{boardName}}へのリンクが書き込まれます。'],
      en: ['Connected', 'Your Notion workspace is now connected to {{name}}. You can close this tab.', 'Open the account page', 'When you start recording AI meeting notes on a page you shared, a link to its meeting board is written into that page.'],
    });
  });

  it('leads to the account page from both', () => {
    expect([...page.querySelectorAll('a')].map((link) => [link.textContent, link.getAttribute('href')])).toEqual([['アカウント画面を開く', '/account.html'], ['Open the account page', '/account.html']]);
  });
});

describe('the page a sign-in that failed ends on', () => {
  const page = read('connect-failed.html');

  it('says everything in Japanese, then in English, without a script', () => {
    expect([page.documentElement.lang, page.querySelectorAll('script').length]).toEqual(['ja', 0]);
    expect(inBoth(page)).toEqual({
      ja: [
        '接続できませんでした',
        'Notion のワークスペースを接続できませんでした。何も変更されていません。',
        '現在、新規登録を一時的に停止しています。明日以降にもう一度お試しください。すでにアカウントをお持ちの方は、これまでどおりサインインできます。',
        'サインインの途中で、アカウントのメンバーから外されました。アカウントの所有者に確認してください。',
        '接続の開始から 10 分以上たった場合や、別のブラウザーで続きを開いた場合は、最初からやり直してください。繰り返し失敗するときは、運用者に知らせてください。',
      ],
      en: [
        'Not connected',
        'Your Notion workspace could not be connected. Nothing was changed.',
        'New sign-ups are paused for now. Please try again tomorrow or later. If you already have an account, you can sign in as usual.',
        'You were removed from the account’s members while you were signing in. Check with the owner of the account.',
        'If more than 10 minutes passed since you started connecting, or you went on in a different browser, start again from the beginning. If it keeps failing, tell the operator.',
      ],
    });
  });
});
