/**
 * The one place where meeting sources are registered. A new source is one module here (its provider, and
 * the routes its events arrive at) plus one line in `registerSources`; see docs/architecture.html, ADR-23.
 */
import type { MeetingSourceProvider, SourceRegistry } from '../../core/ports.js';
import type { Accounts } from '../accounts.js';
import type { Creation } from '../meetings/creation.js';
import type { Kernel } from '../meetings/kernel.js';
import type { Metering } from '../metering.js';
import { createNotionSource } from './notion.js';
import { createSlackSource } from './slack.js';

/** What a source module is built from. */
export interface SourceContext {
  k: Kernel;
  creation: Pick<Creation, 'ensure' | 'ensureAll'>;
  accounts: Pick<Accounts, 'readerOf' | 'claimOf'>;
  metering: Pick<Metering, 'planOf'>;
  /** Whether the deployment has its public Notion connection (people can sign in). */
  publicConnection: boolean;
}

/** The providers by the source type they are for: what the flows of the application (src/app/meetings) ask, instead of the name of a provider. */
export function createSourceRegistry(): SourceRegistry {
  const byType = new Map<string, MeetingSourceProvider>();
  return {
    register: (provider) => void byType.set(provider.type, provider),
    find: (source) => byType.get(source.type),
    of: (source) => byType.get(source.type) as MeetingSourceProvider,
    all: () => [...byType.values()],
  };
}

/** Builds every source, registers its provider, and returns the sources (their routes are the app's). */
export function registerSources(registry: SourceRegistry, context: SourceContext) {
  const notion = createNotionSource(context);
  const slack = createSlackSource(context);
  registry.register(notion.provider);
  registry.register(slack.provider);
  return { notion, slack };
}
