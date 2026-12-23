import { readFileSync } from 'node:fs';
import { PLAN_IDS, PLAN_PRICES_YEN, PLAN_PRICE_NOTE } from '../../src/core/plans.js';
import { afterEach, describe, expect, it } from 'vitest';
import { language } from './i18n/lang.js';
import { en } from './i18n/en.js';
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

  it("the account's own month: the sentence people know, then what still works, then the way on", () => {
    const month = { what: 'このアカウントの今月の利用上限に達したため、AI による整理を停止しました。', still: STILL, offer: '有料プラン（準備中）では、AI による整理を続けて使えます。' };
    expect(stopNotice('month')).toEqual(month);
    expect(stopNotice('meetings')).toEqual(month);
    // A board that was not told the cause reads the same.
    expect(stopNotice('')).toEqual(month);
    expect(stopNotice(undefined)).toEqual(month);
  });

  it("the 60 minutes of one meeting on the free plan: says that it is this meeting's limit", () => {
    expect(stopNotice('meeting_time')).toEqual({ what: 'この会議の AI 利用時間が、無料プランの 1 件あたりの上限（60 分）に達したため、AI による整理を停止しました。', still: STILL, offer: '有料プラン（準備中）には、1 件あたりの上限がありません。' });
  });

  it("the operator's pool: a state of the service, with no word about this account", () => {
    const notice = stopNotice('system');
    expect(notice).toEqual({ what: '現在、無料プラン全体の利用が上限に達しています。そのため、この会議では AI による整理を停止しています。', still: STILL, offer: '有料プラン（準備中）は、この上限の対象になりません。' });
    expect(JSON.stringify(notice)).not.toContain('アカウント');
  });
});

describe('stopNotice: where paid plans can be bought', () => {
  it('says the same, without calling the paid plans "in preparation"', () => {
    for (const cause of ['month', 'meetings', 'meeting_time', 'system', '', undefined] as const) {
      const before = stopNotice(cause);
      const now = stopNotice(cause, true);
      expect(before.offer).toContain('有料プラン（準備中）');
      expect(now).toEqual({ ...before, offer: before.offer.replace('（準備中）', '') });
      // (Said outright that it is off, it reads as it always did.)
      expect(stopNotice(cause, false)).toEqual(before);
    }
  });
});

describe('plansHref', () => {
  it('is the counting address of this site (or of the API, where that is elsewhere), with where the person comes from', () => {
    expect(PLANS_LINK).toBe('プランを見る');
    expect(plansHref('', 'board')).toBe('/api/go/plans?from=board');
    expect(plansHref('https://api.example', 'account')).toBe('https://api.example/api/go/plans?from=account');
  });
});

describe('plansHref on a screen in English', () => {
  afterEach(() => language.set('ja'));
  it('asks for the English pricing page', () => {
    language.set('en');
    expect(plansHref('', 'board')).toBe('/api/go/plans?from=board&lang=en');
    expect(plansHref('https://api.example', 'account')).toBe('https://api.example/api/go/plans?from=account&lang=en');
  });
});

describe('the public pages say what the plan table says', () => {
  const page = (name: string): string => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');

  it('the pricing section shows the planned prices with their note, and points signed-in people to the account screen', () => {
    const pricing = page('welcome.html').split('<section id="pricing"')[1]?.split('</section>')[0] as string;
    for (const id of PLAN_IDS) expect(pricing).toContain(`<p class="lp-price">¥${PLAN_PRICES_YEN[id].toLocaleString('en-US')}<span> / 月</span></p>`);
    expect(pricing).toContain(PLAN_PRICE_NOTE);
    expect(pricing).toContain('href="./account.html#plan"');
    // The address is asked for on the account screen only: nothing is typed into the public page.
    expect(page('welcome.html')).not.toMatch(/<input|<form/);
  });

  it('the English pricing section shows the same prices, with the note, the currency and the way to the account screen', () => {
    const pricing = page('welcome.en.html').split('<section id="pricing"')[1]?.split('</section>')[0] as string;
    for (const id of PLAN_IDS) expect(pricing).toContain(`<p class="lp-price">¥${PLAN_PRICES_YEN[id].toLocaleString('en-US')}<span> / month</span></p>`);
    expect(pricing).toContain(en.account.plan.priceNote);
    expect(pricing).toContain('Prices are in Japanese yen, tax included');
    expect(pricing).toContain('href="./account.html#plan"');
    expect(page('welcome.en.html')).not.toMatch(/<input|<form/);
  });

  it('nowhere says that no e-mail address is stored', () => {
    for (const name of ['welcome.html', 'privacy.html', 'terms.html']) expect(page(name)).not.toMatch(/メールアドレスは保存しません|メールアドレスを保存しない|メールアドレスを保存していません/);
    expect(page('privacy.html')).toContain('有料プランの開始のお知らせを申し込んだ方のメールアドレス（暗号化したもの）');
  });
});
