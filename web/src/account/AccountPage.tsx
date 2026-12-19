/**
 * The account screen: who is signed in, the Notion connection, the members of the account, the pages it
 * watches (and who reads each), the meetings made from the pages the person reads, and the ways out (sign
 * out, disconnect Notion, leave, delete the account). An invite link opens it too: then it offers to join.
 *
 * Everything the API says is rendered as text (never as markup); an address of Notion becomes a link only when
 * it is one (`notionHref`). Nothing is kept in the browser: the session is the server's cookie.
 */
import { Fragment } from 'preact';
import type { ComponentChildren, JSX } from 'preact';
import { useState } from 'preact/hooks';
import { formatDateTime } from '../time.js';
import { DELETE_WORD, PAGE_LIMIT, SIGN_IN_PATH, SESSION_OVER_NOTICE, boardsLabel, failureText, isDeleteWord, notionHref, planLabel, scheduledNotice, stateLabel, usageFacts, usageNotice, viewAfterMe } from './account.js';
import type { Action, BoardCount, Me, View } from './account.js';
import type { AccountClient, Member, MyMeeting, Result, WatchedPage } from './client.js';
import { Confirm, Problem, useBusy, useOnce } from './parts.js';
import type { Refused } from './parts.js';
import { DeletionScheduled, JoinLanding, MembersSection } from './Team.js';

interface Props {
  client: AccountClient;
  /** The token of the invite link the page was opened with, if it was. */
  invite?: string | undefined;
  /** What to tell the person of a join that just ended (see `joinNotice`). */
  notice?: string | undefined;
  /** The address of this site (`location.origin`). */
  origin?: string | undefined;
  /** Sends the browser to another address. */
  go?(url: string): void;
  /** Puts text on the clipboard. */
  copy?(text: string): Promise<void>;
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

const nowhere = (): void => undefined;
const noClipboard = (): Promise<void> => Promise.reject(new Error());

export function AccountPage({ client, invite, notice, origin, go = nowhere, copy = noClipboard }: Props): JSX.Element {
  const [view, setView] = useState<View>({ kind: 'loading' });
  /** The invitation the person is asked about, until they answered. */
  const [asked, setAsked] = useState(invite);
  const load = (): void => void client.me().then((result) => setView(viewAfterMe(result)));
  useOnce(load);
  if (asked !== undefined) {
    return (
      <main class="acct">
        <h1>アカウント</h1>
        <JoinLanding client={client} invite={asked} origin={origin} go={go} onSkip={() => setAsked(undefined)} />
      </main>
    );
  }
  return (
    <main class="acct">
      <h1>アカウント</h1>
      {notice !== undefined && (
        <p class="acct-card" role="status">
          {notice}
        </p>
      )}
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
      {view.kind === 'in' && <SignedIn client={client} me={view.me} copy={copy} onMe={(me) => setView({ kind: 'in', me })} onOut={(why) => setView({ kind: 'out', notice: why })} />}
    </main>
  );
}

function SignedOut({ notice }: { notice: string | undefined }): JSX.Element {
  return (
    <section class="acct-card" aria-labelledby="acct-in">
      <h2 id="acct-in">サインインしていません</h2>
      {notice !== undefined && <p role="status">{notice}</p>}
      <p>Notion でサインインすると、あなた用のアカウントができます。アカウントには、会議ボードを作りたい Notion のページを登録でき、そのページで始めた AI ミーティングノートに、自動でボードのリンクが書き込まれます。チームで使うときは、アカウントのオーナーが作る招待リンクから参加してください。</p>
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
  copy(text: string): Promise<void>;
  onMe(me: Me): void;
  /** The screen goes back to the signed-out view, with a word on why. */
  onOut(notice?: string): void;
}

function SignedIn({ client, me, copy, onMe, onOut }: SignedInProps): JSX.Element {
  /** The members of the account: the members card shows them, and a page is handed over to one of them. */
  const [members, setMembers] = useState<Member[]>();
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
  // While the deletion is scheduled there is nothing else to see or do.
  if (me.deletion !== undefined) return <DeletionScheduled client={client} me={me} deletion={me.deletion} onMe={onMe} onOut={onOut} refused={refused} />;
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
      <MembersSection client={client} me={me} members={members} onMembers={setMembers} copy={copy} onOut={onOut} refused={refused} />
      <PagesSection client={client} me={me} members={members ?? []} refused={refused} />
      <MeetingsSection client={client} refused={refused} />
      <LeaveSection client={client} me={me} onOut={onOut} refused={refused} />
    </>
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
      {!me.notionConnected && <p>あなたが読み取り担当のページは、接続し直すまで読み取れません。</p>}
      <div class="acct-row">
        <a class="btn" href={SIGN_IN_PATH}>
          {me.notionConnected ? 'Notion に接続し直す' : 'Notion に接続する'}
        </a>
        {me.notionConnected && (
          <Confirm label="接続を外す" question="Notion との接続を外しますか？" confirmLabel="接続を外す" busy={busy} onConfirm={() => void disconnect()}>
            <p class="muted">あなたが読み取り担当のページはそのまま残りますが、接続し直すか、ほかのメンバーが担当を引き継ぐまで読み取られません。進行中の会議は、元のページを読めなくなるため終わります。</p>
          </Confirm>
        )}
      </div>
      {problem !== undefined && <Problem text={problem} />}
    </section>
  );
}

function PagesSection({ client, me, members, refused }: { client: AccountClient; me: Me; members: Member[]; refused: Refused }): JSX.Element {
  const [pages, setPages] = useState<WatchedPage[]>();
  const [typed, setTyped] = useState('');
  const [busy, run] = useBusy();
  const [problem, setProblem] = useState<string>();
  const [removing, setRemoving] = useState<string>();
  /** The page whose reader is being chosen, and who is chosen. */
  const [handing, setHanding] = useState<string>();
  const [target, setTarget] = useState(me.id);
  const owner = me.role === 'owner';
  const hand = (pageId: string, userId: string): Promise<void> =>
    run(async () => {
      if (take('reader', await client.setReader(pageId, userId))) setHanding(undefined);
    });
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
      <p class="muted">ページごとに「読み取り担当」（そのページを自分の Notion 接続で読み取るメンバー）がいます。アカウントのメンバーには、どのページが登録されていて誰が担当かだけが見えます。ページや会議の中身が見えるのは、Notion でそのページを開ける人だけです。</p>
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
                <span class="muted">
                  {formatDateTime(page.createdAt)} に登録 ・ 読み取り担当：{page.readerId === '' ? 'なし' : page.readerId === me.id ? 'あなた' : page.readerName === '' ? '（名前なし）' : page.readerName}
                </span>
                {owner ? (
                  <button type="button" class="btn" disabled={busy} aria-label={`ページ ${page.pageId} の読み取り担当を変更`} onClick={() => setHanding(page.pageId)}>
                    読み取り担当を変更
                  </button>
                ) : (
                  page.readerId !== me.id && (
                    <button type="button" class="btn" disabled={busy} aria-label={`ページ ${page.pageId} を自分が担当する`} onClick={() => void hand(page.pageId, me.id)}>
                      自分が担当する
                    </button>
                  )
                )}
                {(owner || page.readerId === me.id) && removing !== page.pageId && (
                  <button type="button" class="btn" data-tone="danger" disabled={busy} aria-label={`ページ ${page.pageId} の登録を外す`} onClick={() => setRemoving(page.pageId)}>
                    登録を外す
                  </button>
                )}
              </div>
              {page.needsReader && (
                <p class="acct-problem" role="status">
                  このページは、いま読み取られていません（読み取り担当がいないか、担当の Notion 接続が外れています）。担当を決めないまま 14 日たつと、登録が自動で外れます。
                </p>
              )}
              {handing === page.pageId && (
                <div class="acct-confirm" role="group" aria-label="読み取り担当の変更">
                  <p>
                    <label for="acct-reader">このページを読み取るメンバー</label>
                  </p>
                  <p class="muted">選んだメンバー自身の Notion 接続でこのページを読めることが必要です。変更すると、このページの会議は新しい担当の一覧に移ります。</p>
                  <div class="acct-row">
                    <select id="acct-reader" value={target} onChange={(event) => setTarget(event.currentTarget.value)}>
                      {members.map((member) => (
                        <option key={member.id} value={member.id}>
                          {member.name === '' ? '（名前なし）' : member.name}
                        </option>
                      ))}
                    </select>
                    <button type="button" class="btn" data-tone="primary" disabled={busy} onClick={() => void hand(page.pageId, target)}>
                      変更する
                    </button>
                    <button type="button" class="btn" disabled={busy} onClick={() => setHanding(undefined)}>
                      やめる
                    </button>
                  </div>
                </div>
              )}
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
      <p>あなたが読み取り担当のページから作られた会議です。ほかのメンバーが担当するページの会議は、オーナーにも表示されません（会議ボードを開けるのは、リンクのある Notion ページを開ける人です）。一覧のリンクは Notion のページに移ります。会議ボードへのリンクは、その Notion ページの中にあります。</p>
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

function LeaveSection({ client, me, onOut, refused }: { client: AccountClient; me: Me; onOut(notice?: string): void; refused: Refused }): JSX.Element {
  const [busy, run] = useBusy();
  const [problem, setProblem] = useState<string>();
  const [word, setWord] = useState('');
  /** How many boards the deletion would lose, once the server said. */
  const [count, setCount] = useState<Result<BoardCount>>();
  const signOut = (): Promise<void> =>
    run(async () => {
      const result = await client.signOut();
      if (result.ok) onOut('サインアウトしました。');
      else setProblem(refused('signOut', result));
    });
  const preview = (): void =>
    void client.deletionPreview().then(setCount);
  const deleteAccount = (): Promise<void> =>
    run(async () => {
      const result = await client.deleteAccount();
      if (result.ok) onOut(scheduledNotice(result.data));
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
      {me.role === 'owner' ? (
        <Confirm label="アカウントを削除する" question="アカウントの削除を予約しますか？" confirmLabel="削除を予約する" busy={busy} disabled={!isDeleteWord(word)} onAsk={preview} onConfirm={() => void deleteAccount()}>
          <p>予約すると、すぐに会議の検出と AI による整理が止まり、メンバー全員がサインアウトされ、Notion との接続が外れます。30 日後に、このアカウントの登録ページ、メンバー、保存されている会議ボードがすべて消え、元に戻せなくなります。それまでは、オーナーがサインインすれば取り消せます（会議ボードは、その間もリンクから開けます）。Notion 側のページは変わりません。</p>
          {count !== undefined &&
            (count.ok ? (
              <p>
                <strong>失われる会議ボード：{boardsLabel(count.data)}</strong>
              </p>
            ) : (
              <p class="muted">失われる会議ボードの件数は、いま確認できませんでした。</p>
            ))}
          <p>
            <label for="acct-word">確認のため「{DELETE_WORD}」と入力してください</label>
          </p>
          <input id="acct-word" type="text" autocomplete="off" value={word} onInput={(event) => setWord(event.currentTarget.value)} />
        </Confirm>
      ) : (
        <p class="muted">アカウントの削除は、オーナーだけができます。</p>
      )}
      {problem !== undefined && <Problem text={problem} />}
    </section>
  );
}
