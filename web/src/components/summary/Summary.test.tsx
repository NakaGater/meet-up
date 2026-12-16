// @vitest-environment jsdom
import { fireEvent, screen, within } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { makeSnapshot, renderBoard, type BoardOptions } from '../../harness.test.kit.js';
import { TEXT } from '../../store.js';
import { Summary } from './Summary.js';

const show = async (meeting: Record<string, unknown> = {}, options: BoardOptions = {}) => {
  const h = await renderBoard((ctx) => <Summary ctx={ctx} />, makeSnapshot([], { summary: 'AI がまとめた要約', ...meeting }), options);
  return { ...h, group: screen.getByRole('group', { name: '全体の要約' }) };
};
const button = (name: string): HTMLButtonElement => screen.getByRole('button', { name }) as HTMLButtonElement;
const field = (): HTMLTextAreaElement => screen.getByRole('textbox', { name: '要約' }) as HTMLTextAreaElement;

describe('Summary', () => {
  it('shows the summary as text', async () => {
    const { group } = await show();
    expect(within(group).getByText('AI がまとめた要約')).toBeTruthy();
    expect(screen.queryByText(/人が編集した要約です/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'AI に任せる' })).toBeNull();
  });
  it('shows markup in a summary as plain text', async () => {
    const hostile = '<img src=x onerror="document.title=1"><script>1</script>';
    const { group } = await show({ summary: hostile });
    expect(group.textContent).toContain(hostile);
    expect(group.querySelector('img, script')).toBeNull();
  });
  it('says that a human edit locks it, and offers to hand it back', async () => {
    await show({ summaryLocked: true });
    expect(screen.getByText('人が編集した要約です。AI は書き換えません')).toBeTruthy();
    expect(button('AI に任せる')).toBeTruthy();
  });

  describe('editing in place', () => {
    it('opens a form with the current words, focused', async () => {
      const { user } = await show();
      await user.click(button('要約を編集'));
      expect(screen.getByRole('form', { name: '要約の編集' })).toBeTruthy();
      expect(field().value).toBe('AI がまとめた要約');
      expect(document.activeElement).toBe(field());
      expect(screen.getByText('保存すると、AI はこの要約を書き換えなくなります。')).toBeTruthy();
      expect(screen.queryByRole('button', { name: '要約を編集' })).toBeNull();
    });
    it('saves the trimmed words as one set_summary and shows them, locked', async () => {
      const { user, ops, settle } = await show();
      await user.click(button('要約を編集'));
      await user.clear(field());
      await user.type(field(), '  決まったことと次の宿題  ');
      await user.click(button('保存'));
      await settle();
      expect(ops()).toEqual([{ op: 'set_summary', summary: '決まったことと次の宿題' }]);
      expect(screen.queryByRole('form', { name: '要約の編集' })).toBeNull();
      expect(screen.getByText('決まったことと次の宿題')).toBeTruthy();
      expect(screen.getByText('人が編集した要約です。AI は書き換えません')).toBeTruthy();
      expect(button('AI に任せる')).toBeTruthy();
    });
    it('does not let the browser submit the form itself', async () => {
      const { user } = await show();
      await user.click(button('要約を編集'));
      expect(fireEvent.submit(screen.getByRole('form', { name: '要約の編集' }))).toBe(false);
    });
    it('cannot save nothing', async () => {
      const { user, ops } = await show();
      await user.click(button('要約を編集'));
      await user.clear(field());
      expect(button('保存').disabled).toBe(true);
      await user.type(field(), '   ');
      expect(button('保存').disabled).toBe(true);
      expect(ops()).toEqual([]);
    });
    it('is bounded in length', async () => {
      const { user } = await show();
      await user.click(button('要約を編集'));
      expect(field().maxLength).toBe(2000);
    });
    it('cancels with the button and with Escape, sending nothing', async () => {
      const { user, ops } = await show();
      await user.click(button('要約を編集'));
      await user.type(field(), '途中');
      await user.click(button('キャンセル'));
      expect(screen.getByText('AI がまとめた要約')).toBeTruthy();
      await user.click(button('要約を編集'));
      expect(field().value).toBe('AI がまとめた要約');
      await user.type(field(), 'x');
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('form', { name: '要約の編集' })).toBeNull();
      expect(ops()).toEqual([]);
    });
    it('stays open with the words when the server does not take them, and cannot be sent twice meanwhile', async () => {
      const { user, ops, settle } = await show({}, { before: (backend) => void (backend.fail.ops = 500) });
      await user.click(button('要約を編集'));
      await user.type(field(), '！');
      await user.click(button('保存'));
      await settle();
      expect(ops()).toHaveLength(1);
      expect(field().value).toBe('AI がまとめた要約！');
      expect(button('保存').disabled).toBe(false);
    });
    it('disables saving while the request is under way', async () => {
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      const { user, ops, settle } = await show(
        {},
        {
          before: (backend) => {
            const real = backend.fetch;
            backend.fetch = async (url, init) => (init.method === 'POST' && url.endsWith('/ops') ? gate.then(() => real(url, init)) : real(url, init));
          },
        },
      );
      await user.click(button('要約を編集'));
      await user.type(field(), '！');
      await user.click(button('保存'));
      expect(button('保存').disabled).toBe(true);
      release();
      await settle();
      expect(ops()).toHaveLength(1);
      expect(screen.queryByRole('form', { name: '要約の編集' })).toBeNull();
    });
    it('pre-fills an empty summary with nothing', async () => {
      const { user } = await show({ summary: '' });
      await user.click(button('要約を編集'));
      expect(field().value).toBe('');
      expect(button('保存').disabled).toBe(true);
    });
  });

  describe('handing it back', () => {
    it('unlocks with one op and keeps the words', async () => {
      const { user, ops, settle } = await show({ summaryLocked: true, summary: '人の要約' });
      await user.click(button('AI に任せる'));
      await settle();
      expect(ops()).toEqual([{ op: 'unlock_summary' }]);
      expect(screen.getByText('人の要約')).toBeTruthy();
      expect(screen.queryByText(/人が編集した要約です/)).toBeNull();
      expect(screen.queryByRole('button', { name: 'AI に任せる' })).toBeNull();
    });
  });

  describe('while a past moment is shown', () => {
    it('cannot be edited, but is shown', async () => {
      const { store, settle } = await show({ revision: 2 }, { before: (backend) => void (backend.events = [{ revision: 1, at: '2026-12-15T00:01:00.000Z', by: 'AI', items: [], meeting: { summary: '昔の要約' } }]), prepare: async (s) => void (await s.loadEvents()) });
      store.replayTo(1);
      await settle();
      expect(screen.getByText('昔の要約')).toBeTruthy();
      expect(screen.queryByRole('button', { name: '要約を編集' })).toBeNull();
    });
    it('closes an open editor when the past is shown', async () => {
      const { user, store, settle } = await show({ revision: 2 }, { before: (backend) => void (backend.events = [{ revision: 1, at: '2026-12-15T00:01:00.000Z', by: 'AI', items: [] }]), prepare: async (s) => void (await s.loadEvents()) });
      await user.click(button('要約を編集'));
      store.replayTo(1);
      await settle();
      expect(screen.queryByRole('form', { name: '要約の編集' })).toBeNull();
      expect(screen.queryByRole('button', { name: '要約を編集' })).toBeNull();
    });
  });

  describe('someone else changes the summary while the editor is open', () => {
    const alerts = (h: { store: { getState(): { notices: Array<{ tone: string; text: string }> } } }): string[] => h.store.getState().notices.filter((notice) => notice.tone === 'alert').map((notice) => notice.text);

    it('does not overwrite it silently: alert, typed words kept, their summary shown', async () => {
      const h = await show();
      await h.user.click(button('要約を編集'));
      await h.user.clear(field());
      await h.user.type(field(), '私の要約');
      h.backend.change([], { summary: '佐藤さんの要約', summaryLocked: true });
      await h.settle();
      await h.user.click(button('保存'));
      await h.settle();
      expect(alerts(h)).toEqual([TEXT.conflict]);
      expect(h.backend.ops).toEqual([]);
      expect(field().value).toBe('私の要約');
      const seen = screen.getByRole('group', { name: '他の参加者の変更' });
      expect(within(seen).getByText('佐藤さんの要約')).toBeTruthy();
    });
    it('then saves on the next try (knowingly), or takes their words when asked', async () => {
      const h = await show();
      await h.user.click(button('要約を編集'));
      await h.user.clear(field());
      await h.user.type(field(), '私の要約');
      h.backend.change([], { summary: '佐藤さんの要約', summaryLocked: true });
      await h.settle();
      await h.user.click(button('保存'));
      await h.settle();
      await h.user.click(button('最新の内容を取り込む'));
      expect(field().value).toBe('佐藤さんの要約');
      expect(screen.queryByRole('group', { name: '他の参加者の変更' })).toBeNull();
      await h.user.clear(field());
      await h.user.type(field(), '私の要約');
      await h.user.click(button('保存'));
      await h.settle();
      expect(h.backend.snapshot.meeting.summary).toBe('私の要約');
      expect(screen.queryByRole('form', { name: '要約の編集' })).toBeNull();
    });
  });

  it('hands the keyboard back to the edit button when the editor closes (Esc, cancel or save)', async () => {
    const h = await show();
    await h.user.click(button('要約を編集'));
    await h.user.keyboard('{Escape}');
    await h.settle();
    expect(document.activeElement).toBe(button('要約を編集'));
    await h.user.click(button('要約を編集'));
    await h.user.click(button('キャンセル'));
    await h.settle();
    expect(document.activeElement).toBe(button('要約を編集'));
    await h.user.click(button('要約を編集'));
    await h.user.type(field(), '！');
    await h.user.click(button('保存'));
    await h.settle();
    expect(document.activeElement).toBe(button('要約を編集'));
    expect(document.activeElement).toBe(button('要約を編集'));
  });
});
