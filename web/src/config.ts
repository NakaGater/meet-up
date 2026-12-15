export interface Config {
  /** Origin of the HTTP API ('' = same origin). */
  apiBaseUrl: string;
  /** WebSocket endpoint. */
  wsUrl: string;
}

type FetchLike = (url: string) => Promise<{ json(): Promise<unknown> }>;

/** Reads `./config.json` (written at build/deploy time); falls back to same-origin endpoints. */
export async function loadConfig(fetchFn: FetchLike, loc: { protocol: string; host: string }): Promise<Config> {
  const fallback = `${loc.protocol === 'https:' ? 'wss' : 'ws'}://${loc.host}/ws`;
  try {
    const json = (await (await fetchFn('./config.json')).json()) as Partial<Config>;
    return { apiBaseUrl: json.apiBaseUrl || '', wsUrl: json.wsUrl || fallback };
  } catch {
    return { apiBaseUrl: '', wsUrl: fallback };
  }
}
