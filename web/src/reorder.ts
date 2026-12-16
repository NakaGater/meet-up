/**
 * The reorder window: patches that arrive ahead of their turn wait here until the missing revisions come
 * (the network gives no delivery order), and leave in revision order. Bounded, so a peer cannot grow it.
 */
import type { BoardPatch } from '../../src/core/types.js';

/** How long a missing revision is waited for before the board is re-read from the server. */
export const REORDER_MS = 400;
/** Patches held at most; one more means too much is missing and the board is re-read instead. */
export const REORDER_MAX = 64;

export interface Reorder {
  /** Holds a patch for the meeting whose board is at `revision`; false = it did not fit. Stale patches (and other meetings', and malformed ones) are dropped silently. */
  add(patch: BoardPatch, meetingId: string, revision: number): boolean;
  /** Forgets whatever is still held (the server's snapshot is the truth; what it did not connect to is not waited for any longer). */
  clear(): void;
  /** The held patches that continue seamlessly from `revision`, in order; everything at or below it is dropped. */
  drain(revision: number): BoardPatch[];
  readonly size: number;
}

export function createReorder(): Reorder {
  const held = new Map<number, BoardPatch>();
  return {
    add(patch, meetingId, revision) {
      // A revision that is no whole number can never be applied in turn: dropped like a stale one.
      if (!Number.isSafeInteger(patch.revision) || patch.meetingId !== meetingId || patch.revision <= revision) return true;
      if (held.size >= REORDER_MAX && !held.has(patch.revision)) return false;
      held.set(patch.revision, patch);
      return true;
    },
    drain(revision) {
      const ready: BoardPatch[] = [];
      let next = revision + 1;
      for (let patch = held.get(next); patch; patch = held.get(next)) {
        ready.push(patch);
        held.delete(next++);
      }
      for (const key of held.keys()) if (key <= revision) held.delete(key);
      return ready;
    },
    clear() {
      held.clear();
    },
    get size() {
      return held.size;
    },
  };
}
