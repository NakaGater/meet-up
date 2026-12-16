import { describe, expect, it } from 'vitest';
import { displayName, parseClientMessage, RelayLimiter } from './ws.js';

describe('displayName', () => {
  it('keeps an ordinary name', () => {
    expect(displayName('田中 太郎')).toBe('田中 太郎');
    expect(displayName("O'Brien-Smith")).toBe("O'Brien-Smith");
  });

  it('trims, before and after cutting to 40 characters', () => {
    expect(displayName('  Ann  ')).toBe('Ann');
    expect(displayName(`${' '.repeat(50)}Bob`)).toBe('Bob');
    expect(displayName(`${'x'.repeat(39)} y`)).toBe('x'.repeat(39));
    expect(displayName('x'.repeat(40))).toBe('x'.repeat(40));
    expect(displayName('x'.repeat(41))).toBe('x'.repeat(40));
  });

  it('counts characters, not UTF-16 units', () => {
    expect(displayName('😀'.repeat(41))).toBe('😀'.repeat(40));
  });

  it('removes control characters, invisible formatting and line separators', () => {
    expect(displayName('A\u0000n\u0007n\u009f')).toBe('Ann');
    expect(displayName('Bo\tb\r\n')).toBe('Bob');
    expect(displayName('C\u200ba\u200dt\u202e\ufeff')).toBe('Cat');
    expect(displayName('D\u2028a\u2029n')).toBe('Dan');
    expect(displayName('\u0000\u200b')).toBe('');
  });

  it('is empty for anything that is not a string', () => {
    for (const value of [undefined, null, 5, {}, ['Ann'], true]) expect(displayName(value)).toBe('');
  });

  it('rewrites every spelling of the reserved name AI', () => {
    for (const spoof of ['AI', 'ai', 'aI', ' AI ', 'ＡＩ', 'ａｉ', 'A I', 'A\u3000I', 'A\u200bI', '\u202eAI', 'A I']) {
      expect(displayName(spoof)).toBe('AI（参加者）');
    }
  });

  it('leaves names alone that only contain it', () => {
    for (const name of ['AIko', 'Kai', 'AI（参加者）', 'A', 'I', 'Ali', 'Alu', 'IA', 'lA', 'B1', 'Ao', 'AAI', 'AII', 'A|I']) {
      expect(displayName(name)).toBe(name);
    }
  });

  describe('third audit, R3: confusables of more scripts, and names that begin with the word AI', () => {
    const cp = (...points: number[]): string => String.fromCodePoint(...points);
    const REFUSED = 'AI（参加者）';

    it('refuses the four names the audit got through', () => {
      for (const spoof of ['ꓮꓲ', 'AӀ', 'ᎪᏆ', 'AI (bot)']) expect([spoof, displayName(spoof)]).toEqual([spoof, REFUSED]);
    });

    it('reads every known look-alike of A and of I as that letter', () => {
      const likeA = [0x0251, 0x1d00, 0x03b1, 0x0391, 0x0430, 0x0410, 0x2c81, 0x2c80, 0x13aa, 0xab7a, 0xa4ee, 0x15c5, 0x102a0];
      const likeI = [
        0x0131, 0x026a, 0x0269, 0x0196, 0x01c0, 0x03b9, 0x0399, 0x0456, 0x0406, 0x04cf, 0x04c0, 0x2c93, 0x2c92, 0x13c6, 0xab96, 0xa4f2, 0x16c1, 0x10309, 0xa647,
        0x2d4f, 0x05d5, 0x05df, 0x0627, 0x2223, 0x23d0, 0x2502, 0x4e28, 0x3163, 0x2113, 0xff5c,
      ];
      for (const a of likeA) expect([a.toString(16), displayName(`${cp(a)}I`)]).toEqual([a.toString(16), REFUSED]);
      for (const i of likeI) expect([i.toString(16), displayName(`A${cp(i)}`)]).toEqual([i.toString(16), REFUSED]);
      // Both at once, and both in their lower-case forms.
      expect(displayName(cp(0xab7a, 0xab96))).toBe(REFUSED);
      expect(displayName(cp(0x102a0, 0x10309))).toBe(REFUSED);
    });

    it('drops combining marks before it compares, whether they compose with the letter or not', () => {
      for (const spoof of ['ÄÏ', 'ÄÏ', 'A⃝I', 'Á̧I', 'А́Ї']) expect([spoof, displayName(spoof)]).toEqual([spoof, REFUSED]);
    });

    it('refuses a name whose first word is AI, whatever follows the word', () => {
      const spoofs = ['AI (bot)', 'AI-assistant', 'AI bot', 'AI2', 'AI_', 'AI:', 'AIアシスタント', 'AI担当', '(AI) helper', '2AI', '- A.I. -', 'A.I. Smith', 'Al Smith', 'A1 team', 'ai　bot', 'A-I-bot', 'AIก'];
      for (const spoof of spoofs) expect([spoof, displayName(spoof)]).toEqual([spoof, REFUSED]);
    });

    it('leaves a name alone in which the letters merely begin, or belong to, another word', () => {
      const names = ['Aiko', 'aiko', 'Aidan', 'AIDAN', 'Ali', 'Alice', 'Alu', 'A. Ivanov', 'A-lex', 'Mai', 'KAI', 'Kai', 'xAI', 'B AI', 'Dr. AI', '田中 AI', 'A', 'I', '1', 'aä', 'Aïko', 'Аіко'];
      for (const name of names) expect([name, displayName(name)]).toEqual([name, name]);
    });

    it('keeps the name it shows untouched by the folding (only the comparison is folded)', () => {
      expect(displayName('Åsa Ａｎｎ')).toBe('Åsa Ａｎｎ');
      expect(displayName('AI（参加者）')).toBe(REFUSED);
    });
  });

  describe('look-alikes of the reserved name (second audit, N7)', () => {
    const cp = (...points: number[]): string => String.fromCodePoint(...points);
    const A = ['A', 'a', cp(0xff21), cp(0xff41), cp(0x0410), cp(0x0430), cp(0x0391), cp(0x03b1)];
    const I = ['I', 'i', 'l', 'L', '1', '|', cp(0xff29), cp(0xff49), cp(0x0406), cp(0x0456), cp(0x0399), cp(0x03b9), cp(0x2160), cp(0x2170), cp(0xff11), cp(0xff5c)];

    it('rewrites every pairing of a letter that reads as A with one that reads as I', () => {
      for (const a of A) {
        for (const i of I) expect([a + i, displayName(a + i)]).toEqual([a + i, 'AI（参加者）']);
      }
    });

    it('is not fooled by invisible characters, punctuation, spaces or combining marks in between', () => {
      const between = [cp(0x200b), cp(0x3164), cp(0x115f), cp(0xfffc), cp(0x00ad), '.', '-', '_', ' ', cp(0x3000), cp(0x0301), cp(0x00b7)];
      for (const x of between) {
        expect([x, displayName(`A${x}I`)]).toEqual([x, 'AI（参加者）']);
        expect(displayName(`${x}A${x}I${x}`)).toBe('AI（参加者）');
      }
      expect(displayName('A.I.')).toBe('AI（参加者）');
      expect(displayName('[AI]')).toBe('AI（参加者）');
      // Accented letters decompose to the plain letter and a mark.
      expect(displayName(cp(0x00c1, 0x00cd))).toBe('AI（参加者）');
    });

    it('removes the invisible characters of card texts from every name', () => {
      expect(displayName(`An${cp(0x3164)}n${cp(0x115f)}${cp(0x1160)}${cp(0xfffc)}${cp(0xffa0)}`)).toBe('Ann');
      expect(displayName(cp(0x3164))).toBe('');
    });

    it('leaves alone what merely resembles one of the two letters', () => {
      for (const name of [`A${cp(0x0418)}`, `${cp(0x0414)}I`, `A${cp(0x4e00)}`, `${cp(0x3042)}I`, 'A!', '|A', '1l', 'll']) {
        expect(displayName(name)).toBe(name);
      }
    });
  });
});

describe('parseClientMessage', () => {
  const auth = { type: 'auth', meetingId: 'm-1', key: 'k', name: 'Ann' };
  const presence = { type: 'presence', cursor: { x: 1, y: 2 }, selection: 'i1' };
  // (Card ids are `i<n>`, n without leading zero and at most 9 digits: second audit, N10d.)
  const parse = (value: unknown): unknown => parseClientMessage(JSON.stringify(value));

  it('accepts an auth message and cleans the name', () => {
    expect(parse(auth)).toEqual(auth);
    expect(parse({ ...auth, name: ' ａｉ ' })).toEqual({ ...auth, name: 'AI（参加者）' });
    expect(parse({ ...auth, name: '' })).toEqual({ ...auth, name: '' });
    expect(parse({ ...auth, meetingId: 'A_b-9'.padEnd(64, 'x') })).toMatchObject({ type: 'auth' });
  });

  it('accepts the keepalive ping, which carries nothing', () => {
    expect(parseClientMessage('{"type":"ping"}')).toStrictEqual({ type: 'ping' });
    expect(parse({ type: 'ping', meetingId: 'm-1', key: 'k', cursor: null, selection: '' })).toStrictEqual({ type: 'ping' });
    expect(parse({ type: 'pings' })).toEqual({ type: 'malformed' });
    expect(parse({ type: 'ping', pad: 'x'.repeat(1100) })).toEqual({ type: 'too_large' });
  });

  it('carries no unknown property over', () => {
    expect(parse({ ...auth, admin: true, cursor: null })).toStrictEqual(auth);
    expect(parse({ ...presence, name: 'AI', peer: 'p', gone: true })).toStrictEqual(presence);
  });

  it.each([
    ['no meeting id', { ...auth, meetingId: undefined }],
    ['an empty meeting id', { ...auth, meetingId: '' }],
    ['a meeting id of 65 characters', { ...auth, meetingId: 'x'.repeat(65) }],
    ['a meeting id with a slash', { ...auth, meetingId: 'a/b' }],
    ['a meeting id with a newline', { ...auth, meetingId: 'ab\n' }],
    ['a meeting id that is not a string', { ...auth, meetingId: ['m-1'] }],
    ['no key', { ...auth, key: undefined }],
    ['an empty key', { ...auth, key: '' }],
    ['a key that is not a string', { ...auth, key: 7 }],
    ['no name', { ...auth, name: undefined }],
    ['a name that is not a string', { ...auth, name: { toString: 'x' } }],
  ])('calls an auth message with %s malformed', (_name, message) => {
    expect(parse(message)).toEqual({ type: 'malformed' });
  });

  it('accepts presence with a cursor, without one, with and without a selection', () => {
    expect(parse(presence)).toEqual(presence);
    expect(parse({ ...presence, cursor: null })).toEqual({ ...presence, cursor: null });
    expect(parse({ ...presence, selection: '' })).toEqual({ ...presence, selection: '' });
    expect(parse({ ...presence, cursor: { x: -100000, y: 100000, z: 5 } })).toStrictEqual({ ...presence, cursor: { x: -100000, y: 100000 } });
    expect(parse({ ...presence, cursor: { x: 0.25, y: -0 } })).toMatchObject({ cursor: { x: 0.25 } });
  });

  it.each([
    ['x beyond the canvas', { ...presence, cursor: { x: 100001, y: 0 } }],
    ['x beyond the canvas on the left', { ...presence, cursor: { x: -100000.01, y: 0 } }],
    ['y beyond the canvas', { ...presence, cursor: { x: 0, y: -100001 } }],
    ['a string coordinate', { ...presence, cursor: { x: '1', y: 2 } }],
    ['a missing coordinate', { ...presence, cursor: { y: 2 } }],
    ['a null coordinate', { ...presence, cursor: { x: 1, y: null } }],
    ['an array cursor', { ...presence, cursor: [1, 2] }],
    ['a numeric cursor', { ...presence, cursor: 5 }],
    ['a string cursor', { ...presence, cursor: 'x' }],
    ['no cursor', { ...presence, cursor: undefined }],
    ['no selection', { ...presence, selection: undefined }],
    ['a selection that is not a string', { ...presence, selection: 1 }],
    ['a selection that is not an id', { ...presence, selection: 'i 1' }],
    ['a selection of 41 characters', { ...presence, selection: 'x'.repeat(41) }],
  ])('calls presence with %s malformed', (_name, message) => {
    expect(parse(message)).toEqual({ type: 'malformed' });
  });

  it('calls presence with infinite coordinates malformed', () => {
    expect(parseClientMessage('{"type":"presence","cursor":{"x":1e999,"y":0},"selection":""}')).toEqual({ type: 'malformed' });
    expect(parseClientMessage('{"type":"presence","cursor":{"x":0,"y":-1e999},"selection":""}')).toEqual({ type: 'malformed' });
  });

  it('limits presence to 512 bytes', () => {
    const sized = (bytes: number): string => {
      const frame = JSON.stringify({ ...presence, pad: 'x'.repeat(bytes - Buffer.byteLength(JSON.stringify({ ...presence, pad: '' }))) });
      expect(Buffer.byteLength(frame)).toBe(bytes);
      return frame;
    };
    expect(parseClientMessage(sized(512))).toEqual(presence);
    expect(parseClientMessage(sized(513))).toEqual({ type: 'malformed' });
    expect(parseClientMessage(JSON.stringify({ ...presence, pad: 'あ'.repeat(150) }))).toEqual({ type: 'malformed' });
  });

  it('limits any frame to 1024 bytes, measured in bytes', () => {
    const sized = (bytes: number): string => {
      const frame = JSON.stringify({ ...auth, name: 'x'.repeat(bytes - Buffer.byteLength(JSON.stringify({ ...auth, name: '' }))) });
      expect(Buffer.byteLength(frame)).toBe(bytes);
      return frame;
    };
    expect(parseClientMessage(sized(1024))).toMatchObject({ type: 'auth' });
    expect(parseClientMessage(sized(1025))).toEqual({ type: 'too_large' });
    expect(parseClientMessage(JSON.stringify({ ...auth, name: 'あ'.repeat(330) }))).toEqual({ type: 'too_large' });
    expect(parseClientMessage('x'.repeat(5000))).toEqual({ type: 'too_large' });
  });

  it('calls what is not a string too large: there is nothing to parse', () => {
    for (const value of [undefined, null, 5, auth, Buffer.from(JSON.stringify(auth))]) {
      expect(parseClientMessage(value)).toEqual({ type: 'too_large' });
    }
  });

  it.each(['', '{', 'null', 'true', '5', '"auth"', '[]', '[{"type":"auth"}]', '{}', '{"type":"patch"}', '{"type":"auth_ok","peer":"x"}', '{"type":["auth"]}'])(
    'calls %j malformed',
    (raw) => {
      expect(parseClientMessage(raw)).toEqual({ type: 'malformed' });
    },
  );

  it('calls a frame of another type malformed even when it carries the fields of a known one', () => {
    expect(parse({ ...presence, type: 'patch' })).toEqual({ type: 'malformed' });
    expect(parse({ ...presence, type: undefined })).toEqual({ type: 'malformed' });
    expect(parse({ ...auth, type: 'presence' })).toEqual({ type: 'malformed' });
    expect(parse({ ...presence, ...auth })).toEqual(auth);
  });

  it('does not read fields from the prototype', () => {
    expect(parseClientMessage('{"type":"auth","__proto__":{"meetingId":"m-1","key":"k","name":"x"}}')).toEqual({ type: 'malformed' });
  });
});

describe('RelayLimiter', () => {
  it('allows one relay per interval and connection', () => {
    const limiter = new RelayLimiter(200, 100);
    expect(limiter.allow('a', 1000)).toBe(true);
    expect(limiter.allow('a', 1000)).toBe(false);
    expect(limiter.allow('a', 1199)).toBe(false);
    expect(limiter.allow('b', 1199)).toBe(true);
    expect(limiter.allow('a', 1200)).toBe(true);
    expect(limiter.allow('a', 1399)).toBe(false);
    expect(limiter.allow('a', 1400)).toBe(true);
  });

  it('measures from the last relay it allowed, not from the last attempt', () => {
    const limiter = new RelayLimiter(200, 100);
    limiter.allow('a', 0);
    for (let t = 10; t < 200; t += 10) expect(limiter.allow('a', t)).toBe(false);
    expect(limiter.allow('a', 200)).toBe(true);
  });

  it('remembers `capacity` connections, then starts over rather than grow', () => {
    const limiter = new RelayLimiter(200, 2);
    expect(limiter.allow('a', 0)).toBe(true);
    expect(limiter.allow('b', 0)).toBe(true);
    // Both are remembered, and a known connection never triggers the reset.
    expect(limiter.allow('a', 1)).toBe(false);
    expect(limiter.allow('b', 1)).toBe(false);
    // A third one does not fit: everything is forgotten, the newcomer is remembered.
    expect(limiter.allow('c', 2)).toBe(true);
    expect(limiter.allow('c', 3)).toBe(false);
    expect(limiter.allow('a', 3)).toBe(true);
    // Now c and a are remembered: b is the one that does not fit.
    expect(limiter.allow('c', 4)).toBe(false);
    expect(limiter.allow('a', 4)).toBe(false);
    expect(limiter.allow('b', 4)).toBe(true);
    expect(limiter.allow('a', 5)).toBe(true);
  });
});
