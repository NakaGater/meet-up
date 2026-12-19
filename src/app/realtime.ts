/** The WebSocket side: authenticating a connection for a meeting, counting its frames, relaying presence. */
import { accessFor } from '../core/auth.js';
import type { Connection } from '../core/ports.js';
import type { App } from './app.js';
import {
  MAX_UNAUTHENTICATED_MESSAGES,
  PRESENCE_MIN_INTERVAL_MS,
  PRESENCE_TRACKED_CONNECTIONS,
  WS_FRAME_BUDGET,
  WS_FRAME_WINDOW_MS,
  WS_MALFORMED_WEIGHT,
} from './config.js';
import type { Kernel } from './meetings/kernel.js';
import { parseClientMessage, RelayLimiter } from './ws.js';
import type { ParsedFrame } from './ws.js';

export function createRealtime(k: Kernel): Pick<App, 'wsMessage' | 'wsViolation' | 'disconnect'> {
  const { config, meetings, connections, ids, log, nowMs, deliver, close } = k;
  const presenceLimiter = new RelayLimiter(PRESENCE_MIN_INTERVAL_MS, PRESENCE_TRACKED_CONNECTIONS);

  /** WebSocket: a frame from a connection that is not registered. */
  async function authenticate(connectionId: string, message: ParsedFrame): Promise<void> {
    // Counted first, so that a connection that never authenticates is cut off whatever it sends.
    const count = await connections.countUnauthenticated(connectionId);
    if (count > MAX_UNAUTHENTICATED_MESSAGES || message.type !== 'auth') return close(connectionId);
    const { meetingId, key, name } = message;
    const allowed = async (): Promise<boolean> => {
      const meeting = await meetings.getMeeting(meetingId);
      return meeting !== undefined && accessFor(meeting, key) === 'edit';
    };
    const target: Connection[] = [{ connectionId, meetingId, peer: ids.randomId(), name }];
    const fail = async (reason: 'invalid' | 'full'): Promise<void> => {
      await deliver(target, { type: 'auth_failed', reason });
      await close(connectionId);
    };
    // Unknown meeting and wrong key are indistinguishable.
    if (!(await allowed())) return fail('invalid');
    if ((await connections.listConnections(meetingId)).length >= config.maxConnectionsPerMeeting) return fail('full');
    await connections.addConnection(target[0] as Connection);
    // The key may have been rotated, or the meeting deleted, while we registered: such a
    // connection would have escaped the rotation's sweep of the meeting's connections.
    if (!(await allowed())) {
      await connections.removeConnection(connectionId);
      return fail('invalid');
    }
    await deliver(target, { type: 'auth_ok', peer: (target[0] as Connection).peer });
  }

  /** Relays presence of `from` to the other connections of its meeting. */
  async function relay(from: Connection, presence: { cursor: { x: number; y: number } | null; selection: string; gone?: true }): Promise<void> {
    const others = (await connections.listConnections(from.meetingId)).filter((c) => c.connectionId !== from.connectionId);
    await deliver(others, { type: 'presence', peer: from.peer, name: from.name, ...presence });
  }

  return {
    async wsMessage(connectionId, raw) {
      const message = parseClientMessage(raw);
      // SEC-6 / N9: an oversized frame costs nothing beyond this check, and the connection.
      if (message.type === 'too_large') return close(connectionId);
      // Third audit, R1: every frame is counted against its connection, in the one write that also
      // fetches the connection (no further read). Over budget, the connection is closed: `$disconnect`
      // then forgets it. A connection that is not registered has its own, smaller allowance (`authenticate`).
      const now = nowMs();
      const weight = message.type === 'malformed' ? WS_MALFORMED_WEIGHT : 1;
      const counted = await connections.countFrame(connectionId, now - (now % WS_FRAME_WINDOW_MS), weight);
      if (!counted) return authenticate(connectionId, message);
      if (counted.frames > WS_FRAME_BUDGET) {
        // Stryker disable next-line StringLiteral: log text
        log.warn('frame budget exceeded, closing the connection', { connectionId });
        return close(connectionId);
      }
      // From an authenticated connection only presence means anything; the rest is dropped. That
      // includes the keepalive `ping`: receiving it is all it is for, it is neither answered nor relayed.
      // Presence is relayed at most once per PRESENCE_MIN_INTERVAL_MS (no fan-out for what comes faster).
      if (message.type === 'presence' && config.presenceEnabled && presenceLimiter.allow(connectionId, now)) {
        await relay(counted.connection, { cursor: message.cursor, selection: message.selection });
      }
    },

    async wsViolation(connectionId) {
      await close(connectionId);
    },

    async disconnect(connectionId) {
      const connection = await connections.removeConnection(connectionId);
      if (connection && config.presenceEnabled) await relay(connection, { cursor: null, selection: '', gone: true });
    },
  };
}
