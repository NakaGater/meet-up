/**
 * Pure cost functions for meet-up. No I/O: the model (unit prices, free tiers, assumptions) is
 * passed in, normally loaded from docs/cost-model.json by scripts/cost.mjs.
 *
 *   usage  = quantities of billable units (requests, GB-seconds, tokens, ...)
 *   cost   = usage x unit price, optionally after subtracting the always-free monthly allowances
 */

export interface PricePoint {
  value: number;
  unit: string;
  verified: boolean;
  source: string;
  asOf: string;
  note?: string;
}

export const PRICE_KEYS = [
  'lambdaArmGbSecond',
  'lambdaRequest',
  'httpApiRequest',
  'wsMessage',
  'wsConnectionMinute',
  'ddbWriteRequestUnit',
  'ddbReadRequestUnit',
  'ddbStorageGbMonth',
  'ddbPitrGbMonth',
  'sqsRequest',
  'cloudFrontGbOut',
  'cloudFrontRequest',
  's3StorageGbMonth',
  'logsIngestGb',
  'logsStorageGbMonth',
  'cwAlarmMonth',
  'cwCustomMetricMonth',
  'dataTransferOutGb',
  'kmsRequest',
  'kmsKeyMonth',
  'eventBridgeScheduledInvocation',
  'wafWebAclMonth',
  'wafRuleMonth',
  'wafRequest',
  'llmInputPerMTok',
  'llmOutputPerMTok',
  'llmCacheReadPerMTok',
  'llmCacheWrite5mPerMTok',
] as const;
export type PriceKey = (typeof PRICE_KEYS)[number];

export const FREE_TIER_KEYS = [
  'lambdaRequests',
  'lambdaGbSeconds',
  'sqsRequests',
  'ddbStorageGb',
  'cloudFrontGbOut',
  'cloudFrontRequests',
  'kmsRequests',
  'logsIngestGb',
  'cwAlarms',
  'cwCustomMetrics',
  'dataTransferOutGb',
] as const;
export type FreeTierKey = (typeof FREE_TIER_KEYS)[number];

export interface Assumptions {
  daysPerMonth: number;
  tick: {
    pollIntervalSeconds: number;
    lambdaSeconds: number;
    memoryMb: number;
    sqsRequestsPerMessage: number;
    ddbReadUnits: number;
    ddbWriteUnits: number;
    logKb: number;
  };
  summarize: {
    intervalSeconds: number;
    cachedPrefixTokens: number;
    inputTokens: number;
    outputTokens: number;
    cacheWritesPerMeeting: number;
    extraLambdaSeconds: number;
    ddbReadUnits: number;
    ddbWriteUnits: number;
    patchKb: number;
  };
  llm: { endpointPriceMultiplier: number };
  humanEdit: { perMeetingHour: number; ddbReadUnits: number; ddbWriteUnits: number; patchKb: number };
  httpRequest: { lambdaSeconds: number; memoryMb: number; responseKb: number; logKb: number };
  /**
   * Presence (cursors / selections): each participant sends `messagesPerSecond` during `activeShare`
   * of the meeting; every message is one ws Lambda invocation that relays it to the other participants.
   */
  /** `ddbWriteUnits` (third audit, R1): the frame counter on the sender's connection row, which also fetches the row. */
  presence: { activeShare: number; messagesPerSecond: number; messageKb: number; lambdaSeconds: number; ddbReadUnits: number; ddbWriteUnits: number; logKb: number };
  viewer: {
    apiRequests: number;
    ddbReadUnitsPerApiRequest: number;
    wsConnects: number;
    /** Lambda invocations per connection ($connect, the auth message, $disconnect). */
    wsInvocationsPerConnect: number;
    /** Billed WebSocket messages per connection outside patches and presence (auth in, auth_ok out). */
    wsMessagesPerConnect: number;
    wsLambdaSeconds: number;
    wsMemoryMb: number;
    wsDdbWriteUnitsPerConnect: number;
    wsDdbReadUnitsPerConnect: number;
    spaRequests: number;
    spaMb: number;
  };
  webhook: { perMeetingHour: number; lambdaSeconds: number; ddbReadUnits: number };
  sweep: { rateMinutes: number; lambdaSeconds: number; memoryMb: number; ddbReadUnits: number; logKb: number };
  /** `kmsKeys`: customer-managed KMS keys held for the month (the key of the orgs' connections). */
  idle: { sqsEmptyReceivesPerMonth: number; kmsRequestsPerMonth: number; kmsKeys: number; s3StorageGb: number; alarms: number; customMetrics: number };
  /**
   * The orgs' connections (their Notion / Slack tokens, encrypted with the customer-managed key): a
   * container decrypts a token at most once per 5 minutes per org and provider, so a meeting of an org
   * with a connection of its own costs `kmsRequestsPerMeetingHour` KMS requests per hour it runs.
   */
  connections: { kmsRequestsPerMeetingHour: number };
  storage: { ddbKbPerMeetingHour: number; retentionMonths: number; pointInTimeRecovery: boolean };
  /**
   * AWS WAF in front of CloudFront (`-c wafEnabled`, on by default): one web ACL with `rules` rules
   * (a managed rule group counts as one), and every CloudFront request is inspected once.
   */
  waf: { enabled: boolean; rules: number };
  /**
   * API Gateway access logs (`-c accessLogs`, on by default): one line of `lineKb` per HTTP API
   * request and per WebSocket route invocation ($connect, $disconnect and every message).
   */
  accessLog: { enabled: boolean; lineKb: number };
}

export interface Scenario {
  name: string;
  meetingsPerMonth: number;
  durationMinutes: number;
  viewers: number;
}

export interface CostModel {
  currency: string;
  region: string;
  asOf: string;
  notes?: string[];
  prices: Record<PriceKey, PricePoint>;
  freeTier: Record<FreeTierKey, PricePoint>;
  assumptions: Assumptions;
  scenarios: Scenario[];
}

/** Billable quantities. Every field is additive, so usages can be summed and scaled. */
export interface Usage {
  lambdaRequests: number;
  lambdaGbSeconds: number;
  httpApiRequests: number;
  wsMessages: number;
  wsConnectionMinutes: number;
  ddbWriteUnits: number;
  ddbReadUnits: number;
  /** GB-months of table storage held during the month. */
  ddbStorageGb: number;
  /** GB-months of table size covered by point-in-time recovery (0 when PITR is off). */
  ddbPitrGb: number;
  sqsRequests: number;
  cloudFrontRequests: number;
  cloudFrontGb: number;
  s3StorageGb: number;
  logsGb: number;
  /** CloudWatch alarms and custom metrics held for the month. */
  alarms: number;
  customMetrics: number;
  dataTransferOutGb: number;
  kmsRequests: number;
  /** Customer-managed KMS keys held for the month. */
  kmsKeys: number;
  scheduledInvocations: number;
  /** Web ACLs and rules held for the month, and requests inspected. */
  wafWebAcls: number;
  wafRules: number;
  wafRequests: number;
  llmCalls: number;
  llmInputTokens: number;
  llmCacheReadTokens: number;
  llmCacheWriteTokens: number;
  llmOutputTokens: number;
}

export const USAGE_KEYS = [
  'lambdaRequests',
  'lambdaGbSeconds',
  'httpApiRequests',
  'wsMessages',
  'wsConnectionMinutes',
  'ddbWriteUnits',
  'ddbReadUnits',
  'ddbStorageGb',
  'ddbPitrGb',
  'sqsRequests',
  'cloudFrontRequests',
  'cloudFrontGb',
  's3StorageGb',
  'logsGb',
  'alarms',
  'customMetrics',
  'dataTransferOutGb',
  'kmsRequests',
  'kmsKeys',
  'scheduledInvocations',
  'wafWebAcls',
  'wafRules',
  'wafRequests',
  'llmCalls',
  'llmInputTokens',
  'llmCacheReadTokens',
  'llmCacheWriteTokens',
  'llmOutputTokens',
] as const satisfies ReadonlyArray<keyof Usage>;

const KB_PER_GB = 1024 * 1024;

export function emptyUsage(): Usage {
  const u = {} as Usage;
  for (const k of USAGE_KEYS) u[k] = 0;
  return u;
}

export function addUsage(...usages: Usage[]): Usage {
  const total = emptyUsage();
  for (const u of usages) for (const k of USAGE_KEYS) total[k] += u[k];
  return total;
}

export function scaleUsage(usage: Usage, factor: number): Usage {
  const scaled = emptyUsage();
  for (const k of USAGE_KEYS) scaled[k] = usage[k] * factor;
  return scaled;
}

/** Number of tick invocations in a meeting of the given length. */
export function ticksPerMeeting(a: Assumptions, durationMinutes: number): number {
  return Math.round((durationMinutes * 60) / a.tick.pollIntervalSeconds);
}

/** Number of LLM summarization calls in a meeting of the given length. */
export function llmCallsPerMeeting(a: Assumptions, durationMinutes: number): number {
  return Math.round((durationMinutes * 60) / a.summarize.intervalSeconds);
}

/** Presence messages the participants of one meeting send (before the relay to the others). */
export function presenceMessagesPerMeeting(a: Assumptions, meeting: { durationMinutes: number; viewers: number }): number {
  return meeting.viewers * meeting.durationMinutes * 60 * a.presence.activeShare * a.presence.messagesPerSecond;
}

/** Sweep Lambda invocations per month (0 when the schedule is disabled with rateMinutes <= 0). */
export function sweepInvocationsPerMonth(a: Assumptions): number {
  if (a.sweep.rateMinutes <= 0) return 0;
  return Math.round((a.daysPerMonth * 24 * 60) / a.sweep.rateMinutes);
}

/** Marginal usage caused by one meeting (excludes always-on usage and long-term storage). */
export function meetingUsage(a: Assumptions, meeting: { durationMinutes: number; viewers: number }): Usage {
  const hours = meeting.durationMinutes / 60;
  const { viewers } = meeting;
  const u = emptyUsage();

  // --- poll loop
  const ticks = ticksPerMeeting(a, meeting.durationMinutes);
  u.lambdaRequests += ticks;
  u.lambdaGbSeconds += ticks * a.tick.lambdaSeconds * (a.tick.memoryMb / 1024);
  u.sqsRequests += ticks * a.tick.sqsRequestsPerMessage;
  u.ddbReadUnits += ticks * a.tick.ddbReadUnits;
  u.ddbWriteUnits += ticks * a.tick.ddbWriteUnits;
  u.logsGb += (ticks * a.tick.logKb) / KB_PER_GB;

  // --- summarization (runs inside a tick: extra duration, LLM tokens, commit, broadcast)
  const calls = llmCallsPerMeeting(a, meeting.durationMinutes);
  const cacheWrites = Math.min(calls, a.summarize.cacheWritesPerMeeting);
  u.llmCalls += calls;
  u.llmInputTokens += calls * a.summarize.inputTokens;
  u.llmOutputTokens += calls * a.summarize.outputTokens;
  u.llmCacheWriteTokens += cacheWrites * a.summarize.cachedPrefixTokens;
  u.llmCacheReadTokens += (calls - cacheWrites) * a.summarize.cachedPrefixTokens;
  u.lambdaGbSeconds += calls * a.summarize.extraLambdaSeconds * (a.tick.memoryMb / 1024);
  u.ddbReadUnits += calls * a.summarize.ddbReadUnits;
  u.ddbWriteUnits += calls * a.summarize.ddbWriteUnits;
  // WebSocket traffic leaves through CloudFront (same origin as the site), not as plain internet egress.
  u.wsMessages += calls * viewers;
  u.cloudFrontGb += (calls * viewers * a.summarize.patchKb) / KB_PER_GB;

  // --- requests through CloudFront -> HTTP API -> http Lambda
  const edits = a.humanEdit.perMeetingHour * hours;
  const webhooks = a.webhook.perMeetingHour * hours;
  const viewerApiRequests = viewers * a.viewer.apiRequests;
  const httpRequests = edits + webhooks + viewerApiRequests;
  const httpGb = a.httpRequest.memoryMb / 1024;
  u.cloudFrontRequests += httpRequests;
  u.httpApiRequests += httpRequests;
  u.lambdaRequests += httpRequests;
  u.lambdaGbSeconds += (edits + viewerApiRequests) * a.httpRequest.lambdaSeconds * httpGb;
  u.lambdaGbSeconds += webhooks * a.webhook.lambdaSeconds * httpGb;
  u.cloudFrontGb += (httpRequests * a.httpRequest.responseKb) / KB_PER_GB;
  u.logsGb += (httpRequests * a.httpRequest.logKb) / KB_PER_GB;

  u.ddbReadUnits += edits * a.humanEdit.ddbReadUnits;
  u.ddbWriteUnits += edits * a.humanEdit.ddbWriteUnits;
  u.wsMessages += edits * viewers;
  u.cloudFrontGb += (edits * viewers * a.humanEdit.patchKb) / KB_PER_GB;
  u.ddbReadUnits += webhooks * a.webhook.ddbReadUnits;
  u.ddbReadUnits += viewerApiRequests * a.viewer.ddbReadUnitsPerApiRequest;

  // --- viewers: SPA load + WebSocket connection (handshake through CloudFront, then the auth exchange)
  const connects = viewers * a.viewer.wsConnects;
  u.cloudFrontRequests += viewers * a.viewer.spaRequests + connects;
  u.cloudFrontGb += (viewers * a.viewer.spaMb) / 1024;
  u.wsConnectionMinutes += viewers * meeting.durationMinutes;
  u.wsMessages += connects * a.viewer.wsMessagesPerConnect;
  const wsGb = a.viewer.wsMemoryMb / 1024;
  const wsInvocations = connects * a.viewer.wsInvocationsPerConnect;
  u.lambdaRequests += wsInvocations;
  u.lambdaGbSeconds += wsInvocations * a.viewer.wsLambdaSeconds * wsGb;
  u.logsGb += (wsInvocations * a.httpRequest.logKb) / KB_PER_GB;
  u.ddbWriteUnits += connects * a.viewer.wsDdbWriteUnitsPerConnect;
  u.ddbReadUnits += connects * a.viewer.wsDdbReadUnitsPerConnect;

  // --- presence: every message in is one ws Lambda invocation, relayed to the other participants
  const presenceIn = presenceMessagesPerMeeting(a, meeting);
  const presenceOut = presenceIn * Math.max(0, viewers - 1);
  u.wsMessages += presenceIn + presenceOut;
  u.lambdaRequests += presenceIn;
  u.lambdaGbSeconds += presenceIn * a.presence.lambdaSeconds * wsGb;
  u.ddbReadUnits += presenceIn * a.presence.ddbReadUnits;
  u.ddbWriteUnits += presenceIn * a.presence.ddbWriteUnits;
  u.cloudFrontGb += (presenceOut * a.presence.messageKb) / KB_PER_GB;
  u.logsGb += (presenceIn * a.presence.logKb) / KB_PER_GB;

  // --- the org's connection: its token is decrypted by KMS, at most once per cache period and container
  u.kmsRequests += a.connections.kmsRequestsPerMeetingHour * hours;

  // --- second audit (N5, N10e): everything that enters through CloudFront is inspected by WAF once
  // (a WebSocket is one request, its frames are not inspected); API Gateway writes one access-log
  // line per HTTP request and per WebSocket route invocation.
  if (a.waf.enabled) u.wafRequests += u.cloudFrontRequests;
  if (a.accessLog.enabled) u.logsGb += ((httpRequests + wsInvocations + presenceIn) * a.accessLog.lineKb) / KB_PER_GB;

  return u;
}

/** Always-on monthly usage with zero meetings (sweep schedule, queue polling, static assets). */
export function idleUsage(a: Assumptions): Usage {
  const u = emptyUsage();
  const sweeps = sweepInvocationsPerMonth(a);
  u.scheduledInvocations += sweeps;
  u.lambdaRequests += sweeps;
  u.lambdaGbSeconds += sweeps * a.sweep.lambdaSeconds * (a.sweep.memoryMb / 1024);
  u.ddbReadUnits += sweeps * a.sweep.ddbReadUnits;
  u.logsGb += (sweeps * a.sweep.logKb) / KB_PER_GB;
  u.sqsRequests += a.idle.sqsEmptyReceivesPerMonth;
  u.kmsRequests += a.idle.kmsRequestsPerMonth;
  u.kmsKeys += a.idle.kmsKeys;
  u.s3StorageGb += a.idle.s3StorageGb;
  u.alarms += a.idle.alarms;
  u.customMetrics += a.idle.customMetrics;
  if (a.waf.enabled) {
    u.wafWebAcls += 1;
    u.wafRules += a.waf.rules;
  }
  return u;
}

/** Table storage (GB-months) held in a month at steady state for a given meeting volume. */
export function storageGb(a: Assumptions, scenario: Scenario): number {
  const kbPerMeeting = a.storage.ddbKbPerMeetingHour * (scenario.durationMinutes / 60);
  return (scenario.meetingsPerMonth * a.storage.retentionMonths * kbPerMeeting) / KB_PER_GB;
}

/** Total monthly usage for a scenario: idle + meetings + retained storage. */
export function monthlyUsage(a: Assumptions, scenario: Scenario): Usage {
  const meetings = scaleUsage(meetingUsage(a, scenario), scenario.meetingsPerMonth);
  const total = addUsage(idleUsage(a), meetings);
  total.ddbStorageGb += storageGb(a, scenario);
  // Point-in-time recovery is billed on the size of the table, with no free allowance.
  if (a.storage.pointInTimeRecovery) total.ddbPitrGb += storageGb(a, scenario);
  return total;
}

export const SERVICES = [
  'LLM (Claude Haiku 5.5)',
  'Lambda',
  'DynamoDB',
  'API Gateway WebSocket',
  'API Gateway HTTP',
  'SQS',
  'CloudFront',
  'CloudWatch (logs, alarms)',
  'WAF',
  'Other (S3, KMS, egress, EventBridge)',
] as const;
export type Service = (typeof SERVICES)[number];

export interface CostLine {
  service: Service;
  cost: number;
}

export interface PricingOptions {
  /** Subtract the always-free monthly allowances before pricing. Only meaningful for a whole month. */
  freeTier: boolean;
}

const billable = (quantity: number, free: number): number => Math.max(0, quantity - free);

/** Price a usage. Returns one line per service, in the fixed SERVICES order. */
export function priceUsage(usage: Usage, model: Pick<CostModel, 'prices' | 'freeTier' | 'assumptions'>, options: PricingOptions): CostLine[] {
  const p = (key: PriceKey): number => model.prices[key].value;
  const free = (key: FreeTierKey): number => (options.freeTier ? model.freeTier[key].value : 0);
  const llmMultiplier = model.assumptions.llm.endpointPriceMultiplier;
  // Log storage: what was ingested this month is kept for the 14-day retention = half a GB-month per GB.
  const logsStoredGbMonths = usage.logsGb * 0.5;
  // The free log allowance covers ingestion first; whatever is left covers storage.
  const logsAllowanceLeftGb = Math.max(0, free('logsIngestGb') - usage.logsGb);

  const cost: Record<Service, number> = {
    'LLM (Claude Haiku 5.5)':
      (llmMultiplier *
        (usage.llmInputTokens * p('llmInputPerMTok') +
          usage.llmOutputTokens * p('llmOutputPerMTok') +
          usage.llmCacheReadTokens * p('llmCacheReadPerMTok') +
          usage.llmCacheWriteTokens * p('llmCacheWrite5mPerMTok'))) /
      1_000_000,
    Lambda:
      billable(usage.lambdaRequests, free('lambdaRequests')) * p('lambdaRequest') +
      billable(usage.lambdaGbSeconds, free('lambdaGbSeconds')) * p('lambdaArmGbSecond'),
    DynamoDB:
      usage.ddbWriteUnits * p('ddbWriteRequestUnit') +
      usage.ddbReadUnits * p('ddbReadRequestUnit') +
      billable(usage.ddbStorageGb, free('ddbStorageGb')) * p('ddbStorageGbMonth') +
      usage.ddbPitrGb * p('ddbPitrGbMonth'),
    'API Gateway WebSocket': usage.wsMessages * p('wsMessage') + usage.wsConnectionMinutes * p('wsConnectionMinute'),
    'API Gateway HTTP': usage.httpApiRequests * p('httpApiRequest'),
    SQS: billable(usage.sqsRequests, free('sqsRequests')) * p('sqsRequest'),
    CloudFront:
      billable(usage.cloudFrontRequests, free('cloudFrontRequests')) * p('cloudFrontRequest') +
      billable(usage.cloudFrontGb, free('cloudFrontGbOut')) * p('cloudFrontGbOut'),
    'CloudWatch (logs, alarms)':
      billable(usage.logsGb, free('logsIngestGb')) * p('logsIngestGb') +
      billable(logsStoredGbMonths, logsAllowanceLeftGb) * p('logsStorageGbMonth') +
      billable(usage.alarms, free('cwAlarms')) * p('cwAlarmMonth') +
      billable(usage.customMetrics, free('cwCustomMetrics')) * p('cwCustomMetricMonth'),
    WAF: usage.wafWebAcls * p('wafWebAclMonth') + usage.wafRules * p('wafRuleMonth') + usage.wafRequests * p('wafRequest'),
    'Other (S3, KMS, egress, EventBridge)':
      usage.s3StorageGb * p('s3StorageGbMonth') +
      billable(usage.kmsRequests, free('kmsRequests')) * p('kmsRequest') +
      usage.kmsKeys * p('kmsKeyMonth') +
      billable(usage.dataTransferOutGb, free('dataTransferOutGb')) * p('dataTransferOutGb') +
      usage.scheduledInvocations * p('eventBridgeScheduledInvocation'),
  };
  return SERVICES.map((service) => ({ service, cost: cost[service] }));
}

export const totalCost = (lines: CostLine[]): number => lines.reduce((sum, l) => sum + l.cost, 0);

/** Lines sorted by cost (highest first), each with its share of the total; zero-cost lines dropped. */
export function topDrivers(lines: CostLine[], limit = 3): Array<CostLine & { share: number }> {
  const total = totalCost(lines);
  return lines
    .filter((l) => l.cost > 0)
    .sort((x, y) => y.cost - x.cost)
    .slice(0, limit)
    .map((l) => ({ ...l, share: l.cost / total }));
}

export interface ScenarioResult {
  scenario: Scenario;
  usage: Usage;
  /** Marginal list-price cost of one more meeting (no free tier, no fixed costs). */
  perMeeting: number;
  perMeetingLines: CostLine[];
  /** Whole month at list price. */
  monthlyWithoutFreeTier: number;
  linesWithoutFreeTier: CostLine[];
  /** Whole month after the always-free allowances. */
  monthlyWithFreeTier: number;
  linesWithFreeTier: CostLine[];
  /** Monthly list-price total divided by the number of meetings (fixed costs included). */
  perMeetingAllIn: number;
  topDrivers: Array<CostLine & { share: number }>;
}

export function computeScenario(model: CostModel, scenario: Scenario): ScenarioResult {
  const a = model.assumptions;
  const perMeetingLines = priceUsage(meetingUsage(a, scenario), model, { freeTier: false });
  const usage = monthlyUsage(a, scenario);
  const linesWithoutFreeTier = priceUsage(usage, model, { freeTier: false });
  const linesWithFreeTier = priceUsage(usage, model, { freeTier: true });
  const monthlyWithoutFreeTier = totalCost(linesWithoutFreeTier);
  return {
    scenario,
    usage,
    perMeeting: scenario.meetingsPerMonth > 0 ? totalCost(perMeetingLines) : 0,
    perMeetingLines,
    monthlyWithoutFreeTier,
    linesWithoutFreeTier,
    monthlyWithFreeTier: totalCost(linesWithFreeTier),
    linesWithFreeTier,
    perMeetingAllIn: scenario.meetingsPerMonth > 0 ? monthlyWithoutFreeTier / scenario.meetingsPerMonth : 0,
    topDrivers: topDrivers(linesWithoutFreeTier),
  };
}

/** The zero-meeting month. */
export function computeIdle(model: CostModel): ScenarioResult {
  return computeScenario(model, { name: 'idle', meetingsPerMonth: 0, durationMinutes: 60, viewers: 0 });
}

export interface Lever {
  name: string;
  /** Monthly list-price saving for the given scenario (positive = cheaper). */
  monthlySaving: number;
  note: string;
}

type AssumptionPatch = { [K in keyof Assumptions]?: Assumptions[K] extends object ? Partial<Assumptions[K]> : Assumptions[K] };

/** Copy of the model with some assumptions overridden (one level deep). */
export function withAssumptions(model: CostModel, patch: AssumptionPatch): CostModel {
  const assumptions = { ...model.assumptions } as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    const current = assumptions[key];
    assumptions[key] =
      typeof value === 'object' && value !== null && typeof current === 'object' ? { ...current, ...value } : value;
  }
  return { ...model, assumptions: assumptions as unknown as Assumptions };
}

/** The app's deploy-time pacing settings (CDK context flags of the same names; see README "Context flags"). */
export interface Tuning {
  pollIntervalSeconds?: number;
  summarizeMinChars?: number;
  summarizeMaxWaitSeconds?: number;
}

/** The app's defaults for `Tuning` (src/app/config.ts). */
export const DEFAULT_TUNING: Required<Tuning> = { pollIntervalSeconds: 15, summarizeMinChars: 600, summarizeMaxWaitSeconds: 60 };

/** Japanese speech as transcribed: ~300 characters per minute (the same figure the model's token estimates use). */
export const SPEECH_CHARS_PER_MINUTE = 300;

/**
 * Seconds between two summarizer calls of a meeting with continuous speech: a call is due once
 * `summarizeMinChars` of new transcript have accumulated or `summarizeMaxWaitSeconds` have passed,
 * whichever comes first, and it happens on the next poll (so it is a whole number of poll intervals).
 */
export function summarizeIntervalSeconds(tuning: Tuning, speechCharsPerMinute = SPEECH_CHARS_PER_MINUTE): number {
  const t = { ...DEFAULT_TUNING, ...tuning };
  const due = Math.min(t.summarizeMaxWaitSeconds, t.summarizeMinChars / (speechCharsPerMinute / 60));
  return Math.ceil(due / t.pollIntervalSeconds) * t.pollIntervalSeconds;
}

/** The model as it would be with the given pacing settings deployed (unset ones = the app defaults). */
export function withTuning(model: CostModel, tuning: Tuning, speechCharsPerMinute = SPEECH_CHARS_PER_MINUTE): CostModel {
  const t = { ...DEFAULT_TUNING, ...tuning };
  return withAssumptions(model, {
    tick: { pollIntervalSeconds: t.pollIntervalSeconds },
    summarize: { intervalSeconds: summarizeIntervalSeconds(t, speechCharsPerMinute) },
  });
}

/** What-if savings of the main cost-reduction levers for one scenario, largest first. */
export function costLevers(model: CostModel, scenario: Scenario): Lever[] {
  const base = computeScenario(model, scenario).monthlyWithoutFreeTier;
  const saving = (patch: AssumptionPatch): number =>
    base - computeScenario(withAssumptions(model, patch), scenario).monthlyWithoutFreeTier;
  const s = model.assumptions.summarize;
  const levers: Lever[] = [
    {
      name: `Summarize every ${s.intervalSeconds * 2} s instead of ${s.intervalSeconds} s`,
      monthlySaving: saving({ summarize: { intervalSeconds: s.intervalSeconds * 2 } }),
      note: `summarize.maxWaitSeconds=${s.intervalSeconds * 2}: halves LLM calls and broadcasts; board lags up to ${s.intervalSeconds * 2} s.`,
    },
    {
      name: 'Halve LLM output tokens (effort low / terser ops)',
      monthlySaving: saving({ summarize: { outputTokens: s.outputTokens / 2 } }),
      note: 'Output (incl. thinking) is 5x the input price; set output_config.effort to "low".',
    },
    {
      name: 'Cap board state sent to the model (-1,000 input tokens)',
      monthlySaving: saving({ summarize: { inputTokens: Math.max(0, s.inputTokens - 1000) } }),
      note: 'Collapse finished topics harder / send fewer tombstones.',
    },
    {
      name: 'Turn presence off (no shared cursors)',
      monthlySaving: saving({ presence: { activeShare: 0 } }),
      note: '-c presenceEnabled=false: no cursor/selection relay; the board itself is unaffected.',
    },
    {
      name: 'Turn AWS WAF off',
      monthlySaving: saving({ waf: { enabled: false } }),
      note: '-c wafEnabled=false: no per-IP rate limits and no managed rule groups at the edge; API Gateway throttling (shared by all callers) and the app limits remain.',
    },
    {
      name: 'Turn API Gateway access logs off',
      monthlySaving: saving({ accessLog: { enabled: false } }),
      note: '-c accessLogs=false: no record of who called which route when (source IP, route, status, latency).',
    },
    {
      name: 'Turn point-in-time recovery off',
      monthlySaving: saving({ storage: { pointInTimeRecovery: false } }),
      note: '-c pointInTimeRecovery=false: no restore to a point in the last 35 days after an accident.',
    },
    {
      name: 'Poll Notion every 30 s instead of 15 s',
      monthlySaving: saving({ tick: { pollIntervalSeconds: model.assumptions.tick.pollIntervalSeconds * 2 } }),
      note: 'pollIntervalSeconds=30: halves tick invocations, SQS and bookkeeping writes.',
    },
    {
      name: 'Tick Lambda at 256 MB instead of 512 MB',
      monthlySaving: saving({ tick: { memoryMb: model.assumptions.tick.memoryMb / 2 } }),
      note: 'I/O-bound work; only valid if duration does not grow.',
    },
    {
      name: 'Sweep every 5 min instead of every minute',
      monthlySaving: saving({ sweep: { rateMinutes: model.assumptions.sweep.rateMinutes * 5 } }),
      note: '-c sweepRateMinutes=5: webhooks stay the primary trigger; worst-case detection delay 5 min.',
    },
    {
      name: 'Disable the sweep (webhook-only detection)',
      monthlySaving: saving({ sweep: { rateMinutes: 0 } }),
      note: '-c sweepEnabled=false: removes most of the idle cost; a missed webhook means a missed meeting, and dead tick chains are no longer repaired.',
    },
  ];
  return levers.sort((x, y) => y.monthlySaving - x.monthlySaving);
}

// ---------------------------------------------------------------- validation + report

/** Throws with a list of every problem found; returns the model typed when it is usable. */
export function validateModel(input: unknown): CostModel {
  const problems: string[] = [];
  const m = (input ?? {}) as Record<string, any>;
  const checkPoints = (section: string, keys: readonly string[]): void => {
    const points = (m[section] ?? {}) as Record<string, any>;
    for (const key of keys) {
      const point = points[key];
      if (!point || typeof point.value !== 'number' || !Number.isFinite(point.value) || point.value < 0) {
        problems.push(`${section}.${key}.value must be a non-negative number`);
        continue;
      }
      if (typeof point.verified !== 'boolean') problems.push(`${section}.${key}.verified must be a boolean`);
      if (typeof point.source !== 'string' || point.source === '') problems.push(`${section}.${key}.source is required`);
      if (typeof point.asOf !== 'string' || point.asOf === '') problems.push(`${section}.${key}.asOf is required`);
      if (point.verified === false && !String(point.source).startsWith('unverified, from memory') && !point.note) {
        problems.push(`${section}.${key} is unverified and must say why in source or note`);
      }
    }
  };
  checkPoints('prices', PRICE_KEYS);
  checkPoints('freeTier', FREE_TIER_KEYS);
  if (!m.assumptions || typeof m.assumptions !== 'object') problems.push('assumptions is required');
  if (!Array.isArray(m.scenarios) || m.scenarios.length === 0) problems.push('scenarios must be a non-empty array');
  for (const s of Array.isArray(m.scenarios) ? m.scenarios : []) {
    for (const key of ['meetingsPerMonth', 'durationMinutes', 'viewers']) {
      if (typeof s?.[key] !== 'number' || s[key] < 0) problems.push(`scenario ${s?.name}: ${key} must be a non-negative number`);
    }
  }
  if (problems.length > 0) throw new Error(`Invalid cost model:\n- ${problems.join('\n- ')}`);
  return m as unknown as CostModel;
}

export function formatUsd(amount: number): string {
  const digits = Math.abs(amount) < 1 ? 4 : 2;
  return `$${amount.toFixed(digits)}`;
}

/** Plain-text table. The first column and any column listed in `leftAligned` are left-aligned. */
function table(headers: string[], rows: string[][], leftAligned: number[] = []): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const line = (cells: string[]): string =>
    cells
      .map((c, i) => (i === 0 || leftAligned.includes(i) ? c.padEnd(widths[i]!) : c.padStart(widths[i]!)))
      .join('  ')
      .trimEnd();
  return [line(headers), widths.map((w) => '-'.repeat(w)).join('  '), ...rows.map(line)].join('\n');
}

/** Human-readable report: scenario summary, per-service breakdown, drivers, levers, price provenance. */
export function formatReport(model: CostModel): string {
  const idle = computeIdle(model);
  const results = model.scenarios.map((s) => computeScenario(model, s));
  const all = [idle, ...results];
  const out: string[] = [];

  out.push(`meet-up cost model - ${model.region}, ${model.currency}, prices as of ${model.asOf} (list prices, excl. tax)`);
  out.push('');
  out.push('Monthly cost by scenario');
  out.push(
    table(
      ['scenario', 'meetings', 'min', 'viewers', 'per meeting', 'month (list)', 'month (free tier)', 'all-in / meeting'],
      all.map((r) => [
        r.scenario.name,
        String(r.scenario.meetingsPerMonth),
        r.scenario.meetingsPerMonth ? String(r.scenario.durationMinutes) : '-',
        r.scenario.meetingsPerMonth ? String(r.scenario.viewers) : '-',
        r.scenario.meetingsPerMonth ? formatUsd(r.perMeeting) : '-',
        formatUsd(r.monthlyWithoutFreeTier),
        formatUsd(r.monthlyWithFreeTier),
        r.scenario.meetingsPerMonth ? formatUsd(r.perMeetingAllIn) : '-',
      ]),
    ),
  );
  out.push('  per meeting      = marginal list-price cost of one more meeting');
  out.push('  month (free tier) = after always-free allowances only (sole workload in the account)');
  out.push('');

  out.push('Monthly cost by service (list price | with free tier)');
  out.push(
    table(
      ['service', ...all.map((r) => r.scenario.name)],
      SERVICES.map((service, i) => [
        service,
        ...all.map((r) => `${formatUsd(r.linesWithoutFreeTier[i]!.cost)} | ${formatUsd(r.linesWithFreeTier[i]!.cost)}`),
      ]),
    ),
  );
  out.push('');

  out.push('Top cost drivers (share of monthly list price)');
  for (const r of all) {
    const drivers = r.topDrivers.map((d) => `${d.service} ${(d.share * 100).toFixed(0)}%`).join(', ');
    out.push(`  ${r.scenario.name.padEnd(7)} ${drivers}`);
  }
  out.push('');

  const reference = model.scenarios.find((s) => s.name === 'medium') ?? model.scenarios[0]!;
  out.push(`Cost-reduction levers (monthly list-price saving, scenario "${reference.name}")`);
  out.push(
    table(
      ['lever', 'saving', 'note'],
      costLevers(model, reference).map((l) => [l.name, formatUsd(l.monthlySaving), l.note]),
      [2],
    )
      .split('\n')
      .map((l) => `  ${l}`)
      .join('\n'),
  );
  out.push('');

  const unverified = [
    ...PRICE_KEYS.filter((k) => !model.prices[k].verified).map((k) => `prices.${k}`),
    ...FREE_TIER_KEYS.filter((k) => !model.freeTier[k].verified).map((k) => `freeTier.${k}`),
  ];
  const verifiedCount = PRICE_KEYS.length + FREE_TIER_KEYS.length - unverified.length;
  out.push(`Price provenance: ${verifiedCount} verified against the AWS Price List API, ${unverified.length} not verified:`);
  for (const key of unverified) out.push(`  - ${key}`);
  return out.join('\n');
}
