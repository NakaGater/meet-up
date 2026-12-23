/** Small helpers for the words of a catalogue (pure). */

/** English counting: "1 item", "0 items", "2 items". `many` defaults to `one` + "s". */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}
