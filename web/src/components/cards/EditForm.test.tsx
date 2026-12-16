// @vitest-environment jsdom
import { fireEvent, screen, within } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import type { BoardItem } from '../../../../src/core/types.js';
import { makeItem, makeSnapshot, renderBoard } from '../../harness.test.kit.js';
import { TEXT } from '../../store.js';
import { Card } from './Card.js';
import { EditForm } from './EditForm.js';

const edit = (items: BoardItem[], id: string) =>
  renderBoard((ctx) => <Card item={ctx.model.items.find((item) => item.id === id) as BoardItem} ctx={ctx} />, makeSnapshot(items), { prepare: (store) => store.startEdit(id) });
const field = (name: string): HTMLInputElement => screen.getByLabelText(name) as HTMLInputElement;

describe('EditForm', () => {
  it('still opens for a card that just left the board (no options to offer)', async () => {
    const gone = makeItem({ id: 'gone', kind: 'issue', status: 'diverging', text: '消えた論点' });
    await renderBoard((ctx) => <EditForm item={gone} ctx={ctx} />, makeSnapshot([makeItem({ id: 'i201', kind: 'fact' })]));
    expect(field('内容').value).toBe('消えた論点');
  });
  it('gives an unknown speaker a labelled placeholder, and each person their own colour', async () => {
    const { Avatar } = await import('./parts.js');
    await renderBoard(() => (
      <p>
        <Avatar name="" />
        <Avatar name="佐藤" />
        <Avatar name="鈴木" />
      </p>
    ));
    expect(screen.getByTitle('話者不明').textContent).toBe('?');
    const hue = (name: string): string => screen.getByTitle(name).style.getPropertyValue('--h');
    expect(hue('佐藤')).not.toBe('');
    expect(hue('佐藤')).not.toBe(hue('鈴木'));
  });

  it('opens on the words of the card, with the caret in them', async () => {
    await edit([makeItem({ id: 'i101', kind: 'fact', text: '転換率は 4%' })], 'i101');
    expect(document.activeElement).toBe(field('内容'));
    expect(field('内容').selectionStart).toBe(field('内容').selectionEnd);
  });
  it('selects the placeholder of a fresh note, so typing replaces it', async () => {
    const { user } = await edit([makeItem({ id: 'i101', kind: 'note', text: 'メモ', origin: 'human' })], 'i101');
    const box = field('内容');
    expect(document.activeElement).toBe(box);
    expect([box.selectionStart, box.selectionEnd]).toEqual([0, 2]);
    await user.keyboard('決まったこと');
    expect(box.value).toBe('決まったこと');
  });
  it('selects nothing in a note that already says something else, or in another kind that says メモ', async () => {
    await edit([makeItem({ id: 'i101', kind: 'note', text: '議事の補足', origin: 'human' })], 'i101');
    expect(field('内容').selectionStart).toBe(field('内容').selectionEnd);
  });
  it('does not select メモ on a card that is not a note', async () => {
    await edit([makeItem({ id: 'i101', kind: 'fact', text: 'メモ' })], 'i101');
    expect(field('内容').selectionStart).toBe(field('内容').selectionEnd);
  });
  it('offers the fields of the kind, filled in', async () => {
    await edit([makeItem({ id: 'i101', kind: 'action_item', status: 'todo', text: '見積もりを依頼', detail: '2 社', owner: '高橋', due: '11/6' })], 'i101');
    const form = screen.getByRole('form', { name: 'アクションを編集' });
    expect(within(form).getAllByRole('textbox').map((box) => (box as HTMLInputElement).value)).toEqual(['見積もりを依頼', '2 社', '高橋', '11/6']);
    expect(field('内容').value).toBe('見積もりを依頼');
    expect(field('補足').value).toBe('2 社');
    expect(field('担当').value).toBe('高橋');
    expect(field('期限').value).toBe('11/6');
    expect(field('状態').value).toBe('todo');
    expect(within(field('状態')).getAllByRole('option').map((option) => option.textContent)).toEqual(['未完了', '完了']);
  });

  it('saves only what changed as one update and closes', async () => {
    const h = await edit([makeItem({ id: 'i101', kind: 'action_item', status: 'todo', text: '旧', version: 3 })], 'i101');
    await h.user.clear(field('内容'));
    await h.user.type(field('内容'), '新しい内容');
    await h.user.type(field('担当'), '鈴木');
    await h.user.selectOptions(field('状態'), '完了');
    await h.user.click(screen.getByRole('button', { name: '保存' }));
    expect(h.ops()).toEqual([{ op: 'update', id: 'i101', baseVersion: 3, fields: { text: '新しい内容', status: 'done', owner: '鈴木' } }]);
    await h.settle();
    expect(screen.queryByRole('form')).toBeNull();
    expect(screen.getByText('新しい内容')).toBeTruthy();
  });

  it('submits with Enter in a single-line field and does not reload the page', async () => {
    const h = await edit([makeItem({ id: 'i101', kind: 'action_item', status: 'todo' })], 'i101');
    const submits: boolean[] = [];
    h.container.addEventListener('submit', (event) => submits.push(event.defaultPrevented));
    await h.user.type(field('担当'), '鈴木{Enter}');
    expect(h.ops()).toEqual([{ op: 'update', id: 'i101', baseVersion: 1, fields: { owner: '鈴木' } }]);
    expect(submits).toEqual([true]);
  });

  it('closes without a request when nothing changed', async () => {
    const h = await edit([makeItem({ id: 'i301', kind: 'fact' })], 'i301');
    await h.user.click(screen.getByRole('button', { name: '保存' }));
    expect(h.ops()).toEqual([]);
    expect(screen.queryByRole('form')).toBeNull();
  });

  it('cancels with the button and with Escape, sending nothing', async () => {
    const h = await edit([makeItem({ id: 'i301', kind: 'fact' })], 'i301');
    await h.user.type(field('内容'), '書きかけ');
    await h.user.keyboard('a{Escape}');
    expect(screen.queryByRole('form')).toBeNull();
    expect(h.ops()).toEqual([]);
    expect(screen.getByText('item i301')).toBeTruthy();
  });

  it('stays open with my words after a conflict, and saving again overwrites knowingly', async () => {
    const item = makeItem({ id: 'i301', kind: 'fact', text: '元の文言' });
    const h = await edit([item], 'i301');
    h.backend.changeSilently([{ ...item, text: '他の人の文言', version: 2 }]);
    await h.user.clear(field('内容'));
    await h.user.type(field('内容'), '私の文言');
    await h.user.click(screen.getByRole('button', { name: '保存' }));
    await h.settle();
    expect(h.store.getState().notices.map((notice) => notice.text)).toEqual([TEXT.conflict]);
    expect(field('内容').value).toBe('私の文言');
    await h.user.click(screen.getByRole('button', { name: '保存' }));
    await h.settle();
    expect(h.ops()[1]).toEqual({ op: 'update', id: 'i301', baseVersion: 2, fields: { text: '私の文言' } });
    expect(screen.queryByRole('form')).toBeNull();
    expect(screen.getByText('私の文言')).toBeTruthy();
  });

  it('cannot be saved twice while the request is under way', async () => {
    const h = await edit([makeItem({ id: 'i301', kind: 'fact' })], 'i301');
    await h.user.type(field('補足'), 'x');
    let release: () => void = () => undefined;
    const original = h.backend.fetch;
    h.backend.fetch = async (url, init) => {
      await new Promise<void>((resolve) => (release = resolve));
      return original(url, init);
    };
    const save = screen.getByRole('button', { name: '保存' }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    fireEvent.submit(screen.getByRole('form'));
    await h.settle();
    expect(save.disabled).toBe(true);
    release();
    await h.settle();
    expect(screen.queryByRole('form')).toBeNull();
  });

  it('re-enables saving after a failure', async () => {
    const h = await edit([makeItem({ id: 'i301', kind: 'fact' })], 'i301');
    h.backend.fail.ops = 500;
    await h.user.type(field('補足'), 'x');
    await h.user.click(screen.getByRole('button', { name: '保存' }));
    await h.settle();
    expect((screen.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByRole('form')).toBeTruthy();
  });

  it('edits a topic: status and time-box', async () => {
    const h = await edit([makeItem({ id: 'i1001', kind: 'topic', status: 'pending', plannedMinutes: 10 })], 'i1001');
    expect(within(field('状態')).getAllByRole('option').map((option) => option.textContent)).toEqual(['これから', '議論中', '済']);
    const minutes = field('予定時間（分）');
    expect(minutes.type).toBe('number');
    expect([minutes.min, minutes.max, minutes.value]).toEqual(['0', '600', '10']);
    await h.user.clear(minutes);
    await h.user.type(minutes, '25');
    await h.user.selectOptions(field('状態'), '議論中');
    await h.user.click(screen.getByRole('button', { name: '保存' }));
    expect(h.ops()).toEqual([{ op: 'update', id: 'i1001', baseVersion: 1, fields: { status: 'active', plannedMinutes: '25' } }]);
  });

  it('edits an issue: relation of the options, axis, decision and reason', async () => {
    const items = [
      makeItem({ id: 'i1', kind: 'issue', status: 'converging', optionMode: 'any', text: 'いつ出すか' }),
      makeItem({ id: 'i602', kind: 'option', parentId: 'i1', text: '案A' }),
      makeItem({ id: 'i603', kind: 'option', parentId: 'i1', text: '案B' }),
      makeItem({ id: 'i704', kind: 'pro', parentId: 'i1', text: '根拠' }),
    ];
    const h = await renderBoard((ctx) => <EditForm item={ctx.model.items[0] as BoardItem} ctx={ctx} />, makeSnapshot(items));
    expect(screen.getByRole('form', { name: '論点を編集' })).toBeTruthy();
    expect(within(field('選択肢の関係')).getAllByRole('option').map((option) => option.textContent)).toEqual(['未設定', '排反・どれか 1 つ', '両立可・組み合わせられる']);
    expect(field('選択肢の関係').value).toBe('any');
    const chosen = screen.getByRole('group', { name: '決定した選択肢' });
    expect(within(chosen).getAllByRole('checkbox').map((box) => (box as HTMLInputElement).checked)).toEqual([false, false]);
    await h.user.click(within(chosen).getByRole('checkbox', { name: '案B' }));
    await h.user.click(within(chosen).getByRole('checkbox', { name: '案A' }));
    expect(within(chosen).getAllByRole('checkbox').map((box) => (box as HTMLInputElement).checked)).toEqual([true, true]);
    await h.user.click(within(chosen).getByRole('checkbox', { name: '案B' }));
    await h.user.selectOptions(field('選択肢の関係'), '排反・どれか 1 つ');
    await h.user.selectOptions(field('状態'), '決定');
    await h.user.type(field('対立軸'), '速さ vs 質');
    await h.user.type(field('決定の理由'), '品質を優先');
    await h.user.click(screen.getByRole('button', { name: '保存' }));
    expect(h.ops()).toEqual([
      { op: 'update', id: 'i1', baseVersion: 1, fields: { status: 'decided', optionMode: 'xor', axis: '速さ vs 質', chosen: 'i602', rationale: '品質を優先' } },
    ]);
  });

  it('shows the options already chosen as checked', async () => {
    const items = [makeItem({ id: 'i1', kind: 'issue', status: 'decided', chosen: ['i603'] }), makeItem({ id: 'i602', kind: 'option', parentId: 'i1' }), makeItem({ id: 'i603', kind: 'option', parentId: 'i1' })];
    await edit(items, 'i1');
    expect(screen.getAllByRole('checkbox').map((box) => (box as HTMLInputElement).checked)).toEqual([false, true]);
  });

  it('edits an option: why it was dropped, and who proposed it', async () => {
    const h = await edit([makeItem({ id: 'i1', kind: 'issue' }), makeItem({ id: 'i602', kind: 'option', parentId: 'i1', status: 'open' })], 'i602');
    expect(within(field('状態')).getAllByRole('option').map((option) => option.textContent)).toEqual(['検討中', '不採用', '撤回']);
    await h.user.selectOptions(field('状態'), '不採用');
    await h.user.type(field('不採用・撤回の理由'), '高い');
    await h.user.type(field('発言者'), '伊藤');
    await h.user.click(screen.getByRole('button', { name: '保存' }));
    expect(h.ops()).toEqual([{ op: 'update', id: 'i602', baseVersion: 1, fields: { status: 'rejected', rejectedReason: '高い', speaker: '伊藤' } }]);
  });

  it('bounds the input lengths like the server does', async () => {
    await edit([makeItem({ id: 'i1', kind: 'issue' }), makeItem({ id: 'i602', kind: 'option', parentId: 'i1' })], 'i602');
    expect(field('内容').maxLength).toBe(500);
    expect(field('補足').maxLength).toBe(2000);
    expect(field('不採用・撤回の理由').maxLength).toBe(500);
    expect(field('発言者').maxLength).toBe(100);
    expect(field('内容').tagName).toBe('TEXTAREA');
    expect(field('発言者').tagName).toBe('INPUT');
    expect(field('発言者').type).toBe('text');
  });
  it('bounds the decision reason', async () => {
    await edit([makeItem({ id: 'i1', kind: 'issue' })], 'i1');
    expect(field('決定の理由').maxLength).toBe(2000);
    expect(field('対立軸').maxLength).toBe(100);
  });

  describe('someone else saves the card while the editor is open', () => {
    const base = makeItem({ id: 'i101', kind: 'fact', text: '元の文言', detail: '元の補足', origin: 'human', lockedFields: [] });
    const theirs = (over: Partial<BoardItem>): BoardItem => ({ ...base, version: 2, updatedBy: '佐藤', ...over });
        const alerts = (h: { store: { getState(): { notices: Array<{ tone: string; text: string }> } } }): string[] => h.store.getState().notices.filter((notice) => notice.tone === 'alert').map((notice) => notice.text);
    const save = async (h: { user: { click(element: Element): Promise<void> } }): Promise<void> => h.user.click(screen.getByRole('button', { name: '保存' }));

    it('does not overwrite their change: the user sees the conflict alert, keeps the typed words, and sees what the other person saved', async () => {
      const h = await edit([base], 'i101');
      await h.user.clear(field('内容'));
      await h.user.type(field('内容'), '私の文言');
      h.backend.change([theirs({ text: '佐藤さんの文言' })]);
      await h.settle();
      await save(h);
      await h.settle();
      expect(alerts(h)).toContain(TEXT.conflict);
      expect(h.backend.snapshot.items[0]?.text).toBe('佐藤さんの文言');
      expect(h.store.getState().editing).toBe('i101');
      expect(field('内容').value).toBe('私の文言');
      const seen = screen.getByRole('group', { name: '他の参加者の変更' });
      expect(within(seen).getByText('内容：佐藤さんの文言')).toBeTruthy();
      expect(within(seen).getByText('他の参加者が先に保存した内容です。保存すると、あなたの入力で上書きされます。')).toBeTruthy();
    });

    it('saves against the newer version once the user chose to go on, changing only what they changed', async () => {
      const h = await edit([base], 'i101');
      await h.user.clear(field('補足'));
      await h.user.type(field('補足'), '私の補足');
      h.backend.change([theirs({ text: '佐藤さんの文言' })]);
      await h.settle();
      await save(h);
      await h.settle();
      expect(alerts(h)).toContain(TEXT.conflict);
      // Their words in the field the user did not touch are shown, not reverted.
      expect(field('内容').value).toBe('佐藤さんの文言');
      expect(field('補足').value).toBe('私の補足');
      await save(h);
      await h.settle();
      expect(h.backend.snapshot.items[0]).toMatchObject({ text: '佐藤さんの文言', detail: '私の補足', version: 3 });
      expect(h.store.getState().editing).toBe('');
    });

    it('lets the user take the other person\'s words instead', async () => {
      const h = await edit([base], 'i101');
      await h.user.clear(field('内容'));
      await h.user.type(field('内容'), '私の文言');
      h.backend.change([theirs({ text: '佐藤さんの文言' })]);
      await h.settle();
      await save(h);
      await h.settle();
      await h.user.click(screen.getByRole('button', { name: '最新の内容を取り込む' }));
      expect(field('内容').value).toBe('佐藤さんの文言');
      expect(screen.queryByRole('group', { name: '他の参加者の変更' })).toBeNull();
      await save(h);
      expect(h.store.getState().editing).toBe('');
      expect(h.backend.snapshot.items[0]).toMatchObject({ text: '佐藤さんの文言', version: 2 });
    });

    it('says so when the other person made the same change', async () => {
      const h = await edit([base], 'i101');
      await h.user.clear(field('内容'));
      await h.user.type(field('内容'), '同じ文言');
      h.backend.change([theirs({ text: '同じ文言' })]);
      await h.settle();
      await save(h);
      await h.settle();
      const seen = screen.getByRole('group', { name: '他の参加者の変更' });
      expect(within(seen).getByText('他の参加者の変更を取り込みました。')).toBeTruthy();
      expect(within(seen).queryByRole('button')).toBeNull();
    });

    it('still saves at once when nobody else touched the card', async () => {
      const h = await edit([base], 'i101');
      await h.user.type(field('内容'), '！');
      await save(h);
      await h.settle();
      expect(h.backend.snapshot.items[0]?.text).toBe('元の文言！');
      expect(alerts(h)).toEqual([]);
    });
  });
});
