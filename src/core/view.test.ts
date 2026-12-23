import { describe, expect, it } from 'vitest';
import { card, meeting as fullMeeting } from './fixture.test.helper.js';
import type { BoardItem, BoardSnapshot } from './types.js';
import { buildView, decisions, elapsedSeconds, isHidden, MARKDOWN_WORDS, optionState, toMarkdown, type TreeNode } from './view.js';

/** "id(child child(grandchild))" rendering of trees, to compare shapes. */
const shape = (nodes: TreeNode[]): string => nodes.map((n) => (n.children.length > 0 ? `${n.item.id}(${shape(n.children)})` : n.item.id)).join(' ');
const ids = (items: BoardItem[]): string[] => items.map((i) => i.id);
const topic = (id: string, over: Partial<BoardItem> = {}) => card({ id, kind: 'topic', status: 'active', ...over });
const issue = (id: string, over: Partial<BoardItem> = {}) => card({ id, kind: 'issue', status: 'diverging', optionMode: 'any', ...over });
const option = (id: string, parentId: string, over: Partial<BoardItem> = {}) => card({ id, kind: 'option', status: 'open', parentId, ...over });
const link = (id: string, from: string, to: string, over: Partial<BoardItem> = {}) => card({ id, kind: 'link', text: '', from, to, linkType: 'supports', ...over });

describe('elapsedSeconds', () => {
  it('counts whole seconds between two ISO times', () => {
    expect(elapsedSeconds('2026-12-15T00:00:00.000Z', '2026-12-15T00:01:01.999Z')).toBe(61);
    expect(elapsedSeconds('2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.001Z')).toBe(0);
  });

  it('is 0 when time went backwards or a time is unusable', () => {
    expect(elapsedSeconds('2026-12-15T00:01:00.000Z', '2026-12-15T00:00:00.000Z')).toBe(0);
    expect(elapsedSeconds('2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.000Z')).toBe(0);
    expect(elapsedSeconds('', '2026-12-15T00:00:00.000Z')).toBe(0);
    expect(elapsedSeconds('2026-12-15T00:00:00.000Z', 'soon')).toBe(0);
  });
});

describe('buildView', () => {
  it('nests visible cards under their parents, topics first-class, everything in board order', () => {
    const items = [
      card({ id: 'i9', parentId: 'i2' }),
      option('i4', 'i2'),
      card({ id: 'i8', kind: 'pro', parentId: 'i4' }),
      issue('i2', { parentId: 'i1' }),
      topic('i5'),
      topic('i1'),
      card({ id: 'i3', parentId: 'i1' }),
      issue('i6'),
      card({ id: 'i7' }),
    ];
    const view = buildView(items);
    expect(shape(view.topics)).toBe('i1(i2(i4(i8) i9) i3) i5');
    expect(shape(view.unassigned)).toBe('i6 i7');
    expect(view.links).toEqual([]);
    expect([...view.byId.keys()]).toEqual(ids(items));
    expect(view.byId.get('i4')).toBe(items[1]);
    expect(view.topics[0]!.item).toBe(items[5]);
  });

  it('hides deleted cards and everything below them, but still knows them by id', () => {
    const items = [topic('i1', { deleted: true }), issue('i2', { parentId: 'i1' }), option('i3', 'i2'), topic('i4'), card({ id: 'i5', parentId: 'i4', deleted: true }), card({ id: 'i6', parentId: 'i4' })];
    const view = buildView(items);
    expect(shape(view.topics)).toBe('i4(i6)');
    expect(shape(view.unassigned)).toBe('');
    expect([...view.byId.keys()]).toEqual(['i1', 'i2', 'i3', 'i4', 'i5', 'i6']);
  });

  it('lists visible links in board order and hides links with a hidden, missing or link end', () => {
    const items = [
      card({ id: 'i1' }),
      card({ id: 'i2' }),
      card({ id: 'i3', deleted: true }),
      topic('i4', { deleted: true }),
      card({ id: 'i5', parentId: 'i4' }),
      link('i16', 'i1', 'i2'),
      link('i10', 'i2', 'i1'),
      link('i11', 'i1', 'i3'),
      link('i12', 'i3', 'i1'),
      link('i13', 'i1', 'i5'),
      link('i14', 'i1', 'nope'),
      link('i15', 'i10', 'i1'),
      link('i17', 'i1', 'i2', { deleted: true }),
      link('i18', 'i18', 'i18'),
    ];
    const view = buildView(items);
    expect(ids(view.links)).toEqual(['i10', 'i16']);
    expect(shape(view.unassigned)).toBe('i1 i2');
  });

  it('shows a card whose parent is unknown or a link as a root', () => {
    const view = buildView([card({ id: 'i1', parentId: 'nope' }), card({ id: 'i2' }), link('i3', 'i1', 'i2'), card({ id: 'i4', parentId: 'i3' }), topic('i5', { parentId: 'nope' })]);
    expect(shape(view.unassigned)).toBe('i1 i2 i4');
    expect(shape(view.topics)).toBe('i5');
  });

  it('hides cards caught in a parent cycle instead of looping', () => {
    const view = buildView([card({ id: 'i1', parentId: 'i2' }), card({ id: 'i2', parentId: 'i1' }), card({ id: 'i3', parentId: 'i3' }), card({ id: 'i4', parentId: 'i1' }), card({ id: 'i5' })]);
    expect(shape(view.unassigned)).toBe('i5');
  });

  it('keeps the last of several items with the same id', () => {
    const view = buildView([card({ id: 'i1', text: 'old' }), card({ id: 'i1', text: 'new' })]);
    expect(view.unassigned.map((n) => n.item.text)).toEqual(['new']);
  });

  it('does not reorder the caller’s array', () => {
    const items = [card({ id: 'i2' }), card({ id: 'i1' })];
    buildView(items);
    expect(ids(items)).toEqual(['i2', 'i1']);
  });
});

describe('isHidden', () => {
  const items = [topic('t', { deleted: true }), issue('s', { parentId: 't' }), option('o', 's'), card({ id: 'f' }), card({ id: 'g', parentId: 'nope' }), link('l', 'f', 'g'), link('m', 'f', 'o')];
  const byId = new Map(items.map((i) => [i.id, i]));

  it.each([
    ['t', true],
    ['s', true],
    ['o', true],
    ['f', false],
    ['g', false],
    ['l', false],
    ['m', true],
  ])('%s hidden: %s', (id, hidden) => {
    expect(isHidden(byId.get(id)!, byId)).toBe(hidden);
  });

  it('judges an item that is not in the map by its own fields', () => {
    expect(isHidden(card({ id: 'new', parentId: 'f' }), byId)).toBe(false);
    expect(isHidden(card({ id: 'new', parentId: 's' }), byId)).toBe(true);
    expect(isHidden(card({ id: 'new', deleted: true }), byId)).toBe(true);
  });
});

describe('decisions', () => {
  it('lists visible tentative and decided issues by order, wherever they hang', () => {
    const view = buildView([
      topic('i1'),
      issue('i7', { parentId: 'i1', status: 'decided' }),
      issue('i3', { status: 'tentative' }),
      issue('i4', { parentId: 'i1', status: 'converging' }),
      issue('i5', { parentId: 'i1', status: 'decided', deleted: true }),
      issue('i6', { parentId: 'i1', status: 'tentative' }),
      issue('i2', { status: 'deferred' }),
      issue('i8', { status: 'diverging' }),
    ]);
    expect(ids(decisions(view))).toEqual(['i3', 'i6', 'i7']);
  });
});

describe('optionState', () => {
  it.each([
    ['decided', ['o'], 'open', 'chosen'],
    ['tentative', ['x', 'o'], 'rejected', 'chosen'],
    ['converging', ['o'], 'open', 'open'],
    ['diverging', ['o'], 'rejected', 'rejected'],
    ['decided', ['x'], 'open', 'open'],
    ['decided', ['x'], 'rejected', 'rejected'],
    ['decided', [], 'withdrawn', 'withdrawn'],
    ['decided', [], '', 'open'],
    ['diverging', [], 'done', 'open'],
  ] as const)('issue %s choosing %j, option %s -> %s', (status, chosen, optionStatus, expected) => {
    expect(optionState(option('o', 's', { status: optionStatus }), issue('s', { status, chosen: [...chosen] }))).toBe(expected);
  });
});

describe('toMarkdown', () => {
  const meeting = (title: string, summary = ''): BoardSnapshot['meeting'] => ({
    id: fullMeeting.id,
    title,
    status: 'live',
    summary,
    summaryLocked: false,
    nextUp: '',
    aiPaused: '',
    revision: 1,
    createdAt: '',
    endedAt: '',
  });

  it('writes the minutes grouped by section and topic', () => {
    const items = [
      topic('i1', { text: 'リリース' }),
      issue('i2', { text: '時期は？', parentId: 'i1', status: 'decided', chosen: ['i3'], rationale: '商機', detail: '詳細は使わない' }),
      option('i3', 'i2', { text: '11月' }),
      option('i4', 'i2', { text: '1月', status: 'rejected', rejectedReason: '遅い' }),
      option('i5', 'i2', { text: '来年度', status: 'withdrawn' }),
      issue('i6', { text: '価格は？', parentId: 'i1', status: 'tentative', detail: '据え置き' }),
      issue('i7', { text: '体制は？', parentId: 'i1', status: 'converging' }),
      option('i8', 'i7', { text: 'A' }),
      option('i9', 'i7', { text: 'B' }),
      option('i10', 'i7', { text: 'C', status: 'rejected', rejectedReason: 'x' }),
      card({ id: 'i11', kind: 'open_question', text: '予算は？', status: 'open', parentId: 'i7', owner: '田中', due: '金曜' }),
      card({ id: 'i12', kind: 'open_question', text: '解決済み', status: 'resolved', parentId: 'i1' }),
      card({ id: 'i13', kind: 'action_item', text: '見積', status: 'todo', parentId: 'i1', owner: '佐藤' }),
      card({ id: 'i14', kind: 'action_item', text: '共有', status: 'done', parentId: 'i1', due: '月末' }),
      card({ id: 'i15', kind: 'fact', text: '前提A', parentId: 'i1' }),
      card({ id: 'i16', kind: 'risk', text: '遅延', parentId: 'i2' }),
      card({ id: 'i17', kind: 'parking', text: '採用の話', parentId: 'i1' }),
      card({ id: 'i18', kind: 'note', text: 'メモ', parentId: 'i1' }),
      card({ id: 'i19', kind: 'pro', text: '根拠', parentId: 'i3' }),
      issue('i20', { text: '未分類の論点', status: 'deferred' }),
      card({ id: 'i21', kind: 'action_item', text: '全体タスク', status: 'todo' }),
      topic('i22', { text: '空の議題' }),
      issue('i23', { text: 'どれ？', status: 'tentative', chosen: ['i24', 'i25'] }),
      option('i24', 'i23', { text: 'X' }),
      option('i25', 'i23', { text: 'Y' }),
      issue('i27', { text: '裸の決定', status: 'decided' }),
      card({ id: 'i28', kind: 'pro', text: '論点直下の根拠', parentId: 'i2', status: 'rejected' as never }),
      link('i29', 'i3', 'i4'),
      card({ id: 'i30', kind: 'fact', text: '消した', deleted: true }),
      topic('i31', { text: '検討' }),
      issue('i32', { text: 'まだ発散', parentId: 'i31' }),
      card({ id: 'i33', kind: 'open_question', text: '誰が？', status: 'open', parentId: 'i31' }),
    ];
    expect(toMarkdown(meeting('Q4 計画', '進行中'), buildView(items))).toBe(`# Q4 計画

進行中

## 決定事項

- **どれ？** → X、Y（仮決定）
- **裸の決定**

### リリース

- **時期は？** → 11月
  - 理由：商機
  - 不採用「1月」：遅い
  - 撤回「来年度」
- **価格は？** → 据え置き（仮決定）

## 未決事項

- 未分類の論点（持ち越し）

### リリース

- 体制は？（収束中）
  - 選択肢：A / B
- 予算は？（担当：田中、期限：金曜）

### 検討

- まだ発散（発散中）
- 誰が？

## アクション

- [ ] 全体タスク

### リリース

- [ ] 見積（担当：佐藤）
- [x] 共有（期限：月末）

## 前提・リスク

### リリース

- リスク：遅延
- 前提：前提A

## パーキングロット

### リリース

- 採用の話
`);
  });

  it('is just the title for an empty board without a summary', () => {
    expect(toMarkdown(meeting('会議'), buildView([]))).toBe('# 会議\n');
    expect(toMarkdown(meeting('会議'), buildView([topic('i1'), card({ id: 'i2', kind: 'note', parentId: 'i1' })]))).toBe('# 会議\n');
  });

  it('does not list a status that only looks like an open issue on another kind', () => {
    const md = toMarkdown(meeting('会議'), buildView([card({ id: 'i1', kind: 'fact', status: 'diverging' }), card({ id: 'i2', kind: 'action_item', status: 'open' })]));
    expect(md).toBe('# 会議\n\n## アクション\n\n- [ ] i2\n\n## 前提・リスク\n\n- 前提：i1\n');
  });

  it.each([
    ['a\n## b', 'a \\#\\# b'],
    ['  a \t\r\n b  ', 'a b'],
    ['[x](http://e.com)', '\\[x\\]\\(http\\://e.com\\)'],
    ['<b>&amp;', '\\<b\\>\\&amp;'],
    ['*a* _b_ `c`', '\\*a\\* \\_b\\_ \\`c\\`'],
    ['a|b~c!d@e', 'a\\|b\\~c\\!d\\@e'],
    ['{a}', '\\{a\\}'],
    ['1. x', '1\\. x'],
    ['v1.2 a.b', 'v1\\.2 a.b'],
    ['- x + y = z', '\\- x \\+ y \\= z'],
    ['www.x.com WWW.Y wwx.z', 'www\\.x.com WWW\\.Y wwx.z'],
    ['a:b 10:30 x:/y x://y', 'a:b 10:30 x:/y x\\://y'],
    ['back\\slash', 'back\\\\slash'],
    ['全角＃：そのまま', '全角＃：そのまま'],
  ])('neutralises Markdown in user text: %j', (input, escaped) => {
    const items = [
      topic('i1', { text: input }),
      issue('i2', { text: input, parentId: 'i1', status: 'decided', detail: input, rationale: input }),
      option('i3', 'i2', { text: input, status: 'rejected', rejectedReason: input }),
      issue('i4', { text: input, status: 'decided', chosen: ['i5'] }),
      option('i5', 'i4', { text: input }),
      issue('i6', { text: input }),
      option('i7', 'i6', { text: input }),
      card({ id: 'i8', kind: 'action_item', status: 'todo', text: input, owner: input, due: input }),
    ];
    expect(toMarkdown(meeting(input, input), buildView(items))).toBe(`# ${escaped}

${escaped}

## 決定事項

- **${escaped}** → ${escaped}

### ${escaped}

- **${escaped}** → ${escaped}
  - 理由：${escaped}
  - 不採用「${escaped}」：${escaped}

## 未決事項

- ${escaped}（発散中）
  - 選択肢：${escaped}

## アクション

- [ ] ${escaped}（担当：${escaped}、期限：${escaped}）
`);
  });
});

describe('toMarkdown in English', () => {
  const items = [
    card({ id: 'i1', kind: 'topic', text: '出荷' }),
    card({ id: 'i2', kind: 'issue', parentId: 'i1', text: 'When', status: 'tentative', rationale: 'Safer', chosen: ['i3', 'i4'] }),
    card({ id: 'i3', kind: 'option', parentId: 'i2', text: 'Friday', status: 'open' }),
    card({ id: 'i4', kind: 'option', parentId: 'i2', text: 'Monday', status: 'open' }),
    card({ id: 'i5', kind: 'option', parentId: 'i2', text: 'Never', status: 'rejected', rejectedReason: 'Too late' }),
    card({ id: 'i6', kind: 'option', parentId: 'i2', text: 'Today', status: 'withdrawn' }),
    card({ id: 'i7', kind: 'issue', parentId: 'i1', text: 'Who', status: 'diverging' }),
    card({ id: 'i8', kind: 'option', parentId: 'i7', text: 'Ann', status: 'open' }),
    card({ id: 'i9', kind: 'issue', parentId: 'i1', text: 'How', status: 'converging' }),
    card({ id: 'i10', kind: 'issue', parentId: 'i1', text: 'Where', status: 'deferred' }),
    card({ id: 'i11', kind: 'action_item', parentId: 'i1', text: 'Quote', status: 'todo', owner: 'Sam', due: 'Friday' }),
    card({ id: 'i12', kind: 'fact', parentId: 'i1', text: 'Two days' }),
    card({ id: 'i13', kind: 'risk', parentId: 'i1', text: 'Outage' }),
    card({ id: 'i14', kind: 'parking', parentId: 'i1', text: 'Rebranding' }),
  ];

  it('writes its fixed words in English and leaves the words of the meeting as they are', () => {
    const meeting = { title: '定例', summary: 'まとめ' } as BoardSnapshot['meeting'];
    expect(toMarkdown(meeting, buildView(items), MARKDOWN_WORDS.en)).toBe(
      [
        '# 定例',
        'まとめ',
        '## Decisions',
        '### 出荷',
        '- **When** → Friday, Monday (tentative)\n  - Reason: Safer\n  - Rejected: “Never” (Too late)\n  - Withdrawn: “Today”',
        '## Open questions',
        '### 出荷',
        '- Who (diverging)\n  - Options: Ann\n- How (converging)\n- Where (deferred)',
        '## Action items',
        '### 出荷',
        '- [ ] Quote (owner: Sam, due: Friday)',
        '## Facts and risks',
        '### 出荷',
        '- Fact: Two days\n- Risk: Outage',
        '## Parking lot',
        '### 出荷',
        '- Rebranding',
      ].join('\n\n') + '\n',
    );
  });
});
