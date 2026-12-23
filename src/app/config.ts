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
  /** How many characters of already summarized transcript (its tail) the summarizer gets as context. */
  contextChars: number;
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
  /**
   * Most human ops committed per meeting and second (second audit, N2); further ones are refused with
   * `rate_limited` (429) until the 1-second window is over. It also bounds how hard people can compete
   * with the AI for the meeting record, which is what the tick's retry budget is derived from.
   */
  maxOpsPerSecond: number;
  /** Most replay events stored per meeting (second audit, N6); afterwards the snapshot says `historyTruncated`. */
  maxEventsPerMeeting: number;
  /**
   * Third audit: about how many rows of a deleted meeting one call removes (a request has 15 s, a full
   * meeting some 25,000 rows). The meeting is gone for everyone at once; what is left is removed by the
   * sweep, this many rows per meeting and run.
   */
  deleteRowsPerCall: number;
  /**
   * Slack huddles as a meeting source: on only when all three of these are set; otherwise (the default) the
   * events route answers 404 and nothing of Slack is ever read.
   * The signing secret of the Slack app: every request of the Events API must be signed with it.
   */
  slackSigningSecret: string;
  /** The one Slack workspace (`team_id`) whose events are acted on (there is no "any workspace"). */
  slackTeamId: string;
  /** The one Slack app (`api_app_id`) whose events are acted on. */
  slackAppId: string;
  /**
   * Fourth audit, S7: most live boards of Slack huddles in the whole deployment, and in one channel. A
   * huddle beyond either gets no board (a log line, no call to Slack) until one of the others ended.
   * The check is made right before the board is created, without a lock: deliveries that arrive at the
   * very same moment can overshoot it by the few that the http function handles at once.
   */
  maxLiveHuddles: number;
  maxLiveHuddlesPerChannel: number;
  /**
   * Notion meetings: whether the results of a meeting (final summary, decisions, open issues, actions) are
   * written into the meeting's Notion page when it ends, and again when its board is changed afterwards.
   * On by default; off, nothing but the board link is ever written to a page.
   */
  notionResultsEnabled: boolean;
  /**
   * Notion meetings: whether the board link is followed by an embed block that shows the board inside the
   * page. Off by default: the board answers inside a frame of Notion only where the site is deployed to
   * allow exactly that (infra: `notionEmbed`), and the two are switched together.
   */
  notionEmbedEnabled: boolean;
  /**
   * The Notion workspace (`workspace_id`, a dashed lower-case UUID) of the default org, i.e. of the
   * deployment's own token ('' = not named). Its meetings are the default org's (found through the
   * integration's own webhook and sweep): it cannot be connected through the public connection as well,
   * and an event about it at the connection's webhook URL is nobody's (see `App.handleWebhook`).
   */
  notionWorkspaceId: string;
  /**
   * Most live boards one org other than the default one may have at once: a meeting detected beyond it
   * gets no board (a log line, no call to Notion) until one of the org's others ended. Counted per org,
   * so one org at its cap never keeps another from getting a board. Checked right before the board is
   * created, without a lock (see `maxLiveHuddles`).
   */
  maxLiveMeetingsPerOrg: number;
  /**
   * The operator's pool for the free plan: most hours of metered AI time (core/plans.ts) of all accounts
   * on the free plan together per calendar month; 0 (the default) = no cap. Once the month's total reaches
   * it, the AI stops for every account on the free plan exactly as at an account's own limit, and one
   * error line is logged per month. A paid plan neither counts toward it nor is stopped by it; the default
   * org is not metered and not stopped.
   */
  monthlyAiHoursCap: number;
  /**
   * The brake on new accounts: most people who may make an account per day (of USAGE_TIME_ZONE; a person
   * counts once a day, however many accounts they make and delete); 0 (the default) = no brake. Whoever
   * would be one more is not signed in (the failure page says that new registrations are paused); people
   * who have an account, and people who join one with an invitation, are never stopped. One error line is logged per day it is reached.
   */
  maxSignupsPerDay: number;
  /**
   * Most live boards the accounts on a pooled plan (the free one) may have together: beyond it a meeting
   * of such an account gets no board until another of them ended (as with `maxLiveMeetingsPerOrg`, and
   * checked the same way). Like `monthlyAiHoursCap` it is the free plan's pool: an account that pays
   * neither counts toward it nor is refused by it, and the default org has no part in it.
   */
  maxLiveAccountMeetings: number;
}

export function defaultConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    publicBaseUrl: 'http://localhost:8787',
    apiBaseUrl: '',
    adminKey: '',
    pollIntervalSeconds: 15,
    summarize: { minChars: 600, maxWaitSeconds: 60 },
    lifecycle: { maxDurationSeconds: 14400, idleTimeoutSeconds: 1800, settleSeconds: 60, endGraceSeconds: 900 },
    recentlyEndedWindowSeconds: 1800,
    contextChars: 1500,
    tickLeaseSeconds: 150,
    maxSummarizeFailures: 3,
    maxCharsPerSummarize: 12000,
    chainStaleSeconds: 300,
    maxSegmentsPerMeeting: 20000,
    maxTranscriptChars: 2_000_000,
    maxConnectionsPerMeeting: 50,
    maxLlmCallsPerMeeting: 600,
    presenceEnabled: true,
    maxOpsPerSecond: 20,
    maxEventsPerMeeting: 3000,
    deleteRowsPerCall: 4000,
    slackSigningSecret: '',
    slackTeamId: '',
    slackAppId: '',
    maxLiveHuddles: 20,
    maxLiveHuddlesPerChannel: 3,
    notionResultsEnabled: true,
    notionEmbedEnabled: false,
    notionWorkspaceId: '',
    maxLiveMeetingsPerOrg: 10,
    monthlyAiHoursCap: 0,
    maxSignupsPerDay: 0,
    maxLiveAccountMeetings: 100,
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
  MAX_LIVE_HUDDLES: { min: 1, max: 1000 },
  MAX_LIVE_HUDDLES_PER_CHANNEL: { min: 1, max: 1000 },
  MAX_LIVE_MEETINGS_PER_ORG: { min: 1, max: 1000 },
  MONTHLY_AI_HOURS_CAP: { min: 1, max: 1_000_000 },
  MAX_SIGNUPS_PER_DAY: { min: 1, max: 100_000 },
  MAX_LIVE_ACCOUNT_MEETINGS: { min: 1, max: 10_000 },
} as const;

export type TuningVariable = keyof typeof TUNING_LIMITS;

/**
 * The settings that can be tuned per deployment without a code change: the pacing, read from
 * `POLL_INTERVAL_SECONDS`, `SUMMARIZE_MIN_CHARS` and `SUMMARIZE_MAX_WAIT_SECONDS`, and the caps on live
 * boards of Slack huddles, from `MAX_LIVE_HUDDLES` and `MAX_LIVE_HUDDLES_PER_CHANNEL` (fourth audit, S7),
 * and the caps on live boards per org and of all accounts together, from `MAX_LIVE_MEETINGS_PER_ORG` and
 * `MAX_LIVE_ACCOUNT_MEETINGS`, and the free plan's pool of metered AI hours per month, from
 * `MONTHLY_AI_HOURS_CAP`, and the brake on new accounts per day, from `MAX_SIGNUPS_PER_DAY` (for these two
 * unset = none; so is a value that is ignored: the warning is the only sign that one that was meant is not there).
 * A variable that is unset or empty means the default. A value that is not a whole number
 * within `TUNING_LIMITS` is ignored with a warning: a typo must not take the service down
 * (or make it poll every millisecond).
 */
export function tuningFromEnv(
  env: Partial<Record<TuningVariable, string>>,
  log: Pick<Logger, 'warn'>,
): Pick<AppConfig, 'pollIntervalSeconds' | 'summarize' | 'maxLiveHuddles' | 'maxLiveHuddlesPerChannel' | 'maxLiveMeetingsPerOrg' | 'monthlyAiHoursCap' | 'maxSignupsPerDay' | 'maxLiveAccountMeetings'> {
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
    maxLiveHuddles: read('MAX_LIVE_HUDDLES', defaults.maxLiveHuddles),
    maxLiveHuddlesPerChannel: read('MAX_LIVE_HUDDLES_PER_CHANNEL', defaults.maxLiveHuddlesPerChannel),
    maxLiveMeetingsPerOrg: read('MAX_LIVE_MEETINGS_PER_ORG', defaults.maxLiveMeetingsPerOrg),
    monthlyAiHoursCap: read('MONTHLY_AI_HOURS_CAP', defaults.monthlyAiHoursCap),
    maxSignupsPerDay: read('MAX_SIGNUPS_PER_DAY', defaults.maxSignupsPerDay),
    maxLiveAccountMeetings: read('MAX_LIVE_ACCOUNT_MEETINGS', defaults.maxLiveAccountMeetings),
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
/**
 * AI apply lease (second audit, N2): how long a tick has the board to itself once it took the lease, how
 * long a writer on behalf of a person waits for a lease to go away before it gives up with `busy`, and how
 * often it looks again while waiting.
 */
export const AI_LOCK_MS = 3000;
export const LEASE_WAIT_MS = 1500;
export const LEASE_POLL_MS = 100;
/** Length of the window of the per-meeting op rate limit (N2). */
export const OP_WINDOW_MS = 1000;
/** What `Retry-After` says on a 429 / 503 answer, in seconds. */
export const RETRY_AFTER_SECONDS = 1;
/** How many blocks one sweep asks Notion for. */
export const SWEEP_LIMIT = 20;
/**
 * The OAuth install of the public Notion connection.
 * NOTION_OAUTH_CALLBACK_PATH: the path Notion sends the browser back to (the redirect URI registered at
 * Notion is the site's URL plus this path). CONNECTED_PATH / CONNECT_FAILED_PATH: the static pages of the
 * site the browser ends up on.
 * OAUTH_STATE_SECONDS: how long an install that was begun may be completed (and how long its `state` is
 * remembered as issued, and as used). OAUTH_STATE_PREFIX / OAUTH_USED_PREFIX: system-wide config-store
 * keys `<prefix><SHA-256 of the state>`: the state was issued; the state was used.
 */
export const NOTION_OAUTH_START_PATH = '/oauth/notion/start';
export const NOTION_OAUTH_CALLBACK_PATH = '/oauth/notion/callback';
export const CONNECTED_PATH = '/connected.html';
export const CONNECT_FAILED_PATH = '/connect-failed.html';
export const OAUTH_STATE_SECONDS = 600;
export const OAUTH_STATE_PREFIX = 'oauth:notion:state:';
export const OAUTH_USED_PREFIX = 'oauth:notion:used:';
/**
 * Accounts and the people who sign in to them ("Sign in with Notion").
 * USER_PREFIX: system-wide config-store key `<prefix><Notion user id>` whose value is the id of the
 * account (org) the person signs in to. NEW_ORG_PREFIX: how the id of an account made by a first sign-in
 * begins (so it is never `default`). MEMBER_PREFIX: in the account's own key space, one entry
 * `<prefix><user id>` per member, a JSON record `{ role, name }` (today the one owner; more members with
 * other roles fit the same shape). MAX_USER_NAME: the longest name kept of a person.
 */
export const USER_PREFIX = 'user:notion:';
/** How many people were counted on a day for making an account (a counter, system-wide; see `AppConfig.maxSignupsPerDay`): followed by the day. */
export const SIGNUPS_PREFIX = 'signups:';
/** Set once the day's limit was reported in the log: followed by the day. */
export const SIGNUPS_REPORTED_PREFIX = 'signups:reported:';
/**
 * Who was counted on a day (the day counts people, not accounts): followed by `<day>:<Notion user id>`.
 * The time while the person is being counted, SIGNUP_ADMITTED once they have a place of the day. Nothing
 * else is kept of the person, and nothing of whoever was refused.
 */
export const SIGNUPS_COUNTED_PREFIX = 'signups:counted:';
export const SIGNUP_ADMITTED = 'admitted';
/** How long a sign-in may be counting a person before its mark counts as left behind (the two writes take milliseconds; a function runs for 30 s at most). */
export const SIGNUP_COUNTING_SECONDS = 30;
/** How long all of them are kept. */
export const SIGNUPS_SECONDS = 2 * 24 * 3600;
export const NEW_ORG_PREFIX = 'org_';
export const MEMBER_PREFIX = 'member:';
export const MAX_USER_NAME = 100;
/**
 * Plans and usage metering (core/plans.ts, app/metering.ts). Only accounts are metered: the default org
 * (the deployment itself) has no plan, no counters and no limit.
 * PLAN_KEY: in the account's key space, a JSON record `{ plan, extraSeconds }` (absent = the default plan,
 * no extra allowance); only an operator writes it (`App.setAccountPlan`).
 * USAGE_PREFIX: counters (never values), `<prefix><period>:<what>`, a period being a calendar month
 * `YYYY-MM` in the usage time zone. In the account's key space: `seconds` (metered seconds of the
 * account), `meetings` (meetings counted), `m:<meeting id>` (the seconds of one meeting that are in
 * `seconds`). System-wide: `seconds` (the accounts on a pooled plan together: the pool), `seconds.paid`
 * (the others together; no cap looks at it) and `m:<meeting id>` (the seconds of the meeting in either).
 * A counter expires USAGE_TTL_SECONDS after it was created (13 months: the usage of a month can be looked
 * up for a year), whatever becomes of the account.
 * METER_MAX_GAP_SECONDS: the longest time one summarizer call counts (see `meteredSpan`); a deployment
 * that polls or waits longer between calls than that counts up to one poll interval plus one wait.
 * USAGE_SYNC_ATTEMPTS: how often adding a meeting's seconds to a total is tried when another writer moved
 * the meeting's counter meanwhile.
 * MAX_EXTRA_HOURS: the largest monthly extra allowance an operator can give an account.
 * USAGE_CARRY_PREFIX: system-wide, `<prefix><Notion user id>` = `{ period, seconds, meetings }`: what a
 * deleted account had used in the month it was deleted in. An account the same person makes within
 * USAGE_CARRY_SECONDS starts with it (deleting an account does not reset the month); nothing else is kept.
 * USAGE_CAP_LOGGED_PREFIX: system-wide, `<prefix><period>`: the system-wide cap of that month was logged.
 */
/**
 * The way from a limit to the plans (app/interest.ts, app/funnel.ts).
 * INTEREST_KIND: the kind of the token-store row that holds `{ email, plan, at }` of a person who asked to
 * be told when paid plans begin. INTEREST_PREFIX: system-wide, `<prefix><org id>:<user id>` = when: who
 * has such a row (ids only, for the operator's list; never the address). INTEREST_PAGE: rows per page of
 * that list.
 * FUNNEL_PREFIX: system-wide counters `<prefix><period>:<event>` (FUNNEL_EVENTS in funnel.ts), kept like
 * the usage counters. No person and no account is in any of them.
 * PLANS_GO_PATH: the one address 「プランを見る」 leads to, with `?from=<one of PLANS_FROM>`; it counts the
 * origin and sends the browser on to a fixed page of this site (PRICING_PATH, or PRICING_PATH_EN for
 * `&lang=en`): nothing of the request becomes part of where it leads.
 */
export const INTEREST_KIND = 'plan-interest';
export const INTEREST_PREFIX = 'plan-interest:';
export const INTEREST_PAGE = 100;
export const FUNNEL_PREFIX = 'funnel:';
export const PLANS_GO_PATH = '/api/go/plans';
export const PLANS_FROM = ['board', 'notion', 'account'] as const;
export type PlansFrom = (typeof PLANS_FROM)[number];
export const PRICING_PATH = '/welcome.html#pricing';
export const PRICING_PATH_EN = '/welcome.en.html#pricing';
export const PLAN_KEY = 'plan';
export const USAGE_PREFIX = 'usage:';
export const USAGE_TTL_SECONDS = 400 * 24 * 3600;
export const METER_MAX_GAP_SECONDS = 300;
export const USAGE_SYNC_ATTEMPTS = 3;
export const MAX_EXTRA_HOURS = 10_000;
export const USAGE_CARRY_PREFIX = 'usage-carry:';
export const USAGE_CARRY_SECONDS = 40 * 24 * 3600;
export const USAGE_CAP_LOGGED_PREFIX = 'usage-cap-logged:';
/**
 * Sessions. A session id is two random ids (at least 256 bits) and lives in the browser's cookie alone:
 * SESSION_PREFIX is the system-wide key `<prefix><SHA-256 of the id>` of its row (`{ orgId, userId }`),
 * which expires SESSION_SECONDS after sign-in whatever happens (absolute lifetime: 30 days);
 * SESSION_SEEN_PREFIX the key of the mark of its last use, which is written again by every request that
 * uses the session and expires after SESSION_IDLE_SECONDS (idle timeout: 7 days). A session counts only
 * while both are there. The account's own key space lists its sessions under the same SESSION_PREFIX
 * (so that deleting the account can end them all).
 * CSRF_HEADER / CSRF_VALUE: the header every state-changing request of a session must carry (a web page
 * of another origin cannot send it without a preflight, which is never answered: there is no CORS).
 */
export const SESSION_PREFIX = 'session:';
export const SESSION_SEEN_PREFIX = 'session-seen:';
export const SESSION_SECONDS = 30 * 24 * 3600;
export const SESSION_IDLE_SECONDS = 7 * 24 * 3600;
export const CSRF_HEADER = 'x-requested-with';
export const CSRF_VALUE = 'meetup';
/**
 * Watched pages: the Notion pages an account registered. A meeting note that starts in one gets a board.
 * (An OAuth connection may not ask Notion for "the recent meeting notes of the workspace", so the sweep
 * reads these pages one by one.)
 * WATCH_PREFIX: in the account's key space, one entry `<prefix><page id>` per page, a JSON record
 * `{ userId, createdAt }` (who registered it, and when), at most MAX_WATCHED_PAGES.
 * CLAIM_PREFIX: system-wide, `<prefix><page id>` = `{ orgId, userId }`: the ONE account that watches the
 * page, and the user whose connection it is read with. Taken atomically; whatever is done for a page is
 * done for the holder of its claim.
 * CLAIMED_PREFIX: in the account's key space, `<prefix><page id>` = when the account set out to take the
 * page's claim: every claim an account holds is found there, also one whose WATCH_PREFIX entry was never
 * written (a request that died in between). The sweep releases such a claim (CLAIM_SETTLE_SECONDS after
 * the note), and erasing an account releases every claim noted.
 * WATCHERS_PREFIX: system-wide, one entry `<prefix><org id>` per account that has (or had) watched pages:
 * what the sweep goes through. WATCH_CURSOR_KEY (org) / SWEEP_ORG_CURSOR_KEY (system): where the sweep
 * goes on next time, among the account's pages and among the accounts.
 * The budget of one sweep: SWEEP_WATCH_READS pages read in all, SWEEP_WATCH_READS_PER_ORG of one account,
 * and at most SWEEP_WATCH_ORGS accounts given a turn. Reading a page is two requests to Notion (its
 * children, and the page itself as a block), more only for a page with over 100 top-level blocks.
 * MY_MEETINGS_PAGE: how many of an account's meetings one page of "my meetings" looks at.
 * ORG_PURGE_PREFIX: system-wide, one entry `<prefix><org id>` per deleted account whose meetings are
 * still being deleted; the sweep deletes ORG_PURGE_MEETINGS of them per run until none is left.
 * WATCH_UNREADABLE_PREFIX: in the account's key space, `<prefix><page id>` = the ISO time since which the
 * sweep has found the page unreadable for the holder of its claim (no connection, or Notion says the
 * page is not there for it) without one successful read in between. After STALE_CLAIM_SECONDS of that the
 * claim is released and the page taken off the account's list, so that a page nobody can read any more
 * is not held against the account that can.
 */
export const WATCH_PREFIX = 'watch:notion:';
export const CLAIM_PREFIX = 'claim:notion:';
export const CLAIMED_PREFIX = 'claimed:notion:';
/** How long a claim may be without its place on the list before the sweep takes it for left behind (a registration takes far less). */
export const CLAIM_SETTLE_SECONDS = 300;
export const WATCHERS_PREFIX = 'watchers:notion:';
export const WATCH_CURSOR_KEY = 'notion.watchCursor';
export const SWEEP_ORG_CURSOR_KEY = 'sweep.notion.orgCursor';
export const MAX_WATCHED_PAGES = 20;
/** How long a list of watched pages waits, in all, for the titles of its pages (read from Notion, never stored). */
export const TITLE_BUDGET_MS = 2000;
export const SWEEP_WATCH_READS = 16;
export const SWEEP_WATCH_READS_PER_ORG = 4;
export const SWEEP_WATCH_ORGS = 16;
export const MY_MEETINGS_PAGE = 50;
export const ORG_PURGE_PREFIX = 'purge:org:';
export const ORG_PURGE_MEETINGS = 5;
export const WATCH_UNREADABLE_PREFIX = 'watch-unreadable:notion:';
export const STALE_CLAIM_SECONDS = 14 * 24 * 3600;

/**
 * Members, invitations, deletion grace (accounts.ts).
 * MAX_MEMBERS: the most members one account has. INVITE_PREFIX: system-wide, `<prefix><SHA-256 of the
 * invite token>` = `{ orgId, id, expiresAt }` (the token itself is never stored), and in the account's key
 * space `<prefix><invite id>` = `{ hash, createdAt, expiresAt }` (what an owner lists and revokes); both
 * expire after INVITE_SECONDS. MAX_INVITES: the most invitations of one account that are outstanding.
 * ACCOUNT_PATH: the account screen; an invite link is that page with `INVITE_FRAGMENT<token>` as its
 * fragment (a fragment is not sent to any server), and a sign-in that began with an invitation ends on
 * it with `JOIN_RESULT_QUERY<result>`. OAUTH_INVITE_MARK: how the value of an issued OAuth state begins
 * when the sign-in is to join an account: the hash of the invite token follows.
 * ORG_DELETION_PREFIX: system-wide, `<prefix><org id>` = `{ scheduledAt, purgeAt }`: the account's
 * deletion is scheduled; it is erased by the sweep once `purgeAt` (DELETION_GRACE_SECONDS after it was
 * asked for) has come. BOARD_COUNT_PAGE / BOARD_COUNT_MAX: how the boards an account would lose are
 * counted (a page of its meetings at a time, and no further than the maximum).
 */
export const MAX_MEMBERS = 50;
export const INVITE_PREFIX = 'invite:';
export const INVITE_SECONDS = 7 * 24 * 3600;
export const MAX_INVITES = 20;
export const ACCOUNT_PATH = '/account.html';
export const INVITE_FRAGMENT = '#join=';
export const JOIN_RESULT_QUERY = '?join=';
export const OAUTH_INVITE_MARK = 'invite:';
export const ORG_DELETION_PREFIX = 'deletion:org:';
export const DELETION_GRACE_SECONDS = 30 * 24 * 3600;
export const BOARD_COUNT_PAGE = 100;
export const BOARD_COUNT_MAX = 1000;
/** Config-store key of the Notion webhook verification token. */
export const VERIFICATION_TOKEN_KEY = 'notion.verificationToken';
/** Config-store key holding the ISO time until which a webhook handshake is accepted (SEC-5). */
export const HANDSHAKE_ARMED_KEY = 'notion.handshakeArmedUntil';
/** Config-store key of the SHA-256 of the secret path token of the webhook URL (second audit, N4). */
export const WEBHOOK_PATH_HASH_KEY = 'notion.webhookPathHash';
/**
 * Notion signs the events of each webhook subscription with that subscription's own token, so each
 * subscription has its own secret URL, its own stored token and its own handshake window:
 *  - `integration`: the subscription of the deployment's own (internal) integration. Its events are the
 *    default org's, as they always were. The keys above are its keys.
 *  - `connection`: the subscription of the public connection (OAuth). Its events are those of the
 *    workspaces customers connected, and are handled for the org of the workspace each one names.
 */
export type WebhookSubscription = 'integration' | 'connection';
export const WEBHOOK_KEYS: Record<WebhookSubscription, { pathHash: string; token: string; armed: string }> = {
  integration: { pathHash: WEBHOOK_PATH_HASH_KEY, token: VERIFICATION_TOKEN_KEY, armed: HANDSHAKE_ARMED_KEY },
  connection: { pathHash: 'notion.connection.webhookPathHash', token: 'notion.connection.verificationToken', armed: 'notion.connection.handshakeArmedUntil' },
};
/** Config-store key prefix of the Slack event deliveries seen, and how long one is remembered (Slack retries for minutes). */
export const SLACK_SEEN_PREFIX = 'slk:';
export const SLACK_SEEN_SECONDS = 3600;
/**
 * Fourth audit, S6: how long the board of a deleted HUDDLE is not made again. A huddle has no longest
 * duration (a meeting has: after `maxDurationSeconds` its board ends, the huddle may go on), and every
 * edit of its message is an event: so the memory lasts far longer than any huddle, not just as long as a
 * meeting. (It holds the huddle's channel and timestamp, no content.)
 */
export const SLACK_DELETED_SECONDS = 30 * 24 * 3600;
/**
 * Fourth audit, S3 / S4: the board link at the source (thread reply, callout).
 * ROTATE_MIN_INTERVAL_SECONDS: after a write of the link began (`Meeting.rotatedAt`), nobody else writes
 * it for this long, and a key holder (not the admin) cannot rotate the key again (`rate_limited`).
 * LINK_CONFIRM_SECONDS: a writer that has not finished within this time no longer counts its write as
 * done (the link stays owed). It is shorter than the interval by more than any request's deadline and any
 * difference between two clocks, so two writes of the link never overlap.
 * LINK_RETRY_SECONDS: for how long after the meeting ended the tick chain goes on for an owed link.
 */
export const ROTATE_MIN_INTERVAL_SECONDS = 30;
/** How many boards one request to renew all links of an account goes through (each is one write to Notion; the request has 15 seconds). */
export const ROTATE_LINKS_PAGE = 3;
export const LINK_CONFIRM_SECONDS = 15;
export const LINK_RETRY_SECONDS = 3600;
/**
 * Results written back to a Notion page (results.ts).
 * RESULTS_RETRY_SECONDS: for how long after the results became owed the tick chain of an ended meeting
 * goes on trying to write them.
 * RESULTS_RESYNC_SECONDS: how long after the first change of an ended board its results are written
 * again; changes made meanwhile go into the same write, so a page is rewritten at most about this often.
 */
export const RESULTS_RETRY_SECONDS = 3600;
export const RESULTS_RESYNC_SECONDS = 30;
/** Title of a meeting detected from a Slack huddle that has no name. */
export const SLACK_HUDDLE_TITLE = 'Slack ハドル';
/** Webhook events dated further ahead than this are ignored (second audit, N10a). */
export const WEBHOOK_FUTURE_SECONDS = 600;
/** How long `webhook-arm` keeps the handshake window open. */
export const HANDSHAKE_WINDOW_SECONDS = 600;
/** Webhook events are deduplicated for, and ignored when older than, this long (SEC-5). */
export const WEBHOOK_REPLAY_SECONDS = 48 * 3600;
/** Config-store key prefixes: seen webhook event ids, push tokens, push-token usage. */
export const WEBHOOK_SEEN_PREFIX = 'whk:';
export const PUSH_TOKEN_PREFIX = 'push:';
export const PUSH_USAGE_PREFIX = 'pushuse:';
/** Config-store counter per push token and UTC day (`pushcount:<id>:<YYYY-MM-DD>`), and how long it lives (N10b). */
export const PUSH_COUNT_PREFIX = 'pushcount:';
export const PUSH_COUNT_TTL_SECONDS = 2 * 24 * 3600;
/** A non-empty admin key shorter than this is refused at startup (SEC-4). */
export const MIN_ADMIN_KEY_LENGTH = 32;
/** Meetings one push token may create per UTC day (SEC-4). */
export const MAX_MEETINGS_PER_TOKEN_PER_DAY = 20;
/** Most push tokens that can exist at once. */
export const MAX_PUSH_TOKENS = 50;
export const MAX_TOKEN_LABEL = 100;
/** Replay events per page of `GET /api/meetings/{id}/events`. */
export const EVENTS_PAGE_SIZE = 200;
/**
 * Second audit, N1: a page of events also ends before its events exceed this many bytes of JSON (it always
 * holds at least one event), and events are read from the store this many at a time. With MAX_EVENT_BYTES
 * a response stays below 1.3 MB and a read below 6 MB, whatever the events look like.
 */
export const EVENTS_PAGE_BYTES = 1_000_000;
export const EVENTS_READ_CHUNK = 20;
/**
 * A replay event larger than this (JSON bytes) is not stored: the change is, and the history is marked as
 * truncated. (One event is one row; DynamoDB stores at most 400 KB per row and would reject the whole commit.)
 */
export const MAX_EVENT_BYTES = 300_000;
/** Largest `after` of the events and transcript routes (sequence numbers and revisions are stored as 8 digits). */
export const MAX_SEQ = 99_999_999;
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
/**
 * Third audit, R1: frame budget of an authenticated connection. More than WS_FRAME_BUDGET frames within
 * one window of WS_FRAME_WINDOW_MS (windows start at multiples of it) cost the connection. A frame that
 * is not a well-formed message counts WS_MALFORMED_WEIGHT.
 * What a client sends: one `ping` per 4 minutes and at most one `presence` per second
 * (web/src/store.ts), i.e. at most 11 or 12 frames per window; the budget leaves room for 3 per second.
 */
export const WS_FRAME_WINDOW_MS = 10_000;
export const WS_FRAME_BUDGET = 30;
export const WS_MALFORMED_WEIGHT = 2;
/** Meetings whose interrupted deletion one sweep carries on with (third audit). */
export const SWEEP_PURGES = 3;
/** Shown instead of a human display name that reads as "AI" (the AI's authorship cannot be spoofed). */
export const RESERVED_NAME_REPLACEMENT = 'AI（参加者）';

/**
 * Paid subscriptions (billing.ts).
 * BILLING_KEY: in an account's key space, ALL that is stored of its billing (`BillingRow`).
 * BILLING_CUSTOMER_PREFIX: system-wide, `<prefix><customer id>` = the account the customer was made for.
 * BILLING_EVENT_PREFIX / BILLING_EVENT_SECONDS: the ids of the provider's events that were acted on, and
 * for how long they are remembered (the provider sends an event again for up to three days).
 * BILLING_PAGES_PREFIX: counter per account and UTC day (`<prefix><YYYY-MM-DD>`) of the provider's pages
 * (payment page, portal) opened for it; it lives BILLING_PAGES_TTL_SECONDS. MAX_BILLING_PAGES_PER_DAY: how many.
 * BILLING_BUDGET_MS: the ONE deadline of everything that is asked of the provider for one event of its
 * webhook, and for one sweep's reconciliation: inside the 15 s the http function has (and the 30 s of the sweep).
 * BILLING_OVERDUE_SECONDS: a subscription that gives a plan and whose paid period ended this long ago was
 * neither renewed nor ended as far as its row says: the sweep asks the provider about it again.
 * BILLING_RECONCILE_ROWS: how many accounts with a customer one sweep looks at (one read each), taking turns
 * from BILLING_RECONCILE_CURSOR_KEY (system-wide: where the last sweep stopped).
 */
export const BILLING_KEY = 'billing';
export const BILLING_CUSTOMER_PREFIX = 'billing:customer:';
export const BILLING_EVENT_PREFIX = 'billing:event:';
export const BILLING_EVENT_SECONDS = 7 * 24 * 3600;
export const BILLING_PAGES_PREFIX = 'billing:pages:';
export const BILLING_PAGES_TTL_SECONDS = 2 * 24 * 3600;
export const MAX_BILLING_PAGES_PER_DAY = 20;
export const BILLING_BUDGET_MS = 10_000;
export const BILLING_OVERDUE_SECONDS = 24 * 3600;
export const BILLING_RECONCILE_ROWS = 5;
export const BILLING_RECONCILE_CURSOR_KEY = 'billing.reconcileCursor';
