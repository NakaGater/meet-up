import { useNow, useStoreState, type Clock } from '../hooks.js';
import { buildModel, type BoardModel } from '../model.js';
import type { Store } from '../store.js';

/** What every board component needs: the store (to act), the model (to read) and the clock (for timers). */
export interface Ctx {
  store: Store;
  model: BoardModel;
  clock: Clock;
}

/** How often time-based hints (over time, unanswered concern …) are re-derived. */
export const HINT_TICK_MS = 15000;

/** Subscribes the calling component to the store and derives the model; undefined until the board has loaded. */
export function useCtx(store: Store, clock: Clock): Ctx | undefined {
  const state = useStoreState(store);
  const now = useNow(clock, HINT_TICK_MS);
  const model = buildModel(state, now);
  return model && { store, model, clock };
}

/** Props of the map canvas view (`components/map/MapView.tsx` exports `MapView`). */
export interface MapViewProps {
  ctx: Ctx;
}
