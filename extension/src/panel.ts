import type { Status } from './session.js';

export const PANEL_ID = 'meetup-panel';

const LABELS: Record<Status['phase'], string> = {
  idle: 'Waiting for a recording',
  live: 'Live',
  ended: 'Ended',
};

/** Small floating panel (styled by panel.css): status, last error, and the one board link (open / copy). */
export function createPanel(doc: Document, deps: { copy(text: string): void }): { render(status: Status): void } {
  let current: Status | undefined;
  const add = <K extends keyof HTMLElementTagNameMap>(parent: Element, tag: K): HTMLElementTagNameMap[K] => {
    const element = doc.createElement(tag);
    parent.append(element);
    return element;
  };
  const root = add(doc.body, 'div');
  root.id = PANEL_ID;
  root.hidden = true;
  const statusLine = add(root, 'strong');
  const errorLine = add(root, 'em');
  const links = add(root, 'nav');
  const open = add(links, 'a');
  open.textContent = 'Open board';
  open.target = '_blank';
  open.rel = 'noopener';
  const copy = add(links, 'button');
  copy.textContent = 'Copy link';
  copy.addEventListener('click', () => deps.copy(current!.url));

  return {
    render(status) {
      current = status;
      root.hidden = status.phase === 'idle' && status.error === '';
      statusLine.textContent = `meet-up: ${LABELS[status.phase]} · ${status.sent} lines sent`;
      errorLine.textContent = status.error;
      links.hidden = status.url === '';
      open.href = status.url;
    },
  };
}
