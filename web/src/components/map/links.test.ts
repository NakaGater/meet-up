import { describe, expect, it } from 'vitest';
import { buildView } from '../../../../src/core/view.js';
import { makeItem } from '../../fakeBackend.kit.js';
import { availableLinkTypes, LINK_TYPES, linkLabel, linkSentence } from './links.js';

const base = [makeItem({ id: 'a', kind: 'pro', text: '速い' }), makeItem({ id: 'b', kind: 'con', text: '高い' }), makeItem({ id: 'gone', kind: 'fact', deleted: true })];
const link = (id: string, linkType: 'opposes' | 'supports' | 'blocks' | 'leads' | 'answers', from: string, to: string) => makeItem({ id, kind: 'link', linkType, from, to, text: '' });
const ALL = ['opposes', 'supports', 'blocks', 'leads', 'answers'];

describe('relations in words', () => {
  it('offers the five relation types with a name and a meaning each', () => {
    expect(LINK_TYPES.map(([type, name]) => `${type}=${name}`)).toEqual(['opposes=対立', 'supports=支持', 'blocks=ブロック', 'leads=派生', 'answers=応答']);
    expect(LINK_TYPES.every(([, , meaning]) => meaning.length > 0)).toBe(true);
  });
  it('names a type, and nothing for no type', () => {
    expect(linkLabel('blocks')).toBe('ブロック');
    expect(linkLabel('')).toBe('');
  });
  it('reads a relation as a sentence: two-way for 対立, one-way otherwise', () => {
    const view = buildView(base);
    expect(linkSentence(view, { from: 'a', to: 'b', linkType: 'opposes' })).toBe('速い ⇄ 高い');
    expect(linkSentence(view, { from: 'a', to: 'b', linkType: 'supports' })).toBe('速い → 高い');
    expect(linkSentence(view, { from: 'a', to: 'nowhere', linkType: 'leads' })).toBe('速い → ');
  });
});

describe('availableLinkTypes', () => {
  it('offers every type between two cards that are not related yet', () => expect(availableLinkTypes(buildView(base), 'a', 'b')).toEqual(ALL));
  it('offers nothing from a card to itself', () => expect(availableLinkTypes(buildView(base), 'a', 'a')).toEqual([]));
  it('offers nothing when an end is unknown, deleted or itself a relation', () => {
    const view = buildView([...base, link('l1', 'supports', 'a', 'b')]);
    expect(availableLinkTypes(view, 'a', 'nowhere')).toEqual([]);
    expect(availableLinkTypes(view, 'nowhere', 'a')).toEqual([]);
    expect(availableLinkTypes(view, 'a', 'gone')).toEqual([]);
    expect(availableLinkTypes(view, 'l1', 'a')).toEqual([]);
  });
  it('does not offer a type that already joins the two in that direction', () => {
    const view = buildView([...base, link('l1', 'supports', 'a', 'b')]);
    expect(availableLinkTypes(view, 'a', 'b')).toEqual(ALL.filter((type) => type !== 'supports'));
    expect(availableLinkTypes(view, 'b', 'a')).toEqual(ALL);
  });
  it('treats 対立 as having no direction', () => {
    const view = buildView([...base, link('l1', 'opposes', 'a', 'b')]);
    expect(availableLinkTypes(view, 'b', 'a')).toEqual(ALL.filter((type) => type !== 'opposes'));
    expect(availableLinkTypes(view, 'a', 'b')).toEqual(ALL.filter((type) => type !== 'opposes'));
  });
  it('ignores relations between other cards and removed relations', () => {
    const view = buildView([...base, makeItem({ id: 'c', kind: 'fact' }), link('l1', 'blocks', 'a', 'c'), link('l2', 'blocks', 'c', 'b'), { ...link('l3', 'leads', 'a', 'b'), deleted: true }]);
    expect(availableLinkTypes(view, 'a', 'b')).toEqual(ALL);
  });
});
