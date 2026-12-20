import { describe, expect, it } from 'vitest';
import type { NotionGateway } from '../core/ports.js';
import type { DetectedMeetingBlock, SourceTranscript } from '../core/types.js';
import { parseArgs, runProbe, type ProbeState } from './probe-notion.js';

const SECRET = 'ZZ-極秘の議事内容-ZZ';
const TITLE = 'TITLE-極秘タイトル';
const SPEAKER = 'SPEAKER-山田';
const BLOCK = '0123456789abcdef0123456789abcdef';
const START = new Date(2026, 0, 5, 10, 0, 0).getTime();

interface Step {
  state?: ProbeState;
  /** Number of characters of transcript text. */
  chars?: number;
  segments?: number;
  listError?: Error;
  fetchError?: unknown;
  noBlocks?: boolean;
}

function block(id: string, lastActivityAt: string, state: ProbeState): DetectedMeetingBlock {
  return { pageId: id, blockId: id, parentId: '', title: TITLE, state, transcriptBlockId: id, lastActivityAt };
}

function world(steps: Step[], opts: { argv?: string[]; token?: string | undefined; stopAfter?: number; pages?: { NOTION_ONLY_PAGE?: string; NOTION_ALL_PAGES?: string } } = {}) {
  const lines: string[] = [];
  let clock = START;
  let index = 0;
  const sleeps: number[] = [];
  const fetched: string[] = [];
  let listCalls = 0;
  const gateway: NotionGateway = {
    async listRecentMeetingBlocks(limit) {
      expect(limit).toBeGreaterThan(0);
      listCalls++;
      const step = steps[Math.min(index, steps.length - 1)]!;
      if (step.listError) throw step.listError;
      if (step.noBlocks) return [];
      return [block('old', '2020-01-01T00:00:00.000Z', 'ended'), block(BLOCK, '2026-01-05T01:00:00.000Z', step.state ?? 'in_progress'), block('ab-cd', '2020-01-01T00:00:00.000Z', 'ended'), block('plain', '2020-01-01T00:00:00.000Z', 'ended'), block('tie', '2026-01-05T01:00:00.000Z', 'ended'), block('older', '2021-01-01T00:00:00.000Z', 'ended')];
    },
    async fetchTranscript(id): Promise<SourceTranscript> {
      fetched.push(id);
      const step = steps[Math.min(index, steps.length - 1)]!;
      if ('fetchError' in step) throw step.fetchError;
      const n = step.segments ?? (step.chars ? 1 : 0);
      const per = n === 0 ? 0 : Math.floor((step.chars ?? 0) / n);
      const segments = Array.from({ length: n }, (_, i) => ({
        sourceId: `s${i}`,
        speaker: SPEAKER,
        text: (SECRET.repeat(100) + 'x'.repeat(per)).slice(0, i === n - 1 ? (step.chars ?? 0) - per * (n - 1) : per),
      }));
      return { state: step.state === 'not_started' ? 'in_progress' : (step.state ?? 'in_progress'), title: TITLE, segments };
    },
    // (with a page list the probe reads the listed pages one by one; in this world every block is its own page)
    findMeetingBlocks: async (pageId) => {
      const key = (id: string): string => id.replace(/-/g, '').toLowerCase();
      return (await gateway.listRecentMeetingBlocks(1)).filter((b) => key(b.pageId) === key(pageId));
    },
    postBoardLink: async () => [],
    updateBoardLink: async () => {},
    removeBoardLink: async () => {},
    writeResults: async () => [],
    canReadPage: async () => true,
    pageTitle: async () => undefined,
  };
  const run = () =>
    runProbe({
      argv: opts.argv ?? ['--interval', '10', '--minutes', '1'],
      token: 'token' in opts ? opts.token : 'secret-token',
      pages: opts.pages ?? { NOTION_ALL_PAGES: 'true' },
      makeGateway: (token) => {
        expect(token).toBe('secret-token');
        return gateway;
      },
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
        index++;
      },
      print: (line) => lines.push(line),
      shouldStop: () => opts.stopAfter !== undefined && sleeps.length >= opts.stopAfter,
    });
  return { run, lines, sleeps, fetched, listCalls: () => listCalls };
}

const grow = (n: number, state: ProbeState = 'in_progress'): Step[] => Array.from({ length: n }, (_, i) => ({ state, chars: 100 * (i + 1) }));

describe('probe-notion', () => {
  it('says 会議中に読める when the transcript grows while the status is in progress', async () => {
    const w = world([{ state: 'in_progress', chars: 0 }, { chars: 40, segments: 2 }, { chars: 40, segments: 2 }, { chars: 100, segments: 3 }, { state: 'ended', chars: 100, segments: 3 }, { state: 'ended', chars: 100 }, { state: 'ended', chars: 100 }], { argv: ['--interval', '10', '--minutes', '1'] });
    const result = await w.run();
    expect(result.verdict).toBe('会議中に読める');
    expect(result.exitCode).toBe(0);
    expect(w.lines[0]).toMatch(/^10:00:00 01234567 状態=in_progress セグメント=0 文字数=0$/);
    expect(w.lines[1]).toMatch(/^10:00:10 01234567 状態=in_progress セグメント=2 文字数=40 変化=\+40$/);
    expect(w.lines[2]).toMatch(/^10:00:20 .* 文字数=40 変化=\+0$/);
    expect(w.lines[3]).toMatch(/^10:00:30 .* セグメント=3 文字数=100 変化=\+60$/);
    expect(w.lines[4]).toMatch(/^10:00:40 .* 状態=ended .* 変化=\+0$/);
    const summary = w.lines.join('\n');
    expect(summary).toContain('確認した回数: 6（見つからない 0 回、エラー 0 回）');
    expect(summary).toContain('録音中に文字数が増えたか: はい');
    expect(summary).toContain('中央値 20 秒 / 最大 20 秒（増加 2 回）');
    expect(summary).toContain('最初に文字が現れた時刻: 開始から 10 秒（状態 in_progress）');
    expect(summary).toContain('判定: 会議中に読める');
    expect(w.fetched.every((id) => id === BLOCK)).toBe(true);
    expect(w.sleeps.every((ms) => ms === 10_000)).toBe(true);
  });

  it('computes the median and maximum of the gaps between increases', async () => {
    // increases at 10, 20, 40, 70 s: gaps 10, 20, 30
    const odd = world([0, 10, 20, 20, 30, 30, 30, 40].map((c) => ({ chars: c })), { argv: ['--interval', '10', '--minutes', '2'] });
    await odd.run();
    expect(odd.lines.join('\n')).toContain('中央値 20 秒 / 最大 30 秒（増加 4 回）');
    // increases at 10, 20, 40, 70, 110 s: gaps 10, 20, 30, 40
    const even = world([0, 10, 20, 20, 30, 30, 30, 40, 40, 40, 40, 50].map((c) => ({ chars: c })), { argv: ['--interval', '10', '--minutes', '2'] });
    await even.run();
    expect(even.lines.join('\n')).toContain('中央値 25 秒 / 最大 40 秒（増加 5 回）');
    // increases at 30, 40, 50, 60 and 70 s... gaps 40, 10, 30 given as: increases at 10, 50, 60, 90 s
    const unsorted = world([0, 10, 10, 10, 10, 20, 30, 30, 30, 40].map((c) => ({ chars: c })), { argv: ['--interval', '10', '--minutes', '2'] });
    await unsorted.run();
    expect(unsorted.lines.join('\n')).toContain('中央値 30 秒 / 最大 40 秒（増加 4 回）');
  });

  it('shows a shrinking transcript as a negative change', async () => {
    const w = world([{ chars: 50 }, { chars: 20 }, { chars: 20 }], { argv: ['--interval', '10', '--minutes', '0.4'] });
    await w.run();
    expect(w.lines[1]).toMatch(/文字数=20 変化=-30$/);
    expect(w.lines[2]).toMatch(/文字数=20 変化=\+0$/);
  });

  it('says 会議終了後にしか読めない when text only appears after the status changed', async () => {
    const w = world([{ chars: 0 }, { chars: 0 }, { chars: 0 }, { state: 'ended', chars: 500 }, { state: 'ended', chars: 500 }], { argv: ['--interval', '10', '--minutes', '0.7'] });
    const result = await w.run();
    expect(result.verdict).toBe('会議終了後にしか読めない');
    expect(w.lines.join('\n')).toContain('録音中に文字数が増えたか: いいえ');
    expect(w.lines.join('\n')).toContain('中央値 - / 最大 -（増加 1 回）');
    expect(w.lines.join('\n')).toContain('最初に文字が現れた時刻: 開始から 30 秒（状態 ended）');
  });

  it('cannot tell when the meeting had already ended at the first poll', async () => {
    const w = world([{ state: 'ended', chars: 500 }], { argv: ['--interval', '10', '--minutes', '0.3'] });
    const result = await w.run();
    expect(result.verdict).toBe('判定できない（最初の確認時点で会議はすでに終了していました。録音中の会議で再実行してください）');
  });

  it('cannot tell when text is there from the start but never grows', async () => {
    const w = world([{ chars: 50 }, { chars: 50 }], { argv: ['--interval', '10', '--minutes', '0.3'] });
    const result = await w.run();
    expect(result.verdict).toBe('判定できない（文字は返りましたが、録音中の増加を観測できませんでした。観測の時間を延ばしてください）');
  });

  it('cannot tell when no text ever came back', async () => {
    const recording = await world([{ chars: 0 }, { chars: 0 }], { argv: ['--interval', '10', '--minutes', '0.3'] }).run();
    expect(recording.verdict).toContain('判定できない（録音中に文字が一度も返りませんでした');
    const quiet = world([{ chars: 0 }], { argv: ['--minutes', '0.1'] });
    await quiet.run();
    expect(quiet.lines.join('\n')).toContain('最初に文字が現れた時刻: なし');
    const notStarted = await world([{ state: 'not_started', chars: 0 }], { argv: ['--interval', '10', '--minutes', '0.1'] }).run();
    expect(notStarted.verdict).toBe('判定できない（文字が一度も返りませんでした）');
  });

  it('cannot tell, with the reason, when no meeting note is found', async () => {
    const w = world([{ noBlocks: true }], { argv: ['--interval', '10', '--minutes', '0.3'] });
    const result = await w.run();
    expect(result.verdict).toBe('判定できない（会議ノートが見つかりませんでした）');
    expect(w.lines[0]).toBe('10:00:00 会議ノートが見つかりません');
    expect(w.lines.join('\n')).toContain('確認した回数: 0（見つからない 2 回、エラー 0 回）');
    expect(w.fetched).toEqual([]);
  });

  it('reports an API error as a line (name and status only) and keeps going', async () => {
    const boom = Object.assign(new Error(`Notion API failed ${SECRET}`), { name: 'NotionHttpError', status: 429 });
    const w = world([{ listError: boom }, { fetchError: new Error(SECRET) }, { fetchError: null }, { chars: 10 }, { chars: 25 }], { argv: ['--interval', '10', '--minutes', '0.7'] });
    const result = await w.run();
    expect(w.lines[0]).toBe('10:00:00 エラー: NotionHttpError (HTTP 429)（続行します）');
    expect(w.lines[1]).toBe('10:00:10 エラー: Error（続行します）');
    expect(w.lines[2]).toBe('10:00:20 エラー: Error（続行します）');
    expect(w.lines[3]).toMatch(/^10:00:30 01234567 .* 文字数=10$/);
    expect(w.lines[4]).toMatch(/文字数=25 変化=\+15$/);
    expect(result.verdict).toBe('会議中に読める');
    expect(w.lines.join('\n')).toContain('エラー 3 回');
  });

  it('says why when every poll failed', async () => {
    const result = await world([{ listError: new Error('x') }], { argv: ['--interval', '10', '--minutes', '0.2'] }).run();
    expect(result.verdict).toBe('判定できない（API エラーで一度も読めませんでした）');
    const both = await world([{ listError: new Error('x') }, { noBlocks: true }], { argv: ['--interval', '10', '--minutes', '0.2'] }).run();
    expect(both.verdict).toBe('判定できない（会議ノートが見つかりませんでした・API エラーで一度も読めませんでした）');
  });

  it('never prints transcript text, titles, speakers, the token or the full block id', async () => {
    const w = world([...grow(3), { state: 'ended', chars: 300, segments: 2 }, { fetchError: new Error(SECRET) }], { argv: ['--interval', '10', '--minutes', '1'] });
    await w.run();
    const all = w.lines.join('\n');
    expect(all).not.toContain('ZZ');
    expect(all).not.toContain('極秘');
    expect(all).not.toContain(TITLE);
    expect(all).not.toContain(SPEAKER);
    expect(all).not.toContain('secret-token');
    expect(all).not.toContain(BLOCK);
    expect(all).toContain('01234567');
  });

  it('exits with a Japanese message when NOTION_TOKEN is missing, without touching Notion', async () => {
    for (const token of [undefined, '']) {
      const w = world([{ chars: 1 }], { token });
      const result = await w.run();
      expect(result).toEqual({ exitCode: 2, verdict: undefined });
      expect(w.lines).toHaveLength(1);
      expect(w.lines[0]).toContain('NOTION_TOKEN が設定されていません');
      expect(w.fetched).toEqual([]);
    }
  });

  it('refuses to start without NOTION_ONLY_PAGE or NOTION_ALL_PAGES, without touching Notion', async () => {
    for (const pages of [{}, { NOTION_ONLY_PAGE: ' , ' }, { NOTION_ALL_PAGES: 'false' }, { NOTION_ALL_PAGES: '1' }]) {
      const w = world([{ chars: 1 }], { pages });
      expect(await w.run()).toEqual({ exitCode: 2, verdict: undefined });
      expect(w.lines).toHaveLength(1);
      expect(w.lines[0]).toContain('NOTION_ONLY_PAGE が設定されていません');
      expect(w.lines[0]).toContain('NOTION_ALL_PAGES=true');
      expect(w.listCalls()).toBe(0);
      expect(w.fetched).toEqual([]);
    }
  });

  it('with a list, only considers the blocks in those pages: the newest of ALL pages is not read', async () => {
    const w = world([{ chars: 5, state: 'ended' }], { argv: ['--interval', '10', '--minutes', '0.1'], pages: { NOTION_ONLY_PAGE: 'older, ab-cd' } });
    await w.run();
    expect(w.fetched.length).toBeGreaterThan(0);
    expect(new Set(w.fetched)).toEqual(new Set(['older']));
  });

  it('with a list, reads the block named by --block when its page is listed, whatever the case and hyphens of the id', async () => {
    const pages = { NOTION_ONLY_PAGE: 'AB-CD' };
    const w = world([{ chars: 5, state: 'ended' }], { argv: ['--block', 'abcd', '--minutes', '0.1'], pages });
    // (the listed block 'ab-cd' is asked for as 'abcd': the same id as Notion compares it)
    await w.run();
    expect(new Set(w.fetched)).toEqual(new Set(['abcd']));
  });

  it('with a list, refuses --block outside it: it is never read', async () => {
    const w = world([{ chars: 5 }], { argv: ['--block', BLOCK, '--interval', '10', '--minutes', '0.1'], pages: { NOTION_ONLY_PAGE: 'older' } });
    const result = await w.run();
    expect(w.fetched).toEqual([]);
    expect(result.exitCode).toBe(0);
    expect(result.verdict).toMatch(/^判定できない（会議ノートが見つかりませんでした）$/);
    expect(w.lines.join('\n')).toContain('NOTION_ONLY_PAGE のページの会議ノートとして見つかりません');
    expect(w.lines.join('\n')).not.toContain(BLOCK);
  });

  it('with a list and nothing on it, reports no meeting note and reads nothing', async () => {
    const w = world([{ chars: 5 }], { argv: ['--minutes', '0.1'], pages: { NOTION_ONLY_PAGE: 'nowhere' } });
    const result = await w.run();
    expect(w.fetched).toEqual([]);
    expect(w.lines.join('\n')).toContain('会議ノートが見つかりません');
    expect(result.verdict).toMatch(/会議ノートが見つかりませんでした/);
  });

  it('lets the list win over NOTION_ALL_PAGES=true, and reads every page with the switch alone', async () => {
    const both = world([{ chars: 5 }], { argv: ['--minutes', '0.1'], pages: { NOTION_ONLY_PAGE: 'older', NOTION_ALL_PAGES: 'true' } });
    await both.run();
    expect(new Set(both.fetched)).toEqual(new Set(['older']));
    const all = world([{ chars: 5 }], { argv: ['--minutes', '0.1'], pages: { NOTION_ALL_PAGES: 'true' } });
    await all.run();
    expect(new Set(all.fetched)).toEqual(new Set([BLOCK]));
  });

  it('exits with a message for a bad argument', async () => {
    const w = world([{ chars: 1 }], { argv: ['--interval', '0'] });
    const result = await w.run();
    expect(result.exitCode).toBe(2);
    expect(w.lines[0]).toContain('--interval には 0 より大きい数が必要です');
    expect(w.lines[0]).toContain('使い方:');
    expect(w.sleeps).toEqual([]);
  });

  it('follows --block instead of the newest block, matching ids without dashes and case', async () => {
    const w = world([{ state: 'ended', chars: 5 }], { argv: ['--block', 'OLD', '--minutes', '0.1'] });
    await w.run();
    expect(w.fetched[0]).toBe('OLD');
    // 'OLD' is not in the list ('old' is, same id ignoring case): its status comes from the list, not the transcript
    expect(w.lines[0]).toMatch(/^10:00:00 OLD 状態=ended /);
  });

  it('takes the status from the transcript when the block is no longer in the recent list', async () => {
    const w = world([{ state: 'in_progress', chars: 5 }], { argv: ['--block', 'gone', '--minutes', '0.1'] });
    await w.run();
    expect(w.lines[0]).toMatch(/^10:00:00 gone 状態=in_progress /);
  });

  it('shortens a dashed block id to its first 8 characters and sticks to the first block found', async () => {
    const w = world([{ chars: 5 }], { argv: ['--interval', '10', '--minutes', '0.3'] });
    await w.run();
    expect(new Set(w.fetched)).toEqual(new Set([BLOCK]));
    const dashed = world([{ chars: 5 }], { argv: ['--block', 'abcdef12-3456-7890-abcd-ef1234567890', '--minutes', '0.1'] });
    await dashed.run();
    expect(dashed.lines[0]).toMatch(/^10:00:00 abcdef12 /);
    const early = world([{ chars: 5 }], { argv: ['--block', '0123-4567-89ab', '--minutes', '0.1'] });
    await early.run();
    expect(early.lines[0]).toMatch(/^10:00:00 01234567 /);
    // the list has the id with dashes, the request without
    const listed = world([{ state: 'in_progress', chars: 5 }], { argv: ['--block', 'ABCD', '--minutes', '0.1'] });
    await listed.run();
    expect(listed.lines[0]).toMatch(/^10:00:00 ABCD 状態=ended /);
    const reverse = world([{ state: 'in_progress', chars: 5 }], { argv: ['--block', 'PL-AIN', '--minutes', '0.1'] });
    await reverse.run();
    expect(reverse.lines[0]).toMatch(/^10:00:00 PLAIN 状態=ended /);
  });

  it('stops at the time limit but always polls at least once, and stops on request', async () => {
    const w = world([{ chars: 5 }], { argv: ['--interval', '30', '--minutes', '0.6'] });
    await w.run();
    expect(w.lines.filter((l) => l.includes('文字数=')).length).toBe(2); // at 0 s and 30 s
    const exact = world([{ chars: 5 }], { argv: ['--interval', '30', '--minutes', '0.5'] });
    await exact.run();
    expect(exact.lines.filter((l) => l.includes('文字数=')).length).toBe(1); // 30 s is the limit: no poll at it
    const once = world([{ chars: 5 }], { argv: ['--interval', '30', '--minutes', '0.1'] });
    await once.run();
    expect(once.lines.filter((l) => l.includes('文字数=')).length).toBe(1);
    expect(once.sleeps).toEqual([30_000]);
    const stopped = world([{ chars: 5 }], { argv: ['--interval', '10', '--minutes', '30'], stopAfter: 2 });
    await stopped.run();
    expect(stopped.sleeps).toHaveLength(2);
    expect(stopped.lines.filter((l) => l.includes('文字数=')).length).toBe(2);
    expect(stopped.lines.some((l) => l.includes('--- まとめ ---'))).toBe(true);
  });

  it('does not sleep once it has to stop', async () => {
    const w = world([{ chars: 5 }], { argv: ['--interval', '10', '--minutes', '30'], stopAfter: 0 });
    await w.run();
    expect(w.sleeps).toEqual([]);
    expect(w.lines.some((l) => l.includes('--- まとめ ---'))).toBe(true);
  });

  it('uses defaults of 10 s and 30 min', async () => {
    const w = world([{ chars: 5 }], { argv: [], stopAfter: 3 });
    await w.run();
    expect(w.sleeps).toEqual([10_000, 10_000, 10_000]);
    const long = world([{ chars: 5 }], { argv: [] });
    await long.run();
    expect(long.sleeps).toHaveLength(180);
  });
});

interface Item {
  id: string;
  state: ProbeState;
  at: string;
  chars: number;
}

function scripted(steps: Item[][], argv: string[]) {
  const lines: string[] = [];
  let clock = START;
  let index = 0;
  const fetched: string[] = [];
  const at = (): Item[] => steps[Math.min(index, steps.length - 1)]!;
  const gateway: NotionGateway = {
    async listRecentMeetingBlocks() {
      return at().map((i) => block(i.id, i.at, i.state));
    },
    async fetchTranscript(id): Promise<SourceTranscript> {
      fetched.push(id);
      const item = at().find((i) => i.id === id)!;
      return { state: item.state === 'ended' ? 'ended' : 'in_progress', title: TITLE, segments: item.chars > 0 ? [{ sourceId: 's', speaker: SPEAKER, text: 'x'.repeat(item.chars) }] : [] };
    },
    findMeetingBlocks: async () => [],
    postBoardLink: async () => [],
    updateBoardLink: async () => {},
    removeBoardLink: async () => {},
    writeResults: async () => [],
    canReadPage: async () => true,
    pageTitle: async () => undefined,
  };
  const run = () =>
    runProbe({
      argv,
      token: 'secret-token',
      pages: { NOTION_ALL_PAGES: 'true' },
      makeGateway: () => gateway,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        index++;
      },
      print: (line) => lines.push(line),
      shouldStop: () => index >= steps.length,
    });
  return { run, lines, fetched };
}

const item = (id: string, state: ProbeState, chars: number, at = '2026-01-05T01:00:00.000Z'): Item => ({ id, state, chars, at });
const ARGV = ['--interval', '10', '--minutes', '5'];

describe('probe-notion block choice', () => {
  it('moves from an ended block to a new in-progress one, and counts only the new one', async () => {
    const w = scripted(
      [
        [item('aaaaaaaa1', 'ended', 500)],
        [item('aaaaaaaa1', 'ended', 500), item('bbbbbbbb2', 'in_progress', 0, '2026-01-05T02:00:00.000Z')],
        [item('aaaaaaaa1', 'ended', 500), item('bbbbbbbb2', 'in_progress', 30, '2026-01-05T02:00:00.000Z')],
        [item('aaaaaaaa1', 'ended', 500), item('bbbbbbbb2', 'in_progress', 80, '2026-01-05T02:00:00.000Z')],
      ],
      ARGV,
    );
    const result = await w.run();
    expect(w.lines[0]).toMatch(/^10:00:00 aaaaaaaa 状態=ended .* 文字数=500$/);
    expect(w.lines[1]).toBe('10:00:10 録音中の別の会議ノートに切り替えました（bbbbbbbb）');
    expect(w.lines[2]).toMatch(/^10:00:10 bbbbbbbb 状態=in_progress セグメント=0 文字数=0$/);
    expect(w.lines[3]).toMatch(/^10:00:20 bbbbbbbb .* 文字数=30 変化=\+30$/);
    expect(w.lines.filter((l) => l.includes('切り替え'))).toHaveLength(1);
    const text = w.lines.join('\n');
    expect(text).toContain('確認した回数: 3（');
    expect(text).toContain('増加 2 回');
    expect(text).toContain('最初に文字が現れた時刻: 開始から 10 秒');
    expect(result.verdict).toBe('会議中に読める');
  });

  it('does not count the switch itself as an increase', async () => {
    const w = scripted(
      [
        [item('aaaaaaaa1', 'ended', 10)],
        [item('aaaaaaaa1', 'ended', 10), item('bbbbbbbb2', 'in_progress', 500, '2026-01-05T02:00:00.000Z')],
        [item('aaaaaaaa1', 'ended', 10), item('bbbbbbbb2', 'in_progress', 500, '2026-01-05T02:00:00.000Z')],
      ],
      ARGV,
    );
    const result = await w.run();
    expect(w.lines.join('\n')).toContain('増加 0 回');
    expect(w.lines[2]).not.toContain('変化=');
    expect(result.verdict).toMatch(/^判定できない（文字は返りましたが/);
  });

  it('prefers the most recently active of two in-progress blocks, not following the order of the list', async () => {
    const w = scripted([[item('aaaaaaaa1', 'in_progress', 5, '2026-01-05T03:00:00.000Z'), item('bbbbbbbb2', 'in_progress', 5, '2026-01-05T02:00:00.000Z'), item('cccccccc3', 'ended', 5, '2026-01-05T04:00:00.000Z')]], ARGV);
    await w.run();
    expect(new Set(w.fetched)).toEqual(new Set(['aaaaaaaa1']));
    expect(w.lines.join('\n')).not.toContain('切り替え');
    const w2 = scripted([[item('aaaaaaaa1', 'in_progress', 5, '2026-01-05T02:00:00.000Z'), item('bbbbbbbb2', 'in_progress', 5, '2026-01-05T03:00:00.000Z')]], ARGV);
    await w2.run();
    expect(new Set(w2.fetched)).toEqual(new Set(['bbbbbbbb2']));
    // equally active: the first listed
    const w3 = scripted([[item('aaaaaaaa1', 'in_progress', 5), item('bbbbbbbb2', 'in_progress', 5)]], ARGV);
    await w3.run();
    expect(new Set(w3.fetched)).toEqual(new Set(['aaaaaaaa1']));
  });

  it('keeps following a block that ended while no other block is in progress', async () => {
    const w = scripted(
      [
        [item('aaaaaaaa1', 'in_progress', 10), item('zzzzzzzz9', 'ended', 1, '2026-01-05T05:00:00.000Z')],
        [item('aaaaaaaa1', 'in_progress', 40), item('zzzzzzzz9', 'ended', 1, '2026-01-05T05:00:00.000Z')],
        [item('aaaaaaaa1', 'ended', 40), item('zzzzzzzz9', 'ended', 1, '2026-01-05T05:00:00.000Z')],
        [item('aaaaaaaa1', 'ended', 40), item('zzzzzzzz9', 'ended', 1, '2026-01-05T05:00:00.000Z')],
      ],
      ARGV,
    );
    const result = await w.run();
    expect(new Set(w.fetched)).toEqual(new Set(['aaaaaaaa1']));
    expect(w.lines.join('\n')).not.toContain('切り替え');
    expect(w.lines.join('\n')).toContain('確認した回数: 4（');
    expect(result.verdict).toBe('会議中に読める');
  });

  it('never switches with --block, even when another block is in progress', async () => {
    const w = scripted([[item('aaaaaaaa1', 'ended', 10), item('bbbbbbbb2', 'in_progress', 50, '2026-01-05T02:00:00.000Z')]], ['--block', 'aaaaaaaa1', '--interval', '10', '--minutes', '5']);
    const result = await w.run();
    expect(new Set(w.fetched)).toEqual(new Set(['aaaaaaaa1']));
    expect(w.lines.join('\n')).not.toContain('切り替え');
    expect(result.verdict).toMatch(/^判定できない（最初の確認時点で会議はすでに終了していました/);
  });
});

describe('parseArgs', () => {
  it('reads the options', () => {
    expect(parseArgs([])).toEqual({ intervalSeconds: 10, minutes: 30, blockId: undefined });
    expect(parseArgs(['--interval', '2.5', '--minutes', '5', '--block', 'abc'])).toEqual({ intervalSeconds: 2.5, minutes: 5, blockId: 'abc' });
  });

  it('rejects what it cannot use, with the usage', () => {
    for (const argv of [['--block'], ['--block', ''], ['--interval'], ['--interval', ' '], ['--interval', 'x'], ['--minutes', '-1'], ['--minutes', 'Infinity'], ['--what', '1'], ['stray']]) {
      const result = parseArgs(argv);
      expect(typeof result).toBe('string');
      expect(result).toContain('使い方: npm run probe:notion');
    }
    expect(parseArgs(['--block'])).toContain('--block にはブロック ID が必要です');
    expect(parseArgs(['--minutes', 'x'])).toContain('--minutes には 0 より大きい数が必要です');
    expect(parseArgs(['--what', '1'])).toContain('知らない引数です: --what');
  });
});
