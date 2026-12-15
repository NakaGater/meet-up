import { describe, expect, it } from 'vitest';
import { parseRoute } from './route.js';

describe('parseRoute', () => {
  it('reads the meeting id and key from a meeting link', () => {
    expect(parseRoute('#/m/abc123/secretKey')).toEqual({ meetingId: 'abc123', key: 'secretKey' });
  });

  it.each(['', '#', '#/', '#/m', '#/m/abc', '#/m/abc/', '#/m//key', '#/x/abc/key', '/m/abc/key', 'x/m/abc/key', '#/m/abc/key/extra'])(
    'treats %j as not a meeting link',
    (hash) => {
      expect(parseRoute(hash)).toBeUndefined();
    },
  );
});
