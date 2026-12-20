/**
 * The board link at the source (fourth audit, S3 / S4): who writes it, when it is owed, how an owed link
 * is settled, and the rotation of the key it carries. What "at the source" means is the provider's business.
 */
import { hashKey } from '../../core/auth.js';
import type { SourceRegistry } from '../../core/ports.js';
import type { Meeting } from '../../core/types.js';
import { InvalidPageError } from '../../core/listing.js';
import type { Accounts } from '../accounts.js';
import { LINK_CONFIRM_SECONDS, LINK_RETRY_SECONDS, ROTATE_LINKS_PAGE, ROTATE_MIN_INTERVAL_SECONDS } from '../config.js';
import type { App } from '../app.js';
import { AppError } from '../errors.js';
import { errorName } from './kernel.js';
import type { Kernel } from './kernel.js';

export function createLinks(k: Kernel, sources: SourceRegistry, accounts: Pick<Accounts, 'permitted'>) {
  const { meetings, connections, scheduler, clock, ids, log, ref, boardUrl, secondsSince, drop, tryTransact, transact, UNCHANGED, quietly, authorizeOwner, isAdmin } = k;

  /** Fourth audit, S3: whether a write of the link at the source may still be under way (nobody else writes it then). */
  const linkBusy = (meeting: Meeting): boolean => secondsSince(meeting.rotatedAt) < ROTATE_MIN_INTERVAL_SECONDS;
  /**
   * Whether an ENDED meeting still has ticks, to settle its link (a live one always has them): only for a
   * link that was posted (people hold it) and for LINK_RETRY_SECONDS since it became owed, or since its key
   * was last replaced while it was (never, when nothing is owed: see `secondsSince`).
   */
  const linkOwed = (meeting: Meeting): boolean =>
    meeting.calloutBlockIds.length > 0 && secondsSince(meeting.linkPendingSince) < LINK_RETRY_SECONDS;

  /**
   * Fourth audit, S3 / S4: the one way a written link becomes the meeting's. `stamp` is the
   * `Meeting.rotatedAt` the writer stored before it wrote, `keyHash` the key hash the meeting had then.
   * The write counts only if nobody else began to write since (`rotatedAt` is still the stamp), the key
   * was not replaced meanwhile, and the writer is within LINK_CONFIRM_SECONDS of its stamp, i.e. certainly
   * alone (see ROTATE_MIN_INTERVAL_SECONDS): then `calloutBlockIds`, `set` and "nothing is owed" are
   * stored, and it resolves true. Otherwise the link stays (or becomes) owed and the tick settles it;
   * what was posted is still remembered, so that it is rewritten later and not posted a second time.
   */
  async function confirmLink(meetingId: string, stamp: string, keyHash: string, calloutBlockIds: string[], set: Partial<Meeting> = {}): Promise<boolean> {
    const done = await tryTransact<boolean>(
      meetingId,
      async (current) => {
        const mine = current.rotatedAt === stamp && current.editKeyHash === keyHash && secondsSince(stamp) < LINK_CONFIRM_SECONDS;
        if (mine) return { value: true, change: quietly({ ...set, calloutBlockIds, linkPendingSince: '' }) };
        return { value: false, change: quietly({ calloutBlockIds, linkPendingSince: current.linkPendingSince || clock.now() }) };
      },
      'ai',
    );
    return done?.value === true;
  }

  /**
   * Writes `url` where the meeting's link is at its source: rewrites what was posted, or (a source whose
   * link was never posted) posts it. Returns what it is posted as. Not for a meeting without a source.
   */
  const writeLink = (meeting: Meeting, url: string): Promise<string[]> => sources.of(meeting.source).writeLink(meeting, url);

  /**
   * The tick's part of S3 / S4: settles an owed link, unless another write of it may still be under way.
   * It becomes the writer (`rotatedAt`), writes a link with a NEW key to the source (only the hash of the
   * current key is stored: its link cannot be written again) and then, in `confirmLink`, makes that key
   * the meeting's; everyone connected has to come back with it. A write that fails changes nothing: the
   * current key stays valid and the next tick after ROTATE_MIN_INTERVAL_SECONDS tries again.
   */
  async function settleLink(meetingId: string): Promise<void> {
    const stamp = clock.now();
    const { value: claimed, meeting: current } = await transact<true | undefined>(
      meetingId,
      async (fresh) => (fresh.linkPendingSince !== '' && !linkBusy(fresh) ? { value: true, change: quietly({ rotatedAt: stamp }) } : UNCHANGED),
      'ai',
    );
    if (!claimed) return;
    const key = ids.randomId();
    let posted: string[];
    try {
      posted = await writeLink(current, boardUrl(meetingId, key));
    } catch (error) {
      // Stryker disable next-line StringLiteral: log text
      log.warn('settling the board link failed', { ...ref(current), error: errorName(error) });
      return;
    }
    if (!(await confirmLink(meetingId, stamp, current.editKeyHash, posted, { editKeyHash: hashKey(key) }))) return;
    await drop(await connections.listConnections(meetingId));
    // Stryker disable next-line StringLiteral: log text
    log.info('board link settled with a new key', ref(current));
  }

  /**
   * Gives the meeting a new key, at once and whatever becomes of its link: the old key opens nothing from
   * this commit on, and everyone connected is dropped. Then the link at the source is rewritten, once;
   * where that cannot be done now (nobody reads the page, the source fails, another write of the link may
   * still be under way) the link stays OWED and the tick settles it. `always`: also while another write
   * may be under way (`rate_limited` otherwise). Resolves with the new link, and whether it is still owed.
   */
  async function rotate(meetingId: string, always: boolean): Promise<{ url: string; owed: boolean }> {
    const key = ids.randomId();
    const editKeyHash = hashKey(key);
    // Revoking a key must not depend on the good will of whoever holds it: like the system's own writes,
    // the rotation is neither rate limited per second nor held up by the lease, and it out-retries a stream of ops.
    // S3: `stamp` is set when this rotation is the one writer of the link at the source ('' = another
    // write of it may still be under way: the key is replaced all the same, a key holder has to wait).
    // `chained`: the link was owed already and is still being settled (third review, L3: an ended meeting
    // has the ticks it needs). Its hour begins again all the same (fourth review, N5): the new key gets
    // as long as any, on the one chain of ticks.
    const { value: { stamp, chained }, meeting } = await transact<{ stamp: string; chained: boolean }>(
      meetingId,
      async (current) => {
        const busy = linkBusy(current);
        if (busy && !always) throw new AppError('rate_limited');
        const now = clock.now();
        const rotatedAt = busy ? current.rotatedAt : now;
        const chained = linkOwed(current);
        // The posted link is dead from this commit on: it is owed until it is rewritten.
        const linkPendingSince = current.calloutBlockIds.length > 0 ? now : current.linkPendingSince;
        return { value: { stamp: busy ? '' : now, chained }, change: quietly({ editKeyHash, rotatedAt, linkPendingSince }) };
      },
      'ai',
    );
    const url = boardUrl(meetingId, key);
    // Everyone connected got in with the old key: they have to come back with the new one.
    await drop(await connections.listConnections(meetingId));
    let owed = meeting.linkPendingSince !== '';
    if (owed) {
      // An ended meeting has no tick chain: one is started for the owed link, before the link is
      // written, so that it is settled whatever becomes of this call. (It stops at once when nothing is owed.)
      // One per link that becomes owed, however often its key is replaced meanwhile.
      if (meeting.status === 'ended' && !chained) await scheduler.scheduleTick(meetingId, ROTATE_MIN_INTERVAL_SECONDS, meeting.tickSeq);
      try {
        if (stamp !== '') owed = !(await confirmLink(meetingId, stamp, editKeyHash, await writeLink(meeting, url)));
      } catch (error) {
        // Stryker disable next-line StringLiteral: log text
        log.warn('rewriting the board link failed', { ...ref(meeting), error: errorName(error) });
      }
    }
    // Stryker disable next-line StringLiteral: log text
    log.info('meeting key rotated', ref(meeting));
    return { url, owed };
  }

  const routes: Pick<App, 'rotateKeys' | 'rotateBoardLinks'> = {
    async rotateBoardLinks(caller, cursor) {
      const { orgId } = await accounts.permitted(caller, 'links.rotateAll');
      let page;
      try {
        // (Whatever is no position the store handed out, a string or not, it refuses.)
        page = await meetings.listMeetings(orgId, ROTATE_LINKS_PAGE, cursor as string | undefined);
      } catch (error) {
        if (error instanceof InvalidPageError) throw new AppError('invalid');
        throw error;
      }
      // Every board gets its new key (that is what the owner asked for: the old links are dead); a link
      // that could not be written now is counted apart, and written by the board's ticks.
      let pending = 0;
      for (const meeting of page.meetings) if ((await rotate(meeting.id, true)).owed) pending += 1;
      const rotated = page.meetings.length - pending;
      // Stryker disable next-line StringLiteral: log text
      log.info('board links of the account renewed', { orgId, rotated, pending });
      return page.next === undefined ? { rotated, pending } : { rotated, pending, next: page.next };
    },

    async rotateKeys(meetingId, credential) {
      if (!(await authorizeOwner(meetingId, credential))) throw new AppError('not_found');
      return { url: (await rotate(meetingId, isAdmin(credential))).url };
    },
  };

  return { linkOwed, confirmLink, settleLink, routes };
}

export type Links = ReturnType<typeof createLinks>;
