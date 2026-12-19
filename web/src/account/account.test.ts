import { describe, expect, it } from 'vitest';
import { DELETE_WORD, PAGE_LIMIT, SESSION_OVER_NOTICE, failureText, isDeleteWord, notionHref, planLabel, stateLabel, viewAfterMe } from './account.js';
import type { Action } from './account.js';

describe('notionHref', () => {
  it('lets through an address at the Notion web app', () => {
    expect(notionHref('https://www.notion.so/0123456789abcdef0123456789abcdef')).toBe('https://www.notion.so/0123456789abcdef0123456789abcdef');
    expect(notionHref('https://www.notion.so/Weekly-0123?pvs=4&x=1#h')).toBe('https://www.notion.so/Weekly-0123?pvs=4&x=1#h');
  });
  it.each([
    ['another host', 'https://evil.example/https://www.notion.so/x'],
    ['a look-alike host', 'https://www.notion.so.evil.example/x'],
    ['the host with credentials', 'https://www.notion.so@evil.example/x'],
    ['http', 'http://www.notion.so/x'],
    ['a script address', 'javascript:alert(1)'],
    ['a data address', 'data:text/html,<b>x</b>'],
    ['a relative path', '/x'],
    ['no path', 'https://www.notion.so'],
    ['another notion host', 'https://notion.so/x'],
    ['a backslash', 'https://www.notion.so/\\@evil.example'],
    ['a space', 'https://www.notion.so/x y'],
    ['a line break', 'https://www.notion.so/x\nevil'],
    ['an angle bracket', 'https://www.notion.so/x<b>'],
    ['a double quote', 'https://www.notion.so/x"'],
    ['a single quote', "https://www.notion.so/x'"],
    ['text before it', 'see https://www.notion.so/x'],
    ['nothing', ''],
  ])('refuses %s', (_name, url) => {
    expect(notionHref(url)).toBeUndefined();
  });
  it('refuses what is not a string', () => {
    for (const value of [undefined, null, 7, {}, ['https://www.notion.so/x']]) expect(notionHref(value)).toBeUndefined();
  });
});

describe('the word that deletes the account', () => {
  it('is accepted alone or with spaces around it, and nothing else is', () => {
    expect(DELETE_WORD).toBe('削除');
    expect(isDeleteWord('削除')).toBe(true);
    expect(isDeleteWord('  削除\n')).toBe(true);
    for (const typed of ['', '削', '削除する', '削 除', '削除削除', 'delete']) expect(isDeleteWord(typed)).toBe(false);
  });
});

describe('what a refusal says', () => {
  const all: Action[] = ['load', 'add', 'remove', 'meetings', 'signOut', 'disconnect', 'deleteAccount'];
  it('names the problem of each way of failing to add a page', () => {
    expect(failureText('add', 400)).toBe('Notion のページの URL かページ ID を入力してください。');
    expect(failureText('add', 404)).toContain('共有');
    expect(failureText('add', 404)).toContain('読み取れませんでした');
    expect(failureText('add', 409, 'conflict')).toBe('このページは登録できません。');
    expect(failureText('add', 409)).toBe('このページは登録できません。');
    expect(failureText('add', 409, 'full')).toContain(`${PAGE_LIMIT} 件`);
    expect(failureText('add', 503)).toContain('もう一度');
  });
  it('tells a page that is gone when removing it, and only then', () => {
    expect(failureText('remove', 404)).toBe('このページはすでに登録されていません。');
    for (const action of ['load', 'meetings', 'signOut', 'disconnect', 'deleteAccount'] as const) expect(failureText(action, 404)).not.toContain('登録されていません');
  });
  it('says what failed in the words of the action', () => {
    expect(failureText('load', 500)).toBe('読み込めませんでした。しばらくしてから、もう一度お試しください。');
    expect(failureText('add', 500)).toBe('ページを登録できませんでした。しばらくしてから、もう一度お試しください。');
    expect(failureText('remove', 500)).toBe('登録を外せませんでした。しばらくしてから、もう一度お試しください。');
    expect(failureText('meetings', 500)).toBe('会議の一覧を読み込めませんでした。しばらくしてから、もう一度お試しください。');
    expect(failureText('signOut', 500)).toBe('サインアウトできませんでした。しばらくしてから、もう一度お試しください。');
    expect(failureText('disconnect', 500)).toBe('Notion との接続を外せませんでした。しばらくしてから、もう一度お試しください。');
    expect(failureText('deleteAccount', 500)).toBe('アカウントを削除できませんでした。しばらくしてから、もう一度お試しください。');
    expect(failureText('add', 429)).toContain('ページを登録できませんでした。操作が続いた');
    expect(failureText('add', 503)).toContain('ページを登録できませんでした。Notion か');
  });
  it('words busy, rate limit and no answer for every action, and says what failed', () => {
    for (const action of all) {
      expect(failureText(action, 503)).toContain('混み合って');
      expect(failureText(action, 429)).toContain('操作が続いた');
      expect(failureText(action, 0)).toContain('通信状況');
      expect(failureText(action, 500)).toContain('しばらくしてから');
      expect(failureText(action, 500)).not.toContain('通信状況');
    }
    expect(new Set(all.map((action) => failureText(action, 500))).size).toBe(all.length);
  });
  it('does not give the add-specific words to other actions', () => {
    expect(failureText('remove', 400)).not.toContain('URL');
    expect(failureText('remove', 409)).not.toContain('登録できません');
    expect(failureText('meetings', 404)).not.toContain('共有');
    expect(failureText('add', 404)).not.toBe(failureText('remove', 404));
  });
});

describe('what the screen shows after /api/me', () => {
  const me = { name: '田中', plan: 'free', notionConnected: true };
  it('is the account when signed in', () => {
    expect(viewAfterMe({ ok: true, data: me })).toEqual({ kind: 'in', me });
  });
  it('is the signed-out view for 401 and the "not available" view for 404', () => {
    expect(viewAfterMe({ ok: false, status: 401 })).toEqual({ kind: 'out' });
    expect(viewAfterMe({ ok: false, status: 404 })).toEqual({ kind: 'off' });
  });
  it('is a failure with words for anything else', () => {
    expect(viewAfterMe({ ok: false, status: 500 })).toEqual({ kind: 'failed', text: failureText('load', 500) });
    expect(viewAfterMe({ ok: false, status: 0 })).toEqual({ kind: 'failed', text: failureText('load', 0) });
    expect(viewAfterMe({ ok: false, status: 503, code: 'busy' })).toEqual({ kind: 'failed', text: failureText('load', 503, 'busy') });
  });
  it('has a notice for a session that ended', () => {
    expect(SESSION_OVER_NOTICE).toContain('サインイン');
  });
});

describe('labels', () => {
  it('reads the free plan, any other plan as it is', () => {
    expect(planLabel('free')).toBe('無料プラン');
    expect(planLabel('team')).toBe('team');
  });
  it('reads the state of a meeting', () => {
    expect([stateLabel('live'), stateLabel('ended'), stateLabel('paused')]).toEqual(['進行中', '終了', 'paused']);
  });
});
