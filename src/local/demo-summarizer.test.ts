import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { applyAiResult } from '../core/board.js';
import type { BoardState } from '../core/board.js';
import type { AiOp, AiResult, BoardItem, ItemKind, ItemStatus } from '../core/types.js';
import { DemoSummarizer } from './demo-summarizer.js';

type Line = string | [speaker: string, text: string];

function item(id: string, kind: ItemKind, text: string, status: ItemStatus, extra: Partial<BoardItem> = {}): BoardItem {
  const order = Number(id.slice(1));
  return {
    id,
    kind,
    text,
    detail: '',
    status,
    owner: '',
    due: '',
    topicId: '',
    origin: 'ai',
    lockedFields: [],
    deleted: false,
    version: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    updatedBy: 'AI',
    order,
    ...extra,
  };
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) Object.values(value).forEach(deepFreeze);
  return Object.freeze(value);
}

async function run(lines: Line[], items: BoardItem[] = [], final = false): Promise<AiResult> {
  const newSegments = lines.map((line, index) => {
    const [speaker, text] = typeof line === 'string' ? ['', line] : line;
    return { seq: index + 1, sourceId: `s${index + 1}`, speaker, text };
  });
  return new DemoSummarizer().summarize(
    deepFreeze({ meetingTitle: 'M', summary: '', items, contextSegments: [], newSegments, final }),
  );
}

const ops = async (lines: Line[], items: BoardItem[] = [], final = false): Promise<AiOp[]> => (await run(lines, items, final)).ops;

const add = (kind: ItemKind, text: string, status: ItemStatus, extra: Record<string, string> = {}): AiOp => ({
  op: 'add',
  ref: 'new-1',
  kind,
  text,
  status,
  owner: '',
  due: '',
  topicId: '',
  ...extra,
});

describe('DemoSummarizer: topics', () => {
  it.each([
    ['次の議題は、リリース計画です。', 'リリース計画'],
    ['次の議題はリリース計画', 'リリース計画'],
    ['では、次の議題は、 採用 です', '採用'],
    ['次の議題はですます調の統一です！！', 'ですます調の統一'],
    ['では次に、採用について話しましょう', '採用'],
    ['まずは予算、それから採用について話したいです', 'それから採用'],
    ['Next topic is hiring!', 'hiring'],
    ['NEXT TOPIC IS the roadmap', 'the roadmap'],
    ["OK. Let's talk about the budget...", 'the budget'],
    ["let's talk about Q3, then pricing", 'then pricing'],
  ])('starts the topic named by "%s"', async (line, title) => {
    expect(await ops([line])).toEqual([add('topic', title, 'active')]);
  });

  it('closes the topics under discussion when a new one starts', async () => {
    const board = [item('i1', 'topic', '振り返り', 'active'), item('i2', 'topic', '体制', 'done'), item('i3', 'topic', '予算', 'pending')];
    expect(await ops(['次の議題は採用です'], board)).toEqual([
      { op: 'update', id: 'i1', fields: { status: 'done' } },
      add('topic', '採用', 'active'),
    ]);
  });

  it('leaves a topic alone whose status a human set, and tombstones', async () => {
    const board = [
      item('i1', 'topic', '振り返り', 'active', { lockedFields: ['status'] }),
      item('i2', 'topic', '体制', 'active', { deleted: true }),
      item('i3', 'topic', '予算', 'active', { lockedFields: ['text'] }),
    ];
    expect(await ops(['次の議題は採用です'], board)).toEqual([
      { op: 'update', id: 'i3', fields: { status: 'done' } },
      add('topic', '採用', 'active'),
    ]);
  });

  it('re-opens a known topic instead of adding it twice (width, case and spaces do not matter)', async () => {
    const board = [item('i1', 'topic', 'ＱＡ 計画', 'done'), item('i2', 'topic', '予算', 'active')];
    expect(await ops(['次の議題はqa計画です'], board)).toEqual([
      { op: 'update', id: 'i1', fields: { status: 'active' } },
      { op: 'update', id: 'i2', fields: { status: 'done' } },
    ]);
  });

  it('changes nothing when the topic under discussion is named again', async () => {
    expect(await ops(['次の議題は予算です'], [item('i1', 'topic', '予算', 'active')])).toEqual([]);
  });

  it('never brings back a topic a human deleted or closed', async () => {
    expect(await ops(['次の議題は予算です'], [item('i1', 'topic', '予算', 'done', { deleted: true })])).toEqual([]);
    expect(await ops(['次の議題は予算です'], [item('i1', 'topic', '予算', 'done', { lockedFields: ['status'] })])).toEqual([]);
  });

  it('handles several topic changes in one batch', async () => {
    expect(await ops(['次の議題は予算です', '次の議題は採用です'])).toEqual([
      add('topic', '予算', 'done'),
      { ...add('topic', '採用', 'active'), ref: 'new-2' },
    ]);
  });

  it('treats a topic cue without a title like any other line', async () => {
    expect(await ops(['、について話すのは未定'])).toEqual([add('open_question', '、について話すのは未定', 'open')]);
    expect(await ops(['。について話'])).toEqual([]);
  });
});

describe('DemoSummarizer: decisions, open questions and action items', () => {
  it.each([
    'リリースは金曜で決定です',
    'それで決まりですね',
    '金曜にしましょう',
    'We DECIDED to ship on Friday',
    "Let's go with plan B",
  ])('records "%s" as a decision', async (line) => {
    expect(await ops([['田中', line]])).toEqual([add('decision', line, 'decided')]);
  });

  it.each([
    '予算は足りますか?',
    '予算は足りますか？',
    'リリース日は未定です',
    'この件は未決のままです',
    '法務に要確認',
    'Pricing is TBD',
    'pricing: tbd',
  ])('records "%s" as an open question', async (line) => {
    expect(await ops([['田中', line]])).toEqual([add('open_question', line, 'open')]);
  });

  it.each([
    ['資料作成は私が担当します', ''],
    ['TODO: 見積もりを出す', ''],
    ['todo 見積もり', ''],
    ['ＴＯＤＯ：見積もり', ''],
    ['それは私がやります', ''],
    ["I'll send the notes", ''],
    ['Action item: send the notes', ''],
    ['金曜までに共有します', '金曜'],
    ['資料は来週木曜までに共有します', '来週木曜'],
    ['１０/５までに提出', '10/5'],
    ['月末までに対応', '月末'],
    ['それまでに対応', ''],
  ])('records "%s" as an action item of the speaker (due "%s")', async (line, due) => {
    expect(await ops([['高橋', line]])).toEqual([add('action_item', line, 'todo', { owner: '高橋', due })]);
  });

  it('records nothing for small talk', async () => {
    expect(await ops(['おはようございます', ['佐藤', 'ベロシティは32ポイントでした。'], ''])).toEqual([]);
  });

  it('uses the trimmed line as the item text', async () => {
    expect(await ops(['  金曜に決定  '])).toEqual([add('decision', '金曜に決定', 'decided')]);
  });

  it.each([
    ['金曜で決定でいいですか？', 'open_question'],
    ['担当は未定です', 'open_question'],
    ['担当は田中さんに決定', 'decision'],
    ['次の議題は担当決めです', 'topic'],
    ['担当と期限について話しましょう？', 'topic'],
  ])('classifies "%s" as %s only', async (line, kind) => {
    expect((await ops([line])).map((op) => (op as { kind: string }).kind)).toEqual([kind]);
  });

  it('numbers the items it adds', async () => {
    const result = await ops(['金曜に決定', '予算は未定', 'TODO 見積もり']);
    expect(result.map((op) => (op as { ref: string }).ref)).toEqual(['new-1', 'new-2', 'new-3']);
  });

  it('attaches items to the topic under discussion', async () => {
    const board = [item('i1', 'topic', '振り返り', 'active'), item('i2', 'topic', '予算', 'active'), item('i3', 'topic', '体制', 'done')];
    expect(await ops(['金曜に決定'], board)).toEqual([add('decision', '金曜に決定', 'decided', { topicId: 'i2' })]);
    expect(await ops(['金曜に決定'], [item('i1', 'topic', '予算', 'active', { deleted: true })])).toEqual([add('decision', '金曜に決定', 'decided')]);
    expect(await ops(['金曜に決定'], [item('i1', 'decision', '予算', 'decided')])).toEqual([add('decision', '金曜に決定', 'decided')]);
  });

  it('attaches items to a topic started in the same batch', async () => {
    expect(await ops(['金曜に決定', '次の議題は採用です', '面接官は未定', ['森', '求人票は私がやります']])).toEqual([
      add('decision', '金曜に決定', 'decided'),
      { ...add('topic', '採用', 'active'), ref: 'new-2' },
      { ...add('open_question', '面接官は未定', 'open', { topicId: 'new-2' }), ref: 'new-3' },
      { ...add('action_item', '求人票は私がやります', 'todo', { topicId: 'new-2', owner: '森' }), ref: 'new-4' },
    ]);
  });

  it('does not add what the board already has, even as a tombstone', async () => {
    const board = [
      item('i1', 'decision', 'we  decided: SHIP IT', 'decided'),
      item('i2', 'open_question', '予算は未定', 'open', { deleted: true }),
      item('i3', 'action_item', 'TODO 見積もり', 'done'),
    ];
    expect(await ops(['We decided: ship it', '予算は未定', 'ＴＯＤＯ　見積もり'], board)).toEqual([]);
  });

  it('adds a line once per batch', async () => {
    expect(await ops(['金曜に決定', '金曜に決定'])).toHaveLength(1);
  });

  it('only compares texts within a kind', async () => {
    const board = [item('i1', 'open_question', '金曜に決定', 'open'), item('i2', 'action_item', '金曜に決定', 'todo')];
    expect(await ops(['金曜に決定'], board)).toEqual([add('decision', '金曜に決定', 'decided')]);
  });
});

describe('DemoSummarizer: resolutions', () => {
  const questions = [
    item('i1', 'open_question', 'ステージング環境の増設は未定', 'open'),
    item('i2', 'open_question', 'レビューの時間が取れるか要確認', 'open'),
    item('i3', 'open_question', '告知の時期は未定', 'open'),
  ];

  it.each([
    ['ステージング環境の件は解決しました', 'i1'],
    ['レビューの件は解決できそうです', 'i2'],
    ['告知は来月で解決', 'i3'],
    ['The staging question is RESOLVED: ステージング環境', 'i1'],
    ['未解決だったレビューの件が解決', 'i2'],
  ])('"%s" resolves the open question it is about (%s)', async (line, id) => {
    expect(await ops([line], questions)).toEqual([{ op: 'update', id, fields: { status: 'resolved' } }]);
  });

  it('resolves the most recent open question when the line matches none better', async () => {
    expect(await ops(['解決'], questions)).toEqual([{ op: 'update', id: 'i3', fields: { status: 'resolved' } }]);
    expect(await ops(['あの件は解決しました'], [item('i1', 'open_question', 'A', 'open'), item('i2', 'open_question', 'B', 'open')])).toEqual([
      { op: 'update', id: 'i2', fields: { status: 'resolved' } },
    ]);
  });

  it('prefers the most recent of equally good matches', async () => {
    const twins = [item('i1', 'open_question', '予算は未定', 'open'), item('i2', 'open_question', '予算は要確認', 'open'), item('i3', 'open_question', '体制', 'open')];
    expect(await ops(['予算は解決'], twins)).toEqual([{ op: 'update', id: 'i2', fields: { status: 'resolved' } }]);
  });

  it('counts each shared character pair once', async () => {
    // i1 shares "ab" (once), i2 shares "cd" and "de": i2 is the better match although i1 repeats its pair.
    const board = [item('i1', 'open_question', 'ab ab ab', 'open'), item('i2', 'open_question', 'cde', 'open'), item('i3', 'open_question', 'x', 'open')];
    expect(await ops(['resolved: ab cde'], board)).toEqual([{ op: 'update', id: 'i2', fields: { status: 'resolved' } }]);
  });

  it('matches on character pairs, not on single characters', async () => {
    const board = [item('i1', 'open_question', 'ab', 'open'), item('i2', 'open_question', 'ba x', 'open')];
    expect(await ops(['resolved: ab'], board)).toEqual([{ op: 'update', id: 'i1', fields: { status: 'resolved' } }]);
  });

  it.each(['認証の件は未解決のままです', 'Auth is still unresolved', '未解決、また未解決'])('"%s" resolves nothing', async (line) => {
    expect(await ops([line], questions)).toEqual([]);
  });

  it('only considers questions that are open and not deleted', async () => {
    const board = [
      item('i1', 'open_question', '予算は未定', 'open'),
      item('i2', 'open_question', 'レビューは要確認', 'resolved'),
      item('i3', 'open_question', 'レビューの時間は未定', 'open', { deleted: true }),
      item('i4', 'decision', 'レビューはペアで行うことに決定', 'decided'),
      item('i5', 'topic', 'レビュー', 'active'),
    ];
    expect(await ops(['レビューの件は解決'], board)).toEqual([{ op: 'update', id: 'i1', fields: { status: 'resolved' } }]);
  });

  it('leaves a question whose status a human set', async () => {
    const board = [item('i1', 'open_question', '予算は未定', 'open'), item('i2', 'open_question', 'レビューは要確認', 'open', { lockedFields: ['status'] })];
    expect(await ops(['レビューの件は解決'], board)).toEqual([]);
  });

  it('also records the decision that resolved it', async () => {
    expect(await ops(['レビューの件は解決、ペアレビューに決定'], questions)).toEqual([
      { op: 'update', id: 'i2', fields: { status: 'resolved' } },
      add('decision', 'レビューの件は解決、ペアレビューに決定', 'decided'),
    ]);
  });

  it('is not recorded as a question or an action item itself', async () => {
    expect(await ops([['森', 'あの件は解決しましたか？担当は私です']])).toEqual([]);
  });

  it('resolves a question raised in the same batch', async () => {
    expect(await ops(['予算は未定', '予算の件は解決'])).toEqual([add('open_question', '予算は未定', 'resolved')]);
  });
});

describe('DemoSummarizer: corrections', () => {
  const decisions = [
    item('i1', 'decision', 'リリースは金曜15時に決定', 'decided'),
    item('i2', 'decision', 'デイリーは朝10時に決定', 'decided'),
  ];

  it('rewrites the decision the correction is about', async () => {
    expect(await ops(['訂正です。リリースは金曜16時に変更'], decisions)).toEqual([
      { op: 'update', id: 'i1', fields: { text: '訂正です。リリースは金曜16時に変更' } },
    ]);
  });

  it('never overwrites a text a human corrected, and does not add a competing decision', async () => {
    const board = [{ ...decisions[0], lockedFields: ['text'] } as BoardItem, decisions[1] as BoardItem];
    expect(await ops(['訂正です。リリースは金曜16時に決定'], board)).toEqual([]);
  });

  it('still rewrites a decision of which a human only edited other fields', async () => {
    const board = [{ ...decisions[0], lockedFields: ['detail', 'status'] } as BoardItem];
    expect(await ops(['訂正、リリースは土曜'], board)).toHaveLength(1);
  });

  it('changes nothing when the correction repeats the decision', async () => {
    expect(await ops(['訂正: 金曜'], [item('i1', 'decision', '訂正: 金曜', 'decided')])).toEqual([]);
  });

  it('corrects a decision made in the same batch', async () => {
    expect(await ops(['リリースは金曜に決定', '訂正、リリースは土曜'])).toEqual([add('decision', '訂正、リリースは土曜', 'decided')]);
  });

  it('is an ordinary line when there is no decision to correct', async () => {
    const board = [item('i1', 'decision', 'リリースは金曜', 'decided', { deleted: true }), item('i2', 'action_item', 'リリースを担当', 'todo')];
    expect(await ops(['訂正です。リリースは土曜に決定'], board)).toEqual([add('decision', '訂正です。リリースは土曜に決定', 'decided')]);
    expect(await ops(['訂正です。リリースは土曜'], board)).toEqual([]);
  });

  it('is a question when it asks one', async () => {
    expect(await ops(['訂正したほうがいいですか？'], decisions)).toEqual([add('open_question', '訂正したほうがいいですか？', 'open')]);
  });
});

describe('DemoSummarizer: running summary', () => {
  it('reports a meeting without content yet', async () => {
    expect((await run(['おはようございます'])).summary).toBe(
      '決定事項 0 件、未決事項 0 件、未完了のアクションアイテム 0 件。',
    );
  });

  it('names the topic under discussion, counts what is open and quotes the latest decision', async () => {
    const board = [
      item('i1', 'topic', '振り返り', 'done'),
      item('i2', 'topic', 'リリース日程', 'active'),
      item('i3', 'decision', 'A案に決定', 'decided'),
      item('i4', 'decision', '消した決定', 'decided', { deleted: true }),
      item('i5', 'open_question', '予算は未定', 'open'),
      item('i6', 'open_question', '体制は未定', 'resolved'),
      item('i7', 'open_question', '消した質問？', 'open', { deleted: true }),
      item('i8', 'action_item', 'TODO 見積もり', 'todo'),
      item('i9', 'action_item', 'TODO 連絡', 'done'),
      item('i10', 'action_item', 'TODO 消した', 'todo', { deleted: true }),
    ];
    expect((await run(['雑談です'], board)).summary).toBe(
      '直近の議題は「リリース日程」です。決定事項 1 件、未決事項 1 件、未完了のアクションアイテム 1 件。最新の決定: A案に決定',
    );
    expect((await run(['金曜に決定', '場所は未定', ['森', '私がやります']], board)).summary).toBe(
      '直近の議題は「リリース日程」です。決定事項 2 件、未決事項 2 件、未完了のアクションアイテム 2 件。最新の決定: 金曜に決定',
    );
  });

  it('follows a topic change within the batch', async () => {
    expect((await run(['次の議題は採用です'], [item('i1', 'topic', '予算', 'active')])).summary).toMatch(/^直近の議題は「採用」です。/);
  });

  it('closes the topics under discussion on the final pass only', async () => {
    const board = [item('i1', 'topic', '予算', 'active'), item('i2', 'topic', '採用', 'pending')];
    expect(await run(['以上です'], board, true)).toEqual({
      summary: '会議は終了しました。決定事項 0 件、未決事項 0 件、未完了のアクションアイテム 0 件。',
      ops: [{ op: 'update', id: 'i1', fields: { status: 'done' } }],
    });
    expect((await run(['以上です'], board, false)).ops).toEqual([]);
  });

  it('closes the board on a final pass without any new line', async () => {
    const board = [
      item('i1', 'topic', '予算', 'done'),
      item('i2', 'topic', '採用', 'active'),
      item('i3', 'decision', 'A案に決定', 'decided'),
      item('i4', 'action_item', '見積もりは私がやります', 'todo'),
    ];
    expect(await run([], board, true)).toEqual({
      summary: '会議は終了しました。決定事項 1 件、未決事項 0 件、未完了のアクションアイテム 1 件。最新の決定: A案に決定',
      ops: [{ op: 'update', id: 'i2', fields: { status: 'done' } }],
    });
  });

  it('leaves a topic status alone on the final pass when a human set it', async () => {
    const board = [item('i1', 'topic', '予算', 'active', { lockedFields: ['status'] })];
    expect((await run([], board, true)).ops).toEqual([]);
  });
});

interface DemoScript {
  title: string;
  lines: Array<{ speaker: string; text: string }>;
}

describe('DemoSummarizer: the scripted demo meeting (demo-script.json)', () => {
  const script = JSON.parse(readFileSync(new URL('./demo-script.json', import.meta.url), 'utf8')) as DemoScript;

  /** Plays the demo against the real board rules; `batch` lines arrive between two summarizer runs. */
  async function play(batch: number) {
    const summarizer = new DemoSummarizer();
    let state: BoardState = { items: [], itemCounter: 0, summary: '', summaryLocked: false };
    const skipped: unknown[] = [];
    const segments = script.lines.map((line, index) => ({ seq: index + 1, sourceId: `s${index + 1}`, ...line }));
    for (let start = 0; start < segments.length; start += batch) {
      const newSegments = segments.slice(start, start + batch);
      const final = start + batch >= segments.length;
      const result = await summarizer.summarize({
        meetingTitle: script.title,
        summary: state.summary,
        items: state.items,
        contextSegments: segments.slice(Math.max(0, start - 3), start),
        newSegments,
        final,
      });
      const applied = applyAiResult(state, result, { now: '2026-01-01T00:00:00.000Z' });
      state = applied.state;
      skipped.push(...applied.skipped);
    }
    const topicName = (id: string): string => state.items.find((i) => i.id === id)?.text ?? '';
    const rows = state.items.map((i) => ({ kind: i.kind, text: i.text, status: i.status, owner: i.owner, due: i.due, topic: topicName(i.topicId) }));
    return { summary: state.summary, rows, skipped };
  }

  it('is a realistic meeting of about 25 lines', () => {
    expect(script.lines.length).toBeGreaterThanOrEqual(25);
    expect(new Set(script.lines.map((line) => line.speaker)).size).toBeGreaterThanOrEqual(4);
  });

  it('yields topics, decisions, open questions and action items, line by line', async () => {
    const { summary, rows } = await play(1);
    const of = (kind: ItemKind) => rows.filter((row) => row.kind === kind);

    expect(summary).toBe(
      '会議は終了しました。決定事項 4 件、未決事項 2 件、未完了のアクションアイテム 4 件。最新の決定: 訂正です。社内リリースは来週金曜の16時に変更で決定です。',
    );
    expect(of('topic').map((row) => [row.text, row.status])).toEqual([
      ['前スプリントの振り返り', 'done'],
      ['今スプリントのゴール', 'done'],
      ['リリース日程', 'done'],
    ]);
    expect(of('decision').map((row) => [row.text, row.topic])).toEqual([
      ['振り返りの改善策として、デイリーでブロッカーを必ず共有することに決定で。', '前スプリントの振り返り'],
      ['では、スプリントゴールは「定期購入を社内リリースできる状態にする」にしましょう。', '今スプリントのゴール'],
      ['検索改善はストレッチ目標として、余裕があれば着手することに決まりました。', '今スプリントのゴール'],
      ['訂正です。社内リリースは来週金曜の16時に変更で決定です。', 'リリース日程'],
    ]);
    expect(of('open_question').map((row) => [row.text.slice(0, 8), row.status])).toEqual([
      ['ステージング環境', 'resolved'],
      ['インフラ予算の枠', 'open'],
      ['両方入れるのは厳', 'resolved'],
      ['外部向けの告知を', 'open'],
    ]);
    expect(of('action_item').map((row) => [row.owner, row.due, row.status])).toEqual([
      ['高橋', '明日', 'todo'],
      ['田中', '水曜', 'todo'],
      ['高橋', '来週木曜', 'todo'],
      ['鈴木', '金曜', 'todo'],
    ]);
  });

  it('yields the same board when lines arrive in batches, and the board accepts every op', async () => {
    const live = await play(1);
    for (const batch of [4, 100]) {
      const batched = await play(batch);
      expect(batched.rows).toEqual(live.rows);
      expect(batched.summary).toBe(live.summary);
      expect(batched.skipped).toEqual([]);
    }
  });
});
