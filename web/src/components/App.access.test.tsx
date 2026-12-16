// @vitest-environment jsdom
import { screen } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { makeItem, makeSnapshot, renderApp } from '../harness.test.kit.js';

const board = () => makeSnapshot([makeItem({ id: 'i1', kind: 'note', text: '学割は来期', origin: 'human' })], { title: '週次定例' });
const heading = (): string | null => screen.queryAllByRole('heading', { level: 1 })[0]?.textContent ?? null;
const retry = (): HTMLElement => screen.getByRole('button', { name: 'もう一度試す' });
/** Lets time pass in small steps (answers arrive between them). */
async function wait(h: { advance(ms: number): Promise<void> }, ms: number): Promise<void> {
  for (let spent = 0; spent < ms; spent += 500) await h.advance(500);
}

describe('a refused key is shown as a connection problem, never as a missing meeting', () => {
  it('first load: 403 shows 再接続しています…, then an access error with a retry button (the not-found screen never appears)', async () => {
    const h = await renderApp(board(), { hash: '#/m/m1/k1/outline', prepare: (backend) => void (backend.fail.snapshot = 403) });
    expect(heading()).toBe('再接続しています…');
    expect(screen.queryByRole('button')).toBeNull();
    // Nothing but the heading while it quietly retries: no explanation either.
    expect(screen.getByRole('main').textContent).toBe('再接続しています…');
    await wait(h, 60000);
    expect(heading()).toBe('アクセスできませんでした');
    expect(screen.getByText(/通信状況とリンクを確認して/)).toBeTruthy();
    expect(screen.queryByText('会議が見つかりません')).toBeNull();
    delete h.backend.fail.snapshot;
    await h.user.click(retry());
    await h.settle();
    expect(heading()).toBe('週次定例');
    expect(screen.getByText('学割は来期')).toBeTruthy();
  });

  it('first load: a single 401 then success just works', async () => {
    let refused = true;
    const h = await renderApp(board(), {
      prepare: (backend) => {
        const real = backend.fetch;
        backend.fetch = async (url, init) => (refused ? ((refused = false), { status: 401, json: async () => ({}) }) : real(url, init));
      },
    });
    expect(heading()).toBe('再接続しています…');
    await wait(h, 3000);
    expect(heading()).toBe('週次定例');
  });

  it('with the board on screen: it stays, a quiet 再接続しています… appears, and then an alert with a retry button', async () => {
    const h = await renderApp(board(), { hash: '#/m/m1/k1/outline' });
    expect(heading()).toBe('週次定例');
    h.backend.fail.snapshot = 403;
    await wait(h, 1500);
    expect(screen.getByText('学割は来期')).toBeTruthy();
    expect(screen.getAllByRole('status').some((banner) => banner.textContent === '再接続しています…')).toBe(true);
    await wait(h, 60000);
    const alert = screen.getAllByRole('alert').find((element) => element.textContent?.includes('アクセスできませんでした'));
    expect(alert).toBeTruthy();
    expect(heading()).toBe('週次定例');
    delete h.backend.fail.snapshot;
    await h.user.click(retry());
    await h.settle();
    expect(screen.queryByText(/アクセスできませんでした/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'もう一度試す' })).toBeNull();
  });

  it.each([404, 410])('%i is the only thing that means the meeting is gone', async (status) => {
    await renderApp(board(), { prepare: (backend) => void (backend.fail.snapshot = status) });
    expect(heading()).toBe('会議が見つかりません');
    expect(screen.queryByRole('button', { name: 'もう一度試す' })).toBeNull();
  });

  it('a refusal followed by "gone" ends in the not-found screen', async () => {
    const answers = [401, 404];
    const h = await renderApp(board(), {
      prepare: (backend) => {
        const real = backend.fetch;
        backend.fetch = async (url, init) => {
          const status = answers.shift();
          return status === undefined ? real(url, init) : { status, json: async () => ({}) };
        };
      },
    });
    expect(heading()).toBe('再接続しています…');
    await wait(h, 3000);
    expect(heading()).toBe('会議が見つかりません');
    expect(screen.queryByRole('button', { name: 'もう一度試す' })).toBeNull();
  });

  it('a busy server (503) on first load is the error screen with a retry', async () => {
    const h = await renderApp(board(), { prepare: (backend) => void (backend.fail.snapshot = 503) });
    expect(heading()).toBe('読み込めませんでした');
    delete h.backend.fail.snapshot;
    await h.user.click(retry());
    await h.settle();
    expect(heading()).toBe('週次定例');
  });
});
