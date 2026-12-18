import { describe, expect, it } from 'vitest';
import { cursorPosition, InvalidPageError, listPosition, MAX_MEETING_PAGE, pageLimit } from './listing.js';

const T = '2026-12-15T10:00:00.000Z';

describe("a meeting's position in its org's list", () => {
  it('is its creation time followed by its id', () => {
    expect(listPosition({ id: 'm1', createdAt: T })).toBe(`${T}#m1`);
    expect(listPosition({ id: 'A_b-9', createdAt: '1999-01-02T03:04:05.678Z' })).toBe('1999-01-02T03:04:05.678Z#A_b-9');
  });

  it('orders meetings by creation time, and meetings of the same millisecond by id', () => {
    const positions = [
      listPosition({ id: 'b', createdAt: '2026-12-15T10:00:00.001Z' }),
      listPosition({ id: 'z', createdAt: '2026-12-15T09:59:59.999Z' }),
      listPosition({ id: 'a', createdAt: '2026-12-15T10:00:00.001Z' }),
      listPosition({ id: 'c', createdAt: '2027-01-01T00:00:00.000Z' }),
    ];
    expect([...positions].sort()).toEqual([positions[1], positions[2], positions[0], positions[3]]);
  });

  it('is a cursor that is accepted as it is', () => {
    const position = listPosition({ id: 'x'.repeat(64), createdAt: T });
    expect(cursorPosition(position)).toBe(position);
  });

  it.each([
    { id: 'm1', createdAt: '' },
    { id: 'm1', createdAt: '2026-12-15' },
    { id: 'm1', createdAt: '2026-12-15T10:00:00Z' },
    { id: 'm1', createdAt: `${T}#x` },
    { id: 'm1', createdAt: `x${T}` },
    { id: '', createdAt: T },
    { id: 'm#1', createdAt: T },
    { id: 'm 1', createdAt: T },
    { id: 'm1\n', createdAt: T },
    { id: 'x'.repeat(65), createdAt: T },
  ])('has none for %j', (meeting) => {
    expect(() => listPosition(meeting)).toThrow(InvalidPageError);
  });
});

describe('cursors', () => {
  it.each(['', 'm1', T, `${T}#`, `${T}#m#1`, `${T}##m1`, `${T} #m1`, `${T}#m1 `, ` ${T}#m1`, `x${T}#m1`, `${T}#m1\n`, `${T}#${'x'.repeat(65)}`, `2026-12-15T10:00:00.00Z#m1`, `2026-12-15 10:00:00.000Z#m1`, `2026-12-15T10:00:00.000+#m1`])(
    'refuses %j',
    (cursor) => {
      expect(() => cursorPosition(cursor)).toThrow(InvalidPageError);
    },
  );

  it.each([null, 7, {}, [`${T}#m1`]])('refuses %j, which is not text', (cursor) => {
    expect(() => cursorPosition(cursor)).toThrow(InvalidPageError);
  });

  it('says what was wrong without repeating the value', () => {
    let thrown: unknown;
    try {
      cursorPosition('ORG#other');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ name: 'InvalidPageError', kind: 'cursor', message: 'Invalid page cursor' });
    expect(thrown).toBeInstanceOf(Error);
  });
});

describe('page limits', () => {
  it('allows 1 to 100 meetings in a page', () => {
    expect(MAX_MEETING_PAGE).toBe(100);
    expect([1, 2, 99, 100].map(pageLimit)).toEqual([1, 2, 99, 100]);
  });

  it.each([0, -1, 101, 1.5, NaN, Infinity, '10', undefined, null])('refuses %j', (limit) => {
    let thrown: unknown;
    try {
      pageLimit(limit);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(InvalidPageError);
    expect(thrown).toMatchObject({ name: 'InvalidPageError', kind: 'limit', message: 'Invalid page limit' });
  });
});
