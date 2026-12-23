import { describe, expect, it } from 'vitest';
import { createAccountClient } from './client.js';
import type { FetchLike } from './client.js';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  credentials: string;
  body?: string;
}

/** A server that answers each request with the next of `answers` (status and body; a body of `Error` makes json() throw). */
function server(...answers: Array<[number, unknown]>): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  let at = 0;
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, ...init });
      const [status, body] = answers[at++] ?? [500, {}];
      if (body === 'offline') throw new TypeError('network');
      return {
        status,
        json: async () => {
          // A 204 has no body to read, as at a real server.
          if (body === 'garbage' || status === 204) throw new SyntaxError('bad json');
          return body;
        },
      };
    },
  };
}

const PAGE = { pageId: '0123456789abcdef0123456789abcdef'.replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5'), notionUrl: 'https://www.notion.so/0123', readerId: 'u1', readerName: '田中', needsReader: false, extra: 'x', createdAt: '2026-12-01T00:00:00.000Z' };
const ME = { account: { id: 'o', plan: 'free', role: 'owner' }, user: { id: 'u', name: '田中' }, notion: { connected: true } };

describe('the account client: requests', () => {
  it('reads without the header of a write, from this site with its cookie', async () => {
    const s = server([200, ME], [200, { pages: [] }], [200, { meetings: [] }]);
    const client = createAccountClient(s.fetch);
    await client.me();
    await client.watchedPages();
    await client.meetings();
    expect(s.calls).toEqual([
      { url: '/api/me', method: 'GET', headers: {}, credentials: 'same-origin' },
      { url: '/api/watched-pages', method: 'GET', headers: {}, credentials: 'same-origin' },
      { url: '/api/my/meetings', method: 'GET', headers: {}, credentials: 'same-origin' },
    ]);
  });
  it('sends the CSRF header with every write', async () => {
    const s = server([200, { pages: [PAGE] }], [200, { pages: [] }], [204, null], [204, null], [200, { deletion: { scheduledAt: 'a', purgeAt: 'b' }, boards: 3, more: false }]);
    const client = createAccountClient(s.fetch);
    await client.addPage('https://www.notion.so/x');
    await client.removePage(PAGE.pageId);
    expect(await client.signOut()).toEqual({ ok: true, data: null });
    expect(await client.disconnectNotion()).toEqual({ ok: true, data: null });
    expect(await client.deleteAccount()).toStrictEqual({ ok: true, data: { purgeAt: 'b', boards: 3, more: false } });
    expect(s.calls.map((call) => [call.method, call.url, call.headers['X-Requested-With'], call.credentials])).toEqual([
      ['POST', '/api/watched-pages', 'meetup', 'same-origin'],
      ['DELETE', `/api/watched-pages/${PAGE.pageId}`, 'meetup', 'same-origin'],
      ['POST', '/api/session/sign-out', 'meetup', 'same-origin'],
      ['DELETE', '/api/connections/notion', 'meetup', 'same-origin'],
      ['DELETE', '/api/account', 'meetup', 'same-origin'],
    ]);
  });
  it('sends the page typed as JSON, as typed', async () => {
    const s = server([200, { pages: [] }]);
    await createAccountClient(s.fetch).addPage(' https://www.notion.so/x ');
    expect(s.calls[0]?.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(s.calls[0]?.body ?? '')).toEqual({ page: ' https://www.notion.so/x ' });
  });
  it('sends no body and no content type when there is nothing to send', async () => {
    const s = server([204, null]);
    await createAccountClient(s.fetch).signOut();
    expect(s.calls[0]).not.toHaveProperty('body');
    expect(s.calls[0]?.headers).not.toHaveProperty('Content-Type');
  });
  it('escapes the id of a page and the cursor it sends', async () => {
    const s = server([200, { pages: [] }], [200, { meetings: [] }]);
    const client = createAccountClient(s.fetch);
    await client.removePage('a/b?c');
    await client.meetings('x y&z=1');
    expect(s.calls.map((call) => call.url)).toEqual(['/api/watched-pages/a%2Fb%3Fc', '/api/my/meetings?cursor=x%20y%26z%3D1']);
  });
});

describe('the account client: answers', () => {
  it('reads who is signed in', async () => {
    expect(await createAccountClient(server([200, ME]).fetch).me()).toStrictEqual({ ok: true, data: { id: 'u', name: '田中', plan: 'free', role: 'owner', notionConnected: true } });
  });
  it('reads the usage of the month with the limits the plan has', async () => {
    const me = async (usage: unknown) => {
      const result = await createAccountClient(server([200, { ...ME, account: { ...ME.account, usage } }]).fetch).me();
      return result.ok ? result.data.usage : 'refused';
    };
    const END = '2026-01-31T15:00:00.000Z';
    expect(await me({ usedSeconds: 120, meetingsUsed: 2, meetingsLimit: 5, periodEnd: END })).toStrictEqual({ usedSeconds: 120, meetingsUsed: 2, meetingsLimit: 5, periodEnd: END });
    expect(await me({ usedSeconds: 0, limitSeconds: 36_000, periodEnd: END, more: 'x' })).toStrictEqual({ usedSeconds: 0, limitSeconds: 36_000, periodEnd: END });
    expect(await me({ usedSeconds: 7, periodEnd: END })).toStrictEqual({ usedSeconds: 7, periodEnd: END });
    // A limit that is not a count is left out; the rest is shown.
    expect(await me({ usedSeconds: 7, limitSeconds: '10', meetingsUsed: -1, meetingsLimit: Number.NaN, periodEnd: END })).toStrictEqual({ usedSeconds: 7, periodEnd: END });
    expect(await me({ usedSeconds: 7, limitSeconds: null, meetingsUsed: null, meetingsLimit: '5', periodEnd: END })).toStrictEqual({ usedSeconds: 7, periodEnd: END });
    // Usage that cannot be read is no usage: who is signed in is shown all the same.
    for (const usage of [undefined, null, 'x', 7, [], { periodEnd: END }, { usedSeconds: '7', periodEnd: END }, { usedSeconds: -1, periodEnd: END }, { usedSeconds: 7 }, { usedSeconds: 7, periodEnd: 5 }]) {
      expect(await me(usage)).toBeUndefined();
    }
  });
  it('reads what the server warns of shortly before a limit, when it is a warning it knows', async () => {
    const warning = async (value: unknown) => {
      const result = await createAccountClient(server([200, { ...ME, account: { ...ME.account, usage: { usedSeconds: 1, periodEnd: 'e', warning: value } } }]).fetch).me();
      return result.ok ? result.data.usage : 'refused';
    };
    for (const known of ['one_left', 'last_one', 'hours']) expect(await warning(known)).toStrictEqual({ usedSeconds: 1, periodEnd: 'e', warning: known });
    for (const other of ['', 'soon', 7, null, undefined]) expect(await warning(other)).toStrictEqual({ usedSeconds: 1, periodEnd: 'e' });
  });
  it('reads the address left for the plan announcement as the server shows it, and none when it cannot be read', async () => {
    const interest = async (planInterest: unknown) => {
      const result = await createAccountClient(server([200, { ...ME, planInterest }]).fetch).me();
      return result.ok ? ('planInterest' in result.data ? result.data.planInterest : 'none') : 'refused';
    };
    const AT = '2026-12-01T00:00:00.000Z';
    expect(await interest({ email: 'a***@example.com', plan: 'team', registeredAt: AT, more: 1 })).toStrictEqual({ email: 'a***@example.com', registeredAt: AT, plan: 'team' });
    expect(await interest({ email: 'a***@example.com', registeredAt: AT })).toStrictEqual({ email: 'a***@example.com', registeredAt: AT });
    expect(await interest({ email: 'a***@example.com', plan: 7, registeredAt: AT })).toStrictEqual({ email: 'a***@example.com', registeredAt: AT });
    for (const unreadable of [undefined, null, 'x', [], { email: 7, registeredAt: AT }, { email: 'a***@example.com' }, { registeredAt: AT }, { email: 'a***@example.com', registeredAt: 5 }]) expect(await interest(unreadable)).toBe('none');
  });
  it('reads the state of the billing while the server says one: present means that payments are taken', async () => {
    const billing = async (value: unknown) => {
      const result = await createAccountClient(server([200, value === 'absent' ? ME : { ...ME, billing: value }]).fetch).me();
      return result.ok ? ('billing' in result.data ? result.data.billing : 'off') : 'refused';
    };
    const END = '2026-02-14T15:00:00.000Z';
    expect(await billing('absent')).toBe('off');
    expect(await billing({})).toStrictEqual({});
    expect(await billing({ status: 'past_due', currentPeriodEnd: END, cancelAtPeriodEnd: true, customer: 'cus_1' })).toStrictEqual({ status: 'past_due', currentPeriodEnd: END, cancelAtPeriodEnd: true });
    // A state that cannot be read is no subscription: the screen shows the rest.
    for (const unreadable of [{ status: 'gold', currentPeriodEnd: END, cancelAtPeriodEnd: false }, { status: 'active', currentPeriodEnd: 7, cancelAtPeriodEnd: false }, { status: 'active', currentPeriodEnd: END, cancelAtPeriodEnd: 'no' }, { status: 'active' }]) {
      expect(await billing(unreadable)).toStrictEqual({});
    }
    // What is no object says nothing of billing.
    for (const nothing of [null, 'on', 7, undefined]) expect(await billing(nothing)).toBe('off');
  });
  it('asks for the payment page of a plan and for the portal: the answer is where to go', async () => {
    const s = server([200, { url: 'https://checkout.stripe.com/c/pay/cs_1' }], [200, { url: 'https://billing.stripe.com/p/session/1' }], [200, { url: 7 }], [200, {}], [409, { error: 'conflict' }], [503, { error: 'busy' }]);
    const client = createAccountClient(s.fetch);
    expect(await client.checkout('team')).toEqual({ ok: true, data: 'https://checkout.stripe.com/c/pay/cs_1' });
    expect(await client.billingPortal()).toEqual({ ok: true, data: 'https://billing.stripe.com/p/session/1' });
    expect(await client.checkout('team')).toEqual({ ok: false, status: 0 });
    expect(await client.billingPortal()).toEqual({ ok: false, status: 0 });
    expect(await client.checkout('team')).toEqual({ ok: false, status: 409, code: 'conflict' });
    expect(await client.billingPortal()).toEqual({ ok: false, status: 503, code: 'busy' });
    expect(s.calls.slice(0, 2).map((call) => [call.method, call.url, call.headers['X-Requested-With'], call.credentials, call.body])).toEqual([
      ['POST', '/api/account/checkout', 'meetup', 'same-origin', '{"plan":"team"}'],
      ['POST', '/api/account/billing-portal', 'meetup', 'same-origin', undefined],
    ]);
  });
  it('says which language the pages of the payment service are wanted in', async () => {
    const s = server([200, { url: 'https://checkout.stripe.com/c/pay/cs_1' }], [200, { url: 'https://billing.stripe.com/p/session/1' }]);
    const client = createAccountClient(s.fetch);
    await client.checkout('team', 'en');
    await client.billingPortal('en');
    expect(s.calls.map((call) => call.body)).toEqual(['{"plan":"team","language":"en"}', '{"language":"en"}']);
  });
  it('asks to be told when paid plans begin, names a plan only when one was chosen, and withdraws', async () => {
    const AT = '2026-12-01T00:00:00.000Z';
    const s = server([200, { interest: { email: 'a***@example.com', plan: 'team', registeredAt: AT } }], [200, { interest: { email: 'a***@example.com', registeredAt: AT } }], [204, null], [400, { error: 'invalid' }], [200, { interest: { email: 7 } }], [200, {}]);
    const client = createAccountClient(s.fetch);
    expect(await client.setPlanInterest('a@example.com', 'team')).toStrictEqual({ ok: true, data: { email: 'a***@example.com', registeredAt: AT, plan: 'team' } });
    expect(await client.setPlanInterest('a@example.com', '')).toStrictEqual({ ok: true, data: { email: 'a***@example.com', registeredAt: AT } });
    expect(await client.removePlanInterest()).toEqual({ ok: true, data: null });
    expect(await client.setPlanInterest('nobody', '')).toMatchObject({ ok: false, status: 400 });
    expect(await client.setPlanInterest('a@example.com', '')).toEqual({ ok: false, status: 0 });
    expect(await client.setPlanInterest('a@example.com', '')).toEqual({ ok: false, status: 0 });
    expect(s.calls.slice(0, 3).map((call) => [call.method, call.url, call.headers['X-Requested-With'], call.credentials, call.body])).toEqual([
      ['PUT', '/api/account/plan-interest', 'meetup', 'same-origin', '{"email":"a@example.com","plan":"team"}'],
      ['PUT', '/api/account/plan-interest', 'meetup', 'same-origin', '{"email":"a@example.com"}'],
      ['DELETE', '/api/account/plan-interest', 'meetup', 'same-origin', undefined],
    ]);
  });
  it('keeps the title of a page when the server sent one, as text, and none otherwise (also when it is not text)', async () => {
    const read = async (title: unknown) => (await createAccountClient(server([200, { pages: [{ ...PAGE, title }] }]).fetch).watchedPages()) as { ok: true; data: Array<{ title?: string }> };
    expect((await read('週次の定例')).data[0]?.title).toBe('週次の定例');
    for (const title of [undefined, null, 7, { x: 1 }]) expect('title' in ((await read(title)).data[0] as object)).toBe(false);
  });
  it('reads the pages, keeping what the screen shows', async () => {
    const result = await createAccountClient(server([200, { pages: [PAGE] }]).fetch).watchedPages();
    expect(result).toStrictEqual({ ok: true, data: [{ pageId: PAGE.pageId, notionUrl: PAGE.notionUrl, createdAt: PAGE.createdAt, readerId: 'u1', readerName: '田中', needsReader: false }] });
  });
  it('reads meetings and the cursor of the next page', async () => {
    const meeting = { id: 'm1', title: '定例', state: 'live', createdAt: '2026-12-01T00:00:00.000Z', pageId: PAGE.pageId, notionUrl: PAGE.notionUrl };
    const more = await createAccountClient(server([200, { meetings: [meeting], next: 'c2' }]).fetch).meetings();
    expect(more).toEqual({ ok: true, data: { meetings: [{ id: 'm1', title: '定例', state: 'live', createdAt: meeting.createdAt, notionUrl: PAGE.notionUrl }], next: 'c2' } });
    const last = await createAccountClient(server([200, { meetings: [] }]).fetch).meetings();
    expect(last).toEqual({ ok: true, data: { meetings: [] } });
    const odd = await createAccountClient(server([200, { meetings: [], next: 5 }]).fetch).meetings();
    expect(odd).toEqual({ ok: true, data: { meetings: [] } });
  });
  it('reports a refusal with its status and the code the server named', async () => {
    expect(await createAccountClient(server([401, { error: 'unauthorized' }]).fetch).me()).toEqual({ ok: false, status: 401, code: 'unauthorized' });
    expect(await createAccountClient(server([409, { error: 'full', message: 'x' }]).fetch).addPage('p')).toEqual({ ok: false, status: 409, code: 'full' });
    expect(await createAccountClient(server([404, {}]).fetch).me()).toStrictEqual({ ok: false, status: 404, code: undefined });
    expect(await createAccountClient(server([401, { error: 'unauthorized' }]).fetch).meetings()).toEqual({ ok: false, status: 401, code: 'unauthorized' });
    expect(await createAccountClient(server([401, { error: 'unauthorized' }]).fetch).watchedPages()).toEqual({ ok: false, status: 401, code: 'unauthorized' });
    expect(await createAccountClient(server([503, 'garbage']).fetch).signOut()).toEqual({ ok: false, status: 503 });
    expect(await createAccountClient(server([500, { error: 7 }]).fetch).signOut()).toEqual({ ok: false, status: 500 });
    expect(await createAccountClient(server([500, null]).fetch).signOut()).toEqual({ ok: false, status: 500 });
  });
  it('does not take a different success status for success', async () => {
    expect(await createAccountClient(server([200, null]).fetch).signOut()).toEqual({ ok: false, status: 200 });
    expect(await createAccountClient(server([204, null]).fetch).me()).toEqual({ ok: false, status: 204 });
  });
  it('is "no usable answer" (status 0) without a connection, and for an answer of the wrong shape', async () => {
    const none = { ok: false, status: 0 };
    expect(await createAccountClient(server([200, 'offline']).fetch).me()).toEqual(none);
    expect(await createAccountClient(server([200, 'garbage']).fetch).me()).toEqual(none);
    for (const body of [null, 'x', {}, { user: { name: 'a' }, account: { plan: 'free' } }, { ...ME, user: { id: 'u', name: 7 } }, { ...ME, user: { name: 'a' } }, { ...ME, user: { id: 7, name: 'a' } }, { ...ME, account: { plan: null } }, { ...ME, notion: { connected: 'yes' } }, { ...ME, notion: null }, { ...ME, user: null }, { ...ME, account: null }]) {
      expect(await createAccountClient(server([200, body]).fetch).me()).toEqual(none);
    }
    for (const body of [null, {}, { pages: {} }, { pages: [null] }, { pages: ['x'] }, { pages: [{ ...PAGE, pageId: 1 }] }, { pages: [{ ...PAGE, notionUrl: null }] }, { pages: [{ ...PAGE, createdAt: 1 }] }, { pages: [{ ...PAGE, readerId: 1 }] }, { pages: [{ ...PAGE, readerName: null }] }, { pages: [{ ...PAGE, needsReader: 'no' }] }]) {
      expect(await createAccountClient(server([200, body]).fetch).watchedPages()).toEqual(none);
    }
    const meeting = { id: 'm1', title: 't', state: 'live', createdAt: 'c', notionUrl: 'u' };
    for (const body of [null, {}, { meetings: {} }, { meetings: [1] }, ...(['id', 'title', 'state', 'createdAt', 'notionUrl'] as const).map((field) => ({ meetings: [{ ...meeting, [field]: 1 }] }))]) {
      expect(await createAccountClient(server([200, body]).fetch).meetings()).toEqual(none);
    }
  });
});

describe('the account client: the team', () => {
  const MEMBER = { id: 'u2', name: '佐藤', role: 'member', joinedAt: '2026-11-02T00:00:00.000Z', extra: 1 };
  const INVITE = { id: 'i1', createdAt: '2026-12-01T00:00:00.000Z', expiresAt: '2026-12-08T00:00:00.000Z', hash: 'never shown' };
  const none = { ok: false, status: 0 };

  it('sends each request of the team to its route: reads plainly, writes with the CSRF header, ids escaped, bodies as JSON', async () => {
    const s = server(
      [200, { members: [] }], [200, { invites: [] }], [200, { boards: 0, more: false }],
      [200, { pages: [] }], [200, { members: [] }], [200, { members: [] }], [204, null], [201, { invite: INVITE, url: 'u' }], [200, { invites: [] }], [200, { url: 'u' }], [204, null], [204, null],
    );
    const client = createAccountClient(s.fetch);
    await client.members();
    await client.invites();
    await client.deletionPreview();
    await client.setReader('p/1', 'u 2');
    await client.setRole('u/2', 'owner');
    await client.removeMember('u?2');
    expect(await client.leave()).toEqual({ ok: true, data: null });
    await client.createInvite();
    await client.revokeInvite('i/1');
    await client.beginJoin('TOKEN');
    expect(await client.cancelDeletion()).toEqual({ ok: true, data: null });
    expect(await client.deleteNow()).toEqual({ ok: true, data: null });
    expect(s.calls.map((call) => [call.method, call.url, call.headers['X-Requested-With'], call.body])).toEqual([
      ['GET', '/api/members', undefined, undefined],
      ['GET', '/api/invites', undefined, undefined],
      ['GET', '/api/account/deletion', undefined, undefined],
      ['PUT', '/api/watched-pages/p%2F1/reader', 'meetup', '{"userId":"u 2"}'],
      ['PUT', '/api/members/u%2F2/role', 'meetup', '{"role":"owner"}'],
      ['DELETE', '/api/members/u%3F2', 'meetup', undefined],
      ['POST', '/api/members/leave', 'meetup', undefined],
      ['POST', '/api/invites', 'meetup', undefined],
      ['DELETE', '/api/invites/i%2F1', 'meetup', undefined],
      ['POST', '/api/join', 'meetup', '{"invite":"TOKEN"}'],
      ['POST', '/api/account/deletion/cancel', 'meetup', undefined],
      ['POST', '/api/account/deletion/now', 'meetup', undefined],
    ]);
  });

  it('renews the links of all boards a few at a time: it goes on where the server says until there is no more, and adds up what was done', async () => {
    const s = server([200, { rotated: 3, pending: 0, next: 'c/1' }], [200, { rotated: 1, pending: 2, next: 'c2' }], [200, { rotated: 0, pending: 1 }]);
    expect(await createAccountClient(s.fetch).rotateLinks()).toStrictEqual({ ok: true, data: { rotated: 4, pending: 3 } });
    expect(s.calls.map((call) => [call.method, call.url, call.headers['X-Requested-With'], call.body])).toEqual([
      ['POST', '/api/account/rotate-links', 'meetup', undefined],
      ['POST', '/api/account/rotate-links', 'meetup', '{"cursor":"c/1"}'],
      ['POST', '/api/account/rotate-links', 'meetup', '{"cursor":"c2"}'],
    ]);
    // One answer is the whole of it when the server names no continuation (one that is no text is none).
    expect(await createAccountClient(server([200, { rotated: 2, pending: 1, next: 7 }]).fetch).rotateLinks()).toStrictEqual({ ok: true, data: { rotated: 2, pending: 1 } });
  });

  it('renewing the links stops at the first request that fails or answers something else, and says so', async () => {
    const s = server([200, { rotated: 3, pending: 0, next: 'c1' }], [403, { error: 'forbidden' }], [200, { rotated: 1, pending: 0 }]);
    expect(await createAccountClient(s.fetch).rotateLinks()).toEqual({ ok: false, status: 403, code: 'forbidden' });
    expect(s.calls).toHaveLength(2);
    for (const bad of [{ rotated: '1', pending: 0 }, { rotated: 1 }, { rotated: -1, pending: 0 }, { rotated: 1, pending: -1 }, [], 'garbage']) {
      expect(await createAccountClient(server([200, bad]).fetch).rotateLinks()).toEqual(none);
    }
  });

  it('reads the role of the person and, while it is scheduled, the deletion of the account', async () => {
    const me = async (account: Record<string, unknown>) => createAccountClient(server([200, { ...ME, account: { ...ME.account, ...account } }]).fetch).me();
    const data = { id: 'u', name: '田中', plan: 'free', notionConnected: true };
    expect(await me({ role: 'member' })).toStrictEqual({ ok: true, data: { ...data, role: 'member' } });
    // Whoever is not plainly an owner is shown what a member is shown.
    for (const role of [undefined, 'Owner', 'admin', 7, null]) expect(await me({ role })).toStrictEqual({ ok: true, data: { ...data, role: 'member' } });
    const deletion = { scheduledAt: '2026-12-19T00:00:00.000Z', purgeAt: '2027-01-18T00:00:00.000Z', boards: 12, more: true };
    expect(await me({ deletion })).toStrictEqual({ ok: true, data: { ...data, role: 'owner', deletion: { purgeAt: deletion.purgeAt, boards: 12, more: true } } });
    // A deletion that cannot be read must not be shown as "nothing is scheduled".
    for (const bad of [null, 'x', {}, { ...deletion, purgeAt: 7 }, { ...deletion, boards: -1 }, { ...deletion, boards: '12' }, { ...deletion, more: 'no' }, { purgeAt: deletion.purgeAt }]) {
      expect(await me({ deletion: bad })).toEqual(none);
    }
  });

  it('reads members, invitations and counts, keeping what the screen shows', async () => {
    const member = { id: 'u2', name: '佐藤', role: 'member', joinedAt: MEMBER.joinedAt };
    const invite = { id: 'i1', createdAt: INVITE.createdAt, expiresAt: INVITE.expiresAt };
    expect(await createAccountClient(server([200, { members: [MEMBER, { ...MEMBER, id: 'u1', role: 'owner' }, { ...MEMBER, role: 'boss' }] }]).fetch).members()).toStrictEqual({
      ok: true,
      data: [member, { ...member, id: 'u1', role: 'owner' }, member],
    });
    expect(await createAccountClient(server([200, { members: [MEMBER] }]).fetch).setRole('u2', 'member')).toStrictEqual({ ok: true, data: [member] });
    expect(await createAccountClient(server([200, { members: [MEMBER] }]).fetch).removeMember('u3')).toStrictEqual({ ok: true, data: [member] });
    expect(await createAccountClient(server([200, { invites: [INVITE] }]).fetch).invites()).toStrictEqual({ ok: true, data: [invite] });
    expect(await createAccountClient(server([200, { invites: [INVITE] }]).fetch).revokeInvite('i2')).toStrictEqual({ ok: true, data: [invite] });
    expect(await createAccountClient(server([201, { invite: INVITE, url: 'https://x/account.html#join=T' }]).fetch).createInvite()).toStrictEqual({ ok: true, data: { invite, url: 'https://x/account.html#join=T' } });
    expect(await createAccountClient(server([200, { url: 'https://notion/authorize', more: 1 }]).fetch).beginJoin('T')).toStrictEqual({ ok: true, data: 'https://notion/authorize' });
    expect(await createAccountClient(server([200, { boards: 3, more: true, x: 1 }]).fetch).deletionPreview()).toStrictEqual({ ok: true, data: { boards: 3, more: true } });
    expect(await createAccountClient(server([200, { pages: [PAGE] }]).fetch).setReader(PAGE.pageId, 'u1')).toMatchObject({ ok: true, data: [{ pageId: PAGE.pageId }] });
  });

  it('reports a refusal with its status and code, and takes no other status for success', async () => {
    expect(await createAccountClient(server([403, { error: 'forbidden' }]).fetch).createInvite()).toEqual({ ok: false, status: 403, code: 'forbidden' });
    expect(await createAccountClient(server([200, { invite: INVITE, url: 'u' }]).fetch).createInvite()).toEqual({ ok: false, status: 200 });
    expect(await createAccountClient(server([201, { members: [] }]).fetch).members()).toEqual({ ok: false, status: 201 });
    expect(await createAccountClient(server([204, null]).fetch).deleteAccount()).toEqual({ ok: false, status: 204 });
    expect(await createAccountClient(server([409, { error: 'conflict' }]).fetch).leave()).toEqual({ ok: false, status: 409, code: 'conflict' });
    expect(await createAccountClient(server([404, { error: 'not_found' }]).fetch).beginJoin('T')).toEqual({ ok: false, status: 404, code: 'not_found' });
  });

  it('is "no usable answer" for an answer of the wrong shape', async () => {
    for (const body of [null, 'x', {}, { members: {} }, { members: [null] }, ...(['id', 'name', 'joinedAt'] as const).map((field) => ({ members: [{ ...MEMBER, [field]: 1 }] }))]) {
      expect(await createAccountClient(server([200, body]).fetch).members()).toEqual(none);
    }
    for (const body of [null, {}, { invites: 'x' }, { invites: [7] }, ...(['id', 'createdAt', 'expiresAt'] as const).map((field) => ({ invites: [{ ...INVITE, [field]: 1 }] }))]) {
      expect(await createAccountClient(server([200, body]).fetch).invites()).toEqual(none);
    }
    for (const body of [null, {}, { url: 'u' }, { invite: INVITE }, { invite: INVITE, url: 7 }, { invite: 'x', url: 'u' }, { invite: { ...INVITE, id: 7 }, url: 'u' }]) {
      expect(await createAccountClient(server([201, body]).fetch).createInvite()).toEqual(none);
    }
    for (const body of [null, {}, { url: 7 }, { href: 'u' }]) expect(await createAccountClient(server([200, body]).fetch).beginJoin('T')).toEqual(none);
    for (const body of [null, {}, { boards: 3 }, { more: false }, { boards: '3', more: false }, { boards: -1, more: false }, { boards: 3, more: 0 }]) {
      expect(await createAccountClient(server([200, body]).fetch).deletionPreview()).toEqual(none);
    }
    const scheduled = { deletion: { purgeAt: 'b' }, boards: 3, more: false };
    for (const body of [null, {}, { ...scheduled, deletion: null }, { ...scheduled, deletion: { purgeAt: 7 } }, { ...scheduled, deletion: 'b' }, { ...scheduled, boards: 'x' }, { deletion: scheduled.deletion }]) {
      expect(await createAccountClient(server([200, body]).fetch).deleteAccount()).toEqual(none);
    }
  });
});
