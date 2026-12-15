// @vitest-environment jsdom
import { screen, waitFor, within } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { renderApp } from '../harness.test.kit.js';

const panel = () => within(screen.getByRole('region', { name: '文字起こし' }));
const toggle = () => panel().getByRole('button', { name: '文字起こしを表示' });

describe('transcript panel', () => {
  it('is collapsed and fetches nothing until opened', async () => {
    const app = await renderApp();
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(panel().queryByRole('list')).toBeNull();
    expect(panel().queryByRole('status')).toBeNull();
    expect(app.server.requests).toEqual(['GET /api/meetings/m1']);
  });

  it('shows the transcript with speakers when opened', async () => {
    const app = await renderApp();
    app.server.transcript = [
      { seq: 1, sourceId: 's1', speaker: '佐藤', text: '採用の件ですが' },
      { seq: 2, sourceId: 's2', speaker: '', text: '2名でいきましょう' },
    ];
    await app.user.click(toggle());

    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    const lines = await panel().findAllByRole('listitem');
    expect(lines.map((li) => li.textContent)).toEqual(['佐藤採用の件ですが', '2名でいきましょう']);
    expect(app.server.requests).toContain('GET /api/meetings/m1/transcript');
    expect(panel().queryByText('まだ文字起こしがありません')).toBeNull();
    expect(panel().queryByRole('status')).toBeNull();
  });

  it('shows a loading message while fetching', async () => {
    const app = await renderApp();
    app.server.transcript = [{ seq: 1, sourceId: 's1', speaker: '', text: 'こんにちは' }];
    const clicked = app.user.click(toggle());
    await waitFor(() => expect(panel().getByRole('status').textContent).toBe('読み込み中…'));
    await clicked;
    expect(await panel().findByText('こんにちは')).toBeTruthy();
  });

  it('says when there is no transcript yet', async () => {
    const app = await renderApp();
    await app.user.click(toggle());
    expect(await panel().findByText('まだ文字起こしがありません')).toBeTruthy();
  });

  it('says when the transcript cannot be fetched', async () => {
    const app = await renderApp();
    app.server.transcriptStatus = 500;
    await app.user.click(toggle());
    expect((await panel().findByRole('status')).textContent).toBe('文字起こしを取得できませんでした');
  });

  it('collapses again and refetches on the next open', async () => {
    const app = await renderApp();
    app.server.transcript = [{ seq: 1, sourceId: 's1', speaker: '', text: '最初の発言' }];
    await app.user.click(toggle());
    await panel().findByText('最初の発言');

    await app.user.click(toggle());
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(panel().queryByText('最初の発言')).toBeNull();

    app.server.transcript = [...app.server.transcript, { seq: 2, sourceId: 's2', speaker: '', text: '次の発言' }];
    await app.user.click(toggle());
    expect(await panel().findByText('次の発言')).toBeTruthy();
  });
});
