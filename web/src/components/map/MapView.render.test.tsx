// @vitest-environment jsdom
import { screen, within } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { makeEvent, makeItem, makeSnapshot, renderBoard } from '../../harness.test.kit.js';
import { routeEdges, xorBrackets } from '../../map/edges.js';
import { fit, visibleRect } from '../../map/viewport.js';
import { viewOf } from '../../model.js';
import { liveCamera } from './camera.js';
import { MapView } from './MapView.js';
import { board, boxOf, card, fakeEnv, near, placeOf, showMap, SIZE } from './map.test.kit.js';

const zoomOut = async (h: Awaited<ReturnType<typeof showMap>>, times: number): Promise<void> => {
  for (let i = 0; i < times; i++) await h.user.click(screen.getByRole('button', { name: '縮小' }));
};

describe('MapView: what is drawn', () => {
  it('is a named region holding every card as an article with its own label', async () => {
    await showMap(board());
    const region = screen.getByRole('region', { name: 'マップ' });
    expect(within(region).getAllByRole('article').map((article) => article.getAttribute('aria-label'))).toEqual(
      expect.arrayContaining(['選択肢：一斉リリース', '賛成の根拠：露出が大きい', '懸念・反対：テストが間に合わない', '選択肢：段階リリース', '前提・事実：審査は 2 営業日', 'メモ：自由なメモ']),
    );
    expect(within(region).getAllByRole('article')).toHaveLength(10);
  });

  it('places every card where the engine lays it out, at the engine’s card width', async () => {
    const h = await showMap(board());
    const layout = h.layout();
    for (const [id, rect] of layout.cards) {
      const article = h.region.querySelector(`article[data-id="${id}"]`) as HTMLElement;
      expect(placeOf(article.parentElement as HTMLElement)).toEqual({ x: rect.x, y: rect.y, k: 1 });
      expect((article.parentElement as HTMLElement).style.width).toBe('224px');
    }
    // arguments stand below their option, in its column
    expect(placeOf(boxOf('賛成の根拠：露出が大きい')).x).toBe(placeOf(boxOf('選択肢：一斉リリース')).x);
    expect(placeOf(boxOf('賛成の根拠：露出が大きい')).y).toBeGreaterThan(placeOf(boxOf('選択肢：一斉リリース')).y);
    expect(placeOf(boxOf('賛成の根拠：影響を抑えられる')).x).toBe(placeOf(boxOf('選択肢：段階リリース')).x);
    expect(placeOf(boxOf('メモ：自由なメモ'))).toEqual({ x: 40, y: -120, k: 1 });
  });

  it('feeds measured heights back into the layout', async () => {
    const h = await showMap(board());
    const before = placeOf(boxOf('懸念・反対：テストが間に合わない')).y;
    h.env.heights.set('i401', 200);
    await h.tick();
    expect(placeOf(boxOf('懸念・反対：テストが間に合わない')).y).toBe(before + 120);
    expect(placeOf(boxOf('懸念・反対：テストが間に合わない')).y).toBe(h.rect('i501').y);
  });

  it('draws a frame per topic with its header and a frame per issue with header and decision footer', async () => {
    const h = await showMap(board());
    const layout = h.layout();
    const topic = screen.getByRole('group', { name: '議題：リリース日' });
    expect(within(topic).getByRole('heading', { name: 'リリース日' })).toBeTruthy();
    expect(within(topic).getByText('議論中')).toBeTruthy();
    expect(topic.getAttribute('data-status')).toBe('active');
    const frame = layout.frames[0] as { x: number; y: number; w: number; h: number };
    expect(placeOf(topic)).toEqual({ x: frame.x, y: frame.y, k: 1 });
    expect(topic.style.width).toBe(`${frame.w}px`);
    expect(topic.style.height).toBe(`${frame.h}px`);

    const issue = screen.getByRole('group', { name: '論点：いつ出すか' });
    const rect = h.rect('i201');
    expect(placeOf(issue)).toEqual({ x: rect.x, y: rect.y, k: 1 });
    expect(issue.style.width).toBe(`${rect.w}px`);
    expect(issue.style.height).toBe(`${rect.h}px`);
    expect(issue.getAttribute('data-status')).toBe('decided');
    expect(within(issue).getByRole('heading', { name: 'いつ出すか' })).toBeTruthy();
    expect(within(issue).getByText('段階リリース')).toBeTruthy();
    expect(within(issue).getByText('鈴木が確定')).toBeTruthy();
    expect(within(issue).getByText('理由：安全だから')).toBeTruthy();
    const footer = within(issue).getByText('理由：安全だから').closest('[style]') as HTMLElement;
    const found = layout.issues.find((candidate) => candidate.id === 'i201');
    expect(footer.style.top).toBe(`${(found?.footer.y ?? 0) - rect.y}px`);
    expect(within(screen.getByRole('group', { name: '論点：告知はいつか' })).getByText('これは決定で合っていますか？')).toBeTruthy();
    expect(within(screen.getByRole('group', { name: '論点：誰が書くか' })).queryByText('決定')).toBeNull();
  });

  it('shows chosen and rejected options as such', async () => {
    await showMap(board());
    expect(card('選択肢：段階リリース').getAttribute('data-standing')).toBe('chosen');
    expect(within(card('選択肢：段階リリース')).getByText('決定')).toBeTruthy();
    expect(card('選択肢：一斉リリース').getAttribute('data-standing')).toBe('rejected');
    expect(within(card('選択肢：一斉リリース')).getByText('理由：危ない')).toBeTruthy();
    expect(card('選択肢：事前告知').getAttribute('data-standing')).toBe('tentative');
  });

  it('gives cards without a topic a frame called 未分類', async () => {
    await showMap([...board(), makeItem({ id: 'x1', kind: 'risk', text: '宙に浮いた懸念', order: 30 })]);
    const frame = screen.getByRole('group', { name: '議題：未分類' });
    expect(within(frame).getByRole('heading', { name: '未分類' })).toBeTruthy();
    expect(frame.hasAttribute('data-status')).toBe(false);
  });

  it('draws one relation per link, named by what it says, routed by the engine', async () => {
    const h = await showMap(board());
    const routes = routeEdges(viewOf(h.store.getState().board?.items ?? []), h.layout());
    const names = ['対立：露出が大きい ⇄ 影響を抑えられる', '支持：審査は 2 営業日 → 段階リリース', 'ブロック：テストが間に合わない → 段階リリース', '派生：いつ出すか → 告知はいつか', '応答：影響を抑えられる → テストが間に合わない'];
    const types = ['opposes', 'supports', 'blocks', 'leads', 'answers'];
    names.forEach((name, index) => {
      const edge = screen.getByRole('button', { name });
      expect(edge.getAttribute('data-type')).toBe(types[index]);
      expect(edge.getAttribute('aria-pressed')).toBe('false');
      const paths = [...edge.querySelectorAll('path')].filter((path) => path.getAttribute('d') === routes[index]?.d);
      expect(paths).toHaveLength(2);
      expect(edge.getAttribute('data-arc')).toBe(String(routes[index]?.crossTopic));
      expect(edge.getAttribute('data-emphasis')).toBe('false');
    });
    expect(routes[3]?.crossTopic).toBe(true);
  });

  it('gives each relation type its own arrow, and 対立 one at both ends plus a bolt badge at its middle', async () => {
    const h = await showMap(board());
    const routes = routeEdges(viewOf(h.store.getState().board?.items ?? []), h.layout());
    const line = (name: RegExp): Element => screen.getByRole('button', { name }).querySelector('[marker-end]') as Element;
    expect(line(/^対立/).getAttribute('marker-end')).toBe('url(#map-arrow-opposes)');
    expect(line(/^対立/).getAttribute('marker-start')).toBe('url(#map-arrow-opposes)');
    expect(line(/^支持/).getAttribute('marker-end')).toBe('url(#map-arrow-supports)');
    expect(line(/^支持/).hasAttribute('marker-start')).toBe(false);
    for (const type of ['opposes', 'supports', 'blocks', 'leads', 'answers']) expect(h.region.querySelector(`marker#map-arrow-${type} [data-type="${type}"]`)).not.toBeNull();
    const badge = screen.getByRole('button', { name: /^対立/ }).querySelector('circle')?.closest('g[transform]');
    expect(badge?.getAttribute('transform')).toBe(`translate(${routes[0]?.labelPoint.x},${routes[0]?.labelPoint.y})`);
    expect(screen.getByRole('button', { name: /^支持/ }).querySelector('circle')).toBeNull();
    // a relation between topics carries its name; short ones inside a topic do not
    expect(within(screen.getByRole('button', { name: /^派生/ })).getByText('派生')).toBeTruthy();
    expect(within(screen.getByRole('button', { name: /^支持/ })).queryByText('支持')).toBeNull();
    expect(within(screen.getByRole('button', { name: /^対立/ })).queryByText('対立')).toBeNull();
  });

  it('brackets the options of an issue with what the bracket means', async () => {
    const h = await showMap(board());
    const brackets = xorBrackets(h.layout());
    expect(brackets.map((bracket) => bracket.mode)).toEqual(['xor', 'any']);
    const xor = h.region.querySelector('g[data-mode="xor"]') as Element;
    expect(xor.querySelector('path')?.getAttribute('d')).toBe(brackets[0]?.d);
    expect([...xor.querySelectorAll('circle')].map((mark) => [Number(mark.getAttribute('cx')), Number(mark.getAttribute('cy'))])).toEqual(brackets[0]?.marks.map((mark) => [mark.x, mark.y]));
    expect(h.region.querySelector('g[data-mode="any"] path')?.getAttribute('d')).toBe(brackets[1]?.d);
    const label = within(h.region).getAllByText('排反・どれか 1 つ').find((element) => element.style.transform !== '') as HTMLElement;
    expect(placeOf(label)).toEqual({ x: brackets[0]?.labelPoint.x, y: brackets[0]?.labelPoint.y, k: 1 });
    expect(label.getAttribute('data-mode')).toBe('xor');
    expect(screen.getByRole('group', { name: '論点：いつ出すか' }).getAttribute('data-bracket')).toBe('true');
    expect(screen.getByRole('group', { name: '論点：誰が書くか' }).getAttribute('data-bracket')).toBe('false');
  });

  it('explains the line types in a legend', async () => {
    await showMap(board());
    const legend = screen.getByRole('list', { name: '線の凡例' });
    expect(within(legend).getAllByRole('listitem').map((entry) => entry.textContent)).toEqual(['対立', '支持', 'ブロック', '派生', '応答']);
    expect([...legend.querySelectorAll('[data-type]')].map((swatch) => swatch.getAttribute('data-type'))).toEqual(['opposes', 'supports', 'blocks', 'leads', 'answers']);
  });

  it('opens on the topic under discussion while the meeting is live', async () => {
    const h = await showMap(board());
    expect(h.camera()).toEqual(near(liveCamera(viewOf(h.store.getState().board?.items ?? []), h.layout(), SIZE)));
    expect(screen.getByRole('button', { name: 'ライブ追従' }).getAttribute('aria-pressed')).toBe('true');
    expect(h.region.getAttribute('data-lod')).toBe('compact');
  });

  it('opens on the whole board once the meeting has ended', async () => {
    const h = await showMap(board(), { meeting: { status: 'ended' } });
    expect(h.camera()).toEqual(near(fit(h.layout().bounds, SIZE)));
    expect(screen.getByRole('button', { name: 'ライブ追従' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('moves the dot grid with the camera and tells CSS the zoom', async () => {
    const h = await showMap(board());
    const vp = h.camera();
    const [x, y] = h.region.style.backgroundPosition.split(' ').map((part) => parseFloat(part));
    expect({ x, y, k: Number((h.region.firstElementChild as HTMLElement).style.getPropertyValue('--z')) }).toEqual(near(vp));
  });

  it('waits for the canvas size and the first measurement before pointing the camera, then switches animations on', async () => {
    const h = await showMap(board());
    expect(h.region.getAttribute('data-settled')).toBe('true');
    h.unmount();
    const env = fakeEnv();
    env.size = { w: 0, h: 0 };
    await renderBoard((ctx) => <MapView ctx={ctx} env={env} />, makeSnapshot(board()));
    const region = screen.getByRole('region', { name: 'マップ' });
    expect(placeOf(region.firstElementChild as Element)).toEqual({ x: 0, y: 0, k: 1 });
    expect(region.getAttribute('data-settled')).toBe('false');
    expect(env.frames).toHaveLength(0);
  });

  it('shows the question-and-outcome plates when zoomed far out, and only then', async () => {
    const h = await showMap(board(), { meeting: { status: 'ended' } });
    await h.user.click(screen.getByRole('button', { name: '全体を表示' }));
    expect(h.region.getAttribute('data-lod')).toBe('compact');
    expect(screen.queryByText('選択肢 1 件を検討中')).toBeNull();
    await zoomOut(h, 2);
    expect(h.camera().k).toBeLessThan(0.5);
    expect(h.region.getAttribute('data-lod')).toBe('plate');
    const decided = screen.getByRole('group', { name: '論点：いつ出すか' });
    expect(within(decided).getAllByText('決定').length).toBeGreaterThan(0);
    const plate = within(decided).getAllByText('いつ出すか').find((element) => element.tagName === 'B') as HTMLElement;
    const text = plate.parentElement as HTMLElement;
    expect(within(text).getByText('決定').getAttribute('data-status')).toBe('decided');
    expect(within(text).getByText('段階リリース').getAttribute('data-status')).toBe('decided');
    const tentative = screen.getByRole('group', { name: '論点：告知はいつか' });
    const tentativePlate = (within(tentative).getAllByText('告知はいつか').find((element) => element.tagName === 'B') as HTMLElement).parentElement as HTMLElement;
    expect(within(tentativePlate).getByText('仮決定')).toBeTruthy();
    expect(within(tentativePlate).getByText('事前告知').getAttribute('data-status')).toBe('tentative');
    const open = screen.getByRole('group', { name: '論点：誰が書くか' });
    expect(within(open).getByText('選択肢 1 件を検討中').hasAttribute('data-status')).toBe(false);
    expect(within(open).getAllByText('発散中').length).toBe(2);
  });

  it('shows full detail from 75% up', async () => {
    const h = await showMap(board());
    await h.user.click(screen.getByRole('button', { name: /表示倍率/ }));
    expect(h.camera().k).toBe(1);
    expect(h.region.getAttribute('data-lod')).toBe('full');
  });
});

describe('MapView: replay', () => {
  const replaying = async () => {
    const items = board();
    const h = await showMap(items, {
      prepare: async (store, backend) => {
        backend.events.push(makeEvent(1, items), makeEvent(2, []));
        await store.loadEvents();
        store.replayTo(1);
      },
    });
    return h;
  };
  it('draws the folded board read-only: no editing tools, no live follow', async () => {
    const h = await replaying();
    expect(h.region.getAttribute('data-replaying')).toBe('true');
    expect(card('選択肢：段階リリース')).toBeTruthy();
    const tools = screen.getByRole('toolbar', { name: 'マップの道具' });
    expect(within(tools).getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual(['選択', '手のひら']);
    expect(screen.queryByRole('button', { name: 'ライブ追従' })).toBeNull();
    expect(h.camera()).toEqual(near(fit(h.layout().bounds, SIZE)));
    expect(visibleRect(h.camera(), SIZE).w).toBeGreaterThan(0);
  });
});
