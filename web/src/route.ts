/** Hash routing: `#/m/<meetingId>/<key>[/<view>]`. The key lives only in the URL. */
export type ViewName = 'map' | 'focus' | 'outline';
export const VIEWS: readonly ViewName[] = ['map', 'focus', 'outline'];

export interface Route {
  meetingId: string;
  key: string;
  /** undefined = not given (or not a known view): the device default applies. */
  view: ViewName | undefined;
}

/** Ids and keys are URL-safe tokens; anything else is not a meeting link (never used to build a request). */
const TOKEN = /^[A-Za-z0-9_-]{1,128}$/;

export function parseRoute(hash: string): Route | undefined {
  const parts = hash.split('/');
  const [prefix, marker, meetingId, key, view] = parts as [string, string, string, string, string | undefined];
  if (parts.length < 4 || parts.length > 5 || prefix !== '#' || marker !== 'm' || !TOKEN.test(meetingId) || !TOKEN.test(key)) return undefined;
  return { meetingId, key, view: VIEWS.find((name) => name === view) };
}

export function formatRoute(route: { meetingId: string; key: string; view?: ViewName | undefined }): string {
  return ['#', 'm', route.meetingId, route.key, ...(route.view ? [route.view] : [])].join('/');
}

/** The view to show: the one in the link, else the device's saved choice, else outline on phones and map elsewhere. */
export function resolveView(route: Route, saved: ViewName | undefined, phone: boolean): ViewName {
  return route.view ?? saved ?? (phone ? 'outline' : 'map');
}

/** Where the bare address of the site leads a person who has no meeting link: the introduction of the service (a fixed path of this site, never built from data). */
export const WELCOME_PAGE = { href: './welcome.html' } as const;
