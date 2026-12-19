// @vitest-environment jsdom
import { screen } from '@testing-library/preact';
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
  it('says when the AI stopped at the usage limit of the account', async () => {
    await banners(makeSnapshot([], { aiPaused: 'plan' }));
    expect(texts()).toEqual(['このアカウントの今月の利用上限に達したため、AI による整理を停止しました。手作業での編集は続けられます。', '']);
    expect(screen.getAllByRole('status').map((node) => node.textContent)).toContain('このアカウントの今月の利用上限に達したため、AI による整理を停止しました。手作業での編集は続けられます。');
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
