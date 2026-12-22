/**
 * The parts of the account screen that are about the team: its members and invitations, the view while the
 * deletion of the account is scheduled, and what an invite link opens.
 *
 * Like the rest of the screen: everything the API says is rendered as text, nothing is kept in the browser
 * (an invite link is shown once, in the page, and can be copied), and no link is made from data.
 */
import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import { formatDateTime } from '../time.js';
import { DELETE_WORD, MEMBER_LIMIT, REMOVED_NOTICE, SUBSCRIPTION_STAYS, authorizeHref, boardsLabel, dayLabel, failureText, isDeleteWord, roleLabel, rotateNotice, subscribed } from './account.js';
import type { BoardCount, Me, Role } from './account.js';
import type { AccountClient, Invite, Member, Result } from './client.js';
import { Confirm, Problem, useBusy, useOnce } from './parts.js';
import type { Refused } from './parts.js';
import { Button } from '../ui/Button.js';
import { Card } from '../ui/Card.js';
import { Input, Select } from '../ui/Field.js';
import { Stack } from '../ui/Stack.js';
import { Notice } from '../ui/Banner.js';

const nameOf = (name: string): string => (name === '' ? '（名前なし）' : name);
/** The role an owner can change a member's role to. */
const otherRole = (role: Role): Role => (role === 'owner' ? 'member' : 'owner');

interface JoinProps {
  client: AccountClient;
  /** The token of the invite link. */
  invite: string;
  origin: string | undefined;
  go(url: string): void;
  /** The person does not want to join now. */
  onSkip(): void;
}

/** What an invite link opens: what joining means, and the way to do it. */
export function JoinLanding({ client, invite, origin, go, onSkip }: JoinProps): JSX.Element {
  const [busy, run] = useBusy();
  const [problem, setProblem] = useState<string>();
  const join = (): Promise<void> =>
    run(async () => {
      const result = await client.beginJoin(invite);
      if (!result.ok) return setProblem(failureText('join', result.status, result.code));
      const address = authorizeHref(result.data, origin);
      if (address === undefined) return setProblem(failureText('join', 0));
      go(address);
    });
  return (
    <Card as="section" aria-labelledby="acct-join">
      <h2 id="acct-join">チームへの招待</h2>
      <p>招待リンクから開きました。Notion でサインインすると、招待したチームのアカウントにメンバーとして参加します。</p>
      <p>参加すると、チームのアカウントに自分の Notion ページを登録できます。あなたに見えるのは、あなたが読み取り担当のページの会議だけです。ほかのメンバーには、あなたの名前と、あなたが登録したページの場所が見えます。</p>
      <p class="muted">すでに自分のアカウントをお持ちの場合は、そのアカウントに登録ページ・会議・ほかのメンバーが無いときだけ参加でき、参加と同時にそのアカウントは削除されます。招待リンクは 1 人が 1 回だけ使えます。</p>
      <Stack direction="row" wrap align="center" gap={8}>
        <Button variant="primary" disabled={busy} onClick={() => void join()}>
          Notion でサインインして参加する
        </Button>
        <Button disabled={busy} onClick={onSkip}>
          参加しない
        </Button>
      </Stack>
      {problem !== undefined && <Problem text={problem} />}
    </Card>
  );
}

interface ScheduledProps {
  client: AccountClient;
  me: Me;
  deletion: BoardCount & { purgeAt: string };
  onMe(me: Me): void;
  onOut(notice?: string): void;
  refused: Refused;
}

/** All there is while the deletion of the account is scheduled: when, what is lost, and (for an owner) cancelling or finishing it. */
export function DeletionScheduled({ client, me, deletion, onMe, onOut, refused }: ScheduledProps): JSX.Element {
  const [busy, run] = useBusy();
  const [problem, setProblem] = useState<string>();
  const [word, setWord] = useState('');
  /** Runs a request that answers nothing; `done` is what a success leads to. */
  const act = (action: 'cancel' | 'deleteAccount' | 'signOut', request: () => Promise<Result<null>>, done: () => void): Promise<void> =>
    run(async () => {
      const result = await request();
      if (result.ok) done();
      else setProblem(refused(action, result));
    });
  const cancel = (): Promise<void> =>
    act('cancel', client.cancelDeletion, () => {
      const { deletion: _over, ...rest } = me;
      onMe(rest);
    });
  return (
    <Card as="section" aria-labelledby="acct-deleting">
      <h2 id="acct-deleting">アカウントの削除が予約されています</h2>
      <dl class="acct-facts">
        <dt>削除される日</dt>
        <dd>{dayLabel(deletion.purgeAt)}（日本時間）</dd>
        <dt>失われる会議ボード</dt>
        <dd>{boardsLabel(deletion)}</dd>
      </dl>
      <p>いまは、会議の検出と AI による整理が止まっています。会議ボードは、削除される日までリンクから開けます。</p>
      {me.role === 'owner' ? (
        <>
          <p>取り消すと、アカウントは元どおり使えます（Notion との接続は、取り消したあとに、オーナーもメンバーも、もう一度サインインすると戻ります）。</p>
          <Stack direction="row" wrap align="center" gap={8}>
            <Button variant="primary" disabled={busy} onClick={() => void cancel()}>
              削除を取り消す
            </Button>
          </Stack>
          <Confirm label="今すぐ削除する" question="いますぐ完全に削除しますか？" confirmLabel="完全に削除する" busy={busy} disabled={!isDeleteWord(word)} onConfirm={() => void act('deleteAccount', client.deleteNow, () => onOut('アカウントを削除しました。'))}>
            <p>このアカウントの登録ページ、メンバー、保存されている会議ボード（{boardsLabel(deletion)}）がすべて消えます。元に戻すことはできません。</p>
            <p>
              <label for="acct-now">確認のため「{DELETE_WORD}」と入力してください</label>
            </p>
            <Input id="acct-now" type="text" autocomplete="off" value={word} onInput={(event) => setWord(event.currentTarget.value)} />
          </Confirm>
        </>
      ) : (
        <p>取り消しと、いますぐの削除ができるのは、アカウントのオーナーだけです。</p>
      )}
      <p>
        <Button disabled={busy} onClick={() => void act('signOut', client.signOut, () => onOut('サインアウトしました。'))}>
          サインアウト
        </Button>
      </p>
      {problem !== undefined && <Problem text={problem} />}
    </Card>
  );
}

interface MembersProps {
  client: AccountClient;
  me: Me;
  /** Undefined until the list is here. */
  members: Member[] | undefined;
  onMembers(members: Member[]): void;
  copy(text: string): Promise<void>;
  onOut(notice?: string): void;
  refused: Refused;
}

/** The members of the account; for an owner also their roles, removing them, and the invite links. */
export function MembersSection({ client, me, members, onMembers, copy, onOut, refused }: MembersProps): JSX.Element {
  const owner = me.role === 'owner';
  const [busy, run] = useBusy();
  const [problem, setProblem] = useState<string>();
  const [invites, setInvites] = useState<Invite[]>([]);
  /** The invite link that was just made: here until the screen is left, and nowhere else. */
  const [link, setLink] = useState<string>();
  /** Whether copying it worked; undefined until it was tried. */
  const [copied, setCopied] = useState<boolean>();
  /** What was done about the board links, or what is to be considered about them. */
  const [notice, setNotice] = useState<string>();
  /** Takes the answer of a request; a refusal is worded. `done`: what is said of it when it worked. */
  const take = <T,>(action: 'members' | 'role' | 'removeMember' | 'revoke' | 'rotate', result: Result<T>, keep: (data: T) => void, done?: (data: T) => string): void => {
    setNotice(result.ok ? done?.(result.data) : undefined);
    if (result.ok) {
      keep(result.data);
      setProblem(undefined);
    } else setProblem(refused(action, result));
  };
  useOnce(() => {
    void client.members().then((result) => take('members', result, onMembers));
    if (owner) void client.invites().then((result) => result.ok && setInvites(result.data));
  });
  const invite = (): Promise<void> =>
    run(async () => {
      const result = await client.createInvite();
      if (!result.ok) return setProblem(refused('invite', result));
      setProblem(undefined);
      setInvites((before) => before.concat(result.data.invite));
      setLink(result.data.url);
      setCopied(undefined);
    });
  const copyLink = (text: string): Promise<void> =>
    copy(text).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  const leave = (): Promise<void> =>
    run(async () => {
      const result = await client.leave();
      if (result.ok) onOut('アカウントから退出しました。');
      else setProblem(refused('leave', result));
    });
  return (
    <Card as="section" aria-labelledby="acct-members">
      <h2 id="acct-members">メンバー</h2>
      <p>このアカウントを一緒に使う人です。オーナーは、メンバーの招待・役割の変更・削除と、ページの読み取り担当の変更、アカウントの削除ができます。メンバーは、自分のページの登録と解除ができます。最大 {MEMBER_LIMIT} 人までです。</p>
      {members === undefined ? (
        problem === undefined && <p class="muted">読み込み中…</p>
      ) : (
        <ul class="acct-list">
          {members.map((member) => (
            <li key={member.id}>
              <div class="acct-item">
                <div class="acct-main">
                  <span>
                    {nameOf(member.name)}
                    {member.id === me.id && '（あなた）'}
                  </span>
                </div>
                <span class="muted">
                  {roleLabel(member.role)}
                  {member.joinedAt !== '' && ` ・ ${formatDateTime(member.joinedAt)} に参加`}
                </span>
                {owner && (
                  <Button disabled={busy} aria-label={`${nameOf(member.name)} を${roleLabel(otherRole(member.role))}にする`} onClick={() => void run(async () => take('role', await client.setRole(member.id, otherRole(member.role)), onMembers))}>
                    {roleLabel(otherRole(member.role))}にする
                  </Button>
                )}
                {owner && member.id !== me.id && (
                  <Confirm
                    label="外す"
                    question={`${nameOf(member.name)} をアカウントから外しますか？`}
                    confirmLabel="アカウントから外す"
                    busy={busy}
                    onConfirm={() => void run(async () => take('removeMember', await client.removeMember(member.id), onMembers, () => REMOVED_NOTICE))}
                  >
                    <p class="muted">外すと、その人はすぐにサインアウトされ、Notion との接続も削除されます。その人が読み取り担当だったページは登録されたまま残りますが、ほかのメンバーが担当を引き継ぐまで読み取られません（14 日で登録が外れます）。</p>
                    {subscribed(me) && <p class="muted">{SUBSCRIPTION_STAYS}</p>}
                  </Confirm>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {owner && (
        <>
          <h3>招待リンク</h3>
          <p class="muted">リンクを受け取った人が Notion でサインインすると、メンバーとして参加します。1 本のリンクは 1 人が 1 回だけ使え、7 日で無効になります。メールは送られません。リンクは、信頼できる方法で本人に渡してください。</p>
          <p>
            <Button disabled={busy} onClick={() => void invite()}>
              招待リンクを作る
            </Button>
          </p>
          {link !== undefined && (
            <div class="ui-confirm" data-framed role="group" aria-label="作成した招待リンク">
              <p>
                <label for="acct-link">このリンクは、いまだけ表示されます（保存されません）</label>
              </p>
              <Stack direction="row" wrap align="center" gap={8}>
                <Input id="acct-link" type="text" readOnly value={link} />
                <Button onClick={() => void copyLink(link)}>
                  コピー
                </Button>
              </Stack>
              {copied === true && <p role="status">コピーしました。</p>}
              {copied === false && <p role="status">コピーできませんでした。リンクを選択してコピーしてください。</p>}
            </div>
          )}
          {invites.length > 0 && (
            <ul class="acct-list" aria-label="有効な招待リンク">
              {invites.map((entry) => (
                <li key={entry.id}>
                  <div class="acct-item">
                    <span class="acct-main">{formatDateTime(entry.expiresAt)} まで有効</span>
                    <Button variant="danger" disabled={busy} aria-label={`${formatDateTime(entry.expiresAt)} まで有効な招待リンクを取り消す`} onClick={() =>
                        void run(async () =>
                          take('revoke', await client.revokeInvite(entry.id), (left) => {
                            setInvites(left);
                            setLink(undefined);
                          }),
                        )
                      }>
                      取り消す
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {owner && (
        <>
          <h3>会議ボードのリンク</h3>
          <p class="muted">会議ボードは、リンクを知っている人なら誰でも開けます。メンバーを外したあとなど、これまでのリンクを使えなくしたいときは、すべての会議ボードのリンクを新しくできます（自動では行われません）。</p>
          <Confirm label="すべての会議ボードのリンクを新しくする" question="すべての会議ボードのリンクを新しくしますか？" confirmLabel="リンクを新しくする" busy={busy} onConfirm={() => void run(async () => take('rotate', await client.rotateLinks(), () => undefined, rotateNotice))}>
            <p class="muted">Notion のページにあるリンクは、新しいものに書き換えられます。古いリンクでは開けなくなります（開いている人は、新しいリンクで開き直す必要があります）。読み取り担当がいないページの会議ボードも、古いリンクでは開けなくなります。新しいリンクは、読み取り担当が決まってから Notion のページに書き込まれます。</p>
          </Confirm>
        </>
      )}
      {notice !== undefined && (
        <Notice tone="success" role="status">
          {notice}
        </Notice>
      )}
      {members !== undefined && members.length > 1 && (
        <Confirm label="このアカウントから退出する" question="このアカウントから退出しますか？" confirmLabel="退出する" busy={busy} onConfirm={() => void leave()}>
          <p class="muted">退出すると、すぐにサインアウトされ、Notion との接続も削除されます。あなたが読み取り担当のページは、ほかのメンバーが引き継ぐまで読み取られません。退出後にサインインすると、あなた用の新しいアカウントができます。</p>
          {subscribed(me) && <p class="muted">{SUBSCRIPTION_STAYS}</p>}
        </Confirm>
      )}
      {problem !== undefined && <Problem text={problem} />}
    </Card>
  );
}
