/** The other participants on the canvas: what each has selected (outline + name) and where their pointer is. */
import { Fragment, type JSX } from 'preact';
import type { Layout } from '../../map/layout.js';
import { hueOf } from '../../model.js';
import { useStoreState } from '../../hooks.js';
import type { Peer, PresenceStore } from '../../presence.js';
import { rectOf } from './camera.js';
import { C } from './cls.js';
import { boxStyle } from './Frames.js';
import { t } from '../../i18n/lang.js';

export interface PresenceProps {
  peers: readonly Peer[];
  layout: Layout;
  /** Zoom of the canvas: cursors keep their size on screen. */
  k: number;
}

export function Presence({ peers, layout, k }: PresenceProps): JSX.Element {
  return (
    <div class={C.presence} aria-hidden="true">
      {peers.map((peer) => {
        const rect = rectOf(layout, peer.selection);
        const hue = hueOf(peer.name);
        return (
          <Fragment key={peer.peer}>
            {rect && (
              <div class={C.peer} style={{ ...boxStyle(rect), '--h': hue }}>
                <span>{t().map.selecting(peer.name)}</span>
              </div>
            )}
            {peer.cursor && (
              <div class={C.cursor} style={{ transform: `translate(${peer.cursor.x}px,${peer.cursor.y}px) scale(${1 / k})`, '--h': hue }}>
                <svg class={C.icon} viewBox="0 0 16 16">
                  <path d="M2 1.5l11.5 5.2-5 1.6-1.7 5z" />
                </svg>
                <span>{peer.name}</span>
              </div>
            )}
          </Fragment>
        );
      })}
    </div>
  );
}

/** `Presence`, subscribed to the presence store: only this layer re-renders when someone moves. */
export function LivePresence({ store, layout, k }: { store: PresenceStore; layout: Layout; k: number }): JSX.Element {
  return <Presence peers={useStoreState(store)} layout={layout} k={k} />;
}
