/**
 * Test kit of the map (not a test file, not mutated): a deterministic stand-in for browser layout, and helpers
 * to read the camera and to press, drag and release at world coordinates.
 */
import { act, fireEvent, screen } from '@testing-library/preact';
import { expect } from 'vitest';
import type { BoardItem, BoardSnapshot } from '../../../../src/core/types.js';
import { makeItem, makeSnapshot, renderBoard, type BoardHarness, type BoardOptions } from '../../harness.test.kit.js';
import { layoutBoard, type Layout, type Point, type Rect, type Size } from '../../map/layout.js';
import type { Viewport } from '../../map/viewport.js';
import { viewOf } from '../../model.js';
import type { MapEnv } from './env.js';
import { MapView } from './MapView.js';
import { t } from '../../i18n/lang.js';

/**
 * (Ids have the server format `i<n>`: topics i10x, issues i20x, options i30x, pros i40x, con i501, fact i601, note i701, links i80x.)
 * Topic t1 (active): issue q1 (decided: o2) with options o1 [p1, c1] and o2 [p2], loose fact f1.
 * Topic t2: issue q2 (tentative: o3) with options o3, o4; issue q3 with option o5. A pinned note n1. Five relations.
 */
export const board = (): BoardItem[] => [
  makeItem({ id: 'i101', kind: 'topic', text: 'リリース日', status: 'active', order: 1 }),
  makeItem({ id: 'i201', kind: 'issue', text: 'いつ出すか', parentId: 'i101', status: 'decided', optionMode: 'xor', chosen: ['i302'], rationale: '安全だから', confirmedBy: '鈴木', order: 2 }),
  makeItem({ id: 'i301', kind: 'option', text: '一斉リリース', parentId: 'i201', status: 'rejected', rejectedReason: '危ない', order: 3 }),
  makeItem({ id: 'i401', kind: 'pro', text: '露出が大きい', parentId: 'i301', order: 4 }),
  makeItem({ id: 'i501', kind: 'con', text: 'テストが間に合わない', parentId: 'i301', order: 5 }),
  makeItem({ id: 'i302', kind: 'option', text: '段階リリース', parentId: 'i201', order: 6 }),
  makeItem({ id: 'i402', kind: 'pro', text: '影響を抑えられる', parentId: 'i302', order: 7 }),
  makeItem({ id: 'i601', kind: 'fact', text: '審査は 2 営業日', parentId: 'i101', order: 8 }),
  makeItem({ id: 'i102', kind: 'topic', text: '告知', status: 'pending', order: 9 }),
  makeItem({ id: 'i202', kind: 'issue', text: '告知はいつか', parentId: 'i102', status: 'tentative', optionMode: 'any', chosen: ['i303'], order: 10 }),
  makeItem({ id: 'i303', kind: 'option', text: '事前告知', parentId: 'i202', order: 11 }),
  makeItem({ id: 'i304', kind: 'option', text: '当日告知', parentId: 'i202', order: 12 }),
  makeItem({ id: 'i203', kind: 'issue', text: '誰が書くか', parentId: 'i102', status: 'diverging', order: 13 }),
  makeItem({ id: 'i305', kind: 'option', text: '広報', parentId: 'i203', order: 14 }),
  makeItem({ id: 'i701', kind: 'note', text: '自由なメモ', origin: 'human', pos: { x: 40, y: -120 }, order: 15 }),
  makeItem({ id: 'i801', kind: 'link', text: '', linkType: 'opposes', from: 'i401', to: 'i402', order: 16 }),
  makeItem({ id: 'i802', kind: 'link', text: '', linkType: 'supports', from: 'i601', to: 'i302', order: 17 }),
  makeItem({ id: 'i803', kind: 'link', text: '', linkType: 'blocks', from: 'i501', to: 'i302', order: 18 }),
  makeItem({ id: 'i804', kind: 'link', text: '', linkType: 'leads', from: 'i201', to: 'i202', order: 19 }),
  makeItem({ id: 'i805', kind: 'link', text: '', linkType: 'answers', from: 'i402', to: 'i501', order: 20, origin: 'human' }),
];


export const SIZE: Size = { w: 1000, h: 600 };
/** Where the canvas sits in the browser window (not at 0,0, so that forgetting the offset shows). */
export const ORIGIN: Point = { x: 100, y: 50 };
export const CARD_H = 80;
export const HEAD_H = 64;
export const FOOT_H = 40;

export interface FakeEnv extends MapEnv {
  /** Height of single cards (default CARD_H). */
  heights: Map<string, number>;
  size: Size;
  /** Frame callbacks waiting to run. */
  frames: Array<() => void>;
  requested: number;
  cancelled: number;
  stopped: number;
  captured: number[];
  watching(): number;
  /** Reports every watched element again (what a ResizeObserver does after a change). */
  remeasure(): void;
  runFrames(): void;
}

export function fakeEnv(): FakeEnv {
  const watched = new Map<HTMLElement, (size: Size) => void>();
  const measure = (element: HTMLElement): Size => {
    if (element.getAttribute('role') === 'region') return env.size;
    // A card carries `data-id` and `data-kind` (the contract shared with the styles); issue / topic headers carry only `data-id`.
    const inner = element.querySelector('[data-id]');
    if (inner?.hasAttribute('data-kind')) return { w: 224, h: env.heights.get(inner.getAttribute('data-id') as string) ?? CARD_H };
    if (inner) return { w: 0, h: HEAD_H };
    return { w: 0, h: element.textContent !== '' ? FOOT_H : 0 };
  };
  const env: FakeEnv = {
    heights: new Map(),
    size: SIZE,
    frames: [],
    requested: 0,
    cancelled: 0,
    stopped: 0,
    captured: [],
    watching: () => watched.size,
    watchSize(element, report) {
      watched.set(element, report);
      report(measure(element));
      return () => {
        env.stopped++;
        watched.delete(element);
      };
    },
    origin: (element) => (element.getAttribute('role') === 'region' ? ORIGIN : { x: 700, y: 400 }),
    frame(callback) {
      env.requested++;
      env.frames.push(callback);
      return () => {
        env.cancelled++;
        env.frames = env.frames.filter((candidate) => candidate !== callback);
      };
    },
    capture: (_element, pointerId) => void env.captured.push(pointerId),
    remeasure() {
      for (const [element, report] of watched) report(measure(element));
    },
    runFrames() {
      const due = env.frames;
      env.frames = [];
      due.forEach((callback) => callback());
    },
  };
  return env;
}

export interface MapHarness extends BoardHarness {
  env: FakeEnv;
  region: HTMLElement;
  /** Re-measures and runs the pending frames (twice: a frame may ask for another). */
  tick(): Promise<void>;
  camera(): Viewport;
  /** The layout the engine gives for the board as the store has it now, with the fake measurements. */
  layout(): Layout;
  rect(id: string): Rect;
  /** Client coordinates of a world point under the current camera. */
  client(world: Point): { clientX: number; clientY: number };
  down(target: Element, world: Point, init?: object): void;
  move(world: Point, init?: object): void;
  up(world: Point, init?: object, target?: Element): void;
  /** Press on `target` at `from`, move to `to` in two steps (one frame), release. */
  drag(target: Element, from: Point, to: Point, init?: object): Promise<void>;
}

/**
 * `translate(xpx,ypx)` (and an optional `scale(k)`) of an element's inline style. jsdom's CSSOM rounds to six
 * significant digits and shortens `translate(x, 0)`, so compare cameras with `near`.
 */
export function placeOf(element: Element): Viewport {
  const css = (element as HTMLElement).style.transform;
  const [x, y] = (/translate\(([^)]*)\)/.exec(css)?.[1] ?? '').split(',').map((part) => parseFloat(part));
  const k = /scale\(([^)]*)\)/.exec(css)?.[1];
  return { x: x as number, y: y ?? 0, k: k === undefined ? 1 : Number(k) };
}

/** Asymmetric matcher: the camera `vp`, within jsdom's rounding. */
export function near(vp: Viewport): unknown {
  return { x: expect.closeTo(vp.x, 2), y: expect.closeTo(vp.y, 2), k: expect.closeTo(vp.k, 4) };
}

/** The layer that carries the camera: the element that tells CSS the zoom (`--z`) and is moved and scaled with it. */
export const worldOf = (region: Element): HTMLElement => [...region.querySelectorAll<HTMLElement>('*')].find((element) => element.style.getPropertyValue('--z') !== '') as HTMLElement;
export const card = (name: string): HTMLElement => screen.getByRole('article', { name });
/** The positioned box that holds a card: the element around it that carries the card's drag / drop / offer state (`data-dragging`). */
export const boxOf = (name: string): HTMLElement => card(name).closest('[data-dragging]') as HTMLElement;
/** The card of an item (the element that carries `data-id` and `data-kind`, which styles and hit-testing rely on). */
export const cardOf = (id: string): HTMLElement => screen.getByRole('article', { name: (_, element) => element.getAttribute('data-id') === id });

export interface MapOptions extends BoardOptions {
  meeting?: Partial<BoardSnapshot['meeting']>;
  env?: FakeEnv;
}

export async function showMap(items: BoardItem[], options: MapOptions = {}): Promise<MapHarness> {
  const env = options.env ?? fakeEnv();
  const harness = await renderBoard((ctx) => <MapView ctx={ctx} env={env} />, makeSnapshot(items, options.meeting), options);
  const region = screen.getByRole('region', { name: t().map.name });
  const camera = (): Viewport => placeOf(worldOf(region));
  const client = (world: Point): { clientX: number; clientY: number } => {
    const vp = camera();
    return { clientX: world.x * vp.k + vp.x + ORIGIN.x, clientY: world.y * vp.k + vp.y + ORIGIN.y };
  };
  const layout = (): Layout => {
    const items = harness.store.getState().board?.items ?? [];
    const decided = (id: string): boolean => ['tentative', 'decided'].includes(items.find((item) => item.id === id)?.status ?? '');
    return layoutBoard(viewOf(items), (id, kind) => (kind === 'issue' ? HEAD_H : (env.heights.get(id) ?? CARD_H)), { footer: (id) => (decided(id) ? FOOT_H : 0) });
  };
  const tick = async (): Promise<void> => {
    for (let round = 0; round < 2; round++) {
      await act(async () => {
        env.remeasure();
        env.runFrames();
      });
    }
    await harness.settle();
  };
  const pointer = { pointerId: 1, button: 0 };
  const map: MapHarness = {
    ...harness,
    env,
    region,
    tick,
    camera,
    layout,
    rect(id) {
      const found = layout();
      return (found.cards.get(id) ?? found.issues.find((issue) => issue.id === id) ?? found.frames.find((frame) => frame.id === id)) as Rect;
    },
    client,
    down: (target, world, init = {}) => void fireEvent.pointerDown(target, { ...pointer, ...client(world), ...init }),
    move: (world, init = {}) => void fireEvent.pointerMove(region, { ...pointer, ...client(world), ...init }),
    up: (world, init = {}, target = region) => void fireEvent.pointerUp(target, { ...pointer, ...client(world), ...init }),
    async drag(target, from, to, init = {}) {
      map.down(target, from, init);
      map.move({ x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 }, init);
      map.move(to, init);
      await tick();
      map.up(to, init);
      await tick();
    },
  };
  await tick();
  return map;
}

/** A point inside a rectangle, `dx` / `dy` from its top-left corner. */
export const inside = (rect: Rect, dx = 10, dy = 10): Point => ({ x: rect.x + dx, y: rect.y + dy });
