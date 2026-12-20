// @vitest-environment jsdom
import { act, cleanup, screen } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import type { BoardSnapshot } from '../../../../src/core/types.js';
import { makeEvent, makeItem, makeSnapshot, renderBoard, type BoardOptions } from '../../harness.test.kit.js';
import { Banners } from './Banners.js';
import { Toasts } from './Toasts.js';

const banners = (snapshot: BoardSnapshot = makeSnapshot(), options: BoardOptions = {}) => renderBoard((ctx) => <Banners ctx={ctx} />, snapshot, options);
const texts = (): string[] => screen.getAllByRole('status').map((entry) => entry.textContent ?? '');
const note = makeItem({ id: 'n1', kind: 'note', text: 'メモ', origin: 'human' });
const replaying: BoardOptions = {
  before: (backend) => void (backend.events = [makeEvent(1, [note], { meeting: { aiPaused: '', status: 'live' } }), makeEvent(2, [])]),
  prepare: async (store) => {
    await store.loadEvents();
    store.replayTo(1);
  },
};

describe('Banners', () => {
  it('says nothing on an ordinary live meeting', async () => {
    await banners();
    expect(texts()).toEqual(['', '']);
    expect(screen.queryByRole('button')).toBeNull();
  });
  it('says when the AI is paused', async () => {
    await banners(makeSnapshot([], { aiPaused: 'budget' }));
    expect(texts()).toEqual(['AI による自動更新は、利用上限に達したため止まっています。手作業での編集は続けられます。', '']);
  });
  describe('the AI stopped at a limit of the plan', () => {
    const STILL = '手作業での編集は続けられます。止まったのは AI による整理だけで、会議の結果はこれまでどおり Notion のページに書き込まれます。';
    const stopped = (stopCause?: BoardSnapshot['meeting']['stopCause']) => banners(makeSnapshot([], stopCause === undefined ? { aiPaused: 'plan' } : { aiPaused: 'plan', stopCause }));
    const paragraphs = (): string[] => [...(screen.getAllByRole('status')[0] as HTMLElement).querySelectorAll('p')].map((node) => node.textContent ?? '');

    it('says first what stopped and what goes on as before, then one line about the paid plans with the way to them', async () => {
      await stopped('month');
      expect(paragraphs()).toEqual([`このアカウントの今月の利用上限に達したため、AI による整理を停止しました。${STILL}`, '有料プラン（準備中）では、AI による整理を続けて使えます。 プランを見る']);
      expect(texts()[1]).toBe('');
      // The sentence the notice always began with is still how it begins.
      expect(texts()[0]?.startsWith('このアカウントの今月の利用上限に達したため、AI による整理を停止しました。手作業での編集は続けられます。')).toBe(true);
    });

    it('leads to the plans in a tab of its own, through the address that counts the visit', async () => {
      await stopped('month');
      const link = screen.getByRole('link', { name: 'プランを見る' });
      expect([link.getAttribute('href'), link.getAttribute('target'), link.getAttribute('rel')]).toEqual(['/api/go/plans?from=board', '_blank', 'noopener noreferrer']);
      expect(screen.queryByRole('button')).toBeNull();
    });

    it('goes where it is told when the API is elsewhere', async () => {
      await renderBoard((ctx) => <Banners ctx={ctx} plansUrl="https://api.example/api/go/plans?from=board" />, makeSnapshot([], { aiPaused: 'plan', usageWarning: 'last_one' }));
      expect(screen.getAllByRole('link', { name: 'プランを見る' }).map((link) => link.getAttribute('href'))).toEqual(['https://api.example/api/go/plans?from=board', 'https://api.example/api/go/plans?from=board']);
    });

    it('reads the same for the meetings of the month, and for a board that was not told the cause', async () => {
      await stopped('meetings');
      const text = paragraphs();
      cleanup();
      await stopped();
      expect(paragraphs()).toEqual(text);
      expect(text[0]).toContain('このアカウントの今月の利用上限');
    });

    it('does not call the paid plans "in preparation" once the server says they can be bought', async () => {
      await banners({ ...makeSnapshot([], { aiPaused: 'plan', stopCause: 'month' }), paidPlans: true });
      expect(paragraphs()[1]).toBe('有料プランでは、AI による整理を続けて使えます。 プランを見る');
    });

    it("says that it is this meeting's 60 minutes, when it is", async () => {
      await stopped('meeting_time');
      expect(paragraphs()).toEqual([`この会議の AI 利用時間が、無料プランの 1 件あたりの上限（60 分）に達したため、AI による整理を停止しました。${STILL}`, '有料プラン（準備中）には、1 件あたりの上限がありません。 プランを見る']);
    });

    it('blames nobody when the free plan as a whole is used up', async () => {
      await stopped('system');
      expect(paragraphs()).toEqual([`現在、無料プラン全体の利用が上限に達しています。そのため、この会議では AI による整理を停止しています。${STILL}`, '有料プラン（準備中）は、この上限の対象になりません。 プランを見る']);
      expect(texts()[0]).not.toContain('アカウント');
    });

    it('the budget of one meeting is not a matter of plans: no offer, no link', async () => {
      await banners(makeSnapshot([], { aiPaused: 'budget', stopCause: 'month' }));
      expect(screen.queryByRole('link')).toBeNull();
      expect(texts()[0]).toBe('AI による自動更新は、利用上限に達したため止まっています。手作業での編集は続けられます。');
    });
  });

  describe('shortly before a limit', () => {
    const near = (usageWarning: BoardSnapshot['meeting']['usageWarning']) => banners(makeSnapshot([], { usageWarning }));

    it.each([
      ['one_left', '今月の無料枠はあと 1 件です'],
      ['last_one', 'この会議が今月最後の 1 件です'],
      ['hours', '今月の AI 利用時間の 80% を使いました'],
    ] as const)('%s: a quiet line at the top, with the way to the plans and a way to close it', async (warning, text) => {
      await near(warning);
      const [banner, ...rest] = screen.getAllByRole('status') as [HTMLElement, ...HTMLElement[]];
      expect(banner.querySelector('span')?.textContent).toBe(text);
      expect(banner.dataset.tone).toBe('quiet');
      expect(rest.map((entry) => entry.textContent)).toEqual(['', '']);
      expect(screen.getByRole('link', { name: 'プランを見る' }).getAttribute('href')).toBe('/api/go/plans?from=board');
      expect(screen.getByRole('button', { name: '閉じる' })).toBeTruthy();
    });

    it('is closed with one press and stays closed; a different warning is shown again', async () => {
      const h = await near('one_left');
      await h.user.click(screen.getByRole('button', { name: '閉じる' }));
      expect(texts()).toEqual(['', '']);
      expect(screen.queryByRole('link')).toBeNull();
      await act(async () => void h.backend.change([], { usageWarning: 'one_left' }));
      expect(texts()).toEqual(['', '']);
      await act(async () => void h.backend.change([], { usageWarning: 'last_one' }));
      expect(texts()[0]).toContain('この会議が今月最後の 1 件です');
    });

    it('is not there for a board that is far from every limit, or one that was told nothing', async () => {
      await near('');
      expect(texts()).toEqual(['', '']);
      expect(screen.queryByRole('button')).toBeNull();
    });
  });

  it('says when the meeting is over', async () => {
    await banners(makeSnapshot([], { status: 'ended', endedAt: '2026-12-15T01:00:00.000Z' }));
    expect(texts()).toEqual(['', 'この会議は終了しました。AI による更新は止まっています。']);
  });
  it('says when the past is shown, and leads back to the live board', async () => {
    const h = await banners(makeSnapshot([note], { revision: 2 }), replaying);
    expect(texts()[0]).toBe('過去の時点を表示中ライブに戻る');
    await h.user.click(screen.getByRole('button', { name: 'ライブに戻る' }));
    expect(h.store.getState().replayAt).toBeNull();
    expect(screen.queryByRole('button', { name: 'ライブに戻る' })).toBeNull();
  });
  it('reports the state of the meeting as it is now, even while the past is shown', async () => {
    await banners(makeSnapshot([note], { revision: 2, aiPaused: 'budget', status: 'ended', endedAt: '2026-12-15T01:00:00.000Z' }), replaying);
    expect(texts().slice(1)).toEqual(['AI による自動更新は、利用上限に達したため止まっています。手作業での編集は続けられます。', 'この会議は終了しました。AI による更新は止まっています。']);
  });
});

describe('Toasts', () => {
  const toasts = (options: BoardOptions = {}) => renderBoard((ctx) => <Toasts ctx={ctx} />, makeSnapshot([note]), options);
  it('announces ordinary messages politely and failures at once', async () => {
    const h = await toasts();
    h.store.notify('コピーしました');
    h.store.notify('保存できませんでした', 'alert');
    await h.settle();
    expect(screen.getByRole('status').textContent).toBe('コピーしました');
    expect(screen.getByRole('alert').textContent).toBe('保存できませんでした');
    expect(screen.queryByRole('button', { name: '元に戻す' })).toBeNull();
  });
  it('can be closed one by one', async () => {
    const h = await toasts();
    h.store.notify('一つ目');
    h.store.notify('二つ目');
    await h.settle();
    await h.user.click(screen.getAllByRole('button', { name: 'お知らせを閉じる' })[0] as HTMLElement);
    expect(screen.getByRole('status').textContent).toBe('二つ目');
  });
  it('offers undo where it applies: the change is taken back and the message goes away', async () => {
    const h = await toasts({ prepare: async (store) => void (await store.execute({ op: 'update', id: 'n1', baseVersion: 1, fields: { text: '書き換え' } })) });
    h.store.notify('変更しました', 'info', true);
    await h.settle();
    await h.user.click(screen.getByRole('button', { name: '元に戻す' }));
    await h.settle();
    expect(h.store.getState().board?.items[0]?.text).toBe('メモ');
    expect(screen.queryByText('変更しました')).toBeNull();
  });
});
