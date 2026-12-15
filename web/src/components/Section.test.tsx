// @vitest-environment jsdom
import { screen, waitFor, within } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import type { BoardItem } from '../../../src/core/types.js';
import { makeItem, makePatch, makeSnapshot, renderApp } from '../harness.test.kit.js';

const region = (name: string) => within(screen.getByRole('region', { name }));
const row = (name: string) => within(screen.getByRole('listitem', { name }));
const button = (scope: ReturnType<typeof within>, name: string) => scope.getByRole('button', { name }) as HTMLButtonElement;

const BOARD: BoardItem[] = [
  makeItem({ id: 'i1', kind: 'topic', status: 'done', text: '採用計画' }),
  makeItem({ id: 'i2', kind: 'topic', status: 'active', text: '予算' }),
  makeItem({ id: 'i3', kind: 'topic', status: 'pending', text: 'その他' }),
  makeItem({ id: 'i4', kind: 'decision', text: '2名採用する', detail: '4月入社を目標', topicId: 'i1' }),
  makeItem({ id: 'i5', kind: 'open_question', status: 'open', text: '予算の上限は?' }),
  makeItem({ id: 'i6', kind: 'open_question', status: 'resolved', text: '会議室は?', origin: 'human' }),
  makeItem({ id: 'i7', kind: 'action_item', status: 'todo', text: '求人票を書く', owner: '佐藤', due: '来週金曜', topicId: 'i1' }),
  makeItem({ id: 'i8', kind: 'action_item', status: 'done', text: '議事録共有' }),
  makeItem({ id: 'i9', kind: 'decision', text: '取り消された決定', deleted: true }),
];

describe('board sections', () => {
  it('shows topics as a progress list with status and a done/total indicator', async () => {
    await renderApp({ snapshot: makeSnapshot(BOARD) });
    const topics = region('進捗');
    expect(topics.getAllByRole('listitem').map((li) => li.getAttribute('aria-label'))).toEqual(['採用計画', '予算', 'その他']);
    expect(row('採用計画').getByText('完了')).toBeTruthy();
    expect(row('予算').getByText('議論中')).toBeTruthy();
    expect(row('その他').getByText('未着手')).toBeTruthy();
    expect(topics.getByText('1/3 完了')).toBeTruthy();
    const bar = topics.getByRole('progressbar', { name: '進捗率' }) as HTMLProgressElement;
    expect(bar.value).toBe(1);
    expect(bar.max).toBe(3);
  });

  it('shows decisions, open questions and action items in their own sections', async () => {
    await renderApp({ snapshot: makeSnapshot(BOARD) });
    expect(region('決定事項').getAllByRole('listitem').map((li) => li.getAttribute('aria-label'))).toEqual(['2名採用する']);
    expect(region('未決事項').getAllByRole('listitem').map((li) => li.getAttribute('aria-label'))).toEqual(['予算の上限は?', '会議室は?']);
    expect(region('アクションアイテム').getAllByRole('listitem').map((li) => li.getAttribute('aria-label'))).toEqual(['求人票を書く', '議事録共有']);
    expect(screen.queryByText('取り消された決定')).toBeNull();
  });

  it('shows the details of an item: status, detail, topic, owner, due and who created it', async () => {
    await renderApp({ snapshot: makeSnapshot(BOARD) });
    const decision = row('2名採用する');
    expect(decision.getByText('決定')).toBeTruthy();
    expect(decision.getByText('4月入社を目標')).toBeTruthy();
    expect(decision.getByText('トピック: 採用計画')).toBeTruthy();
    expect(decision.getByText('AI作成')).toBeTruthy();

    const action = row('求人票を書く');
    expect(action.getByText('未完了')).toBeTruthy();
    expect(action.getByText('担当: 佐藤')).toBeTruthy();
    expect(action.getByText('期限: 来週金曜')).toBeTruthy();
    expect(action.getByText('トピック: 採用計画')).toBeTruthy();

    expect(row('会議室は?').getByText('解決済み')).toBeTruthy();
    expect(row('会議室は?').getByText('手動追加')).toBeTruthy();
    expect(row('予算の上限は?').getByText('未決')).toBeTruthy();
    expect(row('議事録共有').getByText('完了')).toBeTruthy();
  });

  it('says when a section has nothing yet', async () => {
    await renderApp({ snapshot: makeSnapshot([makeItem({ id: 'i1', text: '決定A' })]) });
    expect(region('決定事項').queryByText('まだありません')).toBeNull();
    for (const name of ['進捗', '未決事項', 'アクションアイテム']) {
      expect(region(name).getByText('まだありません')).toBeTruthy();
    }
    expect(region('進捗').getByText('0/0 完了')).toBeTruthy();
  });

  it('marks items a human has edited and gives them back to the AI on request', async () => {
    const app = await renderApp({
      snapshot: makeSnapshot([
        makeItem({ id: 'i1', text: '手直しした決定', version: 4, lockedFields: ['text', 'detail'] }),
        makeItem({ id: 'i2', text: 'AIのままの決定' }),
      ]),
    });
    expect(row('手直しした決定').getByText('手動編集済み')).toBeTruthy();
    expect(row('AIのままの決定').queryByText('手動編集済み')).toBeNull();
    expect(row('AIのままの決定').queryByRole('button', { name: 'AIに戻す' })).toBeNull();

    app.server.onOp = () => ({ status: 200, outcome: { ok: true, item: makeItem({ id: 'i1', text: '手直しした決定', version: 5 }) } });
    await app.user.click(button(row('手直しした決定'), 'AIに戻す'));

    expect(app.server.ops).toEqual([
      { editor: '田中', op: { op: 'unlock', id: 'i1', baseVersion: 4, fields: ['text', 'detail'] } },
    ]);
    await waitFor(() => expect(row('手直しした決定').queryByText('手動編集済み')).toBeNull());
  });
});

describe('editing an item', () => {
  const action = makeItem({ id: 'i1', kind: 'action_item', status: 'todo', text: '求人票を書く', detail: '下書き', owner: '佐藤', due: '金曜', version: 3 });

  it('opens a form with the current values', async () => {
    const app = await renderApp({ snapshot: makeSnapshot([action]) });
    await app.user.click(button(row('求人票を書く'), '編集'));

    const form = within(screen.getByRole('form', { name: '「求人票を書く」を編集' }));
    expect((form.getByLabelText('内容') as HTMLInputElement).value).toBe('求人票を書く');
    expect((form.getByLabelText('詳細') as HTMLTextAreaElement).value).toBe('下書き');
    expect((form.getByLabelText('担当') as HTMLInputElement).value).toBe('佐藤');
    expect((form.getByLabelText('期限') as HTMLInputElement).value).toBe('金曜');
    const status = form.getByLabelText('ステータス') as HTMLSelectElement;
    expect(status.value).toBe('todo');
    expect(within(status).getAllByRole('option').map((o) => o.textContent)).toEqual(['未完了', '完了']);
  });

  it('saves only the changed fields against the version the edit started from', async () => {
    const app = await renderApp({ snapshot: makeSnapshot([action]) });
    app.server.onOp = () => ({
      status: 200,
      outcome: { ok: true, item: { ...action, text: '求人票を公開する', status: 'done', version: 4, lockedFields: ['text', 'status'] } },
    });
    await app.user.click(button(row('求人票を書く'), '編集'));
    const form = within(screen.getByRole('form'));
    await app.user.clear(form.getByLabelText('内容'));
    await app.user.type(form.getByLabelText('内容'), '求人票を公開する');
    await app.user.selectOptions(form.getByLabelText('ステータス'), '完了');
    await app.user.click(button(form, '保存'));

    expect(app.server.ops).toEqual([
      { editor: '田中', op: { op: 'update', id: 'i1', baseVersion: 3, fields: { text: '求人票を公開する', status: 'done' } } },
    ]);
    expect(app.submitsHandled()).toBe(true);
    await waitFor(() => expect(screen.queryByRole('form')).toBeNull());
    expect(row('求人票を公開する').getByText('完了')).toBeTruthy();
    expect(row('求人票を公開する').getByText('手動編集済み')).toBeTruthy();
  });

  it('can change detail, owner and due', async () => {
    const app = await renderApp({ snapshot: makeSnapshot([action]) });
    await app.user.click(button(row('求人票を書く'), '編集'));
    const form = within(screen.getByRole('form'));
    await app.user.type(form.getByLabelText('詳細'), 'を仕上げる');
    await app.user.clear(form.getByLabelText('担当'));
    await app.user.type(form.getByLabelText('担当'), '鈴木');
    await app.user.clear(form.getByLabelText('期限'));
    await app.user.click(button(form, '保存'));

    expect(app.server.ops[0]?.op).toEqual({
      op: 'update',
      id: 'i1',
      baseVersion: 3,
      fields: { detail: '下書きを仕上げる', owner: '鈴木', due: '' },
    });
  });

  it('sends nothing when saving without changes', async () => {
    const app = await renderApp({ snapshot: makeSnapshot([action]) });
    await app.user.click(button(row('求人票を書く'), '編集'));
    await app.user.click(button(within(screen.getByRole('form')), '保存'));
    expect(screen.queryByRole('form')).toBeNull();
    expect(app.server.ops).toEqual([]);
  });

  it('discards the draft on cancel', async () => {
    const app = await renderApp({ snapshot: makeSnapshot([action]) });
    await app.user.click(button(row('求人票を書く'), '編集'));
    const form = within(screen.getByRole('form'));
    await app.user.type(form.getByLabelText('内容'), '!!');
    await app.user.click(button(form, 'キャンセル'));
    expect(screen.queryByRole('form')).toBeNull();
    expect(row('求人票を書く')).toBeTruthy();
    expect(app.server.ops).toEqual([]);
  });

  it('does not allow saving an empty text', async () => {
    const app = await renderApp({ snapshot: makeSnapshot([action]) });
    await app.user.click(button(row('求人票を書く'), '編集'));
    const form = within(screen.getByRole('form'));
    expect(button(form, '保存').disabled).toBe(false);
    await app.user.clear(form.getByLabelText('内容'));
    expect(button(form, '保存').disabled).toBe(true);
    await app.user.type(form.getByLabelText('内容'), '   ');
    expect(button(form, '保存').disabled).toBe(true);
  });

  it('offers only the fields that make sense for the kind', async () => {
    const app = await renderApp({
      snapshot: makeSnapshot([makeItem({ id: 'i1', kind: 'decision', text: '決定A' }), makeItem({ id: 'i2', kind: 'topic', status: 'pending', text: '議題A' })]),
    });
    await app.user.click(button(row('決定A'), '編集'));
    const decision = within(screen.getByRole('form'));
    expect(decision.queryByLabelText('ステータス')).toBeNull();
    expect(decision.queryByLabelText('担当')).toBeNull();
    expect(decision.queryByLabelText('期限')).toBeNull();
    await app.user.click(button(decision, 'キャンセル'));

    await app.user.click(button(row('議題A'), '編集'));
    const topic = within(screen.getByRole('form'));
    expect(within(topic.getByLabelText('ステータス')).getAllByRole('option').map((o) => o.textContent)).toEqual(['未着手', '議論中', '完了']);
    expect(topic.queryByLabelText('担当')).toBeNull();
  });

  it('keeps the draft while updates arrive, reports the conflict, and retries on the new version', async () => {
    const decision = makeItem({ id: 'i1', kind: 'open_question', status: 'open', text: '予算は?', version: 2 });
    const app = await renderApp({ snapshot: makeSnapshot([decision]) });
    await app.connect();
    await app.user.click(button(row('予算は?'), '編集'));
    const form = within(screen.getByRole('form'));
    await app.user.clear(form.getByLabelText('内容'));
    await app.user.type(form.getByLabelText('内容'), '予算の上限は?');

    // Someone else (or the AI) changes the same item meanwhile.
    const theirs = { ...decision, text: '予算はいくら?', status: 'resolved' as const, version: 3 };
    await app.push(makePatch(2, [theirs]));
    expect((form.getByLabelText('内容') as HTMLInputElement).value).toBe('予算の上限は?');
    expect((form.getByLabelText('ステータス') as HTMLSelectElement).value).toBe('open');
    expect(screen.queryByRole('alert')).toBeNull();

    app.server.onOp = () => ({ status: 409, outcome: { ok: false, reason: 'conflict', current: theirs } });
    await app.user.click(button(form, '保存'));
    expect(app.server.ops[0]?.op).toEqual({ op: 'update', id: 'i1', baseVersion: 2, fields: { text: '予算の上限は?' } });

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('他の人が先に更新しました');
    expect(alert.textContent).toContain('現在の内容: 「予算はいくら?」（解決済み）');
    expect(screen.queryByText(/保存できませんでした/)).toBeNull();
    expect((form.getByLabelText('内容') as HTMLInputElement).value).toBe('予算の上限は?');
    expect(button(form, '保存').disabled).toBe(false);

    app.server.onOp = () => ({ status: 200, outcome: { ok: true, item: { ...theirs, text: '予算の上限は?', version: 4 } } });
    await app.user.click(button(form, '保存'));
    expect(app.server.ops[1]?.op).toEqual({ op: 'update', id: 'i1', baseVersion: 3, fields: { text: '予算の上限は?' } });
    await waitFor(() => expect(screen.queryByRole('form')).toBeNull());
    expect(row('予算の上限は?').getByText('解決済み')).toBeTruthy();
  });

  it('keeps the draft and says so when saving fails', async () => {
    const app = await renderApp({ snapshot: makeSnapshot([action]) });
    await app.user.click(button(row('求人票を書く'), '編集'));
    const form = within(screen.getByRole('form'));
    await app.user.type(form.getByLabelText('内容'), '!');
    app.server.onOp = () => ({ status: 0 });
    await app.user.click(button(form, '保存'));

    expect((await screen.findByRole('alert')).textContent).toBe('保存できませんでした。もう一度お試しください。');
    expect(screen.queryByText(/他の人が先に更新しました/)).toBeNull();
    expect((form.getByLabelText('内容') as HTMLInputElement).value).toBe('求人票を書く!');
    expect(button(form, '保存').disabled).toBe(false);
  });

  it('cannot be saved twice while the request is on its way', async () => {
    const app = await renderApp({ snapshot: makeSnapshot([action]) });
    await app.user.click(button(row('求人票を書く'), '編集'));
    const form = within(screen.getByRole('form'));
    await app.user.type(form.getByLabelText('内容'), '!');
    let answer!: (value: { status: number }) => void;
    app.server.onOp = () => new Promise((resolve) => (answer = resolve));
    await app.user.click(button(form, '保存'));
    await waitFor(() => expect(button(form, '保存').disabled).toBe(true));

    answer({ status: 500 });
    await waitFor(() => expect(button(form, '保存').disabled).toBe(false));
  });
});

describe('adding an item', () => {
  it('adds an action item with owner and due, leaving the status to the server', async () => {
    const app = await renderApp();
    const added = makeItem({ id: 'i1', kind: 'action_item', status: 'todo', text: '見積もりを取る', owner: '鈴木', due: '月末', origin: 'human' });
    app.server.onOp = () => ({ status: 200, outcome: { ok: true, item: added } });

    await app.user.click(button(region('アクションアイテム'), '追加'));
    expect(region('アクションアイテム').queryByRole('button', { name: '追加' })).toBeNull();
    const form = within(screen.getByRole('form', { name: 'アクションアイテムを追加' }));
    expect(button(form, '保存').disabled).toBe(true);
    expect((form.getByLabelText('ステータス') as HTMLSelectElement).value).toBe('todo');
    await app.user.type(form.getByLabelText('内容'), '見積もりを取る');
    await app.user.type(form.getByLabelText('担当'), '鈴木');
    await app.user.type(form.getByLabelText('期限'), '月末');
    await app.user.click(button(form, '保存'));

    expect(app.server.ops).toEqual([
      { editor: '田中', op: { op: 'add', kind: 'action_item', text: '見積もりを取る', owner: '鈴木', due: '月末' } },
    ]);
    await waitFor(() => expect(screen.queryByRole('form')).toBeNull());
    expect(region('アクションアイテム').getByText('見積もりを取る')).toBeTruthy();
    expect(button(region('アクションアイテム'), '追加')).toBeTruthy();
  });

  it('adds a decision with detail', async () => {
    const app = await renderApp();
    await app.user.click(button(region('決定事項'), '追加'));
    const form = within(screen.getByRole('form', { name: '決定事項を追加' }));
    expect(form.queryByLabelText('ステータス')).toBeNull();
    await app.user.type(form.getByLabelText('内容'), '毎週開催');
    await app.user.type(form.getByLabelText('詳細'), '火曜10時');
    await app.user.click(button(form, '保存'));
    expect(app.server.ops[0]?.op).toEqual({ op: 'add', kind: 'decision', text: '毎週開催', detail: '火曜10時' });
  });

  it('starts new topics as 議論中 and new questions as 未決, sending a status only when chosen', async () => {
    const app = await renderApp();
    await app.user.click(button(region('進捗'), '追加'));
    const topic = within(screen.getByRole('form', { name: '進捗を追加' }));
    expect((topic.getByLabelText('ステータス') as HTMLSelectElement).value).toBe('active');
    await app.user.type(topic.getByLabelText('内容'), '来期の体制');
    await app.user.selectOptions(topic.getByLabelText('ステータス'), '未着手');
    await app.user.click(button(topic, '保存'));
    expect(app.server.ops[0]?.op).toEqual({ op: 'add', kind: 'topic', text: '来期の体制', status: 'pending' });
    await waitFor(() => expect(screen.queryByRole('form')).toBeNull());

    await app.user.click(button(region('未決事項'), '追加'));
    const question = within(screen.getByRole('form', { name: '未決事項を追加' }));
    expect((question.getByLabelText('ステータス') as HTMLSelectElement).value).toBe('open');
    await app.user.type(question.getByLabelText('内容'), '誰が担当?');
    await app.user.click(button(question, '保存'));
    expect(app.server.ops[1]?.op).toEqual({ op: 'add', kind: 'open_question', text: '誰が担当?' });
  });

  it('shows the new item once the board is refreshed when the server only acknowledges', async () => {
    const app = await renderApp();
    await app.user.click(button(region('決定事項'), '追加'));
    await app.user.type(screen.getByLabelText('内容'), '毎週開催');
    app.server.onOp = () => {
      app.server.snapshot = makeSnapshot([makeItem({ id: 'i1', text: '毎週開催', origin: 'human' })], { revision: 2 });
      return { status: 200, outcome: { ok: true, summary: true } };
    };
    await app.user.click(screen.getByRole('button', { name: '保存' }));
    expect(await region('決定事項').findByText('毎週開催')).toBeTruthy();
  });

  it('can be cancelled', async () => {
    const app = await renderApp();
    await app.user.click(button(region('決定事項'), '追加'));
    await app.user.click(screen.getByRole('button', { name: 'キャンセル' }));
    expect(screen.queryByRole('form')).toBeNull();
    expect(button(region('決定事項'), '追加')).toBeTruthy();
    expect(app.server.ops).toEqual([]);
  });
});

describe('deleting an item', () => {
  const decision = makeItem({ id: 'i1', text: '決定A', version: 2 });

  it('deletes the item and offers an undo that restores it', async () => {
    const app = await renderApp({ snapshot: makeSnapshot([decision, makeItem({ id: 'i2', text: '決定B' })]) });
    app.server.onOp = ({ op }) => ({
      status: 200,
      outcome: { ok: true, item: { ...decision, deleted: op.op === 'delete', version: op.op === 'delete' ? 3 : 4 } },
    });
    await app.user.click(button(row('決定A'), '削除'));
    expect(app.server.ops[0]).toEqual({ editor: '田中', op: { op: 'delete', id: 'i1', baseVersion: 2 } });
    expect(await screen.findByText('「決定A」を削除しました')).toBeTruthy();
    expect(screen.queryByRole('listitem', { name: '決定A' })).toBeNull();
    expect(screen.getByRole('listitem', { name: '決定B' })).toBeTruthy();

    await app.user.click(screen.getByRole('button', { name: '元に戻す' }));
    expect(app.server.ops[1]).toEqual({ editor: '田中', op: { op: 'restore', id: 'i1', baseVersion: 3 } });
    expect(await screen.findByRole('listitem', { name: '決定A' })).toBeTruthy();
    expect(screen.queryByText('「決定A」を削除しました')).toBeNull();
    expect(screen.queryByRole('button', { name: '元に戻す' })).toBeNull();
  });

  it('tells the user when someone else changed the item first, showing the latest version', async () => {
    const app = await renderApp({ snapshot: makeSnapshot([decision]) });
    app.server.onOp = () => ({
      status: 409,
      outcome: { ok: false, reason: 'conflict', current: { ...decision, text: '決定A（改）', version: 3 } },
    });
    await app.user.click(button(row('決定A'), '削除'));
    expect(await screen.findByText('他の人が先に更新しました。最新の内容を確認して、もう一度お試しください。')).toBeTruthy();
    expect(screen.getByRole('listitem', { name: '決定A（改）' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '元に戻す' })).toBeNull();
  });

  it('tells the user when the request failed', async () => {
    const app = await renderApp({ snapshot: makeSnapshot([decision]) });
    app.server.onOp = () => ({ status: 403 });
    await app.user.click(button(row('決定A'), '削除'));
    expect(await screen.findByText('保存できませんでした。もう一度お試しください。')).toBeTruthy();
    expect(screen.getByRole('listitem', { name: '決定A' })).toBeTruthy();
  });

  it('shows nothing when there was nothing to do', async () => {
    const app = await renderApp({ snapshot: makeSnapshot([decision]) });
    app.server.onOp = () => ({ status: 200, outcome: { ok: false, reason: 'noop' } });
    await app.user.click(button(row('決定A'), '削除'));
    await app.settle();
    expect(app.server.ops).toHaveLength(1);
    expect(screen.getByRole('status').textContent).toBe('');
  });
});
