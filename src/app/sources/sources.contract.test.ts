/**
 * The contract every registered meeting source provider keeps, whatever its source is. It runs against
 * the providers `registerSources` registers: a new provider is covered as soon as it is registered, and
 * fails here until `SAMPLES` says what its detection finds.
 */
import { describe, expect, it } from 'vitest';
import type { Detection, MeetingSourceProvider } from '../../core/ports.js';
import type { DetectedHuddle, DetectedMeetingBlock } from '../../core/types.js';
import { createMemoryWorld } from '../../local/memory.js';
import { createAccounts } from '../accounts.js';
import { createSubscriptions } from '../billing.js';
import { defaultConfig } from '../config.js';
import { createCreation } from '../meetings/creation.js';
import { createFunnel } from '../funnel.js';
import { createKernel } from '../meetings/kernel.js';
import { createLinks } from '../meetings/links.js';
import { createUsage } from '../meetings/usage.js';
import { createMetering } from '../metering.js';
import { createSourceRegistry, registerSources } from './index.js';
import { notionPages } from './notion-pages.js';

const BLOCK: DetectedMeetingBlock = {
  pageId: '11111111-1111-4111-8111-111111111111',
  blockId: '22222222-2222-4222-8222-222222222222',
  parentId: '',
  title: 'Weekly',
  state: 'in_progress',
  transcriptBlockId: '',
  lastActivityAt: '',
};
const HUDDLE: DetectedHuddle = { teamId: 'T1', channelId: 'C1', messageTs: '1700000000.000100', title: '', state: 'in_progress', lastActivityAt: '' };

/** What the detection of each provider finds, by source type. */
const SAMPLES: Record<string, Detection> = { notion: BLOCK, slack: HUDDLE };

function registered(): MeetingSourceProvider[] {
  const deps = createMemoryWorld();
  const config = defaultConfig({ publicBaseUrl: 'https://board.example' });
  const k = createKernel(deps, config);
  const metering = createMetering(deps, config);
  const sources = createSourceRegistry();
  const accounts = createAccounts(deps, config, false, metering, notionPages(deps.orgConnections), createSubscriptions(deps, metering));
  const creation = createCreation(k, createUsage(k, metering, createFunnel(deps)), createLinks(k, sources, accounts));
  registerSources(sources, { k, creation, accounts, metering, publicConnection: false });
  return sources.all();
}

describe('meeting source providers: the contract', () => {
  const providers = registered();

  it('registers each provider under a source type of its own', () => {
    const types = providers.map((provider) => provider.type);
    expect(types).toEqual(['notion', 'slack']);
    expect(new Set(types).size).toBe(types.length);
  });

  it.each(providers.map((provider) => [provider.type, provider] as const))('%s: what it finds becomes a meeting source of its own type, bound by its first source key', (type, provider) => {
    const found = SAMPLES[type] as Detection;
    expect(found, `SAMPLES has no detection for ${type}`).toBeDefined();
    const source = provider.sourceOf(found);
    expect(source.type).toBe(type);
    expect(typeof provider.titleOf(found)).toBe('string');
    for (const orgId of ['default', 'org_a']) {
      const key = provider.sourceKey(orgId, source);
      expect(key).not.toBe('');
      expect(provider.sourceKeys(orgId, source)[0]).toBe(key);
    }
    expect(provider.deletedMarkSeconds).toBeGreaterThan(0);
  });

  it.each(providers.map((provider) => [provider.type, provider] as const))('%s: declares how its speakers and its link behave', (_type, provider) => {
    expect(typeof provider.capabilities.stableSpeakers).toBe('boolean');
    expect(typeof provider.capabilities.linkOnlyAtSource).toBe('boolean');
  });
});
