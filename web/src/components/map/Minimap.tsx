/** The whole board in a small box with the visible part marked; click or drag to move the view there. */
import type { JSX } from 'preact';
import { useRef } from 'preact/hooks';
import type { BoardItem } from '../../../../src/core/types.js';
import type { BoardView } from '../../../../src/core/view.js';
import type { Layout, Point, Size } from '../../map/layout.js';
import { minimapModel, minimapPointToWorld } from '../../map/minimap.js';
import { visibleRect, type Viewport } from '../../map/viewport.js';
import { C } from './cls.js';
import type { MapEnv } from './env.js';
import { t } from '../../i18n/lang.js';

/** Drawing area of the minimap (CSS px). */
export const MINI: Size = { w: 196, h: 100 };

export interface MinimapProps {
  view: BoardView;
  layout: Layout;
  vp: Viewport;
  size: Size;
  env: MapEnv;
  /** Asked to centre the view on a world point. */
  onNavigate: (world: Point) => void;
}

export function Minimap({ view, layout, vp, size, env, onNavigate }: MinimapProps): JSX.Element {
  const dragging = useRef(false);
  const model = minimapModel(layout, vp, size, MINI);
  const seen = visibleRect(vp, size);
  const go = (event: PointerEvent): void => {
    const origin = env.origin(event.currentTarget as Element);
    onNavigate(minimapPointToWorld(model, { x: event.clientX - origin.x, y: event.clientY - origin.y }));
  };
  return (
    <div class={C.mini} role="group" aria-label={t().map.minimap} title={t().map.minimapTitle}>
      <svg
        width={MINI.w}
        height={MINI.h}
        viewBox={`${model.origin.x} ${model.origin.y} ${MINI.w / model.scale} ${MINI.h / model.scale}`}
        aria-hidden="true"
        onPointerDown={(event) => {
          dragging.current = true;
          env.capture(event.currentTarget, event.pointerId);
          go(event);
        }}
        onPointerMove={(event) => dragging.current && go(event)}
        onPointerUp={() => (dragging.current = false)}
        onPointerCancel={() => (dragging.current = false)}
      >
        {layout.frames.map((frame) => (
          <rect data-part="topic" data-status={view.byId.get(frame.id)?.status} x={frame.x} y={frame.y} width={frame.w} height={frame.h} rx="18" />
        ))}
        {[...layout.cards].map(([id, rect]) => (
          <rect data-part="card" data-kind={(view.byId.get(id) as BoardItem).kind} x={rect.x} y={rect.y} width={rect.w} height={rect.h} rx="10" />
        ))}
        <rect data-part="view" x={seen.x} y={seen.y} width={seen.w} height={seen.h} rx="14" />
      </svg>
    </div>
  );
}
