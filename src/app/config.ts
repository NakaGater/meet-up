import type { LifecyclePolicy, SummarizePolicy } from '../core/transcript.js';

export interface AppConfig {
  /** Base URL of the web board (no trailing slash); board links are built from it. */
  publicBaseUrl: string;
  /** Base URL of the HTTP API when it differs from `publicBaseUrl` ('' = same). */
  apiBaseUrl: string;
  /** Bearer key for the admin endpoints. '' disables them. */
  adminKey: string;
  pollIntervalSeconds: number;
  summarize: SummarizePolicy;
  lifecycle: LifecyclePolicy;
  /** A meeting that ended at most this long ago is still picked up (final summary). */
  recentlyEndedWindowSeconds: number;
  /** How many already-summarized segments are handed to the summarizer as context. */
  contextSegments: number;
}

export function defaultConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    publicBaseUrl: 'http://localhost:8787',
    apiBaseUrl: '',
    adminKey: '',
    pollIntervalSeconds: 15,
    summarize: { minChars: 400, maxWaitSeconds: 45 },
    lifecycle: { maxDurationSeconds: 14400, idleTimeoutSeconds: 1800 },
    recentlyEndedWindowSeconds: 1800,
    contextSegments: 3,
    ...overrides,
  };
}

/* Limits for untrusted input. */
/** Largest accepted HTTP request body, in bytes. */
export const MAX_BODY_BYTES = 256 * 1024;
/** Most transcript segments accepted by one ingest request. */
export const MAX_SEGMENTS_PER_INGEST = 200;
export const MAX_SEGMENT_TEXT = 4000;
export const MAX_SPEAKER = 100;
export const MAX_SOURCE_ID = 200;
export const MAX_TITLE = 200;
/** Optimistic-lock attempts before a write gives up with `busy`. */
export const MAX_COMMIT_ATTEMPTS = 5;
/** How many blocks one sweep asks Notion for. */
export const SWEEP_LIMIT = 20;
/** Config-store key of the Notion webhook verification token. */
export const VERIFICATION_TOKEN_KEY = 'notion.verificationToken';
