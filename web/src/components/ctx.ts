import { useNow, useStoreState, type Clock } from '../hooks.js';
import { buildModel, type BoardModel } from '../model.js';
import type { Theme } from '../prefs.js';
import type { ViewName } from '../route.js';
import type { Store } from '../store.js';
import type { Lang } from '../i18n/lang.js';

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

export type DialogName = 'share' | 'help' | 'name' | '';

/** What the shell offers the views and panels beyond the store: navigation, clipboard, page-level UI state. */
export interface Ui {
  /** The page's language and how to change it; absent where the host offers no choice. */
  language?: { current: Lang; choose(next: Lang): void } | undefined;
  view: ViewName;
  setView(view: ViewName): void;
  theme: Theme;
  cycleTheme(): void;
  dialog: DialogName;
  openDialog(name: DialogName): void;
  timelineOpen: boolean;
  toggleTimeline(): void;
  /** Selects a card and brings it into view (in the focus view: shows its issue). */
  jump(id: string): void;
  copyMarkdown(): void;
  /** The meeting link (without a view). */
  link: string;
  copyLink(): void;
  /** Goes to another hash route (e.g. the re-issued link). */
  navigate(hash: string): void;
  rename(name: string): void;
}

export interface ViewProps {
  ctx: Ctx;
  ui: Ui;
}

/** Props of the map canvas view (`components/map/MapView.tsx` exports `MapView`). */
export interface MapViewProps {
  ctx: Ctx;
}
