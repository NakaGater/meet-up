import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  FREE_TIER_KEYS,
  PRICE_KEYS,
  DEFAULT_TUNING,
  SERVICES,
  addUsage,
  computeIdle,
  computeScenario,
  costLevers,
  emptyUsage,
  formatReport,
  formatUsd,
  idleUsage,
  llmCallsPerMeeting,
  meetingUsage,
  monthlyUsage,
  priceUsage,
  scaleUsage,
  storageGb,
  presenceMessagesPerMeeting,
  summarizeIntervalSeconds,
  sweepInvocationsPerMonth,
  ticksPerMeeting,
  topDrivers,
  totalCost,
  validateModel,
  withAssumptions,
  withTuning,
  type CostLine,
  type CostModel,
  type Service,
} from '../lib/cost.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const loadRealModel = (): CostModel =>
  validateModel(JSON.parse(readFileSync(path.resolve(here, '../../docs/cost-model.json'), 'utf8')));

const cost = (lines: CostLine[], service: Service): number => lines.find((l) => l.service === service)!.cost;

/**
 * A model with round numbers so every expectation below can be checked by hand.
 * Every unit price is 1 (LLM: 1 per million tokens) unless a test overrides it.
 */
function unitModel(): CostModel {
  const point = (value: number) => ({ value, unit: 'x', verified: true, source: 'test', asOf: '2026-01-01' });
  return {
    currency: 'USD',
    region: 'test',
    asOf: '2026-01-01',
    prices: Object.fromEntries(PRICE_KEYS.map((k) => [k, point(1)])) as CostModel['prices'],
    freeTier: Object.fromEntries(FREE_TIER_KEYS.map((k) => [k, point(0)])) as CostModel['freeTier'],
    assumptions: {
      daysPerMonth: 30,
      tick: { pollIntervalSeconds: 15, lambdaSeconds: 2, memoryMb: 512, sqsRequestsPerMessage: 3, ddbReadUnits: 3, ddbWriteUnits: 2, logKb: 0 },
      summarize: {
        intervalSeconds: 60,
        cachedPrefixTokens: 1000,
        inputTokens: 2000,
        outputTokens: 500,
        cacheWritesPerMeeting: 1,
        extraLambdaSeconds: 4,
        ddbReadUnits: 1,
        ddbWriteUnits: 8,
        patchKb: 0,
      },
      llm: { endpointPriceMultiplier: 1 },
      humanEdit: { perMeetingHour: 30, ddbReadUnits: 1, ddbWriteUnits: 4, patchKb: 0 },
      httpRequest: { lambdaSeconds: 1, memoryMb: 1024, responseKb: 0, logKb: 0 },
      // Off in the unit model (activeShare 0) so the hand-checked figures below stay simple; see 'presence'.
      presence: { activeShare: 0, messagesPerSecond: 1, messageKb: 0, lambdaSeconds: 1, ddbReadUnits: 2, ddbWriteUnits: 3, logKb: 0 },
      viewer: {
        apiRequests: 3,
        ddbReadUnitsPerApiRequest: 2,
        wsConnects: 1,
        wsInvocationsPerConnect: 2,
        wsMessagesPerConnect: 0,
        wsLambdaSeconds: 1,
        wsMemoryMb: 1024,
        wsDdbWriteUnitsPerConnect: 4,
        wsDdbReadUnitsPerConnect: 1,
        spaRequests: 5,
        spaMb: 0,
      },
      webhook: { perMeetingHour: 10, lambdaSeconds: 2, ddbReadUnits: 2 },
      sweep: { rateMinutes: 1, lambdaSeconds: 1, memoryMb: 256, ddbReadUnits: 10, logKb: 0 },
      // No key and no connection of an org in the unit model so the hand-checked figures below stay simple; see 'the orgs' connections'.
      idle: { sqsEmptyReceivesPerMonth: 1000, kmsRequestsPerMonth: 100, kmsKeys: 0, s3StorageGb: 0, alarms: 0, customMetrics: 0 },
      connections: { kmsRequestsPerMeetingHour: 0 },
      storage: { ddbKbPerMeetingHour: 1024, retentionMonths: 12, pointInTimeRecovery: false },
      // Off in the unit model so the hand-checked figures below stay simple; see 'WAF and access logs'.
      waf: { enabled: false, rules: 7 },
      accessLog: { enabled: false, lineKb: 1024 },
    },
    scenarios: [{ name: 'only', meetingsPerMonth: 10, durationMinutes: 60, viewers: 4 }],
  };
}

describe('meeting cadence', () => {
  const a = unitModel().assumptions;

  it('a 60-minute meeting polled every 15 s has 240 ticks; 30 minutes has 120', () => {
    expect(ticksPerMeeting(a, 60)).toBe(240);
    expect(ticksPerMeeting(a, 30)).toBe(120);
  });

  it('summarizing every 60 s gives 60 LLM calls per hour (every 45 s gave 80)', () => {
    const every60 = withAssumptions(unitModel(), { summarize: { intervalSeconds: 60 } }).assumptions;
    expect(llmCallsPerMeeting(every60, 60)).toBe(60);
    const every45 = withAssumptions(unitModel(), { summarize: { intervalSeconds: 45 } }).assumptions;
    expect(llmCallsPerMeeting(every45, 60)).toBe(80);
    expect(llmCallsPerMeeting(a, 60)).toBe(60);
  });

  it('a rate(1 minute) sweep runs 43,200 times in a 30-day month, 8,640 at 5 minutes, never when disabled', () => {
    expect(sweepInvocationsPerMonth(a)).toBe(43_200);
    expect(sweepInvocationsPerMonth({ ...a, sweep: { ...a.sweep, rateMinutes: 5 } })).toBe(8_640);
    expect(sweepInvocationsPerMonth({ ...a, sweep: { ...a.sweep, rateMinutes: 0 } })).toBe(0);
  });
});

describe('meetingUsage', () => {
  const a = unitModel().assumptions;
  const u = meetingUsage(a, { durationMinutes: 60, viewers: 4 });

  it('counts one Lambda invocation per tick, HTTP request and WebSocket connect/disconnect', () => {
    // 240 ticks + (30 edits + 10 webhooks + 4x3 viewer reads) + 4 viewers x 1 connect x 2
    expect(u.lambdaRequests).toBe(240 + 52 + 8);
    expect(u.httpApiRequests).toBe(52);
  });

  it('adds up Lambda GB-seconds from every function at its own memory size', () => {
    // ticks 240x2sx0.5 + LLM 60x4sx0.5 + http (30+12)x1sx1 + webhooks 10x2sx1 + ws 8x1sx1
    expect(u.lambdaGbSeconds).toBe(240 + 120 + 42 + 20 + 8);
  });

  it('sends three SQS requests per tick', () => {
    expect(u.sqsRequests).toBe(720);
  });

  it('bills LLM tokens per call, writing the cached prefix once and reading it afterwards', () => {
    expect(u.llmCalls).toBe(60);
    expect(u.llmInputTokens).toBe(120_000);
    expect(u.llmOutputTokens).toBe(30_000);
    expect(u.llmCacheWriteTokens).toBe(1_000);
    expect(u.llmCacheReadTokens).toBe(59_000);
  });

  it('pushes every AI patch and every human edit to every viewer', () => {
    expect(u.wsMessages).toBe((60 + 30) * 4);
    expect(u.wsConnectionMinutes).toBe(240);
  });

  it('sums DynamoDB units across ticks, summaries, edits, webhooks and viewers', () => {
    // writes: ticks 240x2 + summaries 60x8 + edits 30x4 + connects 4x4
    expect(u.ddbWriteUnits).toBe(480 + 480 + 120 + 16);
    // reads: ticks 240x3 + summaries 60x1 + edits 30x1 + webhooks 10x2 + viewer reads 12x2 + connects 4x1
    expect(u.ddbReadUnits).toBe(720 + 60 + 30 + 20 + 24 + 4);
  });

  it('routes SPA, API and WebSocket handshakes through CloudFront', () => {
    // 52 API requests + 4 viewers x 5 SPA requests + 4 WebSocket connects
    expect(u.cloudFrontRequests).toBe(52 + 4 * 5 + 4);
  });

  it('counts the invocations and messages of the WebSocket auth exchange per connect', () => {
    const v2 = withAssumptions(unitModel(), { viewer: { wsConnects: 2, wsInvocationsPerConnect: 3, wsMessagesPerConnect: 2 } }).assumptions;
    const m = meetingUsage(v2, { durationMinutes: 60, viewers: 4 });
    // 8 connects x 3 invocations ($connect, auth, $disconnect) instead of 4 x 2
    expect(m.lambdaRequests).toBe(240 + 52 + 24);
    expect(m.lambdaGbSeconds).toBe(240 + 120 + 42 + 20 + 24);
    // patches as before + 8 connects x (auth + auth_ok)
    expect(m.wsMessages).toBe((60 + 30) * 4 + 16);
    expect(m.cloudFrontRequests).toBe(52 + 4 * 5 + 8);
    expect(m.ddbWriteUnits).toBe(480 + 480 + 120 + 8 * 4);
  });

  it('scales with meeting length and audience', () => {
    const half = meetingUsage(a, { durationMinutes: 30, viewers: 4 });
    expect(half.llmCalls).toBe(30);
    expect(half.sqsRequests).toBe(360);
    expect(half.wsConnectionMinutes).toBe(120);
    const noViewers = meetingUsage(a, { durationMinutes: 60, viewers: 0 });
    expect(noViewers.wsMessages).toBe(0);
    expect(noViewers.wsConnectionMinutes).toBe(0);
    expect(noViewers.llmCalls).toBe(60); // summarization does not depend on the audience
  });

  it('converts payload sizes to GB (logs, egress, CloudFront)', () => {
    const sized = withAssumptions(unitModel(), {
      tick: { logKb: 1024 },
      summarize: { patchKb: 1024 },
      viewer: { spaMb: 512 },
    }).assumptions;
    const s = meetingUsage(sized, { durationMinutes: 60, viewers: 4 });
    expect(s.logsGb).toBeCloseTo(240 / 1024, 10); // 240 ticks x 1 MB
    // WebSocket frames leave through CloudFront: 4 viewers x 512 MB of SPA + 60 patches x 4 viewers x 1 MB
    expect(s.cloudFrontGb).toBeCloseTo(2 + (60 * 4) / 1024, 10);
    expect(s.dataTransferOutGb).toBe(0);
  });
});

describe('presence', () => {
  const on = withAssumptions(unitModel(), {
    presence: { activeShare: 0.1, messagesPerSecond: 1, messageKb: 1024, lambdaSeconds: 2, ddbReadUnits: 2, ddbWriteUnits: 3, logKb: 1024 },
  }).assumptions;
  const off = unitModel().assumptions;

  it('each participant sends one message per second during the active share of the meeting', () => {
    expect(presenceMessagesPerMeeting(on, { durationMinutes: 60, viewers: 4 })).toBe(1440); // 4 x 3600 s x 10%
    expect(presenceMessagesPerMeeting(on, { durationMinutes: 30, viewers: 8 })).toBe(1440);
    expect(presenceMessagesPerMeeting(off, { durationMinutes: 60, viewers: 4 })).toBe(0);
  });

  it('every message is billed once coming in and once per other participant going out, and runs the ws function once', () => {
    const base = meetingUsage(off, { durationMinutes: 60, viewers: 4 });
    const u = meetingUsage(on, { durationMinutes: 60, viewers: 4 });
    expect(u.wsMessages - base.wsMessages).toBe(1440 + 1440 * 3);
    expect(u.lambdaRequests - base.lambdaRequests).toBe(1440);
    expect(u.lambdaGbSeconds - base.lambdaGbSeconds).toBe(1440 * 2 * 1); // 2 s at 1024 MB
    expect(u.ddbReadUnits - base.ddbReadUnits).toBe(2880);
    expect(u.cloudFrontGb - base.cloudFrontGb).toBeCloseTo((1440 * 3) / 1024, 10); // relayed copies x 1 MB
    expect(u.logsGb - base.logsGb).toBeCloseTo(1440 / 1024, 10);
    // Third audit, R1: the frame counter is a write on the sender's connection row; nothing else is stored.
    expect(u.ddbWriteUnits - base.ddbWriteUnits).toBe(1440 * 3);
    expect(u.httpApiRequests).toBe(base.httpApiRequests);
    expect(u.sqsRequests).toBe(base.sqsRequests);
  });

  it('a single participant relays to nobody; without participants there is no presence at all', () => {
    const alone = meetingUsage(on, { durationMinutes: 60, viewers: 1 });
    const aloneOff = meetingUsage(off, { durationMinutes: 60, viewers: 1 });
    expect(alone.wsMessages - aloneOff.wsMessages).toBe(360);
    expect(alone.cloudFrontGb).toBe(aloneOff.cloudFrontGb);
    expect(meetingUsage(on, { durationMinutes: 60, viewers: 0 }).wsMessages).toBe(0);
  });
});

describe('idleUsage / monthlyUsage', () => {
  const model = unitModel();
  const a = model.assumptions;

  it('idle usage is the sweep schedule plus queue polling and nothing meeting-related', () => {
    const idle = idleUsage(a);
    expect(idle.lambdaRequests).toBe(43_200);
    expect(idle.scheduledInvocations).toBe(43_200);
    expect(idle.lambdaGbSeconds).toBe(10_800); // 43,200 x 1 s x 0.25 GB
    expect(idle.ddbReadUnits).toBe(432_000);
    expect(idle.sqsRequests).toBe(1_000);
    expect(idle.kmsRequests).toBe(100);
    expect(idle.llmCalls).toBe(0);
    expect(idle.wsMessages).toBe(0);
    expect(idle.httpApiRequests).toBe(0);
    expect(idle.alarms).toBe(0);
  });

  describe("the orgs' connections", () => {
    it('hold one customer-managed key for the month, whether or not there are meetings', () => {
      expect(idleUsage(a).kmsKeys).toBe(0);
      const withKey = withAssumptions(model, { idle: { kmsKeys: 1 } }).assumptions;
      expect(idleUsage(withKey).kmsKeys).toBe(1);
      expect(idleUsage(withKey).kmsRequests).toBe(100);
      expect(meetingUsage(withKey, { durationMinutes: 60, viewers: 4 }).kmsKeys).toBe(0);
      expect(monthlyUsage(withKey, { name: 'x', meetingsPerMonth: 10, durationMinutes: 60, viewers: 4 }).kmsKeys).toBe(1);
    });

    it('cost KMS requests per hour a meeting runs, and none in a month without meetings', () => {
      expect(meetingUsage(a, { durationMinutes: 60, viewers: 4 }).kmsRequests).toBe(0);
      const connected = withAssumptions(model, { connections: { kmsRequestsPerMeetingHour: 24 } }).assumptions;
      expect(meetingUsage(connected, { durationMinutes: 60, viewers: 4 }).kmsRequests).toBe(24);
      expect(meetingUsage(connected, { durationMinutes: 30, viewers: 0 }).kmsRequests).toBe(12);
      expect(idleUsage(connected).kmsRequests).toBe(100);
      // 10 one-hour meetings x 24 + the 100 always-on requests
      expect(monthlyUsage(connected, { name: 'x', meetingsPerMonth: 10, durationMinutes: 60, viewers: 4 }).kmsRequests).toBe(340);
    });
  });

  it('idle usage includes the alarms and custom metrics of the stack', () => {
    const idle = idleUsage(withAssumptions(model, { idle: { alarms: 7, customMetrics: 1 } }).assumptions);
    expect(idle.alarms).toBe(7);
    expect(idle.customMetrics).toBe(1);
  });

  it('point-in-time recovery is billed on the retained table size, only when it is on', () => {
    const scenario = model.scenarios[0]!;
    expect(monthlyUsage(a, scenario).ddbPitrGb).toBe(0);
    const pitr = withAssumptions(model, { storage: { pointInTimeRecovery: true } }).assumptions;
    expect(monthlyUsage(pitr, scenario).ddbPitrGb).toBeCloseTo(120 / 1024, 12);
    expect(monthlyUsage(pitr, scenario).ddbStorageGb).toBeCloseTo(120 / 1024, 12);
  });

  it('a month is idle usage plus N meetings plus retained storage', () => {
    const scenario = model.scenarios[0]!;
    const month = monthlyUsage(a, scenario);
    const expected = addUsage(idleUsage(a), scaleUsage(meetingUsage(a, scenario), 10));
    expect(month.lambdaRequests).toBe(expected.lambdaRequests);
    expect(month.llmOutputTokens).toBe(300_000);
    expect(month.sqsRequests).toBe(1_000 + 7_200);
    // 10 meetings/month x 12 months retained x 1 MB each
    expect(storageGb(a, scenario)).toBeCloseTo(120 / 1024, 12);
    expect(month.ddbStorageGb).toBeCloseTo(120 / 1024, 12);
  });

  it('a zero-meeting month equals idle usage', () => {
    expect(monthlyUsage(a, { name: 'none', meetingsPerMonth: 0, durationMinutes: 60, viewers: 9 })).toEqual(idleUsage(a));
  });

  it('usage helpers add and scale every field', () => {
    const one = { ...emptyUsage(), lambdaRequests: 2, llmCalls: 3 };
    expect(addUsage(one, one).lambdaRequests).toBe(4);
    expect(scaleUsage(one, 5).llmCalls).toBe(15);
    expect(addUsage()).toEqual(emptyUsage());
  });
});

describe('WAF and access logs (second audit)', () => {
  const model = unitModel();
  const meeting = { durationMinutes: 60, viewers: 4 };

  it('are nothing when off', () => {
    const u = meetingUsage(model.assumptions, meeting);
    expect(u.wafRequests).toBe(0);
    expect(u.logsGb).toBe(0);
    const idle = idleUsage(model.assumptions);
    expect([idle.wafWebAcls, idle.wafRules, idle.wafRequests]).toEqual([0, 0, 0]);
  });

  it('WAF: one web ACL and its rules all month, and every CloudFront request inspected once', () => {
    const a = withAssumptions(model, { waf: { enabled: true } }).assumptions;
    const idle = idleUsage(a);
    expect([idle.wafWebAcls, idle.wafRules, idle.wafRequests]).toEqual([1, 7, 0]);
    const u = meetingUsage(a, meeting);
    expect(u.wafRequests).toBe(u.cloudFrontRequests);
    // 30 edits + 10 webhooks + 4 viewers x (3 API reads + 5 SPA files + 1 handshake)
    expect(u.wafRequests).toBe(30 + 10 + 4 * 9);
    const month = monthlyUsage(a, model.scenarios[0]!);
    expect([month.wafWebAcls, month.wafRules, month.wafRequests]).toEqual([1, 7, 760]);
  });

  it('WAF is priced per web ACL, per rule and per request, without any allowance', () => {
    const priced = unitModel();
    priced.prices.wafWebAclMonth.value = 5;
    priced.prices.wafRuleMonth.value = 2;
    priced.prices.wafRequest.value = 3;
    const usage = { ...emptyUsage(), wafWebAcls: 1, wafRules: 7, wafRequests: 100 };
    expect(cost(priceUsage(usage, priced, { freeTier: false }), 'WAF')).toBe(5 + 14 + 300);
    expect(cost(priceUsage(usage, priced, { freeTier: true }), 'WAF')).toBe(5 + 14 + 300);
  });

  it('access logs: one line per HTTP request and per WebSocket route invocation, presence included', () => {
    const a = withAssumptions(model, { accessLog: { enabled: true }, presence: { activeShare: 0.5 } }).assumptions;
    const u = meetingUsage(a, meeting);
    // HTTP: 30 edits + 10 webhooks + 12 API reads; WebSocket: 4 connects x 2 invocations + 4 x 3600 s x 0.5 presence messages. 1 MB per line.
    expect(u.logsGb).toBeCloseTo((52 + 8 + 7_200) / 1024, 10);
    expect(idleUsage(a).logsGb).toBe(0);
  });

  it('both are levers', () => {
    const on = withAssumptions(model, { waf: { enabled: true }, accessLog: { enabled: true } });
    const scenario = on.scenarios[0]!;
    const byName = Object.fromEntries(costLevers(on, scenario).map((l) => [l.name, l.monthlySaving]));
    // 1 web ACL + 7 rules + 760 requests, each at 1
    expect(byName['Turn AWS WAF off']).toBeCloseTo(768, 6);
    // 10 meetings x 60 lines x 1 MB, ingested at 1 per GB and stored for half a month at 1 per GB-month
    expect(byName['Turn API Gateway access logs off']).toBeCloseTo((600 / 1024) * 1.5, 6);
    const off = Object.fromEntries(costLevers(model, scenario).map((l) => [l.name, l.monthlySaving]));
    expect(off['Turn AWS WAF off']).toBe(0);
    expect(off['Turn API Gateway access logs off']).toBe(0);
  });
});

describe('priceUsage', () => {
  it('multiplies each quantity by its unit price and reports one line per service', () => {
    const model = unitModel();
    model.prices.lambdaRequest.value = 2;
    model.prices.lambdaArmGbSecond.value = 3;
    model.prices.wsMessage.value = 5;
    model.prices.wsConnectionMinute.value = 7;
    const usage = { ...emptyUsage(), lambdaRequests: 10, lambdaGbSeconds: 100, wsMessages: 4, wsConnectionMinutes: 6, httpApiRequests: 9 };
    const lines = priceUsage(usage, model, { freeTier: false });
    expect(lines.map((l) => l.service)).toEqual([...SERVICES]);
    expect(cost(lines, 'Lambda')).toBe(10 * 2 + 100 * 3);
    expect(cost(lines, 'API Gateway WebSocket')).toBe(4 * 5 + 6 * 7);
    expect(cost(lines, 'API Gateway HTTP')).toBe(9);
    expect(cost(lines, 'SQS')).toBe(0);
    expect(totalCost(lines)).toBe(320 + 62 + 9);
  });

  it('prices LLM tokens per million with separate input, output, cache-read and cache-write rates', () => {
    const model = unitModel();
    model.prices.llmInputPerMTok.value = 0.1;
    model.prices.llmOutputPerMTok.value = 0.5;
    model.prices.llmCacheReadPerMTok.value = 0.01;
    model.prices.llmCacheWrite5mPerMTok.value = 0.125;
    const usage = {
      ...emptyUsage(),
      llmInputTokens: 2_000_000,
      llmOutputTokens: 1_000_000,
      llmCacheReadTokens: 10_000_000,
      llmCacheWriteTokens: 4_000_000,
    };
    expect(cost(priceUsage(usage, model, { freeTier: false }), 'LLM (Claude Haiku 5.5)')).toBeCloseTo(0.2 + 0.5 + 0.1 + 0.5, 12);
  });

  it('applies the endpoint price multiplier to LLM cost only', () => {
    const model = withAssumptions(unitModel(), { llm: { endpointPriceMultiplier: 1.1 } });
    const usage = { ...emptyUsage(), llmInputTokens: 1_000_000, sqsRequests: 10 };
    const lines = priceUsage(usage, model, { freeTier: false });
    expect(cost(lines, 'LLM (Claude Haiku 5.5)')).toBeCloseTo(1.1, 12);
    expect(cost(lines, 'SQS')).toBe(10);
  });

  it('subtracts free-tier allowances only when asked, never going below zero', () => {
    const model = unitModel();
    model.freeTier.lambdaRequests.value = 100;
    model.freeTier.lambdaGbSeconds.value = 1_000;
    model.freeTier.sqsRequests.value = 50;
    const usage = { ...emptyUsage(), lambdaRequests: 130, lambdaGbSeconds: 400, sqsRequests: 80 };
    const list = priceUsage(usage, model, { freeTier: false });
    const free = priceUsage(usage, model, { freeTier: true });
    expect(cost(list, 'Lambda')).toBe(530);
    expect(cost(free, 'Lambda')).toBe(30); // 30 requests over; GB-seconds fully covered
    expect(cost(list, 'SQS')).toBe(80);
    expect(cost(free, 'SQS')).toBe(30);
  });

  it('has no free tier for API Gateway, DynamoDB throughput or LLM tokens', () => {
    const model = unitModel();
    for (const key of FREE_TIER_KEYS) model.freeTier[key].value = 1e12;
    const usage = { ...emptyUsage(), httpApiRequests: 3, wsMessages: 4, ddbWriteUnits: 5, ddbReadUnits: 6, llmInputTokens: 7_000_000 };
    const free = priceUsage(usage, model, { freeTier: true });
    expect(totalCost(free)).toBe(3 + 4 + 5 + 6 + 7);
  });

  it('charges DynamoDB storage only beyond the free allowance', () => {
    const model = unitModel();
    model.freeTier.ddbStorageGb.value = 25;
    model.prices.ddbStorageGbMonth.value = 0.5;
    const lines = (gb: number, freeTier: boolean) =>
      cost(priceUsage({ ...emptyUsage(), ddbStorageGb: gb }, model, { freeTier }), 'DynamoDB');
    expect(lines(30, true)).toBe(2.5);
    expect(lines(30, false)).toBe(15);
    expect(lines(10, true)).toBe(0);
  });

  it('charges point-in-time recovery per GB-month with no free allowance', () => {
    const model = unitModel();
    model.freeTier.ddbStorageGb.value = 25;
    model.prices.ddbPitrGbMonth.value = 0.25;
    const pitr = (freeTier: boolean) => cost(priceUsage({ ...emptyUsage(), ddbPitrGb: 8 }, model, { freeTier }), 'DynamoDB');
    expect(pitr(false)).toBe(2);
    expect(pitr(true)).toBe(2);
  });

  it('charges alarms and custom metrics per month, beyond the free ones', () => {
    const model = unitModel();
    model.prices.cwAlarmMonth.value = 0.1;
    model.prices.cwCustomMetricMonth.value = 0.3;
    model.freeTier.cwAlarms.value = 10;
    model.freeTier.cwCustomMetrics.value = 10;
    const cw = (alarms: number, customMetrics: number, freeTier: boolean) =>
      cost(priceUsage({ ...emptyUsage(), alarms, customMetrics }, model, { freeTier }), 'CloudWatch (logs, alarms)');
    expect(cw(7, 1, false)).toBeCloseTo(1.0, 12);
    expect(cw(7, 1, true)).toBe(0);
    expect(cw(12, 11, true)).toBeCloseTo(0.2 + 0.3, 12);
  });

  it('charges log ingestion plus two weeks of storage; the free allowance covers ingestion first', () => {
    const model = unitModel();
    model.prices.logsIngestGb.value = 10;
    model.prices.logsStorageGbMonth.value = 2;
    model.freeTier.logsIngestGb.value = 5;
    const logs = (gb: number, freeTier: boolean) =>
      cost(priceUsage({ ...emptyUsage(), logsGb: gb }, model, { freeTier }), 'CloudWatch (logs, alarms)');
    expect(logs(8, false)).toBe(8 * 10 + 4 * 2); // 8 GB ingested, 4 GB-months stored
    expect(logs(8, true)).toBe(3 * 10 + 4 * 2); // allowance used up by ingestion
    expect(logs(4, true)).toBe(1 * 2); // 1 GB of allowance left for 2 GB-months of storage
    expect(logs(2, true)).toBe(0);
  });

  it('prices a customer-managed KMS key per month, with no allowance, next to the KMS requests', () => {
    const model = unitModel();
    model.prices.kmsKeyMonth.value = 7;
    model.prices.kmsRequest.value = 2;
    model.freeTier.kmsRequests.value = 10;
    const usage = { ...emptyUsage(), kmsKeys: 3, kmsRequests: 15 };
    expect(cost(priceUsage(usage, model, { freeTier: false }), 'Other (S3, KMS, egress, EventBridge)')).toBe(3 * 7 + 15 * 2);
    // The allowance is for requests only: the keys are billed in full.
    expect(cost(priceUsage(usage, model, { freeTier: true }), 'Other (S3, KMS, egress, EventBridge)')).toBe(3 * 7 + 5 * 2);
    expect(cost(priceUsage({ ...emptyUsage(), kmsKeys: 1 }, model, { freeTier: true }), 'Other (S3, KMS, egress, EventBridge)')).toBe(7);
  });

  it('groups S3, KMS, internet egress and EventBridge under "Other"', () => {
    const model = unitModel();
    model.prices.eventBridgeScheduledInvocation.value = 0;
    const usage = { ...emptyUsage(), s3StorageGb: 1, kmsRequests: 2, dataTransferOutGb: 3, scheduledInvocations: 1000 };
    expect(cost(priceUsage(usage, model, { freeTier: false }), 'Other (S3, KMS, egress, EventBridge)')).toBe(6);
  });
});

describe('topDrivers', () => {
  const lines: CostLine[] = [
    { service: 'Lambda', cost: 1 },
    { service: 'SQS', cost: 0 },
    { service: 'LLM (Claude Haiku 5.5)', cost: 6 },
    { service: 'DynamoDB', cost: 3 },
    { service: 'CloudFront', cost: 0.5 },
  ];

  it('ranks services by cost with their share of the total, dropping free ones', () => {
    expect(topDrivers(lines, 10)).toEqual([
      { service: 'LLM (Claude Haiku 5.5)', cost: 6, share: 6 / 10.5 },
      { service: 'DynamoDB', cost: 3, share: 3 / 10.5 },
      { service: 'Lambda', cost: 1, share: 1 / 10.5 },
      { service: 'CloudFront', cost: 0.5, share: 0.5 / 10.5 },
    ]);
  });

  it('keeps the top three by default and does not reorder its input', () => {
    expect(topDrivers(lines).map((d) => d.service)).toEqual(['LLM (Claude Haiku 5.5)', 'DynamoDB', 'Lambda']);
    expect(lines[0]!.service).toBe('Lambda');
  });
});

describe('computeScenario', () => {
  const model = unitModel();
  const scenario = model.scenarios[0]!;
  const result = computeScenario(model, scenario);

  it('per-meeting cost is the marginal list price of one meeting', () => {
    expect(result.perMeeting).toBeCloseTo(totalCost(priceUsage(meetingUsage(model.assumptions, scenario), model, { freeTier: false })), 9);
  });

  it('monthly list price = idle month + N meetings + retained storage', () => {
    const idle = computeIdle(model).monthlyWithoutFreeTier;
    const storage = storageGb(model.assumptions, scenario) * model.prices.ddbStorageGbMonth.value;
    expect(result.monthlyWithoutFreeTier).toBeCloseTo(idle + 10 * result.perMeeting + storage, 6);
    expect(result.perMeetingAllIn).toBeCloseTo(result.monthlyWithoutFreeTier / 10, 9);
  });

  it('free tier can only lower the bill', () => {
    const generous = unitModel();
    generous.freeTier.lambdaRequests.value = 1e9;
    const r = computeScenario(generous, scenario);
    expect(r.monthlyWithFreeTier).toBeLessThan(r.monthlyWithoutFreeTier);
    expect(result.monthlyWithFreeTier).toBeCloseTo(result.monthlyWithoutFreeTier, 9); // no allowances in the unit model
  });

  it('the idle month has no per-meeting figures', () => {
    const idle = computeIdle(model);
    expect(idle.scenario.meetingsPerMonth).toBe(0);
    expect(idle.perMeeting).toBe(0);
    expect(idle.perMeetingAllIn).toBe(0);
    expect(idle.monthlyWithoutFreeTier).toBeCloseTo(totalCost(priceUsage(idleUsage(model.assumptions), model, { freeTier: false })), 9);
  });
});

describe('pacing settings (pollIntervalSeconds / summarizeMinChars / summarizeMaxWaitSeconds)', () => {
  it('the app defaults give the modelled cadence: a summarizer call every 60 s, a poll every 15 s', () => {
    expect(DEFAULT_TUNING).toEqual({ pollIntervalSeconds: 15, summarizeMinChars: 600, summarizeMaxWaitSeconds: 60 });
    expect(summarizeIntervalSeconds({})).toBe(60);
    const model = loadRealModel();
    expect(withTuning(model, {}).assumptions).toEqual(model.assumptions);
  });

  it('a call is due at the character threshold or the maximum wait, whichever comes first, on the next poll', () => {
    // 300 chars/min = 5 chars/s: 600 chars take 120 s, so the 60 s wait decides.
    expect(summarizeIntervalSeconds({ summarizeMaxWaitSeconds: 150 })).toBe(120); // 600 chars after 120 s
    expect(summarizeIntervalSeconds({ summarizeMaxWaitSeconds: 600 })).toBe(120);
    expect(summarizeIntervalSeconds({ summarizeMinChars: 400, summarizeMaxWaitSeconds: 45 })).toBe(45); // the previous defaults
    expect(summarizeIntervalSeconds({ summarizeMinChars: 400, summarizeMaxWaitSeconds: 600 })).toBe(90); // 80 s of speech -> next poll at 90 s
    expect(summarizeIntervalSeconds({ summarizeMinChars: 150 })).toBe(30); // 150 chars after 30 s
    expect(summarizeIntervalSeconds({ summarizeMinChars: 100 })).toBe(30); // 20 s -> next poll at 30 s
    expect(summarizeIntervalSeconds({ pollIntervalSeconds: 60 })).toBe(60);
    expect(summarizeIntervalSeconds({ pollIntervalSeconds: 5, summarizeMaxWaitSeconds: 42 })).toBe(45);
    expect(summarizeIntervalSeconds({ summarizeMinChars: 600, summarizeMaxWaitSeconds: 600 }, 600)).toBe(60); // faster speech: 600 chars after 60 s
  });

  it('applies the settings to the model without touching anything else', () => {
    const model = unitModel();
    const tuned = withTuning(model, { pollIntervalSeconds: 30, summarizeMinChars: 3000, summarizeMaxWaitSeconds: 120 });
    expect(tuned.assumptions.tick).toEqual({ ...model.assumptions.tick, pollIntervalSeconds: 30 });
    expect(tuned.assumptions.summarize).toEqual({ ...model.assumptions.summarize, intervalSeconds: 120 });
    expect(ticksPerMeeting(tuned.assumptions, 60)).toBe(120);
    expect(llmCallsPerMeeting(tuned.assumptions, 60)).toBe(30);
    expect(model.assumptions.tick.pollIntervalSeconds).toBe(15);
    expect(withTuning(model, { summarizeMinChars: 600, summarizeMaxWaitSeconds: 600 }, 600).assumptions.summarize.intervalSeconds).toBe(60);
  });

  it('slower pacing is cheaper', () => {
    const model = loadRealModel();
    const medium = model.scenarios.find((s) => s.name === 'medium')!;
    const base = computeScenario(model, medium).monthlyWithoutFreeTier;
    const slow = computeScenario(withTuning(model, { pollIntervalSeconds: 30, summarizeMaxWaitSeconds: 90 }), medium);
    expect(slow.monthlyWithoutFreeTier).toBeLessThan(base);
  });
});

describe('withAssumptions / costLevers', () => {
  it('overrides nested assumptions without mutating the original model', () => {
    const model = unitModel();
    const patched = withAssumptions(model, { tick: { memoryMb: 256 }, daysPerMonth: 31 });
    expect(patched.assumptions.tick.memoryMb).toBe(256);
    expect(patched.assumptions.tick.pollIntervalSeconds).toBe(15);
    expect(patched.assumptions.daysPerMonth).toBe(31);
    expect(model.assumptions.tick.memoryMb).toBe(512);
    expect(model.assumptions.daysPerMonth).toBe(30);
  });

  it('reports each lever as the monthly saving against the unchanged scenario, largest first', () => {
    const model = loadRealModel();
    const medium = model.scenarios.find((s) => s.name === 'medium')!;
    const base = computeScenario(model, medium).monthlyWithoutFreeTier;
    const levers = costLevers(model, medium);
    const byName = Object.fromEntries(levers.map((l) => [l.name, l.monthlySaving]));

    const noSweep = computeScenario(withAssumptions(model, { sweep: { rateMinutes: 0 } }), medium).monthlyWithoutFreeTier;
    expect(byName['Disable the sweep (webhook-only detection)']).toBeCloseTo(base - noSweep, 9);
    // Halving 900 output tokens over 6,000 calls at $0.50/MTok saves exactly $1.35.
    expect(byName['Halve LLM output tokens (effort low / terser ops)']).toBeCloseTo(1.35, 9);
    const noPresence = computeScenario(withAssumptions(model, { presence: { activeShare: 0 } }), medium).monthlyWithoutFreeTier;
    expect(byName['Turn presence off (no shared cursors)']).toBeCloseTo(base - noPresence, 9);
    // 100 meetings x 3 months x 600 KB of table at $0.228 per GB-month.
    expect(byName['Turn point-in-time recovery off']).toBeCloseTo(((100 * 3 * 600) / (1024 * 1024)) * 0.228, 9);
    // 1,000 fewer input tokens over 6,000 calls at $0.10/MTok saves exactly $0.60.
    expect(byName['Cap board state sent to the model (-1,000 input tokens)']).toBeCloseTo(0.6, 9);

    // Doubling the 60 s cadence halves the 6,000 calls: the lever is named after the modelled cadence.
    const halved = computeScenario(withAssumptions(model, { summarize: { intervalSeconds: 120 } }), medium).monthlyWithoutFreeTier;
    expect(byName['Summarize every 120 s instead of 60 s']).toBeCloseTo(base - halved, 9);

    const savings = levers.map((l) => l.monthlySaving);
    expect(savings).toEqual([...savings].sort((x, y) => y - x));
    for (const s of savings) expect(s).toBeGreaterThan(0);
  });
});

describe('validateModel', () => {
  it('accepts the unit model', () => {
    expect(validateModel(unitModel()).scenarios).toHaveLength(1);
  });

  it('lists every problem: missing prices, bad values, missing provenance, bad scenarios', () => {
    const broken = unitModel() as any;
    delete broken.prices.sqsRequest;
    broken.prices.lambdaRequest.value = -1;
    broken.prices.wsMessage.source = '';
    delete broken.freeTier.kmsRequests.asOf;
    broken.prices.httpApiRequest.verified = 'yes';
    broken.scenarios[0].viewers = -2;
    let message = '';
    try {
      validateModel(broken);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('prices.sqsRequest.value must be a non-negative number');
    expect(message).toContain('prices.lambdaRequest.value must be a non-negative number');
    expect(message).toContain('prices.wsMessage.source is required');
    expect(message).toContain('freeTier.kmsRequests.asOf is required');
    expect(message).toContain('prices.httpApiRequest.verified must be a boolean');
    expect(message).toContain('scenario only: viewers must be a non-negative number');
  });

  it('requires unverified prices to explain themselves', () => {
    const model = unitModel();
    model.prices.sqsRequest.verified = false;
    expect(() => validateModel(model)).toThrow(/prices\.sqsRequest is unverified and must say why/);
    model.prices.sqsRequest.source = 'unverified, from memory';
    expect(() => validateModel(model)).not.toThrow();
    model.prices.sqsRequest.source = 'some page';
    model.prices.sqsRequest.note = 'proxy price';
    expect(() => validateModel(model)).not.toThrow();
  });

  it('rejects a model without assumptions or scenarios, and non-objects', () => {
    expect(() => validateModel({ ...unitModel(), assumptions: undefined })).toThrow(/assumptions is required/);
    expect(() => validateModel({ ...unitModel(), scenarios: [] })).toThrow(/scenarios must be a non-empty array/);
    expect(() => validateModel(null)).toThrow(/Invalid cost model/);
  });
});

describe('formatting', () => {
  it('formats small amounts with four decimals and larger ones with two', () => {
    expect(formatUsd(0.04998)).toBe('$0.0500');
    expect(formatUsd(0)).toBe('$0.0000');
    expect(formatUsd(5.5718)).toBe('$5.57');
    expect(formatUsd(26.0923)).toBe('$26.09');
  });

  it('the report shows every scenario, the idle month, drivers, levers and unverified prices', () => {
    const report = formatReport(loadRealModel());
    for (const text of ['idle', 'small', 'medium', 'large', 'Top cost drivers', 'Cost-reduction levers', 'not verified', 'prices.llmInputPerMTok']) {
      expect(report).toContain(text);
    }
    expect(report).toMatch(/^medium\s+100\s+60\s+8\s+\$0\.1116\s+\$28\.26\s+\$24\.13\s+\$0\.2826$/m);
    expect(report).toMatch(/^idle\s+0\s+-\s+-\s+-\s+\$17\.01\s+\$13\.76\s+-$/m);
  });
});

describe('docs/cost-model.json (the published model)', () => {
  const model = loadRealModel();
  const scenario = (name: string) => computeScenario(model, model.scenarios.find((s) => s.name === name)!);

  it('is valid, targets Tokyo and defines the three scenarios', () => {
    expect(model.region).toBe('ap-northeast-1');
    expect(model.scenarios).toEqual([
      { name: 'small', meetingsPerMonth: 20, durationMinutes: 60, viewers: 6 },
      { name: 'medium', meetingsPerMonth: 100, durationMinutes: 60, viewers: 8 },
      { name: 'large', meetingsPerMonth: 500, durationMinutes: 60, viewers: 10 },
    ]);
  });

  it('follows the per-meeting model: 240 ticks, 60 LLM calls, 43,200 sweeps', () => {
    expect(ticksPerMeeting(model.assumptions, 60)).toBe(240);
    expect(llmCallsPerMeeting(model.assumptions, 60)).toBe(60);
    expect(sweepInvocationsPerMonth(model.assumptions)).toBe(43_200);
    const u = meetingUsage(model.assumptions, { durationMinutes: 60, viewers: 8 });
    expect(u.sqsRequests).toBe(720);
    // patches (60 AI + 30 human) x 8, auth exchanges 16 connects x 2, presence 2,880 in + 2,880 x 7 out
    expect(u.wsMessages).toBe((60 + 30) * 8 + 32 + 2_880 + 20_160);
    expect(u.llmInputTokens).toBe(396_000);
    expect(u.llmOutputTokens).toBe(54_000);
    expect(u.llmCacheReadTokens).toBe(59 * 3_200);
    expect(u.llmCacheWriteTokens).toBe(3_200);
    expect(u.dataTransferOutGb).toBe(0); // everything leaves through CloudFront
  });

  it('prices one meeting of LLM usage at $0.0689 (Haiku 5.5: $0.10 in / $0.50 out / $0.01 cache read / $0.125 cache write)', () => {
    // 396,000 x 0.10 + 54,000 x 0.50 + 188,800 x 0.01 + 3,200 x 0.125, per million
    expect(cost(scenario('medium').perMeetingLines, 'LLM (Claude Haiku 5.5)')).toBeCloseTo(0.068888, 9);
  });

  it('prices one meeting of presence (8 participants) at about three cents, almost all of it WebSocket messages', () => {
    const medium = model.scenarios.find((s) => s.name === 'medium')!;
    const without = computeScenario(withAssumptions(model, { presence: { activeShare: 0 } }), medium);
    const presence = scenario('medium').perMeeting - without.perMeeting;
    expect(presence).toBeCloseTo(0.034, 3);
    // 23,040 messages x $1.26 per million
    const ws = cost(scenario('medium').perMeetingLines, 'API Gateway WebSocket') - cost(without.perMeetingLines, 'API Gateway WebSocket');
    expect(ws).toBeCloseTo(0.0290304, 9);
  });

  it('keeps meeting data for the 90-day retention period, with point-in-time recovery on', () => {
    expect(model.assumptions.storage).toMatchObject({ retentionMonths: 3, pointInTimeRecovery: true });
    const medium = model.scenarios.find((s) => s.name === 'medium')!;
    // 100 meetings x 3 months x 600 KB
    expect(storageGb(model.assumptions, medium)).toBeCloseTo(180_000 / (1024 * 1024), 12);
    expect(scenario('medium').usage.ddbPitrGb).toBeCloseTo(180_000 / (1024 * 1024), 12);
  });

  it('reproduces the published headline numbers', () => {
    const idle = computeIdle(model);
    // Second audit: WAF (on by default) adds a fixed 12 USD/month (7 rules since the sign-in class), access logs a little per request.
    // Organisations, stage 2: the customer-managed KMS key of the orgs' connections adds a fixed 1 USD/month.
    // Operator alarms: 17 alarm metrics + 6 custom metrics instead of 7 + 1: +2.50 USD at list price, +0.70 with the free 10 alarms / 10 metrics.
    expect(idle.monthlyWithoutFreeTier).toBeCloseTo(17.0085, 4);
    expect(idle.monthlyWithFreeTier).toBeCloseTo(13.7617, 4);

    const expected = {
      // Third audit, R1: every presence frame is now a write (the frame counter) instead of a read.
      // Stage 2: + 1 USD/month for the key, + 24 KMS requests (0.000072 USD) per meeting-hour.
      small: { perMeeting: 0.097, list: 18.9666, free: 15.5621 },
      medium: { perMeeting: 0.1116, list: 28.2564, free: 24.1272 },
      large: { perMeeting: 0.1299, list: 82.3802, free: 74.4340 },
    };
    for (const [name, e] of Object.entries(expected)) {
      const r = scenario(name);
      expect(r.perMeeting).toBeCloseTo(e.perMeeting, 4);
      expect(r.monthlyWithoutFreeTier).toBeCloseTo(e.list, 4);
      expect(r.monthlyWithFreeTier).toBeCloseTo(e.free, 4);
    }
  });

  it('idle cost is the always-on sweep + queue polling + alarms, and is almost entirely inside the free tier', () => {
    const idle = computeIdle(model);
    // 43,200 x 0.25 GB-s x $0.0000133334 + 43,200 x $0.0000002
    expect(cost(idle.linesWithoutFreeTier, 'Lambda')).toBeCloseTo(0.1526407, 6);
    expect(cost(idle.linesWithoutFreeTier, 'SQS')).toBeCloseTo(0.2592, 9);
    expect(cost(idle.linesWithFreeTier, 'Lambda')).toBe(0);
    expect(cost(idle.linesWithFreeTier, 'SQS')).toBe(0);
    // 17 alarm metrics x $0.10 + 6 custom metrics x $0.30 + the sweep's log lines; the free tier covers 10 alarms and 10 metrics.
    expect(cost(idle.linesWithoutFreeTier, 'CloudWatch (logs, alarms)')).toBeCloseTo(1.7 + 1.8 + 0.0319908, 6);
    expect(cost(idle.linesWithFreeTier, 'CloudWatch (logs, alarms)')).toBeCloseTo(0.7, 9);
    // 1 web ACL x $5 + 7 rules x $1: no allowance applies.
    expect(cost(idle.linesWithoutFreeTier, 'WAF')).toBe(12);
    expect(cost(idle.linesWithFreeTier, 'WAF')).toBe(12);
    // The customer-managed KMS key: 1 USD, no allowance applies (the ~1,000 SSM decrypts are 0.003 USD, free with the allowance).
    expect(cost(idle.linesWithoutFreeTier, 'Other (S3, KMS, egress, EventBridge)')).toBeCloseTo(1 + 0.003 + 0.005 * model.prices.s3StorageGbMonth.value, 9);
    expect(cost(idle.linesWithFreeTier, 'Other (S3, KMS, egress, EventBridge)')).toBeCloseTo(1 + 0.005 * model.prices.s3StorageGbMonth.value, 9);
    expect(idle.topDrivers.map((d) => d.service)).toEqual(['WAF', 'CloudWatch (logs, alarms)', 'Other (S3, KMS, egress, EventBridge)']);
  });

  it('without WAF and access logs only the usage-driven costs are left', () => {
    const before = withAssumptions(model, { waf: { enabled: false }, accessLog: { enabled: false } });
    expect(computeIdle(before).monthlyWithoutFreeTier).toBeCloseTo(5.0085, 4);
    const medium = computeScenario(before, model.scenarios.find((s) => s.name === 'medium')!);
    expect(medium.perMeeting).toBeCloseTo(0.1112, 4);
    expect(medium.monthlyWithoutFreeTier).toBeCloseTo(16.212, 4);
  });

  it("the key of the orgs' connections costs 1 USD a month (verified price); its requests cost less than a hundredth of a cent per meeting", () => {
    expect(model.prices.kmsKeyMonth).toMatchObject({ value: 1, verified: true, unit: 'USD per key per month' });
    expect(model.prices.kmsKeyMonth.source).toContain('ap-northeast-1-KMS-Keys');
    expect(model.assumptions.idle.kmsKeys).toBe(1);
    expect(model.assumptions.connections).toMatchObject({ kmsRequestsPerMeetingHour: 24 });
    const noKey = withAssumptions(model, { idle: { kmsKeys: 0 } });
    expect(computeIdle(model).monthlyWithoutFreeTier - computeIdle(noKey).monthlyWithoutFreeTier).toBeCloseTo(1, 12);
    expect(computeIdle(model).monthlyWithFreeTier - computeIdle(noKey).monthlyWithFreeTier).toBeCloseTo(1, 12);
    const medium = scenario('medium');
    // 1,000 always-on requests + 100 one-hour meetings x 24
    expect(medium.usage.kmsRequests).toBe(3_400);
    expect(medium.usage.kmsKeys).toBe(1);
    const unconnected = computeScenario(withAssumptions(model, { connections: { kmsRequestsPerMeetingHour: 0 } }), medium.scenario);
    expect(medium.perMeeting - unconnected.perMeeting).toBeCloseTo(24 * 0.000003, 12);
    // Inside the 20,000 free requests a month.
    expect(medium.monthlyWithFreeTier).toBeCloseTo(unconnected.monthlyWithFreeTier, 12);
  });

  it('WAF costs 12 USD a month plus 0.60 USD per million requests; access logs well under a cent per meeting', () => {
    expect(model.assumptions.waf).toMatchObject({ enabled: true, rules: 7 });
    expect(model.assumptions.accessLog).toMatchObject({ enabled: true, lineKb: 0.15 });
    const medium = scenario('medium');
    // Per meeting: 8 viewers x (6 SPA files + 2 handshakes + 3 API reads) + 30 edits + 60 webhooks.
    expect(medium.usage.wafRequests).toBe(100 * 178);
    expect(cost(medium.linesWithoutFreeTier, 'WAF')).toBeCloseTo(12 + 17_800 * 0.0000006, 9);
    const noLogs = computeScenario(withAssumptions(model, { accessLog: { enabled: false } }), model.scenarios.find((s) => s.name === 'medium')!);
    // (114 HTTP requests + 48 connection events + 2,880 presence messages) x 0.15 KB x $0.76/GB ingested + half a GB-month stored
    const lines = 114 + 48 + 2_880;
    expect(medium.perMeeting - noLogs.perMeeting).toBeCloseTo(((lines * 0.15) / (1024 * 1024)) * (0.76 + 0.5 * model.prices.logsStorageGbMonth.value), 9);
    expect(medium.perMeeting - noLogs.perMeeting).toBeLessThan(0.001);
  });

  it('the LLM is the top usage-driven cost in every scenario; the fixed WAF fee is larger until there are a few hundred meetings', () => {
    // (In the small scenario the always-on alarms and metrics, 3.50 USD, are a bigger fixed cost than its few meetings' LLM.)
    expect(scenario('small').topDrivers.map((d) => d.service).slice(0, 2)).toEqual(['WAF', 'CloudWatch (logs, alarms)']);
    expect(scenario('medium').topDrivers.map((d) => d.service).slice(0, 2)).toEqual(['WAF', 'LLM (Claude Haiku 5.5)']);
    expect(scenario('large').topDrivers[0]!.service).toBe('LLM (Claude Haiku 5.5)');
    const noWaf = withAssumptions(model, { waf: { enabled: false } });
    for (const s of model.scenarios.filter((m) => m.name !== 'small')) expect(computeScenario(noWaf, s).topDrivers[0]!.service).toBe('LLM (Claude Haiku 5.5)');
    expect(computeScenario(noWaf, model.scenarios.find((m) => m.name === 'small')!).topDrivers[0]!.service).toBe('CloudWatch (logs, alarms)');
  });

  it('marks the LLM prices and from-memory allowances as unverified, everything else as verified', () => {
    const unverified = [
      ...PRICE_KEYS.filter((k) => !model.prices[k].verified),
      ...FREE_TIER_KEYS.filter((k) => !model.freeTier[k].verified).map((k) => `freeTier.${k}`),
    ];
    expect(unverified).toEqual([
      'eventBridgeScheduledInvocation',
      'llmInputPerMTok',
      'llmOutputPerMTok',
      'llmCacheReadPerMTok',
      'llmCacheWrite5mPerMTok',
      'freeTier.logsIngestGb',
      'freeTier.dataTransferOutGb',
    ]);
    expect(model.prices.eventBridgeScheduledInvocation.source).toMatch(/^unverified, from memory/);
    expect(model.freeTier.logsIngestGb.source).toMatch(/^unverified, from memory/);
  });
});
