/** Reuse of rendered output while its inputs are unchanged (pure): what keeps 300 cards cheap to re-render. */

export interface Cached<T> {
  inputs: readonly unknown[];
  value: T;
}

/**
 * The value made for `key` the last time, as long as every input is identical (`Object.is`) to the one it was
 * made from; otherwise `make()` is called and remembered. A key must always be given the same number of inputs.
 */
export function cached<T>(cache: Map<string, Cached<T>>, key: string, inputs: readonly unknown[], make: () => T): T {
  const hit = cache.get(key);
  if (hit && inputs.every((input, index) => Object.is(input, hit.inputs[index]))) return hit.value;
  const value = make();
  cache.set(key, { inputs, value });
  return value;
}

/** Forgets what was made for any key but `keep`, so what is gone from the screen is not held on to. */
export function forgetExcept<T>(cache: Map<string, Cached<T>>, keep: ReadonlySet<string>): void {
  for (const key of cache.keys()) if (!keep.has(key)) cache.delete(key);
}
