/**
 * The reorder window: patches that arrive ahead of their turn wait here until the missing revisions come
 * (the network gives no delivery order), and leave in revision order. Bounded, so a peer cannot grow it.
 */
import type { BoardPatch, BoardSnapshot } from '../../src/core/types.js';
import { patchEffect } from './state.js';

/** How long a missing revision is waited for before the board is re-read from the server. */
export const REORDER_MS = 400;
/** Patches held at most; one more means too much is missing and the board is re-read instead. */
export const REORDER_MAX = 64;

export interface Reorder {
  /** Holds a patch that is ahead of the board. 'full' = it did not fit. Stale patches (and other meetings', and malformed ones) are dropped silently. */
  add(patch: BoardPatch, board: BoardSnapshot): 'ok' | 'full';
  /** The held patches that continue seamlessly from `revision`, in order; everything at or below it is dropped. */
  drain(revision: number): BoardPatch[];
  readonly size: number;
}

export function createReorder(): Reorder {
  const held = new Map<number, BoardPatch>();
  return {
    add(patch, board) {
      // A revision that is no whole number can never be applied in turn: dropped like a stale one.
      if (!Number.isSafeInteger(patch.revision) || patchEffect(board, patch) === 'stale') return 'ok';
      if (held.size >= REORDER_MAX && !held.has(patch.revision)) return 'full';
      held.set(patch.revision, patch);
      return 'ok';
    },
    drain(revision) {
      const ready: BoardPatch[] = [];
      let next = revision + 1;
      for (let patch = held.get(next); patch; patch = held.get(next)) {
        ready.push(patch);
        next++;
      }
      for (const key of held.keys()) if (key < next) held.delete(key);
      return ready;
    },
    get size() {
      return held.size;
    },
  };
}
