// @vitest-environment jsdom
import { act, screen, within } from '@testing-library/preact';
import type { JSX } from 'preact';
import { describe, expect, it } from 'vitest';
import type { BoardItem } from '../../../src/core/types.js';
import { makeItem, makeSnapshot, renderApp } from '../harness.test.kit.js';
import type { MapViewProps } from './ctx.js';

const items: BoardItem[] = [
  makeItem({ id: 'i1', kind: 'topic', text: '料金', status: 'active' }),
  makeItem({ id: 'i2', kind: 'issue', parentId: 'i1', text: '上限をどうするか', status: 'diverging' }),
  makeItem({ id: 'i3', kind: 'note', text: '学割は来期', origin: 'human' }),
];

/** Counts how often the board view is rendered (a view is re-rendered whenever the board model it is handed changes). */
function spyMap(): { View: (props: MapViewProps) => JSX.Element; renders: () => number } {
  let renders = 0;
  return {
    renders: () => renders,
    View: () => {
      renders++;
      return <p>spy map</p>;
    },
  };
}

const presence = (peer: string, name: string, x: number) => ({ type: 'presence', peer, name, cursor: { x, y: x }, selection: '' });

describe('presence messages do not re-render the board', () => {
  it('map view: a thousand presence messages render the board view not once more, yet the participants list follows', async () => {
    const spy = spyMap();
    const h = await renderApp(makeSnapshot(structuredClone(items)), { MapView: spy.View });
    const before = spy.renders();
    await act(async () => {
      for (let n = 0; n < 1000; n++) h.backend.push(presence(`p${n % 3}`, `参加者${n % 3}`, n));
    });
    expect(spy.renders()).toBe(before);
    const list = screen.getByRole('list', { name: '参加者' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(4);
    await act(async () => h.backend.push({ ...presence('p0', '参加者0', 1), gone: true }));
    expect(within(list).getAllByRole('listitem')).toHaveLength(3);
    expect(spy.renders()).toBe(before);
  });

  it.each(['outline', 'focus'])('%s view: not a single DOM change inside the view while people move around', async (view) => {
    const h = await renderApp(makeSnapshot(structuredClone(items)), { hash: `#/m/m1/k1/${view}` });
    const main = screen.getByRole('main');
    const card = (within(main).queryAllByRole('article')[0] ?? within(main).getAllByRole('group')[0]) as HTMLElement;
    const changes: MutationRecord[] = [];
    const watcher = new MutationObserver((records) => changes.push(...records));
    watcher.observe(main, { subtree: true, childList: true, attributes: true, characterData: true });
    await act(async () => {
      for (let n = 0; n < 200; n++) h.backend.push(presence(`p${n % 5}`, `参加者${n % 5}`, n));
    });
    changes.push(...watcher.takeRecords());
    watcher.disconnect();
    expect(changes).toEqual([]);
    expect(card.isConnected).toBe(true);
    expect(within(screen.getByRole('list', { name: '参加者' })).getAllByRole('listitem')).toHaveLength(6);
  });

  it('a board change still re-renders the view (the board is not frozen)', async () => {
    const spy = spyMap();
    const h = await renderApp(makeSnapshot(structuredClone(items)), { MapView: spy.View });
    const before = spy.renders();
    await act(async () => void h.backend.change([makeItem({ id: 'i4', kind: 'note', text: '新しい' })]));
    expect(spy.renders()).toBeGreaterThan(before);
  });
});
