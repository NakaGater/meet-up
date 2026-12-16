import { describe, expect, it } from 'vitest';
import { formatRoute, parseRoute, resolveView } from './route.js';

describe('parseRoute', () => {
  it('reads meeting id and key', () => {
    expect(parseRoute('#/m/m1/k1')).toEqual({ meetingId: 'm1', key: 'k1', view: undefined });
  });
  it.each(['map', 'focus', 'outline'] as const)('reads the view %s', (view) => {
    expect(parseRoute(`#/m/abc-DEF_9/Key_-1/${view}`)).toEqual({ meetingId: 'abc-DEF_9', key: 'Key_-1', view });
  });
  it('treats an unknown view as "not given"', () => {
    expect(parseRoute('#/m/m1/k1/kanban')).toEqual({ meetingId: 'm1', key: 'k1', view: undefined });
  });
  it.each(['', '#', '#/m', '#/m/m1', '#/m/m1/', '#/m//k1', '#/x/m1/k1', '/m/m1/k1', '#/m/m1/k1/map/extra', '#/m/m 1/k1', '#/m/m1/k?1', '#/m/m1/é', `#/m/${'a'.repeat(129)}/k1`, `#/m/m1/${'a'.repeat(129)}`, '#/m/m1/k1x/../y'])(
    'rejects %j',
    (hash) => {
      expect(parseRoute(hash)).toBeUndefined();
    },
  );
  it('accepts tokens up to 128 characters', () => {
    const long = 'a'.repeat(128);
    expect(parseRoute(`#/m/${long}/${long}`)).toEqual({ meetingId: long, key: long, view: undefined });
  });
});

describe('formatRoute', () => {
  it('writes the link with and without a view', () => {
    expect(formatRoute({ meetingId: 'm1', key: 'k1' })).toBe('#/m/m1/k1');
    expect(formatRoute({ meetingId: 'm1', key: 'k1', view: 'focus' })).toBe('#/m/m1/k1/focus');
  });
  it('round-trips through parseRoute', () => {
    const route = { meetingId: 'm1', key: 'k1', view: 'outline' as const };
    expect(parseRoute(formatRoute(route))).toEqual(route);
  });
});

describe('resolveView', () => {
  const route = (view?: 'map' | 'focus' | 'outline') => ({ meetingId: 'm1', key: 'k1', view });
  it('prefers the view in the link', () => {
    expect(resolveView(route('focus'), 'outline', true)).toBe('focus');
  });
  it('falls back to the saved view of this device', () => {
    expect(resolveView(route(), 'outline', false)).toBe('outline');
    expect(resolveView(route(), 'map', true)).toBe('map');
  });
  it('defaults to the map on wide screens and the outline on phones', () => {
    expect(resolveView(route(), undefined, false)).toBe('map');
    expect(resolveView(route(), undefined, true)).toBe('outline');
  });
});
