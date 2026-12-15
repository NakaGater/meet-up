// @vitest-environment jsdom
import { screen, waitFor, within } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { makePatch, makeSnapshot, renderApp } from '../harness.test.kit.js';

const summary = () => within(screen.getByRole('region', { name: '全体サマリー' }));
const button = (name: string) => summary().getByRole('button', { name }) as HTMLButtonElement;

describe('overall summary', () => {
  it('shows the summary and follows updates', async () => {
    const app = await renderApp({ snapshot: makeSnapshot([], { summary: '採用について議論中。' }) });
    expect(summary().getByText('採用について議論中。')).toBeTruthy();
    expect(summary().queryByText(/まだサマリーはありません/)).toBeNull();

    await app.push(makePatch(2, [], { summary: '採用は2名で合意。' }));
    expect(summary().getByText('採用は2名で合意。')).toBeTruthy();
  });

  it('explains that the summary will appear when there is none yet', async () => {
    await renderApp();
    expect(summary().getByText('まだサマリーはありません。会議が進むとAIが自動でまとめます。')).toBeTruthy();
  });

  it('lets the user rewrite the summary', async () => {
    const app = await renderApp({ snapshot: makeSnapshot([], { summary: 'AIの要約' }) });
    await app.user.click(button('編集'));
    const form = within(screen.getByRole('form', { name: '全体サマリーを編集' }));
    const input = form.getByLabelText('サマリー') as HTMLTextAreaElement;
    expect(input.value).toBe('AIの要約');
    expect(summary().queryByRole('button', { name: '編集' })).toBeNull();

    await app.user.clear(input);
    await app.user.type(input, '人が書いた要約');
    app.server.onOp = () => {
      app.server.snapshot = makeSnapshot([], { summary: '人が書いた要約', summaryLocked: true, revision: 2 });
      return { status: 200, outcome: { ok: true, summary: true } };
    };
    await app.user.click(button('保存'));

    expect(app.server.ops).toEqual([{ editor: '田中', op: { op: 'set_summary', summary: '人が書いた要約' } }]);
    expect(app.submitsHandled()).toBe(true);
    await waitFor(() => expect(screen.queryByRole('form')).toBeNull());
    expect(summary().getByText('人が書いた要約')).toBeTruthy();
    expect(summary().getByText('手動編集済み')).toBeTruthy();
  });

  it('keeps the draft while the AI updates the summary', async () => {
    const app = await renderApp({ snapshot: makeSnapshot([], { summary: 'AIの要約' }) });
    await app.user.click(button('編集'));
    const input = screen.getByLabelText('サマリー') as HTMLTextAreaElement;
    await app.user.type(input, '+追記');
    await app.push(makePatch(2, [], { summary: 'AIの新しい要約' }));
    expect(input.value).toBe('AIの要約+追記');
  });

  it('does not allow saving an empty summary', async () => {
    const app = await renderApp({ snapshot: makeSnapshot([], { summary: 'AIの要約' }) });
    await app.user.click(button('編集'));
    expect(button('保存').disabled).toBe(false);
    await app.user.clear(screen.getByLabelText('サマリー'));
    expect(button('保存').disabled).toBe(true);
    await app.user.type(screen.getByLabelText('サマリー'), '  ');
    expect(button('保存').disabled).toBe(true);
  });

  it('discards the draft on cancel', async () => {
    const app = await renderApp({ snapshot: makeSnapshot([], { summary: 'AIの要約' }) });
    await app.user.click(button('編集'));
    await app.user.type(screen.getByLabelText('サマリー'), '!!');
    await app.user.click(button('キャンセル'));
    expect(screen.queryByRole('form')).toBeNull();
    expect(summary().getByText('AIの要約')).toBeTruthy();
    expect(app.server.ops).toEqual([]);

    await app.user.click(button('編集'));
    expect((screen.getByLabelText('サマリー') as HTMLTextAreaElement).value).toBe('AIの要約');
  });

  it('keeps the draft and says so when saving fails; the message goes away on cancel or success', async () => {
    const app = await renderApp({ snapshot: makeSnapshot([], { summary: 'AIの要約' }) });
    await app.user.click(button('編集'));
    expect(screen.queryByRole('alert')).toBeNull();
    await app.user.type(screen.getByLabelText('サマリー'), '!');
    app.server.onOp = () => ({ status: 500 });
    await app.user.click(button('保存'));

    expect((await screen.findByRole('alert')).textContent).toBe('保存できませんでした。もう一度お試しください。');
    expect((screen.getByLabelText('サマリー') as HTMLTextAreaElement).value).toBe('AIの要約!');
    expect(button('保存').disabled).toBe(false);

    await app.user.click(button('キャンセル'));
    await app.user.click(button('編集'));
    expect(screen.queryByRole('alert')).toBeNull();

    await app.user.type(screen.getByLabelText('サマリー'), '?');
    await app.user.click(button('保存'));
    await screen.findByRole('alert');
    app.server.onOp = () => ({ status: 200, outcome: { ok: true, summary: true } });
    await app.user.click(button('保存'));
    await waitFor(() => expect(screen.queryByRole('form')).toBeNull());
    await app.user.click(button('編集'));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('cannot be saved twice while the request is on its way', async () => {
    const app = await renderApp({ snapshot: makeSnapshot([], { summary: 'AIの要約' }) });
    await app.user.click(button('編集'));
    let answer!: (value: { status: number }) => void;
    app.server.onOp = () => new Promise((resolve) => (answer = resolve));
    await app.user.click(button('保存'));
    await waitFor(() => expect(button('保存').disabled).toBe(true));
    answer({ status: 500 });
    await waitFor(() => expect(button('保存').disabled).toBe(false));
  });

  it('marks a manually edited summary and gives it back to the AI on request', async () => {
    const app = await renderApp({ snapshot: makeSnapshot([], { summary: '人の要約', summaryLocked: true }) });
    expect(summary().getByText('手動編集済み')).toBeTruthy();
    app.server.onOp = () => {
      app.server.snapshot = makeSnapshot([], { summary: '人の要約', summaryLocked: false, revision: 2 });
      return { status: 200, outcome: { ok: true, summary: true } };
    };
    await app.user.click(button('AIに戻す'));

    expect(app.server.ops).toEqual([{ editor: '田中', op: { op: 'unlock_summary' } }]);
    await waitFor(() => expect(summary().queryByText('手動編集済み')).toBeNull());
    expect(summary().queryByRole('button', { name: 'AIに戻す' })).toBeNull();
  });

  it('shows no lock for a summary the AI maintains', async () => {
    await renderApp({ snapshot: makeSnapshot([], { summary: 'AIの要約' }) });
    expect(summary().queryByText('手動編集済み')).toBeNull();
    expect(summary().queryByRole('button', { name: 'AIに戻す' })).toBeNull();
  });
});
