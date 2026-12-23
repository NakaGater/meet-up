import { describe, expect, it } from 'vitest';
import type { NotionGateway } from '../core/ports.js';
import type { NoteBlock } from '../core/results.js';
import type { DetectedMeetingBlock } from '../core/types.js';
import { onlyPages, PageNotAllowedError, pageKey, pagePolicyFromEnv, parseOnlyPages } from './only-pages.js';

const LISTED = '0123456789abcdef0123456789abcdef';
const LISTED_HYPHENATED = '01234567-89ab-cdef-0123-456789abcdef';
const OTHER = 'ffffffffffffffffffffffffffffffff';

const block = (pageId: string, blockId: string, over: Partial<DetectedMeetingBlock> = {}): DetectedMeetingBlock => ({
  pageId,
  blockId,
  parentId: pageId,
  title: 't',
  state: 'in_progress',
  transcriptBlockId: `tr-${blockId}`,
  lastActivityAt: '2026-12-15T09:00:00.000Z',
  ...over,
});

/** A gateway that answers from fixed data and records every call it gets. */
function inner(blocks: DetectedMeetingBlock[] = []) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const note = (method: string, ...args: unknown[]): void => void calls.push({ method, args });
  const gateway: NotionGateway = {
    listRecentMeetingBlocks: async (...args) => (note('list', ...args), blocks),
    findMeetingBlocks: async (pageId, ids) => (note('find', pageId, ids), blocks.filter((b) => pageKey(b.pageId) === pageKey(pageId))),
    fetchTranscript: async (id) => (note('fetch', id), { state: 'in_progress', title: 'T', segments: [{ sourceId: 's', speaker: 'a', text: 'x' }] }),
    postBoardLink: async (...args) => (note('post', ...args), ['posted']),
    updateBoardLink: async (...args) => void note('update', ...args),
    removeBoardLink: async (...args) => void note('remove', ...args),
    writeResults: async (...args) => (note('write', ...args), ['w1', 'w2']),
    canReadPage: async (...args) => (note('can', ...args), true),
    pageTitle: async (...args) => (note('title', ...args), 'T'),
  };
  return { gateway, calls };
}

describe('pageKey', () => {
  it('is the 32 hex digits in lower case, whatever the hyphens and the case', () => {
    expect(pageKey('01234567-89AB-CDEF-0123-456789ABCDEF')).toBe(LISTED);
    expect(pageKey(LISTED)).toBe(LISTED);
  });
});

describe('parseOnlyPages', () => {
  it('is undefined when nothing, or only separators, was given', () => {
    for (const value of [undefined, '', '   ', ',', ' , ,\t\n']) expect(parseOnlyPages(value)).toBeUndefined();
  });
  it('splits on commas and spaces, in any mix, and keeps the ids as they were written', () => {
    expect(parseOnlyPages('a')).toEqual(['a']);
    expect(parseOnlyPages('a,b')).toEqual(['a', 'b']);
    expect(parseOnlyPages('a b')).toEqual(['a', 'b']);
    expect(parseOnlyPages(' a ,  b,,c\n d ')).toEqual(['a', 'b', 'c', 'd']);
  });
});

describe('pagePolicyFromEnv', () => {
  it('is the list when there is one, even when every page is also asked for', () => {
    expect(pagePolicyFromEnv({ NOTION_ONLY_PAGE: 'a, b' })).toEqual({ kind: 'list', pageIds: ['a', 'b'] });
    expect(pagePolicyFromEnv({ NOTION_ONLY_PAGE: 'a', NOTION_ALL_PAGES: 'true' })).toEqual({ kind: 'list', pageIds: ['a'] });
  });
  it('is every page only for the exact value true', () => {
    expect(pagePolicyFromEnv({ NOTION_ALL_PAGES: 'true' })).toEqual({ kind: 'all' });
    expect(pagePolicyFromEnv({ NOTION_ONLY_PAGE: ' ', NOTION_ALL_PAGES: 'true' })).toEqual({ kind: 'all' });
    for (const value of ['false', '1', 'TRUE', 'yes', '']) expect(pagePolicyFromEnv({ NOTION_ALL_PAGES: value })).toEqual({ kind: 'unset' });
  });
  it('is unset with neither', () => {
    expect(pagePolicyFromEnv({})).toEqual({ kind: 'unset' });
    expect(pagePolicyFromEnv({ NOTION_ONLY_PAGE: '' })).toEqual({ kind: 'unset' });
  });
});

describe('the pages it lists and finds', () => {
  const mine = block(LISTED, 'b1');
  const theirs = block(OTHER, 'b2');

  it('lists by reading each listed page, never the workspace-wide query', async () => {
    const { gateway, calls } = inner([theirs, mine]);
    expect(await onlyPages(gateway, [LISTED]).listRecentMeetingBlocks(7)).toEqual([mine]);
    expect(calls).toEqual([{ method: 'find', args: [LISTED, undefined] }]);
  });

  it('matches a page whatever the hyphens and the case of the id on either side', async () => {
    for (const [listed, actual] of [
      [LISTED_HYPHENATED, LISTED],
      [LISTED, LISTED_HYPHENATED],
      [LISTED.toUpperCase(), LISTED],
      [LISTED, LISTED_HYPHENATED.toUpperCase()],
    ] as const) {
      const wrapped = onlyPages(inner([block(actual, 'b1'), theirs]).gateway, [listed]);
      expect((await wrapped.listRecentMeetingBlocks(10)).map((b) => b.blockId)).toEqual(['b1']);
      expect((await wrapped.findMeetingBlocks(actual, undefined)).map((b) => b.blockId)).toEqual(['b1']);
    }
  });

  it('takes every page of the list, newest activity first, each block once, at most the limit', async () => {
    const old = block(LISTED, 'b1', { lastActivityAt: '2026-12-15T09:00:00.000Z' });
    const recent = block(OTHER, 'b2', { lastActivityAt: '2026-12-15T10:00:00.000Z' });
    const unlisted = block('c'.repeat(32), 'b3');
    const wrapped = onlyPages(inner([old, recent, unlisted]).gateway, [LISTED, OTHER, LISTED_HYPHENATED]);
    expect((await wrapped.listRecentMeetingBlocks(10)).map((b) => b.blockId)).toEqual(['b2', 'b1']);
    expect((await wrapped.listRecentMeetingBlocks(1)).map((b) => b.blockId)).toEqual(['b2']);
  });

  it('drops a block the inner gateway reports for a listed page but that belongs to another', async () => {
    const { gateway } = inner();
    gateway.findMeetingBlocks = async () => [mine, theirs];
    expect(await onlyPages(gateway, [LISTED]).listRecentMeetingBlocks(10)).toEqual([mine]);
  });

  it('fails when a listed page cannot be read', async () => {
    const { gateway } = inner();
    gateway.findMeetingBlocks = async () => Promise.reject(new Error('unreachable'));
    await expect(onlyPages(gateway, [LISTED]).listRecentMeetingBlocks(10)).rejects.toThrow('unreachable');
  });

  it('finds in a listed page, passing the hints on, and keeps only that page', async () => {
    const { gateway, calls } = inner([mine, block(OTHER, 'x')]);
    expect(await onlyPages(gateway, [LISTED]).findMeetingBlocks(LISTED_HYPHENATED, ['h1'])).toEqual([mine]);
    expect(calls).toEqual([{ method: 'find', args: [LISTED_HYPHENATED, ['h1']] }]);
  });

  it('drops a block the inner gateway returns for a listed page but that belongs to another', async () => {
    const wrapped = onlyPages({ ...inner().gateway, findMeetingBlocks: async () => [mine, theirs] }, [LISTED]);
    expect(await wrapped.findMeetingBlocks(LISTED, undefined)).toEqual([mine]);
  });

  it('makes NO call to the inner gateway when it is asked to find in a page outside the list', async () => {
    const { gateway, calls } = inner([theirs]);
    expect(await onlyPages(gateway, [LISTED]).findMeetingBlocks(OTHER, ['b2'])).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe('writing results', () => {
  const blocks: NoteBlock[] = [{ type: 'paragraph', text: 'x' } as unknown as NoteBlock];

  it('throws PageNotAllowedError for a page outside the list, without any call to the inner gateway or the id in the message', async () => {
    const { gateway, calls } = inner();
    const error = await onlyPages(gateway, [LISTED]).writeResults(OTHER, ['old'], blocks).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PageNotAllowedError);
    expect((error as Error).name).toBe('PageNotAllowedError');
    expect((error as Error).message).toContain('NOTION_ONLY_PAGE');
    expect((error as Error).message).not.toContain(OTHER);
    expect(calls).toEqual([]);
  });

  it('passes a listed page through with the same arguments and gives the inner result back', async () => {
    const { gateway, calls } = inner();
    expect(await onlyPages(gateway, [LISTED]).writeResults(LISTED_HYPHENATED, ['old'], blocks)).toEqual(['w1', 'w2']);
    expect(calls).toEqual([{ method: 'write', args: [LISTED_HYPHENATED, ['old'], blocks] }]);
  });
});

describe('whether a page can be read', () => {
  it('asks the inner gateway about a listed page and gives its answer back; a page outside the list is a no without a call', async () => {
    const { gateway, calls } = inner();
    const wrapped = onlyPages(gateway, [LISTED]);
    expect(await wrapped.canReadPage(LISTED_HYPHENATED)).toBe(true);
    expect(await wrapped.canReadPage(OTHER)).toBe(false);
    expect(calls).toEqual([{ method: 'can', args: [LISTED_HYPHENATED] }]);
    gateway.canReadPage = async () => false;
    expect(await wrapped.canReadPage(LISTED)).toBe(false);
  });
});

describe('pageTitle', () => {
  it('asks the inner gateway about a listed page; a page outside the list has no title, without a call', async () => {
    const { gateway, calls } = inner();
    const wrapped = onlyPages(gateway, [LISTED]);
    expect(await wrapped.pageTitle(LISTED_HYPHENATED)).toBe('T');
    expect(await wrapped.pageTitle(OTHER)).toBeUndefined();
    expect(calls).toEqual([{ method: 'title', args: [LISTED_HYPHENATED] }]);
  });
});

describe('the other methods', () => {
  it('pass the language of the board link through', async () => {
    const { gateway, calls } = inner();
    const wrapped = onlyPages(gateway, [LISTED]);
    await wrapped.postBoardLink('parent', 'blk', 'http://u', false, 'en');
    await wrapped.updateBoardLink(['c1'], 'http://v', false, 'en');
    expect(calls).toEqual([
      { method: 'post', args: ['parent', 'blk', 'http://u', false, 'en'] },
      { method: 'update', args: [['c1'], 'http://v', false, 'en'] },
    ]);
  });

  it('pass through with the same arguments and results', async () => {
    const { gateway, calls } = inner();
    const wrapped = onlyPages(gateway, [LISTED]);
    expect((await wrapped.fetchTranscript('blk')).segments).toHaveLength(1);
    expect(await wrapped.postBoardLink('parent', 'blk', 'http://u', true)).toEqual(['posted']);
    expect(await wrapped.updateBoardLink(['c1', 'c2'], 'http://v', false)).toBeUndefined();
    expect(await wrapped.removeBoardLink(['c1'])).toBeUndefined();
    expect(calls).toEqual([
      { method: 'fetch', args: ['blk'] },
      { method: 'post', args: ['parent', 'blk', 'http://u', true] },
      { method: 'update', args: [['c1', 'c2'], 'http://v', false] },
      { method: 'remove', args: [['c1']] },
    ]);
  });
});
