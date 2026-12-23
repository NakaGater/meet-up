// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/preact';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { FakeTimers } from '../fakeBackend.kit.js';
import { expectNoJapanese } from '../harness.test.kit.js';
import { language } from '../i18n/lang.js';
import { Demo } from './Demo.js';
import type { DemoHost } from './session.js';

vi.mock('./reveal.js', () => ({ reveal: vi.fn() }));

afterEach(() => {
  cleanup();
  language.set('ja');
  delete document.documentElement.dataset.theme;
});
afterAll(() => new Promise<void>((resolve) => void setTimeout(resolve, 50)));

const flush = async (): Promise<void> => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};

async function mount(still = false) {
  const timers = new FakeTimers();
  const host: DemoHost = { timers, now: timers.now, lang: 'en', clipboard: { writeText: async () => {} }, prefersDark: () => false, isPhone: () => false, view: 'focus' };
  const listeners = new Set<(visible: boolean) => void>();
  render(
    <Demo
      host={host}
      still={still}
      MapView={() => <p>map</p>}
      watch={(listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }}
    />,
  );
  await act(flush);
  return {
    view: (visible: boolean) =>
      act(async () => {
        listeners.forEach((listener) => listener(visible));
        await flush();
      }),
    advance: (ms: number) =>
      act(async () => {
        timers.advance(ms);
        await flush();
      }),
  };
}
const press = (name: string): Promise<void> =>
  act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
    await flush();
  });
const bar = () => screen.getByRole('region', { name: 'Demo controls' });
const note = () => screen.getByRole('region', { name: 'Meeting note transcript' });

describe('the demo in English', () => {
  it('speaks English before it plays: the note, the controls and the real board', async () => {
    await mount();
    expect(within(bar()).getByRole('status').textContent).toBe('Watch a Notion meeting note become a board while the meeting is still going.');
    expect(within(bar()).getAllByRole('button').map((element) => element.textContent)).toEqual(['Play', 'Skip to the end']);
    expect(within(note()).getByText('Release review')).toBeTruthy();
    expect(within(note()).getByText('Notion AI Meeting Notes')).toBeTruthy();
    expect(within(note()).getByText('Transcript')).toBeTruthy();
    expect(within(note()).getByRole('group', { name: 'Spoken lines' })).toBeTruthy();
    expect(screen.getByRole('progressbar', { name: 'Demo progress' })).toBeTruthy();
    expectNoJapanese();
  });
  it('plays the English meeting, can be paused, and ends inviting the visitor to try the board', async () => {
    const rig = await mount();
    await rig.view(true);
    expect(within(note()).getByText('Transcribing')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Click to pause and use the board' })).toBeTruthy();
    await rig.advance(700);
    expect(within(note()).getByRole('listitem').textContent).toContain('Maya');
    await press('Pause');
    await press('Skip to the end');
    expect(within(bar()).getByRole('status').textContent).toBe('Your turn. Edit a card, confirm a tentative decision, add a sticky note. This board is real.');
    expect(screen.getByRole('button', { name: 'Play again' })).toBeTruthy();
    expectNoJapanese();
  });
  it('offers to play the finished story to a visitor who asked for no motion', async () => {
    await mount(true);
    expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy();
    expectNoJapanese();
  });
});
