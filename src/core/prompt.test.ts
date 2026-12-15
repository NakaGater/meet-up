import { describe, expect, it } from 'vitest';
import type { SummarizerInput } from './ports.js';
import { BOARD_TOOL, SYSTEM_PROMPT, buildUserMessage, parseAiResult } from './prompt.js';
import type { BoardItem } from './types.js';

type Node = Record<string, unknown>;
const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && !Array.isArray(value);

/** All schema nodes reachable from `root` (via properties / items / anyOf), with a path for messages. */
function schemaNodes(root: unknown, path = '$'): Array<{ path: string; node: Node }> {
  if (!isNode(root)) throw new Error(`schema node at ${path} is not an object`);
  const found = [{ path, node: root }];
  if (root.properties !== undefined) {
    if (!isNode(root.properties)) throw new Error(`properties at ${path} is not an object`);
    for (const [key, child] of Object.entries(root.properties)) found.push(...schemaNodes(child, `${path}.${key}`));
  }
  if (root.items !== undefined) found.push(...schemaNodes(root.items, `${path}[]`));
  if (root.anyOf !== undefined) {
    if (!Array.isArray(root.anyOf)) throw new Error(`anyOf at ${path} is not an array`);
    root.anyOf.forEach((child, i) => found.push(...schemaNodes(child, `${path}|${i}`)));
  }
  return found;
}

/** Minimal JSON-schema check for the subset the tool schema is allowed to use. */
function conforms(schema: unknown, value: unknown): boolean {
  if (!isNode(schema)) return false;
  if (Array.isArray(schema.anyOf)) return schema.anyOf.some((option) => conforms(option, value));
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false;
  switch (schema.type) {
    case 'string':
      return typeof value === 'string';
    case 'null':
      return value === null;
    case 'array':
      return Array.isArray(value) && value.every((entry) => conforms(schema.items, entry));
    case 'object': {
      if (!isNode(value) || !isNode(schema.properties) || !Array.isArray(schema.required)) return false;
      const properties = schema.properties;
      return (
        schema.required.every((key) => typeof key === 'string' && key in value) &&
        Object.entries(value).every(([key, entry]) => key in properties && conforms(properties[key], entry))
      );
    }
    default:
      return false;
  }
}

const NO_FIELDS = { text: null, detail: null, status: null, owner: null, due: null, topicId: null };
const wireAdd = (over: Node = {}) => ({ op: 'add', id: '', ref: '', kind: 'topic', ...NO_FIELDS, text: '予算', ...over });
const wireUpdate = (over: Node = {}) => ({ op: 'update', id: 'i1', ref: '', kind: null, ...NO_FIELDS, ...over });
const wireRemove = (over: Node = {}) => ({ op: 'remove', id: 'i1', ref: '', kind: null, ...NO_FIELDS, ...over });

describe('SYSTEM_PROMPT', () => {
  it('is a substantial instruction text that names the tool to call', () => {
    expect(SYSTEM_PROMPT.length).toBeGreaterThan(500);
    expect(SYSTEM_PROMPT).toContain(BOARD_TOOL.name);
  });
});

describe('BOARD_TOOL', () => {
  const schema = BOARD_TOOL.input_schema;
  const nodes = schemaNodes(schema);

  it('is a strict tool named update_board with a description', () => {
    expect(BOARD_TOOL.name).toBe('update_board');
    expect(BOARD_TOOL.strict).toBe(true);
    expect(BOARD_TOOL.description.length).toBeGreaterThan(0);
  });

  it('closes every object and requires all of its properties', () => {
    const objects = nodes.filter(({ node }) => node.type === 'object');
    expect(objects.map(({ path }) => path)).toEqual(['$', '$.ops[]']);
    for (const { path, node } of objects) {
      expect(node.additionalProperties, path).toBe(false);
      expect(node.required, path).toEqual(Object.keys(node.properties as Node));
      expect(Object.keys(node.properties as Node).length, path).toBeGreaterThan(0);
    }
  });

  it('uses only keywords supported by strict structured output', () => {
    const allowed = ['type', 'properties', 'required', 'additionalProperties', 'items', 'anyOf', 'enum', 'description'];
    for (const { path, node } of nodes) {
      expect(allowed, path).toEqual(expect.arrayContaining(Object.keys(node)));
    }
  });

  it('describes every property for the model', () => {
    const described = nodes.filter(({ path }) => /\.\w+$/.test(path));
    expect(described.length).toBeGreaterThan(0);
    for (const { path, node } of described) {
      expect(typeof node.description === 'string' && node.description.length > 0, path).toBe(true);
    }
  });

  it('accepts well-formed results', () => {
    expect(conforms(schema, { summary: null, ops: [] })).toBe(true);
    expect(conforms(schema, { summary: '進行中', ops: [wireAdd(), wireUpdate(), wireRemove()] })).toBe(true);
    for (const kind of ['topic', 'decision', 'open_question', 'action_item']) {
      expect(conforms(schema, { summary: null, ops: [wireAdd({ kind })] }), kind).toBe(true);
    }
    for (const status of ['pending', 'active', 'done', 'decided', 'open', 'resolved', 'todo']) {
      expect(conforms(schema, { summary: null, ops: [wireUpdate({ status })] }), status).toBe(true);
    }
    const strings = { text: 'a', detail: '', owner: 'b', due: 'c', topicId: 't1', ref: 'r', id: 'x' };
    expect(conforms(schema, { summary: null, ops: [wireUpdate(strings)] })).toBe(true);
  });

  it('rejects results outside the wire shape', () => {
    const withOp = (op: Node) => ({ summary: null, ops: [op] });
    expect(conforms(schema, { ops: [] })).toBe(false);
    expect(conforms(schema, { summary: null })).toBe(false);
    expect(conforms(schema, { summary: null, ops: [], extra: 1 })).toBe(false);
    expect(conforms(schema, { summary: 5, ops: [] })).toBe(false);
    expect(conforms(schema, { summary: null, ops: {} })).toBe(false);
    expect(conforms(schema, withOp({ ...wireAdd(), extra: '' }))).toBe(false);
    expect(conforms(schema, withOp(wireAdd({ op: 'merge' })))).toBe(false);
    expect(conforms(schema, withOp(wireAdd({ kind: 'risk' })))).toBe(false);
    expect(conforms(schema, withOp(wireAdd({ status: 'blocked' })))).toBe(false);
    expect(conforms(schema, withOp(wireAdd({ id: null })))).toBe(false);
    expect(conforms(schema, withOp(wireAdd({ ref: null })))).toBe(false);
    for (const key of ['op', 'id', 'ref', 'kind', 'text', 'detail', 'status', 'owner', 'due', 'topicId']) {
      expect(conforms(schema, withOp(wireAdd({ [key]: 5 }))), `${key}: number`).toBe(false);
      const { [key]: _omitted, ...rest } = wireAdd() as Node;
      expect(conforms(schema, withOp(rest)), `${key}: missing`).toBe(false);
    }
  });

  it('produces results that round-trip through parseAiResult', () => {
    const wire = {
      summary: '予算を議論中',
      ops: [
        wireAdd({ ref: 't1', status: 'active' }),
        wireAdd({ kind: 'action_item', text: '見積もり', detail: '3社', owner: '田中', due: '来週金曜', topicId: 't1' }),
        wireUpdate({ status: 'done', detail: '' }),
        wireRemove({ id: 'i2' }),
      ],
    };
    expect(conforms(schema, wire)).toBe(true);
    expect(parseAiResult(wire)).toEqual({
      summary: '予算を議論中',
      ops: [
        { op: 'add', ref: 't1', kind: 'topic', text: '予算', status: 'active' },
        { op: 'add', kind: 'action_item', text: '見積もり', detail: '3社', owner: '田中', due: '来週金曜', topicId: 't1' },
        { op: 'update', id: 'i1', fields: { status: 'done', detail: '' } },
        { op: 'remove', id: 'i2' },
      ],
    });
  });
});

describe('parseAiResult', () => {
  const ops = (...list: unknown[]) => parseAiResult({ summary: null, ops: list }).ops;

  it('returns no ops and no summary for inputs that are not a result object', () => {
    for (const bad of [undefined, null, 0, 'text', true, [], [wireAdd()], {}, { ops: 'x' }, { ops: { 0: wireAdd() } }]) {
      expect(parseAiResult(bad)).toEqual({ ops: [] });
    }
  });

  it('keeps a non-blank summary verbatim and omits null, blank or non-string summaries', () => {
    expect(parseAiResult({ summary: ' 進行中 ', ops: [] })).toEqual({ summary: ' 進行中 ', ops: [] });
    for (const summary of [null, undefined, '', '  \n', 5, ['x']]) {
      expect('summary' in parseAiResult({ summary, ops: [] })).toBe(false);
    }
  });

  it('keeps the summary when ops are malformed', () => {
    expect(parseAiResult({ summary: 's', ops: null })).toEqual({ summary: 's', ops: [] });
  });

  it('maps a minimal add to kind and text only', () => {
    expect(ops(wireAdd())).toStrictEqual([{ op: 'add', kind: 'topic', text: '予算' }]);
    expect(ops({ op: 'add', kind: 'decision', text: '採用' })).toEqual([{ op: 'add', kind: 'decision', text: '採用' }]);
  });

  it('treats null, empty and non-string optional add fields as not provided', () => {
    const empty = { ref: '', detail: '', status: '', owner: '', due: '', topicId: '' };
    const numbers = { ref: 1, detail: 2, status: 3, owner: 4, due: 5, topicId: 6 };
    expect(ops(wireAdd(empty), wireAdd(numbers))).toEqual([
      { op: 'add', kind: 'topic', text: '予算' },
      { op: 'add', kind: 'topic', text: '予算' },
    ]);
  });

  it('ignores an unknown status on add instead of dropping the item', () => {
    expect(ops(wireAdd({ status: 'blocked' }))).toStrictEqual([{ op: 'add', kind: 'topic', text: '予算' }]);
  });

  it('ignores the id of an add', () => {
    expect(ops(wireAdd({ id: 'i9' }))).toEqual([{ op: 'add', kind: 'topic', text: '予算' }]);
  });

  it('drops adds without a valid kind or a non-blank text', () => {
    expect(
      ops(
        wireAdd({ kind: null }),
        wireAdd({ kind: 'risk' }),
        wireAdd({ kind: 7 }),
        wireAdd({ text: null }),
        wireAdd({ text: '' }),
        wireAdd({ text: '  ' }),
        wireAdd({ text: 42 }),
      ),
    ).toEqual([]);
  });

  it('maps update fields: strings (even empty) are new values, anything else means unchanged', () => {
    const all = { text: 'a', detail: '', status: 'done', owner: 'b', due: '', topicId: 'i3' };
    expect(ops(wireUpdate(all), wireUpdate({ owner: '', due: 3, detail: undefined }))).toEqual([
      { op: 'update', id: 'i1', fields: all },
      { op: 'update', id: 'i1', fields: { owner: '' } },
    ]);
  });

  it('passes update values through without validating them', () => {
    expect(ops(wireUpdate({ status: 'blocked' }))).toEqual([{ op: 'update', id: 'i1', fields: { status: 'blocked' } }]);
  });

  it('does not treat ref or kind as updatable fields', () => {
    expect(ops(wireUpdate({ ref: 'r', kind: 'topic' }))).toEqual([]);
  });

  it('drops updates without an id or without any field', () => {
    expect(ops(wireUpdate(), wireUpdate({ id: '', text: 'a' }), wireUpdate({ id: null, text: 'a' }))).toEqual([]);
  });

  it('maps remove and drops removes without an id', () => {
    expect(ops(wireRemove({ id: 'i7', text: 'ignored' }), wireRemove({ id: '' }), wireRemove({ id: 7 }))).toEqual([
      { op: 'remove', id: 'i7' },
    ]);
  });

  it('drops unknown ops and non-object entries while keeping valid neighbours in order', () => {
    const noise = [null, undefined, 3, 'add', [], {}, { ...wireUpdate({ text: 'a' }), op: 'merge' }, { id: 'i1', text: 'a' }];
    expect(ops(wireRemove({ id: 'a' }), ...noise, wireRemove({ id: 'b' }))).toEqual([
      { op: 'remove', id: 'a' },
      { op: 'remove', id: 'b' },
    ]);
  });
});

describe('buildUserMessage', () => {
  const item = (over: Partial<BoardItem>): BoardItem => ({
    id: 'i1',
    kind: 'topic',
    text: '予算',
    detail: '',
    status: 'active',
    owner: '',
    due: '',
    topicId: '',
    origin: 'ai',
    lockedFields: [],
    deleted: false,
    version: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    updatedBy: 'AI',
    order: 1,
    ...over,
  });
  const empty: SummarizerInput = {
    meetingTitle: '',
    summary: '',
    items: [],
    contextSegments: [],
    newSegments: [],
    final: false,
  };
  const full: SummarizerInput = {
    meetingTitle: '週次定例',
    summary: '予算を議論中。',
    items: [
      item({
        id: 'i3',
        order: 3,
        kind: 'action_item',
        status: 'todo',
        text: '見積もり',
        detail: '3社',
        owner: '田中',
        due: '来週金曜',
        topicId: 'i1',
        lockedFields: ['owner', 'due'],
        origin: 'human',
        version: 4,
        updatedBy: '佐藤',
      }),
      item({ id: 'i1', order: 1 }),
      item({ id: 'i2', order: 2, kind: 'decision', status: 'decided', text: '延期', deleted: true }),
    ],
    contextSegments: [{ seq: 1, sourceId: 'a', speaker: '田中', text: '始めます' }],
    newSegments: [
      { seq: 2, sourceId: 'b', speaker: '', text: '予算は\n  どうしますか ' },
      { seq: 3, sourceId: 'c', speaker: '佐藤', text: '来週決めましょう' },
    ],
    final: true,
  };

  it('renders the meeting, summary, board and transcripts compactly', () => {
    expect(buildUserMessage(full)).toBe(
      [
        '## Meeting',
        'title: 週次定例',
        'phase: final',
        '',
        '## Current summary',
        '予算を議論中。',
        '',
        '## Board items (one JSON object per line)',
        '{"id":"i1","kind":"topic","status":"active","text":"予算"}',
        '{"id":"i2","kind":"decision","status":"decided","text":"延期","deleted":true}',
        '{"id":"i3","kind":"action_item","status":"todo","text":"見積もり","detail":"3社","owner":"田中","due":"来週金曜","topicId":"i1","locked":["owner","due"]}',
        '',
        '## Earlier transcript (context only, already on the board)',
        '田中: 始めます',
        '',
        '## New transcript',
        '予算は どうしますか',
        '佐藤: 来週決めましょう',
      ].join('\n'),
    );
  });

  it('marks empty sections explicitly', () => {
    expect(buildUserMessage(empty)).toBe(
      [
        '## Meeting',
        'title: (untitled)',
        'phase: live',
        '',
        '## Current summary',
        '(none)',
        '',
        '## Board items (one JSON object per line)',
        '(none)',
        '',
        '## Earlier transcript (context only, already on the board)',
        '(none)',
        '',
        '## New transcript',
        '(none)',
      ].join('\n'),
    );
  });

  it('is deterministic and independent of the order items are passed in', () => {
    const reversed = { ...full, items: [...full.items].reverse() };
    expect(buildUserMessage(reversed)).toBe(buildUserMessage(full));
    expect(full.items.map((i) => i.id)).toEqual(['i3', 'i1', 'i2']);
  });

  it('lists each board item as one parseable JSON line', () => {
    const message = buildUserMessage({ ...empty, items: [item({ text: '改行\nと "引用"', detail: 'x' })] });
    const line = message.split('\n').find((l) => l.startsWith('{'));
    expect(JSON.parse(line ?? '')).toEqual({ id: 'i1', kind: 'topic', status: 'active', text: '改行\nと "引用"', detail: 'x' });
  });
});
