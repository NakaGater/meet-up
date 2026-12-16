/** Spacing of background snapshot requests: exponential with jitter, so a misbehaving peer or an unwell server cannot drive the request rate. */

/** The first pause (and the least spacing between two snapshot requests), in ms. */
export const REFRESH_MIN_MS = 1000;
/** The longest pause. */
export const REFRESH_MAX_MS = 30000;
/** A pause is stretched by a random factor between 1 and 1 + this (never shortened, so the lower bound is exact). */
export const BACKOFF_JITTER = 0.25;

/** The pause after `streak` earlier consecutive requests: 1 s, 2 s, 4 s … up to 30 s, each plus up to 25 % jitter (still at most 30 s). */
export function refreshBackoffMs(streak: number, random: () => number): number {
  const base = Math.min(REFRESH_MAX_MS, REFRESH_MIN_MS * 2 ** streak);
  return Math.min(REFRESH_MAX_MS, base * (1 + BACKOFF_JITTER * random()));
}
