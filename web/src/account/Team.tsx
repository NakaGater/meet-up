/**
 * The parts of the account screen that are about the team: its members and invitations, the view while the
 * deletion of the account is scheduled, and what an invite link opens.
 *
 * Like the rest of the screen: everything the API says is rendered as text, nothing is kept in the browser
 * (an invite link is shown once, in the page, and can be copied), and no link is made from data.
 */
import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import { t } from '../i18n/lang.js';
import { formatDateTime } from '../time.js';
import { MEMBER_LIMIT, authorizeHref, boardsLabel, dayLabel, failureText, isDeleteWord, roleLabel, rotateNotice, subscribed, subscriptionStays } from './account.js';
import type { BoardCount, Me, Role } from './account.js';
import type { AccountClient, Invite, Member, Result } from './client.js';
import { Confirm, Problem, useBusy, useOnce, useSaid } from './parts.js';
import type { Refused, Say } from './parts.js';
import { Button } from '../ui/Button.js';
import { Card } from '../ui/Card.js';
import { Input, Select } from '../ui/Field.js';
import { Stack } from '../ui/Stack.js';
import { Notice } from '../ui/Banner.js';

const nameOf = (name: string): string => (name === '' ? t().account.noName : name);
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
  const [problem, setProblem] = useSaid();
  const join = (): Promise<void> =>
    run(async () => {
      const result = await client.beginJoin(invite);
      if (!result.ok) return setProblem(() => failureText('join', result.status, result.code));
      const address = authorizeHref(result.data, origin);
      if (address === undefined) return setProblem(() => failureText('join', 0));
      go(address);
    });
  const words = t().account.invited;
  return (
    <Card as="section" aria-labelledby="acct-join">
      <h2 id="acct-join">{words.heading}</h2>
      <p>{words.what}</p>
      <p>{words.after}</p>
      <p class="muted">{words.ownAccount}</p>
      <Stack direction="row" wrap align="center" gap={8}>
        <Button variant="primary" disabled={busy} onClick={() => void join()}>
          {words.join}
        </Button>
        <Button disabled={busy} onClick={onSkip}>
          {words.skip}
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
  onOut(notice?: Say): void;
  refused: Refused;
}

/** All there is while the deletion of the account is scheduled: when, what is lost, and (for an owner) cancelling or finishing it. */
export function DeletionScheduled({ client, me, deletion, onMe, onOut, refused }: ScheduledProps): JSX.Element {
  const [busy, run] = useBusy();
  const [problem, setProblem] = useSaid();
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
  const words = t().account.deleting;
  return (
    <Card as="section" aria-labelledby="acct-deleting">
      <h2 id="acct-deleting">{words.heading}</h2>
      <dl class="acct-facts">
        <dt>{words.when}</dt>
        <dd>{words.japanTime(dayLabel(deletion.purgeAt))}</dd>
        <dt>{words.lost}</dt>
        <dd>{boardsLabel(deletion)}</dd>
      </dl>
      <p>{words.stopped}</p>
      {me.role === 'owner' ? (
        <>
          <p>{words.cancelNote}</p>
          <Stack direction="row" wrap align="center" gap={8}>
            <Button variant="primary" disabled={busy} onClick={() => void cancel()}>
              {words.cancel}
            </Button>
          </Stack>
          <Confirm label={words.now} question={words.nowQuestion} confirmLabel={words.nowYes} busy={busy} disabled={!isDeleteWord(word)} onConfirm={() => void act('deleteAccount', client.deleteNow, () => onOut(() => t().account.deleting.deleted))}>
            <p>{words.nowConsequence(boardsLabel(deletion))}</p>
            <p>
              <label for="acct-now">{t().account.typeToConfirm(t().account.deleteWord)}</label>
            </p>
            <Input id="acct-now" type="text" autocomplete="off" value={word} onInput={(event) => setWord(event.currentTarget.value)} />
          </Confirm>
        </>
      ) : (
        <p>{words.ownerOnly}</p>
      )}
      <p>
        <Button disabled={busy} onClick={() => void act('signOut', client.signOut, () => onOut(() => t().account.leaving.signedOut))}>
          {t().account.leaving.signOut}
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
  onOut(notice?: Say): void;
  refused: Refused;
}

/** The members of the account; for an owner also their roles, removing them, and the invite links. */
export function MembersSection({ client, me, members, onMembers, copy, onOut, refused }: MembersProps): JSX.Element {
  const owner = me.role === 'owner';
  const [busy, run] = useBusy();
  const [problem, setProblem] = useSaid();
  const [invites, setInvites] = useState<Invite[]>([]);
  /** The invite link that was just made: here until the screen is left, and nowhere else. */
  const [link, setLink] = useState<string>();
  /** Whether copying it worked; undefined until it was tried. */
  const [copied, setCopied] = useState<boolean>();
  /** What was done about the board links, or what is to be considered about them. */
  const [notice, setNotice] = useSaid();
  /** Takes the answer of a request; a refusal is worded. `done`: what is said of it when it worked. */
  const take = <T,>(action: 'members' | 'role' | 'removeMember' | 'revoke' | 'rotate', result: Result<T>, keep: (data: T) => void, done?: (data: T) => string): void => {
    setNotice(result.ok && done ? () => done(result.data) : undefined);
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
      if (result.ok) onOut(() => t().account.members.left);
      else setProblem(refused('leave', result));
    });
  const words = t().account.members;
  const invited = t().account.invites;
  const rotate = t().account.rotate;
  return (
    <Card as="section" aria-labelledby="acct-members">
      <h2 id="acct-members">{words.heading}</h2>
      <p>{words.what(MEMBER_LIMIT)}</p>
      {members === undefined ? (
        problem === undefined && <p class="muted">{t().account.loading}</p>
      ) : (
        <ul class="acct-list">
          {members.map((member) => (
            <li key={member.id}>
              <div class="acct-item">
                <div class="acct-main">
                  <span>
                    {nameOf(member.name)}
                    {member.id === me.id && words.you}
                  </span>
                </div>
                <span class="muted">
                  {roleLabel(member.role)}
                  {member.joinedAt !== '' && words.joined(formatDateTime(member.joinedAt))}
                </span>
                {owner && (
                  <Button disabled={busy} aria-label={words.makeRoleOf(nameOf(member.name), roleLabel(otherRole(member.role)))} onClick={() => void run(async () => take('role', await client.setRole(member.id, otherRole(member.role)), onMembers))}>
                    {words.makeRole(roleLabel(otherRole(member.role)))}
                  </Button>
                )}
                {owner && member.id !== me.id && (
                  <Confirm
                    label={words.remove}
                    question={words.removeQuestion(nameOf(member.name))}
                    confirmLabel={words.removeYes}
                    busy={busy}
                    onConfirm={() => void run(async () => take('removeMember', await client.removeMember(member.id), onMembers, () => t().account.members.removed))}
                  >
                    <p class="muted">{words.removeConsequence}</p>
                    {subscribed(me) && <p class="muted">{subscriptionStays()}</p>}
                  </Confirm>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {owner && (
        <>
          <h3>{invited.heading}</h3>
          <p class="muted">{invited.what}</p>
          <p>
            <Button disabled={busy} onClick={() => void invite()}>
              {invited.create}
            </Button>
          </p>
          {link !== undefined && (
            <div class="ui-confirm" data-framed role="group" aria-label={invited.made}>
              <p>
                <label for="acct-link">{invited.once}</label>
              </p>
              <Stack direction="row" wrap align="center" gap={8}>
                <Input id="acct-link" type="text" readOnly value={link} />
                <Button onClick={() => void copyLink(link)}>
                  {invited.copy}
                </Button>
              </Stack>
              {copied === true && <p role="status">{invited.copied}</p>}
              {copied === false && <p role="status">{invited.copyFailed}</p>}
            </div>
          )}
          {invites.length > 0 && (
            <ul class="acct-list" aria-label={invited.list}>
              {invites.map((entry) => (
                <li key={entry.id}>
                  <div class="acct-item">
                    <span class="acct-main">{invited.until(formatDateTime(entry.expiresAt))}</span>
                    <Button variant="danger" disabled={busy} aria-label={invited.revokeOf(formatDateTime(entry.expiresAt))} onClick={() =>
                        void run(async () =>
                          take('revoke', await client.revokeInvite(entry.id), (left) => {
                            setInvites(left);
                            setLink(undefined);
                          }),
                        )
                      }>
                      {invited.revoke}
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
          <h3>{rotate.heading}</h3>
          <p class="muted">{rotate.what}</p>
          <Confirm label={rotate.action} question={rotate.question} confirmLabel={rotate.yes} busy={busy} onConfirm={() => void run(async () => take('rotate', await client.rotateLinks(), () => undefined, rotateNotice))}>
            <p class="muted">{rotate.consequence}</p>
          </Confirm>
        </>
      )}
      {notice !== undefined && (
        <Notice tone="success" role="status">
          {notice}
        </Notice>
      )}
      {members !== undefined && members.length > 1 && (
        <Confirm label={words.leave} question={words.leaveQuestion} confirmLabel={words.leaveYes} busy={busy} onConfirm={() => void leave()}>
          <p class="muted">{words.leaveConsequence}</p>
          {subscribed(me) && <p class="muted">{subscriptionStays()}</p>}
        </Confirm>
      )}
      {problem !== undefined && <Problem text={problem} />}
    </Card>
  );
}
