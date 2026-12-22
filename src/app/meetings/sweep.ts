/**
 * The periodic safety net: repairs (silent tick chains, interrupted deletions, the meetings of deleted
 * accounts), and detection by asking: every provider that can be asked is, for the accounts' watched
 * resources and for the deployment's own workspace.
 */
import { DEFAULT_ORG_ID } from '../../core/org.js';
import type { Detection, MeetingSourceProvider, SourceRegistry, WatchedResourceKind } from '../../core/ports.js';
import { chainRecovery } from '../../core/transcript.js';
import type { MeetingSource } from '../../core/types.js';
import type { Accounts } from '../accounts.js';
import type { Subscriptions } from '../billing.js';
import type { CreatedMeeting } from '../app.js';
import { ORG_PURGE_MEETINGS, SWEEP_PURGES, SWEEP_WATCH_ORGS, SWEEP_WATCH_READS, SWEEP_WATCH_READS_PER_ORG } from '../config.js';
import type { Creation } from './creation.js';
import { errorName, NO_USER } from './kernel.js';
import type { Kernel } from './kernel.js';
import type { Metering } from '../metering.js';

type Watching = Pick<Accounts, 'watchedPageIds' | 'releaseUnlistedClaims' | 'unreadablePages' | 'claimOf' | 'pageUnreadable' | 'pageRead' | 'purgeOrgs' | 'purged'>;

export function createSweep(k: Kernel, sources: SourceRegistry, accounts: Watching, creation: Pick<Creation, 'ensureAll'>, metering: Pick<Metering, 'forgetMeeting'>, subscriptions: Pick<Subscriptions, 'reconcile'>) {
  const { deps, config, meetings, connections, scheduler, clock, log, ref, orgConfig, drop } = k;
  const { ensureAll } = creation;

  /** Where a round-robin goes on: the number stored by the turn before (0 for the first). */
  const cursorOf = (stored: string | undefined): number => Number(stored ?? 0);

  /**
   * One account's turn in the sweep: looks at up to `budget` of its watched resources, starting where its
   * last turn stopped, and creates the meetings found. Each resource is read with the connection of its
   * reader, and only while the account holds the resource's claim (one it merely lists is
   * passed by without a request). Returns how many resources it looked at. One that cannot be read ends
   * the turn (it is logged and counted, so the next turn starts after it): a user whose connection is
   * gone or revoked costs at most one request per turn, and one unreadable resource does not keep the others
   * from being read.
   *
   * Stale claims (config.ts, WATCH_UNREADABLE_PREFIX): what this read finds out anyway is all that is
   * used, no request is made for it. A resource that is definitely unreadable for the holder of its claim is
   * noted, with the time; one that is read is cleared; one that has been unreadable for
   * STALE_CLAIM_SECONDS without one successful read is released (`Accounts.pageUnreadable`).
   */
  async function sweepOrg<D extends Detection>(provider: MeetingSourceProvider<MeetingSource, D>, resources: WatchedResourceKind<MeetingSource, D>, orgId: string, budget: number, created: CreatedMeeting[]): Promise<number> {
    await accounts.releaseUnlistedClaims(orgId);
    const pages = await accounts.watchedPageIds(orgId);
    const count = Math.min(budget, pages.length);
    if (count === 0) return 0;
    const space = orgConfig(orgId);
    const from = cursorOf(await space.get(resources.keys.cursor));
    const unreadable = await accounts.unreadablePages(orgId);
    let read = 0;
    try {
      while (read < count) {
        const pageId = pages[(from + read) % pages.length] as string;
        read += 1;
        const claim = await accounts.claimOf(pageId);
        if (claim?.orgId !== orgId) continue;
        const since = unreadable.get(pageId);
        let found: D[];
        try {
          found = await resources.find(orgId, claim.userId, pageId);
        } catch (error) {
          // Stale claims: only what says the resource is NOT THERE for the account counts against the claim;
          // an error that may pass (overload, rate limit, no answer) neither counts nor clears anything.
          if (resources.isGone(error)) await accounts.pageUnreadable(orgId, pageId, since);
          throw error;
        }
        if (since !== undefined) await accounts.pageRead(orgId, pageId);
        created.push(...(await ensureAll(provider, orgId, claim.userId, found)));
      }
    } catch (error) {
      // Stryker disable next-line StringLiteral: log text
      log.warn('reading a watched page failed', { orgId, error: errorName(error) });
    }
    await space.set(resources.keys.cursor, String((from + read) % pages.length));
    return read;
  }

  /**
   * The sweep for the accounts: a source may refuse an account's connection the workspace-wide query the
   * default org's sweep uses (Notion does), so their watched resources are read one by one, within a budget per sweep (see
   * config.ts): SWEEP_WATCH_READS resources in all and SWEEP_WATCH_READS_PER_ORG per account, the accounts
   * taking turns from where the last sweep stopped. So no account can use up the sweep: with more
   * accounts than one sweep serves, each is served every few sweeps instead.
   */
  async function sweepWatched<D extends Detection>(provider: MeetingSourceProvider<MeetingSource, D>, resources: WatchedResourceKind<MeetingSource, D>): Promise<CreatedMeeting[]> {
    const { keys } = resources;
    const created: CreatedMeeting[] = [];
    const orgs = (await deps.config.list(keys.watchers)).map(({ key }) => key.slice(keys.watchers.length));
    const turns = Math.min(orgs.length, SWEEP_WATCH_ORGS);
    if (turns === 0) return created;
    const first = cursorOf(await deps.config.get(keys.sweepCursor));
    let reads = 0;
    let turn = 0;
    while (turn < turns && reads < SWEEP_WATCH_READS) {
      const orgId = orgs[(first + turn) % orgs.length] as string;
      reads += await sweepOrg(provider, resources, orgId, Math.min(SWEEP_WATCH_READS_PER_ORG, SWEEP_WATCH_READS - reads), created);
      turn += 1;
    }
    await deps.config.set(keys.sweepCursor, String((first + turn) % orgs.length));
    return created;
  }

  /** Sends the tick message again for every live meeting whose chain went silent. */
  async function recoverChains(): Promise<void> {
    const staleSeconds = config.pollIntervalSeconds + config.chainStaleSeconds;
    for (const meetingId of await meetings.listLiveMeetingIds()) {
      const meeting = await meetings.getMeeting(meetingId);
      if (meeting?.status !== 'live') continue;
      const { tickSeq, tickClaimedAt, createdAt } = meeting;
      const seq = chainRecovery({ tickSeq, tickClaimedAt, createdAt, now: clock.now() }, staleSeconds);
      if (seq === undefined) continue;
      // (A meeting whose AI the plan stopped has no chain by design: this tick is all it gets.)
      if (meeting.usageLimited) log.info('meeting without AI: sending its tick again', { ...ref(meeting), seq });
      else log.warn('tick chain silent, sending its tick again', { ...ref(meeting), seq });
      await scheduler.scheduleTick(meetingId, 0, seq);
    }
  }

  /**
   * Third audit: carries on with deletions that were cut short (the meeting itself is long gone, see
   * `MeetingRepository.deleteMeeting`), a bounded piece of at most SWEEP_PURGES meetings per run.
   */
  async function resumeDeletions(): Promise<void> {
    for (const { meetingId, orgId } of (await meetings.listPendingDeletions()).slice(0, SWEEP_PURGES)) {
      const done = await meetings.deleteMeeting(meetingId, config.deleteRowsPerCall);
      // Stryker disable next-line StringLiteral: log text
      log.info('interrupted deletion continued', { meetingId, orgId, done });
    }
  }

  /**
   * The meetings of deleted accounts (`Accounts.deleteAccount`): ORG_PURGE_MEETINGS of each per run are
   * deleted like any meeting (everyone connected is dropped; what one call cannot remove is left to
   * `resumeDeletions`), until the account has none left. Nothing is written to Notion: the account's
   * connections are gone, the links in its pages lead to boards that no longer exist.
   */
  async function purgeDeletedAccounts(): Promise<void> {
    for (const orgId of await accounts.purgeOrgs()) {
      try {
        const { meetings: left } = await meetings.listMeetings(orgId, ORG_PURGE_MEETINGS);
        if (left.length === 0) await accounts.purged(orgId);
        for (const meeting of left) {
          const connected = await connections.listConnections(meeting.id);
          await metering.forgetMeeting(meeting);
          await meetings.deleteMeeting(meeting.id, config.deleteRowsPerCall);
          await drop(connected);
        }
        // Stryker disable next-line StringLiteral: log text
        log.info('meetings of a deleted account removed', { orgId, meetings: left.length });
      } catch {
        // Fourth review, N3: one account that fails keeps no other waiting, and fails no sweep; its mark
        // stands, so the next sweep comes back to it. (The account and nothing else: an error may name a person.)
        // Stryker disable next-line StringLiteral: log text
        log.error('removing what is left of a deleted account failed', { orgId });
      }
    }
  }

  return {
    async sweep(): Promise<CreatedMeeting[]> {
      // Repairs first: they must not depend on a source being reachable.
      await recoverChains();
      await resumeDeletions();
      await purgeDeletedAccounts();
      await subscriptions.reconcile();
      const created: CreatedMeeting[] = [];
      for (const provider of sources.all()) {
        // The accounts' watched resources before the default org's query: a failure there (it fails the sweep, as
        // before) must not keep the accounts from being served, and a failure of an account never fails the sweep.
        if (provider.resources !== undefined) created.push(...(await sweepWatched(provider, provider.resources)));
        if (provider.poll !== undefined) created.push(...(await ensureAll(provider, DEFAULT_ORG_ID, NO_USER, await provider.poll())));
      }
      return created;
    },
  };
}
