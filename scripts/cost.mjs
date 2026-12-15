#!/usr/bin/env -S npx tsx
// Cost report CLI. Thin wrapper: the model lives in docs/cost-model.json, the maths in
// infra/lib/cost.ts (unit-tested in infra/test/cost.test.ts).
//
//   cd infra && npm run cost            # table
//   cd infra && npm run cost -- --json  # machine-readable results
//   npx tsx scripts/cost.mjs [--json] [--model path/to/cost-model.json]
//   cd infra && npm run cost -- --poll-interval 30 --summarize-min-chars 800 --summarize-max-wait 90
//     what-if for the deploy-time pacing settings (CDK context pollIntervalSeconds / summarizeMinChars /
//     summarizeMaxWaitSeconds); without these flags the model's own assumptions are used unchanged.
//
// Needs a TypeScript-aware runner (tsx) because it imports the .ts source directly.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeIdle, computeScenario, costLevers, formatReport, validateModel, withTuning } from '../infra/lib/cost.ts';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const modelFlag = args.indexOf('--model');
const modelPath = modelFlag >= 0 && args[modelFlag + 1] ? resolve(args[modelFlag + 1]) : resolve(here, '../docs/cost-model.json');

/** Value of a numeric `--flag value`, or undefined when the flag is absent. */
function numberFlag(flag) {
  const at = args.indexOf(flag);
  if (at < 0) return undefined;
  const value = Number(args[at + 1]);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${flag} needs a positive number`);
  return value;
}
const tuning = {
  pollIntervalSeconds: numberFlag('--poll-interval'),
  summarizeMinChars: numberFlag('--summarize-min-chars'),
  summarizeMaxWaitSeconds: numberFlag('--summarize-max-wait'),
};
for (const key of Object.keys(tuning)) if (tuning[key] === undefined) delete tuning[key];

const baseModel = validateModel(JSON.parse(readFileSync(modelPath, 'utf8')));
const model = Object.keys(tuning).length > 0 ? withTuning(baseModel, tuning) : baseModel;

if (args.includes('--json')) {
  const summarize = (r) => ({
    scenario: r.scenario,
    perMeeting: r.perMeeting,
    perMeetingAllIn: r.perMeetingAllIn,
    monthlyWithoutFreeTier: r.monthlyWithoutFreeTier,
    monthlyWithFreeTier: r.monthlyWithFreeTier,
    byService: Object.fromEntries(
      r.linesWithoutFreeTier.map((l, i) => [l.service, { list: l.cost, withFreeTier: r.linesWithFreeTier[i].cost }]),
    ),
    topDrivers: r.topDrivers,
    usage: r.usage,
  });
  const reference = model.scenarios.find((s) => s.name === 'medium') ?? model.scenarios[0];
  console.log(
    JSON.stringify(
      {
        asOf: model.asOf,
        region: model.region,
        currency: model.currency,
        idle: summarize(computeIdle(model)),
        scenarios: model.scenarios.map((s) => summarize(computeScenario(model, s))),
        levers: { scenario: reference.name, items: costLevers(model, reference) },
      },
      null,
      2,
    ),
  );
} else {
  console.log(formatReport(model));
}
