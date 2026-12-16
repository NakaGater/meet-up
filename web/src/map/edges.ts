/**
 * Connector geometry of the map (pure): SVG paths for relations between cards, and the 排反/両立可 brackets
 * above option groups. As in the prototype:
 *  - a relation inside a topic leaves the side of the source that faces the target and ends just short of the
 *    facing side of the target (a smooth S-curve; a zigzag for 対立), so it never runs through either card;
 *  - two cards far apart in the same column are joined through the gutter left of the column;
 *  - a relation between two topics arcs over the frames (from the source's issue to the target's issue);
 *  - parallel relations between the same pair are spread apart.
 */
import type { LinkType } from '../../../src/core/types.js';
import type { BoardView } from '../../../src/core/view.js';
import { ARC_HEADROOM, bottom, centerOf, intersects, unionRects, type FrameRect, type IssueRect, type Layout, type Point, type Rect } from './layout.js';

export interface EdgePath {
  id: string;
  linkType: LinkType;
  from: string;
  to: string;
  /** SVG path data (absolute commands); '' for a relation far from the area asked for (see `RouteOptions.reach`). */
  d: string;
  /** Where the relation's label / mark goes (on the path). */
  labelPoint: Point;
  /** True when the relation is drawn as an arc over the topic frames. */
  crossTopic: boolean;
}
export interface BracketPath {
  issueId: string;
  mode: 'xor' | 'any';
  d: string;
  /** One mark per option (a dot for 排反, a plus for 両立可), at the end of each leg. */
  marks: Point[];
  labelPoint: Point;
}

/** Distance between the source card and the start of the line. */
export const START_GAP = 4;
/** Distance between the end of the line and the target card (room for the arrow head). */
export const ARROW_GAP = 6;
/** Distance between parallel relations of the same pair. */
export const PARALLEL_GAP = 12;
/** Facing sides must overlap by more than this for a straight (level) connector. */
export const MIN_OVERLAP = 24;
/** A level connector sits this far into the overlap (or in its middle when the overlap is small). */
export const ANCHOR_INSET = 28;
export const ZIG_STEP = 7;
export const ZIG_AMPLITUDE = 3.5;
export const ZIG_MIN_SEGMENTS = 4;
/** Same-column cards at least this far apart are joined through the gutter. */
export const GUTTER_MIN_GAP = 48;
/** Distance of the gutter line from the left edge of the column, and between parallel gutter lines. */
export const GUTTER_OFFSET = 12;
export const GUTTER_STEP = 6;
export const CORNER_RADIUS = 6;
/** Arcs leave / reach a container at these fractions of its width. */
export const ARC_FROM = 0.8;
export const ARC_TO = 0.92;
/** Height of an arc's control points above the frames: base + slope × horizontal distance + step per parallel. */
export const ARC_BASE = 80;
export const ARC_SLOPE = 0.08;
export const ARC_STEP = 24;
/** A cubic rises to at most 3/4 of its control height (plus the arrow gap), so this keeps every arc inside the layout's headroom. */
export const ARC_MAX = (ARC_HEADROOM - ARROW_GAP) / 0.75;
/** Room around the rectangles a relation joins that its path can reach: the highest arc, and a step sideways for every lane before it. */
const reachOf = (lane: number): number => ARC_MAX + lane * PARALLEL_GAP;
/** Length of a bracket's legs and radius of its corners. */
export const BRACKET_DROP = 12;
export const BRACKET_RADIUS = 6;
/** Ancestors examined when looking for a card's issue and topic. */
export const MAX_DEPTH = 8;

const num = (v: number): string => String(Math.round(v * 10) / 10);
const at = (x: number, y: number): string => `${num(x)},${num(y)}`;

/** Offset of the n-th parallel relation: 0, +1, −1, +2, −2, … gaps (earlier relations never move). */
export function spread(n: number): number {
  return Math.ceil(n / 2) * (n % 2 === 1 ? PARALLEL_GAP : -PARALLEL_GAP);
}

interface Endpoint {
  /** Rectangle of the card / issue / topic frame itself. */
  rect: Rect;
  /** Title strip of a container (undefined for cards). */
  header: Rect | undefined;
  pinned: boolean;
  /** Frame of the topic the endpoint is (in), when it is laid out. */
  frame: FrameRect | undefined;
  /** What an arc attaches to: the issue the endpoint is (in), else its topic frame. */
  over: IssueRect | FrameRect | undefined;
}

function locate(id: string, view: BoardView, layout: Layout): Endpoint | undefined {
  const card = layout.cards.get(id);
  const container = layout.issues.find((i) => i.id === id) ?? layout.frames.find((f) => f.id === id);
  const rect = card ?? container;
  if (!rect) return undefined;
  // nearest laid-out issue and topic frame among the endpoint and its ancestors
  let issue: IssueRect | undefined, frame: FrameRect | undefined;
  let cur = view.byId.get(id);
  for (let depth = 0; cur && depth < MAX_DEPTH; depth++) {
    const here = cur.id;
    issue ??= layout.issues.find((i) => i.id === here);
    frame ??= layout.frames.find((f) => f.id === here);
    cur = view.byId.get(cur.parentId);
  }
  return { rect, header: container?.header, pinned: card?.pinned === true, frame, over: issue ?? frame };
}

/** A container is attached at its title strip when the other end lies within it, else at its outline. */
function anchorRect(end: Endpoint, other: Endpoint): Rect {
  return end.header && intersects(end.rect, other.rect) ? end.header : end.rect;
}

function zigzag(p1: Point, p2: Point): string {
  const dx = p2.x - p1.x, dy = p2.y - p1.y;
  const length = Math.hypot(dx, dy);
  const segments = Math.max(ZIG_MIN_SEGMENTS, Math.round(length / ZIG_STEP));
  // unit normal; a zero-length line has none (and then needs none)
  const nx = length > 0 ? -dy / length : 0, ny = length > 0 ? dx / length : 0;
  let d = `M${at(p1.x, p1.y)}`;
  for (let k = 1; k < segments; k++) {
    const f = k / segments, amp = (k % 2 === 1 ? 1 : -1) * ZIG_AMPLITUDE;
    d += ` L${at(p1.x + dx * f + nx * amp, p1.y + dy * f + ny * amp)}`;
  }
  return `${d} L${at(p2.x, p2.y)}`;
}

type Geometry = Pick<EdgePath, 'd' | 'labelPoint'>;

/** Through the gutter left of a column: out of the source's left side, along the gutter, into the target's left side. */
function gutter(a: Rect, b: Rect, n: number): Geometry {
  const gx = a.x - GUTTER_OFFSET - n * GUTTER_STEP;
  const y1 = a.y + Math.min(ANCHOR_INSET, a.h / 2), y2 = b.y + Math.min(ANCHOR_INSET, b.h / 2);
  const r = CORNER_RADIUS, s = Math.sign(y2 - y1);
  const d = `M${at(a.x - START_GAP, y1)} L${at(gx + r, y1)} Q${at(gx, y1)} ${at(gx, y1 + s * r)}`
    + ` L${at(gx, y2 - s * r)} Q${at(gx, y2)} ${at(gx + r, y2)} L${at(b.x - ARROW_GAP, y2)}`;
  return { d, labelPoint: { x: gx, y: (y1 + y2) / 2 } };
}

/** Between the facing sides of two rectangles. */
function direct(a: Rect, b: Rect, linkType: LinkType, n: number): Geometry {
  const ca = centerOf(a), cb = centerOf(b);
  const horizontal = Math.abs(cb.x - ca.x) - (a.w + b.w) / 2 > Math.abs(cb.y - ca.y) - (a.h + b.h) / 2;
  // work in (main, cross) coordinates: main is the axis the connector travels along
  const [m, c, ms, cs] = horizontal ? (['x', 'y', 'w', 'h'] as const) : (['y', 'x', 'h', 'w'] as const);
  const point = (main: number, cross: number): Point => (horizontal ? { x: main, y: cross } : { x: cross, y: main });
  const s = cb[m] >= ca[m] ? 1 : -1;
  const m1 = ca[m] + s * (a[ms] / 2 + START_GAP), m2 = cb[m] - s * (b[ms] / 2 + ARROW_GAP);
  const lo = Math.max(a[c], b[c]), overlap = Math.min(a[c] + a[cs], b[c] + b[cs]) - lo;
  const level = overlap > MIN_OVERLAP;
  const level0 = lo + Math.min(ANCHOR_INSET, overlap / 2) + spread(n);
  const p1 = point(m1, level ? level0 : ca[c] + spread(n)), p2 = point(m2, level ? level0 : cb[c] + spread(n));
  const labelPoint = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
  if (linkType === 'opposes') return { d: zigzag(p1, p2), labelPoint };
  const mid = (m1 + m2) / 2;
  const k1 = point(mid, p1[c]), k2 = point(mid, p2[c]);
  return { d: `M${at(p1.x, p1.y)} C${at(k1.x, k1.y)} ${at(k2.x, k2.y)} ${at(p2.x, p2.y)}`, labelPoint };
}

/** Over the frames, from the source's issue (or topic) to the target's. */
function arc(ra: Rect, rb: Rect, frameA: Rect, frameB: Rect, n: number): Geometry {
  const x1 = ra.x + ra.w * ARC_FROM - n * PARALLEL_GAP, x2 = rb.x + rb.w * ARC_TO - n * PARALLEL_GAP;
  const lift = Math.min(ARC_MAX, ARC_BASE + Math.abs(x2 - x1) * ARC_SLOPE + n * ARC_STEP);
  const y1 = frameA.y, y2 = frameB.y - ARROW_GAP, c1 = frameA.y - lift, c2 = frameB.y - lift;
  return {
    d: `M${at(x1, y1)} C${at(x1, c1)} ${at(x2, c2)} ${at(x2, y2)}`,
    labelPoint: { x: (x1 + x2) / 2, y: (y1 + 3 * c1 + 3 * c2 + y2) / 8 },
  };
}

/** The path of a relation that was not made because it is far from the area asked for: nothing to draw. */
const NOT_DRAWN: Geometry['d'] = '';

/** What `routeEdges` can be told to save work on a big board. */
export interface RouteOptions {
  /** World area in view. A relation that cannot reach it (see `reachOf`) gets no path (`d` is ''), unless it is in `keep`. */
  reach?: Rect;
  /** Only relations between topics get a path (zoomed far out nothing else is visible); the others are given none. */
  arcsOnly?: boolean;
  /** Relations that get their path whatever `reach` says (the one whose details are open). */
  keep?: ReadonlySet<string>;
  /** Paths made before, by relation id: one is reused while the rectangles it joins stand where they stood. Updated by the call. */
  memo?: Map<string, RouteMemo>;
}
export interface RouteMemo {
  key: string;
  geometry: Geometry;
}

const boxKey = (r: Rect): number[] => [r.x, r.y, r.w, r.h];

/** One path per visible relation whose two ends are laid out, in the order of `view.links`. */
export function routeEdges(view: BoardView, layout: Layout, { reach, arcsOnly = false, keep, memo }: RouteOptions = {}): EdgePath[] {
  /** How many relations used the lane between these two ids before (0 for the first). */
  const lanes = (): ((pair: string[]) => number) => {
    const seen = new Map<string, number>();
    return (pair) => {
      const key = JSON.stringify(pair);
      const n = seen.get(key) ?? 0;
      seen.set(key, n + 1);
      return n;
    };
  };
  const arcLane = lanes(), directLane = lanes();
  const out: EdgePath[] = [];
  const used = new Set<string>();
  for (const link of view.links) {
    const { id, from, to, linkType } = link;
    const a = locate(from, view, layout), b = locate(to, view, layout);
    if (!a || !b || linkType === '' || from === to) continue;
    used.add(id);
    // what the path is made from: the rectangles it joins, its lane, and the way it is drawn
    let joined: Rect[], lane: number, make: () => Geometry;
    const crossTopic = a.frame !== undefined && b.frame !== undefined && a.frame !== b.frame && !a.pinned && !b.pinned;
    if (crossTopic) {
      const ra = a.over as IssueRect | FrameRect, rb = b.over as IssueRect | FrameRect;
      const n = arcLane([ra.id, rb.id]);
      joined = [ra, rb, a.frame as Rect, b.frame as Rect];
      lane = n;
      make = () => arc(ra, rb, a.frame as Rect, b.frame as Rect, n);
    } else {
      const n = directLane([from, to].sort());
      const ra = anchorRect(a, b), rb = anchorRect(b, a);
      const apart = Math.max(ra.y, rb.y) - Math.min(bottom(ra), bottom(rb));
      const alongGutter = ra.x === rb.x && apart >= GUTTER_MIN_GAP;
      joined = [ra, rb];
      lane = n;
      make = () => (alongGutter ? gutter(ra, rb, n) : direct(ra, rb, linkType, n));
    }
    // an arc joins four rectangles and a direct line two, so the rectangles tell the two ways of drawing apart
    const key = JSON.stringify([linkType, lane, joined.map(boxKey)]);
    let geometry = memo?.get(id)?.key === key ? (memo.get(id) as RouteMemo).geometry : undefined;
    if (!geometry) {
      const area = unionRects(joined) as Rect;
      const room = reachOf(lane);
      const near = (!arcsOnly || crossTopic) && (reach === undefined || keep?.has(id) === true || intersects({ x: area.x - room, y: area.y - room, w: area.w + 2 * room, h: area.h + 2 * room }, reach));
      geometry = near ? make() : { d: NOT_DRAWN, labelPoint: centerOf(area) };
      if (near) memo?.set(id, { key, geometry });
      else memo?.delete(id);
    }
    out.push({ id, linkType, from, to, ...geometry, crossTopic });
  }
  if (memo) for (const id of memo.keys()) if (!used.has(id)) memo.delete(id);
  return out;
}

/** Bracket above each option group: a line over the options with a leg down to each. */
export function xorBrackets(layout: Layout): BracketPath[] {
  const out: BracketPath[] = [];
  for (const issue of layout.issues) {
    if (!issue.bracket) continue;
    const { mode, y, xs } = issue.bracket;
    const first = xs[0] as number, last = xs.at(-1) as number, r = BRACKET_RADIUS, end = y + BRACKET_DROP;
    const outline = `M${at(first, end)} V${num(y + r)} Q${at(first, y)} ${at(first + r, y)} H${num(last - r)} Q${at(last, y)} ${at(last, y + r)} V${num(end)}`;
    const legs = xs.slice(1, -1).map((x) => ` M${at(x, y)} V${num(end)}`).join('');
    out.push({ issueId: issue.id, mode, d: outline + legs, marks: xs.map((x) => ({ x, y: end })), labelPoint: { x: (first + last) / 2, y } });
  }
  return out;
}
