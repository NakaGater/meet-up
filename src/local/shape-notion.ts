/**
 * `npm run shape:notion`: prints the REDACTED SHAPE of a Notion AI meeting note's blocks (the meeting_notes block and the
 * blocks it points to: transcript, summary, notes ...), to learn how the real API encodes things such as
 * "microphone vs system audio" without ever showing content.
 *
 * Every string is replaced by a placeholder that keeps only what is structural: field names, block types, enum-like words
 * (`system_audio`), and lengths. Free text (titles, names, transcript) is never shown, not even its first character.
 *
 * It only looks at the pages on `NOTION_ONLY_PAGE` (a list is required; `NOTION_ALL_PAGES` is not supported here).
 * `--block <id>` names one block, which must sit directly in one of those pages.
 *
 * `runShape` is pure apart from what it is handed (argv, env, fetch, output); the process wiring is at the end.
 */
import { pathToFileURL } from 'node:url';
import { NOTION_VERSION } from '../adapters/notion-http.js';
import { pageKey, pagePolicyFromEnv } from './only-pages.js';

export const MAX_DEPTH = 4;
export const MAX_BLOCKS = 300;
export const MAX_REQUESTS = 40;
export const MAX_SHAPES = 30;
export const MAX_ARRAY_ELEMENTS = 3;
const PAGE_SIZE = 100;
const BASE_URL = 'https://api.notion.com';
const MEETING_NOTES = 'meeting_notes';

export const USAGE = '使い方: npm run shape:notion -- [--block <ブロックID>]';

const ID = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
/** An id as a JSON string value or key, wherever it sits. */
const QUOTED_ID = /"((?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))"/gi;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?$/;
const URL_LIKE = /^https?:\/\/\S+$/i;
const ENUM = /^[a-z][a-z0-9_]{0,23}$/;
const LABEL_PREFIX = /^[^:：\n]{1,40}[:：]\s/;
const KEPT_KEYS = new Set(['type', 'object']);
const TEXT_KEYS = new Set(['plain_text', 'content']);
const SENSITIVE_KEYS = new Set(['plain_text', 'content', 'name', 'title', 'text', 'url', 'href', 'email']);

const length = (s: string): number => Array.from(s).length;

function redactString(value: string, key: string | undefined): string {
  // Stryker disable next-line ConditionalExpression: equivalent - the sets never hold `undefined`, so the key check alone decides
  if (key !== undefined && KEPT_KEYS.has(key)) return value;
  if (ID.test(value)) return '<id>';
  if (TIME.test(value)) return '<time>';
  if (URL_LIKE.test(value)) return '<url>';
  // Stryker disable next-line ConditionalExpression: equivalent - the set never holds `undefined`
  if ((key === undefined || !SENSITIVE_KEYS.has(key)) && ENUM.test(value)) return value;
  // Stryker disable next-line ConditionalExpression: equivalent - the set never holds `undefined`
  const hint = key !== undefined && TEXT_KEYS.has(key) && LABEL_PREFIX.test(value) ? ' prefix:yes' : '';
  return `<str ${length(value)}${hint}>`;
}

/** The value with every free-text string replaced by a placeholder (see the rules in the header). */
export function redact(value: unknown, key?: string): unknown {
  if (typeof value === 'string') return redactString(value, key);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) {
    const shown = new Map<string, unknown>();
    for (const element of value) {
      const redacted = redact(element, key);
      const text = JSON.stringify(redacted);
      if (shown.size < MAX_ARRAY_ELEMENTS && !shown.has(text)) shown.set(text, redacted);
    }
    const out = [...shown.values()];
    const more = value.length - out.length;
    return more > 0 ? [...out, `…+${more}`] : out;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = redact(v, k);
    return out;
  }
  return null;
}

export interface ShapeDeps {
  argv: string[];
  token: string | undefined;
  /** `NOTION_ONLY_PAGE` as the environment has it (`NOTION_ALL_PAGES` is deliberately not honoured). */
  pages: { NOTION_ONLY_PAGE?: string | undefined; NOTION_ALL_PAGES?: string | undefined };
  fetch: (url: string, init: { method: string; headers: Record<string, string> }) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
  print: (line: string) => void;
}

function parseArgs(argv: string[]): { blockId: string | undefined } | string {
  // Stryker disable next-line ObjectLiteral: equivalent - a missing `blockId` reads as undefined all the same
  if (argv.length === 0) return { blockId: undefined };
  if (argv.length === 2 && argv[0] === '--block' && argv[1] !== '') return { blockId: argv[1]! };
  return USAGE;
}

const obj = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {});

/** Every id (value or key) anywhere in `value`. */
const idsIn = (value: unknown): Set<string> => new Set(Array.from(JSON.stringify(value ?? null).matchAll(QUOTED_ID), (m) => m[1]!));

export async function runShape(deps: ShapeDeps): Promise<{ exitCode: number }> {
  const { print } = deps;
  const refuse = (message: string): { exitCode: number } => {
    print(message);
    return { exitCode: 1 };
  };
  if (!deps.token) return refuse('NOTION_TOKEN が設定されていません。環境変数 NOTION_TOKEN にトークンを入れて実行してください。');
  const options = parseArgs(deps.argv);
  if (typeof options === 'string') return refuse(options);
  const policy = pagePolicyFromEnv({ NOTION_ONLY_PAGE: deps.pages.NOTION_ONLY_PAGE });
  if (policy.kind !== 'list') return refuse('NOTION_ONLY_PAGE が設定されていません。見てよいページの ID（32 桁の英数字。複数はカンマか空白区切り）を入れてください。このコマンドは NOTION_ALL_PAGES には対応していません。');
  const allowed = new Set(policy.pageIds.map(pageKey));

  let requests = 0;
  let capped = false;
  /** The parsed JSON, or undefined when the request failed (what is printed is the status and Notion's error code only). */
  async function get(path: string): Promise<unknown> {
    if (requests >= MAX_REQUESTS) {
      capped = true;
      return undefined;
    }
    requests++;
    try {
      const response = await deps.fetch(BASE_URL + path, {
        method: 'GET',
        headers: { Authorization: `Bearer ${deps.token}`, 'Notion-Version': NOTION_VERSION },
      });
      const body = await response.json().catch(() => undefined);
      if (response.ok) return body ?? {};
      const code = obj(body).code;
      print(`エラー: HTTP ${response.status} code=${typeof code === 'string' && /^[a-z_]{1,40}$/.test(code) ? code : '-'}`);
    } catch {
      print('エラー: 通信に失敗しました');
    }
    return undefined;
  }

  async function children(id: string): Promise<Record<string, unknown>[]> {
    const all: Record<string, unknown>[] = [];
    let cursor: string | undefined;
    do {
      const query = `page_size=${PAGE_SIZE}${cursor === undefined ? '' : `&start_cursor=${encodeURIComponent(cursor)}`}`;
      const page = obj(await get(`/v1/blocks/${encodeURIComponent(id)}/children?${query}`));
      if (Array.isArray(page.results)) all.push(...page.results.map(obj));
      cursor = page.has_more === true && typeof page.next_cursor === 'string' ? page.next_cursor : undefined;
    } while (cursor !== undefined);
    return all;
  }

  const roots: Record<string, unknown>[] = [];
  if (options.blockId !== undefined) {
    const block = obj(await get(`/v1/blocks/${encodeURIComponent(options.blockId)}`));
    if (block.id === undefined) return refuse('指定のブロックを読めませんでした。');
    const parent = obj(block.parent);
    if (parent.type !== 'page_id' || typeof parent.page_id !== 'string' || !allowed.has(pageKey(parent.page_id))) {
      return refuse('指定のブロックは NOTION_ONLY_PAGE のページ直下のブロックではありません（読みません）。');
    }
    roots.push(block);
  } else {
    for (const pageId of policy.pageIds) {
      for (const block of await children(pageId)) if (block.type === MEETING_NOTES) roots.push(block);
    }
  }

  const shapes = new Map<string, number>();
  const seen = new Set<string>();
  let collected = 0;
  const queue: { block: Record<string, unknown>; depth: number }[] = [];
  const enqueue = (block: Record<string, unknown>, depth: number): void => {
    const id = typeof block.id === 'string' ? pageKey(block.id) : undefined;
    if (id !== undefined) {
      if (seen.has(id)) return;
      seen.add(id);
    }
    queue.push({ block, depth });
  };
  for (const root of roots) enqueue(root, 0);

  for (let next = 0; next < queue.length; next++) {
    const { block, depth } = queue[next]!;
    if (collected >= MAX_BLOCKS) {
      capped = true;
      break;
    }
    collected++;
    const shape = JSON.stringify(redact(block));
    shapes.set(shape, (shapes.get(shape) ?? 0) + 1);
    if (depth >= MAX_DEPTH) continue;
    if (block.type === MEETING_NOTES) {
      for (const ref of idsIn(block[MEETING_NOTES])) {
        if (seen.has(pageKey(ref))) continue;
        const fetched = obj(await get(`/v1/blocks/${encodeURIComponent(ref)}`));
        if (fetched.id !== undefined) enqueue(fetched, depth + 1);
      }
    }
    if (block.has_children === true && typeof block.id === 'string') {
      for (const child of await children(block.id)) enqueue(child, depth + 1);
    }
  }

  print('この出力には文字起こしの本文・題名・人名は含まれません（形だけを伏せ字にしています）。そのまま共有できます。');
  const ranked = [...shapes].sort((a, b) => b[1] - a[1]).slice(0, MAX_SHAPES);
  for (const [shape, count] of ranked) print(`${count} 個: ${shape}`);
  if (roots.length === 0) print('会議ノート（meeting_notes）のブロックが見つかりませんでした。');
  if (capped) print(`上限（ブロック ${MAX_BLOCKS} 個・リクエスト ${MAX_REQUESTS} 回）に達したため途中で止めました。`);
  print(`合計: ブロック ${collected} 個、形 ${shapes.size} 種類（表示 ${ranked.length} 種類）、リクエスト ${requests} 回`);
  return { exitCode: 0 };
}

// Stryker disable all: the process wiring only (token, fetch, stdout); everything it calls is tested above.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runShape({
    argv: process.argv.slice(2),
    token: process.env.NOTION_TOKEN,
    pages: process.env,
    fetch: (url, init) => fetch(url, init),
    print: (line) => console.log(line),
  });
  process.exit(result.exitCode);
}
