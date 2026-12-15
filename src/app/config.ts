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
  /**
   * How long a claimed tick is assumed to be running. A redelivered tick message is
   * only acted on after this long. Must be at least the tick worker's timeout and
   * shorter than the queue's redelivery (visibility) timeout.
   */
  tickLeaseSeconds: number;
  /** Consecutive summarizer failures after which the pending transcript batch is skipped. */
  maxSummarizeFailures: number;
  /** Most transcript characters handed to one summarizer call. */
  maxCharsPerSummarize: number;
}

export function defaultConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    publicBaseUrl: 'http://localhost:8787',
    apiBaseUrl: '',
    adminKey: '',
    pollIntervalSeconds: 15,
    summarize: { minChars: 400, maxWaitSeconds: 45 },
    lifecycle: { maxDurationSeconds: 14400, idleTimeoutSeconds: 1800, settleSeconds: 60, endGraceSeconds: 900 },
    recentlyEndedWindowSeconds: 1800,
    contextSegments: 3,
    tickLeaseSeconds: 150,
    maxSummarizeFailures: 3,
    maxCharsPerSummarize: 12000,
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
/** Most summarizer calls of the final pass of a meeting (it ends with what is left unsummarized). */
export const MAX_FINAL_SUMMARIZE_CALLS = 5;
/** How many blocks one sweep asks Notion for. */
export const SWEEP_LIMIT = 20;
/** Config-store key of the Notion webhook verification token. */
export const VERIFICATION_TOKEN_KEY = 'notion.verificationToken';
