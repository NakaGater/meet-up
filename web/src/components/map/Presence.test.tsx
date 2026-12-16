// @vitest-environment jsdom
import { render } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import type { Layout } from '../../map/layout.js';
import type { Peer } from '../../presence.js';
import { Presence } from './Presence.js';

const rect = { x: 10, y: 20, w: 224, h: 80 };
const layout = { frames: [], issues: [], cards: new Map([['i1', { ...rect, pinned: false }]]), bounds: rect } as Layout;
const peer = (over: Partial<Peer> = {}): Peer => ({ peer: 'p1', name: '佐藤', cursor: null, selection: '', seenAt: 0, ...over });
const show = (peers: Peer[]) => render(<Presence peers={peers} layout={layout} k={1} />).container;
const HOSTILE = ['<img src=x onerror=alert(1)>', '<script>alert(1)</script>', '"><svg onload=alert(1)>', 'javascript:alert(1)', '__proto__', '{{constructor.constructor("alert(1)")()}}'];

describe('Presence: what other clients send is only ever text', () => {
  it.each(HOSTILE)('shows the name %j as text, at the cursor and on the card outline', (name) => {
    const container = show([peer({ name, cursor: { x: 5, y: 6 }, selection: 'i1' })]);
    expect(container.querySelector('img, script, svg svg, [onerror], [onload]')).toBeNull();
    expect(container.querySelectorAll('svg')).toHaveLength(1);
    expect(container.textContent).toBe(`${name}が選択中${name}`);
  });
  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'i1; drop', '<x>'])('finds no card for the selection %j', (selection) => {
    const container = show([peer({ selection })]);
    expect(container.textContent).toBe('');
  });
  it('outlines a card that exists', () => {
    expect(show([peer({ selection: 'i1' })]).textContent).toBe('佐藤が選択中');
  });
  it('keeps two peers with names of Object.prototype apart', () => {
    const container = show([peer({ peer: '__proto__', name: 'a', cursor: { x: 1, y: 1 } }), peer({ peer: 'constructor', name: 'b', cursor: { x: 2, y: 2 } })]);
    expect(container.textContent).toBe('ab');
  });
});
