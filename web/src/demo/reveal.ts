/**
 * Brings a card of the demo's board into view while the story plays: the nearest scrolling box around it is
 * scrolled so that the card sits in its middle. Only that box moves, never the page the demo is shown in
 * (which `scrollIntoView` would also scroll). A card that is not on the screen as an element of its own (the
 * issue the focus view is showing) means the start of the view.
 */

/** Whether the element scrolls its content vertically, and has more of it than fits. */
function scrolls(element: HTMLElement, view: Window): boolean {
  const overflow = view.getComputedStyle(element).overflowY;
  return (overflow === 'auto' || overflow === 'scroll') && element.scrollHeight > element.clientHeight;
}

function scrollerOf(start: HTMLElement | null, stop: HTMLElement, view: Window): HTMLElement | undefined {
  for (let element = start; element && element !== stop; element = element.parentElement) {
    if (scrolls(element, view)) return element;
  }
  return undefined;
}

export function reveal(board: HTMLElement, id: string, smooth: boolean, view: Window = window): void {
  const behavior = smooth ? 'smooth' : 'auto';
  const card = [...board.querySelectorAll<HTMLElement>('[data-id]')].find((element) => element.getAttribute('data-id') === id);
  if (!card) {
    // The view itself (the first thing inside the board's main area that scrolls) goes back to its start.
    [...board.querySelectorAll<HTMLElement>('#view *')].find((element) => scrolls(element, view))?.scrollTo({ top: 0, behavior });
    return;
  }
  const scroller = scrollerOf(card.parentElement, board, view);
  if (!scroller) return;
  const box = card.getBoundingClientRect();
  const frame = scroller.getBoundingClientRect();
  const top = scroller.scrollTop + (box.top - frame.top) - (scroller.clientHeight - box.height) / 2;
  scroller.scrollTo({ top: Math.max(0, top), behavior });
}
