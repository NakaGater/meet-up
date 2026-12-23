/**
 * The account screen: who is signed in, the Notion connection, the members of the account, the pages it
 * watches (and who reads each), the meetings made from the pages the person reads, and the ways out (sign
 * out, disconnect Notion, leave, delete the account). An invite link opens it too: then it offers to join.
 *
 * Everything the API says is rendered as text (never as markup); an address of Notion becomes a link only when
 * it is one (`notionHref`). Of the person nothing is kept in the browser (the session is the server's cookie);
 * only the language they chose here is, the same choice as the board's (i18n/lang.ts).
 */
import type { ComponentChildren, JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { useStoreState } from '../hooks.js';
import { LANGUAGES, language, resolveLang, storeLang, storedLang, t } from '../i18n/lang.js';
import type { Lang } from '../i18n/lang.js';
import type { StorageLike } from '../prefs.js';
import { formatDateTime } from '../time.js';
import { PAGE_LIMIT, SIGN_IN_PATH, boardsLabel, failureText, isDeleteWord, notionHref, planLabel, scheduledNotice, stateLabel, viewAfterMe } from './account.js';
import type { Action, BoardCount, Me, View } from './account.js';
import type { AccountClient, Member, MyMeeting, Result, WatchedPage } from './client.js';
import { Confirm, Problem, useBusy, useOnce, useSaid } from './parts.js';
import type { Refused, Say } from './parts.js';
import { PlanSection } from './Plan.js';
import { DeletionScheduled, JoinLanding, MembersSection } from './Team.js';
import { Button, ButtonLink } from '../ui/Button.js';
import { PRODUCT_NAME } from '../ui/brand.js';
import { Card } from '../ui/Card.js';
import { ConfirmGroup } from '../ui/ConfirmGroup.js';
import { Input, Select, SelectField } from '../ui/Field.js';
import { Stack } from '../ui/Stack.js';
import { Notice } from '../ui/Banner.js';
import { Link } from '../ui/Link.js';

interface Props {
  client: AccountClient;
  /** The token of the invite link the page was opened with, if it was. */
  invite?: string | undefined;
  /** What to tell the person of a join that just ended (see `joinNotice`). */
  notice?: Told;
  /** The address of this site (`location.origin`). */
  origin?: string | undefined;
  /** Sends the browser to another address. */
  go?(url: string): void;
  /** Puts text on the clipboard. */
  copy?(text: string): Promise<void>;
  /** The address asked for the plan section (`#plan`): it is brought into view once it is there. */
  revealPlan?: boolean;
  /** What to tell the person who comes back from the payment page (see `checkoutNotice`). */
  checkout?: Told;
  /** The languages the person reads, most wanted first. Absent: the page is in Japanese and offers no switch. */
  languages?(): readonly string[];
  /** Where the chosen language is kept. */
  storage?: StorageLike;
}

/** Something to tell the person: the words, or the way to say them in the page's language (undefined: nothing). */
type Told = string | (() => string | undefined) | undefined;
const said = (told: Told): string | undefined => (typeof told === 'function' ? told() : told);
/** A host that keeps nothing: the same to lang.ts as a storage that is unavailable. */
const noStorage = {} as StorageLike;

/** 日本語 / English, each named in itself, at the foot of the page. */
function LanguageSwitch({ current, onChoose }: { current: Lang; onChoose(lang: Lang): void }): JSX.Element {
  return (
    <SelectField class="acct-lang" id="acct-lang" label={t().account.language} value={current} onChange={(event) => onChoose(event.currentTarget.value as Lang)}>
      {LANGUAGES.map(([lang, name]) => (
        <option key={lang} value={lang} lang={lang}>
          {name}
        </option>
      ))}
    </SelectField>
  );
}

/** A link to Notion when the address is one of Notion's, otherwise the text alone. */
function NotionLink({ href, children }: { href: string; children: ComponentChildren }): JSX.Element {
  const safe = notionHref(href);
  return safe === undefined ? (
    <span>{children}</span>
  ) : (
    <Link href={safe} external>
      {children}
    </Link>
  );
}

const nowhere = (): void => undefined;
const noClipboard = (): Promise<void> => Promise.reject(new Error());

export function AccountPage({ client, invite, notice, origin, go = nowhere, copy = noClipboard, revealPlan = false, checkout, languages, storage = noStorage }: Props): JSX.Element {
  // The language is settled before the first words are drawn.
  useState(() => language.set(resolveLang(storedLang(storage), languages?.() ?? [])));
  const lang = useStoreState(language);
  useEffect(() => {
    if (!languages) return;
    document.documentElement.lang = lang;
    document.title = t().account.title;
  }, [lang]);
  /** The screen as a way to read it, so that its words follow the language. */
  const [shown, setShown] = useState<{ read(): View }>({ read: () => ({ kind: 'loading' }) });
  const view = shown.read();
  /** The invitation the person is asked about, until they answered. */
  const [asked, setAsked] = useState(invite);
  const load = (): void => void client.me().then((result) => setShown({ read: () => viewAfterMe(result) }));
  useOnce(load);
  const frame = (content: ComponentChildren): JSX.Element => (
    <main class="acct">
      <h1>{t().account.title}</h1>
      {content}
      {languages !== undefined && (
        <LanguageSwitch
          current={lang}
          onChoose={(next) => {
            storeLang(storage, next);
            language.set(next);
          }}
        />
      )}
    </main>
  );
  const joined = said(notice);
  if (asked !== undefined) return frame(<JoinLanding client={client} invite={asked} origin={origin} go={go} onSkip={() => setAsked(undefined)} />);
  return frame(
    <>
      {joined !== undefined && (
        <Card role="status">{joined}</Card>
      )}
      {view.kind === 'loading' && <p class="muted">{t().account.loading}</p>}
      {view.kind === 'off' && <p>{t().account.off}</p>}
      {view.kind === 'failed' && (
        <>
          <Problem text={view.text} />
          <Button onClick={() => {
              setShown({ read: () => ({ kind: 'loading' }) });
              load();
            }}>
            {t().common.retry}
          </Button>
        </>
      )}
      {view.kind === 'out' && <SignedOut notice={view.notice} />}
      {view.kind === 'in' && <SignedIn client={client} me={view.me} copy={copy} origin={origin} go={go} revealPlan={revealPlan} checkout={said(checkout)} onMe={(me) => setShown({ read: () => ({ kind: 'in', me }) })} onOut={(why) => setShown({ read: () => ({ kind: 'out', notice: why?.() }) })} />}
    </>,
  );
}

function SignedOut({ notice }: { notice: string | undefined }): JSX.Element {
  const words = t().account.signedOut;
  return (
    <Card as="section" aria-labelledby="acct-in">
      <h2 id="acct-in">{words.heading}</h2>
      {notice !== undefined && <p role="status">{notice}</p>}
      <p>{words.what}</p>
      <p>{words.harmless}</p>
      <p>
        <ButtonLink variant="primary" href={SIGN_IN_PATH}>
          {words.signIn}
        </ButtonLink>
      </p>
    </Card>
  );
}

interface SignedInProps {
  client: AccountClient;
  me: Me;
  copy(text: string): Promise<void>;
  onMe(me: Me): void;
  /** The screen goes back to the signed-out view, with a word on why. */
  onOut(notice?: Say): void;
  revealPlan: boolean;
  origin: string | undefined;
  go(url: string): void;
  checkout: string | undefined;
}

function SignedIn({ client, me, copy, onMe, onOut, revealPlan, origin, go, checkout }: SignedInProps): JSX.Element {
  /** The members of the account: the members card shows them, and a page is handed over to one of them. */
  const [members, setMembers] = useState<Member[]>();
  /** What a failed request does: the session being over ends the screen; any other failure is worded where it happened. */
  const refused = (action: Action, result: Result<unknown> & { ok: false }): Say | undefined => {
    if (result.status === 401) {
      onOut(() => t().account.sessionOver);
      return undefined;
    }
    return () => failureText(action, result.status, result.code);
  };
  // While the deletion is scheduled there is nothing else to see or do.
  if (me.deletion !== undefined) return <DeletionScheduled client={client} me={me} deletion={me.deletion} onMe={onMe} onOut={onOut} refused={refused} />;
  return (
    <>
      <Card as="section" aria-labelledby="acct-who">
        <h2 id="acct-who">{t().account.who.heading}</h2>
        <dl class="acct-facts">
          <dt>{t().account.who.name}</dt>
          <dd>{me.name === '' ? t().account.noName : me.name}</dd>
          <dt>{t().account.who.plan}</dt>
          <dd>{planLabel(me.plan)}</dd>
        </dl>
      </Card>
      <PlanSection client={client} me={me} onMe={onMe} refused={refused} reveal={revealPlan} origin={origin} go={go} checkout={checkout} />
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
  const [problem, setProblem] = useSaid();
  const disconnect = (): Promise<void> =>
    run(async () => {
      const result = await client.disconnectNotion();
      if (result.ok) onMe({ ...me, notionConnected: false });
      else setProblem(refused('disconnect', result));
    });
  const words = t().account.connection;
  return (
    <Card as="section" aria-labelledby="acct-conn">
      <h2 id="acct-conn">{words.heading}</h2>
      <p>
        {words.state}<strong>{me.notionConnected ? words.on : words.off}</strong>
      </p>
      {!me.notionConnected && <p>{words.unread}</p>}
      <Stack direction="row" wrap align="center" gap={8}>
        <ButtonLink href={SIGN_IN_PATH}>
          {me.notionConnected ? words.reconnect : words.connect}
        </ButtonLink>
        {me.notionConnected && (
          <Confirm label={words.disconnect} question={words.question} confirmLabel={words.disconnect} busy={busy} onConfirm={() => void disconnect()}>
            <p class="muted">{words.consequence}</p>
          </Confirm>
        )}
      </Stack>
      {problem !== undefined && <Problem text={problem} />}
    </Card>
  );
}

function PagesSection({ client, me, members, refused }: { client: AccountClient; me: Me; members: Member[]; refused: Refused }): JSX.Element {
  const [pages, setPages] = useState<WatchedPage[]>();
  const [typed, setTyped] = useState('');
  const [busy, run] = useBusy();
  const [problem, setProblem] = useSaid();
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
  const words = t().account.pages;
  return (
    <Card as="section" aria-labelledby="acct-pages">
      <h2 id="acct-pages">{words.heading}</h2>
      <p>{words.what(PRODUCT_NAME, PAGE_LIMIT)}</p>
      <p class="muted">{words.reader}</p>
      <form class="acct-add" onSubmit={(event) => void add(event)}>
        <label for="acct-page">{words.field}</label>
        <Stack direction="row" wrap align="center" gap={8}>
          <Input id="acct-page" type="text" autocomplete="off" value={typed} onInput={(event) => setTyped(event.currentTarget.value)} />
          <Button variant="primary" type="submit" disabled={busy || typed.trim() === ''}>
            {words.add}
          </Button>
        </Stack>
      </form>
      {problem !== undefined && <Problem text={problem} />}
      {pages === undefined ? (
        problem === undefined && <p class="muted">{t().account.loading}</p>
      ) : pages.length === 0 ? (
        <p class="muted">{words.empty}</p>
      ) : (
        <ul class="acct-list">
          {pages.map((page) => (
            <li key={page.pageId}>
              <div class="acct-item">
                <div class="acct-main">
                  <NotionLink href={page.notionUrl}>{page.title ?? words.untitled}</NotionLink>
                  <span class="muted acct-id">{page.pageId}</span>
                </div>
                <span class="muted">
                  {words.line(formatDateTime(page.createdAt), page.readerId === '' ? words.noReader : page.readerId === me.id ? words.you : page.readerName === '' ? t().account.noName : page.readerName)}
                </span>
                {owner ? (
                  <Button disabled={busy} aria-label={words.changeReaderOf(page.pageId)} onClick={() => setHanding(page.pageId)}>
                    {words.changeReader}
                  </Button>
                ) : (
                  page.readerId !== me.id && (
                    <Button disabled={busy} aria-label={words.takeOf(page.pageId)} onClick={() => void hand(page.pageId, me.id)}>
                      {words.take}
                    </Button>
                  )
                )}
                {(owner || page.readerId === me.id) && removing !== page.pageId && (
                  <Button variant="danger" disabled={busy} aria-label={words.removeOf(page.pageId)} onClick={() => setRemoving(page.pageId)}>
                    {words.remove}
                  </Button>
                )}
              </div>
              {page.needsReader && (
                <Notice tone="danger" role="status">
                  {words.notRead}
                </Notice>
              )}
              {handing === page.pageId && (
                <div class="ui-confirm" data-framed role="group" aria-label={words.handOver}>
                  <p>
                    <label for="acct-reader">{words.handOverField}</label>
                  </p>
                  <p class="muted">{words.handOverNote}</p>
                  <Stack direction="row" wrap align="center" gap={8}>
                    <Select id="acct-reader" value={target} onChange={(event) => setTarget(event.currentTarget.value)}>
                      {members.map((member) => (
                        <option key={member.id} value={member.id}>
                          {member.name === '' ? t().account.noName : member.name}
                        </option>
                      ))}
                    </Select>
                    <Button variant="primary" disabled={busy} onClick={() => void hand(page.pageId, target)}>
                      {words.handOverYes}
                    </Button>
                    <Button disabled={busy} onClick={() => setHanding(undefined)}>
                      {t().common.never}
                    </Button>
                  </Stack>
                </div>
              )}
              {removing === page.pageId && (
                <ConfirmGroup label={words.removeGroup} framed confirmLabel={words.removeYes} busy={busy} onConfirm={() => void remove(page.pageId)} onCancel={() => setRemoving(undefined)}>
                  <p>{words.removeQuestion}</p>
                </ConfirmGroup>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function MeetingsSection({ client, refused }: { client: AccountClient; refused: Refused }): JSX.Element {
  const [meetings, setMeetings] = useState<MyMeeting[]>([]);
  const [next, setNext] = useState<string>();
  /** The first page: on its way, failed, or here. */
  const [first, setFirst] = useState<'loading' | 'failed' | 'done'>('loading');
  const [busy, run] = useBusy();
  const [problem, setProblem] = useSaid();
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
  const words = t().account.meetings;
  return (
    <Card as="section" aria-labelledby="acct-meetings">
      <h2 id="acct-meetings">{words.heading}</h2>
      <p>{words.what}</p>
      {problem !== undefined && <Problem text={problem} />}
      {first === 'loading' && <p class="muted">{t().account.loading}</p>}
      {first === 'done' && meetings.length === 0 && <p class="muted">{words.empty}</p>}
      {meetings.length > 0 && (
        <ul class="acct-list">
          {meetings.map((meeting) => (
            <li key={meeting.id}>
              <div class="acct-item">
                <div class="acct-main">
                  <NotionLink href={meeting.notionUrl}>{meeting.title === '' ? words.untitled : meeting.title}</NotionLink>
                </div>
                <span class="muted">
                  {stateLabel(meeting.state)}{t().account.dot}{formatDateTime(meeting.createdAt)}
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}
      {first === 'failed' && (
        <p>
          <Button disabled={busy} onClick={() => void more(undefined)}>
            {t().common.retry}
          </Button>
        </p>
      )}
      {next !== undefined && (
        <p>
          <Button disabled={busy} onClick={() => void more(next)}>
            {words.more}
          </Button>
        </p>
      )}
    </Card>
  );
}

function LeaveSection({ client, me, onOut, refused }: { client: AccountClient; me: Me; onOut(notice?: Say): void; refused: Refused }): JSX.Element {
  const [busy, run] = useBusy();
  const [problem, setProblem] = useSaid();
  const [word, setWord] = useState('');
  /** How many boards the deletion would lose, once the server said. */
  const [count, setCount] = useState<Result<BoardCount>>();
  const signOut = (): Promise<void> =>
    run(async () => {
      const result = await client.signOut();
      if (result.ok) onOut(() => t().account.leaving.signedOut);
      else setProblem(refused('signOut', result));
    });
  const preview = (): void =>
    void client.deletionPreview().then(setCount);
  const deleteAccount = (): Promise<void> =>
    run(async () => {
      const result = await client.deleteAccount();
      if (result.ok) onOut(() => scheduledNotice(result.data));
      else setProblem(refused('deleteAccount', result));
    });
  const words = t().account.leaving;
  return (
    <Card as="section" aria-labelledby="acct-leave">
      <h2 id="acct-leave">{words.heading}</h2>
      <p>
        <Button disabled={busy} onClick={() => void signOut()}>
          {words.signOut}
        </Button>
      </p>
      {me.role === 'owner' ? (
        <Confirm label={words.remove} question={words.question} confirmLabel={words.yes} busy={busy} disabled={!isDeleteWord(word)} onAsk={preview} onConfirm={() => void deleteAccount()}>
          <p>{words.consequence}</p>
          {count !== undefined &&
            (count.ok ? (
              <p>
                <strong>{words.lost(boardsLabel(count.data))}</strong>
              </p>
            ) : (
              <p class="muted">{words.unknown}</p>
            ))}
          <p>
            <label for="acct-word">{t().account.typeToConfirm(t().account.deleteWord)}</label>
          </p>
          <Input id="acct-word" type="text" autocomplete="off" value={word} onInput={(event) => setWord(event.currentTarget.value)} />
        </Confirm>
      ) : (
        <p class="muted">{words.ownerOnly}</p>
      )}
      {problem !== undefined && <Problem text={problem} />}
    </Card>
  );
}
