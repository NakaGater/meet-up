// @vitest-environment jsdom
import { screen, within } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import type { BoardItem } from '../../../../src/core/types.js';
import { fakeUi, makeItem, makeSnapshot, renderBoard, T0_MS, type BoardOptions } from '../../harness.test.kit.js';
import { FocusView } from './FocusView.js';

const iso = (minutes: number): string => new Date(T0_MS + minutes * 60000).toISOString();
const board: BoardItem[] = [
  makeItem({ id: 't1', kind: 'topic', text: 'リリース', status: 'done', plannedMinutes: 10, activeSeconds: 300 }),
  makeItem({ id: 'i2', kind: 'issue', parentId: 't1', text: 'いつ出すか', status: 'decided', chosen: ['o3'], updatedAt: iso(1) }),
  makeItem({ id: 'o3', kind: 'option', parentId: 'i2', text: '11 月末', status: 'open' }),
  makeItem({ id: 'f4', kind: 'fact', parentId: 't1', text: '検証に 2 週間', confidence: 'low' }),
  makeItem({ id: 't5', kind: 'topic', text: '料金', status: 'active', plannedMinutes: 8, activeSeconds: 120 }),
  makeItem({ id: 'i6', kind: 'issue', parentId: 't5', text: '上限をどうするか', status: 'tentative', chosen: ['o7'], updatedAt: iso(5), version: 3 }),
  makeItem({ id: 'o7', kind: 'option', parentId: 'i6', text: '月 3 回まで', status: 'open' }),
  makeItem({ id: 'p8', kind: 'pro', parentId: 'o7', text: '説明しやすい' }),
  makeItem({ id: 'c9', kind: 'con', parentId: 'o7', text: '足りない部署がある' }),
  makeItem({ id: 'c10', kind: 'con', parentId: 'o7', text: 'サポートが増える' }),
  makeItem({ id: 'f11', kind: 'fact', parentId: 'o7', text: '競合も同じ' }),
  makeItem({ id: 'o12', kind: 'option', parentId: 'i6', text: '時間無制限', status: 'open', confidence: 'low' }),
  makeItem({ id: 'r13', kind: 'risk', parentId: 'i6', text: '値上げに見える' }),
  makeItem({ id: 'i14', kind: 'issue', parentId: 't5', text: '年額割引', status: 'diverging', updatedAt: iso(2) }),
  makeItem({ id: 'a15', kind: 'action_item', parentId: 't5', text: '料金表', status: 'todo', owner: '高橋', due: '11/9' }),
];
const show = async (items: BoardItem[] = board, options: BoardOptions = {}, meeting = {}) => {
  const ui = fakeUi({ view: 'focus' });
  const h = await renderBoard((ctx) => <FocusView ctx={ctx} ui={ui} />, makeSnapshot(items, meeting), options);
  return { ...h, ui };
};
const names = (elements: HTMLElement[]): Array<string | null> => elements.map((element) => element.getAttribute('aria-label'));
const tabs = (): HTMLElement[] => within(screen.getByRole('navigation', { name: '論点の切り替え' })).getAllByRole('button', { name: /^論点/ });
const follow = (): HTMLElement => screen.getByRole('button', { name: '議論を自動で追う' });
const rail = (): HTMLElement => screen.getByRole('complementary', { name: '進行の補助' });

describe('FocusView', () => {
  it('shows the issue under discussion, large, with its topic', async () => {
    await show();
    expect(screen.getByText('議題 2 ・ 料金')).toBeTruthy();
    const pane = screen.getByRole('region', { name: '論点 2' });
    expect(within(pane).getByRole('heading', { level: 3, name: '上限をどうするか' })).toBeTruthy();
    expect(screen.queryByText(/まだ論点が出ていません/)).toBeNull();
  });
  it('lists every issue as a tab: the shown one is current, the one being discussed says いま', async () => {
    await show();
    expect(tabs().map((tab) => [tab.textContent, tab.getAttribute('aria-current'), tab.title])).toEqual([
      ['論点 1', 'false', 'いつ出すか'],
      ['論点 2いま', 'true', '上限をどうするか'],
      ['論点 3', 'false', '年額割引'],
    ]);
    expect(follow().getAttribute('aria-pressed')).toBe('true');
  });
  it('pins another issue by hand, and goes back to following the discussion', async () => {
    const h = await show();
    await h.user.click(tabs()[0] as HTMLElement);
    expect(h.store.getState().focusPin).toBe('i2');
    expect(screen.getByRole('region', { name: '論点 1' })).toBeTruthy();
    expect(screen.getByText('議題 1 ・ リリース')).toBeTruthy();
    expect(tabs().map((tab) => [tab.textContent, tab.getAttribute('aria-current')])).toEqual([
      ['論点 1', 'true'],
      ['論点 2いま', 'false'],
      ['論点 3', 'false'],
    ]);
    expect(follow().getAttribute('aria-pressed')).toBe('false');
    await h.user.click(follow());
    expect(h.store.getState().focusPin).toBe('');
    expect(screen.getByRole('region', { name: '論点 2' })).toBeTruthy();
  });
  it('shows a tentative decision with the one-click check', async () => {
    const h = await show();
    const pane = screen.getByRole('region', { name: '論点 2' });
    expect(within(pane).getByRole('group', { name: '決定の確認' })).toBeTruthy();
    await h.user.click(within(pane).getByRole('button', { name: '確定' }));
    expect(h.ops()).toEqual([{ op: 'confirm', id: 'i6', baseVersion: 3 }]);
  });
  it('puts the options side by side, each with the reasons for and against', async () => {
    await show();
    const pane = screen.getByRole('region', { name: '論点 2' });
    expect(names(within(pane).getAllByRole('region'))).toEqual(['選択肢 A', '選択肢 B']);
    const a = within(pane).getByRole('region', { name: '選択肢 A' });
    expect(names(within(a).getAllByRole('article'))).toEqual(['選択肢：月 3 回まで', '賛成の根拠：説明しやすい', '懸念・反対：足りない部署がある', '懸念・反対：サポートが増える', '前提・事実：競合も同じ']);
    const pro = within(a).getByRole('group', { name: '賛成の根拠' });
    const con = within(a).getByRole('group', { name: '懸念・反対' });
    expect(within(pro).getByRole('heading', { level: 3 }).textContent).toBe('賛成の根拠1');
    expect(within(con).getByRole('heading', { level: 3 }).textContent).toBe('懸念・反対2');
    expect(names(within(pro).getAllByRole('article'))).toEqual(['賛成の根拠：説明しやすい']);
    expect(names(within(con).getAllByRole('article'))).toEqual(['懸念・反対：足りない部署がある', '懸念・反対：サポートが増える']);
    expect(within(a).queryByText('まだ出ていません')).toBeNull();
  });
  it('says so where no reasons came up yet', async () => {
    await show();
    const b = screen.getByRole('region', { name: '選択肢 B' });
    expect(within(b).getAllByText('まだ出ていません')).toHaveLength(2);
    expect(within(b).getAllByRole('article')).toHaveLength(1);
  });
  it('lists what else hangs on the issue below the options', async () => {
    await show();
    const pane = screen.getByRole('region', { name: '論点 2' });
    expect(names(within(pane).getAllByRole('article')).at(-1)).toBe('リスク：値上げに見える');
    expect(within(screen.getByRole('region', { name: '選択肢 B' })).queryByRole('article', { name: 'リスク：値上げに見える' })).toBeNull();
    expect(within(pane).getAllByRole('article', { name: /^選択肢/ })).toHaveLength(2);
  });
  it('lets the cards be worked on like anywhere else', async () => {
    const h = await show();
    await h.user.click(screen.getByRole('article', { name: '懸念・反対：サポートが増える' }));
    expect(h.store.getState().selection).toEqual(['c10']);
    expect(screen.getByRole('toolbar', { name: 'カードの操作' })).toBeTruthy();
  });

  describe('the rail', () => {
    it('shows the topic time against its time-box', async () => {
      await show();
      const time = within(rail()).getByRole('region', { name: '議題の時間' });
      expect(time.textContent).toContain('2:00 / 予定 8 分');
      const bar = within(time).getByRole('progressbar', { name: '予定時間に対する経過' }) as HTMLProgressElement;
      expect(bar.value).toBe(120);
      expect(bar.max).toBe(480);
    });
    it('has no bar for a topic without a time-box', async () => {
      await show([makeItem({ id: 't1', kind: 'topic', text: '雑談', status: 'active', plannedMinutes: 0 })]);
      expect(within(rail()).getByRole('region', { name: '議題の時間' })).toBeTruthy();
      expect(within(rail()).queryByRole('progressbar')).toBeNull();
    });
    it('shows what to decide next, when the AI suggested something', async () => {
      await show(board, {}, { nextUp: '上限を確定する' });
      expect(within(within(rail()).getByRole('region', { name: '次に決めるべきこと' })).getByText('上限を確定する')).toBeTruthy();
    });
    it('has no such box otherwise', async () => {
      await show();
      expect(within(rail()).queryByRole('region', { name: '次に決めるべきこと' })).toBeNull();
    });
    it('lists the checks and hints of this topic only, and jumps to their cards', async () => {
      const h = await show();
      const hints = within(rail()).getByRole('region', { name: '確認待ちと進行のヒント' });
      expect(names(within(hints).getAllByRole('region'))).toEqual(['決定の確認', '聞き取りに自信がない項目']);
      expect(within(hints).getByRole('button', { name: '時間無制限' })).toBeTruthy();
      expect(within(hints).queryByRole('button', { name: '検証に 2 週間' })).toBeNull();
      await h.user.click(within(hints).getByRole('button', { name: '時間無制限' }));
      expect(h.ui.calls).toEqual(['jump:o12']);
    });
    it('has no hint list when nothing waits', async () => {
      await show([makeItem({ id: 't1', kind: 'topic', status: 'active' }), makeItem({ id: 'i2', kind: 'issue', parentId: 't1', status: 'diverging' })]);
      expect(within(rail()).queryByRole('region', { name: '確認待ちと進行のヒント' })).toBeNull();
    });
    it('keeps score: decided, still open (tentative included), actions to do', async () => {
      await show();
      const score = within(within(rail()).getByRole('list', { name: 'ここまでの集計' })).getAllByRole('listitem');
      expect(score.map((entry) => entry.textContent)).toEqual(['1決定', '2未決', '1アクション']);
    });
  });

  describe('without an issue to show', () => {
    it('says so on an empty board, with nothing else around', async () => {
      await show([]);
      expect(screen.getByText('まだ論点が出ていません。話し始めると、ここに「いま決めようとしていること」が出ます。')).toBeTruthy();
      expect(screen.queryByText(/^議題/)).toBeNull();
      expect(within(rail()).queryByRole('region')).toBeNull();
      expect(within(rail()).getAllByRole('listitem').map((entry) => entry.textContent)).toEqual(['0決定', '0未決', '0アクション']);
      expect(screen.queryByRole('region')).toBeNull();
      expect(follow()).toBeTruthy();
    });
    it('still shows the topic being discussed and its time', async () => {
      await show([makeItem({ id: 't1', kind: 'topic', text: '近況', status: 'active', plannedMinutes: 5 })]);
      expect(screen.getByText('議題 1 ・ 近況')).toBeTruthy();
      expect(screen.getByText(/まだ論点が出ていません/)).toBeTruthy();
      expect(within(rail()).getByRole('progressbar')).toBeTruthy();
    });
  });
  it('falls back to the topic being discussed for an issue that belongs to none', async () => {
    await show([makeItem({ id: 't1', kind: 'topic', text: '近況', status: 'active' }), makeItem({ id: 'i2', kind: 'issue', text: '宙に浮いた論点', status: 'diverging' })], { prepare: (store) => store.pinFocus('i2') });
    expect(screen.getByRole('heading', { level: 3, name: '宙に浮いた論点' })).toBeTruthy();
    expect(screen.getByText('議題 1 ・ 近況')).toBeTruthy();
  });
});
