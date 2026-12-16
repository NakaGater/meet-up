/** Keyboard focus helpers for dialogs and menus. */

const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled)';

export function focusables(container: Element): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(FOCUSABLE)];
}

/** Keeps Tab inside `container`: from the last control it wraps to the first, with Shift from the first (or the container itself) to the last. */
export function cycleFocus(container: HTMLElement, event: { shiftKey: boolean; preventDefault(): void }): void {
  const items = focusables(container);
  const [from, to] = event.shiftKey ? [items[0], items.at(-1)] : [items.at(-1), items[0]];
  if (document.activeElement !== from && document.activeElement !== container) return;
  event.preventDefault();
  (to as HTMLElement).focus();
}

/** Moves focus `step` controls on within `container`, wrapping around. */
export function stepFocus(container: Element, step: number): void {
  const items = focusables(container);
  const index = items.indexOf(document.activeElement as HTMLElement);
  (items[(index + step + items.length) % items.length] as HTMLElement).focus();
}
