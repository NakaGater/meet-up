/**
 * Deployment-time configuration, resolved from CDK context (`-c key=value` or cdk.json).
 * Context values given on the command line are always strings, so everything is parsed defensively.
 */
export interface StackConfig {
  /** DynamoDB point-in-time recovery. Off by default: PITR is billed per GB-month. */
  pointInTimeRecovery: boolean;
  /** Create the EventBridge schedule that runs the sweep Lambda. */
  sweepEnabled: boolean;
  /** Sweep period in minutes (EventBridge minimum is 1). */
  sweepRateMinutes: number;
  llmProvider: string;
  llmModel?: string;
  bedrockRegion?: string;
  /** Monthly AWS Budgets limit in USD. The budget is only created when `budgetEmail` is set. */
  budgetUsd: number;
  budgetEmail?: string;
  /** API Gateway HTTP API default-stage throttling (requests/second and burst). */
  httpRateLimit: number;
  httpBurstLimit: number;
  /** WebSocket stage throttling. */
  wsRateLimit: number;
  wsBurstLimit: number;
  /** Days after which meeting data expires from DynamoDB (TTL). 0 = keep forever. */
  retentionDays: number;
  /**
   * App pacing, passed to the Lambdas as POLL_INTERVAL_SECONDS / SUMMARIZE_MIN_CHARS /
   * SUMMARIZE_MAX_WAIT_SECONDS. Unset = the app's own default (15 s / 400 chars / 45 s).
   */
  pollIntervalSeconds?: number;
  summarizeMinChars?: number;
  summarizeMaxWaitSeconds?: number;
}

/** Accepted ranges of the pacing settings (the same ones the app enforces; 900 s is the longest SQS delay). */
export const TUNING_RANGES = {
  pollIntervalSeconds: { min: 5, max: 900 },
  summarizeMinChars: { min: 1, max: 3600 },
  summarizeMaxWaitSeconds: { min: 1, max: 3600 },
} as const;

export const DEFAULT_CONFIG: StackConfig = {
  pointInTimeRecovery: false,
  sweepEnabled: true,
  sweepRateMinutes: 1,
  llmProvider: 'bedrock',
  budgetUsd: 10,
  httpRateLimit: 20,
  httpBurstLimit: 50,
  wsRateLimit: 20,
  wsBurstLimit: 50,
  retentionDays: 90,
};

type Lookup = (key: string) => unknown;

function bool(value: unknown, fallback: boolean, key: string): boolean {
  if (value === undefined || value === null || value === '') return fallback;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  throw new Error(`context "${key}" must be true or false, got ${JSON.stringify(value)}`);
}

function positive(value: unknown, fallback: number, key: string): number {
  if (value === undefined || value === null || value === '') return fallback;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`context "${key}" must be a positive number, got ${JSON.stringify(value)}`);
  }
  return n;
}

function nonNegative(value: unknown, fallback: number, key: string): number {
  if (value === undefined || value === null || value === '') return fallback;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`context "${key}" must be a number >= 0, got ${JSON.stringify(value)}`);
  }
  return n;
}

function positiveInt(value: unknown, fallback: number, key: string): number {
  const n = positive(value, fallback, key);
  if (!Number.isInteger(n)) throw new Error(`context "${key}" must be an integer, got ${JSON.stringify(value)}`);
  return n;
}

/** A whole number within the range of a pacing setting, or undefined when the context value is unset. */
function optionalTuning(value: unknown, key: keyof typeof TUNING_RANGES): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const { min, max } = TUNING_RANGES[key];
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`context "${key}" must be a whole number from ${min} to ${max}, got ${JSON.stringify(value)}`);
  }
  return n;
}

function optionalString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const s = String(value).trim();
  return s === '' ? undefined : s;
}

/** Build a StackConfig from a context lookup (e.g. `(k) => app.node.tryGetContext(k)`). */
export function configFromContext(get: Lookup): StackConfig {
  const d = DEFAULT_CONFIG;
  return {
    pointInTimeRecovery: bool(get('pointInTimeRecovery'), d.pointInTimeRecovery, 'pointInTimeRecovery'),
    sweepEnabled: bool(get('sweepEnabled'), d.sweepEnabled, 'sweepEnabled'),
    sweepRateMinutes: positiveInt(get('sweepRateMinutes'), d.sweepRateMinutes, 'sweepRateMinutes'),
    llmProvider: optionalString(get('llmProvider')) ?? d.llmProvider,
    llmModel: optionalString(get('llmModel')),
    bedrockRegion: optionalString(get('bedrockRegion')),
    budgetUsd: positive(get('budgetUsd'), d.budgetUsd, 'budgetUsd'),
    budgetEmail: optionalString(get('budgetEmail')),
    httpRateLimit: positive(get('httpRateLimit'), d.httpRateLimit, 'httpRateLimit'),
    httpBurstLimit: positiveInt(get('httpBurstLimit'), d.httpBurstLimit, 'httpBurstLimit'),
    wsRateLimit: positive(get('wsRateLimit'), d.wsRateLimit, 'wsRateLimit'),
    wsBurstLimit: positiveInt(get('wsBurstLimit'), d.wsBurstLimit, 'wsBurstLimit'),
    retentionDays: nonNegative(get('retentionDays'), d.retentionDays, 'retentionDays'),
    pollIntervalSeconds: optionalTuning(get('pollIntervalSeconds'), 'pollIntervalSeconds'),
    summarizeMinChars: optionalTuning(get('summarizeMinChars'), 'summarizeMinChars'),
    summarizeMaxWaitSeconds: optionalTuning(get('summarizeMaxWaitSeconds'), 'summarizeMaxWaitSeconds'),
  };
}
