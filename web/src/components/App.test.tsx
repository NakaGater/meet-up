// @vitest-environment jsdom
import { screen, within } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { HREF, makeItem, makePatch, makeSnapshot, renderApp } from '../harness.test.kit.js';

describe('opening the page', () => {
  it('explains the product when opened without a meeting link', async () => {
    const app = await renderApp({ hash: '' });
    expect(screen.getByRole('heading', { name: 'ライブ議事ボード' })).toBeTruthy();
    expect(screen.getByText(/共有リンクからこのページを開いてください/)).toBeTruthy();
    expect(app.server.requests).toEqual([]);
    expect(app.sockets).toEqual([]);
  });

  it('loads the board of the meeting in the link using the key', async () => {
    const app = await renderApp({ snapshot: makeSnapshot([], { title: '採用定例' }) });
    expect(screen.getByRole('heading', { level: 1, name: '採用定例' })).toBeTruthy();
    expect(app.server.requests).toEqual(['GET /api/meetings/m1']);
    expect(app.server.authHeaders).toEqual(['Bearer k1']);
  });

  it('talks to the configured API origin', async () => {
    const app = await renderApp({ apiBaseUrl: 'https://api.example' });
    expect(app.server.requests).toEqual(['GET https://api.example/api/meetings/m1']);
    expect(screen.getByRole('heading', { level: 1, name: '週次定例' })).toBeTruthy();
  });

  it('shows a loading message until the board arrives', async () => {
    const app = await renderApp({ snapshotStatus: 0 });
    app.server.snapshotStatus = 200;
    // a fresh page: nothing loaded yet
    const pending = renderApp({});
    expect(screen.getAllByRole('status').some((el) => el.textContent === '読み込み中…')).toBe(true);
    await pending;
    expect(screen.queryByText('読み込み中…')).toBeNull();
  });

  it('shows a friendly message when the meeting does not exist or the key is wrong', async () => {
    const app = await renderApp({ snapshotStatus: 404 });
    expect(screen.getByRole('status').textContent).toBe('会議が見つからないか、リンクが無効です');
    expect(screen.queryByRole('button', { name: '再試行' })).toBeNull();
    expect(app.sockets).toEqual([]);
  });

  it('offers a retry when loading fails, and recovers', async () => {
    const app = await renderApp({ snapshotStatus: 500 });
    expect(screen.getByRole('status').textContent).toBe('読み込みに失敗しました。通信状況を確認してください。');

    app.server.snapshotStatus = 200;
    await app.user.click(screen.getByRole('button', { name: '再試行' }));
    expect(await screen.findByRole('heading', { level: 1, name: '週次定例' })).toBeTruthy();
  });
});

describe('header', () => {
  it('shows LIVE while the meeting runs and 終了 once a patch ends it', async () => {
    const app = await renderApp();
    expect(screen.getByText('LIVE')).toBeTruthy();
    expect(screen.queryByText('終了')).toBeNull();

    await app.push(makePatch(2, [], { status: 'ended', title: '週次定例（完了）' }));
    expect(screen.getByText('終了')).toBeTruthy();
    expect(screen.queryByText('LIVE')).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: '週次定例（完了）' })).toBeTruthy();
  });

  it('copies the link of the page', async () => {
    const app = await renderApp();
    await app.user.click(screen.getByRole('button', { name: 'リンクをコピー' }));
    expect(app.clipboard.texts).toEqual([HREF]);
    expect(await screen.findByText('リンクをコピーしました')).toBeTruthy();
  });

  it('copies the board as Markdown', async () => {
    const app = await renderApp({
      snapshot: makeSnapshot([makeItem({ id: 'i1', text: '毎週開催する' })], { title: '定例', summary: '順調' }),
    });
    await app.user.click(screen.getByRole('button', { name: 'Markdownをコピー' }));
    expect(app.clipboard.texts).toHaveLength(1);
    expect(app.clipboard.texts[0]).toContain('# 定例\n\n## 全体サマリー\n順調\n');
    expect(app.clipboard.texts[0]).toContain('## 決定事項\n- 毎週開催する\n');
    expect(await screen.findByText('Markdownをコピーしました')).toBeTruthy();
  });

  it('says so when copying is not possible', async () => {
    const app = await renderApp();
    app.clipboard.fail = true;
    await app.user.click(screen.getByRole('button', { name: 'リンクをコピー' }));
    expect(await screen.findByText('コピーできませんでした')).toBeTruthy();
    expect(screen.queryByText('リンクをコピーしました')).toBeNull();
  });

  it('lets the user dismiss a notice', async () => {
    const app = await renderApp();
    expect(screen.queryByRole('button', { name: '通知を閉じる' })).toBeNull();
    await app.user.click(screen.getByRole('button', { name: 'リンクをコピー' }));
    await app.user.click(await screen.findByRole('button', { name: '通知を閉じる' }));
    expect(screen.queryByText('リンクをコピーしました')).toBeNull();
    expect(screen.queryByRole('button', { name: '通知を閉じる' })).toBeNull();
  });
});

describe('editor name', () => {
  it('asks for a display name on the first visit and remembers it', async () => {
    const app = await renderApp({ editor: null });
    const form = within(screen.getByRole('form', { name: '表示名の設定' }));
    const save = form.getByRole('button', { name: '名前を保存' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);

    await app.user.type(form.getByLabelText('表示名'), '   ');
    expect(save.disabled).toBe(true);
    await app.user.type(form.getByLabelText('表示名'), ' 山田 ');
    await app.user.click(save);

    expect(app.storage.get('meetup.editor')).toBe('山田');
    expect(screen.queryByRole('form', { name: '表示名の設定' })).toBeNull();
    expect(screen.getByRole('button', { name: '表示名: 山田' })).toBeTruthy();
  });

  it('does not ask again once a name is stored, and lets the user change it', async () => {
    const app = await renderApp({ editor: '田中' });
    expect(screen.queryByRole('form', { name: '表示名の設定' })).toBeNull();

    await app.user.click(screen.getByRole('button', { name: '表示名: 田中' }));
    const input = screen.getByLabelText('表示名') as HTMLInputElement;
    expect(input.value).toBe('田中');
    await app.user.clear(input);
    await app.user.type(input, '田中（PM）');
    await app.user.click(screen.getByRole('button', { name: '名前を保存' }));
    expect(app.storage.get('meetup.editor')).toBe('田中（PM）');
  });

  it('signs edits with the chosen name, or 匿名 when none was given', async () => {
    const named = await renderApp({ editor: '田中', snapshot: makeSnapshot([makeItem({ id: 'i1', text: '決定A' })]) });
    await named.user.click(screen.getByRole('button', { name: '削除' }));
    expect(named.server.ops[0]?.editor).toBe('田中');
    named.unmount();

    const anonymous = await renderApp({ editor: null, snapshot: makeSnapshot([makeItem({ id: 'i1', text: '決定A' })]) });
    await anonymous.user.click(screen.getByRole('button', { name: '削除' }));
    expect(anonymous.server.ops[0]?.editor).toBe('匿名');
  });
});

describe('realtime', () => {
  it('connects to the websocket of the meeting once the board is loaded', async () => {
    const app = await renderApp();
    expect(app.sockets.map((s) => s.url)).toEqual(['wss://ws.example/live?meetingId=m1&key=k1']);
  });

  it('escapes the meeting id and key in the websocket url', async () => {
    const app = await renderApp({ hash: '#/m/m1/a&b=c' });
    app.server.snapshotStatus = 200;
    expect(app.server.authHeaders).toEqual(['Bearer a&b=c']);
    expect(app.socket().url).toBe('wss://ws.example/live?meetingId=m1&key=a%26b%3Dc');
  });

  it('shows the connection status and refetches the board after connecting', async () => {
    const app = await renderApp();
    expect(screen.getByText('再接続中')).toBeTruthy();
    expect(screen.queryByText('接続中')).toBeNull();

    app.server.snapshot = makeSnapshot([makeItem({ id: 'i1', text: '接続前に決まったこと' })], { revision: 2 });
    await app.connect();
    expect(screen.getByText('接続中')).toBeTruthy();
    expect(screen.queryByText('再接続中')).toBeNull();
    expect(screen.getByText('接続前に決まったこと')).toBeTruthy();
  });

  it('shows items pushed by the server with a brief 更新 mark', async () => {
    const app = await renderApp({ snapshot: makeSnapshot([makeItem({ id: 'i1', text: '既存の決定' })]) });
    await app.connect();
    expect(screen.queryByText('更新')).toBeNull();

    await app.push(makePatch(2, [makeItem({ id: 'i2', text: 'AIが追加した決定' })]));
    const pushed = within(screen.getByRole('listitem', { name: 'AIが追加した決定' }));
    expect(pushed.getByText('更新')).toBeTruthy();
    expect(within(screen.getByRole('listitem', { name: '既存の決定' })).queryByText('更新')).toBeNull();

    await app.advance(4000);
    expect(screen.queryByText('更新')).toBeNull();
    expect(screen.getByText('AIが追加した決定')).toBeTruthy();
  });

  it('refetches the board when a pushed patch skips a revision', async () => {
    const app = await renderApp();
    await app.connect();
    const before = app.snapshotFetches();
    app.server.snapshot = makeSnapshot([makeItem({ id: 'i1', text: '見逃した決定' }), makeItem({ id: 'i2', text: '最新の決定' })], { revision: 3 });

    await app.push(makePatch(3, [makeItem({ id: 'i2', text: '最新の決定' })]));
    expect(app.snapshotFetches()).toBe(before + 1);
    expect(screen.getByText('見逃した決定')).toBeTruthy();
    expect(screen.getByText('最新の決定')).toBeTruthy();
  });

  it('reconnects after a drop and catches up with what was missed', async () => {
    const app = await renderApp();
    await app.connect();
    await app.drop();
    expect(screen.getByText('再接続中')).toBeTruthy();

    app.server.snapshot = makeSnapshot([makeItem({ id: 'i1', text: '切断中の決定' })], { revision: 4 });
    await app.advance(1000);
    expect(app.sockets).toHaveLength(2);
    await app.connect();
    expect(screen.getByText('接続中')).toBeTruthy();
    expect(screen.getByText('切断中の決定')).toBeTruthy();
  });

  it('polls the board every 20 seconds while the connection is down', async () => {
    const app = await renderApp();
    app.server.snapshot = makeSnapshot([makeItem({ id: 'i1', text: 'ポーリングで届いた決定' })], { revision: 2 });
    await app.advance(20000);
    expect(screen.getByText('ポーリングで届いた決定')).toBeTruthy();
  });

  it('disconnects when the page goes away', async () => {
    const app = await renderApp();
    await app.connect();
    app.unmount();
    expect(app.socket().closed).toBe(true);
    expect(app.timers.pending).toBe(0);
  });
});

describe('view-only access', () => {
  it('shows the board without any editing controls', async () => {
    const snapshot = makeSnapshot(
      [makeItem({ id: 'i1', text: '決定A', lockedFields: ['text'] })],
      { summary: 'まとめ', summaryLocked: true },
      'view',
    );
    await renderApp({ snapshot, editor: null });

    expect(screen.getByText('閲覧のみ')).toBeTruthy();
    expect(screen.getByText('決定A')).toBeTruthy();
    expect(screen.getByText('まとめ')).toBeTruthy();
    expect(screen.getAllByText('手動編集済み')).toHaveLength(2);
    for (const name of ['編集', '削除', '追加', 'AIに戻す', '名前を保存']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    expect(screen.queryByRole('form')).toBeNull();
    expect(screen.getByRole('button', { name: 'リンクをコピー' })).toBeTruthy();
  });

  it('does not mark an editable board as view-only', async () => {
    await renderApp();
    expect(screen.queryByText('閲覧のみ')).toBeNull();
  });
});
