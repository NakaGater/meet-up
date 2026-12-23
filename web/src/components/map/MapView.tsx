/**
 * マップ: the discussion as a whiteboard. Topics are frames from left to right, issues are frames inside them,
 * options stand side by side with their arguments beneath, relations are lines. Everything is placed by the
 * engine (web/src/map): this file wires the engine to the DOM — camera, pointer and keyboard gestures, the tools,
 * and what is sent to the server (move / unpin / add note / add link / update parentId / delete).
 *
 * Performance: the camera is one CSS transform on the world layer; pointer and wheel input is applied at most
 * once per frame; a card is re-rendered only when one of its inputs changed (`cached`); heights come from one
 * shared ResizeObserver and never depend on position or zoom, so measuring cannot loop.
 */
import type { JSX, VNode } from 'preact';
import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { BoardItem, LinkType } from '../../../../src/core/types.js';
import { useMount } from '../../hooks.js';
import { hasModifier, isTyping } from '../../keys.js';
import { routeEdges, xorBrackets, type RouteMemo } from '../../map/edges.js';
import { CARD_W, centerOf, intersects, layoutBoard, type Point, type Rect, type Size } from '../../map/layout.js';
import { marquee, navigate, press, rectFromPoints, selectAll, type Direction } from '../../map/selection.js';
import { applyWheel, centerOn, fit, IDENTITY, levelOfDetail, panBy, pinchMove, pinchStart, screenToWorld, worldToScreen, zoomStep, zoomTo, type Pinch, type Viewport } from '../../map/viewport.js';
import { Card } from '../cards/Card.js';
import type { MapViewProps } from '../ctx.js';
import { cached, type Cached } from './cache.js';
import { barAnchor, changedCards, followCamera, gridStyle, liveCamera, movedCount, movedOnly, nearbyRect, placeCards, popAnchor, rectOf, revealCamera, wheelInput, worldTransform } from './camera.js';
import { EdgeInfo, FollowToggle, Legend, RelationPicker, SelectionBar, TOOL_HINT, Tools, ZoomControls, type Tool } from './Chrome.js';
import { C } from './cls.js';
import { BracketLabels, Edges } from './Edges.js';
import { browserEnv, type MapEnv } from './env.js';
import { Frames } from './Frames.js';
import { availableLinkTypes } from './links.js';
import { Measured, type Report } from './Measured.js';
import { Minimap } from './Minimap.js';
import { containerAt, dropParent, withoutCards } from './parents.js';
import { LivePresence } from './Presence.js';
import { language, t } from '../../i18n/lang.js';

/** A press becomes a drag after this many px. */
export const DRAG_THRESHOLD = 4;
/** Arrow keys without a selection move the canvas by this many px; Shift+arrow moves the selected cards by NUDGE. */
export const PAN_STEP = 80;
export const NUDGE = 16;
/** More cards than this changing place at once (a pin reflowing a column) do not glide: they would be a hundred animations at once. */
export const GLIDING_MAX = 12;
/** How long a card that was just added or changed by someone else stays highlighted. */
export const PULSE_MS = 2400;
/** A new sticky note hangs this far below the pointer's top. */
export const NOTE_GRIP = 28;

export interface MapProps extends MapViewProps {
  /** Browser layout seam (tests inject a deterministic one). */
  env?: MapEnv;
}

interface Press {
  pointerId: number;
  /** Where the press started (canvas px). */
  start: Point;
  moved: boolean;
}
type Gesture =
  | (Press & { type: 'pan'; from: Viewport })
  | (Press & { type: 'marquee'; a: Point })
  | (Press & { type: 'card'; id: string; from: Map<string, Point> });

/** Interaction state. Mutable on purpose: gestures update it many times per frame and draw once. */
interface Live {
  vp: Viewport;
  size: Size;
  /** The camera has been pointed at the board (after the first measurement). */
  placed: boolean;
  /** One frame after `placed`: from here on layout changes are animated. */
  settled: boolean;
  /** The last camera move was a jump (animated), not direct manipulation. */
  glide: boolean;
  follow: boolean;
  manualAt: number | undefined;
  tool: Tool;
  space: boolean;
  /** The last input was the pointer (so focus changes are not keyboard navigation). */
  pointing: boolean;
  gesture: Gesture | undefined;
  pointers: Map<number, Point>;
  pinch: Pinch | undefined;
  /** Connector tool: the card the line starts from, and the pointer (world) while choosing the target. */
  source: string | undefined;
  rubber: Point | undefined;
  picker: { from: string; to: string; at: Point } | undefined;
  /** Relation whose details are open. */
  edge: string;
  band: Rect | undefined;
  /** Container the dragged card would move into if dropped now. */
  drop: string | undefined;
  /** Cards shown away from their layout position: being dragged, or dropped and not yet confirmed. */
  positions: ReadonlyMap<string, Point>;
  held: Map<string, Point>;
  pulses: ReadonlyMap<string, 'new' | 'changed'>;
  /** Changed cards the camera has not looked at yet. */
  awaiting: Set<string>;
  known: Map<string, BoardItem> | undefined;
  /** Primary selection last seen, and the one the map itself made (no camera move for that). */
  primary: string | undefined;
  own: string | undefined;
  /** The card being edited and its height when the camera last made sure it is in view. */
  edited: string | undefined;
  heights: Map<string, number>;
  footers: Map<string, number>;
  /** Replaced whenever a measurement changes. */
  sizes: object;
  cards: Map<string, Cached<VNode>>;
  /** Paths of the relations made before. */
  routes: Map<string, RouteMemo>;
  /** The item each card was last drawn from (a card that was only moved keeps it). */
  drawn: Map<string, BoardItem>;
  /** Whether the cards that moved at the last layout change glide to their places (false: they snap). */
  gliding: boolean;
  /** Where each card stood the last time the layout changed. */
  stood: ReadonlyMap<string, Point>;
  /** The content of each card, apart from the box that places it. */
  bodies: Map<string, Cached<VNode>>;
  cancelFrame: (() => void) | undefined;
}

const CONTROLS = 'button, a, input, textarea, select, label, form, [role="button"]';
const ARROWS = new Map<string, readonly [Direction, number, number]>([
  ['ArrowLeft', ['left', -1, 0]],
  ['ArrowRight', ['right', 1, 0]],
  ['ArrowUp', ['up', 0, -1]],
  ['ArrowDown', ['down', 0, 1]],
]);
const ZOOM_KEYS = new Map<string, 1 | -1>([
  ['+', 1],
  ['=', 1],
  [';', 1],
  ['-', -1],
]);
const TOOL_KEYS = new Map<string, Tool>([
  ['v', 'select'],
  ['h', 'hand'],
  ['n', 'note'],
  ['c', 'connect'],
]);
const NOOP = (): void => undefined;
const idAt = (target: EventTarget | null): string => (target as Element).closest('[data-id]')?.getAttribute('data-id') ?? '';
const translate = (p: Point): string => `translate(${p.x}px,${p.y}px)`;

export function MapView({ ctx, env = browserEnv() }: MapProps): JSX.Element {
  const { model, store, clock } = ctx;
  const { view, selection } = model;
  // Part of what every kept piece of the canvas was drawn from: a change of language draws them again.
  const lang = language.getState();
  const editable = !model.replaying;
  const root = useRef<HTMLDivElement>(null);
  const world = useRef<HTMLDivElement>(null);
  const [, draw] = useState<object>();
  const redraw = (): void => draw({});
  const [live] = useState<Live>(() => ({
    vp: IDENTITY,
    size: { w: 0, h: 0 },
    placed: false,
    settled: false,
    glide: false,
    follow: editable && model.meeting.status === 'live',
    manualAt: undefined,
    tool: 'select',
    space: false,
    pointing: false,
    gesture: undefined,
    pointers: new Map(),
    pinch: undefined,
    source: undefined,
    rubber: undefined,
    picker: undefined,
    edge: '',
    band: undefined,
    drop: undefined,
    positions: new Map(),
    held: new Map(),
    pulses: new Map(),
    awaiting: new Set(),
    known: undefined,
    primary: undefined,
    own: undefined,
    edited: undefined,
    heights: new Map(),
    footers: new Map(),
    sizes: {},
    cards: new Map(),
    routes: new Map(),
    drawn: new Map(),
    gliding: true,
    stood: new Map(),
    bodies: new Map(),
    cancelFrame: undefined,
  }));
  const [reports] = useState(() => {
    const into =
      (heights: Map<string, number>): Report =>
      (id, height) => {
        heights.set(id, height);
        live.sizes = {};
        redraw();
      };
    return { header: into(live.heights), footer: into(live.footers) };
  });
  /** Draws once before the next paint, however many inputs arrive until then. */
  const soon = (): void => {
    live.cancelFrame ??= env.frame(() => {
      live.cancelFrame = undefined;
      redraw();
    });
  };

  const tool: Tool = editable || live.tool === 'hand' ? live.tool : 'select';
  /** Connector tool: the card the line starts from ('' while none is chosen, or with another tool). */
  const source = tool === 'connect' ? (live.source as string) : '';
  const picker = source === '' ? undefined : live.picker;
  const { vp, size } = live;
  const lod = levelOfDetail(vp.k);
  const layout = useMemo(() => layoutBoard(view, (id) => live.heights.get(id) ?? 0, { footer: (id) => live.footers.get(id) ?? 0 }), [view, live.sizes]);
  const shown = useMemo(() => placeCards(layout, live.positions), [layout, live.positions]);
  const near = nearbyRect(vp, size);
  // Relations far off screen (or, zoomed far out, inside a topic) are not drawn (the open one always is); the others are made again only when an end moved.
  const routes = useMemo(() => routeEdges(view, shown, { reach: near, arcsOnly: lod === 'plate', keep: new Set([live.edge]), memo: live.routes }), [view, shown, lod, live.edge, near?.x, near?.y, near?.w, near?.h]);
  const gliding = useMemo(() => {
    const moved = movedCount(live.stood, shown.cards);
    live.stood = shown.cards;
    // laying out the same places again (a new measurement) neither starts nor ends a reflow; before the first look nothing glides anyway
    if (live.settled && moved > 0) live.gliding = moved <= GLIDING_MAX;
    return live.gliding;
  }, [shown]);
  const brackets = useMemo(() => xorBrackets(layout), [layout]);
  const primary = [...selection][0] ?? '';
  const measured = (ids: Iterable<string>): boolean => [...ids].every((id) => !layout.cards.has(id) || live.heights.has(id));
  const ready = live.placed || (size.w > 0 && measured(layout.cards.keys()));
  const caughtUp = measured(live.awaiting);

  /* ---------- camera ---------- */

  /** A jump the map makes by itself (follow, reveal): animated, and live-follow stays as it is. */
  const jump = (next: Viewport): void => {
    live.vp = next;
    live.glide = true;
    redraw();
  };
  /** A move the user makes: live-follow stops. Direct manipulation is drawn once per frame, a button press glides. */
  const steer = (next: Viewport, glide: boolean): void => {
    live.vp = next;
    live.glide = glide;
    live.follow = false;
    live.manualAt = clock.now();
    if (glide) redraw();
    else soon();
  };
  const middle = (): Point => ({ x: size.w / 2, y: size.h / 2 });
  const toggleFollow = (): void => {
    live.follow = !live.follow;
    if (live.follow) jump(liveCamera(view, layout, size));
    else redraw();
  };

  useMount(() => {
    const stop = env.watchSize(root.current as HTMLDivElement, (next) => {
      live.size = next;
      redraw();
    });
    return () => {
      stop();
      live.cancelFrame?.();
    };
  });

  // First look: where the meeting is (live) or the whole board; animations start one frame later.
  useLayoutEffect(() => {
    if (live.placed || !ready) return;
    live.placed = true;
    live.awaiting.clear();
    live.vp = live.follow ? liveCamera(view, layout, size) : fit(layout.bounds, size);
    redraw();
    env.frame(() => {
      live.settled = true;
      redraw();
    });
  });

  // Live follow: once the cards that just changed have been measured, bring them into view.
  useLayoutEffect(() => {
    if (!live.placed || !caughtUp) return;
    const ids = [...live.awaiting];
    live.awaiting.clear();
    if (!live.follow) return;
    const next = followCamera(layout, ids, { vp: live.vp, size, busy: live.gesture !== undefined || model.editing !== '', lastManualAt: live.manualAt, now: clock.now() });
    if (next) jump(next);
  });

  // What others (or the AI) just added or changed pulses for a moment and is queued for live follow.
  useLayoutEffect(() => {
    const changed = live.known ? changedCards(live.known, model.items, model.me) : new Map<string, 'new' | 'changed'>();
    live.known = editable ? new Map(model.items.map((item) => [item.id, item])) : undefined;
    if (changed.size === 0) return;
    live.pulses = new Map([...live.pulses, ...changed]);
    for (const id of changed.keys()) live.awaiting.add(id);
    redraw();
    clock.timers.setTimeout(() => {
      live.pulses = new Map([...live.pulses].filter(([id]) => !changed.has(id)));
      redraw();
    }, PULSE_MS);
  }, [model.items]);

  // A selection made elsewhere (inbox, transcript, timeline, keyboard) is brought into view.
  useLayoutEffect(() => {
    if (!live.placed || primary === live.primary) return;
    live.primary = primary;
    const own = live.own;
    live.own = undefined;
    const next = primary === own ? undefined : revealCamera(live.vp, shown, primary, size);
    if (next) jump(next);
  });

  // An editor makes its card taller: the card being edited is kept in view as it grows.
  useLayoutEffect(() => {
    const edited = `${model.editing} ${rectOf(shown, model.editing)?.h}`;
    if (!live.placed || edited === live.edited) return;
    live.edited = edited;
    const next = revealCamera(live.vp, shown, model.editing, size);
    if (next) jump(next);
  });

  /* ---------- actions ---------- */

  const select = (ids: string[]): void => {
    live.own = ids[0];
    store.select(ids);
  };
  const setTool = (next: Tool): void => {
    live.tool = next;
    live.source = primary;
    live.rubber = undefined;
    live.picker = undefined;
    redraw();
  };
  const toggleTool = (next: Tool): void => setTool(next === tool ? 'select' : next);
  const releaseHeld = (id: string): void => {
    live.held.delete(id);
    live.positions = new Map(live.held);
    redraw();
  };
  const addNote = (at: Point): void => {
    setTool('select');
    const parentId = containerAt(view, withoutCards(layout, layout.cards.keys()), at);
    const pos = { x: Math.round(at.x - CARD_W / 2), y: Math.round(at.y - NOTE_GRIP) };
    void store.execute({ op: 'add', kind: 'note', text: t().edit.note, parentId, pos }).then((result) => {
      const { item } = result as { item?: BoardItem };
      if (!item) return;
      select([item.id]);
      store.startEdit(item.id);
    });
  };
  /** Keyboard focus returns to the canvas when a popover that held it goes away. */
  const refocus = (): void => (root.current as HTMLDivElement).focus({ preventScroll: true });
  const addLink = (linkType: LinkType): void => {
    const { from, to } = live.picker as { from: string; to: string };
    refocus();
    setTool('select');
    void store.execute({ op: 'add', kind: 'link', from, to, linkType });
  };
  const remove = (ids: Iterable<string>): void => {
    for (const id of ids) {
      const item = view.byId.get(id);
      if (item) void store.execute({ op: 'delete', id, baseVersion: item.version });
    }
  };
  /** Closes the relation picker and the relation details. */
  const dismiss = (): void => {
    live.picker = undefined;
    live.edge = '';
    refocus();
    redraw();
  };
  const removeEdge = (): void => {
    remove([live.edge]);
    dismiss();
  };
  const removeSelected = (): void => {
    remove(selection);
    select([]);
  };
  const unpinSelected = (): void => {
    for (const id of selection) if (view.byId.get(id)?.pos) void store.execute({ op: 'unpin', id });
  };
  const moveTo = (id: string, at: Point): void => {
    const pos = { x: Math.round(at.x), y: Math.round(at.y) };
    live.held.set(id, pos);
    void store.execute({ op: 'move', id, pos }).then(() => releaseHeld(id));
  };
  /** Drop of the dragged cards with the pointer at `at`: a new parent where the kind rules allow, and a pinned position. */
  const dropCards = (ids: string[], at: Point): void => {
    const rest = withoutCards(layout, ids);
    for (const id of ids) {
      const item = view.byId.get(id) as BoardItem;
      const drop = dropParent(view, rest, item, at);
      if (drop) void store.execute({ op: 'update', id, baseVersion: item.version, fields: { parentId: drop.parentId } });
      if (!drop?.attach) moveTo(id, live.positions.get(id) as Point);
      else if (item.pos) void store.execute({ op: 'unpin', id });
    }
    live.positions = new Map(live.held);
  };
  const cardsOf = (ids: Iterable<string>): string[] => [...ids].filter((id) => layout.cards.has(id));

  /* ---------- pointer ---------- */

  const onCanvas = (target: EventTarget | null): boolean => target === root.current || (world.current as HTMLDivElement).contains(target as Node);
  const local = (event: { clientX: number; clientY: number }): Point => {
    const origin = env.origin(root.current as HTMLDivElement);
    return { x: event.clientX - origin.x, y: event.clientY - origin.y };
  };
  const toWorld = (p: Point): Point => screenToWorld(live.vp, p);

  const onPointerDown = (event: PointerEvent): void => {
    live.pointing = true;
    if (!onCanvas(event.target)) return;
    const p = local(event);
    const press0 = { pointerId: event.pointerId, start: p, moved: false };
    live.pointers.set(event.pointerId, p);
    if (live.pointers.size === 2) {
      const [a, b] = [...live.pointers.values()] as [Point, Point];
      live.pinch = pinchStart(live.vp, a, b);
      live.gesture = undefined;
      return;
    }
    const pan = (): void => {
      live.gesture = { ...press0, type: 'pan', from: live.vp };
    };
    if (event.button === 1 || (event.button === 0 && (live.space || tool === 'hand'))) return pan();
    if (event.button !== 0 || (event.target as Element).closest(CONTROLS)) return;
    const id = idAt(event.target);
    if (tool === 'connect') {
      if (id === '') return setTool('select');
      if (source === '') live.source = id;
      else if (availableLinkTypes(view, source, id).length > 0) live.picker = { from: source, to: id, at: p };
      return redraw();
    }
    if (tool === 'note') {
      if (!layout.cards.has(id)) addNote(toWorld(p));
      return;
    }
    if (layout.cards.has(id)) {
      const next = press(selection, id, event.shiftKey);
      select([...next]);
      if (editable && next.has(id) && model.editing === '') {
        live.gesture = { ...press0, type: 'card', id, from: new Map(cardsOf(next).map((card) => [card, rectOf(shown, card) as Rect])) };
      }
      return;
    }
    if (event.shiftKey) live.gesture = { ...press0, type: 'marquee', a: toWorld(p) };
    else pan();
  };

  const onPointerMove = (event: PointerEvent): void => {
    const p = local(event);
    const at = toWorld(p);
    store.setCursor({ x: Math.round(at.x), y: Math.round(at.y) });
    if (live.pointers.has(event.pointerId)) live.pointers.set(event.pointerId, p);
    if (live.pinch) {
      const [a, b] = [...live.pointers.values()] as [Point, Point];
      return steer(pinchMove(live.pinch, a, b), false);
    }
    if (source !== '') {
      live.rubber = at;
      soon();
    }
    const gesture = live.gesture;
    if (!gesture) return;
    const dx = p.x - gesture.start.x;
    const dy = p.y - gesture.start.y;
    if (!gesture.moved) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      gesture.moved = true;
      env.capture(root.current as HTMLDivElement, event.pointerId);
    }
    if (gesture.type === 'pan') return steer(panBy(gesture.from, dx, dy), false);
    if (gesture.type === 'marquee') live.band = rectFromPoints(gesture.a, at);
    else {
      const { k } = live.vp;
      live.positions = new Map([...live.held, ...[...gesture.from].map(([id, from]): [string, Point] => [id, { x: from.x + dx / k, y: from.y + dy / k }])]);
      live.drop = dropParent(view, withoutCards(layout, gesture.from.keys()), view.byId.get(gesture.id) as BoardItem, at)?.parentId;
    }
    soon();
  };

  const finish = (event: PointerEvent, commit: boolean): void => {
    live.pointers.delete(event.pointerId);
    if (live.pointers.size < 2) live.pinch = undefined;
    const gesture = live.gesture;
    live.gesture = undefined;
    live.band = undefined;
    live.drop = undefined;
    if (!gesture) return;
    const at = toWorld(local(event));
    if (gesture.type === 'card') {
      if (gesture.moved && commit) dropCards([...gesture.from.keys()], at);
      else {
        live.positions = new Map(live.held);
        if (commit && !event.shiftKey) select([gesture.id]);
      }
    } else if (gesture.type === 'marquee') {
      if (gesture.moved && commit) select([...marquee(selection, shown, gesture.a, at, true)]);
    } else if (!gesture.moved && commit) {
      live.edge = '';
      select([]);
    }
    redraw();
  };

  const onWheel = (event: WheelEvent): void => {
    if (!onCanvas(event.target)) return;
    event.preventDefault();
    steer(applyWheel(live.vp, wheelInput(event, local(event))), false);
  };

  /* ---------- keyboard ---------- */

  const focusCard = (id: string): void => {
    // Cards are the elements that carry both `data-id` and `data-kind` (the contract shared with the styles and `idAt`).
    for (const card of (world.current as HTMLDivElement).querySelectorAll<HTMLElement>('[data-id][data-kind]')) if (card.dataset.id === id) card.focus({ preventScroll: true });
  };
  const onArrow = (direction: Direction, dx: number, dy: number, shift: boolean): void => {
    const cards = cardsOf(selection);
    if (shift && editable && cards.length > 0) {
      for (const id of cards) {
        const rect = rectOf(shown, id) as Rect;
        moveTo(id, { x: rect.x + dx * NUDGE, y: rect.y + dy * NUDGE });
      }
      live.positions = new Map(live.held);
      return redraw();
    }
    if (primary === '') return steer(panBy(live.vp, -dx * PAN_STEP, -dy * PAN_STEP), true);
    const next = navigate(shown, primary, direction);
    if (next === undefined) return;
    store.select([next]);
    focusCard(next);
  };
  const onEscape = (): void => {
    if (live.picker || live.edge !== '') dismiss();
    else if (tool !== 'select') setTool('select');
    else select([]);
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    live.pointing = false;
    if (isTyping(event)) return;
    const key = event.key.toLowerCase();
    if (key === 'escape') return onEscape();
    if ((event.ctrlKey || event.metaKey) && key === 'a') {
      event.preventDefault();
      return select([...selectAll(layout)]);
    }
    if (hasModifier(event)) return;
    const arrow = ARROWS.get(event.key);
    const zoom = ZOOM_KEYS.get(key);
    const picked = TOOL_KEYS.get(key);
    const onControl = (event.target as Element).closest('button, a, [role="button"]') !== null;
    if (arrow) {
      event.preventDefault();
      onArrow(arrow[0], arrow[1], arrow[2], event.shiftKey);
    } else if (zoom) steer(zoomStep(live.vp, size, zoom), true);
    else if (key === '0') steer(zoomTo(live.vp, middle(), 1), true);
    else if (key === '1') steer(fit(layout.bounds, size), true);
    else if (key === 'l') toggleFollow();
    else if (picked && (editable || picked === 'hand' || picked === 'select')) toggleTool(picked);
    else if (onControl) return;
    else if (key === ' ') {
      event.preventDefault();
      live.space = true;
      redraw();
    } else if (key === 'enter' || key === 'f2') {
      const id = store.getState().selection[0];
      if (id !== undefined) {
        event.preventDefault();
        store.startEdit(id);
      }
    } else if ((key === 'delete' || key === 'backspace') && editable) {
      event.preventDefault();
      if (live.edge !== '') removeEdge();
      else removeSelected();
    }
  };
  const onKeyUp = (event: KeyboardEvent): void => {
    if (event.key !== ' ') return;
    live.space = false;
    redraw();
  };
  /** Keyboard focus that lands on a card off screen brings the card into view (the browser must not scroll the canvas). */
  const onFocusIn = (event: FocusEvent): void => {
    const next = live.pointing ? undefined : revealCamera(live.vp, shown, idAt(event.target), size);
    if (next) jump(next);
  };
  const onScroll = (event: Event): void => {
    const canvas = event.currentTarget as HTMLDivElement;
    canvas.scrollTop = 0;
    canvas.scrollLeft = 0;
  };

  /* ---------- drawing ---------- */

  const dragged = live.gesture?.type === 'card' && live.gesture.moved ? live.gesture.from : undefined;
  const low = new Set(model.nudges.filter((nudge) => nudge.kind === 'low_confidence').map((nudge) => nudge.targetId));
  const cards = [...shown.cards].map(([id, rect]) => {
    const current = view.byId.get(id) as BoardItem;
    const before = live.drawn.get(id);
    // Stryker disable next-line ConditionalExpression: equivalent, `movedOnly(item, item)` is true; the identity check only spares walking the card
    const item = before && (before === current || movedOnly(before, current)) ? before : current;
    live.drawn.set(id, item);
    const offered = source === '' ? undefined : source === id || availableLinkTypes(view, source, id).length > 0;
    const state = [dragged?.has(id) === true, live.pulses.get(id), live.drop === id, offered] as const;
    // The content of a card does not depend on where it is: moving a card (or the cards a pin reflows) only updates the box.
    const body = cached(live.bodies, id, [item, view.byId.get(current.parentId), selection.has(id), Object.is(model.editing, id), editable, model.letterOf(id), model.me, model.meeting.createdAt, low.has(id), model.unanswered.has(id), lang], () => (
      <Card item={item} ctx={ctx} onSelect={NOOP} />
    ));
    // A card far off screen stays where it was drawn until it comes near (nobody can see it move).
    const nearby = near === undefined || intersects(rect, near);
    return cached(live.cards, id, [body, nearby, nearby && rect.x, nearby && rect.y, nearby && gliding, ...state], () => (
      <Measured key={id} env={env} id={id} report={reports.header} class={C.card} style={{ transform: translate(rect), width: `${CARD_W}px` }} data-dragging={state[0]} data-pulse={state[1]} data-drop={state[2]} data-offered={state[3]} data-still={!gliding}>
        {body}
      </Measured>
    ));
  });
  const frames = useMemo(
    () => <Frames ctx={ctx} layout={layout} env={env} lod={lod} dropId={live.drop} reportHeader={reports.header} reportFooter={reports.footer} onSelect={(id, event) => select([...press(selection, id, event.shiftKey)])} />,
    [model, layout, lod, live.drop, lang],
  );
  const sourceRect = rectOf(shown, source);
  const rubber = sourceRect && live.rubber && !picker ? ([centerOf(sourceRect), live.rubber] as const) : undefined;
  const pickEdge = (id: string): void => {
    live.edge = id;
    select([]);
  };
  const edges = useMemo(
    () => <Edges view={view} routes={routes} brackets={brackets} selection={selection} picked={live.edge} rubber={rubber} marquee={live.band} onPick={pickEdge} />,
    [model, routes, brackets, live.edge, live.rubber, live.picker, live.band, lang],
  );
  const labels = useMemo(() => <BracketLabels brackets={brackets} />, [brackets, lang]);
  const chosen = [...selection].map((id) => view.byId.get(id)).filter((item) => item !== undefined && rectOf(shown, item.id) !== undefined) as BoardItem[];
  const bar = dragged || model.editing !== '' || picker ? undefined : barAnchor(vp, shown, selection, size);
  const route = routes.find((candidate) => candidate.id === live.edge);
  const hint = source === '' ? TOOL_HINT[tool] : t().map.connectTarget;
  const state = store.getState();

  return (
    <div
      ref={root}
      class={C.root}
      role="region"
      aria-label={t().map.name}
      tabIndex={0}
      data-lod={lod}
      data-tool={tool}
      data-grab={live.space || tool === 'hand'}
      data-panning={live.gesture?.type === 'pan' && live.gesture.moved}
      data-glide={live.glide}
      data-settled={live.settled}
      style={gridStyle(vp)}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(event) => finish(event, true)}
      onPointerCancel={(event) => finish(event, false)}
      onPointerLeave={() => store.setCursor(null)}
      onWheel={onWheel}
      onDblClick={(event) => event.target === root.current && editable && addNote(toWorld(local(event)))}
      onKeyDown={onKeyDown}
      onKeyUp={onKeyUp}
      onFocusIn={onFocusIn}
      onScroll={onScroll}
    >
      <div ref={world} class={C.world} style={{ transform: worldTransform(vp), '--z': vp.k }}>
        {frames}
        {edges}
        {labels}
        <div class={C.cards}>{cards}</div>
        <LivePresence store={store.presence} layout={shown} k={vp.k} />
      </div>
      <Tools tool={tool} editable={editable} canUndo={state.canUndo} canRedo={state.canRedo} onTool={toggleTool} onUndo={() => void store.undo()} onRedo={() => void store.redo()} />
      {editable && <FollowToggle on={live.follow} onToggle={toggleFollow} />}
      <ZoomControls k={vp.k} onStep={(direction) => steer(zoomStep(live.vp, size, direction), true)} onReset={() => steer(zoomTo(live.vp, middle(), 1), true)} onFit={() => steer(fit(layout.bounds, size), true)} />
      <Minimap view={view} layout={shown} vp={vp} size={size} env={env} onNavigate={(at) => steer(centerOn(live.vp, { ...at, w: 0, h: 0 }, size), false)} />
      <Legend />
      <p class={C.hint} role="status">
        {hint}
      </p>
      {bar && <SelectionBar ctx={ctx} items={chosen} at={bar} onConnect={() => setTool('connect')} onUnpin={unpinSelected} onDelete={removeSelected} onRefocus={refocus} />}
      {picker && <RelationPicker types={availableLinkTypes(view, picker.from, picker.to)} {...popAnchor(picker.at, size)} onChoose={addLink} />}
      {route && <EdgeInfo ctx={ctx} link={view.byId.get(route.id) as BoardItem} {...popAnchor(worldToScreen(vp, route.labelPoint), size)} onRemove={removeEdge} />}
    </div>
  );
}
