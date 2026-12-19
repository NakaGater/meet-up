/**
 * Which gateway acts for which org, and for how long a container remembers it. The token store is the
 * in-memory one (it records every read); a "gateway" here is just an object that knows its token.
 */
import { describe, expect, it } from 'vitest';
import { InvalidOrgIdError, InvalidUserIdError } from '../core/org.js';
import type { NotionGateway, SlackGateway } from '../core/ports.js';
import { FixedClock, MemoryOrgTokenStore } from '../local/memory.js';
import { CachedOrgConnections, CONNECTION_CACHE_SECONDS } from './org-connections.js';

/** The user of an org whose connection is meant, where a test is not about users. */
const U = 'user-1';

type Made = { kind: 'notion' | 'slack'; token: string };
const made = (gateway: unknown): Made => gateway as Made;

function setup() {
  const clock = new FixedClock('2026-03-01T10:00:00.000Z');
  const tokens = new MemoryOrgTokenStore();
  const defaults = { notion: { kind: 'notion', token: 'default' } as unknown as NotionGateway, slack: { kind: 'slack', token: 'default' } as unknown as SlackGateway };
  const created: Made[] = [];
  const create = (kind: Made['kind']) => (token: string) => {
    const gateway: Made = { kind, token };
    created.push(gateway);
    return gateway as never;
  };
  const connections = new CachedOrgConnections({ tokens, defaults, create: { notion: create('notion'), slack: create('slack') }, clock });
  return { clock, tokens, defaults, created, connections };
}

describe('CachedOrgConnections', () => {
  it('is the cache time the documentation promises: 5 minutes', () => {
    expect(CONNECTION_CACHE_SECONDS).toBe(300);
  });

  it('gives every org the gateway made from its own token, per provider', async () => {
    const s = setup();
    await s.tokens.put('acme', U, 'notion', 'ntn_acme');
    await s.tokens.put('acme', U, 'slack', 'xoxb-acme');
    await s.tokens.put('beta', U, 'notion', 'ntn_beta');
    await s.tokens.put('beta', U, 'slack', 'xoxb-beta');
    expect(made(await s.connections.notionFor('acme', U))).toEqual({ kind: 'notion', token: 'ntn_acme' });
    expect(made(await s.connections.slackFor('acme', U))).toEqual({ kind: 'slack', token: 'xoxb-acme' });
    expect(made(await s.connections.notionFor('beta', U))).toEqual({ kind: 'notion', token: 'ntn_beta' });
    expect(made(await s.connections.slackFor('beta', U))).toEqual({ kind: 'slack', token: 'xoxb-beta' });
    expect(s.tokens.reads).toEqual([
      { orgId: 'acme', userId: U, provider: 'notion' },
      { orgId: 'acme', userId: U, provider: 'slack' },
      { orgId: 'beta', userId: U, provider: 'notion' },
      { orgId: 'beta', userId: U, provider: 'slack' },
    ]);
  });

  it('gives the default org the gateways of the deployment, without reading the store, even if the store held a token for it', async () => {
    const s = setup();
    await s.tokens.put('default', U, 'notion', 'ntn_planted');
    await s.tokens.put('default', U, 'slack', 'xoxb-planted');
    expect(await s.connections.notionFor('default', U)).toBe(s.defaults.notion);
    expect(await s.connections.slackFor('default', U)).toBe(s.defaults.slack);
    expect(s.tokens.reads).toEqual([]);
    expect(s.created).toEqual([]);
    expect(s.connections.size).toBe(0);
  });

  it('gives an org without a connection nothing: neither the default gateway nor that of another org, per provider', async () => {
    const s = setup();
    await s.tokens.put('acme', U, 'notion', 'ntn_acme');
    await s.tokens.put('beta', U, 'slack', 'xoxb-beta');
    await s.connections.notionFor('acme', U);
    await s.connections.slackFor('beta', U);
    expect(await s.connections.notionFor('beta', U)).toBeUndefined();
    expect(await s.connections.slackFor('acme', U)).toBeUndefined();
    expect(await s.connections.notionFor('gamma', U)).toBeUndefined();
    expect(await s.connections.slackFor('gamma', U)).toBeUndefined();
    expect(s.created).toHaveLength(2);
  });

  it('does not remember that an org has none: a connection that is stored works at the next use', async () => {
    const s = setup();
    expect(await s.connections.notionFor('acme', U)).toBeUndefined();
    expect(s.connections.size).toBe(0);
    await s.tokens.put('acme', U, 'notion', 'ntn_acme');
    expect(made(await s.connections.notionFor('acme', U)).token).toBe('ntn_acme');
  });

  it('remembers a gateway for 5 minutes and not a millisecond longer, then reads the token again', async () => {
    const s = setup();
    await s.tokens.put('acme', U, 'notion', 'ntn_first');
    const first = await s.connections.notionFor('acme', U);
    await s.tokens.put('acme', U, 'notion', 'ntn_second');
    s.clock.advanceMs(300_000 - 1);
    expect(await s.connections.notionFor('acme', U)).toBe(first);
    expect(s.tokens.reads).toHaveLength(1);
    s.clock.advanceMs(1);
    const second = await s.connections.notionFor('acme', U);
    expect(made(second).token).toBe('ntn_second');
    expect(s.tokens.reads).toHaveLength(2);
    // The five minutes of the new one count from its own read, not from the first.
    s.clock.advanceMs(300_000 - 1);
    expect(await s.connections.notionFor('acme', U)).toBe(second);
    expect(s.tokens.reads).toHaveLength(2);
  });

  it('counts the five minutes from before the read, however long the read took', async () => {
    const s = setup();
    await s.tokens.put('acme', U, 'notion', 'ntn_acme');
    const slow = new CachedOrgConnections({
      tokens: {
        get: async (orgId, userId, provider) => {
          s.clock.advance(100);
          return s.tokens.get(orgId, userId, provider);
        },
      },
      defaults: s.defaults,
      create: { notion: (token) => ({ token }) as never, slack: (token) => ({ token }) as never },
      clock: s.clock,
    });
    await slow.notionFor('acme', U);
    s.clock.advance(199);
    await slow.notionFor('acme', U);
    expect(s.tokens.reads).toHaveLength(1);
    s.clock.advance(1);
    await slow.notionFor('acme', U);
    expect(s.tokens.reads).toHaveLength(2);
  });

  it('stops using a connection that was removed within the five minutes: then the org has none', async () => {
    const s = setup();
    await s.tokens.put('acme', U, 'slack', 'xoxb-acme');
    const gateway = await s.connections.slackFor('acme', U);
    await s.tokens.delete('acme', U, 'slack');
    s.clock.advance(299);
    expect(await s.connections.slackFor('acme', U)).toBe(gateway);
    s.clock.advance(1);
    expect(await s.connections.slackFor('acme', U)).toBeUndefined();
    expect(s.connections.size).toBe(0);
    expect(await s.connections.slackFor('acme', U)).toBeUndefined();
  });

  it('forgets one connection at once when told to, and only that one', async () => {
    const s = setup();
    for (const org of ['acme', 'beta']) {
      await s.tokens.put(org, U, 'notion', `ntn_${org}`);
      await s.tokens.put(org, U, 'slack', `xoxb-${org}`);
    }
    const before = { acmeSlack: await s.connections.slackFor('acme', U), betaNotion: await s.connections.notionFor('beta', U) };
    await s.connections.notionFor('acme', U);
    await s.tokens.put('acme', U, 'notion', 'ntn_acme_new');
    await s.tokens.put('acme', U, 'slack', 'xoxb-acme-new');
    await s.tokens.put('beta', U, 'notion', 'ntn_beta_new');
    s.connections.forget('acme', U, 'notion');
    expect(s.connections.size).toBe(2);
    expect(made(await s.connections.notionFor('acme', U)).token).toBe('ntn_acme_new');
    expect(await s.connections.slackFor('acme', U)).toBe(before.acmeSlack);
    expect(await s.connections.notionFor('beta', U)).toBe(before.betaNotion);
    // Forgetting what is not remembered, or the default org's, changes nothing.
    s.connections.forget('gamma', U, 'slack');
    s.connections.forget('default', U, 'notion');
    expect(s.connections.size).toBe(3);
    expect(await s.connections.notionFor('default', U)).toBe(s.defaults.notion);
  });

  it('keeps the two providers of an org, and orgs whose ids run into each other, apart in what it remembers', async () => {
    const s = setup();
    await s.tokens.put('a', U, 'notion', 'ntn_a');
    await s.tokens.put('a', U, 'slack', 'xoxb-a');
    await s.tokens.put('a-notion', U, 'slack', 'xoxb-a-notion');
    expect(made(await s.connections.notionFor('a', U)).token).toBe('ntn_a');
    expect(made(await s.connections.slackFor('a', U)).token).toBe('xoxb-a');
    expect(made(await s.connections.slackFor('a-notion', U)).token).toBe('xoxb-a-notion');
    expect(made(await s.connections.notionFor('a', U)).kind).toBe('notion');
    expect(s.connections.size).toBe(3);
    expect(s.tokens.reads).toHaveLength(3);
  });

  it('drops every gateway whose time is up whenever one is read afresh, and keeps the others', async () => {
    const s = setup();
    await s.tokens.put('acme', U, 'notion', 'ntn_acme');
    await s.tokens.put('beta', U, 'notion', 'ntn_beta');
    await s.tokens.put('gamma', U, 'notion', 'ntn_gamma');
    await s.connections.notionFor('acme', U);
    s.clock.advance(200);
    const beta = await s.connections.notionFor('beta', U);
    expect(s.connections.size).toBe(2);
    // acme's time is up exactly now; beta has 200 s left. Reading gamma drops acme only.
    s.clock.advance(100);
    await s.connections.notionFor('gamma', U);
    expect(s.connections.size).toBe(2);
    expect(await s.connections.notionFor('beta', U)).toBe(beta);
    expect(s.tokens.reads.map((read) => read.orgId)).toEqual(['acme', 'beta', 'gamma']);
  });

  it('remembers nothing of a read that failed, and passes the failure on: no gateway instead', async () => {
    const s = setup();
    let fail = true;
    const failing = new CachedOrgConnections({
      tokens: {
        get: async () => {
          if (fail) throw new Error('unreadable');
          return 'ntn_acme';
        },
      },
      defaults: s.defaults,
      create: { notion: (token) => ({ token }) as never, slack: (token) => ({ token }) as never },
      clock: s.clock,
    });
    await expect(failing.notionFor('acme', U)).rejects.toThrow('unreadable');
    await expect(failing.slackFor('acme', U)).rejects.toThrow('unreadable');
    expect(failing.size).toBe(0);
    fail = false;
    expect(made(await failing.notionFor('acme', U)).token).toBe('ntn_acme');
  });

  it.each(['', 'a#b', 'acme#notion', 'x'.repeat(65)])('refuses %j as an org, reading and remembering nothing', async (org) => {
    const s = setup();
    await expect(s.connections.notionFor(org, U)).rejects.toBeInstanceOf(InvalidOrgIdError);
    await expect(s.connections.slackFor(org, U)).rejects.toBeInstanceOf(InvalidOrgIdError);
    expect(() => s.connections.forget(org, U, 'notion')).toThrow(InvalidOrgIdError);
    expect(s.tokens.reads).toEqual([]);
  });

  it.each(['', 'a#b', 'acme#notion', 'x'.repeat(65)])('refuses %j as a user of an org, reading and remembering nothing', async (user) => {
    const s = setup();
    await expect(s.connections.notionFor('acme', user)).rejects.toBeInstanceOf(InvalidUserIdError);
    await expect(s.connections.slackFor('acme', user)).rejects.toBeInstanceOf(InvalidUserIdError);
    expect(() => s.connections.forget('acme', user, 'notion')).toThrow(InvalidUserIdError);
    expect(s.tokens.reads).toEqual([]);
  });

  it("gives the default org the deployment's own gateways whatever user is named, even none", async () => {
    const s = setup();
    for (const user of ['', U, 'a#b']) {
      expect(await s.connections.notionFor('default', user)).toBe(s.defaults.notion);
      expect(await s.connections.slackFor('default', user)).toBe(s.defaults.slack);
    }
    expect(s.tokens.reads).toEqual([]);
  });

  it('gives each user of an org the gateway made from that user\'s own token: never a colleague\'s, and none to a user who has no token', async () => {
    const s = setup();
    await s.tokens.put('acme', 'ann', 'notion', 'ntn_ann');
    await s.tokens.put('acme', 'bob', 'notion', 'ntn_bob');
    expect(made(await s.connections.notionFor('acme', 'ann')).token).toBe('ntn_ann');
    expect(made(await s.connections.notionFor('acme', 'bob')).token).toBe('ntn_bob');
    // Remembered per user: Ann's gateway is never handed to anyone else, though it is in memory.
    expect(await s.connections.notionFor('acme', 'cid')).toBeUndefined();
    expect(await s.connections.notionFor('beta', 'ann')).toBeUndefined();
    expect(made(await s.connections.notionFor('acme', 'ann')).token).toBe('ntn_ann');
    expect(s.tokens.reads).toEqual([
      { orgId: 'acme', userId: 'ann', provider: 'notion' },
      { orgId: 'acme', userId: 'bob', provider: 'notion' },
      { orgId: 'acme', userId: 'cid', provider: 'notion' },
      { orgId: 'beta', userId: 'ann', provider: 'notion' },
    ]);
  });

  it("forgets one user's connection and leaves the colleague's remembered", async () => {
    const s = setup();
    await s.tokens.put('acme', 'ann', 'notion', 'ntn_ann');
    await s.tokens.put('acme', 'bob', 'notion', 'ntn_bob');
    const bob = await s.connections.notionFor('acme', 'bob');
    await s.connections.notionFor('acme', 'ann');
    await s.tokens.delete('acme', 'ann', 'notion');
    await s.tokens.put('acme', 'bob', 'notion', 'ntn_bob_2');
    s.connections.forget('acme', 'ann', 'notion');
    expect(await s.connections.notionFor('acme', 'ann')).toBeUndefined();
    expect(await s.connections.notionFor('acme', 'bob')).toBe(bob);
  });
});
