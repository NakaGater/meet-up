/**
 * `npm run notion:oauth`: gets a Notion access token through a public (OAuth) connection, for a local test by an
 * owner who cannot create an internal integration. It listens on the loopback interface for the one redirect from
 * Notion, exchanges the authorization code for a token and writes ONLY the access token to a file readable by its
 * owner alone.
 *
 * Secrets: the client secret, the authorization code, the access token and the refresh token are never printed and
 * never sent to the browser. `state` appears once, in the authorization URL the owner opens. Errors are reported by
 * a status or an error code only (an error message could quote a secret).
 *
 * `runOAuth` is pure apart from what it is handed (fetch, timer, random bytes, file writer, server, output);
 * `writeTokenFile` is the real file writer; the process wiring is at the end.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants, lstatSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { NOTION_VERSION } from '../adapters/notion-http.js';

export const AUTHORIZE_URL = 'https://api.notion.com/v1/oauth/authorize';
export const TOKEN_URL = 'https://api.notion.com/v1/oauth/token';
export const CALLBACK_PATH = '/oauth/notion/callback';
export const LOOPBACK = '127.0.0.1';
/** 256 bits of `state`. */
export const STATE_BYTES = 32;
export const TOKEN_DEADLINE_MS = 30_000;

const DEFAULT_PORT = 8787;
const DEFAULT_OUT = '.notion-token';
const DEFAULT_TIMEOUT_MINUTES = 10;
const MAX_PORT = 65_535;

export const USAGE = '使い方: npm run notion:oauth -- [--port ポート（既定 8787）] [--out ファイル（既定 .notion-token）] [--timeout-minutes 分（既定 10）]';

export interface OAuthOptions {
  port: number;
  out: string;
  timeoutMinutes: number;
}

export interface CallbackRequest {
  method: string | undefined;
  /** The request target as received (path and query). */
  url: string;
}

export interface CallbackResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export type CallbackHandler = (request: CallbackRequest) => Promise<CallbackResponse>;

export interface TokenResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

export interface TokenRequestInit {
  method: 'POST';
  headers: Record<string, string>;
  body: string;
  redirect: 'error';
  signal: AbortSignal;
}

export interface OAuthDeps {
  argv: string[];
  env: { NOTION_CLIENT_ID?: string | undefined; NOTION_CLIENT_SECRET?: string | undefined };
  fetch: (url: string, init: TokenRequestInit) => Promise<TokenResponse>;
  /** Calls `callback` once after `ms`; the returned function cancels it. */
  after: (ms: number, callback: () => void) => () => void;
  randomBytes: (size: number) => Uint8Array;
  /** Writes the token so that only the owner can read it; throws (with a `code`) when it cannot. */
  writeToken: (path: string, token: string) => void | Promise<void>;
  listen: (handler: CallbackHandler, port: number, host: string) => Promise<{ close: () => Promise<void> }>;
  print: (line: string) => void;
}

export function parseArgs(argv: string[]): OAuthOptions | string {
  const options: OAuthOptions = { port: DEFAULT_PORT, out: DEFAULT_OUT, timeoutMinutes: DEFAULT_TIMEOUT_MINUTES };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--out') {
      if (!value) return `--out にはファイル名が必要です。\n${USAGE}`;
      options.out = value;
    } else if (flag === '--port') {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1 || n > MAX_PORT) return `--port には 1〜65535 の整数が必要です。\n${USAGE}`;
      options.port = n;
    } else if (flag === '--timeout-minutes') {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) return `--timeout-minutes には 0 より大きい数が必要です。\n${USAGE}`;
      options.timeoutMinutes = n;
    } else {
      return `知らない引数です: ${flag}\n${USAGE}`;
    }
  }
  return options;
}

function page(status: number, text: string): CallbackResponse {
  return {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      Connection: 'close',
    },
    body: `<!doctype html><html lang="ja"><meta charset="utf-8"><title>meet-up</title><p>${text}</p></html>`,
  };
}

const notFound = (): CallbackResponse => page(404, 'Not Found');
const failedPage = (status: number): CallbackResponse => page(status, '失敗しました。ターミナルの表示を確認してください。このタブは閉じて構いません。');

const digest = (text: string): Buffer => createHash('sha256').update(text).digest();

/** Constant time: both sides are hashed first, so neither the length nor the position of a difference shows. */
const sameState = (given: string, expected: string): boolean => timingSafeEqual(digest(given), digest(expected));

/** An OAuth error code as the specification spells them; anything else (which could be arbitrary text) is not shown. */
const errorCode = (value: unknown): string => (typeof value === 'string' && /^[a-z_]{1,64}$/.test(value) ? value : '不明');

/** Node's `code` of a thrown error (ENOENT, EADDRINUSE…), never its message. */
function failureCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'Error';
}

const printable = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');

export async function runOAuth(deps: OAuthDeps): Promise<{ exitCode: number }> {
  const { print } = deps;
  const clientId = deps.env.NOTION_CLIENT_ID;
  const clientSecret = deps.env.NOTION_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    print('NOTION_CLIENT_ID と NOTION_CLIENT_SECRET が必要です。Notion のコネクト（OAuth）の設定画面にあるクライアント ID とクライアントシークレットを、それぞれ環境変数に入れて実行してください。');
    return { exitCode: 2 };
  }
  const options = parseArgs(deps.argv);
  if (typeof options === 'string') {
    print(options);
    return { exitCode: 2 };
  }
  const redirectUri = `http://localhost:${options.port}${CALLBACK_PATH}`;
  const state = Buffer.from(deps.randomBytes(STATE_BYTES)).toString('base64url');

  let open = true;
  let finish!: (exitCode: number) => void;
  const finished = new Promise<number>((resolve) => {
    finish = resolve;
  });
  const cancelTimeout = deps.after(options.timeoutMinutes * 60_000, () => {
    open = false;
    print(`${options.timeoutMinutes} 分以内に Notion から戻ってこなかったため終了します。もう一度実行してください。`);
    finish(1);
  });

  const exchange = async (params: URLSearchParams): Promise<CallbackResponse> => {
    const denied = params.get('error');
    if (denied !== null) {
      print(`Notion が認可を返しませんでした（${errorCode(denied)}）。`);
      return failedPage(400);
    }
    const code = params.get('code');
    if (!code) {
      print('Notion からの戻りに認可コードがありませんでした。');
      return failedPage(400);
    }
    const controller = new AbortController();
    const cancelDeadline = deps.after(TOKEN_DEADLINE_MS, () => controller.abort());
    let response: TokenResponse;
    let body: unknown;
    try {
      response = await deps.fetch(TOKEN_URL, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
          'Content-Type': 'application/json',
          'Notion-Version': NOTION_VERSION,
        },
        body: JSON.stringify({ grant_type: 'authorization_code', code, redirect_uri: redirectUri }),
        redirect: 'error',
        signal: controller.signal,
      });
      body = await response.json().catch(() => undefined);
    } catch {
      print('トークンを取得できませんでした（通信エラー、または 30 秒以内に応答がありませんでした）。');
      return failedPage(502);
    } finally {
      cancelDeadline();
    }
    const fields = Object(body) as Record<string, unknown>;
    if (!response.ok) {
      print(`トークンを取得できませんでした（HTTP ${response.status}、エラー ${errorCode(fields.error)}）。`);
      return failedPage(502);
    }
    const token = fields.access_token;
    if (typeof token !== 'string' || token === '') {
      print('トークンを取得できませんでした（応答にアクセストークンがありません）。');
      return failedPage(502);
    }
    try {
      await deps.writeToken(options.out, token);
    } catch (error) {
      print(`アクセストークンを ${options.out} に書き込めませんでした（${failureCode(error)}）。シンボリックリンクには書き込みません。`);
      return failedPage(500);
    }
    const workspace = fields.workspace_name;
    print(`アクセストークンを ${options.out} に保存しました（所有者だけが読めるモード 600）。`);
    print(`ワークスペース: ${typeof workspace === 'string' ? printable(workspace) : '（名前なし）'}`);
    if (fields.refresh_token === undefined || fields.refresh_token === null) {
      print('リフレッシュトークン: 返されませんでした。');
    } else {
      const expiresIn = fields.expires_in;
      print(`リフレッシュトークン: 返されました（保存していません）。今夜のアクセストークンは期限切れになる可能性があります（${typeof expiresIn === 'number' ? `有効期間 ${expiresIn} 秒` : '有効期間は応答にありません'}）。切れたらこのコマンドをもう一度実行してください。`);
    }
    print('次に実行するコマンド:');
    print(`  export NOTION_TOKEN="$(cat ${options.out})"`);
    print('  export NOTION_ONLY_PAGE=<テストページの ID（ページ URL の末尾の 32 桁）>   # 必ず設定してください');
    return page(200, '完了しました。このタブは閉じて構いません');
  };

  const handler: CallbackHandler = async (request) => {
    if (!open || request.method !== 'GET') return notFound();
    let url: URL;
    try {
      url = new URL(request.url, 'http://localhost');
    } catch {
      return notFound();
    }
    const given = url.searchParams.get('state');
    // A wrong state changes nothing, so another local program cannot end the run by calling this address.
    if (url.pathname !== CALLBACK_PATH || given === null || !sameState(given, state)) return notFound();
    open = false; // single use: from here on every further request is a 404
    cancelTimeout();
    const response = await exchange(url.searchParams);
    finish(response.status === 200 ? 0 : 1);
    return response;
  };

  let server: { close: () => Promise<void> };
  try {
    server = await deps.listen(handler, options.port, LOOPBACK);
  } catch (error) {
    cancelTimeout();
    print(`${LOOPBACK}:${options.port} で待ち受けを開始できませんでした（${failureCode(error)}）。--port で別のポートを指定する場合は、Notion に登録したリダイレクト URI も同じポートにしてください。`);
    return { exitCode: 1 };
  }

  const authorize = new URLSearchParams({ client_id: clientId, response_type: 'code', owner: 'user', redirect_uri: redirectUri, state });
  print(`リダイレクト URI（Notion に登録したものと 1 文字も違わないことを確かめてください）: ${redirectUri}`);
  print('次の URL をブラウザで開いてください:');
  print(`  ${AUTHORIZE_URL}?${authorize.toString()}`);
  print('Notion のページ選択画面では、テスト用のページ 1 つだけを選んでください（ほかのページや親ページは選ばないでください）。');
  print(`${options.timeoutMinutes} 分間、Notion からの戻りを待ちます（Ctrl-C で中止）。`);

  const exitCode = await finished;
  await server.close();
  return { exitCode };
}

export class SymlinkRefusedError extends Error {
  readonly code = 'ESYMLINK';
}

/**
 * Writes `token` and nothing else to `path`, readable and writable by the owner only. A symbolic link is refused; an
 * existing file is removed and a new one created exclusively (`O_EXCL` never follows a link and never reuses a file with
 * a wider mode).
 */
export function writeTokenFile(path: string, token: string): void {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new SymlinkRefusedError();
  rmSync(path, { force: true });
  // Node accepts open(2) flags as a number here (its types only list the string forms).
  const flag = (constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL) as unknown as string;
  writeFileSync(path, token, { flag, mode: 0o600 });
}

// Stryker disable all: the process wiring only (environment, HTTP server, timers); everything it calls is tested above.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runOAuth({
    argv: process.argv.slice(2),
    env: process.env,
    fetch: (url, init) => fetch(url, init),
    after: (ms, callback) => {
      const timer = setTimeout(callback, ms);
      return () => clearTimeout(timer);
    },
    randomBytes: (size) => randomBytes(size),
    writeToken: writeTokenFile,
    listen: (handler, port, host) =>
      new Promise((resolve, reject) => {
        const server = createServer((req, res) => {
          handler({ method: req.method, url: req.url ?? '' }).then(
            (response) => {
              res.writeHead(response.status, response.headers);
              res.end(response.body);
            },
            () => {
              res.writeHead(500, { Connection: 'close' });
              res.end();
            },
          );
        });
        server.once('error', reject);
        server.listen(port, host, () =>
          resolve({
            close: () =>
              new Promise((closed) => {
                server.close(() => closed());
                server.closeIdleConnections();
              }),
          }),
        );
      }),
    print: (line) => console.log(line),
  });
  process.exit(result.exitCode);
}
