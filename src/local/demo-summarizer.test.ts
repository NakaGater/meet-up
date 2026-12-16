import { describe, expect, it } from 'vitest';
import { applyAiResult } from '../core/board.js';
import type { BoardState } from '../core/board.js';
import { T0, T1, card, deepFreeze } from '../core/fixture.test.helper.js';
import { deriveNudges } from '../core/nudges.js';
import type { AiOp, AiResult, BoardItem, ItemKind } from '../core/types.js';
import { DEMO_SCRIPT } from './demo-script.js';
import { DemoSummarizer } from './demo-summarizer.js';

type Line = string | [speaker: string, text: string];

async function run(lines: Line[], items: BoardItem[] = [], final = false): Promise<AiResult> {
  const newSegments = lines.map((line, index) => {
    const [speaker, text] = typeof line === 'string' ? ['', line] : line;
    return { seq: index + 1, sourceId: `s${index + 1}`, speaker, text };
  });
  return new DemoSummarizer().summarize(
    deepFreeze({ meetingTitle: 'M', summary: '', nextUp: '', items, contextSegments: [], newSegments, final }),
  );
}

const ops = async (lines: Line[], items: BoardItem[] = [], final = false): Promise<AiOp[]> => (await run(lines, items, final)).ops;

/** The add op the n-th op of a run is expected to be, for the s-th line (defaults: first op, first line). */
const added = (kind: ItemKind, text: string, over: Record<string, unknown> = {}, n = 1, s = n): AiOp =>
  ({ op: 'add', ref: `new-${n}`, kind, text, parentId: '', speaker: '', evidence: [`s${s}`], status: '', ...over }) as AiOp;
const updated = (id: string, fields: Record<string, string>, s = 1, over: Record<string, unknown> = {}): AiOp =>
  ({ op: 'update', id, fields, evidence: [`s${s}`], ...over }) as AiOp;
const linked = (linkType: string, from: string, to: string, s = 1): AiOp => ({ op: 'add', kind: 'link', linkType, from, to, evidence: [`s${s}`] }) as AiOp;

/** A board in the middle of a discussion: one active topic, one issue with two options. */
const TOPIC = card({ id: 'i1', kind: 'topic', text: '時期', status: 'active', activeSince: T0 });
const ISSUE = card({ id: 'i2', kind: 'issue', text: 'リリース時期はいつにするか', status: 'diverging', parentId: 'i1', optionMode: 'any' });
const OPT_A = card({ id: 'i3', kind: 'option', text: 'A案は一斉リリース', status: 'open', parentId: 'i2' });
const OPT_B = card({ id: 'i4', kind: 'option', text: 'Ｂ案は段階リリース', status: 'open', parentId: 'i2' });
const BOARD = [TOPIC, ISSUE, OPT_A, OPT_B];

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
    expect(await ops([line])).toEqual([added('topic', title, { status: 'active' })]);
  });

  it('closes the topics under discussion when a new one starts, citing the line', async () => {
    const board = [
      card({ id: 'i1', kind: 'topic', text: '振り返り', status: 'active' }),
      card({ id: 'i2', kind: 'topic', text: '体制', status: 'done' }),
      card({ id: 'i3', kind: 'topic', text: '予算', status: 'pending' }),
      card({ id: 'i4', kind: 'topic', text: '雑談', status: 'active' }),
    ];
    expect(await ops([['佐藤', '次の議題は採用です']], board)).toEqual([
      updated('i1', { status: 'done' }),
      updated('i4', { status: 'done' }),
      added('topic', '採用', { status: 'active', speaker: '佐藤' }, 3, 1),
    ]);
  });

  it('re-activates a topic that is already on the board, ignoring width, case and spacing', async () => {
    const board = [card({ id: 'i1', kind: 'topic', text: 'Ｑ３ の 予算', status: 'pending' }), card({ id: 'i2', kind: 'fact', text: 'q3の予算' })];
    expect(await ops(['次の議題はq3の予算です'], board)).toEqual([updated('i1', { status: 'active' })]);
  });

  it('does not touch a deleted topic', async () => {
    const board = [card({ id: 'i1', kind: 'topic', text: '採用', status: 'active', deleted: true })];
    expect(await ops(['次の議題は採用です'], board)).toEqual([added('topic', '採用', { status: 'active' })]);
  });

  it('takes the last non-empty clause as the title and needs one', async () => {
    expect(await ops(['次の議題は採用、'])).toEqual([added('topic', '採用', { status: 'active' })]);
    expect(await ops(['次の議題は、'])).toEqual([]);
    expect(await ops(['、について話しましょう'])).toEqual([]);
  });

  it('lets a topic change win over every other cue in the line', async () => {
    expect(await ops(['次の議題は未定の予算の決定です'])).toEqual([added('topic', '未定の予算の決定', { status: 'active' })]);
  });

  it('files what follows under the new topic and forgets the issue of the previous one', async () => {
    expect(await ops(['次の議題は採用です', 'C案もあります', '予算は未定です'], BOARD)).toEqual([
      updated('i1', { status: 'done' }),
      added('topic', '採用', { status: 'active' }, 2, 1),
      added('open_question', '予算は未定です', { parentId: 'new-2', status: 'open' }, 3),
    ]);
  });
});

describe('DemoSummarizer: issues', () => {
  it.each(['どちら', 'どれ', 'どの', 'どうする', 'どうします', 'べき'])('turns a question about a choice (%s) into an issue under the active topic', async (cue) => {
    const text = `リリースは${cue}でしょうか？`;
    expect(await ops([text], [TOPIC])).toEqual([added('issue', text, { parentId: 'i1', status: 'diverging' })]);
    expect(await ops([`リリースは${cue}でしょうか?`])).toEqual([added('issue', `リリースは${cue}でしょうか?`, { status: 'diverging' })]);
  });

  it('needs both the choice word and the question mark', async () => {
    expect(await ops(['どちらも良いですね'])).toEqual([]);
    expect(await ops(['本当ですか？'])).toEqual([added('open_question', '本当ですか？', { status: 'open' })]);
  });

  it('takes the option mode from the question itself', async () => {
    expect(await ops(['どちらかにしますか？'])).toEqual([added('issue', 'どちらかにしますか？', { status: 'diverging', optionMode: 'xor' })]);
    expect(await ops(['どれかを選びますか？'])).toEqual([added('issue', 'どれかを選びますか？', { status: 'diverging', optionMode: 'xor' })]);
    expect(await ops(['どれを組み合わせますか？'])).toEqual([added('issue', 'どれを組み合わせますか？', { status: 'diverging', optionMode: 'any' })]);
    expect(await ops(['両方やるべきですか？'])).toEqual([added('issue', '両方やるべきですか？', { status: 'diverging', optionMode: 'any' })]);
  });

  it('does not apply the mode cue of a new question to the previous issue', async () => {
    expect(await ops(['価格はどちらかにしますか？'], BOARD)).toEqual([
      added('issue', '価格はどちらかにしますか？', { parentId: 'i1', status: 'diverging', optionMode: 'xor' }),
    ]);
  });

  it('makes the new issue the one that options and arguments attach to', async () => {
    expect(await ops(['価格はどうしますか？', 'A案は据え置きです', '賛成です'], BOARD)).toEqual([
      added('issue', '価格はどうしますか？', { parentId: 'i1', status: 'diverging' }),
      added('option', 'A案は据え置きです', { parentId: 'new-1', status: 'open' }, 2),
      added('pro', '賛成です', { parentId: 'new-2' }, 3),
    ]);
  });
});

describe('DemoSummarizer: option mode', () => {
  it.each([
    ['どちらか一方です', 'xor'],
    ['どれか一つです', 'xor'],
  ])('marks the current issue as either-or on "%s"', async (line, optionMode) => {
    expect(await ops([line], BOARD)).toEqual([updated('i2', { optionMode })]);
  });

  it.each(['両方ありえます', '組み合わせもあります'])('marks the current issue as combinable on "%s"', async (line) => {
    const board = [TOPIC, { ...ISSUE, optionMode: 'xor' as const }];
    expect(await ops([line], board)).toEqual([updated('i2', { optionMode: 'any' })]);
  });

  it('prefers either-or when a line carries both cues', async () => {
    expect(await ops(['両方ではなくどちらかです'], BOARD)).toEqual([updated('i2', { optionMode: 'xor' })]);
  });

  it('says nothing when the mode is already known, also for an issue raised in the same run', async () => {
    expect(await ops(['両方ありえます'], BOARD)).toEqual([]);
    expect((await ops(['どうしますか？', '両方ありえます', 'どちらか一方です', 'どれか一つです'])).slice(1)).toEqual([updated('new-1', { optionMode: 'xor' }, 3)]);
    expect((await ops(['どちらかにしますか？', 'どれか一つです', '組み合わせもあります'])).slice(1)).toEqual([updated('new-1', { optionMode: 'any' }, 3)]);
  });

  it('needs an issue to apply to, and lets the rest of the line be digested as usual', async () => {
    expect(await ops(['どちらか一方です'])).toEqual([]);
    expect(await ops(['どちらかは未定です'], BOARD)).toEqual([
      updated('i2', { optionMode: 'xor' }),
      added('open_question', 'どちらかは未定です', { parentId: 'i2', status: 'open' }, 2, 1),
    ]);
  });
});

describe('DemoSummarizer: options', () => {
  it.each(['C案は延期です', 'ｃ案は延期です', '2案は延期です', 'メール案は一斉配信です', '延期という選択肢もあります', '延期という案です'])(
    'adds "%s" as an option of the current issue',
    async (line) => {
      expect(await ops([['鈴木', line]], BOARD)).toEqual([added('option', line, { parentId: 'i2', status: 'open', speaker: '鈴木' })]);
    },
  );

  it('does not add an option whose label the issue already has, whatever the width or case', async () => {
    expect(await ops(['a案もあります', 'Ｂ案ですね', 'A案とB案があります'], BOARD)).toEqual([]);
    expect(await ops(['C案は延期です', 'c案でもいいです'], BOARD)).toHaveLength(1);
  });

  it('compares whole labels', async () => {
    const board = [TOPIC, ISSUE, card({ id: 'i3', kind: 'option', text: 'A1案', status: 'open', parentId: 'i2' }), card({ id: 'i4', kind: 'option', text: 'メール案', status: 'open', parentId: 'i2' })];
    expect(await ops(['B1案は延期です'], board)).toEqual([added('option', 'B1案は延期です', { parentId: 'i2', status: 'open' })]);
    expect(await ops(['シール案は配布です'], board)).toEqual([added('option', 'シール案は配布です', { parentId: 'i2', status: 'open' })]);
    expect(await ops(['a1案とメール案があります'], board)).toEqual([]);
    expect(await ops(['B1案に賛成です'], [TOPIC, ISSUE, card({ id: 'i3', kind: 'option', text: 'B1案', status: 'open', parentId: 'i2' }), card({ id: 'i4', kind: 'option', text: '1案', status: 'open', parentId: 'i2' }), card({ id: 'i5', kind: 'option', text: 'C案', status: 'open', parentId: 'i2' })])).toEqual([
      added('pro', 'B1案に賛成です', { parentId: 'i3' }),
    ]);
  });

  it('never takes an option without a label for the one a line names', async () => {
    const board = [TOPIC, ISSUE, card({ id: 'i3', kind: 'option', text: '延期する', status: 'open', parentId: 'i2' }), OPT_B];
    expect(await ops(['返金のリスクがあります'], board)).toEqual([added('risk', '返金のリスクがあります', { parentId: 'i2' })]);
  });

  it('adds an option when one of several labels in the line is new', async () => {
    expect(await ops(['A案とC案があります'], BOARD)).toEqual([added('option', 'A案とC案があります', { parentId: 'i2', status: 'open' })]);
  });

  it('does not treat words that merely end in 案 as a label', async () => {
    expect(await ops(['代替案を考えます', 'その提案はいいですね', '案はまだありません'], BOARD)).toEqual([]);
  });

  it('knows only the labels of the issue under discussion', async () => {
    const other = card({ id: 'i5', kind: 'issue', text: '価格', status: 'diverging', parentId: 'i1', updatedAt: T1 });
    expect(await ops(['A案は値上げです'], [...BOARD, other])).toEqual([added('option', 'A案は値上げです', { parentId: 'i5', status: 'open' })]);
  });

  it('needs an issue to belong to', async () => {
    expect(await ops(['C案は延期です', '延期という選択肢もあります'], [TOPIC])).toEqual([]);
  });
});

describe('DemoSummarizer: arguments', () => {
  it.each([
    ['con', '懸念'],
    ['con', '反対'],
    ['con', 'ただ'],
    ['pro', 'メリット'],
    ['pro', '賛成'],
    ['pro', 'できる'],
  ] as const)('files a %s for "%s" under the option the line names', async (kind, cue) => {
    expect(await ops([['田中', `A案は${cue}`]], BOARD)).toEqual([added(kind, `A案は${cue}`, { parentId: 'i3', speaker: '田中' })]);
    expect(await ops([`b案は${cue}`], BOARD)).toEqual([added(kind, `b案は${cue}`, { parentId: 'i4' })]);
  });

  it('falls back to the latest option, then to the issue itself', async () => {
    expect(await ops(['それには反対です', 'それは賛成です'], BOARD)).toEqual([
      added('con', 'それには反対です', { parentId: 'i4' }),
      added('pro', 'それは賛成です', { parentId: 'i4' }, 2),
    ]);
    expect(await ops(['それには反対です', 'それは賛成です'], [TOPIC, ISSUE])).toEqual([
      added('con', 'それには反対です', { parentId: 'i2' }),
      added('pro', 'それは賛成です', { parentId: 'i2' }, 2),
    ]);
  });

  it('attaches to an option added earlier in the same run', async () => {
    expect((await ops(['C案は延期です', 'c案に賛成です'], BOARD))[1]).toEqual(added('pro', 'c案に賛成です', { parentId: 'new-1' }, 2));
  });

  it('reads a line with both cues as a concern', async () => {
    expect(await ops(['賛成ですが懸念もあります'], BOARD)).toEqual([added('con', '賛成ですが懸念もあります', { parentId: 'i4' })]);
  });

  it('without an issue has nothing to attach to, so the line is read by the later rules', async () => {
    expect(await ops(['反対です', '賛成です'], [TOPIC])).toEqual([]);
    expect(await ops(['ただ、時期は未定です'], [TOPIC])).toEqual([added('open_question', 'ただ、時期は未定です', { parentId: 'i1', status: 'open' })]);
    expect(await ops(['対応できるかは要確認です'], [TOPIC])).toEqual([added('open_question', '対応できるかは要確認です', { parentId: 'i1', status: 'open' })]);
  });

  it('answers the latest concern of the current issue with a pro next to it and an answers link', async () => {
    const concerns = [
      card({ id: 'i5', kind: 'con', text: '古い懸念', parentId: 'i3' }),
      card({ id: 'i6', kind: 'con', text: 'テストが終わらない', parentId: 'i3' }),
      card({ id: 'i7', kind: 'pro', text: '速い', parentId: 'i4' }),
    ];
    for (const line of ['その懸念は増員で解消します', '懸念については増員で対応します']) {
      expect(await ops([line], [...BOARD, ...concerns])).toEqual([added('pro', line, { parentId: 'i3' }), linked('answers', 'new-1', 'i6')]);
    }
  });

  it('also answers a concern raised against the issue as a whole', async () => {
    const concern = card({ id: 'i5', kind: 'con', text: '急ぎすぎ', parentId: 'i2' });
    expect(await ops(['その懸念は増員で解消します'], [...BOARD, concern])).toEqual([
      added('pro', 'その懸念は増員で解消します', { parentId: 'i2' }),
      linked('answers', 'new-1', 'i5'),
    ]);
  });

  it('does not answer concerns of another issue or without an issue; the line is then a concern itself', async () => {
    const elsewhere = [
      card({ id: 'i5', kind: 'issue', text: '価格', status: 'diverging', parentId: 'i1', updatedAt: '2026-01-01T00:00:00.000Z' }),
      card({ id: 'i6', kind: 'con', text: '高い', parentId: 'i5' }),
      card({ id: 'i7', kind: 'con', text: '宙に浮いた懸念', parentId: '' }),
    ];
    expect(await ops(['その懸念は解消します'], [...BOARD, ...elsewhere])).toEqual([added('con', 'その懸念は解消します', { parentId: 'i4' })]);
    expect(await ops(['その懸念は解消します'], [TOPIC, elsewhere[2] as BoardItem])).toEqual([]);
  });
});

describe('DemoSummarizer: facts, risks, questions, actions, tangents', () => {
  it.each(['前提', '事実', 'データでは'])('records "%s" as a fact under the current issue, or else the topic', async (cue) => {
    const text = `${cue}として窓口は平日だけ`;
    expect(await ops([['高橋', text]], BOARD)).toEqual([added('fact', text, { parentId: 'i2', speaker: '高橋' })]);
    expect(await ops([text], [TOPIC])).toEqual([added('fact', text, { parentId: 'i1' })]);
    expect(await ops([text])).toEqual([added('fact', text)]);
  });

  it('links a fact to the option it names as support', async () => {
    expect(await ops(['データではB案が有利、A案は不利'], BOARD)).toEqual([
      added('fact', 'データではB案が有利、A案は不利', { parentId: 'i2' }),
      linked('supports', 'new-1', 'i3'),
    ]);
  });

  it('records a risk that names no option as a risk, and one that does as a concern about that option', async () => {
    expect(await ops([['高橋', '返金が追いつかないリスクがあります']], BOARD)).toEqual([
      added('risk', '返金が追いつかないリスクがあります', { parentId: 'i2', speaker: '高橋' }),
    ]);
    expect(await ops(['返金のリスクがあります'], [TOPIC])).toEqual([added('risk', '返金のリスクがあります', { parentId: 'i1' })]);
    expect(await ops(['A案は返金のリスクがあります'], BOARD)).toEqual([added('con', 'A案は返金のリスクがあります', { parentId: 'i3' })]);
  });

  it.each(['未定', '要確認', '?', '？'])('records "%s" as an open question', async (cue) => {
    expect(await ops([`予算の上限は${cue}`], BOARD)).toEqual([added('open_question', `予算の上限は${cue}`, { parentId: 'i2', status: 'open' })]);
  });

  it.each(['TODO', 'ｔｏｄｏ', '担当', 'やります', 'までに'])('records "%s" as an action item of the speaker under the topic', async (cue) => {
    expect(await ops([['山本', `資料の件は${cue}`]], BOARD)).toEqual([
      added('action_item', `資料の件は${cue}`, { parentId: 'i1', status: 'todo', speaker: '山本', owner: '山本', due: '' }),
    ]);
  });

  it.each([
    ['来週金曜までに送ります', '来週金曜'],
    ['見積もりは 11/20までに。', '11/20'],
    ['１２月末までにやります', '12月末'],
    ['明後日までに確認します', '明後日'],
    ['リリース前までにやります', ''],
  ])('reads the due date of "%s" loosely', async (line, due) => {
    expect((await ops([line]))[0]).toMatchObject({ kind: 'action_item', due });
  });

  it.each(['後で', '別途', '脱線'])('parks a tangent marked by "%s" under the topic', async (cue) => {
    expect(await ops([`それは${cue}話しましょう`], BOARD)).toEqual([added('parking', `それは${cue}話しましょう`, { parentId: 'i1' })]);
    expect(await ops([`それは${cue}決定しましょう`])).toEqual([added('parking', `それは${cue}決定しましょう`)]);
  });

  it('orders the rules: action before fact, fact before risk, risk before pro, pro before open question', async () => {
    const kinds = async (line: string) => (await ops([line], BOARD)).map((op) => (op.op === 'add' ? op.kind : op.op));
    expect(await kinds('前提の整理は私が担当')).toEqual(['action_item']);
    expect(await kinds('事実としてリスクがある')).toEqual(['fact']);
    expect(await kinds('リスクは許容できる')).toEqual(['risk']);
    expect(await kinds('できるかは未定')).toEqual(['pro']);
    expect(await kinds('C案は私がやります')).toEqual(['option']);
    expect(await kinds('A案とB案の対立は後で')).toEqual(['parking']);
  });

  it('ignores lines without any cue and strips the sentence end from card texts', async () => {
    expect(await ops(['おはようございます。', '  ', 'なるほど'], BOARD)).toEqual([]);
    expect(await ops(['  予算は未定です。。 '])).toEqual([added('open_question', '予算は未定です', { status: 'open' })]);
    expect(await ops(['Budget is TBD?.'])).toEqual([added('open_question', 'Budget is TBD?', { status: 'open' })]);
  });
});

describe('DemoSummarizer: decisions', () => {
  it.each(['で決まり', 'でいきましょう', '決定'])('proposes a tentative decision on "%s", choosing the option named and quoting the line as rationale', async (cue) => {
    const text = `では、B案${cue}です`;
    expect(await ops([text], BOARD)).toEqual([updated('i2', { status: 'tentative', chosen: 'i4', rationale: text })]);
  });

  it('chooses only the first option named, and none when no option is named', async () => {
    expect(await ops(['A案かB案で決まりです'], BOARD)).toEqual([updated('i2', { status: 'tentative', chosen: 'i3', rationale: 'A案かB案で決まりです' })]);
    expect(await ops(['これで決まりです'], BOARD)).toEqual([updated('i2', { status: 'tentative', chosen: '', rationale: 'これで決まりです' })]);
  });

  it('chooses every option still open when the line says to combine them', async () => {
    const more = [
      card({ id: 'i5', kind: 'option', text: 'C案', status: 'withdrawn', parentId: 'i2' }),
      card({ id: 'i6', kind: 'option', text: 'D案', status: 'rejected', parentId: 'i2' }),
      card({ id: 'i7', kind: 'option', text: 'E案', status: 'open', parentId: 'i9' }),
    ];
    for (const text of ['両方でいきましょう', 'A案に組み合わせで決定']) {
      expect(await ops([text], [...BOARD, ...more])).toEqual([updated('i2', { status: 'tentative', chosen: 'i3,i4', rationale: text })]);
    }
  });

  it('records a decision made without an issue as a tentative issue of its own, which becomes the current one', async () => {
    expect(await ops([['佐藤', '定例は火曜に決定です'], 'それは賛成です'], [TOPIC])).toEqual([
      added('issue', '定例は火曜に決定です', { parentId: 'i1', status: 'tentative', speaker: '佐藤' }),
      added('pro', 'それは賛成です', { parentId: 'new-1' }, 2),
    ]);
  });

  it('is the only thing a decision line produces', async () => {
    expect(await ops(['B案で決まり、賛成です'], BOARD)).toHaveLength(1);
    expect(await ops(['火曜に決定、ただ未定もある'], [TOPIC])).toHaveLength(1);
  });

  it('counts a decision in the summary and takes the issue off the next-up suggestion', async () => {
    const result = await run(['B案で決まりです'], BOARD);
    expect(result.summary).toContain('決定（仮決定を含む） 1 件、検討中の論点 0 件');
    expect(result.nextUp).toBe('');
  });
});

describe('DemoSummarizer: reversals', () => {
  const TENTATIVE = { ...ISSUE, status: 'tentative' as const, chosen: ['i4'], optionMode: 'xor' as const };

  it.each(['やっぱり', '撤回', '見直し'])('reopens the issue on "%s" and withdraws the option named, with the line as reason', async (cue) => {
    const text = `${cue}、A案はやめましょう`;
    expect(await ops([text], [TOPIC, TENTATIVE, OPT_A, OPT_B])).toEqual([
      updated('i2', { status: 'converging', chosen: '' }),
      updated('i3', { status: 'withdrawn', rejectedReason: text }),
    ]);
  });

  it('withdraws the chosen option when none is named, and only reopens when nothing was chosen', async () => {
    expect(await ops(['やっぱりやめましょう'], [TOPIC, TENTATIVE, OPT_A, OPT_B])).toEqual([
      updated('i2', { status: 'converging', chosen: '' }),
      updated('i4', { status: 'withdrawn', rejectedReason: 'やっぱりやめましょう' }),
    ]);
    expect(await ops(['やっぱりやめましょう'], BOARD)).toEqual([updated('i2', { status: 'converging', chosen: '' })]);
  });

  it('reopens an issue raised in the same run that has no decision yet', async () => {
    expect((await ops(['価格はどうしますか？', 'X案は据え置きです', 'やっぱり考え直しましょう'], BOARD)).slice(2)).toEqual([updated('new-1', { status: 'converging', chosen: '' }, 3)]);
  });

  it('follows its own decision from earlier in the same run', async () => {
    expect(await ops(['A案で決まりです', 'B案に賛成です', '撤回します'], BOARD)).toEqual([
      updated('i2', { status: 'tentative', chosen: 'i3', rationale: 'A案で決まりです' }),
      added('pro', 'B案に賛成です', { parentId: 'i4' }, 2),
      updated('i2', { status: 'converging', chosen: '' }, 3),
      updated('i3', { status: 'withdrawn', rejectedReason: '撤回します' }, 3),
    ]);
  });

  it('only suggests reconsidering a decision a human confirmed', async () => {
    const decided = { ...TENTATIVE, status: 'decided' as const, confirmedBy: '佐藤' };
    expect(await ops(['やっぱりB案は見直しが必要です'], [TOPIC, decided, OPT_A, OPT_B])).toEqual([
      updated('i2', {}, 1, { reconsider: 'やっぱりB案は見直しが必要です' }),
    ]);
  });

  it('is the only thing a reversal line produces', async () => {
    expect(await ops(['やっぱりA案は反対です'], BOARD)).toEqual([
      updated('i2', { status: 'converging', chosen: '' }),
      updated('i3', { status: 'withdrawn', rejectedReason: 'やっぱりA案は反対です' }),
    ]);
    const decided = { ...ISSUE, status: 'decided' as const };
    expect(await ops(['見直すかは未定です、やっぱり'], [TOPIC, decided])).toEqual([updated('i2', {}, 1, { reconsider: '見直すかは未定です、やっぱり' })]);
  });

  it('without an issue reads the line by the later rules', async () => {
    expect(await ops(['やっぱり未定です'], [TOPIC])).toEqual([added('open_question', 'やっぱり未定です', { parentId: 'i1', status: 'open' })]);
  });

  it('counts the reopened issue as undecided again', async () => {
    const result = await run(['撤回します'], [TOPIC, TENTATIVE, OPT_A, OPT_B]);
    expect(result.summary).toContain('決定（仮決定を含む） 0 件、検討中の論点 1 件');
    expect(result.nextUp).toBe(ISSUE.text);
  });
});

describe('DemoSummarizer: links between options', () => {
  it('links the first two options named as opposing and names the axis of the issue', async () => {
    const third = card({ id: 'i5', kind: 'option', text: 'C案', status: 'open', parentId: 'i2' });
    expect(await ops(['C案とB案とA案は、商機と品質で対立しています'], [...BOARD, third])).toEqual([
      linked('opposes', 'i3', 'i4'),
      updated('i2', { axis: '商機と品質' }),
    ]);
    expect(await ops(['A案とB案は コスト で対立'], BOARD)).toEqual([linked('opposes', 'i3', 'i4')]);
    expect(await ops(['A案とB案は。速度,コストで対立'], BOARD)).toEqual([linked('opposes', 'i3', 'i4'), updated('i2', { axis: 'コスト' })]);
  });

  it('adds only the link when the line does not say what the conflict is about', async () => {
    expect(await ops(['A案とB案は対立しています'], BOARD)).toEqual([linked('opposes', 'i3', 'i4')]);
    expect(await ops(['A案とB案は対立、賛成です'], BOARD)).toEqual([linked('opposes', 'i3', 'i4')]);
  });

  it('needs two options of the current issue; otherwise the line is read by the later rules', async () => {
    expect(await ops(['A案と営業の対立があります'], BOARD)).toEqual([]);
    expect(await ops(['意見が対立していて未定です'], BOARD)).toEqual([added('open_question', '意見が対立していて未定です', { parentId: 'i2', status: 'open' })]);
    expect(await ops(['意見が対立していて未定です'], [TOPIC])).toEqual([added('open_question', '意見が対立していて未定です', { parentId: 'i1', status: 'open' })]);
  });
});

describe('DemoSummarizer: returning to an earlier issue', () => {
  const PRICE = card({ id: 'i5', kind: 'issue', text: '価格の改定はどうするか', status: 'diverging', parentId: 'i1', updatedAt: T1 });
  const PRICE_A = card({ id: 'i6', kind: 'option', text: 'A案は値上げ', status: 'open', parentId: 'i5' });
  const TWO = [...BOARD, PRICE, PRICE_A];

  it('marks the best matching other issue as revisited and continues there', async () => {
    expect(await ops(['リリース時期の話に戻りますが、A案に賛成です'], TWO)).toEqual([
      updated('i2', {}, 1, { revisited: true }),
      added('pro', 'リリース時期の話に戻りますが、A案に賛成です', { parentId: 'i3' }, 2, 1),
    ]);
  });

  it('stays there for the following lines', async () => {
    expect((await ops(['リリース時期の話に戻ります', 'B案に賛成です'], TWO))[1]).toEqual(added('pro', 'B案に賛成です', { parentId: 'i4' }, 2));
  });

  it('never counts the issue already under discussion as a return', async () => {
    expect(await ops(['価格の改定の話に戻りますが'], TWO)).toEqual([updated('i2', {}, 1, { revisited: true })]);
    expect(await ops(['話を戻します'], BOARD)).toEqual([]);
    expect(await ops(['話を戻します'], [TOPIC])).toEqual([]);
  });

  it('picks the most recent issue when the line matches none better', async () => {
    const third = card({ id: 'i7', kind: 'issue', text: '体制', status: 'diverging', parentId: 'i1', updatedAt: '2026-12-15T00:02:00.000Z' });
    expect(await ops(['話を戻します'], [...TWO, third])).toEqual([updated('i5', {}, 1, { revisited: true })]);
    expect(await ops(['リリース 時期の話に戻します'], [...TWO, third])).toEqual([updated('i2', {}, 1, { revisited: true })]);
  });

  it('matches on pairs of characters, not on single ones', async () => {
    const board = [
      TOPIC,
      card({ id: 'i2', kind: 'issue', text: '時期の件', status: 'diverging', parentId: 'i1' }),
      card({ id: 'i3', kind: 'issue', text: '件の期時', status: 'diverging', parentId: 'i1' }),
      card({ id: 'i4', kind: 'issue', text: 'いま', status: 'diverging', parentId: 'i1', updatedAt: T1 }),
    ];
    expect(await ops(['時期の件に戻'], board)).toEqual([updated('i2', {}, 1, { revisited: true })]);
  });

  it('does nothing without the cue', async () => {
    expect(await ops(['リリース時期はいつにするかですが'], TWO)).toEqual([]);
  });
});

describe('DemoSummarizer: the issue under discussion is carried by the board', () => {
  const issue = (id: string, updatedAt: string, extra: Partial<BoardItem> = {}) =>
    card({ id, kind: 'issue', text: `論点${id}`, status: 'diverging', parentId: 'i1', updatedAt, ...extra });
  const target = async (items: BoardItem[]) => {
    const [op] = await ops(['それは延期という選択肢です'], items);
    return op?.op === 'add' ? op.parentId : undefined;
  };
  const LATER = '2026-12-15T00:02:00.000Z';

  it('is the most recently updated issue, the newer card on a tie, whatever the order of the items', async () => {
    expect(await target([TOPIC, issue('i2', T1), issue('i3', T0)])).toBe('i2');
    expect(await target([TOPIC, issue('i2', T0), issue('i3', T1)])).toBe('i3');
    expect(await target([TOPIC, issue('i2', T1), issue('i3', T1)])).toBe('i3');
    expect(await target([issue('i3', T1), issue('i2', T1), TOPIC])).toBe('i3');
  });

  it('must have been touched since the active topic started', async () => {
    const topic = { ...TOPIC, activeSince: T1 };
    expect(await target([topic, issue('i2', T0)])).toBeUndefined();
    expect(await target([topic, issue('i2', T1)])).toBe('i2');
    expect(await target([topic, issue('i2', LATER), issue('i3', T0)])).toBe('i2');
  });

  it('goes by the latest active topic, and by no start at all when no topic is active', async () => {
    const early = { ...TOPIC, activeSince: T0 };
    const late = card({ id: 'i9', kind: 'topic', text: '告知', status: 'active', activeSince: LATER });
    expect(await target([early, late, issue('i2', T1)])).toBeUndefined();
    expect(await target([late, early, issue('i2', T1)])).toBeUndefined();
    const done = card({ id: 'i9', kind: 'topic', text: '告知', status: 'done', activeSince: LATER });
    expect(await target([done, issue('i2', T0)])).toBe('i2');
    const notTopic = card({ id: 'i9', kind: 'fact', text: '告知', status: 'active', activeSince: LATER });
    expect(await target([notTopic, issue('i2', T0)])).toBe('i2');
  });

  it('is never a deleted card or a card of another kind', async () => {
    expect(await target([TOPIC, issue('i2', T0), issue('i3', T1, { deleted: true })])).toBe('i2');
    expect(await target([TOPIC, issue('i2', T0), card({ id: 'i3', kind: 'fact', text: 'f', updatedAt: T1 })])).toBe('i2');
    expect(await target([TOPIC, issue('i2', T0, { deleted: true })])).toBeUndefined();
  });

  it('ignores deleted options and deleted topics', async () => {
    const board = [{ ...TOPIC, deleted: true }, ISSUE, { ...OPT_A, deleted: true }];
    expect(await ops(['A案は延期です', '予定は後で'], board)).toEqual([
      added('option', 'A案は延期です', { parentId: 'i2', status: 'open' }),
      added('parking', '予定は後で', {}, 2),
    ]);
  });
});

describe('DemoSummarizer: confidence and evidence', () => {
  it.each(['たぶん', 'かも'])('marks everything a line with "%s" produces as low confidence', async (cue) => {
    expect(await ops([`${cue}、B案で決まりです`], BOARD)).toEqual([
      updated('i2', { status: 'tentative', chosen: 'i4', rationale: `${cue}、B案で決まりです` }, 1, { confidence: 'low' }),
    ]);
    expect(await ops([`データでは${cue}A案が有利`], BOARD)).toEqual([
      added('fact', `データでは${cue}A案が有利`, { parentId: 'i2', confidence: 'low' }),
      { ...linked('supports', 'new-1', 'i3'), confidence: 'low' },
    ]);
  });

  it('cites the segment each op came from', async () => {
    const result = await new DemoSummarizer().summarize({
      meetingTitle: '', summary: '', nextUp: '', items: [], contextSegments: [{ seq: 1, sourceId: 'old', speaker: '', text: '予算は未定' }],
      newSegments: [{ seq: 7, sourceId: 'blk-7', speaker: '', text: 'なるほど' }, { seq: 8, sourceId: 'blk-8', speaker: '', text: '予算は未定' }],
      final: false,
    });
    expect(result.ops).toEqual([{ ...added('open_question', '予算は未定', { status: 'open' }), evidence: ['blk-8'] }]);
  });
});

describe('DemoSummarizer: summary, next step and the final pass', () => {
  const live = [
    TOPIC,
    ISSUE,
    card({ id: 'i5', kind: 'issue', text: '価格', status: 'converging', parentId: 'i1' }),
    card({ id: 'i6', kind: 'issue', text: '告知', status: 'tentative', parentId: 'i1' }),
    card({ id: 'i7', kind: 'issue', text: '体制', status: 'decided', parentId: 'i1' }),
    card({ id: 'i8', kind: 'issue', text: '来期', status: 'deferred', parentId: 'i1' }),
    card({ id: 'i9', kind: 'open_question', text: 'q1', status: 'open' }),
    card({ id: 'i10', kind: 'open_question', text: 'q2', status: 'resolved' }),
    card({ id: 'i11', kind: 'action_item', text: 'a1', status: 'todo' }),
    card({ id: 'i12', kind: 'action_item', text: 'a2', status: 'done' }),
    card({ id: 'i13', kind: 'action_item', text: 'a3', status: 'todo' }),
    card({ id: 'i14', kind: 'action_item', text: 'a4', status: 'todo', deleted: true }),
    card({ id: 'i15', kind: 'topic', text: '済み', status: 'done' }),
  ];

  it('summarises the live state and suggests the oldest undecided issue next', async () => {
    expect(await run([], live)).toEqual({
      summary: 'いまの議題は「時期」です。決定（仮決定を含む） 2 件、検討中の論点 2 件、未決事項 1 件、未完了のアクション 2 件。',
      nextUp: 'リリース時期はいつにするか',
      ops: [],
    });
  });

  it('names the latest active topic, or none', async () => {
    const second = card({ id: 'i20', kind: 'topic', text: '告知', status: 'active' });
    expect((await run([], [...live, second])).summary).toMatch(/^いまの議題は「告知」です。/);
    expect(await run([])).toEqual({ summary: '決定（仮決定を含む） 0 件、検討中の論点 0 件、未決事項 0 件、未完了のアクション 0 件。', nextUp: '', ops: [] });
  });

  it('reflects what the run itself added', async () => {
    const result = await run(['次の議題は採用です', '採用はどうしますか？', '面接は私がやります', '予算は未定です']);
    expect(result.summary).toBe('いまの議題は「採用」です。決定（仮決定を含む） 0 件、検討中の論点 1 件、未決事項 1 件、未完了のアクション 1 件。');
    expect(result.nextUp).toBe('採用はどうしますか？');
  });

  it('closes the board on the final pass: topics done, undecided issues deferred, outcome summary, no next step', async () => {
    const second = card({ id: 'i20', kind: 'topic', text: '告知', status: 'active' });
    expect(await run([], [...live, second], true)).toEqual({
      summary: '会議は終了しました。決定（仮決定を含む） 2 件、検討中の論点 0 件、未決事項 1 件、未完了のアクション 2 件。',
      nextUp: '',
      ops: [
        { op: 'update', id: 'i1', fields: { status: 'done' } },
        { op: 'update', id: 'i20', fields: { status: 'done' } },
        { op: 'update', id: 'i2', fields: { status: 'deferred' } },
        { op: 'update', id: 'i5', fields: { status: 'deferred' } },
      ],
    });
  });

  it('digests the last lines before closing', async () => {
    const result = await run(['B案で決まりです'], BOARD, true);
    expect(result.ops).toEqual([
      updated('i2', { status: 'tentative', chosen: 'i4', rationale: 'B案で決まりです' }),
      { op: 'update', id: 'i1', fields: { status: 'done' } },
    ]);
    expect(result.summary).toMatch(/^会議は終了しました。決定（仮決定を含む） 1 件/);
  });

  it('closes nothing while the meeting is live', async () => {
    expect((await run([], BOARD)).ops).toEqual([]);
  });
});

describe('the scripted demo meeting', () => {
  async function play(batchSize: number): Promise<BoardState> {
    let state: BoardState = { items: [], itemCounter: 0, summary: '', summaryLocked: false, nextUp: '' };
    const segments = DEMO_SCRIPT.lines.map((line, index) => ({ seq: index + 1, sourceId: `s${index + 1}`, ...line }));
    for (let at = 0; at <= segments.length; at += batchSize) {
      const final = at + batchSize > segments.length;
      const result = await new DemoSummarizer().summarize({
        meetingTitle: DEMO_SCRIPT.title, summary: state.summary, nextUp: state.nextUp, items: state.items,
        contextSegments: [], newSegments: segments.slice(at, at + batchSize), final,
      });
      const applied = applyAiResult(state, result, { now: new Date(Date.UTC(2026, 11, 15, 0, at)).toISOString() });
      expect(applied.skipped, `batch at ${at}`).toEqual([]);
      state = applied.state;
    }
    return state;
  }
  const line = (n: number): string => String(DEMO_SCRIPT.lines[n - 1]?.text).replace(/。$/, '');

  it('is a meeting of about forty lines with named speakers', () => {
    expect(DEMO_SCRIPT.title).not.toBe('');
    expect(DEMO_SCRIPT.lines.length).toBeGreaterThanOrEqual(36);
    expect(DEMO_SCRIPT.lines.length).toBeLessThanOrEqual(45);
    for (const entry of DEMO_SCRIPT.lines) expect(entry.speaker !== '' && entry.text !== '').toBe(true);
    expect(new Set(DEMO_SCRIPT.lines.map((entry) => entry.speaker)).size).toBeGreaterThanOrEqual(4);
  });

  it.each([1, 7, 40])('becomes a rich discussion map through the board rules (batches of %i lines)', async (batchSize) => {
    const { items, summary, nextUp } = await play(batchSize);
    const by = (kind: ItemKind) => items.filter((it) => it.kind === kind);
    const find = (text: string) => {
      const found = items.find((it) => it.text === text);
      if (!found) throw new Error(`no card "${text}"`);
      return found;
    };
    const childrenOf = (parent: BoardItem, kind: ItemKind) => items.filter((it) => it.parentId === parent.id && it.kind === kind).map((it) => it.text);

    expect(by('topic').map((it) => [it.text, it.status])).toEqual([['リリース時期', 'done'], ['告知とキャンペーン', 'done'], ['サポート体制', 'done']]);
    const [release, announce, support] = by('issue');
    if (!release || !announce || !support) throw new Error('expected three issues');

    // An either-or issue with a real disagreement, whose tentative decision was reversed from a later topic.
    const optionA = find(line(4));
    const optionB = find(line(5));
    expect(release).toMatchObject({
      text: line(2), parentId: by('topic')[0]?.id, optionMode: 'xor', axis: '商機と品質', status: 'tentative',
      chosen: [optionB.id], rationale: line(30), confidence: 'low', revisits: 1, speaker: '佐藤',
    });
    expect(release.evidence).toEqual(expect.arrayContaining(['s14', 's29', 's30']));
    expect(optionA).toMatchObject({ parentId: release.id, status: 'withdrawn', rejectedReason: line(29), speaker: '鈴木' });
    expect(optionB).toMatchObject({ parentId: release.id, status: 'open', speaker: '田中' });
    expect(childrenOf(optionA, 'pro')).toEqual([line(6), line(8)]);
    expect(childrenOf(optionA, 'con')).toEqual([line(7)]);
    expect(childrenOf(optionB, 'pro')).toEqual([line(10)]);
    expect(childrenOf(optionB, 'con')).toEqual([line(11)]);
    expect(childrenOf(release, 'fact')).toEqual([line(9)]);
    expect(childrenOf(release, 'risk')).toEqual([line(13)]);
    expect(childrenOf(release, 'open_question')).toEqual([line(31)]);
    expect(by('link').map((it) => [it.linkType, items.find((x) => x.id === it.from)?.text, items.find((x) => x.id === it.to)?.text])).toEqual([
      ['answers', line(8), line(7)],
      ['supports', line(9), line(4)],
      ['opposes', line(4), line(5)],
    ]);

    // An issue whose options are combined.
    expect(announce).toMatchObject({ optionMode: 'any', status: 'tentative', rationale: line(23), confidence: 'high', revisits: 0 });
    expect(announce.chosen.map((id) => items.find((it) => it.id === id)?.text)).toEqual([line(18), line(19)]);
    expect(find(line(21))).toMatchObject({ kind: 'con', confidence: 'low', parentId: find(line(18)).id });

    // An issue left open, deferred when the meeting ended.
    expect(support).toMatchObject({ text: line(32), status: 'deferred', parentId: by('topic')[2]?.id, chosen: [] });
    expect(childrenOf(support, 'option')).toEqual([line(33), line(34)]);
    expect(childrenOf(by('topic')[2] as BoardItem, 'fact')).toEqual([line(27), line(28)]);

    expect(by('parking').map((it) => it.text)).toEqual([line(22)]);
    expect(by('action_item').map((it) => [it.owner, it.due, it.status])).toEqual([
      ['鈴木', '今週金曜', 'todo'], ['山本', '来週水曜', 'todo'], ['山本', '11/20', 'todo'], ['田中', '', 'todo'],
    ]);
    expect(by('open_question').map((it) => it.text)).toEqual([line(25), line(31), line(35)]);
    expect(items.every((it) => it.origin === 'ai' && !it.deleted && it.evidence.length > 0)).toBe(true);
    expect(items).toHaveLength(35);

    expect(summary).toBe('会議は終了しました。決定（仮決定を含む） 2 件、検討中の論点 0 件、未決事項 3 件、未完了のアクション 4 件。');
    expect(nextUp).toBe('');

    const nudges = deriveNudges(items, '2026-12-15T02:00:00.000Z').map((nudge) => nudge.kind);
    expect(nudges).toEqual(expect.arrayContaining(['confirm_decision', 'low_confidence', 'missing_due', 'missing_owner']));
  });

  it('shows the first decision as tentative before it is reversed', async () => {
    let state: BoardState = { items: [], itemCounter: 0, summary: '', summaryLocked: false, nextUp: '' };
    const newSegments = DEMO_SCRIPT.lines.slice(0, 15).map((entry, index) => ({ seq: index + 1, sourceId: `s${index + 1}`, ...entry }));
    const result = await new DemoSummarizer().summarize({ meetingTitle: '', summary: '', nextUp: '', items: [], contextSegments: [], newSegments, final: false });
    state = applyAiResult(state, result, { now: T0 }).state;
    const issue = state.items.find((it) => it.kind === 'issue');
    expect(issue).toMatchObject({ status: 'tentative', rationale: line(14), revisits: 0, confidence: 'high' });
    expect(state.items.find((it) => it.id === issue?.chosen[0])).toMatchObject({ text: line(4), status: 'open' });
    expect(state.nextUp).toBe('');
    expect(state.summary).toBe('いまの議題は「リリース時期」です。決定（仮決定を含む） 1 件、検討中の論点 0 件、未決事項 0 件、未完了のアクション 1 件。');
  });
});
