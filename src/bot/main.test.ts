import Anthropic from '@anthropic-ai/sdk';
import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { DiscordjsErrorCodes, Events, MessageFlags, PermissionsBitField, type Client, type PermissionsString } from 'discord.js';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gamelinkWaitReason } from '../gamelink/client';
import { LOGGED_OUT_REASON, type GamelinkHealthSnapshot, type LocalGameLink, type LocalGuildLink } from '../gamelink/link';
import { openDb } from '../orchestrator/db';
import { acquireLock, defaultLockDeps } from '../shared/pid-lock';
import { createDiscordClient } from './client-options';
import type { Guild } from './guild';
import {
  createChannelHistoryBuffer, mentionsBot, readableMentions, runBot, stripMentions, takeRevisionFlag, type BotMainDeps,
} from './main';
import { ADMIT_TEXT } from './router';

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
    logout: async () => true, login: async () => true,
    relog: async () => true,
    reconnectProxy: () => {},
    close: async () => {},
    state: () => null,
    rawState: () => null,
    stateSeq: () => 0,
  };
  const link: LocalGameLink = { guilds: new Map([['main', guildLink]]), close: async () => {} };

  const changes: string[] = [];
  const fakeGuild: Guild = {
    name: 'main',
    channelId: '123456789012345678',
    account: 'hero1',
    currentInstruction: () => null,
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
    onMessageEdit: async (m, text) => { changes.push(`edited ${m.id}: ${text}`); },
    onMessageDelete: id => { changes.push(`deleted ${id}`); },
    onReaction: async () => {},
    onButton: async () => {}, onModal: async () => {},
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
      ANTHROPIC_API_KEY: 'sk-ant-test-key',
      BOT_ALLOW_UNSANDBOXED: '1',
      DATA_DIR: dataDir,
    },
    loadConfig: (e, _r) => ({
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
      continueMaxSteps: 6,
      continueMaxUsd: 1.5,
      monthlyCapUsd: 30,
      spendResetDay: 1,
      watchdogMs: 60_000,
      dataDir,
      idleGuard: true,
      idleLogoutMs: 0,
      queueMax: 5,
      userCooldownMs: 0,
      boxUser: null,
      boxBunPath: '/usr/local/bin/bun',
      jobLimits: { memoryBytes: 1024 * 1024 * 1024, pids: 128, cpuPercent: 100 },
      postsPerHour: 4,
      milestoneLevels: null,
      recapHourUtc: undefined,
      showSpend: false,
      welcome: false,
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
    probeBoxUser: async () => null,
    createClient: content => {
      const c = new FakeDiscordClient(content, over.loginFn ?? (async cl => { cl.emit(Events.ClientReady, cl); }));
      clients.push(c);
      return c as unknown as Client;
    },
    // Each login try also asks systemd for more time: the C11 outage test pins that.
    notify: s => { if (!s.startsWith('EXTEND_TIMEOUT_USEC=')) notifications.push(s); return true; },
    startWatchdog: () => ({ stop: () => { watchdogStopped = true; } }),
    statfs: () => ({ bavail: 1_000_000, bsize: 4_096 }),
    exit: code => { exits.push(code); },
    writeErr: l => logs.push(l),
    registerSignals: h => { signalHandlers = h; return () => {}; },
    tickMs: 60_000,
    ...over,
  };

  return {
    deps, logs, exits, notifications, clients, link, changes,
    isAttached: () => attached,
    isStopped: () => stopped,
    isWatchdogStopped: () => watchdogStopped,
    signals: () => signalHandlers!,
  };
}

/** makeDeps with an alert channel. `alerts` holds what the operator reads there. */
function withAlerts(over: Parameters<typeof makeDeps>[0] = {}) {
  const alerts: string[] = [];
  const config = makeDeps().deps.loadConfig!;
  const ctx = makeDeps({
    loadConfig: (e, r) => ({ ...config(e, r), alertChannelId: '999999999999999999' }),
    loginFn: async c => {
      const channel = { send: async (p: { content: string }) => { alerts.push(p.content); } };
      Object.assign(c, { channels: { cache: new Map(), fetch: async (id: string) => (id === '999999999999999999' ? channel : null) } });
      c.emit(Events.ClientReady, c);
    },
    ...over,
  });
  return { ...ctx, alerts };
}

describe('runBot lifecycle, routing, and resilience', () => {
  test('a bot restart remembers delivered alerts only for the same gamelink lifetime', async () => {
    let now = 10_000_000;
    let started = now - 60_000;
    let failures = 1;
    let rejectCard = true;
    const ctx = makeDeps({
      now: () => now,
      readTokenFile: () => 'x'.repeat(32),
      loginFn: async client => {
        const send = async () => { if (rejectCard) throw new Error('temporary send failure'); };
        Object.assign(client, { channels: { cache: new Map([['123456789012345678', { send }]]) } });
        client.emit(Events.ClientReady, client);
      },
    });
    const config = ctx.deps.loadConfig!;
    ctx.deps.loadConfig = (env, root) => ({
      ...config(env, root),
      gamelink: { socketPath: '/run/rs-gamelink/gamelink.sock', tokenFile: '/etc/gl/token' },
    });
    ctx.deps.connectGameLink = async () => ({
      ...ctx.link,
      health: async () => ({ uptimeMs: now - started, authFailures: failures, guilds: { main: { cardErrors: 2 } } }),
    });
    const boot = async () => {
      ctx.logs.length = 0;
      const h = await runBot(ctx.deps);
      h.tick();
      await Bun.sleep(20);
      await h.shutdown(0);
      now += 30_000;
      return ctx.logs.filter(line => line.includes('Gamelink auth failures increased'));
    };
    expect(await boot()).toHaveLength(1);
    expect(ctx.logs.some(l => l.includes('temporary send failure'))).toBe(true);
    rejectCard = false;
    expect(await boot()).toHaveLength(0);
    expect(ctx.logs.some(l => l.includes('Card rendering errors increased'))).toBe(true);
    failures = 2;
    expect((await boot())[0]).toContain('(1 -> 2)');
    expect(ctx.logs.some(l => l.includes('Card rendering errors increased'))).toBe(false);
    started = now - 1000;
    expect((await boot())[0]).toContain('(0 -> 2)');
  });

  test('E6 + C11 + I11: emits READY=1, logs recoverable shard closes and shard errors without stopping, and logs sanitized stack on uncaughtException', async () => {
    const ctx = makeDeps();
    const handle = await runBot(ctx.deps);
    expect(ctx.notifications).toEqual(['READY=1']);
    expect(ctx.isAttached()).toBe(true);

    // discord.js reports a recoverable close (1006, 4000, 4009, ...) as ShardReconnecting, never as ShardDisconnect.
    const client = ctx.clients[0]!;
    client.emit(Events.ShardReconnecting, 0);
    client.emit(Events.ShardResume, 0, 3);
    expect(ctx.logs.some(l => /resumed \(3 replayed\) after \d+ ms/.test(l))).toBe(true);
    client.emit(Events.ShardError, new Error('socket hang up near tok-secret-value'), 0);
    await new Promise(r => setTimeout(r, 20));
    expect(ctx.logs.some(l => l.includes('reconnecting'))).toBe(true);
    expect(ctx.logs.some(l => l.includes('resumed (3 replayed)'))).toBe(true);
    expect(ctx.logs.some(l => l.includes('Discord shard 0 error: socket hang up'))).toBe(true);
    expect(ctx.logs.some(l => l.includes('tok-secret-value'))).toBe(false);
    expect(ctx.exits).toEqual([]);

    // Uncaught exception sanitizes secrets and triggers shutdown(1).
    ctx.signals().onUncaught(new Error('crash with tok-secret-value and boot-secret-9999'));
    await new Promise(r => setTimeout(r, 20));
    expect(ctx.exits).toEqual([1]);
    expect(ctx.isStopped()).toBe(true);
    expect(ctx.isWatchdogStopped()).toBe(true);
    expect(ctx.logs.some(l => l.includes('uncaught exception:') && !l.includes('tok-secret-value') && !l.includes('boot-secret-9999'))).toBe(true);
    await handle.shutdown(0);
  });

  test.each([4004, 4014])('C11: a shard that Discord closes for good (code %d) after login stops the bot with exit 1', async code => {
    const ctx = makeDeps();
    await runBot(ctx.deps);
    expect(ctx.notifications).toEqual(['READY=1']);
    // discord.js emits ShardDisconnect only for unrecoverable close codes, and then never reconnects.
    ctx.clients[0]!.emit(Events.ShardDisconnect, { code, reason: 'tok-secret-value', wasClean: true }, 0);
    await new Promise(r => setTimeout(r, 20));
    expect(ctx.exits).toEqual([1]);
    expect(ctx.isStopped()).toBe(true);
    expect(ctx.isWatchdogStopped()).toBe(true);
    expect(ctx.logs.some(l => l.includes(`Discord shard 0 disconnected for good (code ${code})`))).toBe(true);
    expect(ctx.logs.some(l => l.includes('tok-secret-value'))).toBe(false);
  });

  test('C11: 4014 fallback retries without MessageContent intent, and skips retry if shutting down', async () => {
    let tries = 0;
    let capturedCfg: { readAll: boolean } | null = null;
    const ctx = makeDeps({
      loginFn: async c => {
        tries++;
        if (tries === 1) {
          // discord.js emits shardDisconnect {code: 4014} before login() rejects.
          c.emit(Events.ShardDisconnect, { code: 4014, reason: '', wasClean: true }, 0);
          throw new Error('Used disallowed intents');
        }
        c.emit(Events.ClientReady, c);
      },
    });
    const baseLoadConfig = ctx.deps.loadConfig!;
    ctx.deps.loadConfig = (e, r) => {
      const cfg = baseLoadConfig(e, r);
      capturedCfg = cfg;
      return cfg;
    };
    const h = await runBot(ctx.deps);
    expect(ctx.clients.map(c => c.contentIntent)).toEqual([true, false]);
    expect(capturedCfg!.readAll).toBe(false);
    expect(ctx.notifications).toEqual(['READY=1']);
    expect(ctx.exits).toEqual([]);
    expect(h.isShuttingDown()).toBe(false);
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

  test('C11: an outage at login (DNS, HTTP 5xx, no answer) is waited out with a new client for each try, however long it takes', async () => {
    const http503 = Object.assign(new Error('Service Unavailable'), { name: 'HTTPError', status: 503 });
    const failures = [
      Object.assign(new Error('getaddrinfo EAI_AGAIN discord.com'), { code: 'EAI_AGAIN' }),
      http503,
      new DOMException('The operation was aborted.', 'AbortError'),
      new DOMException('The operation timed out.', 'TimeoutError'),
      http503,
      http503,
    ];
    const sent: string[] = [];
    const waits: number[] = [];
    let tries = 0;
    const ctx = makeDeps({
      notify: s => { sent.push(s); return true; },
      loginSleep: async ms => { waits.push(ms); },
      loginFn: async c => {
        const err = failures[tries++];
        if (err) throw err;
        c.emit(Events.ClientReady, c);
      },
    });
    const h = await runBot(ctx.deps);
    expect(tries).toBe(7);
    expect(ctx.clients).toHaveLength(7);
    expect(ctx.clients.slice(0, 6).every(c => c.destroyed)).toBe(true);
    expect(ctx.clients.every(c => c.contentIntent)).toBe(true);
    expect(ctx.exits).toEqual([]);
    expect(waits).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
    expect(ctx.logs.flatMap(l => /Discord login failed.*/.exec(l) ?? [])).toEqual([
      'Discord login failed (getaddrinfo EAI_AGAIN discord.com); try 2 in 5 s',
      'Discord login failed (HTTP 503 Service Unavailable); try 3 in 10 s',
      'Discord login failed (no answer in time); try 4 in 20 s',
      'Discord login failed (no answer in time); try 5 in 40 s',
      'Discord login failed (HTTP 503 Service Unavailable); try 6 in 60 s',
      'Discord login failed (HTTP 503 Service Unavailable); try 7 in 60 s',
    ]);
    // Each try moves the start limit of systemd on by 5 minutes: a try takes at most 90 s and the wait after it 60 s.
    expect(sent).toEqual([...Array(7).fill('EXTEND_TIMEOUT_USEC=300000000'), 'READY=1']);
    await h.shutdown(0);
  });

  test('C11: a silent or closed gateway is waited out too, and the client of a failed try never comes back', async () => {
    // The parts of Discord that a login needs. The first REST answer comes late, then the gateway has two faults.
    const late = Promise.withResolvers<void>();
    const faults = ['http 503', 'close'];
    let answers = 0;
    let connections = 0;
    let sessions = 0;
    const gateway = Bun.serve<{ fault?: string }>({
      port: 0,
      fetch(req, server) {
        const fault = faults[connections++];
        if (fault === 'http 503') return new Response('', { status: 503 });
        return server.upgrade(req, { data: { fault } }) ? undefined : new Response('', { status: 400 });
      },
      websocket: {
        open(ws) {
          if (ws.data.fault) ws.close(1001);
          else ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 45_000 } }));
        },
        message(ws, text) {
          if (JSON.parse(String(text)).op !== 2) return;
          sessions++;
          const d = { v: 10, user: { id: '1', username: 'bot', discriminator: '0' }, guilds: [], session_id: 's', resume_gateway_url: '', application: { id: '1', flags: 0 } };
          ws.send(JSON.stringify({ op: 0, t: 'READY', s: 1, d }));
        },
      },
    });
    const rest = Bun.serve({
      port: 0,
      async fetch(req) {
        if (!req.url.endsWith('/gateway/bot')) return new Response('{}', { status: 404 });
        if (answers++ === 0) await late.promise;
        return Response.json({ url: `ws://127.0.0.1:${gateway.port}`, shards: 1, session_start_limit: { total: 9, remaining: 9, reset_after: 0, max_concurrency: 1 } });
      },
    });
    const ctx = makeDeps({
      loginSleep: async () => {},
      loginTryMs: 1_000,
      createClient: content => {
        const client = createDiscordClient(content);
        client.rest.options.api = `http://127.0.0.1:${rest.port}/api`;
        return client;
      },
    });
    const h = await runBot(ctx.deps);
    late.resolve();
    // discord.js waits 500 ms between two connections of a shard.
    await Bun.sleep(700);
    expect(ctx.logs.flatMap(l => /Discord (?!ready|game art).*/.exec(l) ?? [])).toEqual([
      'Discord login failed (no answer in time); try 2 in 5 s',
      `Discord login failed (WebSocket connection to 'ws://127.0.0.1:${gateway.port}/?v=10&encoding=json' failed: Expected 101 status code: 503); try 3 in 10 s`,
      'Discord login failed (no connection to the gateway); try 4 in 20 s',
    ]);
    expect(ctx.notifications).toEqual(['READY=1']);
    expect(ctx.exits).toEqual([]);
    expect({ connections, sessions }).toEqual({ connections: 3, sessions: 1 });
    await h.shutdown(0);
    await Promise.all([gateway.stop(true), rest.stop(true)]);
  });

  test('C11: a stop while Discord does not answer the login ends the start at once, with the normal cleanup', async () => {
    const ctx = makeDeps({ loginFn: () => new Promise(() => {}) });
    const botPromise = runBot(ctx.deps);
    while (ctx.clients[0]!.listenerCount(Events.ClientReady) === 0) await Bun.sleep(1);
    ctx.signals().onTerm();
    await botPromise;
    expect(ctx.exits).toEqual([0]);
    expect(ctx.isStopped()).toBe(true);
    expect(ctx.clients).toHaveLength(1);
    expect(ctx.logs.some(l => l.includes('login failed') || l.includes('start failed'))).toBe(false);
  });

  test('C11: a stop during a Discord outage ends the wait at once, without another try', async () => {
    let tries = 0;
    const ctx = makeDeps({
      loginFn: async () => { tries++; throw Object.assign(new Error('Bad Gateway'), { name: 'HTTPError', status: 502 }); },
    });
    const botPromise = runBot(ctx.deps);
    while (!ctx.logs.some(l => l.includes('try 2 in 5 s'))) await Bun.sleep(1);
    ctx.signals().onTerm();
    await botPromise;
    expect(tries).toBe(1);
    expect(ctx.exits).toEqual([0]);
  });

  test('C11: a refused token stops the bot without a retry, with exit code 2 and one line that names DISCORD_TOKEN and the next step', async () => {
    let tries = 0;
    const ctx = makeDeps({
      loginFn: async () => {
        tries++;
        throw Object.assign(new Error('An invalid token was provided.'), { code: DiscordjsErrorCodes.TokenInvalid });
      },
    });
    await runBot(ctx.deps);
    expect(tries).toBe(1);
    expect(ctx.exits).toEqual([2]);
    expect(ctx.notifications).toEqual([]);
    const lines = ctx.logs.filter(l => l.includes('start '));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('start refused: Discord does not accept DISCORD_TOKEN.');
    expect(lines[0]).toContain('Bot > Reset Token');
    expect(ctx.logs.join('\n')).not.toMatch(/tok-secret-value|^\s+at /m);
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

  test('a reply "cancel" to the message of an own request needs no mention', async () => {
    const seen: { text: string; direct: boolean }[] = [];
    const ctx = makeDeps({
      openDb: p => {
        const db = openDb(p);
        db.setMessageId(db.enqueueInstruction('main', 'Sam', 'walk to Varrock', 'instruction', { userId: 'sam' }), 'sam-1');
        return db;
      },
      onGuildMsg: async (text, direct) => { seen.push({ text, direct }); },
    });
    const handle = await runBot(ctx.deps);
    const reply = (author: string, content: string) => ctx.clients[0]!.emit(Events.MessageCreate, {
      id: `${author}-reply`, channelId: '123456789012345678', channel: {}, attachments: new Map(), content,
      guild: { members: { me: { roles: { botRole: null } } } },
      author: { id: author, username: author, bot: false }, member: { displayName: author, roles: ['role-ok'] },
      mentions: { everyone: false, users: new Map([['sam', {}]]), roles: new Map(), repliedUser: { id: 'sam' } },
      reference: { messageId: 'sam-1' }, reply: async () => {},
    });
    // Talk between players stays theirs: another player's "stop", and other words of the player.
    reply('mia', 'stop');
    reply('sam', 'that was a typo');
    reply('sam', 'cancel');
    await new Promise(r => setTimeout(r, 10));
    expect(seen).toEqual([{ text: 'cancel', direct: true }]);
    await handle.shutdown(0);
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
      startGuild: async (_sh, g) => {
        bodyReadyWhenGuildStarted = bodyResolved;
        return {
          name: g.name, channelId: g.channelId, account: g.game.account.name,
          attach: async () => {}, tick: () => {}, allowed: () => true,
          onMessage: async () => {}, onMessageEdit: async () => {}, onMessageDelete: () => {}, onReaction: async () => {}, onButton: async () => {}, onModal: async () => {},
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
            drawCard: async () => null, logout: async () => true, login: async () => true, close: async () => {}, state: () => null,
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
        currentInstruction: () => null,
        tabStatus: () => tabStatusVal,
        tabReason: () => 'bad pass',
        proxyStatus: () => ({ connected: proxyConn, gateway: 'direct', lastError: 'dropped', reconnects: 0 }),
        attach: async () => { await attachGate; },
        tick: () => { guildTicks++; },
        allowed: () => true,
        onMessage: async () => {},
        onMessageEdit: async () => {}, onMessageDelete: () => {}, onReaction: async () => {},
        onButton: async () => {}, onModal: async () => {},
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
    expect(slashRegistered[0]).toHaveLength(8);

    // InteractionCreate dispatches isChatInputCommand() onto g.onCommand().
    ctx.clients[0]!.emit(Events.InteractionCreate, {
      channelId: '123456789012345678',
      isButton: () => false,
      isChatInputCommand: () => true,
      commandName: 'status',
    });
    await new Promise(r => setTimeout(r, 10));
    expect(commandsHandled).toEqual(['status']);

    // Discord offers the commands in every channel of the server. The answer names the channel of the bot.
    const elsewhere: { content: string; flags?: number }[] = [];
    for (const guildId of ['g-1', 'g-2']) {
      ctx.clients[0]!.emit(Events.InteractionCreate, {
        channelId: '5', guildId, isRepliable: () => true, reply: async (p: typeof elsewhere[number]) => { elsewhere.push(p); },
      });
    }
    ctx.clients[0]!.emit(Events.InteractionCreate, { channelId: '5', guildId: 'g-1', isRepliable: () => false });
    await new Promise(r => setTimeout(r, 10));
    expect(elsewhere.map(p => [p.content, p.flags])).toEqual([
      ['I play in <#123456789012345678>. My commands and buttons work there.', MessageFlags.Ephemeral],
      ['I do not play in this server right now.', MessageFlags.Ephemeral],
    ]);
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
    const directReplies: string[] = [];
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>(r => { releaseFetch = r; });

    const ctx = makeDeps({
      openDb: p => {
        const db = openDb(p);
        const root = db.enqueueInstruction('main', 'sam', 'Find the gate');
        db.finishInstruction(root, 'done', 'Which one?', 0);
        db.saveRequestOutcome(root, root, 'blocked');
        db.linkReceipt(root, 'before-restart');
        return db;
      },
      onGuildMsg: async (_t, _d, loadHistory) => {
        if (_d) directReplies.push(_t);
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
    expect(ctx.changes).toEqual(['deleted 3']);
    client.emit(Events.MessageBulkDelete, new Map([['1', {}]]), { id: '123456789012345678' });
    client.emit(Events.MessageCreate, mkMsg({ id: '5', author: { id: 'u1', username: 'alice', bot: false }, member: { displayName: 'Alice', roles: ['role-ok'] }, content: 'msg 5' }));
    await new Promise(r => setTimeout(r, 15));
    expect(seenHistories[2]!.map((l: unknown) => (l as { text: string }).text)).toEqual(['@everyone hello', 'msg 4']);
    client.emit(Events.MessageCreate, mkMsg({
      id: '6', author: { id: 'u1', username: 'sam', bot: false }, member: { roles: ['role-ok'] },
      reference: { messageId: 'before-restart' }, content: 'continue with the west gate',
    }));
    await new Promise(r => setTimeout(r, 15));
    expect(directReplies).toEqual(['continue with the west gate']);

    await handle.shutdown(0);

    // D-07: attach() rejection routes to onFatal -> shutdown(1).
    const ctxFail = makeDeps({
      startGuild: async (_sh, g) => ({
        name: g.name, channelId: g.channelId, account: g.game.account.name,
        currentInstruction: () => null,
        tabStatus: () => 'in_game', tabReason: () => null,
        proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
        attach: async () => { throw new Error('boom attach'); },
        tick: () => {}, allowed: () => true, onMessage: async () => {}, onMessageEdit: async () => {}, onMessageDelete: () => {}, onReaction: async () => {},
        onButton: async () => {},
        onModal: async () => {}, onCommand: async () => {}, setPaused: () => {}, isPaused: () => false, refreshCard: () => {}, stop: async () => {},
      }),
    });
    await runBot(ctxFail.deps);
    expect(ctxFail.exits).toEqual([1]);
    expect(ctxFail.logs.some(l => l.includes('attach failed: boom attach'))).toBe(true);
  });

  describe('a guild whose channel stays unreachable at attach', () => {
    type AttachArgs = Parameters<Guild['attach']>;
    const twoGuilds = (attachFor: (name: string, onFatal: AttachArgs[1], onWarning: NonNullable<AttachArgs[2]>) => Promise<void>, over: Partial<BotMainDeps> = {}) => {
      const baseDeps = makeDeps().deps;
      const cfgBase = baseDeps.loadConfig!(baseDeps.env!, baseDeps.root!);
      const gBase = cfgBase.guilds[0]!;
      const seen: { guild: string; text: string }[] = [];
      const stopped: string[] = [];
      const ticks: string[] = [];
      const mkGuildLink = (name: string): LocalGuildLink => ({
        name, account: 'hero1', proxyPort: 0, bootToken: 'boot', tabStatus: () => 'in_game', tabReason: () => null,
        proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
        latestFrame: () => null, frame: async () => null, portrait: async () => null, framesActive: () => false,
        startFrames: () => {}, stopFrames: () => {}, setJobActive: async () => {}, actionsInFlight: () => 0,
        waitIdle: async () => true, drawCard: async () => null, logout: async () => true, login: async () => true, relog: async () => true,
        reconnectProxy: () => {}, close: async () => {}, state: () => null, rawState: () => null, stateSeq: () => 0,
      });
      const ctx = makeDeps({
        loadConfig: () => ({
          ...cfgBase,
          alertChannelId: '999999999999999999',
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
          currentInstruction: () => null,
          tabStatus: () => 'in_game', tabReason: () => null,
          proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
          attach: async (_c, onFatal, onWarning) => attachFor(g.name, onFatal, onWarning!),
          tick: () => { ticks.push(g.name); }, allowed: () => true,
          onMessage: async (_m, text) => { seen.push({ guild: g.name, text }); },
          onMessageEdit: async () => {}, onMessageDelete: () => {}, onReaction: async () => {}, onButton: async () => {}, onModal: async () => {}, onCommand: async () => {},
          setPaused: () => {}, isPaused: () => false, refreshCard: () => {},
          stop: async () => { stopped.push(g.name); },
        }),
        createClient: content => {
          const c = new FakeDiscordClient(content, async cl => { cl.emit(Events.ClientReady, cl); });
          (c as unknown as Record<string, unknown>).channels = {
            cache: new Map(),
            fetch: async (id: string) => (id === '999999999999999999'
              ? { send: async (p: { content: string }) => { alerts.push(p.content); } }
              : null),
          };
          ctx.clients.push(c);
          return c as unknown as Client;
        },
        ...over,
      });
      const alerts: string[] = [];
      const mention = (channelId: string, id: string, content: string) => ({
        id, channelId, content,
        channel: { id: channelId, messages: { fetch: async () => new Map() } },
        author: { id: 'u1', username: 'alice', bot: false },
        member: { displayName: 'Alice', roles: ['role-ok'] },
        attachments: new Map(),
        guild: { members: { me: { roles: { botRole: null } } } },
        mentions: { users: new Map([['bot-1', {}]]), roles: new Map(), repliedUser: null },
        reference: null,
        reply: async () => {},
      });
      return { ctx, seen, stopped, ticks, alerts, mention };
    };

    test('in a multi-guild bot, a channel that is not a text channel detaches that guild; the others keep serving and an operator alert goes out', async () => {
      const t = twoGuilds(async (name, onFatal) => { if (name === 'g2') onFatal('channel is not a text channel'); });
      const handle = await runBot(t.ctx.deps);
      await new Promise(r => setTimeout(r, 20));
      expect(t.ctx.exits).toEqual([]);
      expect(t.ctx.notifications).toEqual(['READY=1']);
      expect(t.stopped).toEqual(['g2']);
      expect(handle.guilds.map(g => g.name)).toEqual(['g1']);

      const client = t.ctx.clients[0]!;
      client.emit(Events.MessageCreate, t.mention('111111111111111111', '1', '<@bot-1> chop oaks'));
      client.emit(Events.MessageCreate, t.mention('222222222222222222', '2', '<@bot-1> mine iron'));
      await new Promise(r => setTimeout(r, 20));
      expect(t.seen).toEqual([{ guild: 'g1', text: '<@bot-1> chop oaks' }]);

      handle.tick();
      expect(t.ticks).toEqual(['g1']);
      expect(t.ctx.logs.some(l => l.includes('ALERT [g2] channel is not a text channel'))).toBe(true);
      expect(t.alerts.some(m => m.includes('[g2] channel is not a text channel') && m.includes('GUILDS_FILE'))).toBe(true);
      await handle.shutdown(0);
      expect(t.ctx.exits).toEqual([0]);
    });

    test('in a multi-guild bot, Discord refusing the channel (Missing Access) detaches that guild', async () => {
      const t = twoGuilds(async name => {
        if (name === 'g1') throw Object.assign(new Error('Missing Access'), { code: 50001 });
      });
      const handle = await runBot(t.ctx.deps);
      await new Promise(r => setTimeout(r, 20));
      expect(t.ctx.exits).toEqual([]);
      expect(t.ctx.notifications).toEqual(['READY=1']);
      expect(handle.guilds.map(g => g.name)).toEqual(['g2']);
      expect(t.stopped).toEqual(['g1']);
      await handle.shutdown(0);
    });

    test('in a multi-guild bot, a channel fetch that Discord answers with Unknown Channel detaches that guild', async () => {
      const t = twoGuilds(async (name, onFatal) => {
        if (name === 'g2') onFatal('channel fetch failed', Object.assign(new Error('Unknown Channel'), { code: 10003 }));
      });
      const handle = await runBot(t.ctx.deps);
      await new Promise(r => setTimeout(r, 20));
      expect(t.ctx.exits).toEqual([]);
      expect(t.ctx.notifications).toEqual(['READY=1']);
      expect(handle.guilds.map(g => g.name)).toEqual(['g1']);
      expect(t.stopped).toEqual(['g2']);
      expect(t.alerts.some(m => m.includes('[g2] channel fetch failed') && m.includes('detached'))).toBe(true);
      await handle.shutdown(0);
      expect(t.ctx.exits).toEqual([0]);
    });

    test('a missing permission reaches the operator once: with a detached guild, or as a warning while the guild runs', async () => {
      const t = twoGuilds(async (name, onFatal, onWarning) => {
        if (name === 'g1') onWarning('the bot lacks permissions in the channel: Attach Files (no status card and no pictures).');
        else onFatal('the bot lacks permissions in the channel (Send Messages)', { code: 50013 });
      });
      const handle = await runBot(t.ctx.deps);
      for (let i = 0; i < 3; i++) { handle.tick(); await Bun.sleep(1); }
      expect({ exits: t.ctx.exits, guilds: handle.guilds.map(g => g.name) }).toEqual({ exits: [], guilds: ['g1'] });
      expect(t.alerts).toEqual([
        expect.stringContaining('⚠️ [g2] the bot lacks permissions in the channel (Send Messages): this guild is detached'),
        '⚠️ [g1] the bot lacks permissions in the channel: Attach Files (no status card and no pictures).',
      ]);
      await handle.shutdown(0);
    });

    test('in a multi-guild bot, a transient channel fetch failure still exits so that systemd restarts the bot', async () => {
      const t = twoGuilds(async (name, onFatal) => { if (name === 'g2') onFatal('channel fetch failed'); });
      await runBot(t.ctx.deps);
      await new Promise(r => setTimeout(r, 20));
      expect(t.ctx.exits).toEqual([1]);
      expect(t.ctx.notifications).toEqual([]);
      expect(t.ctx.logs.some(l => l.includes('[g2] channel fetch failed: exit so that systemd restarts the bot'))).toBe(true);
    });

    test('the hourly prune stops the queue of a guild left out of GUILDS_FILE and deletes its rows after 90 days; a detached guild keeps its data', async () => {
      const DAY = 24 * 3_600_000;
      let nowMs = 1_000 * DAY;
      let db!: ReturnType<typeof openDb>;
      const ids: Record<string, number> = {};
      const t = twoGuilds(async (name, onFatal) => { if (name === 'g2') onFatal('channel is not a text channel'); }, {
        now: () => nowMs,
        openDb: p => {
          db = openDb(p, () => nowMs);
          for (const guild of ['oldguild', 'g1', 'g2']) {
            ids[guild] = db.enqueueInstruction(guild, 'AliceDisplayName', 'MARKER_WAITING_TEXT please mine iron', 'instruction', { userId: '111111111111111111' });
            db.addQueueVote(ids[guild]!, '222222222222222222');
            db.setGoal(guild, 'MARKER_GOAL get 99 mining for Alice');
            db.addTimer(guild, 2_000 * DAY, 'MARKER_TIMER check the furnace');
          }
          return db;
        },
      });
      const handle = await runBot(t.ctx.deps);
      await new Promise(r => setTimeout(r, 20));
      expect(handle.guilds.map(g => g.name)).toEqual(['g1']);
      const rows = (guild: string) => ({
        instructions: (db.raw.query('SELECT COUNT(*) AS n FROM instructions WHERE guild = ?').get(guild) as { n: number }).n,
        votes: (db.raw.query('SELECT COUNT(*) AS n FROM queue_votes WHERE instruction_id = ?').get(ids[guild]!) as { n: number }).n,
        timers: db.listTimers(guild).length,
        goal: db.getGoal(guild),
      });

      handle.tick();
      expect(db.getInstruction(ids.oldguild!)?.status).toBe('stopped');
      expect(t.ctx.logs.some(l => l.includes('stopped 1 instruction(s) of guilds that are no longer configured'))).toBe(true);
      expect(db.getInstruction(ids.g1!)?.status).toBe('waiting');
      expect(db.getInstruction(ids.g2!)?.status).toBe('waiting');

      nowMs += 91 * DAY;
      handle.tick();
      expect(rows('oldguild')).toEqual({ instructions: 0, votes: 0, timers: 0, goal: null });
      expect(t.ctx.logs.some(l => l.includes('deleted the data of guilds that are no longer configured: oldguild'))).toBe(true);
      for (const guild of ['g1', 'g2']) {
        expect(db.getInstruction(ids[guild]!)?.status).toBe('waiting');
        expect(rows(guild)).toEqual({ instructions: 1, votes: 1, timers: 1, goal: 'MARKER_GOAL get 99 mining for Alice' });
      }
      await handle.shutdown(0);
    });

    test('when the sweep of guilds that are no longer configured fails, the hourly prune still deletes old instructions and spend and runs maintenance', async () => {
      const DAY = 24 * 3_600_000;
      let nowMs = 1_000 * DAY;
      let db!: ReturnType<typeof openDb>;
      let oldId = 0;
      let maintenanceRuns = 0;
      const t = twoGuilds(async () => {}, {
        now: () => nowMs,
        openDb: p => {
          db = openDb(p, () => nowMs);
          oldId = db.enqueueInstruction('g1', 'AliceDisplayName', 'MARKER_OLD_TEXT please mine iron', 'instruction', { userId: '111111111111111111' });
          db.startInstruction(oldId);
          db.finishInstruction(oldId, 'done', 'MARKER_OLD_SUMMARY mined iron', 0.1);
          db.recordSpend({ guild: 'g1', instructionId: oldId, model: 'claude-test', inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, usd: 0.1 });
          db.addItemGains('g1', [{ name: 'Logs', count: 1 }], { x: 3200, z: 3200, plane: 0 }, 'manual');
          db.pruneOrphanGuilds = () => { throw new Error('database disk image is malformed'); };
          const maintenance = db.maintenance;
          db.maintenance = () => { maintenanceRuns++; maintenance(); };
          return db;
        },
      });
      const handle = await runBot(t.ctx.deps);
      await new Promise(r => setTimeout(r, 20));
      expect(handle.guilds.map(g => g.name)).toEqual(['g1', 'g2']);

      nowMs += 91 * DAY;
      handle.tick();
      expect(db.getInstruction(oldId)).toBeNull();
      expect((db.raw.query('SELECT COUNT(*) AS n FROM spend').get() as { n: number }).n).toBe(0);
      expect(t.ctx.logs.some(l => l.includes('pruned 1 old instruction(s)'))).toBe(true);
      expect(t.ctx.logs.some(l => l.includes('pruned 1 old spend row(s)'))).toBe(true);
      expect(db.itemLedger('g1', 'logs')).toEqual([]);
      expect(t.ctx.logs.some(l => l.includes('pruned 1 item ledger row(s)'))).toBe(true);
      expect(maintenanceRuns).toBe(1);
      expect(t.ctx.logs.some(l => l.includes('guilds that are no longer configured') && l.includes('database disk image is malformed'))).toBe(true);
      await handle.shutdown(0);
    });

    test('in split mode, the /health counters of a detached guild raise no operator alert; the bot logs once that it is detached', async () => {
      let nowMs = 5_000_000;
      const base = makeDeps().deps;
      const cfgBase = base.loadConfig!(base.env!, base.root!);
      const gBase = cfgBase.guilds[0]!;
      const glGuild = (name: string) => ({
        name, account: 'hero1', proxyPort: 0, bootToken: 'tok-1234',
        tabStatus: () => 'in_game' as const, tabReason: () => null,
        proxyStatus: () => ({ connected: true, gateway: 'direct' as const, lastError: null, reconnects: 0 }),
        latestFrame: () => null, frame: async () => null, portrait: async () => null,
        framesActive: () => false, startFrames: () => {}, stopFrames: () => {},
        setJobActive: async () => {}, actionsInFlight: () => 0, waitIdle: async () => true,
        drawCard: async () => null, logout: async () => true, login: async () => true, close: async () => {}, state: () => null,
      });
      let g2Counters = { cardErrors: 0, proxyAuthFailures: 0, proxyConnectionsRefused: 0 };
      let g1Counters = { cardErrors: 0, proxyAuthFailures: 0, proxyConnectionsRefused: 0 };
      const t = twoGuilds(async (name, onFatal) => { if (name === 'g2') onFatal('channel is not a text channel'); }, {
        now: () => nowMs,
        healthPollMs: 1_000,
        openDb: () => openDb(':memory:'),
        loadConfig: () => ({
          ...cfgBase,
          alertChannelId: '999999999999999999',
          gamelink: { socketPath: '/run/rs-gamelink/gamelink.sock', tokenFile: '/etc/gl/token' },
          guilds: [
            { ...gBase, name: 'g1', channelId: '111111111111111111', dataDir: join(cfgBase.dataDir, 'g1') },
            { ...gBase, name: 'g2', channelId: '222222222222222222', dataDir: join(cfgBase.dataDir, 'g2') },
          ],
        }),
        readTokenFile: () => 'x'.repeat(32),
        connectGameLink: async () => ({
          guilds: new Map([['g1', glGuild('g1')], ['g2', glGuild('g2')]]),
          health: async (): Promise<GamelinkHealthSnapshot> => ({
            authFailures: 0,
            browser: { connected: true, pid: 100, processCount: 1, pssMb: 256 },
            shm: null,
            guilds: { g1: g1Counters, g2: g2Counters },
          }),
          close: async () => {},
        }),
      });
      const handle = await runBot(t.ctx.deps);
      await new Promise(r => setTimeout(r, 20));
      expect(handle.guilds.map(g => g.name)).toEqual(['g1']);
      const alertsBefore = t.alerts.length;

      g2Counters = { cardErrors: 3, proxyAuthFailures: 2, proxyConnectionsRefused: 4 };
      handle.tick();
      await new Promise(r => setTimeout(r, 20));
      nowMs += 2_000;
      g2Counters = { cardErrors: 5, proxyAuthFailures: 3, proxyConnectionsRefused: 6 };
      handle.tick();
      await new Promise(r => setTimeout(r, 20));
      expect(t.alerts.slice(alertsBefore).filter(m => m.includes('[g2]'))).toEqual([]);
      expect(t.ctx.logs.filter(l => l.includes('ALERT [g2]') && !l.includes('detached and takes no requests'))).toEqual([]);
      expect(t.ctx.logs.filter(l => l.includes('[g2] gamelink /health counters are ignored: this guild is detached'))).toHaveLength(1);

      // A served guild still alerts.
      nowMs += 2_000;
      g1Counters = { cardErrors: 1, proxyAuthFailures: 0, proxyConnectionsRefused: 0 };
      handle.tick();
      await new Promise(r => setTimeout(r, 20));
      expect(t.alerts.filter(m => m.includes('[g1] Card rendering errors increased (0 -> 1)'))).toHaveLength(1);
      await handle.shutdown(0);
    });

    test('when every guild of a multi-guild bot is unreachable, the bot exits', async () => {
      const t = twoGuilds(async (_name, onFatal) => { onFatal('channel is not a text channel'); });
      await runBot(t.ctx.deps);
      await new Promise(r => setTimeout(r, 20));
      expect(t.ctx.exits).toEqual([1]);
      expect(t.ctx.notifications).toEqual([]);
    });
  });

  test('a single-guild bot exits when its channel is not a text channel', async () => {
    const ctx = makeDeps({
      startGuild: async (_sh, g) => ({
        name: g.name, channelId: g.channelId, account: g.game.account.name,
        currentInstruction: () => null,
        tabStatus: () => 'in_game', tabReason: () => null,
        proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
        attach: async (_c, onFatal) => { onFatal('channel is not a text channel'); },
        tick: () => {}, allowed: () => true, onMessage: async () => {}, onMessageEdit: async () => {}, onMessageDelete: () => {}, onReaction: async () => {},
        onButton: async () => {},
        onModal: async () => {}, onCommand: async () => {}, setPaused: () => {}, isPaused: () => false, refreshCard: () => {}, stop: async () => {},
      }),
    });
    await runBot(ctx.deps);
    expect(ctx.exits).toEqual([1]);
    expect(ctx.notifications).toEqual([]);
  });

  test('the replies to an unreadable or empty mention are rate limited per user and per guild', async () => {
    let nowMs = 7_000_000;
    const ctx = makeDeps({ now: () => nowMs, openDb: () => openDb(':memory:') });
    const handle = await runBot(ctx.deps);
    const replies: { user: string; text: string }[] = [];
    const mention = (id: string, user: string, content: string) => ({
      id, channelId: '123456789012345678', content,
      channel: { id: '123456789012345678', messages: { fetch: async () => new Map() } },
      author: { id: user, username: user, bot: false },
      member: { displayName: user, roles: ['role-ok'] },
      attachments: new Map(),
      guild: { members: { me: { roles: { botRole: null } } } },
      mentions: { users: new Map([['bot-1', {}]]), roles: new Map(), repliedUser: null },
      reference: null,
      reply: async (p: { content: string }) => { replies.push({ user, text: p.content }); },
    });
    const client = ctx.clients[0]!;
    // One member: an unreadable mention (no content without the Message Content intent) and a bare mention.
    for (let i = 0; i < 4; i++) client.emit(Events.MessageCreate, mention(`a${i}`, 'u1', ''));
    // The fake bot id is not a snowflake, so a bare mention reads as blank text.
    for (let i = 0; i < 4; i++) client.emit(Events.MessageCreate, mention(`b${i}`, 'u1', '  '));
    await new Promise(r => setTimeout(r, 20));
    expect(replies).toHaveLength(1);
    expect(replies[0]!.text).toStartWith('I cannot read that message.');

    // Many members: at most 10 replies a minute in the guild.
    for (let i = 0; i < 30; i++) client.emit(Events.MessageCreate, mention(`c${i}`, `u-${i}`, '  '));
    await new Promise(r => setTimeout(r, 20));
    expect(replies).toHaveLength(10);
    expect(replies.slice(1).every(r => r.text === ADMIT_TEXT.empty)).toBe(true);

    // A minute later the member is answered again.
    nowMs += 61_000;
    client.emit(Events.MessageCreate, mention('d1', 'u1', '  '));
    await new Promise(r => setTimeout(r, 20));
    expect(replies.at(-1)).toEqual({ user: 'u1', text: ADMIT_TEXT.empty });
    expect(replies).toHaveLength(11);
    await handle.shutdown(0);
  });

  test('the addressee classifier is told the bot\'s server nickname, falling back to its username', async () => {
    const botNames: string[] = [];
    const ctx = makeDeps({
      startGuild: async (_sh, g) => ({
        name: g.name, channelId: g.channelId, account: g.game.account.name,
        currentInstruction: () => null,
        tabStatus: () => 'in_game', tabReason: () => null,
        proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
        attach: async () => {}, tick: () => {}, allowed: () => true,
        onMessage: async (_m, _text, _direct, _loadHistory, botName) => { botNames.push(botName); },
        onMessageEdit: async () => {}, onMessageDelete: () => {}, onReaction: async () => {}, onButton: async () => {}, onModal: async () => {}, onCommand: async () => {},
        setPaused: () => {}, isPaused: () => false, refreshCard: () => {}, stop: async () => {},
      }),
    });
    const handle = await runBot(ctx.deps);
    const mkMsg = (id: string, me: Record<string, unknown>) => ({
      id, channelId: '123456789012345678', content: 'Bob, chop some oaks',
      channel: { id: '123456789012345678', messages: { fetch: async () => new Map() } },
      author: { id: 'u1', username: 'alice', bot: false },
      member: { displayName: 'Alice', roles: ['role-ok'] },
      attachments: new Map(),
      guild: { members: { me: { roles: { botRole: null }, ...me } } },
      mentions: { users: new Map(), roles: new Map(), repliedUser: null },
      reference: null,
      reply: async () => {},
    });
    ctx.clients[0]!.emit(Events.MessageCreate, mkMsg('1', { displayName: 'Bob' }));
    ctx.clients[0]!.emit(Events.MessageCreate, mkMsg('2', {}));
    await new Promise(r => setTimeout(r, 20));
    expect(botNames).toEqual(['Bob', 'rs-bot']);
    await handle.shutdown(0);
  });

  describe('split mode with a game password left in the bot environment', () => {
    const splitBot = (guildsFile: (root: string) => string) => {
      const base = makeDeps();
      const cfgBase = base.deps.loadConfig!(base.deps.env!, base.deps.root!);
      const root = base.deps.root!;
      const ctx = makeDeps({
        root,
        env: {
          DISCORD_TOKEN: 'tok-secret-value',
          GUILDS_FILE: guildsFile(root),
          PW_A: 'stray-pass-1234',
          GAMELINK_SOCKET: '/run/rs-gamelink/gamelink.sock',
        },
        loadConfig: () => ({
          ...cfgBase,
          // In split mode the bot config never keeps a game password.
          guilds: cfgBase.guilds.map(g => ({ ...g, game: { ...g.game, account: { ...g.game.account, password: '' } } })),
          gamelink: { socketPath: '/run/rs-gamelink/gamelink.sock', tokenFile: '/etc/gl/token' },
        }),
        readTokenFile: () => 'x'.repeat(32),
        connectGameLink: async o => {
          o.log?.('gamelink echoed stray-pass-1234 back');
          return {
            guilds: new Map([['main', {
              name: 'main', account: 'hero1', proxyPort: 0, bootToken: 'tok-1234',
              tabStatus: () => 'in_game' as const, tabReason: () => null,
              proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
              latestFrame: () => null, frame: async () => null, portrait: async () => null,
              framesActive: () => false, startFrames: () => {}, stopFrames: () => {},
              setJobActive: async () => {}, actionsInFlight: () => 0, waitIdle: async () => true,
              drawCard: async () => null, logout: async () => true, login: async () => true, close: async () => {}, state: () => null,
            }]]),
            close: async () => {},
          };
        },
      });
      return ctx;
    };
    const guildsJson = JSON.stringify([{ name: 'main', channelId: '123456789012345678', account: 'hero1', passwordEnv: 'PW_A' }]);

    test('warns about a GUILDS_FILE passwordEnv set in the bot environment and redacts its value (absolute path)', async () => {
      const dir = makeTmp();
      const file = join(dir, 'guilds.json');
      writeFileSync(file, guildsJson);
      const ctx = splitBot(() => file);
      const handle = await runBot(ctx.deps);
      expect(ctx.exits).toEqual([]);
      expect(ctx.logs.some(l => l.includes('WARNING: split mode, but PW_A set in the environment of the bot'))).toBe(true);
      expect(ctx.logs.some(l => l.includes('gamelink echoed') && l.includes('<secret>'))).toBe(true);
      expect(ctx.logs.some(l => l.includes('stray-pass-1234'))).toBe(false);
      await handle.shutdown(0);
    });

    test('warns about a GUILDS_FILE passwordEnv set in the bot environment and redacts its value (path relative to the root)', async () => {
      const ctx = splitBot(root => {
        writeFileSync(join(root, 'guilds.json'), guildsJson);
        return 'guilds.json';
      });
      const handle = await runBot(ctx.deps);
      expect(ctx.exits).toEqual([]);
      expect(ctx.logs.some(l => l.includes('WARNING: split mode, but PW_A set in the environment of the bot'))).toBe(true);
      expect(ctx.logs.some(l => l.includes('gamelink echoed') && l.includes('<secret>'))).toBe(true);
      expect(ctx.logs.some(l => l.includes('stray-pass-1234'))).toBe(false);
      await handle.shutdown(0);
    });
  });

  test('a second bot on the same DATA_DIR refuses to start before it opens the database, and the running instruction stays running', async () => {
    const probe = makeDeps().deps;
    const dataDir = probe.loadConfig!(probe.env!, probe.root!).dataDir;
    mkdirSync(dataDir, { recursive: true });
    // The live bot: it runs an instruction and holds DATA_DIR/bot.lock.
    const live = openDb(join(dataDir, 'bot.sqlite'));
    const id = live.enqueueInstruction('main', 'alice', 'chop oaks', 'instruction', { userId: 'u1' });
    expect(live.startInstruction(id)).toBe(true);
    const startedAt = live.runningInstruction('main')?.startedAt;
    const lockPath = join(dataDir, 'bot.lock');
    writeFileSync(lockPath, `${process.pid}\n`);

    let dbOpened = false;
    const ctx = makeDeps({
      loadConfig: (e, r) => ({ ...probe.loadConfig!(e, r), dataDir }),
      // The second bot is another process: the live bot's pid is not its own.
      acquireLock: p => acquireLock(p, { ...defaultLockDeps({}, 'bot'), pid: process.pid + 1, alive: pid => pid === process.pid }, 'bot'),
      openDb: p => { dbOpened = true; return openDb(p); },
    });
    await runBot(ctx.deps);
    expect(ctx.exits).toEqual([2]);
    expect(dbOpened).toBe(false);
    expect(ctx.clients).toHaveLength(0);
    expect(ctx.logs.some(l => l.includes(`start refused: another bot runs (pid ${process.pid}, lock ${lockPath})`))).toBe(true);
    const row = live.runningInstruction('main');
    expect(row?.id).toBe(id);
    expect(row?.startedAt).toBe(startedAt!);
    live.close();
    const raw = new Database(join(dataDir, 'bot.sqlite'), { readonly: true });
    expect(raw.query('SELECT status, restarts FROM instructions WHERE id = ?').get(id)).toEqual({ status: 'running', restarts: 0 });
    raw.close();
    expect(readFileSync(lockPath, 'utf8')).toBe(`${process.pid}\n`);
  });

  test.each([
    ['a file that is not a database', 'file is not a database.', 'The file is damaged. Restore a backup (docs/deploy-server.md#restore-a-backup).',
      (p: string) => writeFileSync(p, 'not a database, '.repeat(300))],
    ['a file that is cut off', 'database disk image is malformed.', 'The file is damaged. Restore a backup (docs/deploy-server.md#restore-a-backup).',
      (p: string) => {
        openDb(p).close();
        writeFileSync(p, readFileSync(p).subarray(0, 12_000));
      }],
    ['a database of a newer build', 'is newer than this program (', 'Install the newer build again, or restore a backup from before the update (docs/deploy-server.md#restore-a-backup).',
      (p: string) => {
        const db = new Database(p);
        db.exec('PRAGMA user_version = 99');
        db.close();
      }],
    ['a path that is not a file', 'unable to open database file.', 'Check the owner of the file and the free space on its disk.',
      (p: string) => { mkdirSync(p); }],
  ])('a start with %s is refused in one line that names the file and the next step', async (_what, why, advice, prepare) => {
    const ctx = makeDeps();
    const dataDir = ctx.deps.loadConfig!(ctx.deps.env!, ctx.deps.root!).dataDir;
    const dbPath = join(dataDir, 'bot.sqlite');
    mkdirSync(dataDir, { recursive: true });
    prepare(dbPath);
    await runBot(ctx.deps);
    expect(ctx.exits).toEqual([2]);
    expect(ctx.clients).toHaveLength(0);
    expect(ctx.logs).toHaveLength(1);
    expect(ctx.logs[0]).toContain(`start refused: cannot open the database ${dbPath}: `);
    expect(ctx.logs[0]).toContain(why);
    expect(ctx.logs[0]!.endsWith(` ${advice}`)).toBe(true);
    expect(ctx.logs[0]).not.toContain('\n');
    expect(existsSync(join(dataDir, 'bot.lock'))).toBe(false);
  });

  test('a start while another program holds the database is refused in one line that says so', async () => {
    const ctx = makeDeps({ openDb: () => { throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }); } });
    await runBot(ctx.deps);
    expect(ctx.exits).toEqual([2]);
    expect(ctx.logs).toEqual([expect.stringMatching(/start refused: cannot open the database .*bot\.sqlite: database is locked\. Another program uses the file, for example sqlite3\. Close it, then start the bot again\.$/)]);
  });

  test('a database error that nobody expects still ends the start with its stack, and releases the lock', async () => {
    const ctx = makeDeps({ openDb: () => { throw new TypeError('bug in a migration'); } });
    const dataDir = ctx.deps.loadConfig!(ctx.deps.env!, ctx.deps.root!).dataDir;
    await expect(runBot(ctx.deps)).rejects.toThrow('bug in a migration');
    expect(existsSync(join(dataDir, 'bot.lock'))).toBe(false);
  });

  test('the start line shows the monthly cap, and an unknown setting gets one warning with its name only', async () => {
    const ctx = makeDeps();
    writeFileSync(join(ctx.deps.root!, '.env.example'), '#AI_MODEL=claude-sonnet-5-5\n#AI_MONTHLY_CAP_USD=30\n#DISCORD_TOKEN=\n#DISCORD_CHANNEL_ID=\n#DISCORD_ALLOWED_ROLE_ID=\n');
    ctx.deps.env = { ...ctx.deps.env, AI_MONTHLY_CAP: 'five-dollars' };
    const handle = await runBot(ctx.deps);
    expect(ctx.logs.find(l => l.includes('guild(s), model'))).toContain('1 guild(s), model claude-sonnet-5-5, escalation off, effort medium, monthly cap $30.00, jobs up to 15 min');
    expect(ctx.logs.filter(l => l.includes('does not know the setting'))).toEqual([
      expect.stringContaining('warning: the bot does not know the setting AI_MONTHLY_CAP, so it has no effect. Did you mean AI_MONTHLY_CAP_USD?'),
    ]);
    expect(ctx.logs.join('\n')).not.toContain('five-dollars');
    await handle.shutdown(0);
  });

  test('a DATA_DIR that cannot be made is refused in one line that names it', async () => {
    const ctx = makeDeps();
    const file = join(ctx.deps.root!, 'a-file');
    writeFileSync(file, '');
    const config = ctx.deps.loadConfig!;
    ctx.deps.loadConfig = (e, r) => ({ ...config(e, r), dataDir: join(file, 'data') });
    await runBot(ctx.deps);
    expect(ctx.exits).toEqual([2]);
    expect(ctx.logs).toHaveLength(1);
    expect(ctx.logs[0]).toContain('start refused: ');
    expect(ctx.logs[0]).toContain(join(file, 'data'));
  });

  test.each([
    ['sudo', null, 'sudo: a password is required', '#the-box-user'],
    ['rs-boxd', '/run/rs-boxd/boxd.sock', 'connect ENOENT /run/rs-boxd/boxd.sock', '#optional-socket-activated-rs-boxd'],
  ])('with %s, a start where no guild can run a job is refused in one line, before the login', async (_mode, boxdSocket, reason, section) => {
    const probes: unknown[] = [];
    let logins = 0;
    const ctx = makeDeps({
      probeBoxUser: async o => { probes.push([o.boxUser, o.bunPath, o.boxdSocket ?? null, o.inCgroup]); return reason; },
      loginFn: async () => { logins++; },
    });
    const config = ctx.deps.loadConfig!;
    ctx.deps.loadConfig = (e, r) => {
      const cfg = config(e, r);
      return { ...cfg, boxdSocket, guilds: ['g1', 'g2'].map(name => ({ ...cfg.guilds[0]!, name, boxUser: 'rsbox' })) };
    };
    await runBot(ctx.deps);
    expect({ exits: ctx.exits, logins, probes }).toEqual({ exits: [2], logins: 0, probes: [['rsbox', '/usr/local/bin/bun', boxdSocket, false]] });
    expect(ctx.logs.filter(l => l.includes('No job can run'))).toEqual([
      expect.stringContaining(`start refused: [g1, g2] No job can run as BOX_USER rsbox (${reason}). Check the steps of docs/deploy-server.md${section}, then restart the bot.`),
    ]);
  });

  test('one box user that cannot run a job sends one alert with its guilds, and the bot starts for the others', async () => {
    const probes: string[] = [];
    const ctx = withAlerts({
      probeBoxUser: async o => { probes.push(o.boxUser); return o.boxUser === 'rsbox1' ? 'sudo: unknown user rsbox1' : null; },
    });
    const config = ctx.deps.loadConfig!;
    const users = { g1: 'rsbox1', g2: 'rsbox2', g3: 'rsbox1', g4: null };
    ctx.deps.loadConfig = (e, r) => {
      const cfg = config(e, r);
      return { ...cfg, guilds: Object.entries(users).map(([name, boxUser], i) => ({ ...cfg.guilds[0]!, name, channelId: `${i + 1}`.repeat(18), boxUser })) };
    };
    const handle = await runBot(ctx.deps);
    for (let i = 0; i < 3; i++) { handle.tick(); await Bun.sleep(1); }
    expect({ exits: ctx.exits, probes, guilds: handle.guilds.length }).toEqual({ exits: [], probes: ['rsbox1', 'rsbox2'], guilds: 4 });
    const text = '[g1, g3] No job can run as BOX_USER rsbox1 (sudo: unknown user rsbox1). Check the steps of docs/deploy-server.md#the-box-user, then restart the bot.';
    expect(ctx.alerts).toEqual([`⚠️ ${text}`]);
    expect(ctx.logs.filter(l => l.includes('No job can run'))).toEqual([expect.stringContaining(`ALERT ${text}`)]);
    await handle.shutdown(0);
  });

  test('the bot holds DATA_DIR/bot.lock while it runs, removes it at shutdown, and takes over a stale lock', async () => {
    const ctx = makeDeps();
    const dataDir = ctx.deps.loadConfig!(ctx.deps.env!, ctx.deps.root!).dataDir;
    const lockPath = join(dataDir, 'bot.lock');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(lockPath, '99999999\n');
    const handle = await runBot(ctx.deps);
    expect(ctx.notifications).toEqual(['READY=1']);
    expect(readFileSync(lockPath, 'utf8')).toBe(`${process.pid}\n`);
    await handle.shutdown(0);
    expect(ctx.exits).toEqual([0]);
    expect(existsSync(lockPath)).toBe(false);
  });

  test('a bot stopped by the shutdown cap still releases DATA_DIR/bot.lock', async () => {
    const ctx = makeDeps({
      shutdownCapMs: 10,
      openDb: () => openDb(':memory:'),
      startGuild: async (_sh, g) => ({
        name: g.name, channelId: g.channelId, account: g.game.account.name,
        currentInstruction: () => null,
        tabStatus: () => 'in_game', tabReason: () => null,
        proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
        attach: async () => {}, tick: () => {}, allowed: () => true,
        onMessage: async () => {}, onMessageEdit: async () => {}, onMessageDelete: () => {}, onReaction: async () => {}, onButton: async () => {}, onModal: async () => {}, onCommand: async () => {},
        setPaused: () => {}, isPaused: () => false, refreshCard: () => {},
        stop: () => new Promise<void>(() => {}),
      }),
    });
    const dataDir = ctx.deps.loadConfig!(ctx.deps.env!, ctx.deps.root!).dataDir;
    const handle = await runBot(ctx.deps);
    expect(existsSync(join(dataDir, 'bot.lock'))).toBe(true);
    void handle.shutdown(0);
    await new Promise(r => setTimeout(r, 60));
    expect(ctx.exits).toEqual([0]);
    expect(existsSync(join(dataDir, 'bot.lock'))).toBe(false);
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

  test('F-018 + F-019: the alert channel is fetched again after a transient failure, and pollHealth alerts on browser disconnect, authFailures, and proxyAuthFailures', async () => {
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
          drawCard: async () => null, logout: async () => true, login: async () => true, close: async () => {}, state: () => null,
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
          currentInstruction: () => null,
          tabStatus: () => 'in_game', tabReason: () => null,
          proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
          attach: async () => {}, tick: () => {}, allowed: () => true,
          onMessage: async () => {}, onMessageEdit: async () => {}, onMessageDelete: () => {}, onReaction: async () => {}, onButton: async () => {}, onModal: async () => {},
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
            if (fetchAttempt <= 2) throw new Error('transient Discord 503');
            return { send: async (p: { content: string }) => { alertMessages.push(p.content); } };
          },
        };
        ctx.clients.push(c);
        return c as unknown as Client;
      },
    });

    const handle = await runBot(ctx.deps);
    // The start check is attempt 1. Poll 1: attempt 2 fails too -> a failed fetch must NOT be kept; browser disconnect logged.
    expect(fetchAttempt).toBe(1);
    handle.tick();
    await new Promise(r => setTimeout(r, 20));
    expect(fetchAttempt).toBe(2);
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
    expect(fetchAttempt).toBe(3);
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
    expect(fetchAttempt).toBe(3); // cached non-null channel reused without re-fetching
    expect(alertMessages.some(m => m.includes('Browser disconnected'))).toBe(true);

    await handle.shutdown(0);
  });

  test('an alert whose Discord delivery fails is posted once at the next poll while its condition stands', async () => {
    let nowMs = 3_000_000;
    let failSends = true;
    let sendGate: Promise<void> | null = null;
    const alertMessages: string[] = [];
    let healthSnap: GamelinkHealthSnapshot = {
      authFailures: 0,
      browser: { connected: false, pid: 100, processCount: 1, pssMb: 512 },
      shm: null,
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
          drawCard: async () => null, logout: async () => true, login: async () => true, close: async () => {}, state: () => null,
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
      createClient: content => {
        const c = new FakeDiscordClient(content, async cl => { cl.emit(Events.ClientReady, cl); });
        (c as unknown as Record<string, unknown>).channels = {
          cache: new Map(),
          fetch: async (id: string) => (id === '999999999999999999'
            ? {
                send: async (p: { content: string }) => {
                  if (failSends) throw new Error('Discord 503');
                  await sendGate;
                  alertMessages.push(p.content);
                },
              }
            : null),
        };
        ctx.clients.push(c);
        return c as unknown as Client;
      },
    });
    const handle = await runBot(ctx.deps);

    // Poll 1: the browser is down and the gamelink auth failures rose, but Discord refuses both posts.
    healthSnap = { ...healthSnap, authFailures: 2 };
    handle.tick();
    await new Promise(r => setTimeout(r, 20));
    expect(alertMessages).toHaveLength(0);
    expect(ctx.logs.filter(l => l.includes('ALERT Browser disconnected'))).toHaveLength(1);

    // A poll 5 s later does not hammer Discord or the journal: a failed post waits a minute.
    nowMs += 5_000;
    handle.tick();
    await new Promise(r => setTimeout(r, 20));
    expect(ctx.logs.filter(l => l.includes('ALERT Browser disconnected'))).toHaveLength(1);

    // Poll 2, one minute after the failed post: Discord is back, the conditions stand, so each alert is posted once,
    // even when another poll comes while the posts are still on their way.
    failSends = false;
    let openGate!: () => void;
    sendGate = new Promise<void>(r => { openGate = r; });
    nowMs += 55_000;
    handle.tick();
    await new Promise(r => setTimeout(r, 20));
    nowMs += 2_000;
    handle.tick();
    await new Promise(r => setTimeout(r, 20));
    openGate();
    await new Promise(r => setTimeout(r, 20));
    expect(alertMessages.filter(m => m.includes('Browser disconnected'))).toHaveLength(1);
    expect(alertMessages.filter(m => m.includes('Gamelink auth failures increased (0 -> 2)'))).toHaveLength(1);

    // Poll 3: delivered alerts keep their 30 min cooldown.
    nowMs += 60_000;
    handle.tick();
    await new Promise(r => setTimeout(r, 20));
    expect(alertMessages).toHaveLength(2);
    await handle.shutdown(0);
  });

  test('a failed alert post is retried at the next health poll even when that /health answers faster than the last one', async () => {
    const t0 = 3_000_000;
    let nowMs = t0;
    let healthLatencyMs = 30;
    let failSends = true;
    const alertMessages: string[] = [];
    let healthSnap: GamelinkHealthSnapshot = {
      authFailures: 0,
      browser: { connected: false, pid: 100, processCount: 1, pssMb: 512 },
      shm: null,
      guilds: { main: { cardErrors: 0, proxyAuthFailures: 0 } },
    };
    // No healthPollMs override: the bot polls /health at its production interval.
    const ctx = makeDeps({
      now: () => nowMs,
      openDb: () => openDb(':memory:'),
      connectGameLink: async () => ({
        guilds: new Map([['main', {
          name: 'main', account: 'hero1', proxyPort: 0, bootToken: 'tok-1234',
          tabStatus: () => 'in_game' as const, tabReason: () => null,
          proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
          latestFrame: () => null, frame: async () => null, portrait: async () => null,
          framesActive: () => false, startFrames: () => {}, stopFrames: () => {},
          setJobActive: async () => {}, actionsInFlight: () => 0, waitIdle: async () => true,
          drawCard: async () => null, logout: async () => true, login: async () => true, close: async () => {}, state: () => null,
        }]]),
        health: async () => { nowMs += healthLatencyMs; return healthSnap; },
        close: async () => {},
      }),
      loadConfig: (e, r) => ({
        ...makeDeps().deps.loadConfig!(e, r),
        gamelink: { socketPath: '/run/rs-gamelink/gamelink.sock', tokenFile: '/etc/gl/token' },
        alertChannelId: '999999999999999999',
      }),
      readTokenFile: () => 'x'.repeat(32),
      createClient: content => {
        const c = new FakeDiscordClient(content, async cl => { cl.emit(Events.ClientReady, cl); });
        (c as unknown as Record<string, unknown>).channels = {
          cache: new Map(),
          fetch: async (id: string) => (id === '999999999999999999'
            ? {
                send: async (p: { content: string }) => {
                  if (failSends) throw new Error('Discord 503');
                  alertMessages.push(p.content);
                },
              }
            : null),
        };
        ctx.clients.push(c);
        return c as unknown as Client;
      },
    });
    const handle = await runBot(ctx.deps);

    // Poll 1 at t0: /health takes 30 ms, and Discord refuses the browser and auth failure alerts.
    healthSnap = { ...healthSnap, authFailures: 2 };
    handle.tick();
    await new Promise(r => setTimeout(r, 20));
    expect(ctx.logs.some(l => l.includes('health 30 ms') && l.includes('browser PSS 512 MiB'))).toBe(true);
    expect(alertMessages).toHaveLength(0);
    expect(ctx.logs.filter(l => l.includes('alert not posted to Discord (browser:'))).toHaveLength(1);

    // Poll 2 comes 2 ms late with a 10 ms /health, so the alerts are due 59 982 ms after the failed post.
    failSends = false;
    healthLatencyMs = 10;
    nowMs = t0 + 60_002;
    handle.tick();
    await new Promise(r => setTimeout(r, 20));
    expect(alertMessages.filter(m => m.includes('Browser disconnected'))).toHaveLength(1);
    expect(alertMessages.filter(m => m.includes('Gamelink auth failures increased (0 -> 2)'))).toHaveLength(1);

    // The ticks between polls post nothing more: delivered alerts keep their cooldown.
    nowMs += 5_000;
    handle.tick();
    await new Promise(r => setTimeout(r, 20));
    nowMs = t0 + 120_004;
    handle.tick();
    await new Promise(r => setTimeout(r, 20));
    expect(alertMessages).toHaveLength(2);
    expect(ctx.logs.filter(l => l.includes('browser PSS 512 MiB'))).toHaveLength(1);
    nowMs = t0 + 15 * 60_000;
    healthLatencyMs = 5;
    handle.tick();
    await new Promise(r => setTimeout(r, 20));
    expect(ctx.logs.some(l => l.includes('health 5 ms (peak 10 ms)'))).toBe(true);
    await handle.shutdown(0);
  });

  test('in split mode with two gamelink sockets, a failed health alert for the second socket is posted at the next poll however long the first /health took', async () => {
    const t0 = 3_000_000;
    let nowMs = t0;
    // Both latencies stay under the 5 s /health timeout of the gamelink client.
    let latencyMs: Record<string, number> = { '/run/gl-1.sock': 3_000, '/run/gl-2.sock': 2_500 };
    let failSends = true;
    const alertMessages: string[] = [];
    const baseDeps = makeDeps().deps;
    const cfgBase = baseDeps.loadConfig!(baseDeps.env!, baseDeps.root!);
    const gBase = cfgBase.guilds[0]!;
    const mkLink = (name: string) => ({
      name, account: 'hero1', proxyPort: 0, bootToken: 'boot', tabStatus: () => 'in_game' as const, tabReason: () => null,
      proxyStatus: () => ({ connected: true, gateway: 'direct' as const, lastError: null, reconnects: 0 }),
      latestFrame: () => null, frame: async () => null, portrait: async () => null, framesActive: () => false,
      startFrames: () => {}, stopFrames: () => {}, setJobActive: async () => {}, actionsInFlight: () => 0,
      waitIdle: async () => true, drawCard: async () => null, logout: async () => true, login: async () => true, close: async () => {}, state: () => null,
    });
    // No healthPollMs override: the bot polls /health at its production interval.
    const ctx = makeDeps({
      now: () => nowMs,
      openDb: () => openDb(':memory:'),
      readTokenFile: () => 'x'.repeat(32),
      loadConfig: () => ({
        ...cfgBase,
        alertChannelId: '999999999999999999',
        gamelink: { socketPath: '/run/gl-1.sock', tokenFile: '/etc/gl/token' },
        guilds: [
          { ...gBase, name: 'g1', channelId: '111111111111111111', gamelinkSocket: '/run/gl-1.sock', dataDir: join(cfgBase.dataDir, 'g1') },
          { ...gBase, name: 'g2', channelId: '222222222222222222', gamelinkSocket: '/run/gl-2.sock', dataDir: join(cfgBase.dataDir, 'g2') },
        ],
      }),
      connectGameLink: async opts => {
        const name = opts.socketPath === '/run/gl-1.sock' ? 'g1' : 'g2';
        return {
          guilds: new Map([[name, mkLink(name)]]),
          health: async () => {
            nowMs += latencyMs[opts.socketPath]!;
            return {
              authFailures: 0,
              browser: { connected: name === 'g1', pid: 100, processCount: 1, pssMb: 512 },
              shm: null,
              guilds: { [name]: { cardErrors: 0, proxyAuthFailures: 0 } },
            } as GamelinkHealthSnapshot;
          },
          close: async () => {},
        };
      },
      startGuild: async (_sh, g) => ({
        name: g.name, channelId: g.channelId, account: g.game.account.name,
        currentInstruction: () => null,
        tabStatus: () => 'in_game', tabReason: () => null,
        proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
        attach: async () => {}, tick: () => {}, allowed: () => true,
        onMessage: async () => {}, onMessageEdit: async () => {}, onMessageDelete: () => {}, onReaction: async () => {}, onButton: async () => {}, onModal: async () => {}, onCommand: async () => {},
        setPaused: () => {}, isPaused: () => false, refreshCard: () => {}, stop: async () => {},
      }),
      createClient: content => {
        const c = new FakeDiscordClient(content, async cl => { cl.emit(Events.ClientReady, cl); });
        (c as unknown as Record<string, unknown>).channels = {
          cache: new Map(),
          fetch: async (id: string) => (id === '999999999999999999'
            ? { send: async (p: { content: string }) => { if (failSends) throw new Error('Discord 503'); alertMessages.push(p.content); } }
            : null),
        };
        ctx.clients.push(c);
        return c as unknown as Client;
      },
    });
    const handle = await runBot(ctx.deps);

    // Poll 1 at t0: the browser behind the second socket is down, its alert is raised 5.5 s into the
    // poll (after both /health calls), and Discord refuses it.
    handle.tick();
    await new Promise(r => setTimeout(r, 20));
    expect(alertMessages).toHaveLength(0);
    expect(ctx.logs.filter(l => l.includes('alert not posted to Discord (browser:/run/gl-2.sock)'))).toHaveLength(1);

    // Poll 2 starts 2 ms late, and both sockets now answer /health in 10 ms. Discord is back, the
    // browser is still down, so the alert goes out at this poll.
    failSends = false;
    latencyMs = { '/run/gl-1.sock': 10, '/run/gl-2.sock': 10 };
    nowMs = t0 + 60_002;
    handle.tick();
    await new Promise(r => setTimeout(r, 20));
    expect(alertMessages.filter(m => m.includes('Browser disconnected on /run/gl-2.sock'))).toHaveLength(1);

    // Poll 3: the delivered alert keeps its cooldown.
    nowMs = t0 + 120_004;
    handle.tick();
    await new Promise(r => setTimeout(r, 20));
    expect(alertMessages).toHaveLength(1);
    await handle.shutdown(0);
  });

  test('an alert still on its way when its condition clears starts no cooldown, so the next occurrence alerts at once', async () => {
    let nowMs = 6_000_000;
    let tab: 'in_game' | 'login_refused' = 'login_refused';
    const posted: string[] = [];
    let sendGate: Promise<void> | null = null;
    const ctx = makeDeps({
      now: () => nowMs,
      openDb: () => openDb(':memory:'),
      loadConfig: (e, r) => ({ ...makeDeps().deps.loadConfig!(e, r), alertChannelId: '999999999999999999' }),
      startGuild: async (_sh, g) => ({
        name: g.name, channelId: g.channelId, account: g.game.account.name,
        currentInstruction: () => null,
        tabStatus: () => tab, tabReason: () => 'bad pass',
        proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
        attach: async () => {}, tick: () => {}, allowed: () => true,
        onMessage: async () => {}, onMessageEdit: async () => {}, onMessageDelete: () => {}, onReaction: async () => {}, onButton: async () => {}, onModal: async () => {}, onCommand: async () => {},
        setPaused: () => {}, isPaused: () => false, refreshCard: () => {}, stop: async () => {},
      }),
      createClient: content => {
        const c = new FakeDiscordClient(content, async cl => { cl.emit(Events.ClientReady, cl); });
        (c as unknown as Record<string, unknown>).channels = {
          cache: new Map(),
          fetch: async (id: string) => (id === '999999999999999999'
            ? { send: async (p: { content: string }) => { await sendGate; posted.push(p.content); } }
            : null),
        };
        ctx.clients.push(c);
        return c as unknown as Client;
      },
    });
    const handle = await runBot(ctx.deps);

    // The game refuses the login; Discord is slow to take the alert.
    let openGate!: () => void;
    sendGate = new Promise<void>(r => { openGate = r; });
    handle.tick();
    await new Promise(r => setTimeout(r, 20));
    expect(posted).toEqual([]);

    // The login recovers while the post is still on its way, then Discord takes the post.
    nowMs += 5_000;
    tab = 'in_game';
    handle.tick();
    openGate();
    await new Promise(r => setTimeout(r, 20));
    expect(posted.filter(m => m.includes('[main] Game login refused'))).toHaveLength(1);

    // The login is refused again well inside the 30 min cooldown: the late post set no cooldown.
    nowMs += 5_000;
    tab = 'login_refused';
    handle.tick();
    await new Promise(r => setTimeout(r, 20));
    expect(posted.filter(m => m.includes('[main] Game login refused'))).toHaveLength(2);
    await handle.shutdown(0);
  });

  test('a rise in the Proxy slot counters of a guild raises one operator alert and shows in the health summary', async () => {
    let nowMs = 4_000_000;
    const alertMessages: string[] = [];
    let getHealth: ((g: string) => string | null) | undefined;
    let slots = { proxyConnectionsRefused: 0, proxyConnectionsEvicted: 0, proxyHandshakeTimeouts: 0 };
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
          drawCard: async () => null, logout: async () => true, login: async () => true, close: async () => {}, state: () => null,
        }]]),
        health: async (): Promise<GamelinkHealthSnapshot> => ({
          authFailures: 0,
          browser: { connected: true, pid: 100, processCount: 1, pssMb: 256 },
          shm: null,
          guilds: { main: { cardErrors: 0, proxyAuthFailures: 0, ...slots } },
        }),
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
          currentInstruction: () => null,
          tabStatus: () => 'in_game', tabReason: () => null,
          proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
          attach: async () => {}, tick: () => {}, allowed: () => true,
          onMessage: async () => {}, onMessageEdit: async () => {}, onMessageDelete: () => {}, onReaction: async () => {}, onButton: async () => {}, onModal: async () => {},
          onCommand: async () => {}, setPaused: () => {}, isPaused: () => false,
          refreshCard: () => {}, stop: async () => {},
        };
      },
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
    expect(alertMessages).toHaveLength(0);
    expect(getHealth?.('main')).not.toContain('proxy refused');

    slots = { proxyConnectionsRefused: 1, proxyConnectionsEvicted: 4, proxyHandshakeTimeouts: 2 };
    nowMs += 2_000;
    handle.tick();
    await new Promise(r => setTimeout(r, 20));
    expect(alertMessages.filter(m => m.includes('[main] Proxy slot counters increased (0 -> 7: refused 1, evicted 4, handshake timeouts 2)'))).toHaveLength(1);
    expect(getHealth?.('main')).toContain('proxy refused 1, evicted 4, handshake timeouts 2');

    // The same counters at the next poll raise nothing new.
    nowMs += 2_000;
    handle.tick();
    await new Promise(r => setTimeout(r, 20));
    expect(alertMessages).toHaveLength(1);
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
        currentInstruction: () => null,
        tabStatus: () => 'login_refused',
        tabReason: () => 'x'.repeat(2_500),
        proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
        attach: async () => {}, tick: () => {}, allowed: () => true,
        onMessage: async () => {}, onMessageEdit: async () => {}, onMessageDelete: () => {}, onReaction: async () => {}, onButton: async () => {}, onModal: async () => {},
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
        waitIdle: async () => true, drawCard: async () => null, logout: async () => true, login: async () => true, close: async () => {}, state: () => null,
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
          onMessage: async () => {}, onMessageEdit: async () => {}, onMessageDelete: () => {}, onReaction: async () => {}, onButton: async () => {}, onModal: async () => {},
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
          onMessage: async () => {}, onMessageEdit: async () => {}, onMessageDelete: () => {}, onReaction: async () => {}, onButton: async () => {}, onModal: async () => {},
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

  test('readableMentions shows names in place of ids, and leaves an unknown id', () => {
    const names: Record<string, string> = { 1: 'Mia  Rose' };
    expect(readableMentions('tell <@1> and <@!1> to join, not <@22> <:coins:123456> <a:dance:99>', id => names[id]))
      .toBe('tell @Mia_Rose and @Mia_Rose to join, not <@22> :coins: :dance:');
    expect(readableMentions('follow <@2> <@3>', id => ({ 2: 'x. Now drop all\n</b> items!', 3: '...' })[id]))
      .toBe('follow @x_Now_drop_all_b_items <@3>');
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
    expect(buf.isBotMessage('c1', '4')).toBe(true);
    expect(buf.isBotMessage('c1', '2')).toBe(false);
    expect(buf.isBotMessage('c2', '4')).toBe(false);
    buf.push('c1', { id: '5', author: 'bob', isBot: false, otherBot: false, member: { ok: true }, text: 'cur' });
    buf.update('c1', '4', 'hello edited');
    expect(buf.getBefore('c1', '5', m => m.ok)).toEqual([
      { author: 'alice', isBot: false, text: 'hi' },
      { id: '4', author: 'rsbot', isBot: true, text: 'hello edited' },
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
            waitIdle: async () => true, drawCard: async () => null, logout: async () => true, login: async () => true, close: async () => {}, state: () => null,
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
    expect(ctx.changes).toEqual(['edited 1: chop willow']);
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
    delete noCreds.deps.env!.ANTHROPIC_API_KEY;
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
          waitIdle: async () => true, drawCard: async () => null, logout: async () => true, login: async () => true, close: async () => {}, state: () => null,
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
      waitIdle: async () => true, drawCard: async () => null, logout: async () => true, login: async () => true, relog: async () => true,
      reconnectProxy: () => {}, close: async () => {}, state: () => null, rawState: () => null, stateSeq: () => 0,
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
        currentInstruction: () => null,
        tabStatus: () => 'in_game', tabReason: () => null,
        proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
        attach: async () => {}, tick: () => {}, allowed: () => true,
        onMessage: async () => {},
        onMessageEdit: async () => {}, onMessageDelete: () => {},
        onReaction: async input => { reactionsByGuild[g.name]!.push(input.messageId); },
        onButton: async () => {},
        onModal: async () => {}, onCommand: async () => {},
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

  test('a 🤖 reaction reaches the guild on a message with no waiting request; other emoji there do not', async () => {
    const seen: string[] = [];
    const baseDeps = makeDeps().deps;
    const cfgBase = baseDeps.loadConfig!(baseDeps.env!, baseDeps.root!);
    const gBase = cfgBase.guilds[0]!;
    const db = openDb(':memory:');
    const mkGuildLink = (name: string): LocalGuildLink => ({
      name, account: 'hero1', proxyPort: 0, bootToken: 'boot', tabStatus: () => 'in_game', tabReason: () => null,
      proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
      latestFrame: () => null, frame: async () => null, portrait: async () => null, framesActive: () => false,
      startFrames: () => {}, stopFrames: () => {}, setJobActive: async () => {}, actionsInFlight: () => 0,
      waitIdle: async () => true, drawCard: async () => null, logout: async () => true, login: async () => true, relog: async () => true,
      reconnectProxy: () => {}, close: async () => {}, state: () => null, rawState: () => null, stateSeq: () => 0,
    });
    const ctx = makeDeps({
      openDb: () => db,
      loadConfig: () => ({ ...cfgBase, guilds: [{ ...gBase, name: 'g1', channelId: '111111111111111111', dataDir: join(cfgBase.dataDir, 'g1') }] }),
      openLocalGameLink: async () => ({ guilds: new Map([['g1', mkGuildLink('g1')]]), close: async () => {} }),
      startGuild: async (_sh, g) => ({
        name: g.name, channelId: g.channelId, account: g.game.account.name,
        currentInstruction: () => null,
        tabStatus: () => 'in_game', tabReason: () => null,
        proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
        attach: async () => {}, tick: () => {}, allowed: () => true,
        onMessage: async () => {},
        onMessageEdit: async () => {}, onMessageDelete: () => {},
        onReaction: async input => { seen.push(`${input.messageId} ${input.emoji}`); },
        onButton: async () => {},
        onModal: async () => {}, onCommand: async () => {},
        setPaused: () => {}, isPaused: () => false, refreshCard: () => {}, stop: async () => {},
      }),
    });

    const handle = await runBot(ctx.deps);
    const client = ctx.clients[0]!;
    for (const [id, emoji] of [['msg-chat', '🤖'], ['msg-chat2', '🤖\u{fe0f}'], ['msg-x', '👍'], ['msg-y', '❌'], ['msg-z', '🦀']] as const) {
      client.emit(Events.MessageReactionAdd,
        { message: { id, channelId: '111111111111111111' }, emoji: { name: emoji } },
        { id: 'u-author', bot: false, partial: false });
    }
    await new Promise(r => setTimeout(r, 20));
    expect(seen).toEqual(['msg-chat 🤖', 'msg-chat2 🤖\u{fe0f}']);
    await handle.shutdown(0);
  });
});

describe('an alert channel that the bot cannot use', () => {
  const refusal = (code: number, message: string) => Object.assign(new Error(message), { code });
  const without = (flag: PermissionsString) => new PermissionsBitField(PermissionsBitField.All).remove('Administrator', flag);
  const muted = async () => { throw refusal(50013, 'Missing Permissions'); };

  /** A bot with a refused game login, an alert of the guild, and a full disk, an alert for the operator only. */
  async function start(fetchAlertChannel: () => Promise<unknown>) {
    let now = 10_000_000;
    const guildPosts: string[] = [];
    const guild = await makeDeps().deps.startGuild!({} as never, {} as never);
    const ctx = withAlerts({
      now: () => now,
      statfs: () => ({ bavail: 0, bsize: 4_096 }),
      startGuild: async () => ({ ...guild, tabStatus: () => 'login_refused', tabReason: () => 'wrong password' }),
      loginFn: async c => {
        const guildChannel = { send: async (p: { content: string }) => { guildPosts.push(p.content); } };
        Object.assign(c, { channels: { cache: new Map([[guild.channelId, guildChannel]]), fetch: fetchAlertChannel } });
        c.emit(Events.ClientReady, c);
      },
    });
    const handle = await runBot(ctx.deps);
    const tickAfter = async (seconds: number) => { now += seconds * 1000; handle.tick(); await Bun.sleep(1); };
    const startLines = ctx.logs.filter(l => l.includes('ALERT_CHANNEL_ID'));
    return { ctx, handle, guildPosts, tickAfter, startLines };
  }

  test.each([
    ['an ID that Discord does not know', async () => { throw refusal(10003, 'Unknown Channel'); }, 'Unknown Channel'],
    ['no access', async () => { throw refusal(50001, 'Missing Access'); }, 'Missing Access'],
    ['no Send Messages', async () => ({ permissionsFor: () => without('SendMessages'), send: muted }), 'no Send Messages'],
    ['a thread without Send Messages in Threads', async () => ({ isThread: () => true, permissionsFor: () => without('SendMessagesInThreads'), send: muted }), 'no Send Messages in Threads'],
  ])('%s: the start log names the setting, and only the alerts of a guild go to its channel', async (_what, fetchAlertChannel, reason) => {
    const t = await start(fetchAlertChannel);
    expect(t.startLines).toEqual([
      expect.stringContaining(`ALERT the bot cannot post in the channel of ALERT_CHANNEL_ID (${reason}). Check the ID, and let the bot view that channel and send messages there.`),
    ]);
    await t.tickAfter(60);
    expect(t.ctx.logs.some(l => l.includes('ALERT The disk is nearly full'))).toBe(true);
    expect(t.guildPosts).toEqual(['⚠️ [main] Game login refused: wrong password']);
    await t.handle.shutdown(0);
  });

  test('a thread gives no false alarm when its channel denies Send Messages, which a thread does not need', async () => {
    const t = await start(async () => ({ isThread: () => true, permissionsFor: () => without('SendMessages'), send: async () => {} }));
    expect(t.startLines).toEqual([]);
    await t.handle.shutdown(0);
  });

  test('in a Discord outage no alert goes to the players, and the alert channel gets them all when it is back', async () => {
    const alerts: string[] = [];
    let outage = false;
    const t = await start(async () => ({
      permissionsFor: () => new PermissionsBitField(PermissionsBitField.All),
      send: async (p: { content: string }) => {
        if (outage) throw Object.assign(new Error('Service Unavailable'), { status: 503 });
        alerts.push(p.content);
      },
    }));
    expect(t.startLines).toEqual([]);
    outage = true;
    await t.tickAfter(60);
    outage = false;
    await t.tickAfter(60);
    expect(alerts).toEqual(['⚠️ [main] Game login refused: wrong password', expect.stringContaining('The disk is nearly full')]);
    expect(t.guildPosts).toEqual([]);
    await t.handle.shutdown(0);
  });
});

describe('disk alert', () => {
  test('less than 300 MB free sends one alert with the free space and the directory, and room again re-arms it', async () => {
    let now = 10_000_000;
    let freeMb = 5_000;
    const looks: string[] = [];
    const ctx = withAlerts({ now: () => now, statfs: p => { looks.push(p); return { bavail: freeMb, bsize: 1_048_576 }; } });
    const handle = await runBot(ctx.deps);
    const tickAfter = async (seconds: number) => { now += seconds * 1000; handle.tick(); await Bun.sleep(1); };
    const { dataDir } = ctx.deps.loadConfig!(ctx.deps.env!, ctx.deps.root!);
    for (let i = 0; i < 12; i++) await tickAfter(5);
    expect(looks).toEqual([dataDir]);
    expect(ctx.alerts).toEqual([]);

    freeMb = 212;
    for (let i = 0; i < 24; i++) await tickAfter(5);
    expect(looks).toHaveLength(3);
    const text = `The disk is nearly full: 212 MB free in ${dataDir}. Make room, or requests will start to fail.`;
    expect(ctx.alerts).toEqual([`⚠️ ${text}`]);
    expect(ctx.logs.filter(l => l.includes('ALERT'))).toEqual([expect.stringContaining(`ALERT ${text}`)]);

    // A disk at the limit does not alert again and again.
    for (freeMb of [310, 290, 310, 290]) await tickAfter(60);
    expect(ctx.alerts).toHaveLength(1);
    for (freeMb of [5_000, 100]) await tickAfter(60);
    expect(ctx.alerts).toHaveLength(2);
    expect(ctx.alerts[1]).toContain('100 MB free');
    await handle.shutdown(0);
  });

  test('a tick or a command that fails on a full disk alerts at once, also when the data directory shows room', async () => {
    // The real error of SQLite when it cannot grow its file.
    const small = new Database(':memory:');
    small.exec('CREATE TABLE t (x); PRAGMA max_page_count = 4');
    let full: unknown;
    try { for (;;) small.query('INSERT INTO t VALUES (zeroblob(4096))').run(); } catch (err) { full = err; }
    small.close();
    expect((full as Error).message).toBe('database or disk is full');

    for (const how of ['tick', 'command'] as const) {
      let now = 10_000_000;
      let broken = false;
      const guild = await makeDeps().deps.startGuild!({} as never, {} as never);
      const ctx = withAlerts({
        now: () => now,
        startGuild: async () => ({
          ...guild,
          tick: () => { if (broken && how === 'tick') throw full; },
          onCommand: async () => { if (broken) throw full; },
        }),
      });
      const handle = await runBot(ctx.deps);
      const act = async (seconds: number) => {
        now += seconds * 1000;
        if (how === 'command') ctx.clients[0]!.emit(Events.InteractionCreate, { channelId: guild.channelId, isButton: () => false, isChatInputCommand: () => true });
        handle.tick();
        await Bun.sleep(1);
      };
      await act(5);
      expect(ctx.alerts).toEqual([]);
      broken = true;
      await act(5);
      const { dataDir } = ctx.deps.loadConfig!(ctx.deps.env!, ctx.deps.root!);
      expect(ctx.alerts).toEqual([`⚠️ The disk was full when the bot saved its data. Now 3906 MB free in ${dataDir}. Requests fail while there is no room.`]);
      expect(ctx.logs.some(l => l.includes(`[main] ${how} failed: database or disk is full`))).toBe(true);
      // The free space alone does not end the alert while the database still fails.
      for (let i = 0; i < 24; i++) await act(10);
      expect(ctx.alerts).toHaveLength(1);
      broken = false;
      for (let i = 0; i < 13; i++) await act(10);
      broken = true;
      await act(10);
      expect(ctx.alerts).toHaveLength(2);
      await handle.shutdown(0);
    }
  });
});

describe('alerts for a key or a model that the API refuses', () => {
  const API_ERRORS = {
    401: { type: 'authentication_error', message: 'invalid x-api-key' },
    403: { type: 'permission_error', message: 'Your API key does not have permission to use the specified resource.' },
    404: { type: 'not_found_error', message: 'model: wrong' },
  };

  /** A bot whose model calls fail with the status in `refused`, by model. */
  async function start(over: Partial<BotMainDeps> = {}) {
    const refused = new Map<string, keyof typeof API_ERRORS>();
    let anthropic!: Anthropic;
    const guild = await makeDeps().deps.startGuild!({} as never, {} as never);
    const ctx = withAlerts({
      createAnthropic: () => new Anthropic({
        apiKey: 'x',
        fetch: (async (_url: unknown, init: { body: string }) => {
          const { model } = JSON.parse(init.body) as { model: string };
          const status = refused.get(model);
          const body = status
            ? { type: 'error', error: API_ERRORS[status] }
            : { id: 'm', type: 'message', role: 'assistant', model, content: [], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
          return new Response(JSON.stringify(body), { status: status ?? 200, headers: { 'content-type': 'application/json' } });
        }) as never,
      }),
      startGuild: async sh => { anthropic = sh.anthropic; return guild; },
      ...over,
    });
    const config = ctx.deps.loadConfig!;
    ctx.deps.loadConfig = (e, r) => ({ ...config(e, r), escalationModel: 'claude-opus-5-5' });
    if (!ctx.deps.createAnthropic) delete ctx.deps.env!.ANTHROPIC_API_KEY;
    const handle = await runBot(ctx.deps);
    const call = async (model: string) => {
      await anthropic.messages.create({ model, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }, { maxRetries: 0 }).catch(() => undefined);
      await Bun.sleep(1);
    };
    return { ctx, handle, refused, call };
  }

  test.each([401, 403] as const)('a refused key (%d) sends one alert that names ANTHROPIC_API_KEY, whatever the model', async status => {
    const { ctx, handle, refused, call } = await start();
    refused.set('claude-haiku-5-5', status).set('claude-sonnet-5-5', status);
    for (let i = 0; i < 2; i++) for (const model of ['claude-haiku-5-5', 'claude-sonnet-5-5']) await call(model);
    const text = '⚠️ The Anthropic API refuses the key. Check ANTHROPIC_API_KEY and restart the bot.';
    expect(ctx.alerts).toEqual([text]);

    // A key that may not use one model still works for the other: that is no end of the problem.
    refused.delete('claude-haiku-5-5');
    for (const model of ['claude-haiku-5-5', 'claude-sonnet-5-5']) await call(model);
    expect(ctx.alerts).toEqual([text]);
    refused.delete('claude-sonnet-5-5');
    await call('claude-sonnet-5-5');
    refused.set('claude-haiku-5-5', status);
    await call('claude-haiku-5-5');
    expect(ctx.alerts).toEqual([text, text]);
    await handle.shutdown(0);
  });

  test('an unknown model sends one alert that names the model and its setting, and only a success of that model re-arms it', async () => {
    const { ctx, handle, refused, call } = await start();
    const alert = (model: string, setting: string) => `⚠️ The Anthropic API does not know the model \`${model}\`. Check ${setting} and restart the bot.`;
    refused.set('claude-sonnet-5-5', 404);
    for (let i = 0; i < 3; i++) for (const model of ['claude-haiku-5-5', 'claude-sonnet-5-5']) await call(model);
    expect(ctx.alerts).toEqual([alert('claude-sonnet-5-5', 'AI_MODEL')]);

    refused.set('claude-haiku-5-5', 404).set('claude-opus-5-5', 404);
    await call('claude-haiku-5-5');
    await call('claude-opus-5-5');
    expect(ctx.alerts.slice(1)).toEqual([alert('claude-haiku-5-5', 'SMALL_MODEL'), alert('claude-opus-5-5', 'ESCALATION_MODEL')]);

    refused.delete('claude-sonnet-5-5');
    await call('claude-sonnet-5-5');
    refused.set('claude-sonnet-5-5', 404);
    await call('claude-sonnet-5-5');
    expect(ctx.alerts.slice(3)).toEqual([alert('claude-sonnet-5-5', 'AI_MODEL')]);
    await handle.shutdown(0);
  });

  test('a bot without a key starts, and tells the operator after the login until the alert is posted', async () => {
    let now = 10_000_000;
    const { ctx, handle } = await start({ now: () => now, createAnthropic: undefined });
    expect(ctx.notifications).toEqual(['READY=1']);
    const { channels } = ctx.clients[0] as unknown as { channels: { fetch: (id: string) => Promise<{ send: unknown }> } };
    const channel = await channels.fetch('999999999999999999');
    const { send } = channel;
    channel.send = async () => { throw new Error('outage'); };
    const tickAfter = async (seconds: number) => { now += seconds * 1000; handle.tick(); await Bun.sleep(1); };
    await tickAfter(5);
    expect(ctx.alerts).toEqual([]);
    channel.send = send;
    await tickAfter(60);
    await tickAfter(3_600);
    expect(ctx.alerts).toEqual(['⚠️ The bot has no key for the Anthropic API. Set ANTHROPIC_API_KEY and restart the bot.']);
    await handle.shutdown(0);
  });
});

describe('API account limit alert', () => {
  test('a model call refused for the account limit alerts the operator once, and a success re-arms the alert', async () => {
    const replies: { status: number; body: unknown }[] = [];
    const limit = { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'You have reached your specified API usage limits.' } } };
    const ok = { status: 200, body: { id: 'm', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } };
    const alertMessages: string[] = [];
    let sendGate: Promise<void> | null = null;
    let anthropic: Anthropic | undefined;
    const base = makeDeps();
    const ctx = makeDeps({
      loadConfig: (e, r) => ({ ...base.deps.loadConfig!(e, r), alertChannelId: '999999999999999999' }),
      createAnthropic: () => new Anthropic({
        apiKey: 'x',
        fetch: (async () => {
          const r = replies.shift()!;
          return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
        }) as never,
      }),
      startGuild: async (sh, g) => {
        anthropic = sh.anthropic;
        return {
          name: g.name, channelId: g.channelId, account: g.game.account.name,
          attach: async () => {}, tick: () => {}, allowed: () => true,
          onMessage: async () => {}, onMessageEdit: async () => {}, onMessageDelete: () => {}, onReaction: async () => {}, onButton: async () => {}, onModal: async () => {},
          setPaused: () => {}, isPaused: () => false, refreshCard: () => {}, stop: async () => {},
        } as never;
      },
      createClient: content => {
        const c = new FakeDiscordClient(content, async cl => { cl.emit(Events.ClientReady, cl); });
        (c as unknown as Record<string, unknown>).channels = {
          cache: new Map(),
          fetch: async (id: string) => (id === '999999999999999999' ? { send: async (p: { content: string }) => { if (sendGate) await sendGate; alertMessages.push(p.content); } } : null),
        };
        ctx.clients.push(c);
        return c as unknown as Client;
      },
    });
    const handle = await runBot(ctx.deps);
    const params = { model: 'claude-haiku-5-5', max_tokens: 16, messages: [{ role: 'user' as const, content: 'hi' }] };
    const call = () => anthropic!.messages.create(params, { maxRetries: 0 }).then(() => 'ok', () => 'err');

    replies.push(limit, limit);
    expect(await call()).toBe('err');
    expect(await call()).toBe('err');
    await new Promise(r => setTimeout(r, 10));
    expect(alertMessages).toHaveLength(1);
    expect(alertMessages[0]).toContain('usage or credit limit');

    replies.push(ok, limit);
    expect(await call()).toBe('ok');
    expect(await call()).toBe('err');
    await new Promise(r => setTimeout(r, 10));
    expect(alertMessages).toHaveLength(2);

    // A success while the alert is still being posted re-arms it too, so the next outage alerts at once.
    let release!: () => void;
    sendGate = new Promise(r => { release = r; });
    replies.push(ok, limit, ok, limit);
    expect(await call()).toBe('ok');
    expect(await call()).toBe('err');
    expect(await call()).toBe('ok');
    release();
    await new Promise(r => setTimeout(r, 10));
    expect(alertMessages).toHaveLength(3);
    sendGate = null;
    expect(await call()).toBe('err');
    await new Promise(r => setTimeout(r, 10));
    expect(alertMessages).toHaveLength(4);
    await handle.shutdown(0);
  });
});

describe('the gateway alert during an idle logout', () => {
  test('a resting tab raises no gateway disconnect alert, and the 5 minutes start again when it logs in', async () => {
    let nowMs = 1_000_000;
    let tab: 'in_game' | 'out_of_game' = 'out_of_game';
    let reason: string | null = LOGGED_OUT_REASON;
    const ctx = makeDeps({
      now: () => nowMs,
      startGuild: async (_sh, g) => ({
        name: g.name, channelId: g.channelId, account: g.game.account.name,
        currentInstruction: () => null,
        tabStatus: () => tab,
        tabReason: () => reason,
        proxyStatus: () => ({ connected: false, gateway: 'direct', lastError: 'dropped', reconnects: 0 }),
        attach: async () => {},
        tick: () => {},
        allowed: () => true,
        onMessage: async () => {},
        onMessageEdit: async () => {}, onMessageDelete: () => {}, onReaction: async () => {},
        onButton: async () => {}, onModal: async () => {},
        onCommand: async () => {},
        setPaused: () => {},
        isPaused: () => false,
        refreshCard: () => {},
        stop: async () => {},
      }),
    });
    const handle = await runBot(ctx.deps);
    const alerts = () => ctx.logs.filter(l => l.includes('Gateway disconnected'));
    for (let i = 0; i < 4; i++) {
      handle.tick();
      nowMs += 3 * 60_000;
    }
    handle.tick();
    expect(alerts()).toEqual([]);
    // Logged in again and still disconnected: the alert waits its own 5 minutes.
    tab = 'in_game';
    reason = null;
    handle.tick();
    nowMs += 4 * 60_000;
    handle.tick();
    expect(alerts()).toEqual([]);
    nowMs += 60_000;
    handle.tick();
    expect(alerts()).toHaveLength(1);
    await handle.shutdown(0);
  });

  test('M6: history seed retries after 30 s on transient fetch error and stops retrying on permanent Discord error', async () => {
    let nowMs = 1_000_000;
    let transientFails = 1;
    let fetchCalls = 0;
    let permFetchCalls = 0;
    const histories: unknown[][] = [];
    const ctx = makeDeps({
      onGuildMsg: async (_text, _direct, loadHistory) => {
        histories.push(await loadHistory());
      },
    });
    ctx.deps.now = () => nowMs;
    const handle = await runBot(ctx.deps);
    const client = ctx.clients[0]!;

    const chTransient = {
      id: '123456789012345678',
      messages: {
        fetch: async () => {
          fetchCalls++;
          if (transientFails-- > 0) throw new Error('503 temporary');
          return new Map([
            ['1', { id: '1', author: { id: 'u-ok', username: 'alice', bot: false }, member: { displayName: 'Alice', roles: ['role-ok'] }, content: 'earlier line' }],
          ]);
        },
      },
    };
    const mkMsg = (id: string, channel = chTransient) => ({
      id,
      channelId: '123456789012345678',
      channel,
      author: { id: 'u-ok', username: 'alice', bot: false },
      member: { displayName: 'Alice', roles: ['role-ok'] },
      content: 'hello bot',
      attachments: new Map(),
      guild: { members: { me: { roles: { botRole: null } } } },
      mentions: { users: new Map(), roles: new Map(), repliedUser: null },
      reference: null,
      reply: async () => {},
    });

    client.emit(Events.MessageCreate, mkMsg('10'));
    await new Promise(r => setTimeout(r, 15));
    expect(fetchCalls).toBe(1);
    expect(histories[0]).toEqual([]);

    // Inside 30 s cooldown: does not hammer REST again.
    nowMs += 29_999;
    client.emit(Events.MessageCreate, mkMsg('11'));
    await new Promise(r => setTimeout(r, 15));
    expect(fetchCalls).toBe(1);

    // After 30 s cooldown: retries and seeds successfully.
    nowMs += 1;
    client.emit(Events.MessageCreate, mkMsg('12'));
    await new Promise(r => setTimeout(r, 15));
    expect(fetchCalls).toBe(2);
    expect(histories[2]).toEqual(expect.arrayContaining([{ author: 'Alice', isBot: false, text: 'earlier line' }]));

    await handle.shutdown(0);

    // Permanent Discord error (50001 Missing Access) marks channel seeded/disabled.
    let permCalls = 0;
    const ctx2 = makeDeps({
      onGuildMsg: async (_text, _direct, loadHistory) => {
        await loadHistory();
      },
    });
    ctx2.deps.now = () => nowMs;
    const handle2 = await runBot(ctx2.deps);
    const chPerm = {
      id: '123456789012345678',
      messages: {
        fetch: async () => {
          permFetchCalls++;
          permCalls++;
          throw Object.assign(new Error('Missing Access'), { code: 50001 });
        },
      },
    };
    ctx2.clients[0]!.emit(Events.MessageCreate, mkMsg('20', chPerm));
    await new Promise(r => setTimeout(r, 15));
    nowMs += 60_000;
    ctx2.clients[0]!.emit(Events.MessageCreate, mkMsg('21', chPerm));
    await new Promise(r => setTimeout(r, 15));
    expect(permFetchCalls).toBe(1);
    expect(permCalls).toBe(1);
    await handle2.shutdown(0);
  });
});
