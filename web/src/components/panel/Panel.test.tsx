// @vitest-environment jsdom
import { fireEvent, screen, within } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { TRANSCRIPT_MIN_MS, TRANSCRIPT_POLL_MS } from '../../store.js';
import type { BoardItem, TranscriptSegment } from '../../../../src/core/types.js';
import { fakeUi, makeItem, makeSnapshot, renderBoard, revealed, T0_MS, type BoardOptions } from '../../harness.test.kit.js';
import type { PanelName } from '../../state.js';
import { Panel } from './Panel.js';

const iso = (minutes: number): string => new Date(T0_MS + minutes * 60000).toISOString();
const show = async (panel: Exclude<PanelName, ''>, items: BoardItem[] = [], options: BoardOptions = {}) => {
  const ui = fakeUi();
  const h = await renderBoard((ctx) => <Panel ctx={ctx} ui={ui} panel={ctx.store.getState().panel || panel} />, makeSnapshot(items), options);
  return { ...h, ui };
};

describe('Panel', () => {
  it('is a tabbed side panel', async () => {
    const h = await show('inbox');
    const panel = screen.getByRole('complementary', { name: 'サイドパネル' });
    expect(within(panel).getAllByRole('tab').map((tab) => [tab.textContent, tab.getAttribute('aria-selected')])).toEqual([
      ['要確認', 'true'],
      ['文字起こし', 'false'],
      ['ここまでの要点', 'false'],
    ]);
    expect(within(panel).getByRole('tabpanel', { name: '要確認' })).toBeTruthy();
    await h.user.click(screen.getByRole('tab', { name: '文字起こし' }));
    expect(h.store.getState().panel).toBe('transcript');
    expect(screen.getByRole('tabpanel', { name: '文字起こし' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '文字起こし' }).getAttribute('aria-selected')).toBe('true');
    await h.user.click(screen.getByRole('tab', { name: '要確認' }));
    expect(h.store.getState().panel).toBe('inbox');
  });
  it('closes', async () => {
    const h = await show('inbox', [], { prepare: (store) => store.setPanel('inbox') });
    await h.user.click(screen.getByRole('button', { name: 'パネルを閉じる' }));
    expect(h.store.getState().panel).toBe('');
  });
});

describe('Inbox', () => {
  const items = [
    makeItem({ id: 'i1001', kind: 'topic', text: '料金', status: 'active', plannedMinutes: 1, activeSeconds: 120 }),
    makeItem({ id: 'i2', kind: 'issue', parentId: 'i1001', text: '上限をどうするか', status: 'tentative', chosen: ['i603'], updatedAt: iso(3), reconsider: '前提が変わったかもしれません' }),
    makeItem({ id: 'i603', kind: 'option', parentId: 'i2', text: '月 3 回まで', status: 'open' }),
    makeItem({ id: 'i304', kind: 'fact', parentId: 'i1001', text: '転換率は 4%', confidence: 'low', updatedAt: iso(7), version: 2 }),
    makeItem({ id: 'i905', kind: 'risk', parentId: 'i1001', text: '解約が増える', confidence: 'low' }),
  ];
  it('says so when nothing waits', async () => {
    await show('inbox');
    expect(screen.getByText('確認待ちはありません')).toBeTruthy();
    expect(screen.queryByRole('region')).toBeNull();
  });
  it('groups what waits by what it asks for, with counts', async () => {
    await show('inbox', items);
    expect(screen.queryByText('確認待ちはありません')).toBeNull();
    expect(screen.getAllByRole('region').map((region) => region.getAttribute('aria-label'))).toEqual(['決定の確認', '聞き取りに自信がない項目', '予定時間を超過', '再検討の提案']);
    expect(screen.getAllByRole('heading', { level: 4 }).map((heading) => heading.textContent)).toEqual(['決定の確認1', '聞き取りに自信がない項目2', '予定時間を超過1', '再検討の提案1']);
    const low = screen.getByRole('region', { name: '聞き取りに自信がない項目' });
    expect(within(low).getAllByRole('listitem').map((entry) => within(entry).getByTitle('このカードへ移動').textContent)).toEqual(['転換率は 4%', '解約が増える']);
  });
  it('shows what kind of card it is about, when it came up, and what was decided', async () => {
    await show('inbox', items);
    const decision = within(screen.getByRole('region', { name: '決定の確認' })).getByRole('listitem');
    expect(within(decision).getByText('論点')).toBeTruthy();
    expect(within(decision).getByText('3:00')).toBeTruthy();
    expect(within(decision).getByText('月 3 回まで')).toBeTruthy();
    const fact = within(screen.getByRole('region', { name: '聞き取りに自信がない項目' })).getAllByRole('listitem')[0] as HTMLElement;
    expect(within(fact).getByText('前提・事実')).toBeTruthy();
    expect(within(fact).getByText('7:00')).toBeTruthy();
    expect(within(fact).queryByText('月 3 回まで')).toBeNull();
    expect(within(screen.getByRole('region', { name: '再検討の提案' })).getByText('前提が変わったかもしれません')).toBeTruthy();
  });
  it('jumps to the card', async () => {
    const h = await show('inbox', items);
    await h.user.click(screen.getByRole('button', { name: '転換率は 4%' }));
    expect(h.ui.calls).toEqual(['jump:i304']);
  });
  it('answers checks in place, and only offers that where there is something to confirm', async () => {
    const h = await show('inbox', items);
    expect(within(screen.getByRole('region', { name: '決定の確認' })).getByRole('group', { name: '決定の確認' })).toBeTruthy();
    expect(within(screen.getByRole('region', { name: '予定時間を超過' })).queryByRole('group')).toBeNull();
    expect(within(screen.getByRole('region', { name: '再検討の提案' })).queryByRole('group')).toBeNull();
    const low = screen.getByRole('region', { name: '聞き取りに自信がない項目' });
    await h.user.click(within(low).getAllByRole('button', { name: '合っている' })[0] as HTMLElement);
    expect(h.ops()).toEqual([{ op: 'confirm', id: 'i304', baseVersion: 2 }]);
    await h.settle();
    expect(within(screen.getByRole('region', { name: '聞き取りに自信がない項目' })).getAllByRole('listitem')).toHaveLength(1);
  });
  it('puts a hint away for this user only', async () => {
    const h = await show('inbox', items);
    const overtime = screen.getByRole('region', { name: '予定時間を超過' });
    expect(within(overtime).getByRole('button', { name: '料金' })).toBeTruthy();
    await h.user.click(within(overtime).getByRole('button', { name: 'このお知らせを閉じる' }));
    expect(screen.queryByRole('region', { name: '予定時間を超過' })).toBeNull();
    expect(h.store.getState().dismissed).toEqual(['over_time:i1001']);
    expect(h.ops()).toEqual([]);
  });
});

describe('Transcript', () => {
  const segments: TranscriptSegment[] = [
    { seq: 1, sourceId: 's1', speaker: '田中', text: '始めます' },
    { seq: 2, sourceId: 's2', speaker: '', text: '値段の話です' },
    { seq: 3, sourceId: 's3', speaker: '佐藤', text: '月 3 回でどうでしょう' },
    { seq: 4, sourceId: 's4', speaker: '佐藤', text: '以上です' },
  ];
  const items = [
    makeItem({ id: 'i1', kind: 'issue', text: '上限', status: 'diverging', evidence: ['s2'] }),
    makeItem({ id: 'i602', kind: 'option', parentId: 'i1', text: '月 3 回', evidence: ['s3', 's2'] }),
    makeItem({ id: 'i503', kind: 'note', text: '手書き', origin: 'human' }),
  ];
  const spoken = (options: BoardOptions = {}) => show('transcript', items, { before: (backend) => void (backend.transcript = segments), ...options });
  const line = (text: RegExp): HTMLElement => screen.getByRole('button', { name: text });

  it('loads the utterances when opened and lists them with their speakers', async () => {
    const h = await spoken();
    expect(h.backend.count('GET /transcript?after=0')).toBe(1);
    expect(within(screen.getByRole('list')).getAllByRole('listitem').map((entry) => entry.textContent)).toEqual(['田田中始めます', '?話者不明値段の話です', '佐佐藤月 3 回でどうでしょう', '佐佐藤以上です']);
    expect(screen.queryByText('まだ発話がありません。')).toBeNull();
    expect(screen.queryByText('読み込み中…')).toBeNull();
  });
  it('says so while loading, and when nothing was said yet', async () => {
    const h = await show('transcript', items, { before: (backend) => void (backend.fail.transcript = 500) });
    expect(screen.getByRole('status').textContent).toBe('文字起こしを読み込めませんでした。「更新」でもう一度お試しください。');
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.queryByText('まだ発話がありません。')).toBeNull();
    delete h.backend.fail.transcript;
    await h.user.click(screen.getByRole('button', { name: '更新' }));
    await h.settle();
    expect(screen.getByRole('status').textContent).toBe('');
    expect(screen.getByText('まだ発話がありません。')).toBeTruthy();
  });
  it('shows that it is loading', async () => {
    let release = (): void => undefined;
    const h = await show('transcript', items, {
      before: (backend) => {
        const real = backend.fetch;
        backend.fetch = async (url, init) => {
          if (url.includes('/transcript')) await new Promise<void>((resolve) => (release = resolve));
          return real(url, init);
        };
      },
    });
    expect(screen.getByRole('status').textContent).toBe('読み込み中…');
    release();
    await h.settle();
    expect(screen.getByRole('status').textContent).toBe('');
  });
  it('fetches what was said since with 更新', async () => {
    const h = await spoken();
    h.backend.transcript = [...segments, { seq: 5, sourceId: 's5', speaker: '鈴木', text: '追加です' }];
    await h.user.click(screen.getByRole('button', { name: '更新' }));
    await h.settle();
    expect(h.backend.requests.at(-1)).toBe('GET /transcript?after=4');
    expect(line(/追加です/)).toBeTruthy();
  });
  it('marks the utterances cards were made from', async () => {
    await spoken();
    const marks = screen.getAllByTitle('この発話から作られたカードがあります');
    expect(marks.map((mark) => mark.closest('button')?.textContent)).toEqual(['?話者不明値段の話です', '佐佐藤月 3 回でどうでしょう']);
  });
  it('highlights the evidence of the selected card and scrolls to the first of it', async () => {
    const h = await spoken({ prepare: (store) => store.select(['i602']) });
    const current = (): string[] => screen.getAllByRole('button', { current: true }).map((entry) => entry.textContent ?? '');
    expect(current()).toEqual(['?話者不明値段の話です', '佐佐藤月 3 回でどうでしょう']);
    expect(revealed.map((entry) => [entry.element.textContent, entry.options])).toEqual([['?話者不明値段の話です', { block: 'nearest' }]]);
    expect(line(/始めます/).getAttribute('aria-current')).toBe('false');
    h.store.select(['i503']);
    await h.settle();
    expect(screen.queryAllByRole('button', { current: true })).toEqual([]);
    expect(revealed).toHaveLength(1);
  });
  it('selects the cards made from an utterance', async () => {
    const h = await spoken();
    await h.user.click(line(/値段の話です/));
    expect(h.store.getState().selection).toEqual(['i1', 'i602']);
    await h.user.click(line(/月 3 回でどうでしょう/));
    expect(h.store.getState().selection).toEqual(['i602']);
    await h.user.click(line(/始めます/));
    expect(h.store.getState().selection).toEqual([]);
  });
});

describe('Transcript, following the meeting', () => {
  const said = (seq: number, text: string): TranscriptSegment => ({ seq, sourceId: `s${seq}`, speaker: '田中', text });
  const open = (options: BoardOptions = {}) =>
    show('transcript', [], { before: (backend) => void (backend.transcript = [said(1, '始めます')]), prepare: (store) => store.setPanel('transcript'), ...options });
  const texts = (): string[] => within(screen.getByRole('list')).getAllByRole('listitem').map((entry) => entry.textContent ?? '');

  it('says that new utterances are added by themselves, and still offers 更新', async () => {
    await open();
    expect(screen.getByText(/新しい発話は自動で追加されます。/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '更新' })).toBeTruthy();
    expect(screen.queryByText(/更新.*押/)).toBeNull();
  });
  it('shows what was said as soon as the board moves on', async () => {
    const h = await open();
    await h.advance(TRANSCRIPT_MIN_MS);
    h.backend.transcript = [said(1, '始めます'), said(2, '次です')];
    h.backend.change([makeItem({ id: 'i1', kind: 'note', text: 'x' })]);
    await h.settle();
    expect(texts()).toEqual(['田田中始めます', '田田中次です']);
    expect(h.backend.requests.filter((request) => request.startsWith('GET /transcript'))).toEqual(['GET /transcript?after=0', 'GET /transcript?after=1']);
  });
  it('shows what was said while the board stays as it is, within the poll interval', async () => {
    const h = await open();
    h.backend.transcript = [said(1, '始めます'), said(2, '次です')];
    await h.advance(TRANSCRIPT_POLL_MS);
    expect(texts()).toEqual(['田田中始めます', '田田中次です']);
  });
  it('shows nothing about a failed automatic fetch, and the note stays for the manual one', async () => {
    const h = await open();
    h.backend.fail.transcript = 500;
    await h.advance(TRANSCRIPT_POLL_MS);
    expect(screen.getByRole('status').textContent).toBe('');
    expect(texts()).toEqual(['田田中始めます']);
  });
  it('keeps the reader at the end when they were there, and where they are when they scrolled up', async () => {
    const h = await open();
    const box = screen.getByRole('tabpanel');
    const metrics = { scrollHeight: 1000, clientHeight: 300, scrollTop: 0 };
    for (const key of ['scrollHeight', 'clientHeight', 'scrollTop'] as const) {
      Object.defineProperty(box, key, { configurable: true, get: () => metrics[key], set: (value: number) => void (metrics[key] = value) });
    }
    const grow = async (seq: number, height: number): Promise<void> => {
      h.backend.transcript = [...h.backend.transcript, said(seq, `発話 ${seq}`)];
      metrics.scrollHeight = height;
      await h.advance(TRANSCRIPT_POLL_MS);
    };
    metrics.scrollTop = 700;
    fireEvent.scroll(box);
    await grow(2, 1100);
    expect(metrics.scrollTop).toBe(1100);
    metrics.scrollTop = 200;
    fireEvent.scroll(box);
    await grow(3, 1200);
    expect(metrics.scrollTop).toBe(200);
    expect(texts()).toHaveLength(3);
  });
});
