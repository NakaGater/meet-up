/**
 * Settings model + defaults. Notion's DOM is undocumented, so every selector is user-configurable.
 * The defaults below are BEST GUESSES and are NOT verified against the real Notion app.
 */
export interface Selectors {
  /** Meeting-notes block root. '' = treat the whole page as the root. */
  root: string;
  /** Element that exists inside the root only while recording is in progress. */
  recording: string;
  /** One element per transcript line, inside the root. */
  line: string;
  /** Meeting title inside the root. '' (or no match) = use the tab title. */
  title: string;
}

export interface Settings {
  /** Origin of the board deployment (the site URL; no path). */
  apiBase: string;
  /** Revocable push token (SEC-4). The admin key is never stored in the extension. */
  pushToken: string;
  selectors: Selectors;
}

export const DEFAULT_SELECTORS: Selectors = {
  root: '.notion-transcription-block, .notion-meeting_notes-block, .notion-meeting-notes-block',
  recording: '[aria-label*="Stop" i], [aria-label*="停止"], [data-recording="true"]',
  line: '.notion-text-block',
  title: '[placeholder*="meeting" i], [placeholder*="ミーティング"]',
};

/** Recording indicator must be absent this long before the meeting is ended (tolerates pause / re-render). */
export const END_GRACE_MS = 60_000;

const str = (value: unknown, fallback: string): string => (typeof value === 'string' ? value.trim() : fallback);

/** Tolerant merge of whatever is in storage with the defaults. Never throws. */
export function normalizeSettings(raw: unknown): Settings {
  const r = Object(raw) as Record<string, unknown>;
  const s = Object(r.selectors) as Record<string, unknown>;
  return {
    apiBase: str(r.apiBase, '').replace(/\/+$/, ''),
    pushToken: str(r.pushToken, ''),
    selectors: {
      root: str(s.root, DEFAULT_SELECTORS.root),
      recording: str(s.recording, '') || DEFAULT_SELECTORS.recording,
      line: str(s.line, '') || DEFAULT_SELECTORS.line,
      title: str(s.title, DEFAULT_SELECTORS.title),
    },
  };
}

/** Hosts a plain-http board may live on (the local dev server). Everything else must be https. */
const LOOPBACK = new Set(['localhost', '127.0.0.1']);

/**
 * The origin the push token may be sent to: `https://host[:port]`, or `http://` on
 * localhost / 127.0.0.1. '' when `apiBase` is not such a URL (the token would travel in
 * clear text, or the value is not a URL at all).
 */
export function apiOrigin(apiBase: string): string {
  if (!URL.canParse(apiBase)) return '';
  const url = new URL(apiBase);
  const safe = url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname));
  return safe ? url.origin : '';
}

/** Host-permission match pattern for the API origin (ports are not allowed in match patterns). '' if not an acceptable origin. */
export function originPattern(apiBase: string): string {
  const origin = apiOrigin(apiBase);
  if (origin === '') return '';
  const url = new URL(origin);
  return `${url.protocol}//${url.hostname}/*`;
}

/**
 * Storage layout (third audit, X1). The push token lives under its own key, apart from the settings a
 * page may know: the content script never reads storage (the background closes `chrome.storage.local`
 * to untrusted contexts) and is handed `PageSettings` only.
 */
export const SETTINGS_KEY = 'settings';
export const TOKEN_KEY = 'pushToken';
export const STORAGE_KEYS = [SETTINGS_KEY, TOKEN_KEY];

/** What the options page stores for `settings`: the token under TOKEN_KEY, everything else under SETTINGS_KEY. */
export function toStorage(settings: Settings): Record<string, unknown> {
  const { pushToken, ...rest } = settings;
  return { [SETTINGS_KEY]: rest, [TOKEN_KEY]: pushToken };
}

/**
 * The settings as stored by `toStorage`. A token still stored inside the settings object (before the
 * third audit) is understood as long as no separate one exists; saving the options moves it.
 */
export function fromStorage(stored: unknown): Settings {
  const { [SETTINGS_KEY]: settings, [TOKEN_KEY]: token } = Object(stored) as Record<string, unknown>;
  return normalizeSettings(typeof token === 'string' ? { ...Object(settings), pushToken: token } : settings);
}

/** The part of the settings the content script gets: nothing secret. */
export interface PageSettings {
  selectors: Selectors;
  /** Origin of the configured board ('' when none is configured or it is not an acceptable one). */
  boardOrigin: string;
}

export function pageSettings(settings: Settings): PageSettings {
  return { selectors: settings.selectors, boardOrigin: apiOrigin(settings.apiBase) };
}

/** Tolerant reading of what the background answered. Never throws. */
export function normalizePageSettings(raw: unknown): PageSettings {
  const r = Object(raw) as Record<string, unknown>;
  return { selectors: normalizeSettings({ selectors: r.selectors }).selectors, boardOrigin: str(r.boardOrigin, '') };
}

/** The sites the content script runs on (the manifest's `matches`). */
const NOTION_HOST = /(^|\.)notion\.(so|com)$/;

/** Whether `url` is an https page of Notion. */
export function isNotionUrl(url: unknown): boolean {
  if (typeof url !== 'string' || !URL.canParse(url)) return false;
  const { protocol, hostname } = new URL(url);
  return protocol === 'https:' && NOTION_HOST.test(hostname);
}

/**
 * Third audit, X2: the board link as it may be shown and opened. The server's answer is not trusted
 * with it: only a URL on the configured board origin (https, or http on localhost) is a link;
 * anything else (`javascript:`, another site, not a URL) is ''.
 */
export function boardLink(url: unknown, boardOrigin: string): string {
  if (typeof url !== 'string' || boardOrigin === '') return '';
  return apiOrigin(url) === boardOrigin ? url : '';
}
