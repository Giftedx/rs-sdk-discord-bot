import { afterEach, describe, expect, test } from 'bun:test';
import { Events, type Client } from 'discord.js';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gamelinkWaitReason } from '../gamelink/client';
import type { GamelinkHealthSnapshot, LocalGameLink, LocalGuildLink } from '../gamelink/link';
import { openDb } from '../orchestrator/db';
import type { Guild } from './guild';
import {
  createChannelHistoryBuffer, mentionsBot, runBot, stripMentions, takeRevisionFlag, type BotMainDeps,
} from './main';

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
    tabStatus: () => 'in_game',
    tabReason: () => null,
    proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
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
    onCommand: async () => {},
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

  test('D-02 + D-03 + D-07 + D-08 + D-09: READY=1 waits for attach, slash commands register & dispatch, @everyone skips, deletes prune history, cold-start fetch deduplicates, SSE ticks, and health alerts deduplicate', async () => {
    let resolveAttach!: () => void;
    const attachGate = new Promise<void>(r => { resolveAttach = r; });
    const slashRegistered: unknown[][] = [];
    const commandsHandled: string[] = [];
    const alertMessages: string[] = [];
    let guildTicks = 0;
    let nowMs = 1_000_000;
    let onSseEvent: ((g: string, k: string) => void) | undefined;
    let tabStatusVal: 'in_game' | 'login_refused' = 'in_game';
    let proxyConn = true;
    let cardErrCount = 0;
    let shmUsed = 900;

    const ctx = makeDeps({
      now: () => nowMs,
      healthPollMs: 1_000,
      connectGameLink: async o => {
        onSseEvent = o.onEvent;
        return {
          guilds: new Map([['main', {
            name: 'main', account: 'hero1', proxyPort: 0, bootToken: 'tok-1234',
            tabStatus: () => tabStatusVal, tabReason: () => 'bad pass',
            proxyStatus: () => ({ connected: proxyConn, gateway: 'direct', lastError: 'dropped', reconnects: 0 }),
            latestFrame: () => null, frame: async () => null, portrait: async () => null,
            framesActive: () => false, startFrames: () => {}, stopFrames: () => {},
            setJobActive: async () => {}, actionsInFlight: () => 0, waitIdle: async () => true,
            drawCard: async () => null, logout: async () => true, close: async () => {}, state: () => null,
          }]]),
          health: async () => ({
            browser: { connected: true, pid: 100, processCount: 2, pssMb: 2_500 },
            shm: { totalBytes: 1_000, freeBytes: 100, usedBytes: shmUsed },
            guilds: { main: { cardErrors: cardErrCount } },
          }),
          close: async () => {},
        };
      },
      loadConfig: (e, r) => ({
        ...makeDeps().deps.loadConfig!(e, r),
        gamelink: { socketPath: '/run/rs-gamelink/gamelink.sock', tokenFile: '/etc/gl/token' },
        registerSlashCommands: true,
        alertChannelId: '999999999999999999',
      }),
      readTokenFile: () => 'x'.repeat(32),
      startGuild: async (_sh, g) => ({
        name: g.name, channelId: g.channelId, account: g.game.account.name,
        tabStatus: () => tabStatusVal,
        tabReason: () => 'bad pass',
        proxyStatus: () => ({ connected: proxyConn, gateway: 'direct', lastError: 'dropped', reconnects: 0 }),
        attach: async () => { await attachGate; },
        tick: () => { guildTicks++; },
        allowed: () => true,
        onMessage: async () => {},
        onReaction: async () => {},
        onButton: async () => {},
        onCommand: async i => { commandsHandled.push(i.commandName); },
        setPaused: () => {},
        isPaused: () => false,
        refreshCard: () => {},
        stop: async () => {},
      }),
      createClient: content => {
        const c = new FakeDiscordClient(content, async cl => { cl.emit(Events.ClientReady, cl); });
        (c as unknown as Record<string, unknown>).channels = {
          cache: new Map([[
            '123456789012345678',
            { guild: { id: 'g-1', commands: { set: async (cmds: unknown[]) => { slashRegistered.push(cmds); } } } },
          ]]),
          fetch: async (id: string) => (id === '999999999999999999'
            ? { send: async (p: { content: string }) => { alertMessages.push(p.content); } }
            : null),
        };
        ctx.clients.push(c);
        return c as unknown as Client;
      },
    });

    const botPromise = runBot(ctx.deps);
    await new Promise(r => setTimeout(r, 15));
    // READY=1 must NOT be emitted while attach() is still pending.
    expect(ctx.notifications).toEqual([]);

    resolveAttach();
    const handle = await botPromise;
    expect(ctx.notifications).toEqual(['READY=1']);
    expect(slashRegistered).toHaveLength(1);
    expect(slashRegistered[0]).toHaveLength(5);

    // InteractionCreate dispatches isChatInputCommand() onto g.onCommand().
    ctx.clients[0]!.emit(Events.InteractionCreate, {
      channelId: '123456789012345678',
      isButton: () => false,
      isChatInputCommand: () => true,
      commandName: 'status',
    });
    await new Promise(r => setTimeout(r, 10));
    expect(commandsHandled).toEqual(['status']);

    // S3: SSE status event triggers immediate poller tick.
    onSseEvent?.('main', 'status');
    await new Promise(r => setTimeout(r, 10));
    expect(guildTicks).toBeGreaterThanOrEqual(1);

    // E4: Health polling + login_refused + >5m disconnect send deduplicated alerts to ALERT_CHANNEL_ID.
    tabStatusVal = 'login_refused';
    proxyConn = false;
    cardErrCount = 2;
    handle.tick();
    nowMs += 6 * 60_000;
    handle.tick();
    await new Promise(r => setTimeout(r, 20));
    expect(alertMessages.some(m => m.includes('/dev/shm'))).toBe(true);
    expect(alertMessages.some(m => m.includes('PSS'))).toBe(true);
    expect(alertMessages.some(m => m.includes('Card rendering errors'))).toBe(true);
    expect(alertMessages.some(m => m.includes('Game login refused'))).toBe(true);
    expect(alertMessages.some(m => m.includes('Gateway disconnected for >5 minutes'))).toBe(true);

    const prevCount = alertMessages.length;
    nowMs += 10_000;
    handle.tick();
    await new Promise(r => setTimeout(r, 10));
    expect(alertMessages.length).toBe(prevCount); // deduplicated within 30m cooldown

    await handle.shutdown(0);
  });

  test('D-03 + D-07 + D-08: @everyone fast-skips, MessageDelete/BulkDelete prune history, cold-start fetch deduplicates, and attach rejection triggers shutdown', async () => {
    let fetchCalls = 0;
    const seenHistories: unknown[][] = [];
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>(r => { releaseFetch = r; });

    const ctx = makeDeps({
      onGuildMsg: async (_t, _d, loadHistory) => {
        seenHistories.push(await loadHistory());
      },
    });
    const handle = await runBot(ctx.deps);
    const client = ctx.clients[0]!;
    const channelObj = {
      id: '123456789012345678',
      messages: {
        fetch: async () => {
          fetchCalls++;
          await fetchGate;
          return new Map([['1', { id: '1', author: { id: 'u1', username: 'alice', bot: false }, member: { displayName: 'Alice', roles: ['role-ok'] }, content: 'old line' }]]);
        },
      },
    };
    const mkMsg = (over: Record<string, unknown>) => ({
      channelId: '123456789012345678',
      channel: channelObj,
      attachments: new Map(),
      guild: { members: { me: { roles: { botRole: null } } } },
      mentions: { everyone: false, users: new Map(), roles: new Map(), repliedUser: null },
      reference: null,
      reply: async () => {},
      ...over,
    });

    // Ambient @everyone is fast-skipped before touching fetch.
    client.emit(Events.MessageCreate, mkMsg({
      id: '2',
      author: { id: 'u1', username: 'alice', bot: false },
      member: { displayName: 'Alice', roles: ['role-ok'] },
      mentions: { everyone: true, users: new Map(), roles: new Map(), repliedUser: null },
      content: '@everyone hello',
    }));
    await new Promise(r => setTimeout(r, 10));
    expect(fetchCalls).toBe(0);

    // Concurrent messages trigger only ONE cold-start messages.fetch().
    client.emit(Events.MessageCreate, mkMsg({ id: '3', author: { id: 'u1', username: 'alice', bot: false }, member: { displayName: 'Alice', roles: ['role-ok'] }, content: 'msg 3' }));
    client.emit(Events.MessageCreate, mkMsg({ id: '4', author: { id: 'u1', username: 'alice', bot: false }, member: { displayName: 'Alice', roles: ['role-ok'] }, content: 'msg 4' }));
    await new Promise(r => setTimeout(r, 10));
    expect(fetchCalls).toBe(1);
    releaseFetch();
    await new Promise(r => setTimeout(r, 20));
    expect(seenHistories).toHaveLength(2);

    // MessageDelete and MessageBulkDelete remove messages from historyBuffer.
    client.emit(Events.MessageDelete, { channelId: '123456789012345678', id: '3' });
    client.emit(Events.MessageBulkDelete, new Map([['1', {}]]), { id: '123456789012345678' });
    client.emit(Events.MessageCreate, mkMsg({ id: '5', author: { id: 'u1', username: 'alice', bot: false }, member: { displayName: 'Alice', roles: ['role-ok'] }, content: 'msg 5' }));
    await new Promise(r => setTimeout(r, 15));
    expect(seenHistories[2]!.map((l: unknown) => (l as { text: string }).text)).toEqual(['@everyone hello', 'msg 4']);

    await handle.shutdown(0);

    // D-07: attach() rejection routes to onFatal -> shutdown(1).
    const ctxFail = makeDeps({
      startGuild: async (_sh, g) => ({
        name: g.name, channelId: g.channelId, account: g.game.account.name,
        tabStatus: () => 'in_game', tabReason: () => null,
        proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
        attach: async () => { throw new Error('boom attach'); },
        tick: () => {}, allowed: () => true, onMessage: async () => {}, onReaction: async () => {},
        onButton: async () => {}, onCommand: async () => {}, setPaused: () => {}, isPaused: () => false, refreshCard: () => {}, stop: async () => {},
      }),
    });
    await runBot(ctxFail.deps);
    expect(ctxFail.exits).toEqual([1]);
    expect(ctxFail.logs.some(l => l.includes('attach failed: boom attach'))).toBe(true);
  });

  test('CLI entrypoint executes runBot when invoked directly', async () => {
    const proc = Bun.spawn([process.execPath, '--no-env-file', 'src/bot/main.ts'], {
      cwd: resolve(import.meta.dir, '..', '..'),
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', USERPROFILE: process.env.USERPROFILE ?? '' },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const code = await proc.exited;
    const err = await new Response(proc.stderr).text();
    expect(code).toBe(2);
    expect(err).toContain('DISCORD_TOKEN');
  });

  test('F-018 + F-019: alertChannelCache retries after transient fetch failure, and pollHealth alerts on browser disconnect, authFailures, and proxyAuthFailures', async () => {
    let nowMs = 2_000_000;
    let fetchAttempt = 0;
    const alertMessages: string[] = [];
    let getHealth: ((g: string) => string | null) | undefined;
    let healthSnap: GamelinkHealthSnapshot = {
      authFailures: 0,
      browser: { connected: false, pid: 100, processCount: 1, pssMb: 512 },
      shm: { totalBytes: 1_000, freeBytes: 500, usedBytes: 500 },
      guilds: { main: { cardErrors: 0, proxyAuthFailures: 0 } },
    };

    const ctx = makeDeps({
      now: () => nowMs,
      healthPollMs: 1_000,
      openDb: () => openDb(':memory:'),
      connectGameLink: async () => ({
        guilds: new Map([['main', {
          name: 'main', account: 'hero1', proxyPort: 0, bootToken: 'tok-1234',
          tabStatus: () => 'in_game' as const, tabReason: () => null,
          proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
          latestFrame: () => null, frame: async () => null, portrait: async () => null,
          framesActive: () => false, startFrames: () => {}, stopFrames: () => {},
          setJobActive: async () => {}, actionsInFlight: () => 0, waitIdle: async () => true,
          drawCard: async () => null, logout: async () => true, close: async () => {}, state: () => null,
        }]]),
        health: async () => healthSnap,
        close: async () => {},
      }),
      loadConfig: (e, r) => ({
        ...makeDeps().deps.loadConfig!(e, r),
        gamelink: { socketPath: '/run/rs-gamelink/gamelink.sock', tokenFile: '/etc/gl/token' },
        alertChannelId: '999999999999999999',
      }),
      readTokenFile: () => 'x'.repeat(32),
      startGuild: async (sh, g) => {
        getHealth = sh.getHealthSummary;
        return {
          name: g.name, channelId: g.channelId, account: g.game.account.name,
          tabStatus: () => 'in_game', tabReason: () => null,
          proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
          attach: async () => {}, tick: () => {}, allowed: () => true,
          onMessage: async () => {}, onReaction: async () => {}, onButton: async () => {},
          onCommand: async () => {}, setPaused: () => {}, isPaused: () => false,
          refreshCard: () => {}, stop: async () => {},
        };
      },
      createClient: content => {
        const c = new FakeDiscordClient(content, async cl => { cl.emit(Events.ClientReady, cl); });
        (c as unknown as Record<string, unknown>).channels = {
          cache: new Map(),
          fetch: async (id: string) => {
            if (id !== '999999999999999999') return null;
            fetchAttempt++;
            if (fetchAttempt === 1) throw new Error('transient Discord 503');
            return { send: async (p: { content: string }) => { alertMessages.push(p.content); } };
          },
        };
        ctx.clients.push(c);
        return c as unknown as Client;
      },
    });

    const handle = await runBot(ctx.deps);
    // Poll 1: fetchAttempt === 1 fails -> alertChannelCache must NOT latch null; browser disconnect logged.
    handle.tick();
    await new Promise(r => setTimeout(r, 20));
    expect(fetchAttempt).toBe(1);
    expect(alertMessages).toHaveLength(0);
    expect(getHealth?.('main')).toContain('browser down');

    // Poll 2: authFailures and proxyAuthFailures increment -> new alert keys retry channels.fetch and succeed!
    nowMs += 2_000;
    healthSnap = {
      authFailures: 2,
      browser: { connected: true, pid: 100, processCount: 1, pssMb: 512 },
      shm: { totalBytes: 1_000, freeBytes: 500, usedBytes: 500 },
      guilds: { main: { cardErrors: 0, proxyAuthFailures: 3 } },
    };
    handle.tick();
    await new Promise(r => setTimeout(r, 20));
    expect(fetchAttempt).toBe(2);
    expect(alertMessages.some(m => m.includes('Gamelink auth failures increased (0 -> 2)'))).toBe(true);
    expect(alertMessages.some(m => m.includes('Proxy auth failures increased (0 -> 3)'))).toBe(true);
    expect(getHealth?.('main')).toContain('authFailures 2');
    expect(getHealth?.('main')).toContain('proxyAuthFailures 3');

    // Poll 3: because browser connected === true cleared the browser alert key, a second disconnect alerts immediately.
    nowMs += 2_000;
    healthSnap = {
      ...healthSnap,
      browser: { connected: false, pid: 100, processCount: 1, pssMb: 512 },
    };
    handle.tick();
    await new Promise(r => setTimeout(r, 20));
    expect(fetchAttempt).toBe(2); // cached non-null channel reused without re-fetching
    expect(alertMessages.some(m => m.includes('Browser disconnected'))).toBe(true);

    await handle.shutdown(0);
  });

  test('F-017: cold-start loadHistory on role-gated channel resolves null members without GuildMembers intent', async () => {
    const { discordClientOptions } = await import('./client-options');
    const { GatewayIntentBits } = await import('discord.js');
    const intents = discordClientOptions(true).intents as number[];
    expect(intents).not.toContain(GatewayIntentBits.GuildMembers);

    let historyFetchCalls = 0;
    const memberFetchIds: string[] = [];
    const seenHistories: unknown[][] = [];
    const ctx = makeDeps({
      onGuildMsg: async (_t, _d, loadHistory) => {
        seenHistories.push(await loadHistory());
      },
    });
    const handle = await runBot(ctx.deps);
    const client = ctx.clients[0]!;

    const channelObj = {
      id: '123456789012345678',
      messages: {
        fetch: async () => {
          historyFetchCalls++;
          return new Map([
            ['13', { id: '13', author: { id: 'u-gone', username: 'gone', bot: false }, member: null, content: 'user left guild' }],
            ['12', { id: '12', author: { id: 'u-bad', username: 'bad', bot: false }, member: null, content: 'unauth before restart' }],
            ['11', { id: '11', author: { id: 'u-alice', username: 'alice', bot: false }, member: null, content: 'second pre-restart line' }],
            ['10', { id: '10', author: { id: 'other-bot', username: 'mee6', bot: true }, member: null, content: 'other bot noise' }],
            ['9', { id: '9', author: { id: 'u-alice', username: 'alice', bot: false }, member: null, content: 'first pre-restart line' }],
          ]);
        },
      },
    };
    const membersMap: Record<string, { displayName: string; roles: string[] }> = {
      'u-alice': { displayName: 'Alice', roles: ['role-ok'] },
      'u-bad': { displayName: 'Bad', roles: [] },
    };
    const mkMsg = (over: Record<string, unknown>) => ({
      channelId: '123456789012345678',
      channel: channelObj,
      attachments: new Map(),
      guild: {
        members: {
          me: { roles: { botRole: null } },
          fetch: async (arg: string | { user: string; cache?: boolean }) => {
            const id = typeof arg === 'string' ? arg : arg.user;
            memberFetchIds.push(id);
            const m = membersMap[id];
            if (!m) throw new Error('Unknown Member');
            return m;
          },
        },
      },
      mentions: { everyone: false, users: new Map(), roles: new Map(), repliedUser: null },
      reference: null,
      reply: async () => {},
      ...over,
    });

    client.emit(Events.MessageCreate, mkMsg({
      id: '14',
      author: { id: 'u-caller', username: 'caller', bot: false },
      member: { displayName: 'Caller', roles: ['role-ok'] },
      content: 'what did alice say?',
    }));
    await new Promise(r => setTimeout(r, 20));

    expect(historyFetchCalls).toBe(1);
    // Unique non-bot missing-member author IDs fetched once per author in batch.
    expect(memberFetchIds.sort()).toEqual(['u-alice', 'u-bad', 'u-gone']);
    expect(seenHistories).toHaveLength(1);
    expect(seenHistories[0]).toEqual([
      { author: 'Alice', isBot: false, text: 'first pre-restart line' },
      { author: 'Alice', isBot: false, text: 'second pre-restart line' },
    ]);

    await handle.shutdown(0);
  });

  test('F-020: sendNotice truncates alert payloads >= 2000 chars before prepending warning prefix', async () => {
    const alertMessages: string[] = [];
    const ctx = makeDeps({
      loadConfig: (e, r) => ({
        ...makeDeps().deps.loadConfig!(e, r),
        alertChannelId: '999999999999999999',
      }),
      startGuild: async (_sh, g) => ({
        name: g.name, channelId: g.channelId, account: g.game.account.name,
        tabStatus: () => 'login_refused',
        tabReason: () => 'x'.repeat(2_500),
        proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
        attach: async () => {}, tick: () => {}, allowed: () => true,
        onMessage: async () => {}, onReaction: async () => {}, onButton: async () => {},
        onCommand: async () => {}, setPaused: () => {}, isPaused: () => false,
        refreshCard: () => {}, stop: async () => {},
      }),
      createClient: content => {
        const c = new FakeDiscordClient(content, async cl => { cl.emit(Events.ClientReady, cl); });
        (c as unknown as Record<string, unknown>).channels = {
          cache: new Map(),
          fetch: async (id: string) => (id === '999999999999999999'
            ? { send: async (p: { content: string }) => { alertMessages.push(p.content); } }
            : null),
        };
        ctx.clients.push(c);
        return c as unknown as Client;
      },
    });
    const handle = await runBot(ctx.deps);
    handle.tick();
    await new Promise(r => setTimeout(r, 20));
    expect(alertMessages).toHaveLength(1);
    expect(alertMessages[0]!.startsWith('⚠️ ')).toBe(true);
    expect(alertMessages[0]!.length).toBeLessThanOrEqual(2_000);
    expect(alertMessages[0]!.endsWith('[... cut ...]')).toBe(true);
    await handle.shutdown(0);
  });

  test('F-003: log() with account.name = "acco" redacts acco and acco_1 without corrupting <account>', async () => {
    const baseCfg = makeDeps().deps;
    const ctx = makeDeps({
      loadConfig: (e, r) => {
        const cfg = baseCfg.loadConfig!(e, r);
        return {
          ...cfg,
          game: { ...cfg.game, account: { ...cfg.game.account, name: 'acco' } },
          guilds: cfg.guilds.map(g => ({ ...g, game: { ...g.game, account: { ...g.game.account, name: 'acco' } } })),
        };
      },
    });
    const handle = await runBot(ctx.deps);
    ctx.signals().onUncaught(new Error('failed for acco and acco_1'));
    await new Promise(r => setTimeout(r, 20));

    const logLine = ctx.logs.find(l => l.includes('uncaught exception:'));
    expect(logLine).toBeDefined();
    expect(logLine).toContain('failed for <account> and <secret>_1');
    expect(logLine).not.toContain('<<');
    expect(logLine).not.toContain('<account>unt>');
    expect(logLine!.toLowerCase().replaceAll('<account>', '')).not.toContain('acco');
    await handle.shutdown(0);
  });

  test('F-006: runBot shares one LockoutCoordinator per boxUser and per boxdSocket across guilds', async () => {
    const seenCoords: { name: string; coord: unknown }[] = [];
    const baseDeps = makeDeps().deps;
    const mkGuilds = (boxdSocket: string | null) => {
      const cfg = baseDeps.loadConfig!(baseDeps.env!, baseDeps.root!);
      const gBase = cfg.guilds[0]!;
      return {
        ...cfg,
        boxdSocket,
        guilds: [
          { ...gBase, name: 'g1', channelId: '111111111111111111', boxUser: 'rsbox1', dataDir: join(cfg.dataDir, 'g1') },
          { ...gBase, name: 'g2', channelId: '222222222222222222', boxUser: 'rsbox1', dataDir: join(cfg.dataDir, 'g2') },
          { ...gBase, name: 'g3', channelId: '333333333333333333', boxUser: 'rsbox2', dataDir: join(cfg.dataDir, 'g3') },
        ],
      };
    };
    const mkLink = () => ({
      guilds: new Map(['g1', 'g2', 'g3'].map(name => [name, {
        name, account: 'hero1', proxyPort: 0, bootToken: 'boot', tabStatus: () => 'in_game', tabReason: () => null,
        proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
        latestFrame: () => null, frame: async () => null, portrait: async () => null, framesActive: () => false,
        startFrames: () => {}, stopFrames: () => {}, setJobActive: async () => {}, actionsInFlight: () => 0,
        waitIdle: async () => true, drawCard: async () => null, logout: async () => true, close: async () => {}, state: () => null,
      }])),
      close: async () => {},
    });

    const ctx1 = makeDeps({
      loadConfig: () => mkGuilds(null),
      openLocalGameLink: async () => mkLink() as never,
      startGuild: async (sh, g) => {
        seenCoords.push({ name: g.name, coord: (sh as { lockoutFor?: (x: typeof g) => unknown }).lockoutFor?.(g) });
        return {
          name: g.name, channelId: g.channelId, account: g.game.account.name,
          attach: async () => {}, tick: () => {}, allowed: () => true,
          onMessage: async () => {}, onReaction: async () => {}, onButton: async () => {},
          setPaused: () => {}, isPaused: () => false, refreshCard: () => {}, stop: async () => {},
        } as never;
      },
    });
    const h1 = await runBot(ctx1.deps);
    expect(seenCoords).toHaveLength(3);
    expect(seenCoords[0]!.coord).toBeDefined();
    expect(seenCoords[0]!.coord).toBe(seenCoords[1]!.coord);
    expect(seenCoords[0]!.coord).not.toBe(seenCoords[2]!.coord);
    await h1.shutdown(0);

    seenCoords.length = 0;
    const ctx2 = makeDeps({
      loadConfig: () => mkGuilds('/run/rs-boxd/boxd.sock'),
      openLocalGameLink: async () => mkLink() as never,
      startGuild: async (sh, g) => {
        seenCoords.push({ name: g.name, coord: (sh as { lockoutFor?: (x: typeof g) => unknown }).lockoutFor?.(g) });
        return {
          name: g.name, channelId: g.channelId, account: g.game.account.name,
          attach: async () => {}, tick: () => {}, allowed: () => true,
          onMessage: async () => {}, onReaction: async () => {}, onButton: async () => {},
          setPaused: () => {}, isPaused: () => false, refreshCard: () => {}, stop: async () => {},
        } as never;
      },
    });
    const h2 = await runBot(ctx2.deps);
    expect(seenCoords).toHaveLength(3);
    expect(seenCoords[0]!.coord).toBeDefined();
    expect(seenCoords[0]!.coord).toBe(seenCoords[1]!.coord);
    expect(seenCoords[0]!.coord).toBe(seenCoords[2]!.coord);
    await h2.shutdown(0);
  });

  test('mentionsBot and stripMentions match bot user/role mentions and strip mentions cleanly', () => {
    expect(mentionsBot(['1'], [], '1', null)).toBe(true);
    expect(mentionsBot([], ['9'], '1', '9')).toBe(true);
    expect(mentionsBot([], ['8'], '1', '9')).toBe(false);
    expect(mentionsBot(['2'], ['9'], '1', null)).toBe(false);
    expect(stripMentions('<@&123> help')).toBe('help');
    expect(stripMentions('<@!12> <@34> chop trees')).toBe('chop trees');
    expect(stripMentions('<@!12> tell <@99> stop', ['12', '55'])).toBe('tell <@99> stop');
  });

  test('takeRevisionFlag reads the first line and removes the file; null without a file', () => {
    const removed: string[] = [];
    const fs = { read: () => '2026-11-27T10:00Z aaa bbb\n', remove: (p: string) => { removed.push(p); } };
    expect(takeRevisionFlag('/x/revision-changed', fs)).toBe('2026-11-27T10:00Z aaa bbb');
    expect(removed).toEqual(['/x/revision-changed']);
    expect(takeRevisionFlag('/x/none', { read: () => { throw new Error('ENOENT'); }, remove: () => {} })).toBeNull();
  });

  test('createChannelHistoryBuffer seeds once, updates edits, removes deleted lines, and filters bots and unauthorized members', () => {
    const buf = createChannelHistoryBuffer<{ ok: boolean }>(8, 16);
    expect(buf.isSeeded('c1')).toBe(false);
    buf.seed('c1', [
      { id: '1', author: 'unauth', isBot: false, otherBot: false, member: { ok: false }, text: 'ignore me' },
      { id: '2', author: 'otherbot', isBot: false, otherBot: true, member: { ok: true }, text: 'bot spam' },
      { id: '3', author: 'alice', isBot: false, otherBot: false, member: { ok: true }, text: 'hi' },
      { id: '4', author: 'rsbot', isBot: true, otherBot: false, member: { ok: false }, text: 'hello' },
    ]);
    expect(buf.isSeeded('c1')).toBe(true);
    buf.push('c1', { id: '5', author: 'bob', isBot: false, otherBot: false, member: { ok: true }, text: 'cur' });
    buf.update('c1', '4', 'hello edited');
    expect(buf.getBefore('c1', '5', m => m.ok)).toEqual([
      { author: 'alice', isBot: false, text: 'hi' },
      { author: 'rsbot', isBot: true, text: 'hello edited' },
    ]);

    const buf2 = createChannelHistoryBuffer<{ ok: boolean }>(8, 16);
    buf2.push('c1', { id: '1', author: 'a', isBot: false, otherBot: false, member: { ok: true }, text: 'one' });
    buf2.push('c1', { id: '2', author: 'b', isBot: false, otherBot: false, member: { ok: true }, text: 'two' });
    buf2.remove('c1', '1');
    expect(buf2.getBefore('c1', '9', m => m.ok)).toEqual([{ author: 'b', isBot: false, text: 'two' }]);
  });

  test('gamelinkWaitReason translates socket error codes cleanly', () => {
    const sock = '/run/rs-gamelink/gamelink.sock';
    const err = Object.assign(new Error('Was there a typo in the url or port?'), { code: 'FailedToOpenSocket' });
    expect(gamelinkWaitReason(err, sock)).toBe(`no socket at ${sock} yet`);
    expect(gamelinkWaitReason(Object.assign(new Error('x'), { code: 'ConnectionRefused' }), sock)).toBe(`nothing listens on ${sock} yet`);
    expect(gamelinkWaitReason(new Error('HTTP 503'), sock)).toBe('HTTP 503');
    expect(gamelinkWaitReason('odd', sock)).toBe('odd');
  });

  test('F-027 + F-028: multi-socket split startup closes opened links on partial failure', async () => {
    let closedSock1 = false;
    const baseDeps = makeDeps().deps;
    const cfgBase = baseDeps.loadConfig!(baseDeps.env!, baseDeps.root!);
    const gBase = cfgBase.guilds[0]!;
    const ctx = makeDeps({
      readTokenFile: () => 'gl-token-1234',
      loadConfig: () => ({
        ...cfgBase,
        gamelink: { socketPath: '/run/gl-1.sock', tokenFile: '/etc/gl/token' },
        guilds: [
          { ...gBase, name: 'g1', channelId: '111111111111111111', gamelinkSocket: '/run/gl-1.sock', dataDir: join(cfgBase.dataDir, 'g1') },
          { ...gBase, name: 'g2', channelId: '222222222222222222', gamelinkSocket: '/run/gl-2.sock', dataDir: join(cfgBase.dataDir, 'g2') },
        ],
      }),
      gamelinkRetry: { deadlineMs: 1, delayMs: 1 },
      connectGameLink: async opts => {
        if (opts.socketPath === '/run/gl-2.sock') throw new Error('socket 2 failed');
        return {
          guilds: new Map([['g1', {
            name: 'g1', account: 'hero1', proxyPort: 0, bootToken: 'boot', tabStatus: () => 'in_game', tabReason: () => null,
            proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
            latestFrame: () => null, frame: async () => null, portrait: async () => null, framesActive: () => false,
            startFrames: () => {}, stopFrames: () => {}, setJobActive: async () => {}, actionsInFlight: () => 0,
            waitIdle: async () => true, drawCard: async () => null, logout: async () => true, close: async () => {}, state: () => null,
          }]]),
          close: async () => { closedSock1 = true; },
        };
      },
    });
    await runBot(ctx.deps);
    expect(closedSock1).toBe(true);
    expect(ctx.exits).toEqual([1]);
    expect(ctx.logs.some(l => l.includes('start failed: socket 2 failed'))).toBe(true);
  });

  test('F-028: MessageUpdate edits historyBuffer and non-4014 discord.login error fails without retrying', async () => {
    const histories: unknown[][] = [];
    const ctx = makeDeps({
      onGuildMsg: async (_t, _d, loadHistory) => {
        histories.push(await loadHistory());
      },
    });
    const handle = await runBot(ctx.deps);
    const client = ctx.clients[0]!;
    const ch = {
      id: '123456789012345678',
      messages: { fetch: async () => new Map() },
    };
    const mkMsg = (id: string, content: string) => ({
      id,
      channelId: '123456789012345678',
      channel: ch,
      author: { id: 'u1', username: 'alice', bot: false },
      member: { displayName: 'Alice', roles: ['role-ok'] },
      attachments: new Map(),
      guild: { members: { me: { roles: { botRole: null } } } },
      mentions: { users: new Map(), roles: new Map(), repliedUser: null },
      reference: null,
      content,
      reply: async () => {},
    });

    client.emit(Events.MessageCreate, mkMsg('1', 'chop oak'));
    client.emit(Events.MessageUpdate, mkMsg('1', 'chop oak'), mkMsg('1', 'chop willow'));
    client.emit(Events.MessageCreate, mkMsg('2', 'then bank'));
    await new Promise(r => setTimeout(r, 15));
    expect(histories.at(-1)).toEqual([{ author: 'Alice', isBot: false, text: 'chop willow' }]);
    await handle.shutdown(0);

    const ctxFail = makeDeps({
      loginFn: async () => { throw new Error('Used invalid token'); },
    });
    await runBot(ctxFail.deps);
    expect(ctxFail.clients).toHaveLength(1);
    expect(ctxFail.exits).toEqual([1]);
    expect(ctxFail.logs.some(l => l.includes('start failed: Used invalid token'))).toBe(true);
  });

  test('F-022: logs startup warning when Anthropic credentials are missing unless createAnthropic is injected', async () => {
    const noCreds = makeDeps();
    const h1 = await runBot(noCreds.deps);
    expect(noCreds.logs.some(l => l.includes('neither ANTHROPIC_API_KEY nor ANTHROPIC_AUTH_TOKEN is set'))).toBe(true);
    await h1.shutdown(0);

    const withKey = makeDeps();
    withKey.deps.env = { ...withKey.deps.env, ANTHROPIC_API_KEY: 'sk-ant-test-key' };
    const h2 = await runBot(withKey.deps);
    expect(withKey.logs.some(l => l.includes('neither ANTHROPIC_API_KEY nor ANTHROPIC_AUTH_TOKEN is set'))).toBe(false);
    await h2.shutdown(0);

    const withInjected = makeDeps({ createAnthropic: () => ({}) as never });
    const h3 = await runBot(withInjected.deps);
    expect(withInjected.logs.some(l => l.includes('neither ANTHROPIC_API_KEY nor ANTHROPIC_AUTH_TOKEN is set'))).toBe(false);
    await h3.shutdown(0);
  });

  test('F-033: pollHealth() catches link.health() rejections without triggering unhandledRejection shutdown', async () => {
    let now = 1_000_000;
    let healthCalls = 0;
    const baseDeps = makeDeps().deps;
    const cfgBase = baseDeps.loadConfig!(baseDeps.env!, baseDeps.root!);
    const ctx = makeDeps({
      now: () => now,
      healthPollMs: 1_000,
      readTokenFile: () => 'gl-token-1234',
      loadConfig: () => ({
        ...cfgBase,
        gamelink: { socketPath: '/run/gl-1.sock', tokenFile: '/etc/gl/token' },
      }),
      connectGameLink: async () => ({
        guilds: new Map([['main', {
          name: 'main', account: 'hero1', proxyPort: 0, bootToken: 'boot', tabStatus: () => 'in_game', tabReason: () => null,
          proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
          latestFrame: () => null, frame: async () => null, portrait: async () => null, framesActive: () => false,
          startFrames: () => {}, stopFrames: () => {}, setJobActive: async () => {}, actionsInFlight: () => 0,
          waitIdle: async () => true, drawCard: async () => null, logout: async () => true, close: async () => {}, state: () => null,
        }]]),
        health: async (): Promise<GamelinkHealthSnapshot> => {
          healthCalls++;
          if (healthCalls === 1) throw new Error('socket timeout');
          return { authFailures: 0, browser: { connected: true, pid: 123, processCount: 1, pssMb: 120 }, shm: null, guilds: { main: { cardErrors: 0 } } };
        },
        close: async () => {},
      }),
    });

    const handle = await runBot(ctx.deps);
    now += 2_000;
    handle.tick();
    await new Promise(r => setTimeout(r, 20));
    expect(healthCalls).toBe(1);
    expect(ctx.exits).toEqual([]);
    expect(ctx.logs.some(l => l.includes('health poll failed') && l.includes('socket timeout'))).toBe(true);

    // Subsequent poll still runs and recovers.
    now += 2_000;
    handle.tick();
    await new Promise(r => setTimeout(r, 20));
    expect(healthCalls).toBe(2);
    expect(ctx.exits).toEqual([]);
    await handle.shutdown(0);
  });

  test('F-037: reaction rate limit is scoped per guild so guild A does not exhaust guild B budget', async () => {
    const reactionsByGuild: Record<string, string[]> = { g1: [], g2: [] };
    const baseDeps = makeDeps().deps;
    const cfgBase = baseDeps.loadConfig!(baseDeps.env!, baseDeps.root!);
    const gBase = cfgBase.guilds[0]!;
    const db = openDb(':memory:');

    const mkGuildLink = (name: string): LocalGuildLink => ({
      name, account: 'hero1', proxyPort: 0, bootToken: 'boot', tabStatus: () => 'in_game', tabReason: () => null,
      proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
      latestFrame: () => null, frame: async () => null, portrait: async () => null, framesActive: () => false,
      startFrames: () => {}, stopFrames: () => {}, setJobActive: async () => {}, actionsInFlight: () => 0,
      waitIdle: async () => true, drawCard: async () => null, logout: async () => true, relog: async () => true,
      reconnectProxy: () => {}, close: async () => {}, state: () => null,
    });

    const ctx = makeDeps({
      openDb: () => db,
      loadConfig: () => ({
        ...cfgBase,
        guilds: [
          { ...gBase, name: 'g1', channelId: '111111111111111111', dataDir: join(cfgBase.dataDir, 'g1') },
          { ...gBase, name: 'g2', channelId: '222222222222222222', dataDir: join(cfgBase.dataDir, 'g2') },
        ],
      }),
      openLocalGameLink: async () => ({
        guilds: new Map([['g1', mkGuildLink('g1')], ['g2', mkGuildLink('g2')]]),
        close: async () => {},
      }),
      startGuild: async (_sh, g) => ({
        name: g.name, channelId: g.channelId, account: g.game.account.name,
        tabStatus: () => 'in_game', tabReason: () => null,
        proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
        attach: async () => {}, tick: () => {}, allowed: () => true,
        onMessage: async () => {},
        onReaction: async input => { reactionsByGuild[g.name]!.push(input.messageId); },
        onButton: async () => {}, onCommand: async () => {},
        setPaused: () => {}, isPaused: () => false, refreshCard: () => {}, stop: async () => {},
      }),
    });

    const handle = await runBot(ctx.deps);
    const id1 = db.enqueueInstruction('g1', 'alice', 'task 1', 'instruction', { userId: 'u1' });
    db.setMessageId(id1, 'msg-g1');
    const id2 = db.enqueueInstruction('g2', 'alice', 'task 2', 'instruction', { userId: 'u1' });
    db.setMessageId(id2, 'msg-g2');

    const client = ctx.clients[0]!;
    for (let i = 0; i < 6; i++) {
      client.emit(Events.MessageReactionAdd,
        { message: { id: 'msg-g1', channelId: '111111111111111111' }, emoji: { name: '👍' } },
        { id: 'u-voter', bot: false, partial: false });
    }
    client.emit(Events.MessageReactionAdd,
      { message: { id: 'msg-g2', channelId: '222222222222222222' }, emoji: { name: '👍' } },
      { id: 'u-voter', bot: false, partial: false });

    await new Promise(r => setTimeout(r, 20));
    expect(reactionsByGuild.g1).toHaveLength(5);
    expect(reactionsByGuild.g2).toEqual(['msg-g2']);
    await handle.shutdown(0);
  });
});
