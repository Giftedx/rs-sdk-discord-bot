import { describe, expect, test } from 'bun:test';
import { GatewayIntentBits, Partials, REST } from 'discord.js';
import { profileEditor } from './discord-art';
import { IconCache } from '../cards/icons';
import { FakeTimers } from '../testing/fake-timers';
import { MainPosts, MAX_IN_MEMORY_EVENTS } from '../discord/posts';
import { createRateLimit } from '../shared/concurrency';
import { DISCORD_CACHE_LIMITS, DISCORD_SWEEPERS, discordClientOptions } from './client-options';
import { createAdmission } from './router';

describe('discordClientOptions', () => {
  test('profile edits expose rate headers and share the retry delay with avatar edits', async () => {
    const calls: unknown[] = [];
    const rest = new REST({
      ...discordClientOptions(false).rest,
      makeRequest: async (url, init) => {
        calls.push([decodeURIComponent(String(url)), init.method, JSON.parse(String(init.body))]);
        const response = calls.length === 1
          ? new Response(JSON.stringify({ banner: 'hash' }), { headers: { 'X-RateLimit-Remaining': '3' } })
          : new Response('{}', { status: 429, headers: { 'Retry-After': '91' } });
        return {
          body: null, bodyUsed: false, status: response.status, statusText: response.statusText,
          ok: response.ok, headers: response.headers, json: () => response.json(),
          text: () => response.text(), arrayBuffer: () => response.arrayBuffer(),
        };
      },
    }).setToken('x');
    const edit = profileEditor({ rest }, '123456789012345678');
    const result = await edit({ banner: 'image' });
    expect(result.banner).toBe('hash');
    expect(result.headers.get('x-ratelimit-remaining')).toBe('3');
    expect(calls[0]).toEqual([expect.stringContaining('/guilds/123456789012345678/members/@me'), 'PATCH', { banner: 'image' }]);
    await expect(edit({ banner: 'new' })).rejects.toMatchObject({ status: 429 });
    const failure = await edit({ avatar: 'portrait' }).catch(e => e);
    expect(failure.retryAfter).toBeGreaterThan(90_000);
    expect(calls).toHaveLength(2);
  }, 3000);

  test('enables bounded caches, sweepers, and expected intents/partials', () => {
    const withContent = discordClientOptions(true);
    expect(withContent.intents).toEqual([
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.MessageContent,
    ]);
    expect(withContent.partials).toEqual([Partials.Message, Partials.Reaction, Partials.User]);
    expect(typeof withContent.makeCache).toBe('function');
    expect(withContent.sweepers).toBe(DISCORD_SWEEPERS);
    expect(DISCORD_CACHE_LIMITS.MessageManager).toBe(50);
    expect(DISCORD_CACHE_LIMITS.PresenceManager).toBe(0);
    expect(DISCORD_CACHE_LIMITS.ReactionUserManager).toBe(0);

    const withoutContent = discordClientOptions(false);
    expect(withoutContent.intents).not.toContain(GatewayIntentBits.MessageContent);
  });

  test('GuildMemberManager keepOverLimit retains only the bot member', () => {
    const keep = DISCORD_CACHE_LIMITS.GuildMemberManager.keepOverLimit;
    expect(keep({ id: 'bot-1', client: { user: { id: 'bot-1' } } })).toBe(true);
    expect(keep({ id: 'user-2', client: { user: { id: 'bot-1' } } })).toBe(false);
    expect(keep({ id: 'user-2', client: { user: null } })).toBe(false);
  });
});

describe('bounded caches in bot helpers, icons, and posts', () => {
  test('createAdmission prunes expired users and enforces maxTrackedUsers', () => {
    let t = 1_000;
    const { check, commit } = createAdmission({ max: 10, userCooldownMs: 1_000, now: () => t, maxTrackedUsers: 4 });
    const admit = (user: string) => {
      const result = check(user, 'hi', 0);
      if (result.ok) commit(user);
      return result;
    };
    for (let i = 0; i < 6; i++) {
      expect(admit(`u${i}`).ok).toBe(true);
    }
    // u0 and u1 were evicted by the cap, so u0 is admitted again immediately while u5 is on cooldown.
    expect(admit('u5')).toEqual({ ok: false, reason: 'cooldown' });
    expect(admit('u0').ok).toBe(true);
    t += 2_000;
    expect(admit('u5').ok).toBe(true);
  });

  test('createRateLimit evicts expired buckets and bounds tracked keys', () => {
    let t = 1_000;
    const allow = createRateLimit(1, 1_000, () => t, 3);
    expect(allow('k0')).toBe(true);
    expect(allow('k1')).toBe(true);
    expect(allow('k2')).toBe(true);
    expect(allow('k3')).toBe(true);
    // k0 was evicted when k3 entered; k3 is still rate-limited.
    expect(allow('k3')).toBe(false);
    expect(allow('k0')).toBe(true);
    t += 2_000;
    expect(allow('k3')).toBe(true);
  });

  test('IconCache bounds failedAt entries to maxEntries', async () => {
    let calls = 0;
    let t = 1_000;
    const cache = new IconCache({
      iconHost: 'http://localhost:8888',
      maxEntries: 3,
      retryAfterMs: 60_000,
      now: () => t,
      fetch: async () => {
        calls++;
        return { ok: false, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) };
      },
    });
    for (const id of [1, 2, 3, 4]) {
      expect(await cache.get(id)).toBeNull();
    }
    expect(calls).toBe(4);
    // id 4 is still cached as failed; id 1 was evicted when id 4 pushed size over 3.
    expect(await cache.get(4)).toBeNull();
    expect(calls).toBe(4);
    expect(await cache.get(1)).toBeNull();
    expect(calls).toBe(5);
  });

  test('MainPosts.record caps retained in-memory events at MAX_IN_MEMORY_EVENTS', () => {
    const timers = new FakeTimers(1_000_000);
    const posts = new MainPosts({
      channel: { send: async () => {} },
      secrets: [],
      timers,
      log: () => {},
    });
    for (let i = 0; i < MAX_IN_MEMORY_EVENTS + 50; i++) {
      posts.record({ kind: 'item_gain', items: [{ name: 'Logs', count: 1 }] });
    }
    expect(posts.recap().events).toBe(MAX_IN_MEMORY_EVENTS);
  });
});
