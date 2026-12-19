#!/usr/bin/env node
// Generates docs/assets/data.js (`window.MEETUP_DATA = {...}`) for the HTML documentation.
//
//   node scripts/docs-data.mjs            # read whatever reports exist
//   node scripts/docs-data.mjs --collect  # first (re)run the fast test suites with the JSON reporter
//   node scripts/docs-data.mjs --e2e      # first run the E2E suite (`node e2e/run.mjs`), keeping its output in reports/e2e.log
//
// Sources (every one is optional; a missing source becomes `null` and the pages show "未計測"):
//   reports/vitest.json                     `npx vitest run --reporter=json --outputFile=reports/vitest.json`
//   reports/vitest-infra.json               `cd infra && npx vitest run --reporter=json --outputFile=../reports/vitest-infra.json`
//   reports/coverage/coverage-summary.json  `npm run test:coverage`
//   reports/mutation/mutation.json          `npm run mutation` (fallback: reports/stryker-inc*.json incremental caches)
//   reports/e2e.json                        written by `npm run e2e` ({scenarios:[{id,name,status,durationMs}]})
//   reports/e2e.log                         fallback: output of `npm run e2e` (its `PASS  G1  title  (123 ms)` / `FAIL  G1  title` lines);
//                                           written by `--e2e`, or by `npm run e2e | tee reports/e2e.log`. A reports/e2e.json wins if present.
//   docs/cost-model.json + `tsx scripts/cost.mjs --json`
//   `// Stryker disable` comments in src/, web/src/, extension/src/
//   git (commit hash)
//
// No dependencies. Idempotent: the same inputs give the same file, except for `generatedAt`.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const at = (...parts) => join(root, ...parts);
const args = process.argv.slice(2);
const notes = [];

function readJson(path) {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    notes.push(`${relative(root, path)}: not valid JSON (${String(error).slice(0, 80)})`);
    return undefined;
  }
}

function run(command, commandArgs, options = {}) {
  try {
    return execFileSync(command, commandArgs, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
      ...options,
    });
  } catch (error) {
    // Test runners exit non-zero on failing tests but still write their report.
    return typeof error.stdout === 'string' ? error.stdout : undefined;
  }
}

const mtime = (path) => (existsSync(path) ? statSync(path).mtime.toISOString() : null);
const posix = (path) => path.split(sep).join('/');
/** Repository-relative posix path for absolute or relative file names found in reports. */
const rel = (file, base = root) => posix(relative(root, resolve(base, file)));

const MODULES = ['src/core', 'src/app', 'src/adapters', 'src/handlers', 'src/local', 'web/src', 'extension/src', 'infra'];
function moduleOf(file) {
  return MODULES.find((m) => file === m || file.startsWith(`${m}/`)) ?? file.split('/').slice(0, 2).join('/');
}

function groupBy(list, key) {
  const groups = new Map();
  for (const entry of list) {
    const k = key(entry);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(entry);
  }
  return groups;
}

const round = (value, digits = 2) => (Number.isFinite(value) ? Number(value.toFixed(digits)) : null);

/* ------------------------------------------------------------------ collect (optional) */
if (args.includes('--collect')) {
  mkdirSync(at('reports'), { recursive: true });
  console.error('[docs-data] running vitest with coverage (root) ...');
  run('npx', ['vitest', 'run', '--coverage', '--reporter=json', '--outputFile=reports/vitest.json']);
  if (existsSync(at('infra', 'node_modules'))) {
    console.error('[docs-data] running vitest (infra) ...');
    run('npx', ['vitest', 'run', '--reporter=json', '--outputFile=../reports/vitest-infra.json'], { cwd: at('infra') });
  }
}

if (args.includes('--e2e')) {
  mkdirSync(at('reports'), { recursive: true });
  console.error('[docs-data] running the E2E suite ...');
  // The suite writes reports/e2e.json itself; its console output is kept as a fallback source.
  const output = run(process.execPath, [at('e2e', 'run.mjs')]);
  if (typeof output === 'string') writeFileSync(at('reports', 'e2e.log'), output);
}

/* ------------------------------------------------------------------ git */
function gitInfo() {
  const commit = run('git', ['rev-parse', 'HEAD'])?.trim();
  if (!commit) return null;
  return {
    commit,
    short: commit.slice(0, 7),
    branch: run('git', ['rev-parse', '--abbrev-ref', 'HEAD'])?.trim() || null,
    committedAt: run('git', ['log', '-1', '--format=%cI'])?.trim() || null,
    dirty: (run('git', ['status', '--porcelain']) ?? '').trim() !== '',
  };
}

/* ------------------------------------------------------------------ tests (vitest / jest JSON) */
function testReport(path, base) {
  const json = readJson(path);
  if (!json || !Array.isArray(json.testResults)) return null;
  const files = json.testResults.map((file) => {
    const assertions = Array.isArray(file.assertionResults) ? file.assertionResults : [];
    const count = (status) => assertions.filter((a) => a.status === status).length;
    const name = rel(String(file.name), base);
    return {
      file: name,
      module: moduleOf(name),
      tests: assertions.length,
      passed: count('passed'),
      failed: count('failed'),
      skipped: assertions.length - count('passed') - count('failed'),
    };
  });
  const sum = (list, key) => list.reduce((total, entry) => total + entry[key], 0);
  const totals = (list) => ({
    files: list.length,
    tests: sum(list, 'tests'),
    passed: sum(list, 'passed'),
    failed: sum(list, 'failed'),
    skipped: sum(list, 'skipped'),
  });
  return {
    source: rel(path),
    measuredAt: mtime(path),
    success: json.success === true,
    ...totals(files),
    byModule: [...groupBy(files, (f) => f.module)].map(([module, list]) => ({ module, ...totals(list) })),
    byFile: files.sort((a, b) => a.file.localeCompare(b.file)),
  };
}

/* ------------------------------------------------------------------ coverage (istanbul json-summary) */
function coverageReport(path) {
  const json = readJson(path);
  if (!json || !json.total) return null;
  const METRICS = ['statements', 'branches', 'functions', 'lines'];
  const files = Object.entries(json)
    .filter(([name]) => name !== 'total')
    .map(([name, entry]) => ({ file: rel(name), module: moduleOf(rel(name)), entry }));
  const add = (list) => {
    const out = {};
    for (const metric of METRICS) {
      const total = list.reduce((n, f) => n + (f.entry[metric]?.total ?? 0), 0);
      const covered = list.reduce((n, f) => n + (f.entry[metric]?.covered ?? 0), 0);
      out[metric] = { total, covered, pct: total === 0 ? 100 : round((covered / total) * 100) };
    }
    return out;
  };
  return {
    source: rel(path),
    measuredAt: mtime(path),
    total: Object.fromEntries(METRICS.map((m) => [m, { total: json.total[m]?.total ?? 0, covered: json.total[m]?.covered ?? 0, pct: json.total[m]?.pct ?? null }])),
    byModule: [...groupBy(files, (f) => f.module)].map(([module, list]) => ({ module, files: list.length, ...add(list) })),
    byFile: files.map((f) => ({ file: f.file, ...add([f]) })).sort((a, b) => a.file.localeCompare(b.file)),
  };
}

/* ------------------------------------------------------------------ mutation (Stryker mutation-testing-report-schema) */
function mutationCounts(mutants) {
  const c = { killed: 0, survived: 0, timeout: 0, noCoverage: 0, ignored: 0, errors: 0, pending: 0 };
  for (const mutant of mutants) {
    switch (mutant.status) {
      case 'Killed': c.killed += 1; break;
      case 'Survived': c.survived += 1; break;
      case 'Timeout': c.timeout += 1; break;
      case 'NoCoverage': c.noCoverage += 1; break;
      case 'Ignored': c.ignored += 1; break;
      case 'CompileError':
      case 'RuntimeError': c.errors += 1; break;
      default: c.pending += 1;
    }
  }
  const detected = c.killed + c.timeout;
  const valid = detected + c.survived + c.noCoverage;
  return { ...c, detected, valid, total: mutants.length, score: valid === 0 ? null : round((detected / valid) * 100) };
}

function mutationReport() {
  const fullPath = at('reports', 'mutation', 'mutation.json');
  let kind = 'full';
  let sources = [fullPath];
  if (!existsSync(fullPath)) {
    // Fallback: the per-workstream incremental caches written while the code was developed.
    kind = 'incremental';
    sources = existsSync(at('reports'))
      ? readdirSync(at('reports')).filter((name) => /^stryker-inc.*\.json$/.test(name)).sort().map((name) => at('reports', name))
      : [];
  }
  const byFile = new Map();
  const newest = new Map();
  for (const source of sources) {
    const json = readJson(source);
    if (!json || typeof json.files !== 'object') continue;
    const stamp = statSync(source).mtimeMs;
    for (const [name, entry] of Object.entries(json.files)) {
      const file = rel(name, json.projectRoot && existsSync(json.projectRoot) ? json.projectRoot : root);
      // When several caches hold the same file, the most recently written one wins.
      if ((newest.get(file) ?? -1) > stamp) continue;
      newest.set(file, stamp);
      byFile.set(file, Array.isArray(entry.mutants) ? entry.mutants : []);
    }
  }
  if (byFile.size === 0) return null;
  const files = [...byFile].map(([file, mutants]) => ({ file, module: moduleOf(file), mutants })).sort((a, b) => a.file.localeCompare(b.file));
  const all = files.flatMap((f) => f.mutants);
  const undetected = files.flatMap((f) =>
    f.mutants
      .filter((m) => m.status === 'Survived' || m.status === 'NoCoverage')
      .map((m) => ({ file: f.file, line: m.location?.start?.line ?? null, mutator: m.mutatorName, status: m.status, replacement: String(m.replacement ?? '').slice(0, 80) })),
  );
  return {
    kind,
    sources: sources.map((s) => rel(s)),
    measuredAt: sources.map(mtime).sort().at(-1) ?? null,
    total: mutationCounts(all),
    byModule: [...groupBy(files, (f) => f.module)].map(([module, list]) => ({ module, files: list.length, ...mutationCounts(list.flatMap((f) => f.mutants)) })),
    byFile: files.map((f) => ({ file: f.file, ...mutationCounts(f.mutants) })),
    undetected,
  };
}

/* ------------------------------------------------------------------ e2e (Playwright JSON reporter, or a simple {tests:[...]} list) */
/** The E2E suite prints one `PASS  <id>  <title>  (<n> ms)` or `FAIL  <id>  <title>` line per scenario. */
function e2eLog(path) {
  if (!existsSync(path)) return undefined;
  const tests = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = /^(PASS|FAIL)\s+(\S+)\s+(.*?)(?:\s+\((\d+) ms\))?\s*$/.exec(line);
    if (m) tests.push({ name: `${m[2]} ${m[3]}`, status: m[1] === 'PASS' ? 'passed' : 'failed', durationMs: m[4] ? Number(m[4]) : null });
  }
  return tests.length ? { tests } : undefined;
}

function e2eReport(jsonPath) {
  let path = jsonPath;
  let json = readJson(path);
  if (!json) {
    path = jsonPath.replace(/\.json$/, '.log');
    json = e2eLog(path);
  }
  if (!json) return null;
  const tests = [];
  const walk = (suite, trail) => {
    for (const spec of suite.specs ?? []) {
      const results = (spec.tests ?? []).flatMap((t) => t.results ?? []);
      const last = results.at(-1);
      tests.push({
        name: [...trail, spec.title].filter(Boolean).join(' › '),
        status: spec.ok === true ? 'passed' : (last?.status ?? 'failed'),
        durationMs: results.reduce((n, r) => n + (r.duration ?? 0), 0),
      });
    }
    for (const child of suite.suites ?? []) walk(child, [...trail, child.title]);
  };
  if (Array.isArray(json.suites)) {
    for (const suite of json.suites) walk(suite, []);
  } else {
    const list = Array.isArray(json.scenarios) ? json.scenarios.map((t) => ({ ...t, name: [t.id, t.name].filter(Boolean).join(' ') })) : Array.isArray(json.tests) ? json.tests : Array.isArray(json.results) ? json.results : Array.isArray(json) ? json : [];
    for (const t of list) {
      const status = t.status ?? (t.ok === true || t.passed === true ? 'passed' : t.ok === false || t.passed === false ? 'failed' : 'unknown');
      tests.push({ name: String(t.name ?? t.title ?? t.id ?? '?'), status: status === 'pass' || status === 'ok' ? 'passed' : status === 'fail' ? 'failed' : status, durationMs: t.durationMs ?? t.duration ?? null });
    }
  }
  const count = (status) => tests.filter((t) => t.status === status).length;
  if (tests.length === 0 && typeof json.passed !== 'number') return null;
  return {
    source: rel(path),
    measuredAt: mtime(path),
    tests: tests.length || (json.passed ?? 0) + (json.failed ?? 0),
    passed: tests.length ? count('passed') : (json.passed ?? 0),
    failed: tests.length ? tests.length - count('passed') - count('skipped') : (json.failed ?? 0),
    skipped: count('skipped'),
    list: tests,
  };
}

/* ------------------------------------------------------------------ Gherkin features (static; no run needed) */
function featureReport() {
  const dir = at('features');
  if (!existsSync(dir)) return null;
  const files = [];
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const full = join(d, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name.endsWith('.feature')) files.push(full);
    }
  };
  walk(dir);
  const keyword = /^(Given|When|Then|And|But|\*) /;
  const scenarios = [];
  for (const file of files) {
    let feature = '';
    let tags = [];
    let current;
    for (const raw of readFileSync(file, 'utf8').split('\n')) {
      const line = raw.trim();
      if (line.startsWith('@')) tags = line.split(/\s+/).filter((t) => t.startsWith('@'));
      else if (/^Feature:/.test(line)) { feature = line.replace(/^Feature:\s*/, ''); tags = []; }
      else if (/^(Scenario|Scenario Outline):/.test(line)) {
        current = { feature, file: rel(file), name: line.replace(/^[^:]+:\s*/, ''), tags, steps: 0 };
        scenarios.push(current);
        tags = [];
      } else if (/^Background:/.test(line)) current = undefined;
      else if (current && keyword.test(line)) current.steps += 1;
    }
  }
  return { source: 'features/**/*.feature', features: files.length, scenarios: scenarios.length, steps: scenarios.reduce((n, s) => n + s.steps, 0), list: scenarios };
}

/* ------------------------------------------------------------------ Stryker disable comments */
function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(path, out);
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name)) out.push(path);
  }
  return out;
}

function strykerDisables() {
  const found = [];
  for (const dir of ['src', 'web/src', 'extension/src']) {
    for (const path of walkFiles(at(dir))) {
      const lines = readFileSync(path, 'utf8').split('\n');
      lines.forEach((text, index) => {
        const match = /\/\/\s*Stryker disable\s*(next-line|all)?\s*([A-Za-z, ]*?)\s*(?::\s*(.*))?$/.exec(text);
        if (!match) return;
        let reason = match[3] ?? '';
        // A reason may continue on following comment-only lines.
        for (let next = index + 1; next < lines.length && /^\s*\/\/(?!\s*Stryker)/.test(lines[next]); next += 1) {
          reason += ` ${lines[next].replace(/^\s*\/\/\s*/, '')}`;
        }
        found.push({
          file: rel(path),
          line: index + 1,
          scope: match[1] === 'all' ? 'file' : match[1] === 'next-line' ? 'next-line' : 'block',
          mutator: match[2].trim() || 'all',
          reason: reason.trim(),
        });
      });
    }
  }
  return found.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

/* ------------------------------------------------------------------ cost */
function costReport() {
  const modelPath = at('docs', 'cost-model.json');
  const model = readJson(modelPath);
  if (!model) return null;
  let results = null;
  const tsx = at('node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx');
  const infraTsx = at('infra', 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx');
  const runner = existsSync(tsx) ? tsx : existsSync(infraTsx) ? infraTsx : undefined;
  if (runner) {
    const out = run(runner, [at('scripts', 'cost.mjs'), '--json']);
    try {
      results = JSON.parse(out);
    } catch {
      notes.push('cost: `tsx scripts/cost.mjs --json` did not print JSON');
    }
  } else {
    notes.push('cost: tsx is not installed (run `npm ci`); computed results are missing');
  }
  const strip = ({ $comment, ...rest }) => rest;
  return {
    source: rel(modelPath),
    model: {
      asOf: model.asOf ?? null,
      region: model.region ?? null,
      currency: model.currency ?? null,
      notes: model.notes ?? [],
      prices: model.prices ?? {},
      freeTier: model.freeTier ?? {},
      assumptions: Object.fromEntries(
        Object.entries(model.assumptions ?? {}).map(([key, value]) =>
          typeof value === 'object' && value !== null ? [key, { values: strip(value), comment: value.$comment ?? '' }] : [key, { values: { value }, comment: '' }],
        ),
      ),
      scenarios: model.scenarios ?? [],
    },
    results,
  };
}

/* ------------------------------------------------------------------ assemble */
const data = {
  schema: 1,
  generatedAt: new Date().toISOString(),
  git: gitInfo(),
  tests: {
    root: testReport(at('reports', 'vitest.json'), root),
    infra: testReport(at('reports', 'vitest-infra.json'), at('infra')),
  },
  coverage: coverageReport(at('reports', 'coverage', 'coverage-summary.json')),
  mutation: mutationReport(),
  e2e: e2eReport(at('reports', 'e2e.json')),
  bdd: featureReport(),
  strykerDisables: strykerDisables(),
  cost: costReport(),
  notes,
};

const outPath = at('docs', 'assets', 'data.js');
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(
  outPath,
  `// GENERATED by scripts/docs-data.mjs - do not edit. Regenerate: node scripts/docs-data.mjs\nwindow.MEETUP_DATA = ${JSON.stringify(data, null, 1)};\n`,
);

const state = (value) => (value ? 'ok' : 'missing');
console.log(
  [
    `wrote ${rel(outPath)}`,
    `  tests(root)=${state(data.tests.root)} tests(infra)=${state(data.tests.infra)} coverage=${state(data.coverage)}`,
    `  mutation=${data.mutation ? data.mutation.kind : 'missing'} e2e=${state(data.e2e)} cost=${data.cost?.results ? 'ok' : data.cost ? 'model only' : 'missing'}`,
    `  stryker disable comments=${data.strykerDisables.length} commit=${data.git?.short ?? 'unknown'}`,
    ...notes.map((note) => `  note: ${note}`),
  ].join('\n'),
);
