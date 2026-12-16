import { describe, expect, it } from 'vitest';
import { cleanName, createPrefs, MAX_DISMISSED, MAX_NAME, nextTheme, resolveTheme } from './prefs.js';

function memory(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return { data, getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value) };
}
const broken = {
  getItem: (): string | null => {
    throw new Error('denied');
  },
  setItem: (): void => {
    throw new Error('quota');
  },
};

describe('cleanName', () => {
  it('collapses whitespace, trims and bounds the length', () => {
    expect(cleanName('  田中 \n 太郎  ')).toBe('田中 太郎');
    expect(cleanName('x'.repeat(MAX_NAME + 5))).toBe('x'.repeat(MAX_NAME));
    expect(cleanName('   ')).toBe('');
  });
});

describe('prefs', () => {
  it('starts with defaults', () => {
    const prefs = createPrefs(memory(), 'm1');
    expect(prefs.name()).toBe('');
    expect(prefs.view()).toBeUndefined();
    expect(prefs.theme()).toBe('system');
    expect(prefs.timelineOpen()).toBe(false);
    expect(prefs.dismissed()).toEqual([]);
  });

  it('remembers name, view, theme and timeline across instances', () => {
    const storage = memory();
    const prefs = createPrefs(storage, 'm1');
    prefs.setName('  佐藤  ');
    prefs.setView('focus');
    prefs.setTheme('dark');
    prefs.setTimelineOpen(true);
    const again = createPrefs(storage, 'm2');
    expect(again.name()).toBe('佐藤');
    expect(again.view()).toBe('focus');
    expect(again.theme()).toBe('dark');
    expect(again.timelineOpen()).toBe(true);
    again.setTimelineOpen(false);
    again.setTheme('light');
    expect(prefs.timelineOpen()).toBe(false);
    expect(prefs.theme()).toBe('light');
  });

  it('ignores stored values it does not understand', () => {
    const prefs = createPrefs(memory({ 'meetup.view': 'kanban', 'meetup.theme': 'neon', 'meetup.timeline': 'yes', 'meetup.name': ' a   b ' }), 'm1');
    expect(prefs.view()).toBeUndefined();
    expect(prefs.theme()).toBe('system');
    expect(prefs.timelineOpen()).toBe(false);
    expect(prefs.name()).toBe('a b');
  });

  it('keeps dismissed nudges per meeting', () => {
    const storage = memory();
    const one = createPrefs(storage, 'm1');
    expect(one.dismiss('looping:i1')).toEqual(['looping:i1']);
    expect(one.dismiss('over_time:i2')).toEqual(['looping:i1', 'over_time:i2']);
    expect(one.dismiss('looping:i1')).toEqual(['over_time:i2', 'looping:i1']);
    expect(createPrefs(storage, 'm1').dismissed()).toEqual(['over_time:i2', 'looping:i1']);
    expect(createPrefs(storage, 'm2').dismissed()).toEqual([]);
  });

  it('bounds the dismissed list, dropping the oldest', () => {
    const prefs = createPrefs(memory(), 'm1');
    for (let i = 0; i <= MAX_DISMISSED; i++) prefs.dismiss(`n${i}`);
    const list = prefs.dismissed();
    expect(list).toHaveLength(MAX_DISMISSED);
    expect(list[0]).toBe('n1');
    expect(list.at(-1)).toBe(`n${MAX_DISMISSED}`);
  });

  it('tolerates a corrupted dismissed list', () => {
    expect(createPrefs(memory({ 'meetup.dismissed.m1': '{oops' }), 'm1').dismissed()).toEqual([]);
    expect(createPrefs(memory({ 'meetup.dismissed.m1': '{"a":1}' }), 'm1').dismissed()).toEqual([]);
    expect(createPrefs(memory({ 'meetup.dismissed.m1': '["a",1,null,"b"]' }), 'm1').dismissed()).toEqual(['a', 'b']);
  });

  it('never stores anything but the documented keys', () => {
    const storage = memory();
    const prefs = createPrefs(storage, 'm1');
    prefs.setName('佐藤');
    prefs.setView('map');
    prefs.setTheme('dark');
    prefs.setTimelineOpen(true);
    prefs.dismiss('x');
    expect([...storage.data.keys()].sort()).toEqual(['meetup.dismissed.m1', 'meetup.name', 'meetup.theme', 'meetup.timeline', 'meetup.view']);
  });

  it('works without storage: defaults on read, writes dropped', () => {
    const prefs = createPrefs(broken, 'm1');
    expect(prefs.name()).toBe('');
    expect(prefs.theme()).toBe('system');
    expect(prefs.dismissed()).toEqual([]);
    expect(() => prefs.setName('x')).not.toThrow();
    expect(prefs.dismiss('a')).toEqual(['a']);
  });
});

describe('themes', () => {
  it('applies the chosen scheme, or the system\'s when left to it', () => {
    expect(resolveTheme('light', true)).toBe('light');
    expect(resolveTheme('dark', false)).toBe('dark');
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
  });
  it('cycles system → light → dark → system', () => {
    expect(nextTheme('system')).toBe('light');
    expect(nextTheme('light')).toBe('dark');
    expect(nextTheme('dark')).toBe('system');
  });
});
