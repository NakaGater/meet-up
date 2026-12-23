import { afterEach, describe, expect, it, vi } from 'vitest';
import { LANGUAGES, language, localized, resolveLang, storedLang, storeLang, t } from './lang.js';

afterEach(() => language.set('ja'));

describe('resolveLang: which language a page speaks', () => {
  it('takes what the person chose, whatever the browser asks for', () => {
    expect(resolveLang('en', ['ja-JP'])).toBe('en');
    expect(resolveLang('ja', ['en-US'])).toBe('ja');
  });
  it('is Japanese when any language the browser asks for is Japanese, else English', () => {
    expect(resolveLang('', ['ja'])).toBe('ja');
    expect(resolveLang('', ['en-US', 'JA-JP'])).toBe('ja');
    expect(resolveLang('', ['en-US'])).toBe('en');
    expect(resolveLang('', ['fr', 'zh-Hans', 'en-ja'])).toBe('en');
    expect(resolveLang('fr', ['de'])).toBe('en');
  });
  it('is Japanese when nothing is known', () => {
    expect(resolveLang('', [])).toBe('ja');
    expect(resolveLang('nonsense', [])).toBe('ja');
  });
  it('offers each language under its own name', () => {
    expect(LANGUAGES).toEqual([
      ['ja', '日本語'],
      ['en', 'English'],
    ]);
  });
});

describe('the stored choice', () => {
  it('is kept in the browser', () => {
    const kept = new Map<string, string>();
    const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) };
    expect(storedLang(storage)).toBe('');
    storeLang(storage, 'en');
    expect([...kept]).toEqual([['meetup.lang', 'en']]);
    expect(storedLang(storage)).toBe('en');
  });
  it('is simply absent where storage is unavailable', () => {
    const fail = (): never => {
      throw new Error('blocked');
    };
    const storage = { getItem: fail, setItem: fail };
    expect(storedLang(storage)).toBe('');
    expect(() => storeLang(storage, 'en')).not.toThrow();
  });
});

describe('the language of the page', () => {
  it('is Japanese until the page says otherwise, and tells whoever listens', () => {
    const heard = vi.fn(() => language.getState());
    expect(language.getState()).toBe('ja');
    expect(t().common.save).toBe('保存');
    const stop = language.subscribe(heard);
    language.set('en');
    expect(t().common.save).toBe('Save');
    expect(heard.mock.results.map((result) => result.value)).toEqual(['en']);
    stop();
    language.set('ja');
    expect(heard).toHaveBeenCalledTimes(1);
  });
  it('reads a table in the language of the moment it is looked at', () => {
    const table = localized((m) => m.view);
    const list = localized((m) => [m.common.save, m.common.close]);
    expect(table.map).toBe('マップ');
    expect([...list]).toEqual(['保存', '閉じる']);
    language.set('en');
    expect(table.map).toBe('Map');
    expect(Object.values(table)).toEqual(['Map', 'Focus', 'Outline']);
    expect(list.map((word) => word)).toEqual(['Save', 'Close']);
  });
});
