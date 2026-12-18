import { lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NOTION_VERSION } from '../adapters/notion-http.js';
import { parseArgs, runOAuth, SymlinkRefusedError, USAGE, writeTokenFile, type CallbackHandler, type CallbackResponse, type TokenRequestInit } from './notion-oauth.js';

const CLIENT_ID = 'client-id-1234';
const CLIENT_SECRET = 'ZZ-CLIENT-SECRET-ZZ';
const CODE = 'QQ-AUTH-CODE-QQ';
const ACCESS = 'XX-ACCESS-TOKEN-XX';
const REFRESH = 'YY-REFRESH-TOKEN-YY';
const REDIRECT = 'http://localhost:8787/oauth/notion/callback';

interface Timer {
  ms: number;
  callback: () => void;
  cancelled: boolean;
}

interface WorldOptions {
  argv?: string[];
  env?: { NOTION_CLIENT_ID?: string; NOTION_CLIENT_SECRET?: string };
  /** What the token endpoint answers. */
  token?: { status?: number; body?: unknown; invalidJson?: boolean; networkError?: boolean; hang?: boolean };
  writeError?: unknown;
  listenError?: unknown;
}

function world(opts: WorldOptions = {}) {
  const lines: string[] = [];
  const timers: Timer[] = [];
  const fetches: { url: string; init: TokenRequestInit }[] = [];
  const writes: { path: string; token: string }[] = [];
  const listens: { port: number; host: string }[] = [];
  const randomSizes: number[] = [];
  let handler: CallbackHandler | undefined;
  let closed = 0;
  let listening!: () => void;
  const ready = new Promise<void>((resolve) => {
    listening = resolve;
  });
  const done = runOAuth({
    argv: opts.argv ?? [],
    env: opts.env ?? { NOTION_CLIENT_ID: CLIENT_ID, NOTION_CLIENT_SECRET: CLIENT_SECRET },
    fetch: async (url, init) => {
      fetches.push({ url, init });
      const t = opts.token ?? {};
      if (t.networkError) throw new Error(`network down ${CLIENT_SECRET} ${CODE}`);
      if (t.hang) {
        await new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
      }
      const status = t.status ?? 200;
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => {
          if (t.invalidJson) throw new SyntaxError(`bad json ${ACCESS}`);
          return 'body' in t ? t.body : { access_token: ACCESS, token_type: 'bearer', workspace_name: '試験ワークスペース' };
        },
      };
    },
    after: (ms, callback) => {
      const timer: Timer = { ms, callback, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    randomBytes: (size) => {
      randomSizes.push(size);
      return Uint8Array.from({ length: size }, (_, i) => (i * 7 + 250) % 256);
    },
    writeToken: (path, token) => {
      if (opts.writeError !== undefined) throw opts.writeError;
      writes.push({ path, token });
    },
    listen: async (h, port, host) => {
      listens.push({ port, host });
      if (opts.listenError !== undefined) throw opts.listenError;
      handler = h;
      queueMicrotask(listening);
      return {
        close: async () => {
          closed++;
        },
      };
    },
    print: (line) => lines.push(line),
  });
  const authorizeUrl = (): URL => new URL(lines.find((l) => l.includes('https://api.notion.com/v1/oauth/authorize'))!.trim());
  const state = (): string => authorizeUrl().searchParams.get('state')!;
  const get = (target: string, method: string | null = 'GET'): Promise<CallbackResponse> => handler!({ method: method ?? undefined, url: target });
  const callback = (params: Record<string, string>): Promise<CallbackResponse> => get(`/oauth/notion/callback?${new URLSearchParams(params).toString()}`);
  const fire = (timer: Timer): void => {
    if (!timer.cancelled) timer.callback();
  };
  return { lines, timers, fetches, writes, listens, randomSizes, done, ready, authorizeUrl, state, get, callback, fire, closed: () => closed, text: () => lines.join('\n') };
}

const SECRETS = [CLIENT_SECRET, CODE, ACCESS, REFRESH, Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')];

function expectNoSecrets(text: string, more: string[] = []): void {
  for (const secret of [...SECRETS, ...more]) expect(text).not.toContain(secret);
}

describe('parseArgs', () => {
  it('has the defaults', () => {
    expect(parseArgs([])).toEqual({ port: 8787, out: '.notion-token', timeoutMinutes: 10 });
  });

  it('reads every flag', () => {
    expect(parseArgs(['--port', '9000', '--out', 'x/token', '--timeout-minutes', '2.5'])).toEqual({ port: 9000, out: 'x/token', timeoutMinutes: 2.5 });
    expect(parseArgs(['--port', '1'])).toMatchObject({ port: 1 });
    expect(parseArgs(['--port', '65535'])).toMatchObject({ port: 65535 });
  });

  it.each([
    [['--port', '0'], '--port には 1〜65535 の整数が必要です。'],
    [['--port', '65536'], '--port には 1〜65535 の整数が必要です。'],
    [['--port', '80.5'], '--port には 1〜65535 の整数が必要です。'],
    [['--port', 'abc'], '--port には 1〜65535 の整数が必要です。'],
    [['--port'], '--port には 1〜65535 の整数が必要です。'],
    [['--out'], '--out にはファイル名が必要です。'],
    [['--out', ''], '--out にはファイル名が必要です。'],
    [['--timeout-minutes', '0'], '--timeout-minutes には 0 より大きい数が必要です。'],
    [['--timeout-minutes', '-1'], '--timeout-minutes には 0 より大きい数が必要です。'],
    [['--timeout-minutes', 'Infinity'], '--timeout-minutes には 0 より大きい数が必要です。'],
    [['--timeout-minutes', 'x'], '--timeout-minutes には 0 より大きい数が必要です。'],
    [['--verbose', '1'], '知らない引数です: --verbose'],
  ])('rejects %j', (argv, message) => {
    expect(parseArgs(argv)).toBe(`${message}\n${USAGE}`);
  });

  it('names the flags in the usage', () => {
    expect(USAGE).toBe('使い方: npm run notion:oauth -- [--port ポート（既定 8787）] [--out ファイル（既定 .notion-token）] [--timeout-minutes 分（既定 10）]');
  });
});

describe('runOAuth', () => {
  it.each([
    [{}],
    [{ NOTION_CLIENT_ID: CLIENT_ID }],
    [{ NOTION_CLIENT_SECRET: CLIENT_SECRET }],
    [{ NOTION_CLIENT_ID: '', NOTION_CLIENT_SECRET: CLIENT_SECRET }],
    [{ NOTION_CLIENT_ID: CLIENT_ID, NOTION_CLIENT_SECRET: '' }],
  ])('stops with exit code 2 when the environment is %j', async (env) => {
    const w = world({ env });
    expect(await w.done).toEqual({ exitCode: 2 });
    expect(w.lines).toEqual(['NOTION_CLIENT_ID と NOTION_CLIENT_SECRET が必要です。Notion のコネクト（OAuth）の設定画面にあるクライアント ID とクライアントシークレットを、それぞれ環境変数に入れて実行してください。']);
    expectNoSecrets(w.text());
    expect(w.listens).toEqual([]);
    expect(w.timers).toEqual([]);
  });

  it('stops with exit code 2 and the usage on a bad argument', async () => {
    const w = world({ argv: ['--port', '0'] });
    expect(await w.done).toEqual({ exitCode: 2 });
    expect(w.lines).toEqual([`--port には 1〜65535 の整数が必要です。\n${USAGE}`]);
    expect(w.listens).toEqual([]);
  });

  it('listens on the loopback interface only and prints the redirect URI and the authorization URL', async () => {
    const w = world();
    await w.ready;
    expect(w.listens).toEqual([{ port: 8787, host: '127.0.0.1' }]);
    const url = w.authorizeUrl();
    expect(url.origin + url.pathname).toBe('https://api.notion.com/v1/oauth/authorize');
    expect([...url.searchParams.entries()]).toEqual([
      ['client_id', CLIENT_ID],
      ['response_type', 'code'],
      ['owner', 'user'],
      ['redirect_uri', REDIRECT],
      ['state', w.state()],
    ]);
    expect(w.randomSizes).toEqual([32]);
    expect(w.state()).toBe(Buffer.from(Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 250) % 256)).toString('base64url'));
    expect(w.state()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(w.lines).toEqual([
      `リダイレクト URI（Notion に登録したものと 1 文字も違わないことを確かめてください）: ${REDIRECT}`,
      '次の URL をブラウザで開いてください:',
      `  ${url.href}`,
      'Notion のページ選択画面では、テスト用のページ 1 つだけを選んでください（ほかのページや親ページは選ばないでください）。',
      '10 分間、Notion からの戻りを待ちます（Ctrl-C で中止）。',
    ]);
    expectNoSecrets(w.text());
    expect(w.timers.map((t) => t.ms)).toEqual([600_000]);
    expect(w.closed()).toBe(0);
  });

  it('exchanges the code, writes only the access token and exits 0', async () => {
    const w = world();
    await w.ready;
    const state = w.state();
    const before = w.lines.length;
    const response = await w.callback({ code: CODE, state });
    expect(await w.done).toEqual({ exitCode: 0 });

    expect(w.fetches).toHaveLength(1);
    const { url, init } = w.fetches[0]!;
    expect(url).toBe('https://api.notion.com/v1/oauth/token');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect(init.headers).toEqual({
      Authorization: `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`,
      'Content-Type': 'application/json',
      'Notion-Version': NOTION_VERSION,
    });
    expect(JSON.parse(init.body)).toEqual({ grant_type: 'authorization_code', code: CODE, redirect_uri: REDIRECT });
    expect(JSON.parse(init.body).redirect_uri).toBe(w.authorizeUrl().searchParams.get('redirect_uri'));
    expect(init.signal.aborted).toBe(false);

    expect(w.writes).toEqual([{ path: '.notion-token', token: ACCESS }]);
    expect(w.lines.slice(before)).toEqual([
      'アクセストークンを .notion-token に保存しました（所有者だけが読めるモード 600）。',
      'ワークスペース: 試験ワークスペース',
      'リフレッシュトークン: 返されませんでした。',
      '次に実行するコマンド:',
      '  export NOTION_TOKEN="$(cat .notion-token)"',
      '  export NOTION_ONLY_PAGE=<テストページの ID（ページ URL の末尾の 32 桁）>   # 必ず設定してください',
    ]);
    expectNoSecrets(w.lines.slice(before).join('\n'), [state]);
    expectNoSecrets(w.text());

    expect(response.status).toBe(200);
    expect(response.headers).toEqual({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      Connection: 'close',
    });
    expect(response.body).toBe('<!doctype html><html lang="ja"><meta charset="utf-8"><title>meet-up</title><p>完了しました。このタブは閉じて構いません</p></html>');
    expectNoSecrets(response.body, [state]);
    expect(w.closed()).toBe(1);
    // The waiting timer and the request deadline are both cancelled.
    expect(w.timers.map((t) => [t.ms, t.cancelled])).toEqual([
      [600_000, true],
      [30_000, true],
    ]);
  });

  it('uses --port, --out and --timeout-minutes', async () => {
    const w = world({ argv: ['--port', '9123', '--out', 'tmp/tok', '--timeout-minutes', '3'] });
    await w.ready;
    expect(w.listens).toEqual([{ port: 9123, host: '127.0.0.1' }]);
    expect(w.timers.map((t) => t.ms)).toEqual([180_000]);
    expect(w.lines[0]).toContain(': http://localhost:9123/oauth/notion/callback');
    expect(w.lines[4]).toBe('3 分間、Notion からの戻りを待ちます（Ctrl-C で中止）。');
    expect(w.authorizeUrl().searchParams.get('redirect_uri')).toBe('http://localhost:9123/oauth/notion/callback');
    await w.callback({ code: CODE, state: w.state() });
    expect(await w.done).toEqual({ exitCode: 0 });
    expect(JSON.parse(w.fetches[0]!.init.body).redirect_uri).toBe('http://localhost:9123/oauth/notion/callback');
    expect(w.writes).toEqual([{ path: 'tmp/tok', token: ACCESS }]);
    expect(w.text()).toContain('アクセストークンを tmp/tok に保存しました');
    expect(w.text()).toContain('  export NOTION_TOKEN="$(cat tmp/tok)"');
  });

  it('answers 404 to everything that is not the callback with the right state, and keeps waiting', async () => {
    const w = world();
    await w.ready;
    const state = w.state();
    const before = w.lines.length;
    const good = new URLSearchParams({ code: CODE, state }).toString();
    const responses = [
      await w.get('/'),
      await w.get('/favicon.ico'),
      await w.get(`/oauth/notion/callback/?${good}`),
      await w.get(`/other?${good}`),
      await w.get(`/oauth/notion/callback?${good}`, 'POST'),
      await w.get(`/oauth/notion/callback?${good}`, 'HEAD'),
      await w.get('/oauth/notion/callback'),
      await w.callback({ code: CODE }),
      await w.callback({ code: CODE, state: '' }),
      await w.callback({ code: CODE, state: `${state}x` }),
      await w.callback({ code: CODE, state: state.slice(1) }),
      await w.callback({ code: CODE, state: state.toLowerCase() }),
      await w.callback({ error: 'access_denied', state: 'wrong' }),
      await w.get('http://[bad'),
      await w.get(`/oauth/notion/callback?${good}`, null),
    ];
    for (const response of responses) {
      expect(response.status).toBe(404);
      expect(response.body).toBe('<!doctype html><html lang="ja"><meta charset="utf-8"><title>meet-up</title><p>Not Found</p></html>');
      expect(response.headers['Cache-Control']).toBe('no-store');
      expect(response.headers['Referrer-Policy']).toBe('no-referrer');
    }
    expect(w.fetches).toEqual([]);
    expect(w.lines.length).toBe(before);
    expect(w.timers[0]!.cancelled).toBe(false);
    expect(w.closed()).toBe(0);

    // The state is still good after all of that.
    expect((await w.callback({ code: CODE, state })).status).toBe(200);
    expect(await w.done).toEqual({ exitCode: 0 });
  });

  it('accepts the state once: a second callback is a 404 and exchanges nothing', async () => {
    const w = world();
    await w.ready;
    const state = w.state();
    const first = w.callback({ code: CODE, state });
    const concurrent = await w.callback({ code: CODE, state });
    expect(concurrent.status).toBe(404);
    expect((await first).status).toBe(200);
    expect(await w.done).toEqual({ exitCode: 0 });
    const again = await w.callback({ code: CODE, state });
    expect(again.status).toBe(404);
    expect(w.fetches).toHaveLength(1);
    expect(w.writes).toHaveLength(1);
  });

  it('reports an error from Notion by its code only and exits 1', async () => {
    const w = world();
    await w.ready;
    const state = w.state();
    const before = w.lines.length;
    const response = await w.callback({ error: 'access_denied', state, code: CODE });
    expect(await w.done).toEqual({ exitCode: 1 });
    expect(w.lines.slice(before)).toEqual(['Notion が認可を返しませんでした（access_denied）。']);
    expect(response.status).toBe(400);
    expect(response.body).toBe('<!doctype html><html lang="ja"><meta charset="utf-8"><title>meet-up</title><p>失敗しました。ターミナルの表示を確認してください。このタブは閉じて構いません。</p></html>');
    expect(response.headers['Cache-Control']).toBe('no-store');
    expect(w.fetches).toEqual([]);
    expect(w.writes).toEqual([]);
    expect(w.timers[0]!.cancelled).toBe(true);
    expect(w.closed()).toBe(1);
    expect((await w.callback({ code: CODE, state })).status).toBe(404);
    expect(w.fetches).toEqual([]);
  });

  it.each([['Access Denied <script>'], [''], ['x'.repeat(65)], ['access_denied\nmore'], ['9']])('does not repeat an error parameter that is not an error code (%j)', async (error) => {
    const w = world();
    await w.ready;
    const before = w.lines.length;
    await w.callback({ error, state: w.state() });
    expect(await w.done).toEqual({ exitCode: 1 });
    expect(w.lines.slice(before)).toEqual(['Notion が認可を返しませんでした（不明）。']);
  });

  it('shows an error code of 64 characters', async () => {
    const w = world();
    await w.ready;
    await w.callback({ error: 'e'.repeat(64), state: w.state() });
    expect(await w.done).toEqual({ exitCode: 1 });
    expect(w.lines.at(-1)).toBe(`Notion が認可を返しませんでした（${'e'.repeat(64)}）。`);
  });

  it.each([[{}], [{ code: '' }]])('exits 1 when the callback has the state but no code (%j)', async (params) => {
    const w = world();
    await w.ready;
    const before = w.lines.length;
    const response = await w.callback({ ...params, state: w.state() });
    expect(await w.done).toEqual({ exitCode: 1 });
    expect(w.lines.slice(before)).toEqual(['Notion からの戻りに認可コードがありませんでした。']);
    expect(response.status).toBe(400);
    expect(w.fetches).toEqual([]);
  });

  it('reports a token endpoint failure by status and error code only', async () => {
    const w = world({ token: { status: 401, body: { error: 'invalid_client', error_description: `secret ${CLIENT_SECRET} code ${CODE}`, access_token: ACCESS } } });
    await w.ready;
    const state = w.state();
    const before = w.lines.length;
    const response = await w.callback({ code: CODE, state });
    expect(await w.done).toEqual({ exitCode: 1 });
    expect(w.lines.slice(before)).toEqual(['トークンを取得できませんでした（HTTP 401、エラー invalid_client）。']);
    expectNoSecrets(w.text());
    expect(response.status).toBe(502);
    expect(response.body).toContain('失敗しました。');
    expectNoSecrets(response.body, [state]);
    expect(w.writes).toEqual([]);
    expect(w.timers[1]!.cancelled).toBe(true);
    expect(w.closed()).toBe(1);
  });

  it.each([
    [{ status: 500, invalidJson: true }, 'HTTP 500、エラー 不明'],
    [{ status: 400, body: null }, 'HTTP 400、エラー 不明'],
    [{ status: 400, body: { error: `Bad ${CODE}` } }, 'HTTP 400、エラー 不明'],
    [{ status: 400, body: { error: 42 } }, 'HTTP 400、エラー 不明'],
    [{ status: 400, body: `text ${CODE}` }, 'HTTP 400、エラー 不明'],
  ])('reports an unreadable failure body as unknown (%j)', async (token, shown) => {
    const w = world({ token });
    await w.ready;
    await w.callback({ code: CODE, state: w.state() });
    expect(await w.done).toEqual({ exitCode: 1 });
    expect(w.lines.at(-1)).toBe(`トークンを取得できませんでした（${shown}）。`);
    expectNoSecrets(w.text());
  });

  it.each([[{ body: {} }], [{ body: { access_token: '' } }], [{ body: { access_token: 7 } }], [{ invalidJson: true }], [{ body: null }]])('exits 1 when a 200 answer has no access token (%j)', async (token) => {
    const w = world({ token });
    await w.ready;
    const response = await w.callback({ code: CODE, state: w.state() });
    expect(await w.done).toEqual({ exitCode: 1 });
    expect(w.lines.at(-1)).toBe('トークンを取得できませんでした（応答にアクセストークンがありません）。');
    expect(response.status).toBe(502);
    expect(w.writes).toEqual([]);
    expectNoSecrets(w.text());
  });

  it('reports a network error without its message', async () => {
    const w = world({ token: { networkError: true } });
    await w.ready;
    const response = await w.callback({ code: CODE, state: w.state() });
    expect(await w.done).toEqual({ exitCode: 1 });
    expect(w.lines.at(-1)).toBe('トークンを取得できませんでした（通信エラー、または 30 秒以内に応答がありませんでした）。');
    expect(response.status).toBe(502);
    expect(w.timers[1]!.cancelled).toBe(true);
    expectNoSecrets(w.text());
  });

  it('gives up on a token request that does not answer within 30 seconds', async () => {
    const w = world({ token: { hang: true } });
    await w.ready;
    const pending = w.callback({ code: CODE, state: w.state() });
    await Promise.resolve();
    expect(w.fetches).toHaveLength(1);
    expect(w.timers.map((t) => t.ms)).toEqual([600_000, 30_000]);
    expect(w.fetches[0]!.init.signal.aborted).toBe(false);
    w.fire(w.timers[1]!);
    expect(w.fetches[0]!.init.signal.aborted).toBe(true);
    expect((await pending).status).toBe(502);
    expect(await w.done).toEqual({ exitCode: 1 });
    expect(w.lines.at(-1)).toBe('トークンを取得できませんでした（通信エラー、または 30 秒以内に応答がありませんでした）。');
  });

  it.each([
    [Object.assign(new Error(`cannot write ${ACCESS}`), { code: 'EACCES' }), 'EACCES'],
    [new SymlinkRefusedError(), 'ESYMLINK'],
    [new Error('plain'), 'Error'],
    [Object.assign(new Error('odd'), { code: 13 }), 'Error'],
    [null, 'Error'],
  ])('exits 1 without the token when the file cannot be written (%#)', async (writeError, shown) => {
    const w = world({ writeError });
    await w.ready;
    const before = w.lines.length;
    const response = await w.callback({ code: CODE, state: w.state() });
    expect(await w.done).toEqual({ exitCode: 1 });
    expect(w.lines.slice(before)).toEqual([`アクセストークンを .notion-token に書き込めませんでした（${shown}）。シンボリックリンクには書き込みません。`]);
    expect(response.status).toBe(500);
    expect(response.body).toContain('失敗しました。');
    expectNoSecrets(w.text());
  });

  it('says that a refresh token came back, and for how long the access token lasts, without showing it', async () => {
    const w = world({ token: { body: { access_token: ACCESS, refresh_token: REFRESH, expires_in: 3600, workspace_name: 'W' } } });
    await w.ready;
    const response = await w.callback({ code: CODE, state: w.state() });
    expect(await w.done).toEqual({ exitCode: 0 });
    expect(w.lines).toContain('リフレッシュトークン: 返されました（保存していません）。今夜のアクセストークンは期限切れになる可能性があります（有効期間 3600 秒）。切れたらこのコマンドをもう一度実行してください。');
    expect(w.writes).toEqual([{ path: '.notion-token', token: ACCESS }]);
    expectNoSecrets(w.text());
    expectNoSecrets(response.body);
  });

  it.each([[{}], [{ expires_in: '3600' }]])('says so when the lifetime is not in the answer (%j)', async (extra) => {
    const w = world({ token: { body: { access_token: ACCESS, refresh_token: REFRESH, ...extra } } });
    await w.ready;
    await w.callback({ code: CODE, state: w.state() });
    expect(await w.done).toEqual({ exitCode: 0 });
    expect(w.lines).toContain('リフレッシュトークン: 返されました（保存していません）。今夜のアクセストークンは期限切れになる可能性があります（有効期間は応答にありません）。切れたらこのコマンドをもう一度実行してください。');
    expect(w.lines).toContain('ワークスペース: （名前なし）');
  });

  it('treats a null refresh token as none, and a null workspace name as no name', async () => {
    const w = world({ token: { body: { access_token: ACCESS, refresh_token: null, workspace_name: null } } });
    await w.ready;
    await w.callback({ code: CODE, state: w.state() });
    expect(await w.done).toEqual({ exitCode: 0 });
    expect(w.lines).toContain('リフレッシュトークン: 返されませんでした。');
    expect(w.lines).toContain('ワークスペース: （名前なし）');
  });

  it('removes control characters from the workspace name', async () => {
    const w = world({ token: { body: { access_token: ACCESS, workspace_name: '\u0000A\u001b[31mB\u001fC\u007fD\u0080E\u009fF G\u00a0' } } });
    await w.ready;
    await w.callback({ code: CODE, state: w.state() });
    expect(await w.done).toEqual({ exitCode: 0 });
    expect(w.lines).toContain('ワークスペース: A[31mBCDEF G\u00a0');
  });

  it('exits 1 after the timeout and answers 404 from then on', async () => {
    const w = world({ argv: ['--timeout-minutes', '2'] });
    await w.ready;
    const state = w.state();
    const before = w.lines.length;
    w.fire(w.timers[0]!);
    expect(await w.done).toEqual({ exitCode: 1 });
    expect(w.lines.slice(before)).toEqual(['2 分以内に Notion から戻ってこなかったため終了します。もう一度実行してください。']);
    expect(w.closed()).toBe(1);
    expect((await w.callback({ code: CODE, state })).status).toBe(404);
    expect(w.fetches).toEqual([]);
    expect(w.writes).toEqual([]);
  });

  it.each([
    [Object.assign(new Error(`in use ${CLIENT_SECRET}`), { code: 'EADDRINUSE' }), 'EADDRINUSE'],
    [new Error('plain'), 'Error'],
  ])('exits 1 when it cannot listen (%#)', async (listenError, shown) => {
    const w = world({ listenError, argv: ['--port', '9001'] });
    expect(await w.done).toEqual({ exitCode: 1 });
    expect(w.lines).toEqual([`127.0.0.1:9001 で待ち受けを開始できませんでした（${shown}）。--port で別のポートを指定する場合は、Notion に登録したリダイレクト URI も同じポートにしてください。`]);
    expect(w.timers.map((t) => t.cancelled)).toEqual([true]);
    expectNoSecrets(w.text());
  });
});

describe('writeTokenFile', () => {
  const dirs: string[] = [];
  const dir = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'notion-oauth-'));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const mode = (path: string): number => lstatSync(path).mode & 0o777;

  it('creates the file with only the token, readable by the owner alone', () => {
    const path = join(dir(), 'token');
    writeTokenFile(path, ACCESS);
    expect(readFileSync(path, 'utf8')).toBe(ACCESS);
    expect(mode(path)).toBe(0o600);
  });

  it('replaces an existing file and does not keep its wider mode', () => {
    const path = join(dir(), 'token');
    writeFileSync(path, 'an older and much longer content than the token', { mode: 0o644 });
    expect(mode(path)).toBe(0o644);
    writeTokenFile(path, ACCESS);
    expect(readFileSync(path, 'utf8')).toBe(ACCESS);
    expect(mode(path)).toBe(0o600);
  });

  it('refuses a symbolic link and leaves the link and its target alone', () => {
    const d = dir();
    const target = join(d, 'target');
    const link = join(d, 'token');
    writeFileSync(target, 'untouched', { mode: 0o644 });
    symlinkSync(target, link);
    let thrown: unknown;
    try {
      writeTokenFile(link, ACCESS);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SymlinkRefusedError);
    expect((thrown as SymlinkRefusedError).code).toBe('ESYMLINK');
    expect(readFileSync(target, 'utf8')).toBe('untouched');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it('refuses a dangling symbolic link without creating its target', () => {
    const d = dir();
    const link = join(d, 'token');
    symlinkSync(join(d, 'nowhere'), link);
    expect(() => writeTokenFile(link, ACCESS)).toThrow(SymlinkRefusedError);
    expect(lstatSync(join(d, 'nowhere'), { throwIfNoEntry: false })).toBeUndefined();
  });
});
