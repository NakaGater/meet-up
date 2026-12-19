import { describe, expect, it } from 'vitest';
import { DELETE_WORD, MEETING_LIMIT_NOTICE, PAGE_LIMIT, SESSION_OVER_NOTICE, TIME_LIMIT_NOTICE, durationLabel, failureText, isDeleteWord, notionHref, planLabel, resetLabel, stateLabel, usageFacts, usageNotice, viewAfterMe } from './account.js';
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
  it('reads the plans by their names, any other plan as it is', () => {
    expect(['free', 'personal', 'team', 'business'].map(planLabel)).toEqual(['無料プラン', 'パーソナルプラン', 'チームプラン', 'ビジネスプラン']);
    expect(planLabel('enterprise')).toBe('enterprise');
    expect(planLabel('toString')).toBe('toString');
    expect(planLabel('')).toBe('');
  });
  it('reads the state of a meeting', () => {
    expect([stateLabel('live'), stateLabel('ended'), stateLabel('paused')]).toEqual(['進行中', '終了', 'paused']);
  });
});

describe('usage of the month', () => {
  const END = '2026-01-31T15:00:00.000Z';

  it('words a time in hours and whole minutes', () => {
    expect([0, 59, 60, 119, 59 * 60 + 59].map(durationLabel)).toEqual(['0分', '0分', '1分', '1分', '59分']);
    expect([3600, 3659, 3660, 4800, 36_000, 540_000, 540_059, 540_060].map(durationLabel)).toEqual(['1時間', '1時間', '1時間1分', '1時間20分', '10時間', '150時間', '150時間', '150時間1分']);
  });

  it('names the day the counts start again as a day in Japan, whatever the zone of the device', () => {
    expect(resetLabel(END)).toBe('2月1日');
    expect(resetLabel('2026-02-28T15:00:00.000Z')).toBe('3月1日');
    expect(resetLabel('2026-12-31T15:00:00.000Z')).toBe('1月1日');
    // One second earlier it is still the last day of the month there.
    expect(resetLabel('2026-01-31T14:59:59.000Z')).toBe('1月31日');
    expect(resetLabel('soon')).toBe('');
    expect(resetLabel('')).toBe('');
  });

  it('free plan: the meetings of five, the time used without a limit, and the reset', () => {
    expect(usageFacts({ usedSeconds: 4800, meetingsUsed: 3, meetingsLimit: 5, periodEnd: END })).toEqual([
      { term: '今月の会議', text: '3 / 5 回' },
      { term: '今月の AI 利用時間', text: '1時間20分' },
      { term: '次のリセット', text: '2月1日（日本時間）' },
    ]);
    // (A limit without a count of what was used reads as none used.)
    expect(usageFacts({ usedSeconds: 0, meetingsLimit: 5, periodEnd: END })[0]).toEqual({ term: '今月の会議', text: '0 / 5 回' });
  });

  it('paid plan: the time used of the limit, and the reset; nothing of meetings', () => {
    expect(usageFacts({ usedSeconds: 4800, limitSeconds: 36_000, periodEnd: END })).toEqual([
      { term: '今月の AI 利用時間', text: '1時間20分 / 10時間' },
      { term: '次のリセット', text: '2月1日（日本時間）' },
    ]);
    expect(usageFacts({ usedSeconds: 0, limitSeconds: 0, meetingsUsed: 2, periodEnd: END })[0]).toEqual({ term: '今月の AI 利用時間', text: '0分 / 0分' });
  });

  it('leaves the reset out when the server named no time that can be read', () => {
    expect(usageFacts({ usedSeconds: 60, periodEnd: 'x' })).toEqual([{ term: '今月の AI 利用時間', text: '1分' }]);
  });

  it('says when a limit of the month is reached, and nothing before', () => {
    expect(usageNotice({ usedSeconds: 35_999, limitSeconds: 36_000, periodEnd: END })).toBe('');
    expect(usageNotice({ usedSeconds: 36_000, limitSeconds: 36_000, periodEnd: END })).toBe(TIME_LIMIT_NOTICE);
    expect(usageNotice({ usedSeconds: 36_059, limitSeconds: 36_000, periodEnd: END })).toBe(TIME_LIMIT_NOTICE);
    expect(usageNotice({ usedSeconds: 999_999, meetingsUsed: 4, meetingsLimit: 5, periodEnd: END })).toBe('');
    expect(usageNotice({ usedSeconds: 0, meetingsUsed: 5, meetingsLimit: 5, periodEnd: END })).toBe(MEETING_LIMIT_NOTICE);
    expect(usageNotice({ usedSeconds: 0, meetingsLimit: 5, periodEnd: END })).toBe('');
    expect(usageNotice({ usedSeconds: 0, meetingsLimit: 0, periodEnd: END })).toBe(MEETING_LIMIT_NOTICE);
    expect(usageNotice({ usedSeconds: 0, meetingsUsed: 9, periodEnd: END })).toBe('');
    expect(usageNotice({ usedSeconds: 0, limitSeconds: 0, meetingsUsed: 5, meetingsLimit: 5, periodEnd: END })).toBe(TIME_LIMIT_NOTICE);
    expect(TIME_LIMIT_NOTICE).toContain('今月の利用上限に達しました');
    expect(MEETING_LIMIT_NOTICE).toContain('今月の会議数の上限に達しました');
  });
});
