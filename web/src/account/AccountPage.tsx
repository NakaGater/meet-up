/**
 * The account screen: who is signed in, the Notion connection, the pages the account watches, the meetings
 * made from them, and the ways out (sign out, disconnect Notion, delete the account).
 *
 * Everything the API says is rendered as text (never as markup); an address of Notion becomes a link only when
 * it is one (`notionHref`). Nothing is kept in the browser: the session is the server's cookie.
 */
import { Fragment } from 'preact';
import type { ComponentChildren, JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { formatDateTime } from '../time.js';
import { DELETE_WORD, PAGE_LIMIT, SIGN_IN_PATH, SESSION_OVER_NOTICE, failureText, isDeleteWord, notionHref, planLabel, stateLabel, usageFacts, usageNotice, viewAfterMe } from './account.js';
import type { Action, Me, View } from './account.js';
import type { AccountClient, MyMeeting, Result, WatchedPage } from './client.js';

interface Props {
  client: AccountClient;
}

/** Runs `task` once, when the component first shows. */
function useOnce(task: () => void): void {
  // Stryker disable next-line ArrayDeclaration: an array that never changes is the same as an empty one
  useEffect(task, []);
}

/** `busy` is true while a request the person made is on its way: whatever it triggers is disabled, so that it is not sent twice. */
function useBusy(): [boolean, (task: () => Promise<void>) => Promise<void>] {
  const [busy, setBusy] = useState(false);
  return [
    busy,
    async (task) => {
      setBusy(true);
      try {
        await task();
      } finally {
        setBusy(false);
      }
    },
  ];
}

/** A link to Notion when the address is one of Notion's, otherwise the text alone. */
function NotionLink({ href, children }: { href: string; children: ComponentChildren }): JSX.Element {
  const safe = notionHref(href);
  return safe === undefined ? (
    <span>{children}</span>
  ) : (
    <a href={safe} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

function Problem({ text }: { text: string }): JSX.Element {
  return (
    <p class="acct-problem" role="alert">
      {text}
    </p>
  );
}

export function AccountPage({ client }: Props): JSX.Element {
  const [view, setView] = useState<View>({ kind: 'loading' });
  const load = (): void => void client.me().then((result) => setView(viewAfterMe(result)));
  useOnce(load);
  return (
    <main class="acct">
      <h1>アカウント</h1>
      {view.kind === 'loading' && <p class="muted">読み込み中…</p>}
      {view.kind === 'off' && <p>この環境では、サインインとアカウントの機能は使えません。</p>}
      {view.kind === 'failed' && (
        <>
          <Problem text={view.text} />
          <button
            type="button"
            class="btn"
            onClick={() => {
              setView({ kind: 'loading' });
              load();
            }}
          >
            もう一度試す
          </button>
        </>
      )}
      {view.kind === 'out' && <SignedOut notice={view.notice} />}
      {view.kind === 'in' && <SignedIn client={client} me={view.me} onMe={(me) => setView({ kind: 'in', me })} onOut={(notice) => setView({ kind: 'out', notice })} />}
    </main>
  );
}

function SignedOut({ notice }: { notice: string | undefined }): JSX.Element {
  return (
    <section class="acct-card" aria-labelledby="acct-in">
      <h2 id="acct-in">サインインしていません</h2>
      {notice !== undefined && <p role="status">{notice}</p>}
      <p>Notion でサインインすると、あなた用のアカウントができます。アカウントには、会議ボードを作りたい Notion のページを登録でき、そのページで始めた AI ミーティングノートに、自動でボードのリンクが書き込まれます。</p>
      <p>サインインしても、Notion のページや内容が変わることはありません。接続は、この画面からいつでも外せます。</p>
      <p>
        <a class="btn" data-tone="primary" href={SIGN_IN_PATH}>
          Notion でサインイン
        </a>
      </p>
    </section>
  );
}

interface SignedInProps {
  client: AccountClient;
  me: Me;
  onMe(me: Me): void;
  /** The screen goes back to the signed-out view, with a word on why. */
  onOut(notice?: string): void;
}

function SignedIn({ client, me, onMe, onOut }: SignedInProps): JSX.Element {
  /** This month's usage: the lines of the card, and the words for a limit that is reached. */
  const facts = me.usage === undefined ? [] : usageFacts(me.usage);
  const limitNotice = me.usage === undefined ? '' : usageNotice(me.usage);
  /** What a failed request does: the session being over ends the screen; any other failure is worded where it happened. */
  const refused = (action: Action, result: Result<unknown> & { ok: false }): string | undefined => {
    if (result.status === 401) {
      onOut(SESSION_OVER_NOTICE);
      return undefined;
    }
    return failureText(action, result.status, result.code);
  };
  return (
    <>
      <section class="acct-card" aria-labelledby="acct-who">
        <h2 id="acct-who">サインイン中</h2>
        <dl class="acct-facts">
          <dt>名前</dt>
          <dd>{me.name === '' ? '（名前なし）' : me.name}</dd>
          <dt>プラン</dt>
          <dd>{planLabel(me.plan)}</dd>
          {facts.map(({ term, text }) => (
            <Fragment key={term}>
              <dt>{term}</dt>
              <dd>{text}</dd>
            </Fragment>
          ))}
        </dl>
        {limitNotice !== '' && (
          <p class="acct-problem" role="status">
            {limitNotice}
          </p>
        )}
      </section>
      <ConnectionSection client={client} me={me} onMe={onMe} refused={refused} />
      <PagesSection client={client} refused={refused} />
      <MeetingsSection client={client} refused={refused} />
      <LeaveSection client={client} onOut={onOut} refused={refused} />
    </>
  );
}

type Refused = (action: Action, result: Result<unknown> & { ok: false }) => string | undefined;

/** Two-step button: the first press asks, the second does it. `explain` is what the person is told before. */
function Confirm({ label, question, confirmLabel, busy, onConfirm, disabled = false, children }: { label: string; question: string; confirmLabel: string; busy: boolean; onConfirm(): void; disabled?: boolean; children?: ComponentChildren }): JSX.Element {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return (
      <button type="button" class="btn" data-tone="danger" onClick={() => setAsking(true)}>
        {label}
      </button>
    );
  }
  return (
    <div class="acct-confirm" role="group" aria-label={question}>
      <p>{question}</p>
      {children}
      <div class="acct-row">
        <button type="button" class="btn" data-tone="danger-solid" disabled={busy || disabled} onClick={onConfirm}>
          {confirmLabel}
        </button>
        <button type="button" class="btn" disabled={busy} onClick={() => setAsking(false)}>
          やめる
        </button>
      </div>
    </div>
  );
}

function ConnectionSection({ client, me, onMe, refused }: { client: AccountClient; me: Me; onMe(me: Me): void; refused: Refused }): JSX.Element {
  const [busy, run] = useBusy();
  const [problem, setProblem] = useState<string>();
  const disconnect = (): Promise<void> =>
    run(async () => {
      const result = await client.disconnectNotion();
      if (result.ok) onMe({ ...me, notionConnected: false });
      else setProblem(refused('disconnect', result));
    });
  return (
    <section class="acct-card" aria-labelledby="acct-conn">
      <h2 id="acct-conn">Notion との接続</h2>
      <p>
        状態：<strong>{me.notionConnected ? '接続されています' : '接続されていません'}</strong>
      </p>
      {!me.notionConnected && <p>登録したページは、接続し直すまで読み取れません。</p>}
      <div class="acct-row">
        <a class="btn" href={SIGN_IN_PATH}>
          {me.notionConnected ? 'Notion に接続し直す' : 'Notion に接続する'}
        </a>
        {me.notionConnected && (
          <Confirm label="接続を外す" question="Notion との接続を外しますか？" confirmLabel="接続を外す" busy={busy} onConfirm={() => void disconnect()}>
            <p class="muted">登録したページはそのまま残りますが、接続し直すまで読み取られません。進行中の会議は、元のページを読めなくなるため終わります。</p>
          </Confirm>
        )}
      </div>
      {problem !== undefined && <Problem text={problem} />}
    </section>
  );
}

function PagesSection({ client, refused }: { client: AccountClient; refused: Refused }): JSX.Element {
  const [pages, setPages] = useState<WatchedPage[]>();
  const [typed, setTyped] = useState('');
  const [busy, run] = useBusy();
  const [problem, setProblem] = useState<string>();
  const [removing, setRemoving] = useState<string>();
  /** Takes the answer of a request that returns the pages; a refusal is worded. */
  const take = (action: Action, result: Result<WatchedPage[]>): boolean => {
    if (result.ok) {
      setPages(result.data);
      setProblem(undefined);
      return true;
    }
    setProblem(refused(action, result));
    return false;
  };
  useOnce(() => void client.watchedPages().then((result) => take('load', result)));
  const add = (event: Event): Promise<void> => {
    event.preventDefault();
    return run(async () => {
      if (take('add', await client.addPage(typed))) setTyped('');
    });
  };
  const remove = (pageId: string): Promise<void> =>
    run(async () => {
      const result = await client.removePage(pageId);
      setRemoving(undefined);
      take('remove', result);
      if (!result.ok && result.status === 404) {
        // A page that is no longer registered is gone from the list too (the message stays).
        const current = await client.watchedPages();
        if (current.ok) setPages(current.data);
      }
    });
  return (
    <section class="acct-card" aria-labelledby="acct-pages">
      <h2 id="acct-pages">登録したページ</h2>
      <p>ここに登録した Notion ページで AI ミーティングノートを始めると、会議ボードが作られ、そのページにリンクが書き込まれます。ページは、あなたの Notion 接続で読めるものに限ります（Notion でページを開き、「共有」から meet-up の接続を招待してください）。1 つのページを登録できるのは 1 つのアカウントだけで、最大 {PAGE_LIMIT} 件までです。</p>
      <form class="acct-add" onSubmit={(event) => void add(event)}>
        <label for="acct-page">Notion ページの URL または ID</label>
        <div class="acct-row">
          <input id="acct-page" type="text" autocomplete="off" value={typed} onInput={(event) => setTyped(event.currentTarget.value)} />
          <button type="submit" class="btn" data-tone="primary" disabled={busy || typed.trim() === ''}>
            登録
          </button>
        </div>
      </form>
      {problem !== undefined && <Problem text={problem} />}
      {pages === undefined ? (
        problem === undefined && <p class="muted">読み込み中…</p>
      ) : pages.length === 0 ? (
        <p class="muted">登録したページはまだありません。</p>
      ) : (
        <ul class="acct-list">
          {pages.map((page) => (
            <li key={page.pageId}>
              <div class="acct-item">
                <div class="acct-main">
                  <NotionLink href={page.notionUrl}>Notion のページを開く</NotionLink>
                  <span class="muted acct-id">{page.pageId}</span>
                </div>
                <span class="muted">{formatDateTime(page.createdAt)} に登録</span>
                {removing === page.pageId ? null : (
                  <button type="button" class="btn" data-tone="danger" disabled={busy} aria-label={`ページ ${page.pageId} の登録を外す`} onClick={() => setRemoving(page.pageId)}>
                    登録を外す
                  </button>
                )}
              </div>
              {removing === page.pageId && (
                <div class="acct-confirm" role="group" aria-label="登録を外す確認">
                  <p>このページの登録を外しますか？ 外すと、このページでは会議ボードが作られなくなります。Notion のページ自体は変わりません。</p>
                  <div class="acct-row">
                    <button type="button" class="btn" data-tone="danger-solid" disabled={busy} onClick={() => void remove(page.pageId)}>
                      外す
                    </button>
                    <button type="button" class="btn" disabled={busy} onClick={() => setRemoving(undefined)}>
                      やめる
                    </button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function MeetingsSection({ client, refused }: { client: AccountClient; refused: Refused }): JSX.Element {
  const [meetings, setMeetings] = useState<MyMeeting[]>([]);
  const [next, setNext] = useState<string>();
  /** The first page: on its way, failed, or here. */
  const [first, setFirst] = useState<'loading' | 'failed' | 'done'>('loading');
  const [busy, run] = useBusy();
  const [problem, setProblem] = useState<string>();
  const more = (cursor: string | undefined): Promise<void> =>
    run(async () => {
      const result = await client.meetings(cursor);
      if (!result.ok) {
        setProblem(refused('meetings', result));
        if (cursor === undefined) setFirst('failed');
        return;
      }
      setProblem(undefined);
      setFirst('done');
      setMeetings((before) => before.concat(result.data.meetings));
      setNext(result.data.next);
    });
  useOnce(() => void more(undefined));
  return (
    <section class="acct-card" aria-labelledby="acct-meetings">
      <h2 id="acct-meetings">自分の会議</h2>
      <p>登録したページから作られた会議です。一覧のリンクは Notion のページに移ります。会議ボードへのリンクは、その Notion ページの中にあります。</p>
      {problem !== undefined && <Problem text={problem} />}
      {first === 'loading' && <p class="muted">読み込み中…</p>}
      {first === 'done' && meetings.length === 0 && <p class="muted">まだ会議がありません。登録したページで AI ミーティングノートを始めると、ここに並びます。</p>}
      {meetings.length > 0 && (
        <ul class="acct-list">
          {meetings.map((meeting) => (
            <li key={meeting.id}>
              <div class="acct-item">
                <div class="acct-main">
                  <NotionLink href={meeting.notionUrl}>{meeting.title === '' ? '（無題の会議）' : meeting.title}</NotionLink>
                </div>
                <span class="muted">
                  {stateLabel(meeting.state)} ・ {formatDateTime(meeting.createdAt)}
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}
      {first === 'failed' && (
        <p>
          <button type="button" class="btn" disabled={busy} onClick={() => void more(undefined)}>
            もう一度試す
          </button>
        </p>
      )}
      {next !== undefined && (
        <p>
          <button type="button" class="btn" disabled={busy} onClick={() => void more(next)}>
            もっと見る
          </button>
        </p>
      )}
    </section>
  );
}

function LeaveSection({ client, onOut, refused }: { client: AccountClient; onOut(notice?: string): void; refused: Refused }): JSX.Element {
  const [busy, run] = useBusy();
  const [problem, setProblem] = useState<string>();
  const [word, setWord] = useState('');
  const signOut = (): Promise<void> =>
    run(async () => {
      const result = await client.signOut();
      if (result.ok) onOut('サインアウトしました。');
      else setProblem(refused('signOut', result));
    });
  const deleteAccount = (): Promise<void> =>
    run(async () => {
      const result = await client.deleteAccount();
      if (result.ok) onOut('アカウントを削除しました。');
      else setProblem(refused('deleteAccount', result));
    });
  return (
    <section class="acct-card" aria-labelledby="acct-leave">
      <h2 id="acct-leave">サインアウトと削除</h2>
      <p>
        <button type="button" class="btn" disabled={busy} onClick={() => void signOut()}>
          サインアウト
        </button>
      </p>
      <Confirm label="アカウントを削除する" question="アカウントを削除しますか？" confirmLabel="完全に削除する" busy={busy} disabled={!isDeleteWord(word)} onConfirm={() => void deleteAccount()}>
        <p>削除すると、このアカウントの登録ページ、Notion との接続、サインイン、保存されている会議ボードがすべて消えます。元に戻すことはできません。Notion 側のページは変わりません。</p>
        <p>
          <label for="acct-word">確認のため「{DELETE_WORD}」と入力してください</label>
        </p>
        <input id="acct-word" type="text" autocomplete="off" value={word} onInput={(event) => setWord(event.currentTarget.value)} />
      </Confirm>
      {problem !== undefined && <Problem text={problem} />}
    </section>
  );
}
