import { describe, expect, it } from 'vitest';
import { card } from './fixture.test.helper.js';
import {
  MAX_NOTE_BLOCKS,
  NOTE_TEXT_MAX,
  noteText,
  RESULT_LIST_MAX,
  RESULTS_BOARD,
  RESULTS_HEADING,
  RESULTS_NO_SUMMARY,
  RESULTS_NONE,
  RESULTS_NOTICE,
  resultsBlocks,
  type NoteBlock,
} from './results.js';
import type { BoardItem } from './types.js';

const heading = (text: string): NoteBlock => ({ type: 'heading', level: 3, text });
const bullet = (text: string): NoteBlock => ({ type: 'bullet', text });
const paragraph = (text: string): NoteBlock => ({ type: 'paragraph', text });
const NONE = paragraph(RESULTS_NONE);

/** The blocks between the heading `title` and the next heading (or the closing line). */
function listOf(blocks: NoteBlock[], title: string): NoteBlock[] {
  const start = blocks.findIndex((block) => block.type === 'heading' && block.text === title);
  const rest = blocks.slice(start + 1, -1);
  const end = rest.findIndex((block) => block.type === 'heading');
  return end === -1 ? rest : rest.slice(0, end);
}

describe('noteText', () => {
  it('keeps a text of up to the limit as it is', () => {
    const text = 'あ'.repeat(NOTE_TEXT_MAX);
    expect(noteText(text)).toBe(text);
    expect(noteText('短い')).toBe('短い');
  });

  it('cuts a longer text to the limit and marks the cut', () => {
    const cut = noteText('あ'.repeat(NOTE_TEXT_MAX + 1));
    expect(cut).toBe(`${'あ'.repeat(NOTE_TEXT_MAX - 1)}…`);
    expect(cut).toHaveLength(NOTE_TEXT_MAX);
  });

  it('never cuts between the two halves of a character', () => {
    const cut = noteText(`${'a'.repeat(NOTE_TEXT_MAX - 2)}😀😀`);
    expect(cut === `${'a'.repeat(NOTE_TEXT_MAX - 2)}…`).toBe(true);
    expect(noteText(`${'a'.repeat(NOTE_TEXT_MAX - 3)}😀bc`) === `${'a'.repeat(NOTE_TEXT_MAX - 3)}😀…`).toBe(true);
  });

  it('makes one trimmed line of a text with line breaks and runs of blanks', () => {
    expect(noteText('  一行目\n\n二行目\t 続き  ')).toBe('一行目 二行目 続き');
  });

  it('measures the limit after the blanks are collapsed', () => {
    const text = `${'あ'.repeat(NOTE_TEXT_MAX - 1)}   い`;
    expect(noteText(`  ${text.replace('   い', '')}  `)).toBe('あ'.repeat(NOTE_TEXT_MAX - 1));
    expect(noteText(text)).toBe(`${'あ'.repeat(NOTE_TEXT_MAX - 1)}…`);
  });
});

describe('resultsBlocks', () => {
  it('is the marker, the notice, a placeholder for the summary and three empty lists for an empty board', () => {
    expect(resultsBlocks({ summary: '' }, [])).toEqual([
      { type: 'heading', level: 2, text: RESULTS_HEADING },
      paragraph(RESULTS_NOTICE),
      paragraph(RESULTS_NO_SUMMARY),
      heading('決定事項'),
      NONE,
      heading('未決事項'),
      NONE,
      heading('アクション'),
      NONE,
      paragraph(RESULTS_BOARD),
    ]);
  });

  describe('a meeting whose AI was stopped at a usage limit', () => {
    const PLANS_URL = 'https://meet.example/api/go/plans?from=notion';
    const plain = resultsBlocks({ summary: 'まとめ', usageLimited: false }, []);
    const limited = (usageStop: 'meetings' | 'meeting_time' | 'month' | 'system' | '', url = PLANS_URL): NoteBlock[] => resultsBlocks({ summary: 'まとめ', usageLimited: true, usageStop }, [], url);

    it('says so in ONE line right under the heading, whose last words are the link to the plans', () => {
      for (const cause of ['meetings', 'month', ''] as const) {
        expect(limited(cause)[1]).toEqual({ type: 'paragraph', text: '今月の利用上限に達したため、AI による整理は途中で止まりました。', link: { text: 'プランを見る', url: PLANS_URL } });
      }
      expect(limited('meeting_time')[1]).toEqual({ type: 'paragraph', text: 'この会議の AI 利用時間が無料プランの上限（60 分）に達したため、AI による整理は途中で止まりました。', link: { text: 'プランを見る', url: PLANS_URL } });
    });

    it('blames nobody and links nowhere when the free plan as a whole was used up', () => {
      expect(limited('system')[1]).toEqual(paragraph('無料プラン全体の利用が上限に達していたため、AI による整理は途中で止まりました。'));
    });

    it('has no link where no address of the plans is given', () => {
      expect(limited('month', '')[1]).toEqual(paragraph('今月の利用上限に達したため、AI による整理は途中で止まりました。'));
      expect(resultsBlocks({ summary: 'まとめ', usageLimited: true }, [])[1]).toEqual(paragraph('今月の利用上限に達したため、AI による整理は途中で止まりました。'));
    });

    it('is not one block longer for it: the two notes about the section share a paragraph, and the rest is the same', () => {
      const blocks = limited('month');
      expect(blocks).toHaveLength(plain.length);
      expect(blocks[0]).toEqual(plain[0]);
      expect(blocks[2]).toEqual(paragraph(`${RESULTS_NOTICE}${RESULTS_BOARD}`));
      expect(blocks.slice(3)).toEqual(plain.slice(2, -1));
      expect(blocks.filter((block) => 'link' in block)).toHaveLength(1);
    });

    it('a meeting that was not stopped says nothing of it, whatever cause or address is named', () => {
      expect(plain).toEqual(resultsBlocks({ summary: 'まとめ' }, []));
      expect(resultsBlocks({ summary: 'まとめ', usageLimited: false, usageStop: 'month' }, [], PLANS_URL)).toEqual(plain);
      expect(plain[1]).toEqual(paragraph(RESULTS_NOTICE));
      expect(plain.at(-1)).toEqual(paragraph(RESULTS_BOARD));
      expect(JSON.stringify(plain)).not.toContain('止まりました');
    });
  });

  it('says in Japanese what the section is, and that the board is reached through the link on the page', () => {
    expect(RESULTS_HEADING).toBe('📋 会議の結果（meet-up）');
    expect(RESULTS_NOTICE).toContain('自動で書き込まれた');
    expect(RESULTS_NO_SUMMARY).toBe('（サマリーはありません）');
    expect(RESULTS_NONE).toBe('なし');
    expect(RESULTS_BOARD).toContain('ライブ議事ボード');
    expect(RESULTS_BOARD).not.toMatch(/https?:/);
  });

  it('writes the final summary as one line, cut at the limit', () => {
    expect(resultsBlocks({ summary: ' 料金は据え置き。\n次回は来週。 ' }, [])[2]).toEqual(paragraph('料金は据え置き。 次回は来週。'));
    expect(resultsBlocks({ summary: 'あ'.repeat(3000) }, [])[2]).toEqual(paragraph(`${'あ'.repeat(NOTE_TEXT_MAX - 1)}…`));
    expect(resultsBlocks({ summary: ' \n ' }, [])[2]).toEqual(paragraph(RESULTS_NO_SUMMARY));
  });

  it('lists decided and tentative issues with what was chosen and why', () => {
    const items = [
      card({ id: 'i1', kind: 'issue', text: '料金をどうするか', status: 'decided', chosen: ['i2', 'i4'], rationale: '解約が怖い' }),
      card({ id: 'i2', kind: 'option', text: '据え置き', status: 'open', parentId: 'i1' }),
      card({ id: 'i3', kind: 'option', text: '値上げ', status: 'rejected', parentId: 'i1' }),
      card({ id: 'i4', kind: 'option', text: '年払いを追加', status: 'open', parentId: 'i1' }),
      card({ id: 'i5', kind: 'issue', text: '公開日', status: 'tentative', chosen: ['i6'] }),
      card({ id: 'i6', kind: 'option', text: '来月', status: 'open', parentId: 'i5' }),
      card({ id: 'i7', kind: 'issue', text: '担当部署', status: 'decided', detail: '営業が持つ' }),
      card({ id: 'i8', kind: 'issue', text: '名称', status: 'decided' }),
    ];
    expect(listOf(resultsBlocks({ summary: '' }, items), '決定事項')).toEqual([
      bullet('料金をどうするか → 据え置き、年払いを追加（理由：解約が怖い）'),
      bullet('公開日 → 来月（仮決定）'),
      bullet('担当部署 → 営業が持つ'),
      bullet('名称'),
    ]);
  });

  it('takes as chosen only the options of the issue itself that the issue names', () => {
    const items = [
      card({ id: 'i1', kind: 'issue', text: '論点A', status: 'decided', chosen: ['i3', 'i4', 'i9'], detail: '補足' }),
      card({ id: 'i2', kind: 'issue', text: '論点B', status: 'converging' }),
      card({ id: 'i3', kind: 'option', text: 'よその選択肢', status: 'open', parentId: 'i2' }),
      card({ id: 'i4', kind: 'fact', text: '選択肢ではない', parentId: 'i1' }),
    ];
    expect(listOf(resultsBlocks({ summary: '' }, items), '決定事項')).toEqual([bullet('論点A → 補足')]);
  });

  it('lists open and deferred issues with their state and open options, and open questions with owner and due', () => {
    const items = [
      card({ id: 'i1', kind: 'issue', text: '採用枠', status: 'diverging' }),
      card({ id: 'i2', kind: 'option', text: '2 名', status: 'open', parentId: 'i1' }),
      card({ id: 'i3', kind: 'option', text: '0 名', status: 'withdrawn', parentId: 'i1' }),
      card({ id: 'i4', kind: 'option', text: '3 名', status: 'open', parentId: 'i1' }),
      card({ id: 'i5', kind: 'issue', text: '移転先', status: 'converging' }),
      card({ id: 'i6', kind: 'issue', text: '評価制度', status: 'deferred' }),
      card({ id: 'i7', kind: 'open_question', text: '予算の上限は', status: 'open', owner: '佐藤', due: '金曜' }),
      card({ id: 'i8', kind: 'open_question', text: '解決した件', status: 'resolved' }),
      card({ id: 'i9', kind: 'open_question', text: '誰に聞くか', status: 'open' }),
      card({ id: 'i10', kind: 'issue', text: '決まった件', status: 'decided' }),
      card({ id: 'i11', kind: 'fact', text: '前提', status: '' }),
      card({ id: 'i12', kind: 'option', text: 'よその選択肢', status: 'open', parentId: 'i5x' }),
    ];
    expect(listOf(resultsBlocks({ summary: '' }, items), '未決事項')).toEqual([
      bullet('採用枠（発散中） 選択肢：2 名 / 3 名'),
      bullet('移転先（収束中）'),
      bullet('評価制度（持ち越し）'),
      bullet('予算の上限は（担当：佐藤、期限：金曜）'),
      bullet('誰に聞くか'),
    ]);
  });

  it('does not take a card of another kind for an open issue because its status reads like one', () => {
    const items = [card({ id: 'i1', kind: 'topic', text: '議題', status: 'deferred' as BoardItem['status'] })];
    expect(listOf(resultsBlocks({ summary: '' }, items), '未決事項')).toEqual([NONE]);
  });

  it('writes every action as a to-do with owner and due, ticked when it is done', () => {
    const items = [
      card({ id: 'i1', kind: 'action_item', text: '見積もりを出す', status: 'todo', owner: '田中', due: '12/20' }),
      card({ id: 'i2', kind: 'action_item', text: '議事録を送る', status: 'done', owner: '鈴木' }),
      card({ id: 'i3', kind: 'action_item', text: '会場を押さえる', status: 'todo', due: '来週' }),
      card({ id: 'i4', kind: 'action_item', text: '担当未定の件', status: 'todo' }),
      card({ id: 'i5', kind: 'fact', text: 'アクションではない' }),
    ];
    expect(listOf(resultsBlocks({ summary: '' }, items), 'アクション')).toEqual([
      { type: 'todo', text: '見積もりを出す（担当：田中、期限：12/20）', checked: false },
      { type: 'todo', text: '議事録を送る（担当：鈴木）', checked: true },
      { type: 'todo', text: '会場を押さえる（期限：来週）', checked: false },
      { type: 'todo', text: '担当未定の件', checked: false },
    ]);
  });

  it('leaves out deleted cards and what hangs under them, and follows the order of the board', () => {
    const items = [
      card({ id: 'i9', kind: 'action_item', text: '後', status: 'todo' }),
      card({ id: 'i1', kind: 'topic', text: '消した議題', deleted: true }),
      card({ id: 'i2', kind: 'issue', text: '消えた論点', status: 'decided', parentId: 'i1' }),
      card({ id: 'i3', kind: 'action_item', text: '消えたアクション', status: 'todo', parentId: 'i1' }),
      card({ id: 'i4', kind: 'issue', text: '残る論点', status: 'decided', chosen: ['i5', 'i6'] }),
      card({ id: 'i5', kind: 'option', text: '消した選択肢', parentId: 'i4', deleted: true }),
      card({ id: 'i6', kind: 'option', text: '残る選択肢', parentId: 'i4' }),
      card({ id: 'i7', kind: 'open_question', text: '消した問い', status: 'open', deleted: true }),
      card({ id: 'i8', kind: 'action_item', text: '先', status: 'todo' }),
      card({ id: 'i10', kind: 'open_question', text: '問い2', status: 'open' }),
      card({ id: 'i0', kind: 'open_question', text: '問い1', status: 'open', order: 0.5 }),
    ];
    const blocks = resultsBlocks({ summary: '' }, items);
    expect(listOf(blocks, '決定事項')).toEqual([bullet('残る論点 → 残る選択肢')]);
    expect(listOf(blocks, '未決事項')).toEqual([bullet('問い1'), bullet('問い2')]);
    expect(listOf(blocks, 'アクション').map((block) => block.text)).toEqual(['先', '後']);
  });

  it('shows a full list whole, and of a longer one the first entries and how many more there are', () => {
    const actions = (count: number): BoardItem[] =>
      Array.from({ length: count }, (_, index) => card({ id: `i${index + 1}`, kind: 'action_item', text: `A${index + 1}`, status: 'todo' }));
    const full = listOf(resultsBlocks({ summary: 'まとめ' }, actions(RESULT_LIST_MAX)), 'アクション');
    expect(full.map((block) => block.text)).toEqual(Array.from({ length: RESULT_LIST_MAX }, (_, index) => `A${index + 1}`));
    const longer = listOf(resultsBlocks({ summary: 'まとめ' }, actions(RESULT_LIST_MAX + 2)), 'アクション');
    expect(longer).toHaveLength(RESULT_LIST_MAX + 1);
    expect(longer.slice(0, RESULT_LIST_MAX).map((block) => block.text)).toEqual(full.map((block) => block.text));
    expect(longer.at(-1)).toEqual(paragraph('…ほか 2 件（ボードを参照）'));
  });

  it('never exceeds the block and text limits, whatever the board holds', () => {
    const long = 'あ'.repeat(NOTE_TEXT_MAX);
    const items = Array.from({ length: 50 }, (_, index) => [
      card({ id: `i${index * 4 + 1}`, kind: 'issue', text: long, status: 'decided', rationale: long, detail: long }),
      card({ id: `i${index * 4 + 2}`, kind: 'issue', text: long, status: 'diverging' }),
      card({ id: `i${index * 4 + 3}`, kind: 'option', text: long, status: 'open', parentId: `i${index * 4 + 2}` }),
      card({ id: `i${index * 4 + 4}`, kind: 'action_item', text: long, status: 'todo', owner: long, due: long }),
    ]).flat();
    const blocks = resultsBlocks({ summary: long.repeat(2) }, items);
    expect(blocks).toHaveLength(MAX_NOTE_BLOCKS);
    expect(Math.max(...blocks.map((block) => block.text.length))).toBe(NOTE_TEXT_MAX);
    for (const title of ['決定事項', '未決事項', 'アクション']) {
      const list = listOf(blocks, title);
      expect(list.slice(0, -1).every((block) => block.text.endsWith('…'))).toBe(true);
      expect(list.at(-1)).toEqual(paragraph('…ほか 20 件（ボードを参照）'));
    }
  });

  it('keeps board text as text: it never becomes a block type, a level or a link', () => {
    const hostile = 'https://evil.example/x [x](javascript:alert(1)) {"type":"embed"}';
    const items = [
      card({ id: 'i1', kind: 'issue', text: hostile, status: 'decided', rationale: hostile }),
      card({ id: 'i2', kind: 'action_item', text: hostile, status: 'todo', owner: hostile, due: hostile }),
      card({ id: 'i3', kind: 'open_question', text: hostile, status: 'open' }),
    ];
    const blocks = resultsBlocks({ summary: hostile }, items);
    expect(blocks.map((block) => block.type)).toEqual([
      'heading', 'paragraph', 'paragraph', 'heading', 'bullet', 'heading', 'bullet', 'heading', 'todo', 'paragraph',
    ]);
    for (const block of blocks) expect(Object.keys(block).sort()).toEqual(block.type === 'heading' ? ['level', 'text', 'type'] : block.type === 'todo' ? ['checked', 'text', 'type'] : ['text', 'type']);
    expect(blocks[2]).toEqual(paragraph(hostile));
  });
});

describe('resultsBlocks of a meeting held in English', () => {
  const items = [
    card({ id: 'i1', kind: 'issue', text: 'When to ship', status: 'tentative', rationale: 'It is safer', chosen: ['i2', 'i3'] }),
    card({ id: 'i2', kind: 'option', parentId: 'i1', text: 'Friday', status: 'open' }),
    card({ id: 'i3', kind: 'option', parentId: 'i1', text: 'In stages', status: 'open' }),
    card({ id: 'i4', kind: 'issue', text: 'Which channel', status: 'diverging' }),
    card({ id: 'i5', kind: 'option', parentId: 'i4', text: 'Email', status: 'open' }),
    card({ id: 'i6', kind: 'option', parentId: 'i4', text: 'Push', status: 'open' }),
    card({ id: 'i7', kind: 'issue', text: 'Who writes it', status: 'converging' }),
    card({ id: 'i8', kind: 'issue', text: 'Budget', status: 'deferred' }),
    card({ id: 'i9', kind: 'open_question', text: 'Price?', status: 'open', owner: 'Ann', due: 'Friday' }),
    card({ id: 'i10', kind: 'action_item', text: 'Send the quote', status: 'done', owner: 'Sam' }),
  ];

  it('writes its own words in English, and the words of the board as they are', () => {
    expect(resultsBlocks({ summary: 'We ship in stages.' }, items)).toEqual([
      { type: 'heading', level: 2, text: '📋 Meeting results (meet-up)' },
      paragraph('This section was written automatically from the live meeting board. It is rewritten when the board changes after the meeting, so edits made here are not kept.'),
      paragraph('We ship in stages.'),
      heading('Decisions'),
      bullet('When to ship → Friday, In stages (tentative) (reason: It is safer)'),
      heading('Open questions'),
      bullet('Which channel (diverging) Options: Email / Push'),
      bullet('Who writes it (converging)'),
      bullet('Budget (deferred)'),
      bullet('Price? (owner: Ann, due: Friday)'),
      heading('Action items'),
      { type: 'todo', text: 'Send the quote (owner: Sam)', checked: true },
      paragraph('Open the whole board with the “Live meeting board” link on this page (while the board still exists).'),
    ]);
  });

  it('says in English that there is no summary and no entry, and how many more entries there are', () => {
    const many = Array.from({ length: RESULT_LIST_MAX + 2 }, (_, index) => card({ id: `i${index + 1}`, kind: 'action_item', text: `A${index + 1}`, status: 'todo' }));
    const blocks = resultsBlocks({ summary: '' }, many);
    expect(blocks[2]).toEqual(paragraph('(No summary)'));
    expect(listOf(blocks, 'Decisions')).toEqual([paragraph('None')]);
    expect(listOf(blocks, 'Action items').at(-1)).toEqual(paragraph('…and 2 more (see the board)'));
  });

  it.each([
    ['month', 'The AI stopped partway because this month’s usage limit was reached. '],
    ['meeting_time', 'The AI stopped partway because this meeting reached the free plan’s limit of 60 minutes of AI time. '],
    ['system', 'The AI stopped partway because the free plan as a whole had reached its usage limit. '],
  ] as const)('says in English why the AI was stopped (%s), with the way to the plans where there is one', (usageStop, text) => {
    const url = 'https://meet.example/api/go/plans?from=notion';
    const [, stopped, notice] = resultsBlocks({ summary: 'Done.', usageLimited: true, usageStop }, [], url);
    expect(stopped).toEqual(usageStop === 'system' ? paragraph(text) : { type: 'paragraph', text, link: { text: 'See plans', url: `${url}&lang=en` } });
    expect(notice).toEqual(
      paragraph(
        'This section was written automatically from the live meeting board. It is rewritten when the board changes after the meeting, so edits made here are not kept. Open the whole board with the “Live meeting board” link on this page (while the board still exists).',
      ),
    );
  });
});
