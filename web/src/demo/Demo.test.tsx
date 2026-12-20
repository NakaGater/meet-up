// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/preact';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { FakeTimers } from '../fakeBackend.kit.js';
import { Demo, REVEAL_MS } from './Demo.js';
import { reveal } from './reveal.js';
import type { DemoStep } from './script.js';
import { createSession, type DemoHost } from './session.js';

vi.mock('./reveal.js', () => ({ reveal: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.mocked(reveal).mockClear();
  delete document.documentElement.dataset.theme;
});
// Preact schedules effects with a 35 ms fallback timer; let the last one fire before jsdom is torn down.
afterAll(() => new Promise<void>((resolve) => void setTimeout(resolve, 50)));

const STORY: DemoStep[] = [
  { wait: 1000, at: 5, caption: '会議が始まりました。', say: { speaker: '佐藤', text: 'リリース時期を決めましょう。' } },
  {
    wait: 1000,
    at: 30,
    caption: '論点と選択肢になりました。',
    show: 'i3',
    ai: {
      ops: [
        { op: 'add', kind: 'topic', text: 'リリース時期', status: 'active' },
        { op: 'add', kind: 'issue', parentId: 'i1', text: 'いつ出すか', optionMode: 'xor' },
        { op: 'add', kind: 'option', parentId: 'i2', text: '段階リリース' },
      ],
    },
  },
  { wait: 1000, at: 60, caption: '', say: { speaker: '鈴木', text: '段階リリースでいきましょう。' } },
  { wait: 1000, at: 65, caption: 'AI の仮決定です。', show: 'i2', ai: { ops: [{ op: 'update', id: 'i2', fields: { status: 'tentative', chosen: 'i3', rationale: '品質を優先' } }] } },
];

interface Rig {
  timers: FakeTimers;
  /** Tells the demo whether it is in view. */
  view(visible: boolean): Promise<void>;
  advance(ms: number): Promise<void>;
  watching(): number;
  sessions: number;
  unmount(): void;
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};

async function mount(still = false): Promise<Rig> {
  const timers = new FakeTimers();
  const host: DemoHost = { timers, now: timers.now, clipboard: { writeText: async () => {} }, prefersDark: () => false, isPhone: () => false, view: 'focus' };
  const listeners = new Set<(visible: boolean) => void>();
  const rig: Rig = {
    timers,
    sessions: 0,
    view: (visible) =>
      act(async () => {
        listeners.forEach((listener) => listener(visible));
        await flush();
      }),
    advance: (ms) =>
      act(async () => {
        timers.advance(ms);
        await flush();
      }),
    watching: () => listeners.size,
    unmount: () => undefined,
  };
  const view = render(
    <Demo
      host={host}
      still={still}
      MapView={() => <p>map</p>}
      watch={(listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }}
      create={(given) => {
        rig.sessions += 1;
        return createSession(given, STORY);
      }}
    />,
  );
  rig.unmount = () => act(() => view.unmount());
  await act(flush);
  return rig;
}

const button = (name: string): HTMLElement => screen.getByRole('button', { name });
const has = (name: string): boolean => screen.queryByRole('button', { name }) !== null;
const press = (name: string): Promise<void> =>
  act(async () => {
    fireEvent.click(button(name));
    await flush();
  });
const bar = (): HTMLElement => screen.getByRole('region', { name: 'デモの操作' });
const captionOf = (): string => (bar().querySelector('.demo-caption') as HTMLElement).textContent as string;
const note = (): HTMLElement => screen.getByRole('region', { name: '会議ノートの文字起こし' });
const lines = (): string[] => within(note()).queryAllByRole('listitem').map((item) => item.textContent as string);
const board = (): HTMLElement => document.querySelector('.demo-board') as HTMLElement;
const progress = (): HTMLProgressElement => screen.getByRole('progressbar', { name: 'デモの進み具合' }) as HTMLProgressElement;

describe('the demo before it is in view', () => {
  it('shows the note, an empty real board and the controls, and plays nothing', async () => {
    const rig = await mount();
    expect(captionOf()).toBe('Notion の会議ノートが、会議のあいだにボードになる様子を再生します。');
    expect(within(note()).getByText('定期購入 リリース判定')).toBeTruthy();
    expect(within(note()).getByText('Notion の AI ミーティングノート')).toBeTruthy();
    expect(within(note()).getByText('文字起こし').getAttribute('data-live')).toBe('false');
    expect(lines()).toEqual([]);
    // the product's own board, on the demo meeting
    expect(within(board()).getByRole('heading', { level: 1, name: '定期購入 リリース判定' })).toBeTruthy();
    expect(within(board()).getByText('LIVE')).toBeTruthy();
    expect(board().hasAttribute('inert')).toBe(false);
    expect(within(bar()).getAllByRole('button').map((element) => element.textContent)).toEqual(['再生', '最後まで進める']);
    expect([progress().value, progress().max]).toEqual([0, 4]);
    expect(document.querySelector('.demo')?.getAttribute('data-status')).toBe('idle');
    await rig.advance(60000);
    expect(lines()).toEqual([]);
    expect(rig.sessions).toBe(1);
  });
});

describe('the demo playing', () => {
  it('starts when it comes into view: lines arrive in the note, the board fills in, the caption says what happened', async () => {
    const rig = await mount();
    await rig.view(true);
    expect(has('一時停止')).toBe(true);
    expect(has('再生')).toBe(false);
    expect(within(note()).getByText('文字起こし中').getAttribute('data-live')).toBe('true');
    await rig.advance(1000);
    expect(lines()).toEqual(['佐藤リリース時期を決めましょう。']);
    expect(captionOf()).toBe('会議が始まりました。');
    await rig.advance(1000);
    expect(captionOf()).toBe('論点と選択肢になりました。');
    expect(within(board()).getByRole('heading', { name: 'いつ出すか' })).toBeTruthy();
    expect(within(board()).getByText('段階リリース')).toBeTruthy();
    expect([progress().value, progress().max]).toEqual([2, 4]);
    await rig.advance(1000);
    // a step without a caption keeps the one before
    expect(captionOf()).toBe('論点と選択肢になりました。');
    expect(lines()).toHaveLength(2);
    // the lines scroll in their box, which therefore takes the focus
    expect(within(note()).getByRole('group', { name: '発言' }).tabIndex).toBe(0);
  });
  it('only shows the board while it plays; a click on it holds the story and hands the board over', async () => {
    const rig = await mount();
    await rig.view(true);
    expect(board().getAttribute('inert')).toBe('true');
    await press('クリックで一時停止して、ボードを操作できます');
    expect(board().hasAttribute('inert')).toBe(false);
    expect(has('クリックで一時停止して、ボードを操作できます')).toBe(false);
    expect(has('再生')).toBe(true);
    await rig.advance(60000);
    expect(lines()).toEqual([]);
  });
  it('pauses and continues with its button', async () => {
    const rig = await mount();
    await rig.view(true);
    await rig.advance(1000);
    await press('一時停止');
    expect(document.querySelector('.demo')?.getAttribute('data-status')).toBe('paused');
    await rig.advance(60000);
    expect(lines()).toHaveLength(1);
    await press('再生');
    await rig.advance(2000);
    expect(lines()).toHaveLength(2);
  });
  it('holds while it is out of view and continues when it is back', async () => {
    const rig = await mount();
    await rig.view(true);
    await rig.advance(1000);
    await rig.view(false);
    expect(has('再生')).toBe(true);
    // told again that it is out of view: still held for the same reason
    await rig.view(false);
    await rig.advance(60000);
    expect(lines()).toHaveLength(1);
    await rig.view(true);
    expect(has('一時停止')).toBe(true);
    await rig.advance(2000);
    expect(lines()).toHaveLength(2);
  });
  it.each(['一時停止', 'クリックで一時停止して、ボードを操作できます'])('stays paused when the visitor paused it (%s), also after leaving and coming back into view', async (control) => {
    const rig = await mount();
    await rig.view(true);
    await press(control);
    await rig.view(false);
    await rig.view(true);
    expect(has('再生')).toBe(true);
    await rig.advance(60000);
    expect(lines()).toEqual([]);
  });
  it('does not start again on its own after the visitor took over a story that was held out of view', async () => {
    const rig = await mount();
    await rig.view(true);
    await rig.view(false);
    await press('再生');
    await press('一時停止');
    await rig.view(true);
    expect(has('再生')).toBe(true);
  });
  it('brings the card a step is about into view a moment after the step, smoothly, and only while it plays', async () => {
    const rig = await mount();
    await rig.view(true);
    await rig.advance(1000);
    await rig.advance(REVEAL_MS);
    // the first step is about no card
    expect(reveal).not.toHaveBeenCalled();
    await rig.advance(1000 - REVEAL_MS);
    await rig.advance(REVEAL_MS - 1);
    expect(reveal).not.toHaveBeenCalled();
    await rig.advance(1);
    expect(vi.mocked(reveal).mock.calls).toEqual([[board(), 'i3', true]]);
    await rig.advance(1000 - REVEAL_MS);
    await rig.advance(REVEAL_MS);
    expect(reveal).toHaveBeenCalledTimes(1);
  });
  it('does not move the board for a step the visitor paused right after', async () => {
    const rig = await mount();
    await rig.view(true);
    await rig.advance(2000);
    await press('一時停止');
    await rig.advance(REVEAL_MS);
    expect(reveal).not.toHaveBeenCalled();
  });
  it('shows the card of the last step when the story ends, and when it is finished at once', async () => {
    const rig = await mount();
    await rig.view(true);
    await rig.advance(4000);
    vi.mocked(reveal).mockClear();
    await rig.advance(REVEAL_MS);
    expect(vi.mocked(reveal).mock.calls).toEqual([[board(), 'i2', true]]);
    rig.unmount();
    vi.mocked(reveal).mockClear();
    const other = await mount();
    await press('最後まで進める');
    await other.advance(REVEAL_MS - 1);
    expect(reveal).not.toHaveBeenCalled();
    await other.advance(1);
    expect(vi.mocked(reveal).mock.calls).toEqual([[board(), 'i2', true]]);
  });
});

describe('the demo at its end', () => {
  it('hands the board over: an invitation, a board that takes the visitor\'s confirmation, and a way to play it again', async () => {
    const rig = await mount();
    await rig.view(true);
    await rig.advance(4000);
    expect(document.querySelector('.demo')?.getAttribute('data-status')).toBe('done');
    expect(captionOf()).toBe('ここからは、あなたの番です。カードを直す、仮決定を確定する、付箋を足す。このボードは本物です。');
    expect(within(bar()).getAllByRole('button').map((element) => element.textContent)).toEqual(['もう一度再生']);
    expect(board().hasAttribute('inert')).toBe(false);
    expect([progress().value, progress().max]).toEqual([4, 4]);
    expect(within(note()).getByText('文字起こし')).toBeTruthy();
    // the sandbox: the real board confirms the AI's tentative decision under the visitor's name
    await act(async () => {
      fireEvent.click(within(board()).getAllByRole('button', { name: /確定/ })[0] as HTMLElement);
      await flush();
    });
    await rig.advance(100);
    expect(within(board()).getAllByText(/あなた.*確定|確定.*あなた/).length).toBeGreaterThan(0);
  });
  it('skips to the end when asked, from before the start too', async () => {
    await mount();
    await press('最後まで進める');
    expect(lines()).toHaveLength(2);
    expect(has('最後まで進める')).toBe(false);
    expect(within(board()).getAllByText('仮決定').length).toBeGreaterThan(0);
  });
  it('plays again from the start on a fresh meeting', async () => {
    const rig = await mount();
    await press('最後まで進める');
    await press('もう一度再生');
    expect(rig.sessions).toBe(2);
    expect(lines()).toEqual([]);
    expect(has('一時停止')).toBe(true);
    expect(within(board()).queryByText('仮決定')).toBeNull();
    await rig.advance(1000);
    expect(lines()).toHaveLength(1);
    // and a third time, on a third meeting
    await press('最後まで進める');
    await press('もう一度再生');
    expect(rig.sessions).toBe(3);
    expect(has('一時停止')).toBe(true);
  });
  it('a run that follows keeps to the view: it holds out of view and continues when back', async () => {
    const rig = await mount();
    await press('最後まで進める');
    await press('もう一度再生');
    await rig.view(false);
    expect(has('再生')).toBe(true);
    await rig.view(true);
    expect(has('一時停止')).toBe(true);
  });
});

describe('the demo for a visitor who asked for reduced motion', () => {
  it('shows the finished board at once and plays nothing on its own, in view or not', async () => {
    const rig = await mount(true);
    expect(lines()).toHaveLength(2);
    expect(within(board()).getAllByText('仮決定').length).toBeGreaterThan(0);
    expect(within(bar()).getAllByRole('button').map((element) => element.textContent)).toEqual(['再生']);
    await rig.view(true);
    await rig.advance(60000);
    expect(within(bar()).getAllByRole('button').map((element) => element.textContent)).toEqual(['再生']);
    expect(rig.sessions).toBe(1);
  });
  it('plays from the start when asked, moving the board without animation, and offers to play again afterwards', async () => {
    const rig = await mount(true);
    await press('再生');
    expect(lines()).toEqual([]);
    expect(has('一時停止')).toBe(true);
    await rig.advance(2000);
    await rig.advance(REVEAL_MS);
    expect(vi.mocked(reveal).mock.calls).toEqual([[board(), 'i3', false]]);
    await rig.advance(2000);
    expect(within(bar()).getAllByRole('button').map((element) => element.textContent)).toEqual(['もう一度再生']);
  });
});

describe('the demo leaving the page', () => {
  it('stops watching whether it is in view', async () => {
    const rig = await mount();
    expect(rig.watching()).toBe(1);
    rig.unmount();
    expect(rig.watching()).toBe(0);
  });
});
