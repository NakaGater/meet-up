// @vitest-environment jsdom
import { screen, within } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { makeEvent } from '../../harness.test.kit.js';
import { board, card, showMap, type MapHarness } from './map.test.kit.js';

const bar = (): HTMLElement => screen.getByRole('group', { name: '選択中のカード' });
const full = async (options: Parameters<typeof showMap>[1] = {}): Promise<MapHarness> => {
  const h = await showMap(board(), options);
  await h.user.click(screen.getByRole('button', { name: /表示倍率/ }));
  return h;
};
const offered = (form: HTMLElement): Array<string | null> => within(within(form).getByLabelText('種類')).getAllByRole('option').map((option) => option.textContent);
const openAdd = async (h: MapHarness, label: string): Promise<HTMLElement> => {
  await h.user.click(within(bar()).getByRole('button', { name: label }));
  return within(bar()).getByRole('form', { name: label });
};

describe('MapView: adding a card under the selected one', () => {
  it('offers what fits under an option, with the text field focused', async () => {
    const h = await full();
    await h.user.click(card('選択肢：一斉リリース'));
    const form = await openAdd(h, '「一斉リリース」に追加');
    expect(offered(form)).toEqual(['賛成の根拠', '懸念・反対']);
    expect(document.activeElement).toBe(within(form).getByLabelText('内容'));
  });

  it('adds it, selects it and gives the keyboard back to the map', async () => {
    const h = await full();
    await h.user.click(card('選択肢：一斉リリース'));
    const form = await openAdd(h, '「一斉リリース」に追加');
    await h.user.selectOptions(within(form).getByLabelText('種類'), '懸念・反対');
    await h.user.type(within(form).getByLabelText('内容'), ' 費用がかさむ {Enter}');
    await h.tick();
    expect(h.ops()).toEqual([{ op: 'add', kind: 'con', text: '費用がかさむ', parentId: 'i301' }]);
    const added = card('懸念・反対：費用がかさむ');
    expect(h.store.getState().selection).toEqual([added.getAttribute('data-id')]);
    expect(added.getAttribute('data-selected')).toBe('true');
    expect(screen.queryByRole('form')).toBeNull();
    expect(document.activeElement).toBe(h.region);
    expect(within(bar()).queryByRole('button', { name: /に追加/ })).toBeNull();
  });

  it('offers what fits under an issue and under a topic', async () => {
    const h = await full();
    await h.user.click(screen.getByRole('heading', { name: 'いつ出すか' }));
    expect(offered(await openAdd(h, '「いつ出すか」に追加'))).toEqual(['選択肢', '未決', 'アクション', '前提・事実', 'リスク', 'パーキングロット', 'メモ']);
    await h.user.click(screen.getByRole('heading', { name: 'リリース日' }));
    const form = await openAdd(h, '「リリース日」に追加');
    expect(offered(form)).toEqual(['論点', '未決', 'アクション', '前提・事実', 'リスク', 'パーキングロット', 'メモ']);
    await h.user.type(within(form).getByLabelText('内容'), '価格はどうするか{Enter}');
    await h.tick();
    expect(h.ops()).toEqual([{ op: 'add', kind: 'issue', text: '価格はどうするか', parentId: 'i101' }]);
    expect(h.store.getState().selection).toHaveLength(1);
    expect(h.store.getState().selection).not.toContain('i101');
  });

  it('cancels with Escape or the cancel button without sending anything', async () => {
    const h = await full();
    await h.user.click(card('選択肢：一斉リリース'));
    const form = await openAdd(h, '「一斉リリース」に追加');
    await h.user.type(within(form).getByLabelText('内容'), '途中');
    await h.user.keyboard('{Escape}');
    expect(screen.queryByRole('form')).toBeNull();
    expect(document.activeElement).toBe(h.region);
    expect(h.store.getState().selection).toEqual(['i301']);
    await openAdd(h, '「一斉リリース」に追加');
    await h.user.click(within(bar()).getByRole('button', { name: 'キャンセル' }));
    expect(screen.queryByRole('form')).toBeNull();
    expect(document.activeElement).toBe(h.region);
    expect(h.ops()).toEqual([]);
  });

  it('keeps the form and reports when saving fails', async () => {
    const h = await full();
    await h.user.click(card('選択肢：一斉リリース'));
    const form = await openAdd(h, '「一斉リリース」に追加');
    h.backend.fail.ops = 500;
    await h.user.type(within(form).getByLabelText('内容'), '残る{Enter}');
    await h.tick();
    expect((within(bar()).getByLabelText('内容') as HTMLInputElement).value).toBe('残る');
    expect(h.store.getState().notices).toHaveLength(1);
    expect(h.store.getState().selection).toEqual(['i301']);
  });

  it('is not offered for cards that cannot have children or for several cards', async () => {
    const h = await full();
    await h.user.click(card('賛成の根拠：露出が大きい'));
    expect(within(bar()).queryByRole('button', { name: /に追加/ })).toBeNull();
    await h.user.click(card('選択肢：一斉リリース'));
    expect(within(bar()).getByRole('button', { name: '「一斉リリース」に追加' })).toBeTruthy();
    await h.user.keyboard('{Shift>}');
    await h.user.click(card('選択肢：段階リリース'));
    await h.user.keyboard('{/Shift}');
    expect(within(bar()).getByText('2 件選択')).toBeTruthy();
    expect(within(bar()).queryByRole('button', { name: /に追加/ })).toBeNull();
  });

  it('is not offered while replaying the past', async () => {
    const items = board();
    const h = await showMap(items, {
      prepare: async (store, backend) => {
        backend.events.push(makeEvent(1, items), makeEvent(2, []));
        await store.loadEvents();
        store.replayTo(1);
      },
    });
    await h.user.click(card('選択肢：一斉リリース'));
    expect(within(bar()).queryByRole('button', { name: /に追加/ })).toBeNull();
  });
});
