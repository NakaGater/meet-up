import { describe, expect, it } from 'vitest';
import { RecordingLogger } from '../local/memory.js';
import { defaultConfig, tuningFromEnv, TUNING_LIMITS } from './config.js';

describe('defaultConfig', () => {
  it('provides the documented defaults', () => {
    expect(defaultConfig()).toEqual({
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
      maxTranscriptChars: 2000000,
      maxConnectionsPerMeeting: 50,
      maxLlmCallsPerMeeting: 600,
      maxOpsPerSecond: 20,
      maxEventsPerMeeting: 3000,
      deleteRowsPerCall: 4000,
      presenceEnabled: true,
      // Slack huddles are off unless a signing secret is configured.
      slackSigningSecret: '',
      slackTeamId: '',
      slackAppId: '',
      // Fourth audit, S7: at most this many live boards of huddles, in all and per channel.
      maxLiveHuddles: 20,
      maxLiveHuddlesPerChannel: 3,
      // Notion: results are written back to the page; the board is not embedded until that is switched on.
      notionResultsEnabled: true,
      notionEmbedEnabled: false,
      // Stage 3: the deployment's own Notion workspace is not named; an org other than the default one has at most 10 live boards.
      notionWorkspaceId: '',
      maxLiveMeetingsPerOrg: 10,
      // Usage metering: no system-wide cap on metered AI hours unless an operator sets one.
      monthlyAiHoursCap: 0,
      // Security review: no brake on new accounts unless an operator sets one; at most 100 live boards of all accounts together.
      maxSignupsPerDay: 0,
      maxLiveAccountMeetings: 100,
    });
  });

  it('lets callers override single settings', () => {
    expect(defaultConfig({ adminKey: 'k', pollIntervalSeconds: 5 })).toMatchObject({
      adminKey: 'k',
      pollIntervalSeconds: 5,
      contextChars: 1500,
    });
  });
});

describe('tuningFromEnv', () => {
  const DEFAULTS = { pollIntervalSeconds: 15, summarize: { minChars: 600, maxWaitSeconds: 60 }, maxLiveHuddles: 20, maxLiveHuddlesPerChannel: 3, maxLiveMeetingsPerOrg: 10, monthlyAiHoursCap: 0, maxSignupsPerDay: 0, maxLiveAccountMeetings: 100 };

  function tune(env: Parameters<typeof tuningFromEnv>[0]) {
    const log = new RecordingLogger();
    return { tuning: tuningFromEnv(env, log), warnings: log.entries };
  }

  it('keeps the defaults, silently, when nothing is set', () => {
    expect(tune({})).toEqual({ tuning: DEFAULTS, warnings: [] });
    expect(tune({ POLL_INTERVAL_SECONDS: '', SUMMARIZE_MIN_CHARS: '', SUMMARIZE_MAX_WAIT_SECONDS: '', MAX_LIVE_HUDDLES: '', MAX_LIVE_HUDDLES_PER_CHANNEL: '', MAX_LIVE_MEETINGS_PER_ORG: '', MONTHLY_AI_HOURS_CAP: '', MAX_SIGNUPS_PER_DAY: '', MAX_LIVE_ACCOUNT_MEETINGS: '' })).toEqual({
      tuning: DEFAULTS,
      warnings: [],
    });
  });

  it('reads each setting from its own variable', () => {
    expect(tune({ POLL_INTERVAL_SECONDS: '30', SUMMARIZE_MIN_CHARS: '800', SUMMARIZE_MAX_WAIT_SECONDS: '120' })).toEqual({
      tuning: { ...DEFAULTS, pollIntervalSeconds: 30, summarize: { minChars: 800, maxWaitSeconds: 120 } },
      warnings: [],
    });
    expect(tune({ MAX_LIVE_HUDDLES: '50', MAX_LIVE_HUDDLES_PER_CHANNEL: '5' })).toEqual({ tuning: { ...DEFAULTS, maxLiveHuddles: 50, maxLiveHuddlesPerChannel: 5 }, warnings: [] });
    expect(tune({ MAX_LIVE_HUDDLES: '7' }).tuning).toEqual({ ...DEFAULTS, maxLiveHuddles: 7 });
    expect(tune({ MAX_LIVE_MEETINGS_PER_ORG: '4' })).toEqual({ tuning: { ...DEFAULTS, maxLiveMeetingsPerOrg: 4 }, warnings: [] });
    expect(tune({ MONTHLY_AI_HOURS_CAP: '500' })).toEqual({ tuning: { ...DEFAULTS, monthlyAiHoursCap: 500 }, warnings: [] });
    expect(tune({ MAX_SIGNUPS_PER_DAY: '30' })).toEqual({ tuning: { ...DEFAULTS, maxSignupsPerDay: 30 }, warnings: [] });
    expect(tune({ MAX_LIVE_ACCOUNT_MEETINGS: '40' })).toEqual({ tuning: { ...DEFAULTS, maxLiveAccountMeetings: 40 }, warnings: [] });
    expect(tune({ MAX_LIVE_HUDDLES_PER_CHANNEL: '1' }).tuning).toEqual({ ...DEFAULTS, maxLiveHuddlesPerChannel: 1 });
    expect(tune({ POLL_INTERVAL_SECONDS: '60' }).tuning).toEqual({ ...DEFAULTS, pollIntervalSeconds: 60 });
    expect(tune({ SUMMARIZE_MIN_CHARS: '1000' }).tuning.summarize).toEqual({ minChars: 1000, maxWaitSeconds: 60 });
    expect(tune({ SUMMARIZE_MAX_WAIT_SECONDS: '90' }).tuning.summarize).toEqual({ minChars: 600, maxWaitSeconds: 90 });
  });

  it('accepts the documented ranges, ends included', () => {
    expect(TUNING_LIMITS).toEqual({
      POLL_INTERVAL_SECONDS: { min: 5, max: 900 },
      SUMMARIZE_MIN_CHARS: { min: 1, max: 3600 },
      SUMMARIZE_MAX_WAIT_SECONDS: { min: 1, max: 3600 },
      MAX_LIVE_HUDDLES: { min: 1, max: 1000 },
      MAX_LIVE_HUDDLES_PER_CHANNEL: { min: 1, max: 1000 },
      MAX_LIVE_MEETINGS_PER_ORG: { min: 1, max: 1000 },
      MONTHLY_AI_HOURS_CAP: { min: 1, max: 1_000_000 },
      MAX_SIGNUPS_PER_DAY: { min: 1, max: 100_000 },
      MAX_LIVE_ACCOUNT_MEETINGS: { min: 1, max: 10_000 },
    });
    expect(tune({ POLL_INTERVAL_SECONDS: '5', SUMMARIZE_MIN_CHARS: '1', SUMMARIZE_MAX_WAIT_SECONDS: '1', MAX_LIVE_HUDDLES: '1', MAX_LIVE_HUDDLES_PER_CHANNEL: '1', MAX_LIVE_MEETINGS_PER_ORG: '1', MONTHLY_AI_HOURS_CAP: '1', MAX_SIGNUPS_PER_DAY: '1', MAX_LIVE_ACCOUNT_MEETINGS: '1' })).toEqual({
      tuning: { pollIntervalSeconds: 5, summarize: { minChars: 1, maxWaitSeconds: 1 }, maxLiveHuddles: 1, maxLiveHuddlesPerChannel: 1, maxLiveMeetingsPerOrg: 1, monthlyAiHoursCap: 1, maxSignupsPerDay: 1, maxLiveAccountMeetings: 1 },
      warnings: [],
    });
    expect(tune({ POLL_INTERVAL_SECONDS: '900', SUMMARIZE_MIN_CHARS: '3600', SUMMARIZE_MAX_WAIT_SECONDS: '3600', MAX_LIVE_HUDDLES: '1000', MAX_LIVE_HUDDLES_PER_CHANNEL: '1000', MAX_LIVE_MEETINGS_PER_ORG: '1000', MONTHLY_AI_HOURS_CAP: '1000000', MAX_SIGNUPS_PER_DAY: '100000', MAX_LIVE_ACCOUNT_MEETINGS: '10000' })).toEqual({
      tuning: { pollIntervalSeconds: 900, summarize: { minChars: 3600, maxWaitSeconds: 3600 }, maxLiveHuddles: 1000, maxLiveHuddlesPerChannel: 1000, maxLiveMeetingsPerOrg: 1000, monthlyAiHoursCap: 1_000_000, maxSignupsPerDay: 100_000, maxLiveAccountMeetings: 10_000 },
      warnings: [],
    });
  });

  it.each([
    ['POLL_INTERVAL_SECONDS', '4', 5, 900, 15],
    ['POLL_INTERVAL_SECONDS', '901', 5, 900, 15],
    ['POLL_INTERVAL_SECONDS', '30.5', 5, 900, 15],
    ['POLL_INTERVAL_SECONDS', 'fast', 5, 900, 15],
    ['POLL_INTERVAL_SECONDS', '-30', 5, 900, 15],
    ['SUMMARIZE_MIN_CHARS', '0', 1, 3600, 600],
    ['SUMMARIZE_MIN_CHARS', '3601', 1, 3600, 600],
    ['SUMMARIZE_MAX_WAIT_SECONDS', '0', 1, 3600, 60],
    ['SUMMARIZE_MAX_WAIT_SECONDS', '3601', 1, 3600, 60],
    ['SUMMARIZE_MAX_WAIT_SECONDS', '1.5', 1, 3600, 60],
    ['MAX_LIVE_HUDDLES', '0', 1, 1000, 20],
    ['MAX_LIVE_HUDDLES', '1001', 1, 1000, 20],
    ['MAX_LIVE_HUDDLES_PER_CHANNEL', '0', 1, 1000, 3],
    ['MAX_LIVE_HUDDLES_PER_CHANNEL', '1001', 1, 1000, 3],
    ['MAX_LIVE_MEETINGS_PER_ORG', '0', 1, 1000, 10],
    ['MAX_LIVE_MEETINGS_PER_ORG', '1001', 1, 1000, 10],
    // (An ignored cap is NO cap: the warning is all that says so.)
    ['MONTHLY_AI_HOURS_CAP', '0', 1, 1_000_000, 0],
    ['MONTHLY_AI_HOURS_CAP', '1000001', 1, 1_000_000, 0],
    ['MONTHLY_AI_HOURS_CAP', '2.5', 1, 1_000_000, 0],
    ['MAX_SIGNUPS_PER_DAY', '0', 1, 100_000, 0],
    ['MAX_SIGNUPS_PER_DAY', '100001', 1, 100_000, 0],
    ['MAX_LIVE_ACCOUNT_MEETINGS', '0', 1, 10_000, 100],
    ['MAX_LIVE_ACCOUNT_MEETINGS', '10001', 1, 10_000, 100],
  ] as const)('falls back to the default with a warning for %s=%s', (name, value, min, max, fallback) => {
    const { tuning, warnings } = tune({ [name]: value });
    expect(tuning).toEqual(DEFAULTS);
    expect(warnings).toEqual([{ level: 'warn', message: expect.any(String), data: { name, value, min, max, default: fallback } }]);
  });

  it('judges every variable on its own', () => {
    const { tuning, warnings } = tune({ POLL_INTERVAL_SECONDS: '1', SUMMARIZE_MIN_CHARS: '200', SUMMARIZE_MAX_WAIT_SECONDS: 'soon' });
    expect(tuning).toEqual({ ...DEFAULTS, summarize: { minChars: 200, maxWaitSeconds: 60 } });
    expect(warnings.map((entry) => entry.data?.name)).toEqual(['POLL_INTERVAL_SECONDS', 'SUMMARIZE_MAX_WAIT_SECONDS']);
  });
});
