// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/preact';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { buildView } from '../../../../src/core/view.js';
import { makeItem } from '../../fakeBackend.kit.js';
import type { BracketPath, EdgePath } from '../../map/edges.js';
import { Edges, type EdgesProps } from './Edges.js';

afterEach(cleanup);

const view = buildView([makeItem({ id: 'a', kind: 'note', text: '案A' }), makeItem({ id: 'b', kind: 'note', text: '案B' })]);
const route = (over: Partial<EdgePath> = {}): EdgePath => ({ id: 'l1', linkType: 'supports', from: 'a', to: 'b', d: 'M0,0 L10,10', labelPoint: { x: 30, y: 40 }, crossTopic: true, ...over });
const show = (over: Partial<EdgesProps> = {}) =>
  render(<Edges view={view} routes={[]} brackets={[]} selection={new Set()} picked="" rubber={undefined} marquee={undefined} onPick={() => {}} {...over} />).container;

describe('Edges: arrowheads', () => {
  it('has a marker for every one the stylesheet puts on a line', () => {
    const wanted = [...readFileSync('web/styles.css', 'utf8').matchAll(/marker-(?:start|end):\s*url\(#([\w-]+)\)/g)].map((match) => match[1]);
    expect(new Set(wanted).size).toBe(5);
    const container = show();
    for (const id of wanted) expect(container.querySelectorAll(`marker[id="${id}"]`)).toHaveLength(1);
  });
});

describe('Edges: a relation', () => {
  it('is a button named by what it says, with its label where the route says', () => {
    show({ routes: [route()] });
    expect(screen.getByRole('button', { name: '支持：案A → 案B' })).toBeTruthy();
    expect(screen.getByText('支持').closest('[transform]')?.getAttribute('transform')).toBe('translate(30,40)');
  });
  it('is still a button, but draws nothing, while it is far off screen', () => {
    show({ routes: [route({ linkType: 'opposes', d: '', crossTopic: false }), route({ id: 'l2', d: '' })] });
    expect(screen.getAllByRole('button')).toHaveLength(2);
    expect(screen.queryByRole('img', { name: '対立の印' })).toBeNull();
    expect(screen.queryByText('支持')).toBeNull();
  });
  it('marks 対立 with a bolt badge once it is drawn', () => {
    show({ routes: [route({ linkType: 'opposes', crossTopic: false })] });
    expect(screen.getByRole('img', { name: '対立の印' })).toBeTruthy();
  });
});

describe('Edges: brackets over the options of an issue', () => {
  it('draw one group per bracket, each of its own mode', () => {
    const bracket = (issueId: string, mode: BracketPath['mode']): BracketPath => ({ issueId, mode, d: 'M0,0 L5,5', marks: [{ x: 1, y: 2 }], labelPoint: { x: 0, y: 0 } });
    const container = show({ brackets: [bracket('i1', 'xor'), bracket('i2', 'any'), bracket('i3', 'xor')] });
    const groups = [...container.querySelectorAll('[data-mode]')].map((group) => group.getAttribute('data-mode'));
    expect(groups).toEqual(['xor', 'any', 'xor']);
  });
});
