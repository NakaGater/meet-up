/** Keyboard helpers shared by the app shell and the map. */

const FIELDS = ['INPUT', 'TEXTAREA', 'SELECT'];

/** True when the event comes from a place where typing means text, not a shortcut (form fields, editable text). */
export function isTyping(event: { target: EventTarget | null }): boolean {
  const element = event.target as (Partial<HTMLElement> & object) | null;
  return element !== null && (FIELDS.includes(String(element.tagName)) || element.isContentEditable === true);
}

/** True when a modifier that changes the meaning of a letter key is held (shortcuts are plain letters). */
export function hasModifier(event: { ctrlKey: boolean; metaKey: boolean; altKey: boolean }): boolean {
  return event.ctrlKey || event.metaKey || event.altKey;
}
