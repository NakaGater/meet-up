import { describe, expect, it } from 'vitest';
import { PLANS_LINK, plansHref, stopNotice, warningText } from './usage.js';

describe('warningText: what is said shortly before a limit', () => {
  it('says how much is left, in one short sentence', () => {
    expect(warningText('one_left')).toBe('今月の無料枠はあと 1 件です');
    expect(warningText('last_one')).toBe('この会議が今月最後の 1 件です');
    expect(warningText('hours')).toBe('今月の AI 利用時間の 80% を使いました');
  });
  it('says nothing far from a limit, or for a warning it does not know', () => {
    expect(warningText('')).toBe('');
    expect(warningText(undefined)).toBe('');
    expect(warningText('soon' as never)).toBe('');
  });
});

describe('stopNotice: what a board says at a limit', () => {
  const STILL = '手作業での編集は続けられます。止まったのは AI による整理だけで、会議の結果はこれまでどおり Notion のページに書き込まれます。';

  it('the account\'s own month: the sentence people know, then what still works, then the way on', () => {
    const month = { what: 'このアカウントの今月の利用上限に達したため、AI による整理を停止しました。', still: STILL, offer: '有料プラン（準備中）では、AI による整理を続けて使えます。' };
    expect(stopNotice('month')).toEqual(month);
    expect(stopNotice('meetings')).toEqual(month);
    // A board that was not told the cause reads the same.
    expect(stopNotice('')).toEqual(month);
    expect(stopNotice(undefined)).toEqual(month);
  });

  it('the 60 minutes of one meeting on the free plan: says that it is this meeting\'s limit', () => {
    expect(stopNotice('meeting_time')).toEqual({ what: 'この会議の AI 利用時間が、無料プランの 1 件あたりの上限（60 分）に達したため、AI による整理を停止しました。', still: STILL, offer: '有料プラン（準備中）には、1 件あたりの上限がありません。' });
  });

  it('the operator\'s pool: a state of the service, with no word about this account', () => {
    const notice = stopNotice('system');
    expect(notice).toEqual({ what: '現在、無料プラン全体の利用が上限に達しています。そのため、この会議では AI による整理を停止しています。', still: STILL, offer: '有料プラン（準備中）は、この上限の対象になりません。' });
    expect(JSON.stringify(notice)).not.toContain('アカウント');
  });
});

describe('plansHref', () => {
  it('is the counting address of this site (or of the API, where that is elsewhere), with where the person comes from', () => {
    expect(PLANS_LINK).toBe('プランを見る');
    expect(plansHref('', 'board')).toBe('/api/go/plans?from=board');
    expect(plansHref('https://api.example', 'account')).toBe('https://api.example/api/go/plans?from=account');
  });
});
