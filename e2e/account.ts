/**
 * A1: the account screen (web/account.html), driven in the browser the way a person uses it: sign in with
 * Notion (the simulated one), land on the account page, see who is signed in, register a page by its URL, see
 * it listed, remove it after the confirmation, sign out and see the signed-out view. Also: the page opens
 * from the "connected" page, and is served with the policy of the site's other pages (a script blocked by it
 * would be a console error, which fails a scenario).
 *
 * A2: the usage limit of the free plan as people see it: the sixth meeting of the month gets its board with
 * the AI stopped, the board says why, and the account screen says that the limit is reached.
 *
 * A3: a team. The owner registers a page and makes an invite link; a second person opens it, signs in with
 * Notion and is a member: they see that the page is registered and who reads it, and nothing of its meeting.
 * They take the page over (it is read with THEIR connection from then on, and its meeting is in their list,
 * no longer in the first person's); the first person makes them an owner and leaves; the page is still read.
 * Then the deletion of the account: scheduled, shown to the owner who signs in again, and cancelled.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { check, equal, eventually, http, visible } from './harness.js';
import type { BoardLink, Line, Page } from './harness.js';
import { dev, signInInBrowser } from './oauth.js';
import { SHOTS } from './shots.js';
import { BASE, LINE, boardWhere, cardOf, lines, parseBoardUrl, snapshot, type Scenario } from './world.js';

export const account: Scenario[] = [
  {
    id: 'A1',
    title: 'account screen: sign in, see who is signed in, register a page, remove it, sign out',
    async run(env) {
      const workspace = randomUUID();
      const user = randomUUID();
      // The refusals this scenario provokes on purpose: nobody signed in (the signed-out view asks who it is), a page that cannot be read.
      env.allowConsole(/status of (401|404)/);

      // --- Not signed in: the screen explains and offers the way in.
      const visitor = await env.open(`${BASE}/account.html`, { board: false });
      await visible(visitor.getByRole('heading', { level: 2, name: 'サインインしていません' }), 'the signed-out view');
      equal(await visitor.getByRole('link', { name: 'Notion でサインイン' }).getAttribute('href'), '/oauth/notion/start', 'the way in is the sign-in route of this site');

      // --- Sign in; the page the sign-in ends on leads to the account screen.
      const context = await env.context();
      const connected = await signInInBrowser(env, context, workspace, user);
      equal(connected.url(), `${BASE}/connected.html`, 'the sign-in ends on the "connected" page');
      await connected.getByRole('link', { name: 'アカウント画面を開く' }).click();
      await connected.waitForURL(`${BASE}/account.html`);
      await visible(connected.getByRole('heading', { level: 2, name: 'サインイン中' }), 'the signed-in view');
      await visible(connected.getByText('simulated user', { exact: true }), 'the name Notion gave');
      await visible(connected.getByText('無料プラン', { exact: true }), 'the plan');
      await visible(connected.getByText('接続されています', { exact: true }), 'the Notion connection');
      await visible(connected.getByText('登録したページはまだありません。'), 'no page is registered yet');
      await visible(connected.getByText(/まだ会議がありません/), 'no meeting yet');

      // --- A page that the connection cannot read says what to do.
      const box = connected.getByLabel('Notion ページの URL または ID');
      await box.fill(randomUUID());
      await connected.getByRole('button', { name: '登録', exact: true }).click();
      await visible(connected.getByRole('alert').filter({ hasText: '共有' }), 'the page that cannot be read is explained');

      // --- Register a page by pasting its URL.
      const { pageId } = await dev('/dev/meetings', { workspace, title: '定例' });
      await box.fill(`https://www.notion.so/Weekly-${pageId.replaceAll('-', '')}`);
      await connected.getByRole('button', { name: '登録', exact: true }).click();
      const open = connected.getByRole('link', { name: 'Notion のページを開く' });
      await visible(open, 'the page appears in the list');
      equal(await open.getAttribute('href'), `https://www.notion.so/${pageId.replaceAll('-', '')}`, 'it links to the page at Notion');
      equal(await open.getAttribute('rel'), 'noopener noreferrer', 'without handing Notion this page');
      equal(await box.inputValue(), '', 'the box is empty again');
      equal(((await http('GET', `${BASE}/api/watched-pages`, undefined, {})).status), 401, 'the list is not open to anybody without the session');

      mkdirSync(SHOTS, { recursive: true });
      await connected.setViewportSize({ width: 720, height: 900 });
      await connected.screenshot({ path: `${SHOTS}/account.png`, fullPage: true });

      // --- Remove it, after the confirmation.
      await connected.getByRole('button', { name: /の登録を外す$/ }).click();
      await visible(connected.getByText('このページの登録を外しますか？', { exact: false }), 'the confirmation');
      await connected.getByRole('button', { name: 'やめる' }).click();
      await visible(open, 'the page is still there after "やめる"');
      await connected.getByRole('button', { name: /の登録を外す$/ }).click();
      await connected.getByRole('button', { name: '外す', exact: true }).click();
      await visible(connected.getByText('登録したページはまだありません。'), 'the page is gone');
      const listed = await eventually('the server agrees', () => connected.evaluate(async () => (await (await fetch('/api/watched-pages')).json()).pages.length), (count) => count === 0);
      equal(listed, 0, 'the account watches no page');

      // --- Sign out.
      await connected.getByRole('button', { name: 'サインアウト', exact: true }).click();
      await visible(connected.getByRole('heading', { level: 2, name: 'サインインしていません' }), 'the signed-out view after signing out');
      await visible(connected.getByText('サインアウトしました。'), 'a word on it');
      equal(await connected.evaluate(async () => (await fetch('/api/me')).status), 401, 'the session is over');
      check(!(await context.cookies()).some((cookie: { name: string }) => cookie.name === '__Host-meetup-session'), 'the session cookie is gone');
      equal(await connected.evaluate(() => JSON.stringify([localStorage.length, sessionStorage.length])), '[0,0]', 'nothing is kept in the browser');
    },
  },
  {
    id: 'A2',
    title: 'usage limit: the sixth meeting of a free account in a month gets its board with the AI stopped; the board and the account screen say so',
    async run(env) {
      const workspace = randomUUID();
      const user = randomUUID();
      const context = await env.context();
      const screen = await signInInBrowser(env, context, workspace, user);
      await screen.goto(`${BASE}/account.html`);
      await visible(screen.getByText('今月の会議', { exact: false }).first(), 'the account screen shows the meetings of the month');

      // --- Six meeting notes start in the page the person registered, one after the other.
      const linksIn = async (): Promise<BoardLink[]> => (await dev('/dev/workspace/state', { workspace })).boardLinks as BoardLink[];
      const first = await dev('/dev/meetings', { workspace, title: '1 回目の会議' });
      await screen.getByLabel('Notion ページの URL または ID').fill(first.pageId);
      await screen.getByRole('button', { name: '登録', exact: true }).click();
      await visible(screen.getByRole('link', { name: 'Notion のページを開く' }), 'the page is registered');
      const blocks: string[] = [first.blockId];
      for (let n = 1; n <= 6; n += 1) {
        if (n > 1) blocks.push((await dev('/dev/meetings', { workspace, pageId: first.pageId, title: `${n} 回目の会議` })).blockId);
        await dev('/dev/webhook', { pageId: first.pageId, workspace });
        await eventually(`the board link of meeting ${n}`, linksIn, (links) => links.length === n);
      }
      const links = await linksIn();
      const linkOf = (n: number): BoardLink => links.find((link) => link.blockId === blocks[n - 1]) as BoardLink;

      // --- The fifth is within the plan; the sixth has its board and link all the same, with the AI stopped from the start.
      const NOTICE = 'このアカウントの今月の利用上限に達したため、AI による整理を停止しました。手作業での編集は続けられます。';
      equal((await snapshot(parseBoardUrl(linkOf(5).url))).meeting.aiPaused, '', 'the AI works on the fifth meeting');
      const sixth = parseBoardUrl(linkOf(6).url);
      equal([(await snapshot(sixth)).meeting.status, (await snapshot(sixth)).meeting.aiPaused], ['live', 'plan'], 'the sixth meeting is live, its AI stopped at the limit of the plan');
      const board = await env.open(linkOf(6).url, { name: '佐藤', view: 'outline' });
      await visible(board.getByText(NOTICE), 'the board of the sixth meeting says why the AI is stopped');
      const within = await env.open(linkOf(5).url, { name: '佐藤', view: 'outline' });
      await visible(within.getByRole('banner').getByRole('heading', { name: '5 回目の会議', level: 1 }), 'the board of the fifth meeting');
      equal(await within.getByText(NOTICE).count(), 0, 'the board of the fifth meeting has no such notice');

      // --- The account screen says that the limit of the month is reached.
      await screen.reload();
      await visible(screen.getByRole('status').filter({ hasText: '今月の会議数の上限に達しました' }), 'the account screen says the limit is reached');

      for (const blockId of blocks) await dev('/dev/end', { workspace, blockId });
    },
  },
  {
    id: 'A3',
    title: 'a team: the owner invites, a second person joins and takes a page over, the first person leaves and the page is still read; the deletion of the account is scheduled and cancelled',
    async run(env) {
      const workspace = randomUUID();
      const [ann, bob] = [randomUUID(), randomUUID()];
      // The refusal this scenario provokes on purpose: an invite link that was used already; and nobody is signed in after leaving.
      env.allowConsole(/status of (401|404)/);
      const linksIn = async (): Promise<BoardLink[]> => (await dev('/dev/workspace/state', { workspace })).boardLinks as BoardLink[];
      const meetingsOf = (page: Page): Promise<string[]> => page.evaluate(async () => (await (await fetch('/api/my/meetings')).json()).meetings.map((meeting: { title: string }) => meeting.title));

      // --- Ann signs in, registers a page, and a meeting note in it gets its board.
      const contextA = await env.context();
      const screenA = await signInInBrowser(env, contextA, workspace, ann);
      await screenA.goto(`${BASE}/account.html`);
      const note = await dev('/dev/meetings', { workspace, title: 'チームの定例' });
      await screenA.getByLabel('Notion ページの URL または ID').fill(note.pageId);
      await screenA.getByRole('button', { name: '登録', exact: true }).click();
      await visible(screenA.getByText('読み取り担当：あなた', { exact: false }), 'Ann is the reader of the page she registered');
      await dev('/dev/webhook', { pageId: note.pageId, workspace });
      const [link] = await eventually('the board link', linksIn, (links) => links.length === 1);
      const meeting = parseBoardUrl((link as BoardLink).url);
      equal(await meetingsOf(screenA), ['チームの定例'], 'Ann finds the meeting among her own');

      // --- Ann makes an invite link: it is shown once, in the page, and can be copied.
      await screenA.getByRole('button', { name: '招待リンクを作る' }).click();
      const invite: string = await screenA.getByLabel('このリンクは、いまだけ表示されます（保存されません）').inputValue();
      const token = invite.split('#join=')[1] ?? '';
      check(invite.startsWith(`${BASE}/account.html#join=`) && token.length >= 32, 'the invite link leads to the account page of this site, with a token of at least 192 bits in its fragment');
      await screenA.getByRole('button', { name: 'コピー', exact: true }).click();
      await visible(screenA.getByText('コピーしました。'), 'the link was copied');
      equal(await screenA.evaluate(() => navigator.clipboard.readText()), invite, 'the clipboard holds the link');
      equal(await screenA.evaluate(() => JSON.stringify([localStorage.length, sessionStorage.length])), '[0,0]', 'and the browser keeps it nowhere');

      // --- Bob opens the link, signs in with Notion and is a member. (The simulated Notion is told who consents through its query.)
      const contextB = await env.context();
      const asUser = (user: string) => (route: { request(): { url(): string }; continue(options: { url: string }): Promise<void> }) => route.continue({ url: `${route.request().url()}&workspace=${workspace}&user=${user}` });
      await contextB.route('**/dev/notion/oauth/authorize*', asUser(bob));
      const screenB = await env.open(invite, { context: contextB, board: false });
      await visible(screenB.getByRole('heading', { level: 2, name: 'チームへの招待' }), 'the invite link opens what joining means');
      equal(screenB.url(), `${BASE}/account.html`, 'the token is taken out of the address at once');
      await screenB.getByRole('button', { name: 'Notion でサインインして参加する' }).click();
      await visible(screenB.getByRole('status').filter({ hasText: 'チームのアカウントに参加しました。' }), 'Bob joined');
      equal(screenB.url(), `${BASE}/account.html`, 'and the address says nothing of it any more');
      for (const request of await env.recorded()) check(!request.url.includes(token), `no request carries the invite token in its address: ${new URL(request.url).pathname}`);
      const [meA, meB] = [await screenA.evaluate(async () => (await (await fetch('/api/me')).json())), await screenB.evaluate(async () => (await (await fetch('/api/me')).json()))];
      equal([meB.account.id, meB.account.role, meB.user.id], [meA.account.id, 'member', bob], "Bob is a member of Ann's account");
      await visible(screenB.getByRole('region', { name: 'メンバー' }).getByRole('listitem').nth(1), 'Bob sees the two members');

      // --- Bob sees that the page is registered and who reads it; nothing of its meeting.
      await visible(screenB.getByRole('link', { name: 'Notion のページを開く' }), 'the page of the account');
      await visible(screenB.getByText('読み取り担当：simulated user', { exact: false }), 'and the name of its reader');
      equal(await meetingsOf(screenB), [], "the meeting of the page Ann reads is not in Bob's list");
      check(!(await screenB.content()).includes('チームの定例'), 'and its title is nowhere on his screen');

      // --- The link was for one person, once.
      const late = await env.open(invite, { board: false });
      await late.getByRole('button', { name: 'Notion でサインインして参加する' }).click();
      await visible(late.getByRole('alert').filter({ hasText: 'この招待リンクは使えません' }), 'a second use of the link is refused');

      // --- Bob takes the page over: it is read with his connection, and its meeting is his to list, not Ann's.
      await screenB.getByRole('button', { name: /を自分が担当する$/ }).click();
      await visible(screenB.getByText('読み取り担当：あなた', { exact: false }), 'Bob is the reader now');
      equal([await meetingsOf(screenB), await meetingsOf(screenA)], [['チームの定例'], []], "the meeting is in Bob's list and no longer in Ann's");

      // --- Ann makes Bob an owner (an account needs one) and leaves.
      await screenA.reload();
      await screenA.getByRole('button', { name: 'simulated user をオーナーにする' }).click();
      await visible(screenA.getByRole('button', { name: 'simulated user をメンバーにする' }).nth(1), 'both are owners');
      await screenA.getByRole('button', { name: 'このアカウントから退出する' }).click();
      await screenA.getByRole('button', { name: '退出する', exact: true }).click();
      await visible(screenA.getByText('アカウントから退出しました。'), 'Ann left');
      equal(await screenA.evaluate(async () => (await fetch('/api/me')).status), 401, 'and is signed out');

      // --- The page is still read: what is said in it becomes cards, with Bob's connection.
      for (const line of lines(1, LINE.issue1) as Line[]) await dev('/dev/transcript', { workspace, blockId: note.blockId, ...line });
      await boardWhere(meeting, 'the lines said after Ann left digested', cardOf(LINE.issue1));
      await screenB.reload();
      await visible(screenB.getByText('読み取り担当：あなた', { exact: false }), 'the page is still registered, read by Bob');
      equal(await screenB.getByRole('region', { name: 'メンバー' }).getByRole('listitem').count(), 1, 'Bob is the only member');
      equal(await screenB.getByText('いま読み取られていません', { exact: false }).count(), 0, 'no page needs a reader');
      await dev('/dev/end', { workspace, blockId: note.blockId });
      await boardWhere(meeting, 'the meeting ended', (found) => found.meeting.status === 'ended');

      // --- Bob schedules the deletion of the account: he is told how many boards it loses, and is signed out.
      await screenB.getByRole('button', { name: 'アカウントを削除する' }).click();
      await visible(screenB.getByText('失われる会議ボード：1 件'), 'the number of boards that would be lost');
      await screenB.getByLabel('確認のため「削除」と入力してください').fill('削除');
      await screenB.getByRole('button', { name: '削除を予約する' }).click();
      await visible(screenB.getByRole('status').filter({ hasText: 'アカウントの削除を予約しました。' }), 'the deletion is scheduled');
      equal(await screenB.evaluate(async () => (await fetch('/api/me')).status), 401, 'everybody is signed out');
      equal((await snapshot(meeting)).meeting.title, 'チームの定例', 'the board still opens by its link');

      // --- Signing in again shows only the scheduled deletion; cancelling it gives the account back.
      const again = await signInInBrowser(env, contextB, workspace, bob);
      await again.goto(`${BASE}/account.html`);
      await visible(again.getByRole('heading', { level: 2, name: 'アカウントの削除が予約されています' }), 'the scheduled deletion');
      equal(await again.getByRole('region').count(), 1, 'and nothing else');
      await visible(again.getByText('1 件', { exact: true }), 'with the number of boards');
      await again.getByRole('button', { name: '削除を取り消す' }).click();
      await visible(again.getByRole('heading', { level: 2, name: 'サインイン中' }), 'the account is back');
      await visible(again.getByText('読み取り担当：あなた', { exact: false }), 'with its page, read by Bob');
      equal(await meetingsOf(again), ['チームの定例'], 'and its meeting');
    },
  },
];
