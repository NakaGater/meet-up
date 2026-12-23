/** Test kit (not a test file, not mutated): a fake of the account API and the data the account screen's tests show on it. */
import { act } from '@testing-library/preact';
import type { AccountClient, Invite, Member, MyMeeting, Result, WatchedPage } from './client.js';
import type { BoardCount, Me, PlanInterest } from './account.js';

export const ME: Me = { id: 'u1', name: '田中 花子', plan: 'free', role: 'owner', notionConnected: true };
export const page = (n: number, url = `https://www.notion.so/${String(n).padStart(32, '0')}`): WatchedPage => ({
  pageId: `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`,
  notionUrl: url,
  createdAt: '2026-12-01T00:00:00.000Z',
  readerId: 'u1',
  readerName: '田中 花子',
  needsReader: false,
});
export const MEMBER: Member = { id: 'u1', name: '田中 花子', role: 'owner', joinedAt: '2026-11-01T00:00:00.000Z' };
export const COLLEAGUE: Member = { id: 'u2', name: '佐藤 次郎', role: 'member', joinedAt: '2026-11-02T00:00:00.000Z' };
export const INVITE: Invite = { id: 'i1', createdAt: '2026-12-01T00:00:00.000Z', expiresAt: '2026-12-08T00:00:00.000Z' };
export const LINK = 'https://board.example/account.html#join=TOKEN-ONLY-SHOWN-ONCE';
export const meeting = (n: number, extra: Partial<MyMeeting> = {}): MyMeeting => ({
  id: `m${n}`,
  title: `定例 ${n}`,
  state: 'ended',
  createdAt: '2026-12-02T01:00:00.000Z',
  notionUrl: `https://www.notion.so/${String(n).padStart(32, '0')}`,
  ...extra,
});

/** A fake of the API: what each call answers is a field to set; every call is recorded. */
export function fake(initial: { me?: Result<Me>; pages?: Result<WatchedPage[]>; meetings?: Array<Result<{ meetings: MyMeeting[]; next?: string }>>; members?: Result<Member[]>; invites?: Result<Invite[]> } = {}) {
  const calls: string[] = [];
  const state = {
    me: initial.me ?? ({ ok: true, data: ME } as Result<Me>),
    pages: initial.pages ?? ({ ok: true, data: [] } as Result<WatchedPage[]>),
    meetings: initial.meetings ?? [{ ok: true, data: { meetings: [] } } as Result<{ meetings: MyMeeting[] }>],
    add: undefined as Result<WatchedPage[]> | undefined,
    remove: undefined as Result<WatchedPage[]> | undefined,
    out: { ok: true, data: null } as Result<null>,
    disconnect: { ok: true, data: null } as Result<null>,
    del: { ok: true, data: { purgeAt: '2027-01-18T03:00:00.000Z', boards: 12, more: false } } as Result<BoardCount & { purgeAt: string }>,
    preview: { ok: true, data: { boards: 12, more: false } } as Result<BoardCount>,
    members: initial.members ?? ({ ok: true, data: [MEMBER] } as Result<Member[]>),
    role: undefined as Result<Member[]> | undefined,
    removeMember: undefined as Result<Member[]> | undefined,
    leave: { ok: true, data: null } as Result<null>,
    invites: initial.invites ?? ({ ok: true, data: [] } as Result<Invite[]>),
    createInvite: { ok: true, data: { invite: INVITE, url: LINK } } as Result<{ invite: Invite; url: string }>,
    revoke: { ok: true, data: [] } as Result<Invite[]>,
    reader: undefined as Result<WatchedPage[]> | undefined,
    join: { ok: true, data: 'https://api.notion.com/v1/oauth/authorize?state=s' } as Result<string>,
    rotate: { ok: true, data: { rotated: 4, pending: 0 } } as Result<{ rotated: number; pending: number }>,
    cancel: { ok: true, data: null } as Result<null>,
    now: { ok: true, data: null } as Result<null>,
    interest: { ok: true, data: { email: 'h***@example.com', registeredAt: '2026-12-10T00:00:00.000Z' } } as Result<PlanInterest>,
    withdraw: { ok: true, data: null } as Result<null>,
    checkout: { ok: true, data: 'https://checkout.stripe.com/c/pay/cs_1' } as Result<string>,
    portal: { ok: true, data: 'https://billing.stripe.com/p/session/1' } as Result<string>,
  };
  /** The language each page of the payment service was asked for in. */
  const asked: Array<string | undefined> = [];
  let meetingCall = 0;
  /** While held, the answers of the calls named (all when none is named) wait for `release()`. */
  let gate: Promise<void> | undefined;
  let heldCalls: string[] | undefined;
  let release = (): void => undefined;
  const hold = (...only: string[]): void => {
    heldCalls = only.length === 0 ? undefined : only;
    gate = new Promise((resolve) => (release = () => resolve()));
  };
  const answer = async <T,>(call: string, value: () => T): Promise<T> => {
    if (heldCalls === undefined || heldCalls.includes(call)) await gate;
    return value();
  };
  const client: AccountClient = {
    me: () => answer('me', () => (calls.push('me'), state.me)),
    watchedPages: () => answer('pages', () => (calls.push('pages'), state.pages)),
    addPage: (typed) => answer('add', () => (calls.push(`add ${typed}`), state.add ?? { ok: true, data: [page(1)] })),
    removePage: (id) => answer('remove', () => (calls.push(`remove ${id}`), state.remove ?? { ok: true, data: [] })),
    meetings: (cursor) => answer('meetings', () => (calls.push(`meetings ${cursor ?? ''}`.trim()), state.meetings[Math.min(meetingCall++, state.meetings.length - 1)] as Result<{ meetings: MyMeeting[]; next?: string }>)),
    signOut: () => answer('signOut', () => (calls.push('signOut'), state.out)),
    disconnectNotion: () => answer('disconnect', () => (calls.push('disconnect'), state.disconnect)),
    deleteAccount: () => answer('delete', () => (calls.push('delete'), state.del)),
    deletionPreview: () => answer('preview', () => (calls.push('preview'), state.preview)),
    members: () => answer('members', () => (calls.push('members'), state.members)),
    setRole: (id, role) => answer('role', () => (calls.push(`role ${id} ${role}`), state.role ?? state.members)),
    removeMember: (id) => answer('removeMember', () => (calls.push(`removeMember ${id}`), state.removeMember ?? { ok: true, data: [MEMBER] })),
    leave: () => answer('leave', () => (calls.push('leave'), state.leave)),
    invites: () => answer('invites', () => (calls.push('invites'), state.invites)),
    createInvite: () => answer('createInvite', () => (calls.push('createInvite'), state.createInvite)),
    revokeInvite: (id) => answer('revoke', () => (calls.push(`revoke ${id}`), state.revoke)),
    setReader: (pageId, userId) => answer('reader', () => (calls.push(`reader ${pageId} ${userId}`), state.reader ?? { ok: true, data: [{ ...page(1), readerId: userId, readerName: '引き継いだ人' }] })),
    beginJoin: (invite) => answer('join', () => (calls.push(`join ${invite}`), state.join)),
    rotateLinks: () => answer('rotate', () => (calls.push('rotate'), state.rotate)),
    cancelDeletion: () => answer('cancel', () => (calls.push('cancel'), state.cancel)),
    deleteNow: () => answer('now', () => (calls.push('now'), state.now)),
    setPlanInterest: (email, plan) => answer('interest', () => (calls.push(`interest ${email} ${plan}`.trim()), state.interest)),
    removePlanInterest: () => answer('withdraw', () => (calls.push('withdraw'), state.withdraw)),
    checkout: (plan, language) => answer('checkout', () => (calls.push(`checkout ${plan}`), asked.push(language), state.checkout)),
    billingPortal: (language) => answer('portal', () => (calls.push('portal'), asked.push(language), state.portal)),
  };
  return {
    client,
    calls,
    asked,
    state,
    hold,
    release: async (): Promise<void> => {
      release();
      await settle();
      gate = undefined;
      heldCalls = undefined;
    },
  };
}

/** Lets the answers of the fake arrive and the screen draw them: effects of what appeared run when an `act` ends, and their answers need another. */
export async function settle(): Promise<void> {
  for (let round = 0; round < 3; round++) {
    await act(async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
  }
}
