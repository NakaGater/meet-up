/** Joins class names, skipping the empty ones; `undefined` when nothing is left (so no empty `class=""` is rendered). */
export function cx(...parts: Array<string | false | null | undefined>): string | undefined {
  const joined = parts.filter(Boolean).join(' ');
  return joined === '' ? undefined : joined;
}
