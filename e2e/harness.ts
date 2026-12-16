/**
 * E2E plumbing: Playwright loading, polling assertions, and a client for the Notion simulator
 * (`/dev/*` endpoints of the local server).
 */
import { createRequire } from 'node:module';

/* Playwright is not a project dependency (it is installed globally), so it is loaded untyped. */
/* eslint-disable @typescript-eslint/no-explicit-any */
export type Browser = any;
export type BrowserContext = any;
export type Page = any;
export type Locator = any;
/* eslint-enable @typescript-eslint/no-explicit-any */

const GLOBAL_PLAYWRIGHT = '/opt/node-tools/node_modules/playwright';

export async function launchChromium(): Promise<Browser> {
  let playwright: { chromium: { launch(options?: object): Promise<Browser> } };
  try {
    playwright = await import('playwright' as string);
  } catch {
    playwright = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || GLOBAL_PLAYWRIGHT);
  }
  return playwright.chromium.launch();
}

/** Longest any single wait may take before the test fails with what it was waiting for. */
export const TIMEOUT_MS = 10_000;

/** Fails the test with `message` unless `condition` holds. */
export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`check failed: ${message}`);
}

export function equal(actual: unknown, expected: unknown, what: string): void {
  const [a, e] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (a !== e) throw new Error(`check failed: ${what}\n  expected: ${e}\n  actual:   ${a}`);
}

/** Polls `read` until `accept` holds; fails with the last value seen once `timeoutMs` has passed. */
export async function eventually<T>(what: string, read: () => Promise<T>, accept: (value: T) => boolean, timeoutMs = TIMEOUT_MS): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}\n  last value: ${String(JSON.stringify(value)).slice(0, 600)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Waits for a locator to be visible; the failure names what was expected. */
export async function visible(locator: Locator, what: string): Promise<void> {
  try {
    await locator.first().waitFor({ state: 'visible', timeout: TIMEOUT_MS });
  } catch (error) {
    throw new Error(`not visible: ${what}\n  ${String(error).split('\n')[0]}`);
  }
}

/** Waits until nothing matches the locator any more. */
export async function absent(locator: Locator, what: string): Promise<void> {
  await eventually(`${what} to disappear`, () => locator.count() as Promise<number>, (count) => count === 0);
}

export interface Line {
  speaker: string;
  text: string;
}

export interface Json {
  status: number;
  headers: Record<string, string>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
}

export async function http(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<Json> {
  const response = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = text === '' ? undefined : JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: response.status, headers: Object.fromEntries(response.headers), body: parsed };
}

/** What the app posted into a Notion page: the board link (one capability link; v2 has no separate view link). */
export interface BoardLink {
  pageId: string;
  parentId: string;
  blockId: string;
  url: string;
  calloutBlockIds: string[];
}

/** Drives the simulated Notion workspace of a local server. */
export class NotionSimulator {
  constructor(readonly baseUrl: string) {}

  private async dev(pathname: string, body: unknown = {}): Promise<Json['body']> {
    const answer = await http('POST', `${this.baseUrl}${pathname}`, body);
    check(answer.status === 200, `POST ${pathname} answered ${answer.status}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  }

  /** A page with a meeting-notes block whose transcription is running. */
  startRecording(title: string): Promise<{ pageId: string; blockId: string }> {
    return this.dev('/dev/meetings', { title });
  }

  /** Notion's signed `page.content_updated` webhook, delivered to the real /webhooks/notion/{token} route. */
  notify(pageId: string): Promise<{ status: number; event: unknown; signature: string; response: unknown }> {
    return this.dev('/dev/webhook', { pageId });
  }

  /** Appends the lines to the transcript; resolves with the source id of each. */
  async say(blockId: string, ...lines: Line[]): Promise<string[]> {
    const ids: string[] = [];
    for (const line of lines) ids.push(((await this.dev('/dev/transcript', { blockId, ...line })) as { sourceId: string }).sourceId);
    return ids;
  }

  /** Notion refines the text of a line it already delivered. */
  async edit(blockId: string, sourceId: string, text: string): Promise<void> {
    await this.dev('/dev/transcript/edit', { blockId, sourceId, text });
  }

  stopRecording(blockId: string): Promise<unknown> {
    return this.dev('/dev/end', { blockId });
  }

  dropSockets(): Promise<{ closed: number }> {
    return this.dev('/dev/disconnect');
  }

  /** Loses the queued tick message of a meeting (as if it had died in the dead-letter queue): its polling stops. */
  killTickChain(meetingId: string): Promise<{ dropped: number }> {
    return this.dev('/dev/chain/kill', { meetingId });
  }

  /** One run of the periodic sweep (production: EventBridge, every minute). */
  sweep(): Promise<{ created: number }> {
    return this.dev('/dev/sweep');
  }

  /** Board links the app posted into Notion pages. */
  async boardLinks(pageId: string): Promise<BoardLink[]> {
    const { body } = await http('GET', `${this.baseUrl}/dev/state`);
    return (body.boardLinks as BoardLink[]).filter((link) => link.pageId === pageId);
  }
}
