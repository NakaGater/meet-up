/**
 * `npm run probe:notion`: asks the real Notion API ONE question: while a Notion AI meeting note is still
 * recording, does the public API already return its transcript, and how far behind real time is it?
 *
 * It polls exactly as production does (`listRecentMeetingBlocks` to find the block and its status, `fetchTranscript`
 * to read it) and prints one line per poll and a summary. Meeting content is confidential: only counts, the status
 * and the first 8 characters of the block id are ever printed (never text, titles, speakers or error messages).
 *
 * Without `--block` it follows, on every poll, the most recently active block that is in progress (else the one it
 * already follows, else the newest), so a recording started after the probe did is picked up; a switch resets the counts.
 *
 * It only looks at the pages on `NOTION_ONLY_PAGE` (or, deliberately, every page with `NOTION_ALL_PAGES=true`); `--block` must be
 * a meeting note in one of those pages.
 *
 * `runProbe` is pure apart from what it is handed (clock, sleep, gateway, output); the process wiring is at the end.
 */
import { pathToFileURL } from 'node:url';
import { HttpNotionGateway } from '../adapters/notion-http.js';
import type { NotionGateway } from '../core/ports.js';
import type { DetectedMeetingBlock } from '../core/types.js';
import { onlyPages, pagePolicyFromEnv } from './only-pages.js';

export type ProbeState = 'not_started' | 'in_progress' | 'ended';

export interface ProbeOptions {
  intervalSeconds: number;
  minutes: number;
  /** Probe this block instead of the newest one. */
  blockId: string | undefined;
}

export interface ProbeDeps {
  argv: string[];
  token: string | undefined;
  /** `NOTION_ONLY_PAGE` / `NOTION_ALL_PAGES` as the environment has them (the same rule as `npm run dev`). */
  pages: { NOTION_ONLY_PAGE?: string | undefined; NOTION_ALL_PAGES?: string | undefined };
  makeGateway: (token: string) => NotionGateway;
  /** Epoch milliseconds. */
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  print: (line: string) => void;
  /** True once the user asked to stop (Ctrl-C). */
  shouldStop: () => boolean;
}

export type Verdict = '会議中に読める' | '会議終了後にしか読めない' | `判定できない（${string}）`;

export interface ProbeResult {
  exitCode: number;
  verdict: Verdict | undefined;
}

const DEFAULT_INTERVAL_SECONDS = 10;
const DEFAULT_MINUTES = 30;
const LIST_LIMIT = 20;
const BLOCK_ID_SHOWN = 8;

export const USAGE = '使い方: npm run probe:notion -- [--interval 秒（既定 10）] [--minutes 分（既定 30）] [--block <ブロックID>]';

export function parseArgs(argv: string[]): ProbeOptions | string {
  const options: ProbeOptions = { intervalSeconds: DEFAULT_INTERVAL_SECONDS, minutes: DEFAULT_MINUTES, blockId: undefined };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--block') {
      if (value === undefined || value === '') return `--block にはブロック ID が必要です。\n${USAGE}`;
      options.blockId = value;
    } else if (flag === '--interval' || flag === '--minutes') {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) return `${flag} には 0 より大きい数が必要です。\n${USAGE}`;
      if (flag === '--interval') options.intervalSeconds = n;
      else options.minutes = n;
    } else {
      return `知らない引数です: ${flag}\n${USAGE}`;
    }
  }
  return options;
}

const sameId = (a: string, b: string): boolean => a.replace(/-/g, '').toLowerCase() === b.replace(/-/g, '').toLowerCase();

const shortId = (id: string): string => id.replace(/-/g, '').slice(0, BLOCK_ID_SHOWN);

/** The most recently active block (the first of equals). */
const newest = (blocks: DetectedMeetingBlock[]): DetectedMeetingBlock | undefined =>
  blocks.reduce<DetectedMeetingBlock | undefined>((best, b) => (best === undefined || b.lastActivityAt > best.lastActivityAt ? b : best), undefined);

const two = (n: number): string => String(n).padStart(2, '0');

function clockTime(ms: number): string {
  const d = new Date(ms);
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

/** Name and HTTP status only: an error message could carry page content. */
function describeError(error: unknown): string {
  const name = error instanceof Error ? error.name : 'Error';
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? `${name} (HTTP ${status})` : name;
}

interface Poll {
  at: number;
  status: ProbeState;
  characters: number;
}

const median = (values: number[]): number => {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

const seconds = (ms: number): string => `${Math.round(ms / 100) / 10} 秒`;

export function summarize(polls: Poll[], startedAt: number, problems: { notFound: number; errors: number }): { lines: string[]; verdict: Verdict } {
  const increases: Poll[] = [];
  let live = false;
  polls.forEach((poll, i) => {
    const before = polls[i - 1];
    if (before !== undefined && poll.characters > before.characters) {
      increases.push(poll);
      if (poll.status === 'in_progress') live = true;
    }
  });
  const firstText = polls.find((p) => p.characters > 0);
  const gaps = increases.slice(1).map((p, i) => p.at - increases[i]!.at);
  const sawInProgress = polls.some((p) => p.status === 'in_progress');

  let verdict: Verdict;
  if (live) verdict = '会議中に読める';
  else if (polls.length === 0) {
    const reasons: string[] = [];
    if (problems.notFound > 0) reasons.push('会議ノートが見つかりませんでした');
    if (problems.errors > 0) reasons.push('API エラーで一度も読めませんでした');
    verdict = `判定できない（${reasons.join('・')}）`;
  } else if (firstText === undefined) {
    verdict = `判定できない（${sawInProgress ? '録音中に文字が一度も返りませんでした。会議が短いか、まだ文字が出ていない可能性があります' : '文字が一度も返りませんでした'}）`;
  } else if (firstText.status === 'ended') {
    // The status never goes back from ended, so an in-progress poll before it had no text.
    verdict = sawInProgress ? '会議終了後にしか読めない' : '判定できない（最初の確認時点で会議はすでに終了していました。録音中の会議で再実行してください）';
  } else {
    verdict = '判定できない（文字は返りましたが、録音中の増加を観測できませんでした。観測の時間を延ばしてください）';
  }

  const lines = [
    '--- まとめ ---',
    `確認した回数: ${polls.length}（見つからない ${problems.notFound} 回、エラー ${problems.errors} 回）`,
    `録音中に文字数が増えたか: ${live ? 'はい（録音中に読めています）' : 'いいえ'}`,
    `増えた間隔（確認間隔の精度）: 中央値 ${gaps.length > 0 ? seconds(median(gaps)) : '-'} / 最大 ${gaps.length > 0 ? seconds(Math.max(...gaps)) : '-'}（増加 ${increases.length} 回）`,
    `最初に文字が現れた時刻: ${firstText ? `開始から ${seconds(firstText.at - startedAt)}（状態 ${firstText.status}）` : 'なし'}`,
    `判定: ${verdict}`,
  ];
  return { lines, verdict };
}

export async function runProbe(deps: ProbeDeps): Promise<ProbeResult> {
  const { print } = deps;
  if (!deps.token) {
    print('NOTION_TOKEN が設定されていません。Notion の内部インテグレーションのトークンを環境変数 NOTION_TOKEN に入れて実行してください。');
    return { exitCode: 2, verdict: undefined };
  }
  const options = parseArgs(deps.argv);
  if (typeof options === 'string') {
    print(options);
    return { exitCode: 2, verdict: undefined };
  }
  const policy = pagePolicyFromEnv(deps.pages);
  if (policy.kind === 'unset') {
    print('NOTION_ONLY_PAGE が設定されていません。見てよいページの ID（ページ URL の 32 桁の英数字。複数はカンマか空白区切り）を NOTION_ONLY_PAGE に入れてください。インテグレーションから見えるすべてのページを見てよい場合だけ NOTION_ALL_PAGES=true にしてください。');
    return { exitCode: 2, verdict: undefined };
  }
  const real = deps.makeGateway(deps.token);
  const gateway = policy.kind === 'list' ? onlyPages(real, policy.pageIds) : real;
  const startedAt = deps.now();
  const limitMs = options.minutes * 60_000;
  const polls: Poll[] = [];
  const problems = { notFound: 0, errors: 0 };
  let target = options.blockId;
  let followedAt = startedAt;
  let previous: number | undefined;

  const pollOnce = async (): Promise<void> => {
    const at = deps.now();
    const stamp = clockTime(at);
    try {
      const blocks = await gateway.listRecentMeetingBlocks(LIST_LIMIT);
      if (options.blockId === undefined) {
        // A block in progress beats the one followed so far (so a recording started since is picked up); else keep it; else the newest.
        const live = newest(blocks.filter((b) => b.state === 'in_progress'));
        if (live !== undefined && (target === undefined || !sameId(live.blockId, target))) {
          if (target !== undefined) {
            print(`${stamp} 録音中の別の会議ノートに切り替えました（${shortId(live.blockId)}）`);
            polls.length = 0;
            previous = undefined;
            followedAt = at;
          }
          target = live.blockId;
        }
        target ??= newest(blocks)?.blockId;
      }
      if (target === undefined) {
        problems.notFound++;
        print(`${stamp} 会議ノートが見つかりません`);
        return;
      }
      const id = target;
      const listed = blocks.find((b) => sameId(b.blockId, id));
      if (policy.kind === 'list' && listed === undefined) {
        // A block that is not among the listed pages' meeting notes is never read (its page is not known to be on the list).
        problems.notFound++;
        print(`${stamp} 指定のブロックは NOTION_ONLY_PAGE のページの会議ノートとして見つかりません（読みません）`);
        return;
      }
      const transcript = await gateway.fetchTranscript(id);
      const status: ProbeState = listed?.state ?? transcript.state;
      const characters = transcript.segments.reduce((sum, s) => sum + s.text.length, 0);
      const change = previous === undefined ? '' : ` 変化=${characters - previous >= 0 ? '+' : ''}${characters - previous}`;
      polls.push({ at, status, characters });
      previous = characters;
      print(`${stamp} ${shortId(id)} 状態=${status} セグメント=${transcript.segments.length} 文字数=${characters}${change}`);
    } catch (error) {
      problems.errors++;
      print(`${stamp} エラー: ${describeError(error)}（続行します）`);
    }
  };

  const finished = (): boolean => deps.shouldStop() || deps.now() - startedAt >= limitMs;
  do {
    await pollOnce();
    if (finished()) break;
    await deps.sleep(options.intervalSeconds * 1000);
  } while (!finished());

  const { lines, verdict } = summarize(polls, followedAt, problems);
  for (const line of lines) print(line);
  return { exitCode: 0, verdict };
}

// Stryker disable all: the process wiring only (token, clock, timers, Ctrl-C); everything it calls is tested above.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let stopped = false;
  let wake: (() => void) | undefined;
  process.on('SIGINT', () => {
    stopped = true;
    wake?.();
  });
  const result = await runProbe({
    argv: process.argv.slice(2),
    token: process.env.NOTION_TOKEN,
    pages: process.env,
    makeGateway: (token) => new HttpNotionGateway({ token, fetch, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }),
    now: () => Date.now(),
    sleep: (ms) =>
      new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      }),
    print: (line) => console.log(line),
    shouldStop: () => stopped,
  });
  process.exit(result.exitCode);
}
