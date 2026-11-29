import { afterEach, describe, expect, test } from 'bun:test';
import { Events, type Client } from 'discord.js';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LocalGameLink, LocalGuildLink } from '../gamelink/link';
import type { Guild } from './guild';
import { runBot, type BotMainDeps } from './main';

const dirs: string[] = [];
const makeTmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'rs-main-test-'));
  dirs.push(d);
  return d;
};

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

class FakeDiscordClient extends EventEmitter {
  user = { id: 'bot-1', tag: 'rs-bot#0001', username: 'rs-bot' };
  destroyed = false;
  constructor(public readonly contentIntent: boolean, private readonly onLogin: (c: FakeDiscordClient) => Promise<void>) {
    super();
  }
  async login(): Promise<string> {
    await this.onLogin(this);
    return 'ok';
  }
  async destroy(): Promise<void> {
    this.destroyed = true;
  }
}

function makeDeps(over: Partial<BotMainDeps> & {
  loginFn?: (c: FakeDiscordClient) => Promise<void>;
  onGuildMsg?: (text: string, direct: boolean, loadHistory: () => Promise<unknown[]>) => Promise<void>;
} = {}) {
  const root = makeTmp();
  const dataDir = join(root, 'data');
  const logs: string[] = [];
  const exits: number[] = [];
  const notifications: string[] = [];
  let watchdogStopped = false;
  let signalHandlers: {
    onInt: () => void; onTerm: () => void; onUncaught: (err: unknown) => void; onUnhandled: (err: unknown) => void;
  } | null = null;
  const clients: FakeDiscordClient[] = [];
  let attached = false;
  let stopped = false;

  const guildLink: LocalGuildLink = {
    name: 'main',
    account: 'hero1',
    proxyPort: 0,
    bootToken: 'boot-secret-9999',
    tabStatus: () => 'in_game',
    tabReason: () => null,
    proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
    latestFrame: () => null,
    frame: async () => null,
    portrait: async () => null,
    framesActive: () => false,
    startFrames: () => {},
    stopFrames: () => {},
    setJobActive: async () => {},
    actionsInFlight: () => 0,
    waitIdle: async () => true,
    drawCard: async () => null,
    logout: async () => true,
    relog: async () => true,
    reconnectProxy: () => {},
    close: async () => {},
    state: () => null,
  };
  const link: LocalGameLink = { guilds: new Map([['main', guildLink]]), close: async () => {} };

  const fakeGuild: Guild = {
    name: 'main',
    channelId: '123456789012345678',
    account: 'hero1',
    attach: async () => { attached = true; },
    tick: () => {},
    allowed: member => {
      const r = (member as { roles?: string[] } | null)?.roles;
      return Array.isArray(r) && r.includes('role-ok');
    },
    onMessage: async (_msg, text, direct, loadHistory) => {
      await over.onGuildMsg?.(text, direct, loadHistory);
    },
    onReaction: async () => {},
    onButton: async () => {},
    setPaused: () => {},
    isPaused: () => false,
    refreshCard: () => {},
    stop: async () => { stopped = true; },
  };

  const deps: BotMainDeps = {
    root,
    env: {
      RS_ACCOUNT: 'hero1',
      RS_PASSWORD: 'pwsecretlong123',
      RS_SERVER_HOST: 'game.example.org',
      DISCORD_TOKEN: 'tok-secret-value',
      DISCORD_CHANNEL_ID: '123456789012345678',
      DISCORD_ALLOWED_ROLE_ID: 'role-ok',
      BOT_ALLOW_UNSANDBOXED: '1',
      DATA_DIR: dataDir,
    },
    loadConfig: (e, r) => ({
      game: { serverHost: 'game.example.org', gatewayUrl: 'wss://game.example.org/gateway', botPageUrl: 'https://game.example.org/bot', fps: 15, proxyPort: 7790, account: { name: 'hero1', password: 'pw' }, chromePath: null },
      guilds: [{ name: 'main', channelId: '123456789012345678', allowedRoleId: 'role-ok', game: { serverHost: 'game.example.org', gatewayUrl: 'wss://game.example.org/gateway', botPageUrl: 'https://game.example.org/bot', fps: 15, proxyPort: 7790, account: { name: 'hero1', password: 'pw' }, chromePath: null }, dataDir, boxUser: null }],
      discordToken: e.DISCORD_TOKEN ?? 'tok',
      channelId: '123456789012345678',
      allowedRoleId: 'role-ok',
      model: 'claude-sonnet-5-5',
      escalationModel: null,
      smallModel: 'claude-haiku-5-5',
      readAll: true,
      effort: 'medium',
      maxTurns: 5,
      maxInstructionUsd: 2,
      maxInstructionMs: 60_000,
      monthlyCapUsd: 30,
      spendResetDay: 1,
      watchdogMs: 60_000,
      dataDir,
      idleGuard: true,
      queueMax: 5,
      userCooldownMs: 0,
      boxUser: null,
      boxBunPath: '/usr/local/bin/bun',
      jobLimits: { memoryBytes: 1024 * 1024 * 1024, pids: 128, cpuPercent: 100 },
      postsPerHour: 4,
      milestoneLevels: null,
      recapHourUtc: undefined,
      logThreadName: 'adventure-log',
      galleryThreadName: 'gallery',
      suppressNotifications: undefined,
      maxJobMin: 15,
      notesReviewHourUtc: null,
      cards: false,
      gamelink: null,
    }),
    prepareCgroup: () => ({ ok: false, reason: 'test' }),
    openLocalGameLink: async () => link,
    createKnowledgePack: () => ({ learnings: [], wiki: [], bodyReady: Promise.resolve(0) }) as never,
    readApiReference: () => '',
    startGuild: async () => fakeGuild,
    createClient: content => {
      const c = new FakeDiscordClient(content, over.loginFn ?? (async cl => { cl.emit(Events.ClientReady, cl); }));
      clients.push(c);
      return c as unknown as Client;
    },
    notify: s => { notifications.push(s); return true; },
    startWatchdog: () => ({ stop: () => { watchdogStopped = true; } }),
    exit: code => { exits.push(code); },
    writeErr: l => logs.push(l),
    registerSignals: h => { signalHandlers = h; return () => {}; },
    tickMs: 60_000,
    ...over,
  };

  return {
    deps, logs, exits, notifications, clients,
    isAttached: () => attached,
    isStopped: () => stopped,
    isWatchdogStopped: () => watchdogStopped,
    signals: () => signalHandlers!,
  };
}

describe('runBot lifecycle, routing, and resilience', () => {
  test('E6 + C11 + I11: emits READY=1, handles Shard events, Invalidated, and logs sanitized stack on uncaughtException', async () => {
    const ctx = makeDeps();
    const handle = await runBot(ctx.deps);
    expect(ctx.notifications).toEqual(['READY=1']);
    expect(ctx.isAttached()).toBe(true);

    const client = ctx.clients[0]!;
    client.emit(Events.ShardDisconnect, { code: 1006 }, 0);
    client.emit(Events.ShardReconnecting, 0);
    client.emit(Events.ShardResume, 0, 3);
    expect(ctx.logs.some(l => l.includes('disconnected (code 1006)'))).toBe(true);
    expect(ctx.logs.some(l => l.includes('reconnecting'))).toBe(true);
    expect(ctx.logs.some(l => l.includes('resumed (3 replayed)'))).toBe(true);

    // Uncaught exception sanitizes secrets and triggers shutdown(1).
    ctx.signals().onUncaught(new Error('crash with tok-secret-value and boot-secret-9999'));
    await new Promise(r => setTimeout(r, 20));
    expect(ctx.exits).toEqual([1]);
    expect(ctx.isStopped()).toBe(true);
    expect(ctx.isWatchdogStopped()).toBe(true);
    expect(ctx.logs.some(l => l.includes('uncaught exception:') && !l.includes('tok-secret-value') && !l.includes('boot-secret-9999'))).toBe(true);
    await handle.shutdown(0);
  });

  test('C11: Events.Invalidated triggers shutdown(1)', async () => {
    const ctx = makeDeps();
    await runBot(ctx.deps);
    ctx.clients[0]!.emit(Events.Invalidated);
    await new Promise(r => setTimeout(r, 20));
    expect(ctx.exits).toEqual([1]);
    expect(ctx.isStopped()).toBe(true);
  });

  test('C11: 4014 fallback retries without MessageContent intent, and skips retry if shutting down', async () => {
    let tries = 0;
    const ctx = makeDeps({
      loginFn: async c => {
        tries++;
        if (tries === 1) throw new Error('Used disallowed intents');
        c.emit(Events.ClientReady, c);
      },
    });
    const h = await runBot(ctx.deps);
    expect(ctx.clients.map(c => c.contentIntent)).toEqual([true, false]);
    expect(ctx.notifications).toEqual(['READY=1']);
    await h.shutdown(0);

    // Now test shutdown racing with 4014 login rejection: must NOT spawn 2nd client.
    let rejectLogin!: (e: Error) => void;
    let resolveDone2!: () => void;
    const done2 = new Promise<void>(r => { resolveDone2 = r; });
    const ctx2 = makeDeps({
      exit: () => { resolveDone2(); },
      loginFn: () => new Promise<void>((_res, rej) => { rejectLogin = rej; }),
    });
    const botPromise = runBot(ctx2.deps);
    await new Promise(r => setTimeout(r, 10));
    const shutting = ctx2.signals().onTerm;
    shutting();
    rejectLogin(new Error('Used disallowed intents'));
    await botPromise;
    await done2;
    expect(ctx2.clients).toHaveLength(1);
  });

  test('O5 + C7: seeds history once, fast-skips ambient chatter, and filters bots & unauthorized users', async () => {
    let fetchCalls = 0;
    const seen: { text: string; direct: boolean; history: unknown[] }[] = [];
    let doneResolve!: () => void;
    const done = new Promise<void>(r => { doneResolve = r; });
    const ctx = makeDeps({
      exit: () => { doneResolve(); },
      onGuildMsg: async (text, direct, loadHistory) => {
        seen.push({ text, direct, history: await loadHistory() });
      },
    });
    const handle = await runBot(ctx.deps);
    const client = ctx.clients[0]!;

    const channelObj = {
      id: '123456789012345678',
      messages: {
        fetch: async () => {
          fetchCalls++;
          return new Map([
            ['10', { id: '10', author: { id: 'u-bad', username: 'bad', bot: false }, member: { displayName: 'bad', roles: [] }, content: 'unauth injection' }],
            ['9', { id: '9', author: { id: 'other-bot', username: 'mee6', bot: true }, member: null, content: 'bot noise' }],
            ['8', { id: '8', author: { id: 'u-ok', username: 'alice', bot: false }, member: { displayName: 'Alice', roles: ['role-ok'] }, content: 'hi there' }],
          ]);
        },
      },
    };
    const mkMsg = (over: Record<string, unknown>) => ({
      channelId: '123456789012345678',
      channel: channelObj,
      attachments: new Map(),
      guild: { members: { me: { roles: { botRole: null } } } },
      mentions: { users: new Map(), roles: new Map(), repliedUser: null },
      reference: null,
      reply: async () => {},
      ...over,
    });

    // Ambient URL / other-mention / reply-to-other messages are fast-skipped without touching fetch or guild.onMessage.
    client.emit(Events.MessageCreate, mkMsg({
      id: '11', author: { id: 'u-ok', username: 'alice', bot: false }, member: { displayName: 'Alice', roles: ['role-ok'] },
      content: 'https://example.com/clip',
    }));
    client.emit(Events.MessageCreate, mkMsg({
      id: '12', author: { id: 'u-ok', username: 'alice', bot: false }, member: { displayName: 'Alice', roles: ['role-ok'] },
      content: '<@999> look at this', mentions: { users: new Map([['999', {}]]), roles: new Map(), repliedUser: null },
    }));
    await new Promise(r => setTimeout(r, 10));
    expect(fetchCalls).toBe(0);
    expect(seen).toHaveLength(0);

    // Real message seeds ring buffer once and excludes unauthorized user + other bot.
    client.emit(Events.MessageCreate, mkMsg({
      id: '13', author: { id: 'u-ok', username: 'alice', bot: false }, member: { displayName: 'Alice', roles: ['role-ok'] },
      content: 'chop some trees',
    }));
    await new Promise(r => setTimeout(r, 10));
    expect(fetchCalls).toBe(1);
    expect(seen).toHaveLength(1);
    // Excluded: unauthorized user ('bad') and other bot ('mee6'). Kept: Alice's history + ambient lines.
    expect(seen[0]!.history).toEqual([
      { author: 'Alice', isBot: false, text: 'hi there' },
      { author: 'Alice', isBot: false, text: 'https://example.com/clip' },
      { author: 'Alice', isBot: false, text: '<@999> look at this' },
    ]);

    // Second message uses ring buffer (zero additional REST fetches!).
    client.emit(Events.MessageCreate, mkMsg({
      id: '14', author: { id: 'u-ok', username: 'alice', bot: false }, member: { displayName: 'Alice', roles: ['role-ok'] },
      content: 'then bank them',
    }));
    await new Promise(r => setTimeout(r, 10));
    expect(fetchCalls).toBe(1);
    expect(seen[1]!.history).toEqual([
      { author: 'Alice', isBot: false, text: 'hi there' },
      { author: 'Alice', isBot: false, text: 'https://example.com/clip' },
      { author: 'Alice', isBot: false, text: '<@999> look at this' },
      { author: 'Alice', isBot: false, text: 'chop some trees' },
    ]);

    // Wait for full cleanup/db.close before temp dir removal in afterEach.
    await handle.shutdown(0);
    await done;
  });

  test('I9: bound-awaits waitKnowledgeReady(knowledge, 2_000) before starting guilds', async () => {
    let bodyResolved = false;
    let bodyReadyWhenGuildStarted = false;
    const ctx = makeDeps({
      createKnowledgePack: () => ({
        learnings: [],
        wiki: [],
        bodyReady: new Promise<number>(resolve => {
          setTimeout(() => { bodyResolved = true; resolve(12); }, 15);
        }),
      }) as never,
      startGuild: async (sh, g) => {
        bodyReadyWhenGuildStarted = bodyResolved;
        return {
          name: g.name, channelId: g.channelId, account: g.game.account.name,
          attach: async () => {}, tick: () => {}, allowed: () => true,
          onMessage: async () => {}, onReaction: async () => {}, onButton: async () => {},
          setPaused: () => {}, isPaused: () => false, refreshCard: () => {}, stop: async () => {},
        } as never;
      },
    });
    const handle = await runBot(ctx.deps);
    expect(bodyReadyWhenGuildStarted).toBe(true);
    expect(ctx.logs.some(l => l.includes('wiki body index ready: 12 item and shop pages'))).toBe(true);
    await handle.shutdown(0);
  });
});
