/**
 * Minimap model (pure): the whole board scaled into a small box, with the current viewport as a rectangle.
 */
import type { Layout, Point, Rect, Size } from './layout.js';
import { visibleRect, type Viewport } from './viewport.js';

/** World units kept around the board inside the minimap. */
export const MINIMAP_PAD = 40;

export interface MinimapModel {
  /** Minimap px per world unit. */
  scale: number;
  /** World point shown at the minimap's top-left corner. */
  origin: Point;
  /** Topic frames, in minimap px. */
  frames: Rect[];
  /** The part of the world on screen, in minimap px (may extend beyond the minimap). */
  viewport: Rect;
}

/** The padded board is scaled to fit `mapSize` and centred in it. */
export function minimapModel(layout: Layout, vp: Viewport, viewportSize: Size, mapSize: Size): MinimapModel {
  const b = layout.bounds;
  const w = b.w + 2 * MINIMAP_PAD, h = b.h + 2 * MINIMAP_PAD;
  const scale = Math.min(mapSize.w / w, mapSize.h / h);
  const origin = { x: b.x - MINIMAP_PAD - (mapSize.w / scale - w) / 2, y: b.y - MINIMAP_PAD - (mapSize.h / scale - h) / 2 };
  const project = (r: Rect): Rect => ({ x: (r.x - origin.x) * scale, y: (r.y - origin.y) * scale, w: r.w * scale, h: r.h * scale });
  return { scale, origin, frames: layout.frames.map(project), viewport: project(visibleRect(vp, viewportSize)) };
}

/** World point under a minimap point (to centre the view where the user clicked or dragged). */
export function minimapPointToWorld(model: Pick<MinimapModel, 'scale' | 'origin'>, p: Point): Point {
  return { x: model.origin.x + p.x / model.scale, y: model.origin.y + p.y / model.scale };
}
