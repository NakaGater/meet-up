import { describe, expect, it } from 'vitest';
import { MAX_BLOCKS, MAX_DEPTH, MAX_REQUESTS, MAX_SHAPES, redact, runShape, type ShapeDeps } from './shape-notion.js';

const SECRET = 'ZZ-極秘の議事内容-ZZ';
const SPEAKER = 'SPEAKER-山田';
const PAGE = '0123456789abcdef0123456789abcdef';
const OTHER_PAGE = 'fedcba9876543210fedcba9876543210';
const hex = (n: number): string => n.toString(16).padStart(32, '0');
const dashed = (id: string): string => `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;

type Json = Record<string, unknown>;
type Reply = { status?: number; body: unknown };

function world(routes: Record<string, Reply | ((url: string) => Reply)>, opts: { argv?: string[]; token?: string | undefined; pages?: ShapeDeps['pages'] } = {}) {
  const lines: string[] = [];
  const urls: string[] = [];
  const headers: Record<string, string>[] = [];
  const deps: ShapeDeps = {
    argv: opts.argv ?? [],
    token: 'token' in opts ? opts.token : 'secret_TOKEN',
    pages: opts.pages ?? { NOTION_ONLY_PAGE: PAGE },
    async fetch(url, init) {
      expect(init.method).toBe('GET');
      expect(url.startsWith('https://api.notion.com/')).toBe(true);
      urls.push(url.replace('https://api.notion.com', ''));
      headers.push(init.headers);
      const route = routes[urls.at(-1)!];
      const reply = typeof route === 'function' ? route(url) : (route ?? { status: 404, body: { code: 'object_not_found', message: SECRET } });
      const status = reply.status ?? 200;
      return { ok: status < 400, status, json: async () => reply.body };
    },
    print: (line) => lines.push(line),
  };
  return { deps, lines, urls, headers, run: () => runShape(deps), text: () => lines.join('\n') };
}

const list = (id: string): string => `/v1/blocks/${id}/children?page_size=100`;
const results = (...blocks: Json[]): Reply => ({ body: { results: blocks, has_more: false, next_cursor: null } });
const meeting = (id: string, extra: Json = {}, inner: Json = {}): Json => ({ object: 'block', id, type: 'meeting_notes', has_children: false, meeting_notes: { title: [{ plain_text: SECRET }], ...inner }, ...extra });
const shapeLines = (lines: string[]): string[] => lines.filter((l) => /^\d+ 個: /.test(l));

describe('redact', () => {
  it('keeps booleans, null and numbers', () => {
    expect(redact(true)).toBe(true);
    expect(redact(false, 'x')).toBe(false);
    expect(redact(null)).toBeNull();
    expect(redact(0)).toBe(0);
    expect(redact(-12.5, 'plain_text')).toBe(-12.5);
  });

  it('keeps object keys and redacts values recursively', () => {
    expect(redact({ a: { b: 'Hello World', c: [1] } })).toEqual({ a: { b: '<str 11>', c: [1] } });
    expect(redact({})).toEqual({});
  });

  it('maps anything that is not JSON to null', () => {
    expect(redact(undefined)).toBeNull();
  });

  it('keeps type and object values whatever they look like', () => {
    expect(redact('meeting_notes', 'type')).toBe('meeting_notes');
    expect(redact('Some Thing', 'object')).toBe('Some Thing');
    expect(redact('block', 'object')).toBe('block');
    
    expect(redact('Some Thing With Spaces', 'type')).toBe('Some Thing With Spaces');
    expect(redact(hex(1), 'type')).toBe(hex(1));
  });

  it('turns ids into <id>, with or without dashes, in any case', () => {
    expect(redact(hex(255), 'id')).toBe('<id>');
    expect(redact(dashed(hex(255)), 'id')).toBe('<id>');
    expect(redact(hex(255).toUpperCase(), 'x')).toBe('<id>');
    expect(redact(hex(255), 'plain_text')).toBe('<id>');
    expect(redact(`${hex(255)}0`, 'x')).toBe('<str 33>');
    expect(redact(hex(255).slice(1), 'x')).toBe('<str 31>');
    expect(redact(`x${hex(255)}`, 'x')).toBe('<str 33>');
    expect(redact(`${hex(255)}\n`, 'x')).toBe('<str 33>');
    expect(redact(`${dashed(hex(255))}0`, 'x')).toBe('<str 37>');
    expect(redact(`x${dashed(hex(255))}`, 'x')).toBe('<str 37>');
    expect(redact('0123456789abcdef-0123-0123-0123-0123456789ab', 'x')).toBe('<str 44>');
  });

  it('turns ISO date-times into <time>', () => {
    for (const t of ['2026-01-05T10:00:00.000Z', '2026-01-05T10:00:00Z', '2026-01-05T10:00', '2026-01-05T10:00:00+09:00', '2026-01-05T10:00:00', '2026-01-05T10:00:00.5-05:30']) {
      expect(redact(t, 'created_time')).toBe('<time>');
    }
    expect(redact('2026-01-05', 'x')).toBe('<str 10>');
    expect(redact('x2026-01-05T10:00:00Z', 'x')).toBe('<str 21>');
    expect(redact('2026-01-05T10:00:00Zx', 'x')).toBe('<str 21>');
    expect(redact('2026-01-05T10:00:00+0900', 'x')).toBe('<str 24>');
    expect(redact('2026-01-05T10', 'x')).toBe('<str 13>');
    expect(redact('a2026-01-05T10:00', 'x')).toBe('<str 17>');
    expect(redact('2026-01-05T10:00:00.Z', 'x')).toBe('<str 21>');
    expect(redact('2026-01-05T10:00:00.5Zx', 'x')).toBe('<str 23>');
    expect(redact('2026-01-05T10:00:5', 'x')).toBe('<str 18>');
    expect(redact('2026-01-05T10:00:00.5\nZ', 'x')).toBe('<str 23>');
  });

  it('turns URLs into <url>', () => {
    expect(redact('https://example.com/a?b=c', 'link')).toBe('<url>');
    expect(redact('http://example.com', 'link')).toBe('<url>');
    expect(redact('HTTPS://EXAMPLE.COM', 'link')).toBe('<url>');
    expect(redact('https://example.com', 'url')).toBe('<url>');
    expect(redact('see https://example.com', 'x')).toBe('<str 23>');
    expect(redact('https://a b', 'x')).toBe('<str 11>');
    expect(redact('https://', 'x')).toBe('<str 8>');
    expect(redact('ftp://example.com', 'x')).toBe('<str 17>');
  });

  it('keeps enum-like words, up to 24 characters', () => {
    for (const v of ['microphone', 'system_audio', 'in_progress', 'default', 'a', 'a1_', 'z9']) expect(redact(v, 'source')).toBe(v);
    const ok = `a${'b'.repeat(23)}`;
    expect(ok).toHaveLength(24);
    expect(redact(ok, 'source')).toBe(ok);
    expect(redact(`${ok}b`, 'source')).toBe('<str 25>');
    expect(redact('Microphone', 'source')).toBe('<str 10>');
    expect(redact('1abc', 'source')).toBe('<str 4>');
    expect(redact('_abc', 'source')).toBe('<str 4>');
    expect(redact('abc-def', 'source')).toBe('<str 7>');
    expect(redact('abc def', 'source')).toBe('<str 7>');
    expect(redact('abc\n', 'source')).toBe('<str 4>');
    expect(redact('', 'source')).toBe('<str 0>');
    expect(redact('mic', undefined)).toBe('mic');
  });

  it('never keeps a string under a sensitive key, even if it looks like an enum', () => {
    for (const key of ['plain_text', 'content', 'name', 'title', 'text', 'url', 'href', 'email']) {
      expect(redact('microphone', key)).toBe('<str 10>');
    }
    expect(redact('microphone', 'names')).toBe('microphone');
    expect(redact('microphone', 'Name')).toBe('microphone');
    expect(redact('microphone', 'plain')).toBe('microphone');
  });

  it('counts characters, not UTF-16 units', () => {
    expect(redact('日本語', 'name')).toBe('<str 3>');
    expect(redact('😀😀', 'name')).toBe('<str 2>');
  });

  it('hints a "label: " prefix under plain_text and content only, without showing characters', () => {
    expect(redact('Alice: hello', 'plain_text')).toBe('<str 12 prefix:yes>');
    expect(redact('山田： こんにちは', 'content')).toBe('<str 9 prefix:yes>');
    expect(redact('Alice: hello', 'text')).toBe('<str 12>');
    expect(redact('Alice: hello', 'name')).toBe('<str 12>');
    expect(redact('Alice: hello', 'other')).toBe('<str 12>');
    expect(redact('Alice:\thello', 'plain_text')).toBe('<str 12 prefix:yes>');
    expect(redact('no label here', 'plain_text')).toBe('<str 13>');
    expect(redact('Alice:hello', 'plain_text')).toBe('<str 11>');
    expect(redact('Alice: ', 'plain_text')).toBe('<str 7 prefix:yes>');
    expect(redact('Alice:', 'plain_text')).toBe('<str 6>');
    expect(redact(': hello', 'plain_text')).toBe('<str 7>');
    const label40 = 'a'.repeat(40);
    expect(redact(`${label40}: x`, 'plain_text')).toBe('<str 43 prefix:yes>');
    expect(redact(`${label40}a: x`, 'plain_text')).toBe('<str 44>');
    expect(redact(`x\nAlice: hi`, 'plain_text')).toBe('<str 11>');
    expect(redact('Alice\nBob: hi', 'plain_text')).toBe('<str 13>');
    expect(redact('a: b: c', 'plain_text')).toBe('<str 7 prefix:yes>');
    expect(JSON.stringify(redact({ plain_text: `${SPEAKER}: ${SECRET}` }))).not.toContain('SPEAKER');
  });

  it('keeps at most the first 3 distinct redacted elements and a …+N marker', () => {
    expect(redact([])).toEqual([]);
    expect(redact([1, 2, 3])).toEqual([1, 2, 3]);
    expect(redact([1, 2, 3, 4])).toEqual([1, 2, 3, '…+1']);
    expect(redact([1, 2, 3, 4, 5, 6])).toEqual([1, 2, 3, '…+3']);
    expect(redact(['hello', 'world', 'abcde'], 'name')).toEqual(['<str 5>', '…+2']);
  });

  it('dedupes by the redacted form, so equal shapes with different content collapse', () => {
    expect(redact([{ plain_text: 'aaaaa' }, { plain_text: 'bbbbb' }, { plain_text: 'cc' }])).toEqual([{ plain_text: '<str 5>' }, { plain_text: '<str 2>' }, '…+1']);
    expect(redact([1, 1, 1, 2, 3, 4])).toEqual([1, 2, 3, '…+3']);
    expect(redact([{ a: 1 }, { a: 1 }, { a: 1 }])).toEqual([{ a: 1 }, '…+2']);
    expect(redact([1, 2, 3, 1, 2, 3])).toEqual([1, 2, 3, '…+3']);
    expect(redact([true, 'true', null, 'x1'], 'k')).toEqual([true, 'true', null, '…+1']);
  });

  it('passes the key down into arrays', () => {
    expect(redact(['microphone'], 'rich_text')).toEqual(['microphone']);
    expect(redact(['microphone'], 'name')).toEqual(['<str 10>']);
  });
});

describe('runShape refusals', () => {
  it('refuses without NOTION_TOKEN, reading nothing', async () => {
    const w = world({}, { token: undefined });
    expect((await w.run()).exitCode).toBe(1);
    expect(w.urls).toEqual([]);
    expect(w.text()).toContain('NOTION_TOKEN');
    const empty = world({}, { token: '' });
    expect((await empty.run()).exitCode).toBe(1);
    expect(empty.urls).toEqual([]);
  });

  it('refuses without NOTION_ONLY_PAGE, reading nothing', async () => {
    for (const pages of [{}, { NOTION_ONLY_PAGE: '' }, { NOTION_ONLY_PAGE: ' , ' }]) {
      const w = world({}, { pages });
      expect((await w.run()).exitCode).toBe(1);
      expect(w.urls).toEqual([]);
      expect(w.text()).toContain('NOTION_ONLY_PAGE');
    }
  });

  it('does not support NOTION_ALL_PAGES', async () => {
    const w = world({}, { pages: { NOTION_ALL_PAGES: 'true' } });
    expect((await w.run()).exitCode).toBe(1);
    expect(w.urls).toEqual([]);
    expect(w.text()).toContain('NOTION_ALL_PAGES');
  });

  it('ignores NOTION_ALL_PAGES when a list is given, and reads only the list', async () => {
    const w = world({ [list(PAGE)]: results() }, { pages: { NOTION_ONLY_PAGE: PAGE, NOTION_ALL_PAGES: 'true' } });
    expect((await w.run()).exitCode).toBe(0);
    expect(w.urls).toEqual([list(PAGE)]);
  });

  it('refuses unknown arguments, and --block without a value', async () => {
    for (const argv of [['--nope'], ['--block'], ['--block', ''], ['--block', 'a', 'b'], ['x', 'y']]) {
      const w = world({}, { argv });
      expect((await w.run()).exitCode).toBe(1);
      expect(w.urls).toEqual([]);
      expect(w.text()).toContain('使い方');
    }
  });

  it('refuses a --block outside the allowed pages without reading its content', async () => {
    const id = hex(77);
    const outside = world({ [`/v1/blocks/${id}`]: { body: meeting(id, { parent: { type: 'page_id', page_id: OTHER_PAGE } }) } }, { argv: ['--block', id] });
    expect((await outside.run()).exitCode).toBe(1);
    expect(outside.urls).toEqual([`/v1/blocks/${id}`]);
    expect(outside.text()).not.toContain(SECRET);
    expect(outside.text()).toContain('ページ直下');
    for (const parent of [{ type: 'block_id', block_id: PAGE, page_id: PAGE }, { type: 'block_id', block_id: PAGE }, { type: 'workspace', workspace: true }, { type: 'page_id' }, undefined]) {
      const w = world({ [`/v1/blocks/${id}`]: { body: meeting(id, { parent }) } }, { argv: ['--block', id] });
      expect((await w.run()).exitCode).toBe(1);
      expect(w.urls).toEqual([`/v1/blocks/${id}`]);
    }
  });

  it('refuses a --block that cannot be read', async () => {
    const id = hex(77);
    const w = world({ [`/v1/blocks/${id}`]: { status: 404, body: { code: 'object_not_found', message: SECRET } } }, { argv: ['--block', id] });
    expect((await w.run()).exitCode).toBe(1);
    expect(w.text()).toContain('HTTP 404 code=object_not_found');
    expect(w.text()).toContain('読めませんでした');
    expect(w.text()).not.toContain(SECRET);
  });

  it('accepts a --block whose parent is an allowed page, matching ids without dashes and case', async () => {
    const id = hex(77);
    const w = world({ [`/v1/blocks/${id}`]: { body: meeting(id, { parent: { type: 'page_id', page_id: dashed(PAGE).toUpperCase() } }) } }, { argv: ['--block', id], pages: { NOTION_ONLY_PAGE: `${OTHER_PAGE},${PAGE}` } });
    expect((await w.run()).exitCode).toBe(0);
    expect(w.urls).toEqual([`/v1/blocks/${id}`]);
    expect(shapeLines(w.lines)).toHaveLength(1);
  });
});

describe('runShape', () => {
  it('reads only the allowed pages, with the token and the Notion version, and starts with the no-content notice', async () => {
    const w = world({ [list(PAGE)]: results(meeting(hex(1))), [list(OTHER_PAGE)]: results(meeting(hex(2))) }, { pages: { NOTION_ONLY_PAGE: `${PAGE} ${OTHER_PAGE}` } });
    expect((await w.run()).exitCode).toBe(0);
    expect(w.urls).toEqual([list(PAGE), list(OTHER_PAGE)]);
    expect(w.headers[0]!.Authorization).toBe('Bearer secret_TOKEN');
    expect(w.headers[0]!['Notion-Version']).toBe('2026-12-01');
    expect(w.lines[0]).toContain('本文');
    expect(w.lines[0]).toContain('共有できます');
    expect(w.text()).not.toContain('secret_TOKEN');
    expect(w.lines.at(-1)).toBe('合計: ブロック 2 個、形 1 種類（表示 1 種類）、リクエスト 2 回');
  });

  it('only walks meeting_notes blocks of a page, not the others', async () => {
    const other = { object: 'block', id: hex(9), type: 'paragraph', has_children: true, paragraph: { rich_text: [] } };
    const w = world({ [list(PAGE)]: results(other, meeting(hex(1))) });
    await w.run();
    expect(w.urls).toEqual([list(PAGE)]);
    expect(w.lines.at(-1)).toContain('ブロック 1 個');
  });

  it('says so when there is no meeting note', async () => {
    const w = world({ [list(PAGE)]: results({ type: 'paragraph' }) });
    expect((await w.run()).exitCode).toBe(0);
    expect(w.text()).toContain('meeting_notes');
    expect(w.lines.at(-1)).toBe('合計: ブロック 0 個、形 0 種類（表示 0 種類）、リクエスト 1 回');
    const found = world({ [list(PAGE)]: results(meeting(hex(1))) });
    await found.run();
    expect(found.text()).not.toContain('見つかりませんでした');
  });

  it('follows ids inside the meeting_notes object (any depth) and the children of blocks with children', async () => {
    const root = meeting(hex(1), { has_children: true }, { children: { transcript_block_id: hex(2), summary_block_id: dashed(hex(3)), nested: [{ x: hex(4) }] }, note: 'microphone' });
    const transcript = { object: 'block', id: hex(2), type: 'transcription', has_children: true, transcription: { source: 'x' } };
    const w = world({
      [list(PAGE)]: results(root),
      [`/v1/blocks/${hex(2)}`]: { body: transcript },
      [`/v1/blocks/${dashed(hex(3))}`]: { body: { object: 'block', id: hex(3), type: 'summary', has_children: false, summary: {} } },
      [`/v1/blocks/${hex(4)}`]: { body: { object: 'block', id: hex(4), type: 'notes', has_children: false, notes: {} } },
      [list(hex(1))]: results({ object: 'block', id: hex(5), type: 'paragraph', has_children: false, paragraph: {} }),
      [list(hex(2))]: results({ object: 'block', id: hex(6), type: 'audio_segment', has_children: false, audio_segment: { source: 'system_audio', plain_text: SECRET } }),
    });
    await w.run();
    expect(w.urls).toEqual([list(PAGE), `/v1/blocks/${hex(2)}`, `/v1/blocks/${dashed(hex(3))}`, `/v1/blocks/${hex(4)}`, list(hex(1)), list(hex(2))]);
    expect(w.lines.at(-1)).toContain('ブロック 6 個');
    expect(w.text()).toContain('"source":"system_audio"');
    expect(w.text()).toContain('"plain_text":"<str 13>"');
  });

  it('does not fetch ids twice (an id found twice, or already collected as a child)', async () => {
    const root = meeting(hex(1), { has_children: true }, { a: hex(2), b: hex(2), c: dashed(hex(2)), self: hex(1) });
    const child = { object: 'block', id: hex(2), type: 'transcription', has_children: false, transcription: {} };
    const w = world({ [list(PAGE)]: results(root), [list(hex(1))]: results(child), [`/v1/blocks/${hex(2)}`]: { body: child } });
    await w.run();
    expect(w.urls.filter((u) => u.includes(hex(2)))).toEqual([`/v1/blocks/${hex(2)}`]);
    expect(w.urls).not.toContain(`/v1/blocks/${hex(1)}`);
    expect(w.lines.at(-1)).toContain('ブロック 2 個');
  });

  it('ignores a referenced id that cannot be read (printing status and code only)', async () => {
    const root = meeting(hex(1), {}, { transcript_block_id: hex(2) });
    const w = world({ [list(PAGE)]: results(root), [`/v1/blocks/${hex(2)}`]: { status: 403, body: { code: 'restricted_resource', message: SECRET } } });
    expect((await w.run()).exitCode).toBe(0);
    expect(w.text()).toContain('エラー: HTTP 403 code=restricted_resource');
    expect(w.text()).not.toContain(SECRET);
    expect(w.lines.at(-1)).toContain('ブロック 1 個');
  });

  it('prints no body text on errors: not the message, nor an odd code', async () => {
    const cases: Reply[] = [
      { status: 401, body: { code: 'unauthorized', message: SECRET } },
      { status: 400, body: { code: SECRET, message: SECRET } },
      { status: 400, body: { code: 'UPPER', message: SECRET } },
      { status: 500, body: { code: 'a'.repeat(41) } },
      { status: 500, body: SECRET },
      { status: 500, body: null },
    ];
    const expected = ['HTTP 401 code=unauthorized', 'HTTP 400 code=-', 'HTTP 400 code=-', 'HTTP 500 code=-', 'HTTP 500 code=-', 'HTTP 500 code=-'];
    for (const [i, reply] of cases.entries()) {
      const w = world({ [list(PAGE)]: reply });
      expect((await w.run()).exitCode).toBe(0);
      expect(w.text()).toContain(`エラー: ${expected[i]}`);
      expect(w.text()).not.toContain(SECRET);
      expect(w.text()).not.toContain('secret_TOKEN');
    }
    const long = world({ [list(PAGE)]: { status: 500, body: { code: 'a'.repeat(40) } } });
    await long.run();
    expect(long.text()).toContain(`code=${'a'.repeat(40)}`);
    const none = world({ [list(PAGE)]: { status: 500, body: {} } });
    await none.run();
    expect(none.text()).toContain('code=-');
  });

  it('survives an unparsable body and a thrown fetch, printing neither detail', async () => {
    const w = world({ [list(PAGE)]: results(meeting(hex(1))) });
    w.deps.fetch = async () => ({
      ok: false,
      status: 502,
      json: async () => {
        throw new Error(SECRET);
      },
    });
    expect((await runShape(w.deps)).exitCode).toBe(0);
    expect(w.text()).toContain('HTTP 502 code=-');
    const t = world({});
    t.deps.fetch = async () => {
      throw new Error(`${SECRET} secret_TOKEN`);
    };
    expect((await runShape(t.deps)).exitCode).toBe(0);
    expect(t.text()).toContain('通信に失敗');
    expect(t.text()).not.toContain(SECRET);
    expect(t.text()).not.toContain('secret_TOKEN');
    const ok = world({ [list(PAGE)]: results(meeting(hex(1))) });
    ok.deps.fetch = async () => ({ ok: true, status: 200, json: async () => null });
    expect((await runShape(ok.deps)).exitCode).toBe(0);
    expect(ok.lines.at(-1)).toContain('ブロック 0 個');
  });

  it('never prints transcript text, speaker-like names or titles anywhere', async () => {
    const root = meeting(hex(1), { has_children: true }, { transcript_block_id: hex(2), title: [{ plain_text: `${SPEAKER}: ${SECRET}`, text: { content: SECRET }, annotations: { bold: false } }], speaker: SPEAKER, name: SECRET });
    const seg = { object: 'block', id: hex(3), type: 'audio_segment', has_children: false, created_time: '2026-01-05T10:00:00.000Z', audio_segment: { source: 'microphone', speaker: SPEAKER, plain_text: `${SPEAKER}: ${SECRET}`, rich_text: [{ plain_text: SECRET, href: 'https://x.example/secret' }], email: 'a@b.c', link: SECRET } };
    const w = world({ [list(PAGE)]: results(root), [`/v1/blocks/${hex(2)}`]: { body: { object: 'block', id: hex(2), type: 'transcription', has_children: true, transcription: {} } }, [list(hex(1))]: results(seg), [list(hex(2))]: results(seg) });
    await w.run();
    const out = w.text();
    for (const leak of [SECRET, SPEAKER, '山田', '極秘', 'secret', 'x.example', 'a@b.c']) expect(out).not.toContain(leak);
    expect(out).toContain('"source":"microphone"');
    expect(out).toContain('prefix:yes');
    expect(out).toContain('<time>');
  });

  it('dedupes by redacted shape, counts them, and lists the most frequent first', async () => {
    const seg = (n: number, source: string, text: string): Json => ({ object: 'block', id: hex(100 + n), type: 'audio_segment', has_children: false, audio_segment: { source, plain_text: text } });
    const root = meeting(hex(1), { has_children: true });
    const w = world({
      [list(PAGE)]: results(root),
      [list(hex(1))]: results(seg(1, 'microphone', 'aaaaa'), seg(2, 'system_audio', 'bbbbb'), seg(3, 'system_audio', 'ccccc'), seg(4, 'system_audio', 'dddd'), seg(5, 'system_audio', 'eeeee')),
    });
    await w.run();
    const shapes = shapeLines(w.lines);
    expect(shapes).toHaveLength(4);
    expect(shapes[0]).toMatch(/^3 個: .*"source":"system_audio".*"<str 5>"/);
    expect(shapes.slice(1).map((s) => s.slice(0, 4))).toEqual(['1 個:', '1 個:', '1 個:']);
    expect(w.lines.at(-1)).toBe('合計: ブロック 6 個、形 4 種類（表示 4 種類）、リクエスト 2 回');
    expect(w.lines.indexOf(shapes[0]!)).toBe(1);
    expect(shapes[0]).not.toContain('"id":"0');
    expect(shapes[0]).toContain('"id":"<id>"');
  });

  it('prints at most 30 shapes, but counts all of them in the total', async () => {
    const segs = Array.from({ length: MAX_SHAPES + 5 }, (_, i) => ({ object: 'block', id: hex(100 + i), type: 'audio_segment', has_children: false, audio_segment: { [`field_${i}`]: 1 } }));
    const w = world({ [list(PAGE)]: results(meeting(hex(1), { has_children: true })), [list(hex(1))]: results(...segs) });
    await w.run();
    expect(shapeLines(w.lines)).toHaveLength(MAX_SHAPES);
    expect(w.lines.at(-1)).toBe(`合計: ブロック ${MAX_SHAPES + 6} 個、形 ${MAX_SHAPES + 6} 種類（表示 ${MAX_SHAPES} 種類）、リクエスト 2 回`);
    expect(MAX_SHAPES).toBe(30);
  });

  it('paginates the page and the children with start_cursor', async () => {
    const calls: string[] = [];
    const seg = (n: number): Json => ({ object: 'block', id: hex(100 + n), type: 'audio_segment', has_children: false, audio_segment: {} });
    const w = world({
      [list(PAGE)]: { body: { results: [meeting(hex(1), { has_children: true })], has_more: true, next_cursor: 'cur 1' } },
      [`${list(PAGE)}&start_cursor=cur%201`]: results({ type: 'paragraph' }, meeting(hex(2))),
      [list(hex(1))]: { body: { results: [seg(1)], has_more: true, next_cursor: 'c2' } },
      [`${list(hex(1))}&start_cursor=c2`]: { body: { results: [seg(2)], has_more: false, next_cursor: 'c3' } },
    });
    await w.run();
    calls.push(...w.urls);
    expect(calls).toEqual([list(PAGE), `${list(PAGE)}&start_cursor=cur%201`, list(hex(1)), `${list(hex(1))}&start_cursor=c2`]);
    expect(w.lines.at(-1)).toContain('ブロック 4 個');
    const noCursor = world({ [list(PAGE)]: { body: { results: [meeting(hex(1))], has_more: true, next_cursor: null } } });
    await noCursor.run();
    expect(noCursor.urls).toEqual([list(PAGE)]);
    const noMore = world({ [list(PAGE)]: { body: { results: [meeting(hex(1))], has_more: false, next_cursor: 'zzz' } } });
    await noMore.run();
    expect(noMore.urls).toEqual([list(PAGE)]);
    const missing = world({ [list(PAGE)]: { body: { has_more: false } } });
    await missing.run();
    expect(missing.lines.at(-1)).toContain('ブロック 0 個');
    const notArray = world({ [list(PAGE)]: { body: { results: 'x' } } });
    await notArray.run();
    expect(notArray.lines.at(-1)).toContain('ブロック 0 個');
  });

  it('collects blocks down to depth 4 and no further', async () => {
    const chain = (depth: number): Json => ({ object: 'block', id: hex(10 + depth), type: depth === 0 ? 'meeting_notes' : 'toggle', has_children: true, ...(depth === 0 ? { meeting_notes: {} } : { toggle: {} }) });
    const routes: Record<string, Reply> = { [list(PAGE)]: results(chain(0)) };
    for (let d = 0; d <= 6; d++) routes[list(hex(10 + d))] = results(chain(d + 1));
    const w = world(routes);
    await w.run();
    expect(MAX_DEPTH).toBe(4);
    expect(w.lines.at(-1)).toContain(`ブロック ${MAX_DEPTH + 1} 個`);
    expect(w.urls).toEqual([list(PAGE), ...Array.from({ length: MAX_DEPTH }, (_, d) => list(hex(10 + d)))]);
  });

  it('does not follow ids in a block at depth 4', async () => {
    const chain = (depth: number): Json => (depth === 0 ? meeting(hex(10), { has_children: true }) : { object: 'block', id: hex(10 + depth), type: 'meeting_notes', has_children: true, meeting_notes: depth === MAX_DEPTH ? { ref: hex(99) } : {} });
    const routes: Record<string, Reply> = { [list(PAGE)]: results(chain(0)) };
    for (let d = 0; d < MAX_DEPTH; d++) routes[list(hex(10 + d))] = results(chain(d + 1));
    const w = world(routes);
    await w.run();
    expect(w.urls).not.toContain(`/v1/blocks/${hex(99)}`);
    expect(w.lines.at(-1)).toContain(`ブロック ${MAX_DEPTH + 1} 個`);
  });

  it('stops at 300 blocks', async () => {
    const segs = (from: number, n: number): Json[] => Array.from({ length: n }, (_, i) => ({ object: 'block', id: hex(1000 + from + i), type: 'audio_segment', has_children: false, audio_segment: {} }));
    const w = world({
      [list(PAGE)]: results(meeting(hex(1), { has_children: true })),
      [list(hex(1))]: { body: { results: segs(0, 100), has_more: true, next_cursor: 'a' } },
      [`${list(hex(1))}&start_cursor=a`]: { body: { results: segs(100, 100), has_more: true, next_cursor: 'b' } },
      [`${list(hex(1))}&start_cursor=b`]: { body: { results: segs(200, 100), has_more: false, next_cursor: null } },
    });
    await w.run();
    expect(MAX_BLOCKS).toBe(300);
    expect(w.lines.at(-1)).toContain('ブロック 300 個');
    expect(w.text()).toContain('途中で止めました');
    expect(shapeLines(w.lines).map((l) => l.split(' 個')[0])).toEqual(['299', '1']);
  });

  it('does not say it stopped when exactly 300 blocks exist', async () => {
    const segs = Array.from({ length: 299 }, (_, i) => ({ object: 'block', id: hex(1000 + i), type: 'audio_segment', has_children: false, audio_segment: {} }));
    const w = world({
      [list(PAGE)]: results(meeting(hex(1), { has_children: true })),
      [list(hex(1))]: { body: { results: segs.slice(0, 100), has_more: true, next_cursor: 'a' } },
      [`${list(hex(1))}&start_cursor=a`]: { body: { results: segs.slice(100, 200), has_more: true, next_cursor: 'b' } },
      [`${list(hex(1))}&start_cursor=b`]: { body: { results: segs.slice(200), has_more: false, next_cursor: null } },
    });
    await w.run();
    expect(w.lines.at(-1)).toContain('ブロック 300 個');
    expect(w.text()).not.toContain('途中で止めました');
  });

  it('stops at 40 requests and says so', async () => {
    const refs = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`r${i}`, hex(500 + i)]));
    const routes: Record<string, Reply> = { [list(PAGE)]: results(meeting(hex(1), {}, refs)) };
    for (let i = 0; i < 60; i++) routes[`/v1/blocks/${hex(500 + i)}`] = { body: { object: 'block', id: hex(500 + i), type: 'notes', has_children: false, notes: {} } };
    const w = world(routes);
    await w.run();
    expect(MAX_REQUESTS).toBe(40);
    expect(w.urls).toHaveLength(40);
    expect(w.text()).toContain('途中で止めました');
    expect(w.lines.at(-1)).toContain('リクエスト 40 回');
    expect(w.lines.at(-1)).toContain('ブロック 40 個');
  });

  it('does not say it stopped when exactly 40 requests were enough', async () => {
    const refs = Object.fromEntries(Array.from({ length: 39 }, (_, i) => [`r${i}`, hex(500 + i)]));
    const routes: Record<string, Reply> = { [list(PAGE)]: results(meeting(hex(1), {}, refs)) };
    for (let i = 0; i < 39; i++) routes[`/v1/blocks/${hex(500 + i)}`] = { body: { object: 'block', id: hex(500 + i), type: 'notes', has_children: false, notes: {} } };
    const w = world(routes);
    await w.run();
    expect(w.urls).toHaveLength(40);
    expect(w.text()).not.toContain('途中で止めました');
    expect(w.lines.at(-1)).toContain('ブロック 40 個');
  });

  it('keeps going past a block without an id (it is shown, never fetched by id)', async () => {
    const w = world({ [list(PAGE)]: results({ type: 'meeting_notes', has_children: true, meeting_notes: {} }) });
    await w.run();
    expect(w.urls).toEqual([list(PAGE)]);
    expect(w.lines.at(-1)).toContain('ブロック 1 個');
  });

  it('keeps two blocks that have no id, and follows ids in a meeting_notes block only', async () => {
    const w = world({ [list(PAGE)]: results({ type: 'meeting_notes', meeting_notes: { a: 1 } }, { type: 'meeting_notes', meeting_notes: { a: 2 } }) });
    await w.run();
    expect(w.lines.at(-1)).toContain('ブロック 2 個');
    const root = meeting(hex(1), { has_children: true });
    const toggle = { object: 'block', id: hex(2), type: 'toggle', has_children: false, toggle: {}, meeting_notes: { ref: hex(3) } };
    const x = world({ [list(PAGE)]: results(root), [list(hex(1))]: results(toggle) });
    await x.run();
    expect(x.urls).toEqual([list(PAGE), list(hex(1))]);
  });

  it('reads ids around null, numbers and keys, and caps the depth of followed ids too', async () => {
    const refBlock = (n: number): Json => ({ object: 'block', id: hex(n), type: 'meeting_notes', has_children: false, meeting_notes: { next: hex(n + 1), nothing: null, count: 3, flag: true } });
    const routes: Record<string, Reply> = { [list(PAGE)]: results(refBlock(10)) };
    for (let n = 11; n < 20; n++) routes[`/v1/blocks/${hex(n)}`] = { body: refBlock(n) };
    const w = world(routes);
    await w.run();
    expect(w.lines.at(-1)).toContain(`ブロック ${MAX_DEPTH + 1} 個`);
    expect(w.urls).toHaveLength(1 + MAX_DEPTH);
    const keyed = world({ [list(PAGE)]: results(meeting(hex(1), {}, { [hex(2)]: 'x' })), [`/v1/blocks/${hex(2)}`]: { body: { id: hex(2), type: 'notes' } } });
    await keyed.run();
    expect(keyed.urls).toContain(`/v1/blocks/${hex(2)}`);
  });

  it('encodes ids in paths', async () => {
    const w = world({ [list(PAGE)]: results(meeting(hex(1), {}, { ref: 'a'.repeat(32) })), ['/v1/blocks/' + 'a'.repeat(32)]: { body: { id: 'a'.repeat(32), type: 'notes' } } });
    await w.run();
    const bad = world({}, { argv: ['--block', 'a/b?c'] });
    await bad.run();
    expect(bad.urls).toEqual(['/v1/blocks/a%2Fb%3Fc']);
  });
});
