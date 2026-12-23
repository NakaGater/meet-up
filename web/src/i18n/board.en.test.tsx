// @vitest-environment jsdom
// The board in English, surface by surface: each shows English words and nothing in Japanese is left over.
// (The meeting's own words are English here, so anything Japanese found would be the board's.)
import { act, fireEvent, screen, within } from '@testing-library/preact';
import type { JSX } from 'preact';
import { describe, expect, it } from 'vitest';
import type { BoardItem, BoardSnapshot } from '../../../src/core/types.js';
import { boxOf, fakeEnv, showMap } from '../components/map/map.test.kit.js';
import { MapView } from '../components/map/MapView.js';
import type { MapViewProps } from '../components/ctx.js';
import { expectNoJapanese, makeEvent, makeItem, makeSnapshot, renderApp, renderBoard, settle, T0_MS, type AppOptions } from '../harness.test.kit.js';
import { Banners } from '../components/shell/Banners.js';
import { language } from './lang.js';

const at = (minutes: number): string => new Date(T0_MS + minutes * 60000).toISOString();

const items: BoardItem[] = [
  makeItem({ id: 'i101', kind: 'topic', text: 'Launch', status: 'active', plannedMinutes: 1, activeSeconds: 120 }),
  makeItem({ id: 'i201', kind: 'issue', parentId: 'i101', text: 'When to ship', status: 'decided', optionMode: 'xor', chosen: ['i302'], rationale: 'It is safer', confirmedBy: 'Sam', axis: 'speed vs quality', reconsider: 'A premise changed' }),
  makeItem({ id: 'i301', kind: 'option', parentId: 'i201', text: 'All at once', status: 'rejected', rejectedReason: 'Too risky' }),
  makeItem({ id: 'i401', kind: 'pro', parentId: 'i301', text: 'Big splash', confidence: 'low', lockedFields: ['text'], pos: { x: 10, y: 20 }, reactions: { like: ['Sam', 'Ann'] } }),
  makeItem({ id: 'i302', kind: 'option', parentId: 'i201', text: 'In stages' }),
  makeItem({ id: 'i102', kind: 'topic', text: 'Announcement', status: 'pending' }),
  makeItem({ id: 'i202', kind: 'issue', parentId: 'i102', text: 'Which channel', status: 'tentative', optionMode: 'any', chosen: ['i303', 'i304'] }),
  makeItem({ id: 'i303', kind: 'option', parentId: 'i202', text: 'Email', confirmedBy: 'Ann' }),
  makeItem({ id: 'i304', kind: 'option', parentId: 'i202', text: 'Push' }),
  makeItem({ id: 'i203', kind: 'issue', parentId: 'i102', text: 'Who writes it', status: 'diverging' }),
  makeItem({ id: 'i305', kind: 'option', parentId: 'i203', text: 'Marketing' }),
  makeItem({ id: 'i501', kind: 'con', parentId: 'i305', text: 'No time' }),
  makeItem({ id: 'i601', kind: 'fact', parentId: 'i101', text: 'Review takes two days', evidence: ['s1'] }),
  makeItem({ id: 'i602', kind: 'risk', parentId: 'i101', text: 'Outage' }),
  makeItem({ id: 'i603', kind: 'open_question', parentId: 'i101', text: 'Budget?', status: 'open', owner: 'Ann' }),
  makeItem({ id: 'i604', kind: 'action_item', parentId: 'i101', text: 'Send the quote', status: 'todo', owner: 'Sam', due: 'Friday' }),
  makeItem({ id: 'i605', kind: 'action_item', parentId: 'i101', text: 'Book the room', status: 'todo' }),
  makeItem({ id: 'i606', kind: 'parking', parentId: 'i101', text: 'Rebranding' }),
  makeItem({ id: 'i701', kind: 'note', text: 'Ask legal', origin: 'human' }),
  makeItem({ id: 'i702', kind: 'fact', text: 'Old idea', deleted: true }),
  makeItem({ id: 'i801', kind: 'link', text: '', linkType: 'opposes', from: 'i401', to: 'i302' }),
  makeItem({ id: 'i802', kind: 'link', text: '', linkType: 'supports', from: 'i601', to: 'i302' }),
];
const meeting: Partial<BoardSnapshot['meeting']> = { title: 'Weekly', summary: 'Deciding how to launch.', nextUp: 'Pick a writer' };
const snapshot = (over: Partial<BoardSnapshot['meeting']> = {}, list: BoardItem[] = items): BoardSnapshot => makeSnapshot(structuredClone(list), { ...meeting, ...over });
const env = fakeEnv();
function Canvas({ ctx }: MapViewProps): JSX.Element {
  return <MapView ctx={ctx} env={env} />;
}
const app = (options: AppOptions = {}, board: BoardSnapshot = snapshot()) => renderApp(board, { languages: ['en-US'], name: 'Sam', MapView: Canvas, ...options });
const button = (name: string | RegExp): HTMLElement => screen.getByRole('button', { name });
const key = (name: string): boolean => fireEvent.keyDown(document.body, { key: name });
/** Lets the canvas measure and draw. */
const drawn = async (): Promise<void> => {
  for (let round = 0; round < 2; round++) {
    await act(async () => {
      env.remeasure();
      env.runFrames();
    });
  }
  await settle();
};
const reads = (...words: Array<string | RegExp>): void => {
  for (const word of words) expect(screen.getAllByText(word).length, String(word)).toBeGreaterThan(0);
};

describe('the board for someone whose browser does not ask for Japanese', () => {
  it('greets a newcomer in English and marks the page as English', async () => {
    await app({ name: '' });
    expect(screen.getByRole('heading', { level: 1, name: 'Join the live meeting board' })).toBeTruthy();
    expect(screen.getByRole('form', { name: 'Enter your name' })).toBeTruthy();
    expect(screen.getByLabelText('Your name')).toBeTruthy();
    expect(button('Join')).toBeTruthy();
    expect(document.documentElement.lang).toBe('en');
    expect(document.title).toBe('Live meeting board');
    expectNoJapanese();
  });

  it('explains a broken link', async () => {
    await app({ hash: '#/nowhere' });
    reads('This meeting link is not valid', 'About this service');
    expectNoJapanese();
  });

  it.each([
    [404, 'Meeting not found'],
    [500, 'Could not load'],
    [403, 'Reconnecting…'],
  ])('says in English why there is no board (%i)', async (status, title) => {
    await app({ prepare: (backend) => void (backend.fail.snapshot = status) });
    expect(screen.getByRole('heading', { level: 1, name: title })).toBeTruthy();
    expectNoJapanese();
  });

  it('shows the top bar, the outline and every kind of card', async () => {
    await app({ phone: true });
    expect(button('Share')).toBeTruthy();
    expect(button('Catch up')).toBeTruthy();
    expect(button(/^To check: \d+ items$/)).toBeTruthy();
    expect(button('Transcript')).toBeTruthy();
    expect(button('Theme: Match system')).toBeTruthy();
    expect(button('Keyboard shortcuts')).toBeTruthy();
    expect(screen.getByRole('list', { name: 'Participants' })).toBeTruthy();
    expect(screen.getByRole('navigation', { name: 'Switch view' })).toBeTruthy();
    expect(button('Skip to the board')).toBeTruthy();
    for (const name of ['Decisions', 'Issues', 'Open questions', 'Action items', 'Facts and risks', 'Parking lot', 'Notes']) expect(screen.getAllByRole('group', { name }).length).toBeGreaterThan(0);
    for (const name of ['Pro: Big splash', 'Con: No time', 'Fact: Review takes two days', 'Risk: Outage', 'Open question: Budget?', 'Action item: Send the quote', 'Parking lot: Rebranding', 'Note: Ask legal', 'Option: In stages']) expect(screen.getByRole('article', { name })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Summary' })).toBeTruthy();
    reads('Decided', 'Tentative', 'Rejected', 'Reason: Too risky', 'Pick one', 'Can combine', 'Trade-off: speed vs quality', 'Confirmed by Sam', 'Email, Push', 'Is this decided?', 'No owner', 'No due date', 'Check', 'By hand', 'Worth revisiting:', 'Deleted (1)', /min planned/, '(over time)', 'Reopen', /decided \/ 1 tentative \/ .* action items$/);
    expect(screen.getByRole('region', { name: 'Issue 1: When to ship' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Topic 1: Launch' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Not under a topic' })).toBeTruthy();
    expectNoJapanese();
  });

  it('keeps the words of the meeting as they were said', async () => {
    const said = '来週リリースする';
    await app({ phone: true }, snapshot({ title: '定例', summary: '' }, [makeItem({ id: 'i1', kind: 'note', text: said, origin: 'human' })]));
    expect(screen.getByRole('article', { name: `Note: ${said}` })).toBeTruthy();
    expectNoJapanese(document.body, [said, '定例']);
    expect(() => expectNoJapanese(document.body)).toThrow();
  });

  it('shows the focus view', async () => {
    const h = await app();
    key('f');
    await h.settle();
    await h.user.click(button(/Issue 2/));
    expect(screen.getByRole('navigation', { name: 'Switch issue' })).toBeTruthy();
    expect(screen.getByRole('complementary', { name: 'Meeting helpers' })).toBeTruthy();
    expect(screen.getByRole('list', { name: 'So far' }).textContent).toContain('actions');
    expect(screen.getByRole('region', { name: 'Option A' })).toBeTruthy();
    reads('Follow along', 'Topic 2 · Announcement', 'Topic time', 'Decide next', 'None yet');
    expectNoJapanese();
  });

  it('shows the map and everything that floats on it', async () => {
    const h = await app();
    await drawn();
    expect(screen.getByRole('region', { name: 'Map' })).toBeTruthy();
    expect(screen.getByRole('toolbar', { name: 'Map tools' })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Zoom' })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Minimap' })).toBeTruthy();
    expect(screen.getByRole('list', { name: 'Line legend' }).textContent).toBe('OpposesSupportsBlocksLeads toAnswers');
    expect(screen.getByRole('group', { name: 'Topic: Launch' })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Issue: When to ship' })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Topic: Unsorted' })).toBeTruthy();
    expect(button('Opposes: Big splash ⇄ In stages')).toBeTruthy();
    for (const name of ['Select', 'Pan', 'Sticky note', 'Connect', 'Undo', 'Redo', 'Zoom out', 'Zoom in', 'Fit all', /^Zoom \d+% \(press for 100%\)$/]) expect(button(name)).toBeTruthy();
    reads('Follow live', 'Unsorted');
    await h.user.click(button('Sticky note'));
    reads('Click where the note should go (Esc to cancel)');
    await h.user.click(button('Connect'));
    reads('Click the card to connect from (Esc to cancel)');
    expectNoJapanese();
  });

  it('words the selection, a relation and its details', async () => {
    const h = await app();
    await drawn();
    await h.user.click(screen.getByRole('article', { name: 'Fact: Review takes two days' }));
    await drawn();
    const bar = screen.getByRole('group', { name: 'Selected cards' });
    expect(within(bar).getByRole('button', { name: 'Connect to another card' })).toBeTruthy();
    expect(within(bar).getByRole('toolbar', { name: 'Card actions' })).toBeTruthy();
    expectNoJapanese();
    await h.user.click(button('Opposes: Big splash ⇄ In stages'));
    await drawn();
    expect(screen.getByRole('dialog', { name: 'Relation' })).toBeTruthy();
    reads('Found by the AI', 'Remove relation');
    expectNoJapanese();
  });

  it('shows the share dialog with each question it asks', async () => {
    const h = await app();
    await h.user.click(button('Share'));
    expect(screen.getByRole('dialog', { name: 'Share' })).toBeTruthy();
    expect(screen.getByLabelText('Meeting link')).toBeTruthy();
    expect(screen.getByLabelText('To confirm, type the meeting name “Weekly”')).toBeTruthy();
    await h.user.click(button('Reissue link'));
    await h.user.click(button('Clear history'));
    expect(screen.getByRole('group', { name: 'Confirm reissuing the link' })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Confirm clearing the history' })).toBeTruthy();
    expectNoJapanese();
    await h.user.click(button('Clear'));
    await h.settle();
    reads('History cleared');
    expectNoJapanese();
  });

  it('shows the dialogs for the name and the keyboard shortcuts', async () => {
    const h = await app();
    await h.user.click(button('Keyboard shortcuts'));
    expect(screen.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeTruthy();
    expectNoJapanese();
    await h.user.click(button('Close'));
    await h.user.click(button('More actions'));
    await h.user.click(screen.getByRole('menuitem', { name: 'Change your name' }));
    expect(screen.getByRole('dialog', { name: 'Change your name' })).toBeTruthy();
    expect(button('Change')).toBeTruthy();
    expectNoJapanese();
  });

  it('asks in English before ending the meeting, then says it has ended', async () => {
    const h = await app();
    await h.user.click(button('More actions'));
    for (const name of ['Undo', 'Redo', 'Copy as Markdown', 'End meeting']) expect(screen.getByRole('menuitem', { name })).toBeTruthy();
    expectNoJapanese();
    await h.user.click(screen.getByRole('menuitem', { name: 'End meeting' }));
    expect(screen.getByRole('menu', { name: 'Confirm ending the meeting' })).toBeTruthy();
    expectNoJapanese();
    await h.user.click(screen.getByRole('menuitem', { name: 'End it' }));
    await h.settle();
    reads('Meeting ended. AI updates will stop shortly');
    await act(async () => void h.backend.change([], { status: 'ended', endedAt: at(30) }));
    await h.settle();
    reads('This meeting has ended. AI updates have stopped.', 'Ended');
    expectNoJapanese();
  });

  it('copies, and says so', async () => {
    const h = await app();
    await h.user.click(button('More actions'));
    await h.user.click(screen.getByRole('menuitem', { name: 'Copy as Markdown' }));
    await h.settle();
    reads('Markdown copied');
    expectNoJapanese();
    const markdown = h.copied.at(-1) ?? '';
    expect(markdown).toContain('## Decisions');
    expect(markdown).toContain('## Action items');
    expect(markdown).not.toMatch(/[\u3040-\u30ff\u4e00-\u9fff]/u);
  });

  it('edits a card, the summary and adds a card with English forms', async () => {
    const h = await app({ phone: true });
    for (const name of ['Issue heading: When to ship', 'Topic heading: Launch']) {
      fireEvent.doubleClick(screen.getByRole('group', { name }));
      await h.settle();
      expectNoJapanese();
      await h.user.click(button('Cancel'));
    }
    fireEvent.doubleClick(screen.getByRole('article', { name: 'Action item: Send the quote' }));
    await h.settle();
    expect(screen.getByRole('form', { name: 'Edit action item' })).toBeTruthy();
    expectNoJapanese();
    await act(async () => void h.backend.changeSilently([{ ...(items.find((item) => item.id === 'i604') as BoardItem), text: 'Send it today', version: 2 }]));
    await h.user.type(screen.getByLabelText('Text'), '!');
    await h.user.click(button('Save'));
    await h.settle();
    expect(screen.getByRole('group', { name: 'Change by someone else' })).toBeTruthy();
    reads('Someone else updated this first. Check the latest version and try again', 'Text: Send it today', 'Use their version');
    expectNoJapanese();
    await h.user.click(button('Cancel'));
    await h.user.click(button('Edit summary'));
    expect(screen.getByRole('form', { name: 'Edit summary' })).toBeTruthy();
    expectNoJapanese();
    await h.user.click(button('Cancel'));
    await h.user.click(button('Add a topic or card'));
    expect(screen.getByRole('form', { name: 'Add a topic or card' })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Type' })).toBeTruthy();
    expectNoJapanese();
  });

  it('shows catch-up, the inbox and the transcript', async () => {
    const h = await app({
      prepare: (backend) =>
        void (backend.transcript = [
          { seq: 1, sourceId: 's1', speaker: 'Ann', text: 'Reviews take two days' },
          { seq: 2, sourceId: 's2', speaker: '', text: 'Right' },
        ]),
    });
    await h.user.click(button('Catch up'));
    const panel = screen.getByRole('complementary', { name: 'Side panel' });
    for (const name of ['Current topic', 'Summary', 'Decided', 'Tentative', 'Open questions', 'Action items', 'Decide next']) expect(within(panel).getByRole('region', { name })).toBeTruthy();
    expect(within(panel).getByText('Owner: Sam · Due: Friday')).toBeTruthy();
    expectNoJapanese();
    await h.user.click(screen.getByRole('tab', { name: /^To check/ }));
    for (const name of ['Confirm decision', 'Over time', 'No owner yet', 'No due date yet', 'Worth revisiting']) expect(within(panel).getByRole('region', { name })).toBeTruthy();
    expect(within(panel).getAllByRole('button', { name: 'Dismiss this' }).length).toBeGreaterThan(0);
    expectNoJapanese();
    await h.user.click(screen.getByRole('tab', { name: 'Transcript' }));
    await h.settle();
    expect(within(panel).getByText('Unknown speaker')).toBeTruthy();
    expect(within(panel).getByTitle('Cards were made from this line')).toBeTruthy();
    expect(button('Refresh')).toBeTruthy();
    expectNoJapanese();
    await h.user.click(button('Close panel'));
  });

  it('says in English when the panels have nothing to show', async () => {
    const h = await app({}, snapshot({ summary: '', nextUp: '' }, []));
    await h.user.click(button('Catch up'));
    reads('Nothing to catch up on yet');
    await h.user.click(screen.getByRole('tab', { name: /^To check/ }));
    reads('Nothing to check');
    await h.user.click(screen.getByRole('tab', { name: 'Transcript' }));
    await h.settle();
    reads('Nothing has been said yet.');
    await h.user.click(button('Timeline'));
    await h.settle();
    reads('Nothing recorded yet.');
    key('o');
    await h.settle();
    reads(/^Nothing here yet/);
    key('f');
    await h.settle();
    reads(/^No issues yet/);
    expectNoJapanese();
  });

  it('shows the timeline, the past and the way back', async () => {
    const h = await app(
      {
        phone: true,
        prepare: (backend) =>
          void (backend.events = [
            makeEvent(1, [makeItem({ id: 'i101', kind: 'topic', text: 'Launch', status: 'active' })]),
            makeEvent(2, [makeItem({ id: 'i201', kind: 'issue', text: 'When to ship', status: 'decided' })]),
          ]),
      },
      snapshot({ historyTruncated: true, historyClearedAt: '2026-12-15T00:00:00.000Z', revision: 2 }),
    );
    await h.user.click(button('Timeline'));
    await h.settle();
    const slider = screen.getByRole('slider', { name: 'Meeting time. Move to see the board as it was then' });
    expect(slider.getAttribute('aria-valuetext')).toMatch(/\(live\)$/);
    expect(button(/Decided: When to ship$/)).toBeTruthy();
    const notes = screen.getByRole('list', { name: 'Notes on the history' }).textContent;
    expect(notes).toMatch(/The history was cleared on \w{3}, Dec 1\d, \d/);
    expect(notes).toContain('The history is full: later changes were not recorded');
    fireEvent.keyDown(slider, { key: 'Home' });
    await h.settle();
    reads('Viewing the past', 'Back to live');
    expectNoJapanese();
  });

  it('tells in English that a limit stopped the AI, and what is near', async () => {
    language.set('en');
    for (const stopCause of ['month', 'meeting_time', 'system'] as const) {
      const h = await renderBoard((ctx) => <Banners ctx={ctx} />, makeSnapshot([], { aiPaused: 'plan', stopCause, usageWarning: 'one_left' }));
      expect(h.container.textContent).toContain('1 free meeting left this month');
      expect(h.container.textContent).toMatch(/\. You can keep editing by hand\..*Paid plans \(coming soon\): .* See plans/);
      expectNoJapanese(h.container);
      h.unmount();
    }
    for (const [usageWarning, words] of [
      ['last_one', 'This is your last free meeting this month'],
      ['hours', 'You have used 80% of this month’s AI time'],
    ] as const) {
      const h = await renderBoard((ctx) => <Banners ctx={ctx} />, { ...makeSnapshot([], { aiPaused: 'budget', usageWarning }), paidPlans: true });
      expect(h.container.textContent).toContain(words);
      expect(h.container.textContent).toContain('AI updates have stopped because a usage limit was reached.');
      expectNoJapanese(h.container);
      h.unmount();
    }
  });

  it('words the plate of an issue seen from far away, and who else is on the board', async () => {
    language.set('en');
    const h = await showMapFarOut();
    h.store.presence.apply([{ type: 'presence', peer: 'p2', name: 'Ann', cursor: null, selection: 'i302' }], h.timers.now());
    await h.settle();
    reads('Ann is here', '1 option on the table');
    expect(screen.getAllByRole('group', { name: 'Issue at a glance' }).length).toBeGreaterThan(0);
    expectNoJapanese(h.container);
  });
});

/** The canvas alone, zoomed far out. */
async function showMapFarOut() {
  const h = await showMap(snapshot().items);
  h.store.select([]);
  for (let step = 0; step < 8; step++) fireEvent.keyDown(h.region, { key: '-' });
  await h.tick();
  return h;
}

describe('choosing the language in the menu', () => {
  const radios = (): Array<[string | null, string | null, string | null]> => screen.getAllByRole('menuitemradio').map((entry) => [entry.textContent, entry.getAttribute('aria-checked'), entry.getAttribute('lang')]);

  it('changes every word at once, is remembered over the browser, and sets the language of the page', async () => {
    const h = await app();
    await drawn();
    await h.user.click(button('More actions'));
    expect(radios()).toEqual([
      ['日本語', 'false', 'ja'],
      ['English', 'true', 'en'],
    ]);
    // The one in use carries the check mark; the other keeps its place empty.
    expect(screen.getAllByRole('menuitemradio').map((entry) => entry.querySelector('svg') !== null)).toEqual([false, true]);
    await h.user.click(screen.getByRole('menuitemradio', { name: '日本語' }));
    await drawn();
    expect(document.documentElement.lang).toBe('ja');
    expect(document.title).toBe('ライブ議事ボード');
    expect(h.storage.get('meetup.lang')).toBe('ja');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(button('その他の操作'));
    // What the canvas keeps between drawings is drawn again too: cards, frames, relations and the words on the brackets.
    expect(screen.getByRole('article', { name: 'リスク：Outage' })).toBeTruthy();
    expect(screen.getByRole('group', { name: '論点：When to ship' })).toBeTruthy();
    expect(button('対立：Big splash ⇄ In stages')).toBeTruthy();
    reads('排反・どれか 1 つ');
    h.unmount();
    const again = await app({ stored: { 'meetup.lang': 'ja' } });
    expect(button('その他の操作')).toBeTruthy();
    await again.user.click(button('その他の操作'));
    await again.user.click(screen.getByRole('menuitemradio', { name: 'English' }));
    expect(button('More actions')).toBeTruthy();
    expect(document.documentElement.lang).toBe('en');
    expect(again.storage.get('meetup.lang')).toBe('en');
  });

  it('switches the words on the canvas from Japanese to English', async () => {
    const h = await app({ languages: ['ja'] });
    await drawn();
    await h.user.click(button('その他の操作'));
    await h.user.click(screen.getByRole('menuitemradio', { name: 'English' }));
    await drawn();
    reads('Pick one');
    expect(screen.getByRole('article', { name: 'Risk: Outage' })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Issue: When to ship' })).toBeTruthy();
    expect(button('Opposes: Big splash ⇄ In stages')).toBeTruthy();
    expect(boxOf('Risk: Outage')).toBeTruthy();
    expectNoJapanese();
  });

  it('is in Japanese for a browser that asks for Japanese', async () => {
    await app({ languages: ['en-US', 'ja-JP'] });
    expect(button('その他の操作')).toBeTruthy();
    expect(document.documentElement.lang).toBe('ja');
  });

  it('is neither offered nor written on the page where the host does not say what the person reads', async () => {
    document.documentElement.lang = 'xx';
    document.title = 'host page';
    const h = await renderApp(snapshot(), { MapView: Canvas });
    await h.user.click(button('その他の操作'));
    expect(screen.queryByRole('menuitemradio')).toBeNull();
    expect([document.documentElement.lang, document.title]).toEqual(['xx', 'host page']);
  });

  it.each(['メモ', 'Note'])('gives a new sticky note the word of the language, and selects either word so typing replaces it (%s)', async (word) => {
    language.set('en');
    const h = await app({ phone: true }, snapshot({}, [makeItem({ id: 'i1', kind: 'note', text: word, origin: 'human' })]));
    fireEvent.doubleClick(screen.getByRole('article', { name: `Note: ${word}` }));
    await h.settle();
    const field = screen.getByLabelText('Text') as HTMLTextAreaElement;
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, word.length]);
  });

  it('adds a sticky note that says Note', async () => {
    const h = await app();
    await drawn();
    await h.user.click(button('Sticky note'));
    fireEvent.pointerDown(screen.getByRole('region', { name: 'Map' }), { pointerId: 1, button: 0, clientX: 900, clientY: 700 });
    await h.settle();
    expect(h.backend.ops.map((request) => request.op)).toMatchObject([{ op: 'add', kind: 'note', text: 'Note' }]);
  });
});
