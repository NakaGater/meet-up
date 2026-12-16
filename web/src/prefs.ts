/**
 * Per-device preferences in localStorage. Nothing secret is stored: the meeting key never leaves the URL.
 * Storage may be unavailable (private mode, quota): reads fall back to defaults and writes are dropped.
 */
import { VIEWS, type ViewName } from './route.js';

export type Theme = 'system' | 'light' | 'dark';
export const THEMES: readonly Theme[] = ['system', 'light', 'dark'];

/** The colour scheme to apply: the chosen one, or the system's when the choice is left to it. */
export function resolveTheme(theme: Theme, systemDark: boolean): 'light' | 'dark' {
  if (theme !== 'system') return theme;
  return systemDark ? 'dark' : 'light';
}

/** system → light → dark → system … */
export function nextTheme(theme: Theme): Theme {
  return THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length] as Theme;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const MAX_NAME = 40;
/** Dismissed nudges kept per meeting (oldest dropped). */
export const MAX_DISMISSED = 200;

export interface Prefs {
  name(): string;
  setName(name: string): void;
  view(): ViewName | undefined;
  setView(view: ViewName): void;
  theme(): Theme;
  setTheme(theme: Theme): void;
  timelineOpen(): boolean;
  setTimelineOpen(open: boolean): void;
  dismissed(): string[];
  dismiss(nudgeId: string): string[];
}

/** Display names are short single-line text. */
export function cleanName(input: string): string {
  return input.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
}

export function createPrefs(storage: StorageLike, meetingId: string): Prefs {
  const read = (key: string): string => {
    try {
      return storage.getItem(key) ?? '';
    } catch {
      return '';
    }
  };
  const write = (key: string, value: string): void => {
    try {
      storage.setItem(key, value);
    } catch {
      // Storage unavailable: the preference lasts for this page only.
    }
  };
  const dismissedKey = `meetup.dismissed.${meetingId}`;
  const dismissed = (): string[] => {
    try {
      const list: unknown = JSON.parse(read(dismissedKey));
      return Array.isArray(list) ? list.filter((entry): entry is string => typeof entry === 'string') : [];
    } catch {
      return [];
    }
  };
  return {
    name: () => cleanName(read('meetup.name')),
    setName: (name) => write('meetup.name', cleanName(name)),
    view: () => VIEWS.find((view) => view === read('meetup.view')),
    setView: (view) => write('meetup.view', view),
    theme: () => THEMES.find((theme) => theme === read('meetup.theme')) ?? 'system',
    setTheme: (theme) => write('meetup.theme', theme),
    timelineOpen: () => read('meetup.timeline') === 'true',
    setTimelineOpen: (open) => write('meetup.timeline', String(open)),
    dismissed,
    dismiss(nudgeId) {
      const next = [...dismissed().filter((id) => id !== nudgeId), nudgeId].slice(-MAX_DISMISSED);
      write(dismissedKey, JSON.stringify(next));
      return next;
    },
  };
}
