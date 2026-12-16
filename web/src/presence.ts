/**
 * Who else is here and where their pointer is: a small store of its own, outside the board state, so a
 * presence message never re-renders the board views (only the components that draw peers subscribe).
 * Everything here comes from other clients and is hostile input: names are bounded, a selection must look
 * like a card id, the latest message of a peer wins, and at most MAX_PEERS peers are tracked.
 */
import { ID_PATTERN } from '../../src/core/board.js';
import type { PresenceMessage } from '../../src/core/types.js';
import type { Readable } from './hooks.js';

/** Another participant, as last heard over the socket. */
export interface Peer {
  peer: string;
  name: string;
  cursor: { x: number; y: number } | null;
  selection: string;
  /** Local clock (ms) of the last message. */
  seenAt: number;
}

/** Participants tracked at once (the server caps connections per meeting at 50); further newcomers are ignored. */
export const MAX_PEERS = 50;
/** Longest participant name shown (code points); the server's own limit is the same. */
export const MAX_PEER_NAME = 100;

export interface PresenceStore extends Readable<readonly Peer[]> {
  /** Folds a batch of messages in (in order, latest per peer wins) and notifies once. Returns the peers that were not known before. */
  apply(messages: readonly PresenceMessage[], at: number): string[];
  /** Forgets peers not heard from since `before`. */
  expire(before: number): void;
  /** Forgets everybody (the connection changed: those who are still here announce themselves again). */
  clear(): void;
}

function fold(peers: Map<string, Peer>, message: PresenceMessage, at: number, fresh: string[]): void {
  if (message.gone) {
    peers.delete(message.peer);
    return;
  }
  const known = peers.has(message.peer);
  if (!known && peers.size >= MAX_PEERS) return;
  const { peer, cursor } = message;
  const name = [...message.name].slice(0, MAX_PEER_NAME).join('');
  const selection = ID_PATTERN.test(message.selection) ? message.selection : '';
  // Re-inserted so the order is that of the last message: the longest silent come first.
  peers.delete(peer);
  peers.set(peer, { peer, name, cursor, selection, seenAt: at });
  if (!known) fresh.push(peer);
}

export function createPresenceStore(): PresenceStore {
  let peers = new Map<string, Peer>();
  let list: readonly Peer[] = [];
  const listeners = new Set<() => void>();
  const commit = (next: Map<string, Peer>): void => {
    peers = next;
    list = [...next.values()];
    listeners.forEach((listener) => listener());
  };
  return {
    getState: () => list,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    apply(messages, at) {
      const next = new Map(peers);
      const fresh: string[] = [];
      for (const message of messages) fold(next, message, at, fresh);
      // A peer that came and left within the batch was never seen.
      const arrived = fresh.filter((peer) => next.has(peer));
      if (messages.length > 0) commit(next);
      return arrived;
    },
    expire(before) {
      const next = new Map([...peers].filter(([, peer]) => peer.seenAt >= before));
      if (next.size !== peers.size) commit(next);
    },
    clear() {
      if (peers.size > 0) commit(new Map());
    },
  };
}
