export interface Route {
  meetingId: string;
  key: string;
}

/** Parses `#/m/<meetingId>/<key>`; anything else is "no meeting". */
export function parseRoute(hash: string): Route | undefined {
  const [prefix, marker, meetingId, key, ...rest] = hash.split('/');
  if (prefix !== '#' || marker !== 'm' || !meetingId || !key || rest.length > 0) return undefined;
  return { meetingId, key };
}
