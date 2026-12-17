// @vitest-environment jsdom
import { cleanup, screen, within } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import type { BoardItem } from '../../../../src/core/types.js';
import { makeEvent, makeItem, makeSnapshot, renderBoard, type BoardOptions } from '../../harness.test.kit.js';
import { DecisionFooter, IssueHeader } from './Issue.js';

const show = (items: BoardItem[], options: BoardOptions = {}, onSelect?: (event: MouseEvent) => void) =>
  renderBoard(
    (ctx) => {
      const item = ctx.model.items.find((candidate) => candidate.id === 'i2') as BoardItem;
      return (
        <section>
          <IssueHeader item={item} ctx={ctx} {...(onSelect ? { onSelect } : {})} />
          <DecisionFooter item={item} ctx={ctx} />
        </section>
      );
    },
    makeSnapshot(items),
    options,
  );
const issue = (over: Partial<BoardItem> = {}) => makeItem({ id: 'i2', kind: 'issue', status: 'diverging', text: 'いつ告知を出すか', ...over });
const first = makeItem({ id: 'i1', kind: 'issue' });

describe('IssueHeader', () => {
  it('shows number, state and the question', async () => {
    await show([first, issue()]);
    expect(screen.getByText('論点 2')).toBeTruthy();
    expect(screen.getByText('発散中')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 3, name: 'いつ告知を出すか' })).toBeTruthy();
  });

  it.each([
    ['converging', '収束中'],
    ['tentative', '仮決定'],
    ['decided', '決定'],
    ['deferred', '持ち越し'],
  ] as const)('names the state %s', async (status, label) => {
    await show([issue({ status, detail: 'x' })]);
    expect(within(screen.getByRole('group', { name: '論点の見出し：いつ告知を出すか' })).getAllByText(label).length).toBeGreaterThan(0);
  });

  it.each([
    ['xor', '排反・どれか 1 つ'],
    ['any', '両立可・組み合わせられる'],
  ] as const)('says how the options relate (%s)', async (optionMode, label) => {
    await show([issue({ optionMode })]);
    expect(screen.getByText(label)).toBeTruthy();
  });
  it('says nothing about the relation when unknown, and shows no axis or suggestion by default', async () => {
    await show([issue()]);
    expect(screen.queryByText(/排反|両立可/)).toBeNull();
    expect(screen.queryByText(/対立軸/)).toBeNull();
    expect(screen.queryByRole('note')).toBeNull();
  });
  it('names the axis of disagreement', async () => {
    await show([issue({ axis: '商機 vs 品質' })]);
    expect(screen.getByText('対立軸：商機 vs 品質')).toBeTruthy();
  });

  it('shows the AI suggestion to reconsider and lets a human dismiss it', async () => {
    const h = await show([issue({ status: 'decided', reconsider: '前提の日数が変わりました', version: 6 })]);
    const note = screen.getByRole('note');
    expect(note.textContent).toContain('再検討の提案：');
    expect(note.textContent).toContain('前提の日数が変わりました');
    await h.user.click(within(note).getByRole('button', { name: '提案を閉じる' }));
    expect(h.ops()).toEqual([{ op: 'dismiss_reconsider', id: 'i2', baseVersion: 6 }]);
    await h.settle();
    expect(screen.queryByRole('note')).toBeNull();
  });

  it('links to the evidence and carries the edit marks', async () => {
    const h = await show([issue({ evidence: ['s1'], lockedFields: ['text'] })]);
    expect(screen.getByText('編集済み')).toBeTruthy();
    await h.user.click(screen.getByRole('button', { name: /根拠の発話を見る/ }));
    expect(h.store.getState().panel).toBe('transcript');
  });

  it('selects on click or Enter and offers the toolbar', async () => {
    const h = await show([issue({ version: 2 })]);
    expect(screen.queryByRole('toolbar')).toBeNull();
    screen.getByRole('group', { name: '論点の見出し：いつ告知を出すか' }).focus();
    await h.user.keyboard('x');
    expect(h.store.getState().selection).toEqual([]);
    await h.user.keyboard('{Enter}');
    expect(h.store.getState().selection).toEqual(['i2']);
    h.store.select([]);
    await h.settle();
    await h.user.click(screen.getByRole('heading', { level: 3 }));
    expect(h.store.getState().selection).toEqual(['i2']);
    await h.user.click(within(screen.getByRole('toolbar', { name: 'カードの操作' })).getByRole('button', { name: '削除' }));
    expect(h.ops()).toEqual([{ op: 'delete', id: 'i2', baseVersion: 2 }]);
  });

  it('lets the host take over selection', async () => {
    const clicks: string[] = [];
    const h = await show([issue()], {}, (event) => clicks.push(event.type));
    await h.user.click(screen.getByRole('heading', { level: 3 }));
    expect(clicks).toEqual(['click']);
    expect(h.store.getState().selection).toEqual([]);
  });

  it('opens the inline editor on double-click, replacing the header', async () => {
    const h = await show([issue()]);
    await h.user.dblClick(screen.getByRole('heading', { level: 3 }));
    expect(screen.getByRole('form', { name: '論点を編集' })).toBeTruthy();
    expect(screen.queryByRole('heading', { level: 3 })).toBeNull();
    await h.user.click(screen.getByRole('button', { name: 'キャンセル' }));
    expect(screen.getByRole('heading', { level: 3 })).toBeTruthy();
  });
});

describe('DecisionFooter', () => {
  const options = [makeItem({ id: 'o3', kind: 'option', parentId: 'i2', text: '11/24 に段階リリース' }), makeItem({ id: 'o4', kind: 'option', parentId: 'i2', text: '12/1 に一斉' })];

  it('is absent while the issue is undecided', async () => {
    await show([issue({ status: 'converging', rationale: '理由はあるが未決' }), ...options]);
    expect(screen.queryByText(/理由：/)).toBeNull();
    expect(screen.queryByRole('group', { name: '決定の確認' })).toBeNull();
  });

  it('shows a confirmed decision: what, who confirmed, why — and no chip', async () => {
    await show([issue({ status: 'decided', chosen: ['o3'], rationale: '品質を守れる', confirmedBy: '高橋' }), ...options]);
    expect(screen.getByText('11/24 に段階リリース')).toBeTruthy();
    expect(screen.getByText('高橋が確定')).toBeTruthy();
    expect(screen.getByText('理由：品質を守れる')).toBeTruthy();
    expect(screen.queryByRole('group', { name: '決定の確認' })).toBeNull();
    expect(screen.getAllByText('決定')).toHaveLength(2);
    expect(screen.queryByText('仮決定')).toBeNull();
  });

  it('omits the confirmer and the reason when there are none', async () => {
    await show([issue({ status: 'decided', chosen: ['o3'] }), ...options]);
    expect(screen.queryByText(/が確定/)).toBeNull();
    expect(screen.queryByText(/理由：/)).toBeNull();
  });

  it('asks to confirm a tentative decision: 確定 makes it a decision', async () => {
    const h = await show([issue({ status: 'tentative', chosen: ['o3'], version: 5 }), ...options]);
    expect(screen.getAllByText('仮決定')).toHaveLength(2);
    const chip = screen.getByRole('group', { name: '決定の確認' });
    expect(within(chip).getByText('これは決定で合っていますか？')).toBeTruthy();
    await h.user.click(within(chip).getByRole('button', { name: '確定' }));
    expect(h.ops()).toEqual([{ op: 'confirm', id: 'i2', baseVersion: 5 }]);
    await h.settle();
    expect(screen.getByText('田中が確定')).toBeTruthy();
    expect(screen.queryByRole('group', { name: '決定の確認' })).toBeNull();
  });

  it('まだ sends the tentative decision back', async () => {
    const h = await show([issue({ status: 'tentative', chosen: ['o3'] }), ...options]);
    await h.user.click(screen.getByRole('button', { name: 'まだ' }));
    expect(h.ops()).toEqual([{ op: 'reject', id: 'i2', baseVersion: 1 }]);
    await h.settle();
    expect(screen.getByText('収束中')).toBeTruthy();
    expect(screen.queryByText('11/24 に段階リリース')).toBeNull();
  });

  it('a confirmed decision can be reopened: 決定を見直す sends it back to the discussion', async () => {
    const h = await show([issue({ status: 'decided', chosen: ['o3'], rationale: '品質を守れる', confirmedBy: '高橋', version: 7 }), ...options]);
    await h.user.click(screen.getByRole('button', { name: '決定を見直す' }));
    expect(h.ops()).toEqual([{ op: 'update', id: 'i2', baseVersion: 7, fields: { status: 'converging' } }]);
    await h.settle();
    expect(screen.getByText('収束中')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '決定を見直す' })).toBeNull();
  });

  it('only a confirmed decision offers 決定を見直す, and not while replaying the past', async () => {
    await show([issue({ status: 'tentative', chosen: ['o3'] }), ...options]);
    expect(screen.queryByRole('button', { name: '決定を見直す' })).toBeNull();
    cleanup();
    const past = issue({ status: 'decided', chosen: ['o3'] });
    await show([past, ...options], {
      prepare: async (store, backend) => {
        backend.events = [makeEvent(1, [past, ...options])];
        await store.loadEvents();
        store.replayTo(1);
      },
    });
    const reopen = screen.getByRole('button', { name: '決定を見直す' }) as HTMLButtonElement;
    expect(reopen.disabled).toBe(true);
    expect(reopen.title).toBe('決定を取り消して、議論中（収束中）に戻します');
  });

  it('cannot be confirmed while replaying the past', async () => {
    const past = issue({ status: 'tentative', detail: '直接の決定', reconsider: '考え直しては' });
    await show([past], {
      prepare: async (store, backend) => {
        backend.events = [makeEvent(1, [past])];
        await store.loadEvents();
        store.replayTo(1);
      },
    });
    expect(screen.getByText('直接の決定')).toBeTruthy();
    expect((screen.getByRole('button', { name: '確定' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'まだ' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '提案を閉じる' }) as HTMLButtonElement).disabled).toBe(true);
  });
  it('the suggestion can be dismissed on the live board', async () => {
    await show([issue({ status: 'decided', reconsider: '考え直しては' })]);
    expect((screen.getByRole('button', { name: '提案を閉じる' }) as HTMLButtonElement).disabled).toBe(false);
  });
});
