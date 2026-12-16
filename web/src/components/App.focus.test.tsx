// @vitest-environment jsdom
import { act, fireEvent, screen } from '@testing-library/preact';
import type { JSX } from 'preact';
import { describe, expect, it } from 'vitest';
import type { BoardItem } from '../../../src/core/types.js';
import { makeItem, makeSnapshot, renderApp, type AppHarness } from '../harness.test.kit.js';
import type { MapViewProps } from './ctx.js';
import { fakeEnv } from './map/map.test.kit.js';
import { MapView } from './map/MapView.js';

const items: BoardItem[] = [
  makeItem({ id: 'i101', kind: 'topic', text: '料金', status: 'active', order: 1 }),
  makeItem({ id: 'i201', kind: 'issue', parentId: 'i101', text: '上限をどうするか', status: 'diverging', order: 2 }),
  makeItem({ id: 'i301', kind: 'option', parentId: 'i201', text: '月 3 回まで', status: 'open', order: 3 }),
  makeItem({ id: 'i601', kind: 'fact', parentId: 'i101', text: '転換率は 4%', order: 4 }),
];

/** A card each view shows: [kind label, text]. */
const SHOWN: Record<string, [string, string]> = { outline: ['前提・事実', '転換率は 4%'], focus: ['選択肢', '月 3 回まで'] };

const app = (view: string) => {
  const env = fakeEnv();
  const Map = (props: MapViewProps): JSX.Element => <MapView {...props} env={env} />;
  return renderApp(makeSnapshot(structuredClone(items)), { hash: `#/m/m1/k1/${view}`, MapView: Map });
};
const card = (name: string): HTMLElement => screen.getByRole('article', { name });
const active = (): Element | null => document.activeElement;

/** Tab (keyboard only) until `name` has the focus. */
async function tabTo(h: AppHarness, name: string | RegExp): Promise<void> {
  for (let n = 0; n < 80; n++) {
    const element = active();
    const label = element?.getAttribute('aria-label') ?? element?.textContent ?? '';
    if (element !== document.body && (typeof name === 'string' ? label === name : name.test(label))) return;
    await h.user.tab();
  }
  throw new Error(`could not tab to ${String(name)}`);
}

describe('after an editor closes, the keyboard stays where the user was', () => {
  it.each(['outline', 'focus'])('%s view: Enter selects the card, Tab to 編集, Enter opens the editor; Esc returns to the card', async (view) => {
    const [kind, text] = SHOWN[view] as [string, string];
    const h = await app(view);
    const fact = card(`${kind}：${text}`);
    fact.focus();
    await h.user.keyboard('{Enter}');
    await tabTo(h, '編集');
    await h.user.keyboard('{Enter}');
    expect(screen.getByRole('form', { name: `${kind}を編集` })).toBeTruthy();
    expect(active()?.tagName).toBe('TEXTAREA');
    await h.user.keyboard('{Escape}');
    await h.settle();
    expect(screen.queryByRole('form')).toBeNull();
    expect(active()).toBe(card(`${kind}：${text}`));
    // …and the shortcuts work again from there.
    await h.user.keyboard('i');
    await h.settle();
    expect(screen.getByRole('tabpanel', { name: '要確認' })).toBeTruthy();
  });

  it.each(['outline', 'focus'])('%s view: saving with the keyboard returns to the card too', async (view) => {
    const [kind, text] = SHOWN[view] as [string, string];
    const h = await app(view);
    card(`${kind}：${text}`).focus();
    await h.user.keyboard('{Enter}');
    await tabTo(h, '編集');
    await h.user.keyboard('{Enter}');
    await h.user.keyboard('！');
    await tabTo(h, '保存');
    await h.user.keyboard('{Enter}');
    await h.settle();
    await h.settle();
    expect(screen.queryByRole('form')).toBeNull();
    expect(active()).toBe(card(`${kind}：${text}！`));
  });

  it.each(['outline', 'focus'])('%s view: cancelling an issue editor returns to the issue', async (view) => {
    const h = await app(view);
    const header = document.querySelector('header[data-id="i201"]') as HTMLElement;
    header.focus();
    fireEvent.dblClick(header);
    await h.settle();
    expect(screen.getByRole('form', { name: '論点を編集' })).toBeTruthy();
    await tabTo(h, 'キャンセル');
    await h.user.keyboard('{Enter}');
    await h.settle();
    expect(active()).toBe(document.querySelector('header[data-id="i201"]'));
  });

  it('map view: F2 edits the selected card, Esc brings the keyboard back to it', async () => {
    const h = await app('map');
    await h.settle();
    const fact = card('前提・事実：転換率は 4%');
    fact.focus();
    await h.user.keyboard('{Enter}');
    await h.user.keyboard('{F2}');
    await h.settle();
    expect(screen.getByRole('form', { name: '前提・事実を編集' })).toBeTruthy();
    await h.user.keyboard('{Escape}');
    await h.settle();
    expect(active()).toBe(card('前提・事実：転換率は 4%'));
  });

  it('goes to the view when the card is gone (deleted by someone else while its editor was open)', async () => {
    const h = await app('outline');
    card('前提・事実：転換率は 4%').focus();
    await h.user.keyboard('{Enter}');
    await tabTo(h, '編集');
    await h.user.keyboard('{Enter}');
    expect(screen.getByRole('form')).toBeTruthy();
    await act(async () => void h.backend.change([{ ...items[3], deleted: true, version: 2 } as BoardItem]));
    await h.settle();
    await h.settle();
    expect(screen.queryByRole('form')).toBeNull();
    expect(h.timers.now()).toBeGreaterThan(0);
    expect(active()).toBe(screen.getByRole('main'));
  });

  it('leaves the focus alone when the user already moved it elsewhere', async () => {
    const h = await app('outline');
    card('前提・事実：転換率は 4%').focus();
    await h.user.keyboard('{Enter}');
    await tabTo(h, '編集');
    await h.user.keyboard('{Enter}');
    const share = screen.getByRole('button', { name: '共有' });
    await h.user.click(share);
    await h.settle();
    // The share dialog took the focus; closing the editor behind it does not steal it back.
    expect(active()).not.toBe(card('前提・事実：転換率は 4%'));
  });
});

describe('no key is bound twice in the same view', () => {
  const KEYS = [...'abcdefghijklmnopqrstuvwxyz0123456789', '?', '+', '-', '=', ';', ' ', 'Enter', 'F2', 'Delete', 'Backspace', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'];
  /** What the page looks like outside the view: header, panels, dialogs. */
  const chrome = (): string => {
    const app = (document.querySelector('.app') as HTMLElement).cloneNode(true) as HTMLElement;
    app.querySelector('main')?.replaceChildren();
    return `${document.documentElement.dataset.theme}|${app.innerHTML}`;
  };

  it.each(['map', 'focus', 'outline'])('%s view: a key either does something in the view or in the page around it, never both', async (view) => {
    const clashes: string[] = [];
    for (const key of KEYS) {
      const h = await app(view);
      await h.settle();
      const target = document.querySelector('article') as HTMLElement;
      target.focus();
      const hash = h.env.location.hash;
      const view0 = (document.querySelector('main') as HTMLElement).innerHTML;
      const chrome0 = chrome();
      fireEvent.keyDown(target, { key, bubbles: true });
      await h.settle();
      const switched = h.env.location.hash !== hash;
      const inView = !switched && (document.querySelector('main') as HTMLElement).innerHTML !== view0;
      const around = switched || chrome() !== chrome0;
      if (inView && around) clashes.push(key);
      h.unmount();
      document.body.replaceChildren();
    }
    expect(clashes).toEqual([]);
  });

  it('C is the connect tool on the map and does not open the catch-up panel; G opens the panel and leaves the tool alone', async () => {
    const h = await app('map');
    await h.settle();
    const tool = (name: string): string | null => screen.getByRole('button', { name }).getAttribute('aria-pressed');
    const target = document.querySelector('article') as HTMLElement;
    target.focus();
    await h.user.keyboard('c');
    await h.settle();
    expect(tool('線')).toBe('true');
    expect(screen.queryByRole('tabpanel', { name: 'ここまでの要点' })).toBeNull();
    await h.user.keyboard('c');
    await h.user.keyboard('g');
    await h.settle();
    expect(screen.getByRole('tabpanel', { name: 'ここまでの要点' })).toBeTruthy();
    expect(tool('選択')).toBe('true');
    expect(screen.getByRole('button', { name: 'ここまでの要点' }).getAttribute('title')).toBe('ここまでの要点（G）');
  });
});
