import type { Logger } from '../core/ports.js';
import type { LifecyclePolicy, SummarizePolicy } from '../core/transcript.js';

export interface AppConfig {
  /** Base URL of the web board (no trailing slash); board links are built from it. */
  publicBaseUrl: string;
  /** Base URL of the HTTP API when it differs from `publicBaseUrl` ('' = same). */
  apiBaseUrl: string;
  /** Bearer key for the admin endpoints. '' disables them; otherwise at least MIN_ADMIN_KEY_LENGTH characters. */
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
  /**
   * The sweep sends a live meeting's tick message again once its tick chain has been
   * silent for `pollIntervalSeconds` plus this long (its pending message is taken for
   * lost). Should exceed the tick worker's timeout.
   */
  chainStaleSeconds: number;
  /** Most transcript segment rows stored per meeting (SEC-1); further transcript is refused / ignored. */
  maxSegmentsPerMeeting: number;
  /** Transcript characters stored per meeting after which further transcript is refused / ignored (SEC-1). */
  maxTranscriptChars: number;
  /** Most authenticated WebSocket connections per meeting (SEC-1); further ones get `auth_failed: full`. */
  maxConnectionsPerMeeting: number;
  /** Most summarizer (LLM) calls per meeting (SEC-1); afterwards the AI stops and the snapshot says `aiPaused: 'budget'`. */
  maxLlmCallsPerMeeting: number;
  /** Whether cursor / selection presence is relayed between the participants of a meeting. */
  presenceEnabled: boolean;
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
    chainStaleSeconds: 300,
    maxSegmentsPerMeeting: 20000,
    maxTranscriptChars: 2_000_000,
    maxConnectionsPerMeeting: 50,
    maxLlmCallsPerMeeting: 600,
    presenceEnabled: true,
    ...overrides,
  };
}

/**
 * Deploy-time tuning: environment variable -> accepted range (whole numbers, both ends included).
 * A poll interval cannot exceed the longest delay of the tick queue (SQS: 900 s).
 */
export const TUNING_LIMITS = {
  POLL_INTERVAL_SECONDS: { min: 5, max: 900 },
  SUMMARIZE_MIN_CHARS: { min: 1, max: 3600 },
  SUMMARIZE_MAX_WAIT_SECONDS: { min: 1, max: 3600 },
} as const;

export type TuningVariable = keyof typeof TUNING_LIMITS;

/**
 * The pacing settings that can be tuned per deployment without a code change, read from
 * `POLL_INTERVAL_SECONDS`, `SUMMARIZE_MIN_CHARS` and `SUMMARIZE_MAX_WAIT_SECONDS`.
 * A variable that is unset or empty means the default. A value that is not a whole number
 * within `TUNING_LIMITS` is ignored with a warning: a typo must not take the service down
 * (or make it poll every millisecond).
 */
export function tuningFromEnv(
  env: Partial<Record<TuningVariable, string>>,
  log: Pick<Logger, 'warn'>,
): Pick<AppConfig, 'pollIntervalSeconds' | 'summarize'> {
  const defaults = defaultConfig();
  const read = (name: TuningVariable, fallback: number): number => {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    const { min, max } = TUNING_LIMITS[name];
    if (Number.isInteger(value) && value >= min && value <= max) return value;
    // Stryker disable next-line StringLiteral: log text
    log.warn('invalid setting ignored, using the default', { name, value: raw, min, max, default: fallback });
    return fallback;
  };
  return {
    pollIntervalSeconds: read('POLL_INTERVAL_SECONDS', defaults.pollIntervalSeconds),
    summarize: {
      minChars: read('SUMMARIZE_MIN_CHARS', defaults.summarize.minChars),
      maxWaitSeconds: read('SUMMARIZE_MAX_WAIT_SECONDS', defaults.summarize.maxWaitSeconds),
    },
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
/** Config-store key holding the ISO time until which a webhook handshake is accepted (SEC-5). */
export const HANDSHAKE_ARMED_KEY = 'notion.handshakeArmedUntil';
/** How long `webhook-arm` keeps the handshake window open. */
export const HANDSHAKE_WINDOW_SECONDS = 600;
/** Webhook events are deduplicated for, and ignored when older than, this long (SEC-5). */
export const WEBHOOK_REPLAY_SECONDS = 48 * 3600;
/** Config-store key prefixes: seen webhook event ids, push tokens, push-token usage. */
export const WEBHOOK_SEEN_PREFIX = 'whk:';
export const PUSH_TOKEN_PREFIX = 'push:';
export const PUSH_USAGE_PREFIX = 'pushuse:';
/** A non-empty admin key shorter than this is refused at startup (SEC-4). */
export const MIN_ADMIN_KEY_LENGTH = 32;
/** Meetings one push token may create per UTC day (SEC-4). */
export const MAX_MEETINGS_PER_TOKEN_PER_DAY = 20;
/** Most push tokens that can exist at once. */
export const MAX_PUSH_TOKENS = 50;
export const MAX_TOKEN_LABEL = 100;
/** Replay events per page of `GET /api/meetings/{id}/events`. */
export const EVENTS_PAGE_SIZE = 200;
/** Transcript segments per page of `GET /api/meetings/{id}/transcript`: the default and the most a client can ask for. */
export const TRANSCRIPT_PAGE_SIZE = 500;
export const TRANSCRIPT_MAX_PAGE_SIZE = 1000;
/**
 * A transcript page is cut once its segments hold this many characters of text (the segment that
 * crosses the line is still included), so that a response stays far below Lambda's 6 MB limit
 * whatever the segments look like: at most 504,000 characters, each at most 6 bytes of JSON.
 */
export const TRANSCRIPT_PAGE_CHARS = 500_000;
/** Config-store key prefix: source keys of deleted meetings that detection must not pick up again. */
export const DELETED_SOURCE_PREFIX = 'deleted-source:';
/** Notion callout block ids remembered per meeting. */
export const MAX_CALLOUT_BLOCKS = 10;
/** Ids we hand out (meetings, push tokens) and therefore the only ones ever looked up. */
export const ID_FORMAT = /^[A-Za-z0-9_-]{1,64}$/;

/* WebSocket protocol limits. */
/** Larger WebSocket messages are dropped without any work (SEC-6). */
export const MAX_WS_MESSAGE_BYTES = 1024;
/** Larger presence messages are dropped. */
export const MAX_PRESENCE_BYTES = 512;
/** An unauthenticated connection is closed once it has sent more messages than this. */
export const MAX_UNAUTHENTICATED_MESSAGES = 3;
/** Longest display name of a participant. */
export const MAX_NAME = 40;
/** Presence of one connection is relayed at most once per this many milliseconds. */
export const PRESENCE_MIN_INTERVAL_MS = 200;
/** Connections whose last presence relay is remembered per process (see `RelayLimiter`). */
export const PRESENCE_TRACKED_CONNECTIONS = 10_000;
/** Shown instead of a human display name that reads as "AI" (the AI's authorship cannot be spoofed). */
export const RESERVED_NAME_REPLACEMENT = 'AI（参加者）';
