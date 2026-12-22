import { describe, expect, it } from 'vitest';
import { DELETE_WORD, INVITE_LIMIT, MEETING_LIMIT_NOTICE, MEMBER_LIMIT, PAGE_LIMIT, SESSION_OVER_NOTICE, TIME_LIMIT_NOTICE, durationLabel, authorizeHref, boardsLabel, dayLabel, failureText, inviteFrom, isDeleteWord, joinNotice, notionHref, roleLabel, scheduledNotice, planLabel, resetLabel, rotateNotice, stateLabel, usageFacts, usageNotice, viewAfterMe, EMAIL_INVALID, INTEREST_CONSENT, PAID_PLANS, planRows, usageMeters, usageWarningNotice, yen, billingFacts, billingNotice, canManageBilling, canSubscribe, subscribed, checkoutNotice, CHECKOUT_DONE, CHECKOUT_CANCELLED } from './account.js';
import type { Billing, Me } from './account.js';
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
  const all: Action[] = ['load', 'add', 'remove', 'meetings', 'signOut', 'disconnect', 'deleteAccount', 'reader', 'members', 'role', 'removeMember', 'leave', 'invite', 'revoke', 'join', 'cancel', 'rotate'];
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
  const me = { id: 'u', name: '田中', plan: 'free', role: 'owner' as const, notionConnected: true };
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

describe('shortly before a limit, the bars, and the plans', () => {
  const END = '2026-01-31T15:00:00.000Z';

  it('says what the server warns of, as a sentence, and nothing without a warning', () => {
    expect(usageWarningNotice({ usedSeconds: 0, meetingsUsed: 4, meetingsLimit: 5, warning: 'one_left', periodEnd: END })).toBe('今月の無料枠はあと 1 件です。');
    expect(usageWarningNotice({ usedSeconds: 0, meetingsUsed: 4, meetingsLimit: 5, warning: 'last_one', periodEnd: END })).toBe('この会議が今月最後の 1 件です。');
    expect(usageWarningNotice({ usedSeconds: 28_800, limitSeconds: 36_000, warning: 'hours', periodEnd: END })).toBe('今月の AI 利用時間の 80% を使いました。');
    expect(usageWarningNotice({ usedSeconds: 0, meetingsUsed: 1, meetingsLimit: 5, periodEnd: END })).toBe('');
  });

  it('says nothing of a warning where the limit itself is what is said', () => {
    expect(usageWarningNotice({ usedSeconds: 0, meetingsUsed: 5, meetingsLimit: 5, warning: 'last_one', periodEnd: END })).toBe('');
    expect(usageWarningNotice({ usedSeconds: 36_000, limitSeconds: 36_000, warning: 'hours', periodEnd: END })).toBe('');
  });

  it('draws one bar for each count that has a limit, never beyond its end', () => {
    expect(usageMeters({ usedSeconds: 4800, meetingsUsed: 3, meetingsLimit: 5, periodEnd: END })).toEqual([{ term: '今月の会議', value: 3, max: 5 }]);
    expect(usageMeters({ usedSeconds: 4800, limitSeconds: 36_000, periodEnd: END })).toEqual([{ term: '今月の AI 利用時間', value: 4800, max: 36_000 }]);
    expect(usageMeters({ usedSeconds: 40_000, limitSeconds: 36_000, meetingsUsed: 9, meetingsLimit: 5, periodEnd: END })).toEqual([
      { term: '今月の会議', value: 5, max: 5 },
      { term: '今月の AI 利用時間', value: 36_000, max: 36_000 },
    ]);
    expect(usageMeters({ usedSeconds: 0, meetingsLimit: 5, periodEnd: END })).toEqual([{ term: '今月の会議', value: 0, max: 5 }]);
    expect(usageMeters({ usedSeconds: 60, meetingsUsed: 2, periodEnd: END })).toEqual([]);
  });

  it('writes a price in yen with the thousands apart', () => {
    expect([0, 980, 4980, 14_800].map(yen)).toEqual(['¥0', '¥980', '¥4,980', '¥14,800']);
  });

  it('lists every plan with its planned price and what it allows, and marks the one the account is on', () => {
    expect(planRows('team')).toEqual([
      { id: 'free', name: '無料プラン', price: '¥0 / 月', allows: 'AI が整理する会議は月 5 件まで（1 件あたり 60 分まで）', current: false },
      { id: 'personal', name: 'パーソナルプラン', price: '¥980 / 月', allows: 'AI の利用時間 月 10 時間', current: false },
      { id: 'team', name: 'チームプラン', price: '¥4,980 / 月', allows: 'AI の利用時間 月 40 時間', current: true },
      { id: 'business', name: 'ビジネスプラン', price: '¥14,800 / 月', allows: 'AI の利用時間 月 150 時間', current: false },
    ]);
    expect(planRows('free').map((row) => row.current)).toEqual([true, false, false, false]);
    expect(planRows('other').some((row) => row.current)).toBe(false);
  });

  it('offers the paid plans to ask about, and says what leaving an address means', () => {
    expect(PAID_PLANS).toEqual(['personal', 'team', 'business']);
    expect(INTEREST_CONSENT).toBe('入力したメールアドレスは、有料プランの開始をお知らせするためだけに保存します。いつでも取り消せます。');
  });

  it('says what is wrong with an address the server did not take, and what failed otherwise', () => {
    expect(failureText('interest', 400)).toBe(EMAIL_INVALID);
    expect(EMAIL_INVALID).toBe('メールアドレスの形式を確認してください（例：name@example.com）。');
    expect(failureText('withdraw', 400)).not.toBe(EMAIL_INVALID);
    expect(failureText('interest', 500)).toContain('お知らせの登録ができませんでした。');
    expect(failureText('withdraw', 500)).toContain('お知らせの登録を取り消せませんでした。');
  });
});

describe('what a refusal of the team says', () => {
  const all: Action[] = ['load', 'add', 'remove', 'meetings', 'signOut', 'disconnect', 'deleteAccount', 'reader', 'members', 'role', 'removeMember', 'leave', 'invite', 'revoke', 'join', 'cancel', 'rotate'];
  const later = 'しばらくしてから、もう一度お試しください。';
  it('says what failed in the words of the action', () => {
    expect(failureText('reader', 500)).toBe(`読み取り担当を変更できませんでした。${later}`);
    expect(failureText('members', 500)).toBe(`メンバーの一覧を読み込めませんでした。${later}`);
    expect(failureText('role', 500)).toBe(`役割を変更できませんでした。${later}`);
    expect(failureText('removeMember', 500)).toBe(`メンバーを外せませんでした。${later}`);
    expect(failureText('rotate', 500)).toBe(`会議ボードのリンクを更新できませんでした。${later}`);
    expect(failureText('leave', 500)).toBe(`アカウントから退出できませんでした。${later}`);
    expect(failureText('invite', 500)).toBe(`招待リンクを作れませんでした。${later}`);
    expect(failureText('revoke', 500)).toBe(`招待リンクを取り消せませんでした。${later}`);
    expect(failureText('join', 500)).toBe(`参加の手続きを始められませんでした。${later}`);
    expect(failureText('cancel', 500)).toBe(`削除を取り消せませんでした。${later}`);
  });
  it('says that the chosen member cannot read the page, or that page or member is gone, when handing over, and only then', () => {
    expect(failureText('reader', 409)).toContain('その人の Notion 接続では、このページを読み取れません');
    expect(failureText('reader', 404)).toBe('ページまたはメンバーが見つかりません。画面を読み込み直してください。');
    expect(failureText('reader', 400)).toBe(`読み取り担当を変更できませんでした。${later}`);
    for (const action of ['load', 'meetings', 'members', 'cancel', 'join', 'invite', 'revoke'] as const) {
      expect(failureText(action, 409)).not.toContain('その人の');
      expect(failureText(action, 404)).not.toContain('ページまたはメンバー');
    }
    expect(failureText('role', 404)).not.toContain('ページまたはメンバー');
  });
  it('says that an owner is needed when the last one would go, for a role, leaving and removing only', () => {
    const needed = failureText('role', 409);
    expect(needed).toContain('オーナーが 1 人以上必要です');
    expect(needed).toContain('アカウントの削除');
    expect(failureText('leave', 409)).toBe(needed);
    expect(failureText('removeMember', 409)).toBe(needed);
    for (const action of ['load', 'members', 'cancel', 'deleteAccount', 'revoke', 'join'] as const) expect(failureText(action, 409)).toBe(`${failureText(action, 500)}`);
    for (const action of ['role', 'leave', 'removeMember'] as const) expect(failureText(action, 400)).not.toContain('オーナーが');
  });
  it('says that a member is gone already, for a role and removing only', () => {
    expect(failureText('role', 404)).toBe('このメンバーはすでにアカウントにいません。');
    expect(failureText('removeMember', 404)).toBe('このメンバーはすでにアカウントにいません。');
    expect(failureText('leave', 404)).toBe(failureText('leave', 500));
    expect(failureText('members', 404)).toBe(failureText('members', 500));
    expect(failureText('role', 410)).toBe(failureText('role', 500));
  });
  it('names the limit of invite links, an invite link that is gone, and one that cannot be used', () => {
    expect(INVITE_LIMIT).toBe(20);
    expect(MEMBER_LIMIT).toBe(50);
    expect(failureText('invite', 409)).toBe('有効な招待リンクは 20 件までです。使わないリンクを取り消してから、もう一度お試しください。');
    expect(failureText('invite', 404)).toBe(failureText('invite', 500));
    expect(failureText('revoke', 409)).toBe(failureText('revoke', 500));
    expect(failureText('revoke', 404)).toBe('この招待リンクはすでに無効です。');
    expect(failureText('invite', 404)).not.toContain('すでに無効');
    const unusable = failureText('join', 404);
    expect(unusable).toContain('この招待リンクは使えません');
    expect(unusable).toContain('新しいリンクを依頼');
    expect(failureText('join', 400)).toBe(unusable);
    expect(failureText('join', 409)).toBe(failureText('join', 500));
    expect(failureText('revoke', 400)).toBe(failureText('revoke', 500));
    expect(failureText('invite', 400)).toBe(failureText('invite', 500));
  });
  it('says that only an owner may, for any action the server forbids', () => {
    for (const action of all) expect(failureText(action, 403)).toBe(`${failureText(action, 500).replace(later, '')}この操作ができるのは、アカウントのオーナーだけです。`);
  });
});

describe('the words of the team', () => {
  it('names the two roles', () => {
    expect([roleLabel('owner'), roleLabel('member')]).toEqual(['オーナー', 'メンバー']);
  });
  it('counts boards, and says when there are more than were counted', () => {
    expect(boardsLabel({ boards: 12, more: false })).toBe('12 件');
    expect(boardsLabel({ boards: 0, more: false })).toBe('0 件');
    expect(boardsLabel({ boards: 1000, more: true })).toBe('1000 件以上');
  });
  it('names a day as a day in Japan, with its year', () => {
    expect(dayLabel('2027-01-18T03:00:00.000Z')).toBe('2027年1月18日');
    expect(dayLabel('2026-12-31T15:00:00.000Z')).toBe('2027年1月1日');
    expect(dayLabel('2026-12-31T14:59:59.000Z')).toBe('2026年12月31日');
    expect(dayLabel('soon')).toBe('');
  });
  it('says when the scheduled deletion happens, what it loses and that it can be cancelled', () => {
    expect(scheduledNotice({ purgeAt: '2027-01-18T03:00:00.000Z', boards: 12, more: false })).toBe(
      'アカウントの削除を予約しました。2027年1月18日（日本時間）に、会議ボード 12 件 を含むすべてが削除されます。それまでは、オーナーがサインインすれば取り消せます。',
    );
    expect(scheduledNotice({ purgeAt: '2027-01-18T03:00:00.000Z', boards: 1000, more: true })).toContain('会議ボード 1000 件以上 を含む');
  });
});

describe('an invite link', () => {
  it('carries its token in the fragment', () => {
    expect(inviteFrom('#join=AbC_123-xyz')).toBe('AbC_123-xyz');
    expect(inviteFrom(`#join=${'a'.repeat(128)}`)).toBe('a'.repeat(128));
    expect(inviteFrom('#join=a')).toBe('a');
  });
  it.each(['', '#', '#join=', '#join', 'join=abc', '#other=abc', '#x#join=abc', `#join=${'a'.repeat(129)}`, '#join=a b', '#join=a/b', '#join=a&x=1', '#join=<b>', '#join=a\nb', '#join=あ', '?join=abc', '#join=abc#join=', '#JOIN=abc'])('is none for %j', (hash) => {
    expect(inviteFrom(hash)).toBeUndefined();
  });
  it('ends with a notice for the outcome the server named, and none for any other address', () => {
    expect(joinNotice('?join=joined')).toBe('チームのアカウントに参加しました。');
    expect(joinNotice('?join=invite')).toBe(failureText('join', 404));
    expect(joinNotice('?join=account')).toContain('すでにお持ちのアカウントに、登録したページ・会議・ほかのメンバーのいずれかがある');
    expect(joinNotice('?join=account')).toContain('データがアカウントをまたいで移されることはありません');
    expect(joinNotice('?join=account')).toContain('アカウントを削除してから');
    expect(joinNotice('?join=plan')).toBe('すでにお持ちのアカウントに有料プランまたは追加の利用時間があるため、参加できませんでした。参加するとそのアカウントは消去されます。先に運用者に連絡して、プランを解約してください。');
    expect(joinNotice('?join=full')).toBe('参加先のアカウントは、メンバー数の上限（50 人）に達しています。');
    expect(joinNotice('?x=1&join=full')).toBe(joinNotice('?join=full'));
    for (const search of ['', '?', '?join=', '?join=null', '?join=other', '?join=<script>', '?joined', '?connected=1', '?join=toString', '?Join=joined']) expect(joinNotice(search)).toBeUndefined();
  });
  it('sends the browser only to an https address or one of this site', () => {
    const site = 'http://localhost:8787';
    expect(authorizeHref('https://api.notion.com/v1/oauth/authorize?state=s', site)).toBe('https://api.notion.com/v1/oauth/authorize?state=s');
    expect(authorizeHref('http://localhost:8787/dev/notion/authorize?state=s', site)).toBe('http://localhost:8787/dev/notion/authorize?state=s');
    expect(authorizeHref('https://board.example/x', 'https://board.example')).toBe('https://board.example/x');
    for (const bad of ['http://evil.example/x', 'http://localhost:8788/x', 'javascript:alert(1)', 'data:text/html,x', '/oauth/notion/start', 'not an address', '']) {
      expect(authorizeHref(bad, site)).toBeUndefined();
    }
    expect(authorizeHref('javascript:alert(1)', 'null')).toBeUndefined();
    expect(authorizeHref('http://localhost:8787/x', undefined)).toBeUndefined();
    expect(authorizeHref('https://api.notion.com/x', undefined)).toBe('https://api.notion.com/x');
    expect(authorizeHref('ftp://localhost:8787/x', 'ftp://localhost:8787')).toBeUndefined();
  });
});

describe('rotateNotice', () => {
  it('says how many boards have a new link (every one of them: the old links open nothing), and of how many the new link is not in the Notion page yet, with what to do about them', () => {
    expect(rotateNotice({ rotated: 4, pending: 0 })).toBe('4 件の会議ボードのリンクを新しくしました。古いリンクでは開けません。');
    expect(rotateNotice({ rotated: 0, pending: 0 })).toBe('0 件の会議ボードのリンクを新しくしました。古いリンクでは開けません。');
    expect(rotateNotice({ rotated: 4, pending: 1 })).toBe(
      '5 件の会議ボードのリンクを新しくしました。古いリンクでは開けません。このうち 1 件は、新しいリンクをまだ Notion のページに書けていません（ページに読み取り担当がいないか、Notion に書き込めなかったためです）。読み取り担当を決めると、新しいリンクが書き込まれます。終了した会議で 1 時間たっても書き込まれないときは、もう一度実行してください。',
    );
  });
});

describe('paying for a plan', () => {
  const END = '2026-02-14T15:00:00.000Z';
  const active: Billing = { status: 'active', currentPeriodEnd: END, cancelAtPeriodEnd: false };
  const me = (billing: Billing | undefined, role: Me['role'] = 'owner'): Me => ({ id: 'u', name: 'n', plan: 'free', role, notionConnected: true, ...(billing === undefined ? {} : { billing }) });

  it('a plan can be bought by an owner, where payments are taken, while the account has no subscription that is not over', () => {
    expect(canSubscribe(me({}))).toBe(true);
    expect(canSubscribe(me({ ...active, status: 'canceled' }))).toBe(true);
    expect(canSubscribe(me({ ...active, status: 'incomplete_expired' }))).toBe(true);
    for (const status of ['active', 'past_due', 'incomplete', 'trialing', 'unpaid', 'paused'] as const) expect(canSubscribe(me({ ...active, status }))).toBe(false);
    expect(canSubscribe(me({}, 'member'))).toBe(false);
    expect(canSubscribe(me(undefined))).toBe(false);
  });

  it('an account has a subscription while one is not over, whoever looks at it; where no payments are taken it has none', () => {
    for (const status of ['active', 'past_due', 'incomplete', 'trialing', 'unpaid', 'paused'] as const) expect(subscribed(me({ ...active, status }, 'member'))).toBe(true);
    for (const status of ['canceled', 'incomplete_expired'] as const) expect(subscribed(me({ ...active, status }))).toBe(false);
    expect(subscribed(me({}))).toBe(false);
    expect(subscribed(me(undefined))).toBe(false);
  });

  it('the payment is managed by an owner of an account that has, or had, a subscription', () => {
    expect(canManageBilling(me(active))).toBe(true);
    expect(canManageBilling(me({ ...active, status: 'canceled' }))).toBe(true);
    expect(canManageBilling(me({}))).toBe(false);
    expect(canManageBilling(me(active, 'member'))).toBe(false);
    expect(canManageBilling(me(undefined))).toBe(false);
  });

  it('says when the subscription is renewed, or when it ends instead (a day in Japan), while it gives its plan', () => {
    expect(billingFacts(active)).toEqual([{ term: '次回の更新日', text: '2026年2月15日（日本時間）' }]);
    expect(billingFacts({ ...active, status: 'past_due' })).toEqual([{ term: '次回の更新日', text: '2026年2月15日（日本時間）' }]);
    expect(billingFacts({ ...active, cancelAtPeriodEnd: true })).toEqual([{ term: '契約の終了日', text: '2026年2月15日（日本時間）' }]);
    for (const status of ['canceled', 'incomplete', 'incomplete_expired', 'unpaid', 'paused', 'trialing'] as const) expect(billingFacts({ ...active, status })).toEqual([]);
    expect(billingFacts({})).toEqual([]);
    expect(billingFacts(undefined)).toEqual([]);
    // A day that cannot be read is not shown.
    expect(billingFacts({ ...active, currentPeriodEnd: 'soon' })).toEqual([]);
  });

  it('a payment that failed is said quietly: what to do, and that the plan stays meanwhile', () => {
    expect(billingNotice({ ...active, status: 'past_due' })).toEqual({
      tone: 'warning',
      text: 'お支払いを確認できませんでした。「お支払いと契約の管理」から、お支払い方法をご確認ください。再度のお支払いを試みている間は、いまのプランをそのままお使いいただけます。',
    });
    // (That it would also end with the period is the lesser news.)
    expect(billingNotice({ ...active, status: 'past_due', cancelAtPeriodEnd: true })?.text).toContain('お支払いを確認できませんでした。');
  });

  it('a subscription that ends with the period says the day, and the way to keep it', () => {
    expect(billingNotice({ ...active, cancelAtPeriodEnd: true })).toEqual({
      tone: 'info',
      text: 'いまのプランは 2026年2月15日（日本時間）に終了し、そのあとは無料プランに戻ります。続ける場合は、「お支払いと契約の管理」から解約を取り消せます。',
    });
  });

  it('a subscription whose payment never went through says that the plan is not in effect', () => {
    for (const status of ['incomplete', 'unpaid', 'paused', 'trialing'] as const) {
      expect(billingNotice({ ...active, status, cancelAtPeriodEnd: true })).toEqual({ tone: 'warning', text: 'お支払いが完了していないため、有料プランは有効になっていません。「お支払いと契約の管理」からご確認ください。' });
    }
  });

  it('says nothing while all is well, after the end, and without a subscription', () => {
    expect(billingNotice(active)).toBeUndefined();
    expect(billingNotice({ ...active, status: 'canceled', cancelAtPeriodEnd: true })).toBeUndefined();
    expect(billingNotice({ ...active, status: 'incomplete_expired' })).toBeUndefined();
    expect(billingNotice({})).toBeUndefined();
    expect(billingNotice(undefined)).toBeUndefined();
  });

  it('coming back from the payment page says what happened there, by the outcome in the address and nothing else in it', () => {
    expect(checkoutNotice('?checkout=success')).toBe(CHECKOUT_DONE);
    expect(checkoutNotice('?a=1&checkout=cancelled')).toBe(CHECKOUT_CANCELLED);
    expect(CHECKOUT_DONE).toBe('お申し込みを受け付けました。お支払いの確認が済むと、プランが切り替わります（数秒かかることがあります。切り替わらないときは、画面を読み込み直してください）。');
    expect(CHECKOUT_CANCELLED).toBe('お申し込みは完了していません。料金は発生していません。');
    for (const search of ['', '?checkout=', '?checkout=paid', '?checkout=<script>', '?join=joined', '?checkout']) expect(checkoutNotice(search)).toBeUndefined();
  });

  it('a refusal of the payment page or the portal is said in words of its own', () => {
    expect(failureText('checkout', 409, 'conflict')).toBe('すでに契約中のプランがあります。画面を読み込み直してください。プランを変えるときは、「お支払いと契約の管理」でいまの契約を解約し、契約が終了してから、新しいプランをお申し込みください。');
    expect(failureText('checkout', 503)).toBe('お申し込みの手続きを始められませんでした。決済サービスに接続できませんでした。しばらくしてから、もう一度お試しください。');
    expect(failureText('portal', 503)).toBe('お支払いの管理画面を開けませんでした。決済サービスに接続できませんでした。しばらくしてから、もう一度お試しください。');
    expect(failureText('portal', 409)).toBe('お支払いの管理画面を開けませんでした。しばらくしてから、もう一度お試しください。');
    expect(failureText('checkout', 403)).toBe('お申し込みの手続きを始められませんでした。この操作ができるのは、アカウントのオーナーだけです。');
    expect(failureText('checkout', 429)).toContain('操作が続いたため');
    expect(failureText('checkout', 0)).toContain('通信状況');
    // (Nobody else's failure speaks of the payment service.)
    expect(failureText('add', 503)).not.toContain('決済');
    expect(failureText('interest', 409)).not.toContain('契約中');
  });
});
