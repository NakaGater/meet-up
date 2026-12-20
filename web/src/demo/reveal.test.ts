// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { reveal } from './reveal.js';

interface Layout {
  top: number;
  height: number;
  scrollHeight?: number;
  scrollTop?: number;
  overflowY?: string;
}

const scrolled = new Map<string, unknown[]>();

/** jsdom has no layout: the boxes are given, and scrolling is recorded. */
function place(element: HTMLElement, layout: Layout): void {
  element.getBoundingClientRect = () => ({ top: layout.top, height: layout.height }) as DOMRect;
  Object.defineProperty(element, 'clientHeight', { value: layout.height });
  Object.defineProperty(element, 'scrollHeight', { value: layout.scrollHeight ?? layout.height });
  element.scrollTop = layout.scrollTop ?? 0;
  Object.defineProperty(element, 'scrollTop', { value: layout.scrollTop ?? 0 });
  element.style.overflowY = layout.overflowY ?? 'visible';
  element.scrollTo = ((options: unknown) => void scrolled.set(element.id, [...(scrolled.get(element.id) ?? []), options])) as typeof element.scrollTo;
}

function build(html: string, layout: Record<string, Layout>): HTMLElement {
  document.body.innerHTML = `<div id="board">${html}</div>`;
  for (const [id, box] of Object.entries(layout)) place(document.getElementById(id) as HTMLElement, box);
  return document.getElementById('board') as HTMLElement;
}

afterEach(() => {
  scrolled.clear();
  document.body.innerHTML = '';
});

const VIEW = '<main id="view"><div id="pane"><div id="col"><div id="a" data-id="i1"></div><div id="b" data-id="i2"></div></div></div></main>';

describe('bringing a card of the demo into view', () => {
  it('scrolls the nearest scrolling box just far enough to bring a card below the view into it, with a margin under it', () => {
    const board = build(VIEW, {
      board: { top: 0, height: 500, scrollHeight: 2000, overflowY: 'auto' },
      pane: { top: 100, height: 400, scrollHeight: 1200, scrollTop: 50, overflowY: 'auto' },
      col: { top: 50, height: 1200 },
      b: { top: 700, height: 100 },
    });
    reveal(board, 'i2', true);
    // 50 scrolled already + 600 below the box's top + 100 high = 750; the view ends at 400, less a margin of 80 (a fifth)
    expect([...scrolled]).toEqual([['pane', [{ top: 430, behavior: 'smooth' }]]]);
  });
  it('brings a card above the view back with a margin over it', () => {
    const board = build(VIEW, { pane: { top: 100, height: 400, scrollHeight: 1200, scrollTop: 300, overflowY: 'auto' }, a: { top: 60, height: 100 } });
    reveal(board, 'i1', true);
    // 300 + (60 - 100) - 80
    expect([...scrolled]).toEqual([['pane', [{ top: 180, behavior: 'smooth' }]]]);
  });
  it('leaves the box where it is when the card is in view with its margins, and also when it touches them exactly', () => {
    const inside = build(VIEW, { pane: { top: 100, height: 400, scrollHeight: 1200, scrollTop: 40, overflowY: 'auto' }, a: { top: 180, height: 100 }, b: { top: 420, height: 0 } });
    reveal(inside, 'i1', true);
    reveal(inside, 'i2', true);
    // a: 80 from the top (= the margin); b: ends 320 from the top (= 400 - the margin)
    expect([...scrolled]).toEqual([]);
  });
  it('scrolls for a card that only just reaches into the bottom margin', () => {
    const board = build(VIEW, { pane: { top: 0, height: 400, scrollHeight: 1200, overflowY: 'auto' }, b: { top: 200, height: 130 } });
    reveal(board, 'i2', true);
    expect([...scrolled]).toEqual([['pane', [{ top: 10, behavior: 'smooth' }]]]);
  });
  it('aligns a card that is too high for the view (with its margins) to the top margin', () => {
    const board = build(VIEW, { pane: { top: 0, height: 400, scrollHeight: 1200, overflowY: 'auto' }, b: { top: 600, height: 240 } });
    reveal(board, 'i2', true);
    expect([...scrolled]).toEqual([['pane', [{ top: 520, behavior: 'smooth' }]]]);
    scrolled.clear();
    const fits = build(VIEW, { pane: { top: 0, height: 400, scrollHeight: 1200, overflowY: 'auto' }, b: { top: 600, height: 239 } });
    reveal(fits, 'i2', true);
    // fits: its bottom edge goes to the bottom margin: 839 - 320
    expect([...scrolled]).toEqual([['pane', [{ top: 519, behavior: 'smooth' }]]]);
  });
  it('never scrolls above the start, and jumps without animation when motion is not wanted', () => {
    const board = build(VIEW, { pane: { top: 100, height: 400, scrollHeight: 1200, overflowY: 'scroll' }, a: { top: 120, height: 80 } });
    reveal(board, 'i1', false);
    expect([...scrolled]).toEqual([['pane', [{ top: 0, behavior: 'auto' }]]]);
  });
  it('passes over a box that does not scroll: one that only clips, and one whose content fits', () => {
    const board = build(VIEW, {
      pane: { top: 0, height: 400, scrollHeight: 1200, overflowY: 'auto' },
      col: { top: 0, height: 300, scrollHeight: 900, overflowY: 'hidden' },
      b: { top: 500, height: 100 },
    });
    reveal(board, 'i2', true);
    expect([...scrolled.keys()]).toEqual(['pane']);
    scrolled.clear();
    const fitting = build(VIEW, { pane: { top: 0, height: 400, scrollHeight: 400, overflowY: 'auto' }, b: { top: 500, height: 100 } });
    reveal(fitting, 'i2', true);
    expect([...scrolled]).toEqual([]);
  });
  it('moves nothing outside the board: not the board itself, and nothing when no box around the card scrolls', () => {
    const board = build(VIEW, { board: { top: 0, height: 500, scrollHeight: 2000, overflowY: 'auto' }, b: { top: 900, height: 100 } });
    reveal(board, 'i2', true);
    expect([...scrolled]).toEqual([]);
  });
  it('does not take the card itself for the box, when the card scrolls its own content', () => {
    const board = build(VIEW, { pane: { top: 0, height: 400, scrollHeight: 1200, overflowY: 'auto' }, b: { top: 600, height: 200, scrollHeight: 900, overflowY: 'auto' } });
    reveal(board, 'i2', true);
    expect([...scrolled.keys()]).toEqual(['pane']);
  });
  it('takes a card that is not on the screen to mean the start of the view: the first scrolling box inside it goes back to its top', () => {
    const board = build(`<div id="side"></div>${VIEW}`, {
      side: { top: 0, height: 100, scrollHeight: 500, overflowY: 'auto' },
      view: { top: 0, height: 400, scrollHeight: 900, overflowY: 'auto' },
      pane: { top: 0, height: 400, scrollHeight: 1200, scrollTop: 300, overflowY: 'auto' },
      b: { top: 0, height: 100, scrollHeight: 500, overflowY: 'auto' },
    });
    reveal(board, 'i9', true);
    expect([...scrolled]).toEqual([['pane', [{ top: 0, behavior: 'smooth' }]]]);
    scrolled.clear();
    reveal(board, 'i9', false);
    expect([...scrolled]).toEqual([['pane', [{ top: 0, behavior: 'auto' }]]]);
  });
  it('finds a card by its exact id, and does nothing when the view has nothing that scrolls', () => {
    const board = build(VIEW, { pane: { top: 0, height: 400 } });
    reveal(board, 'i', true);
    reveal(board, 'i9', true);
    expect([...scrolled]).toEqual([]);
  });
});
