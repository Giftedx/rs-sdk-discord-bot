// The Discord bot. It serves one guild, or several from GUILDS_FILE. Each guild has its own job
// runner, store and queue (src/bot/guild.ts) and a game link (src/gamelink/link.ts). Without
// GAMELINK_SOCKET the game parts run in this process: one browser, one card tab. With it, they run
// in the gamelink process (src/gamelink/main.ts) and this process holds no game password.
// Start: bun src/bot/main.ts (docs/running-the-bot.md).
import Anthropic from '@anthropic-ai/sdk';
import { Client, Events, type Interaction, type Message } from 'discord.js';
import { chmodSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createKnowledgePack, waitKnowledgeReady } from '../agent/store';
import { prepareJobCgroup, type JobCgroup } from '../box/cgroup';
import { reactionInput } from '../discord/adapters';
import { isThumbsUp } from '../discord/queue-votes';
import { connectGameLink, GameLinkError, gamelinkWaitReason } from '../gamelink/client';
import { openLocalGameLink, readTokenFile, type GameLink } from '../gamelink/link';
import { sdNotify, startWatchdog, type WatchdogHandle } from '../gamelink/sd-notify';
import { openDb, type OrchestratorDb } from '../orchestrator/db';
import { createWakeScheduler } from '../orchestrator/wakes';
import { sanitizeDiscordText } from '../shared/sanitize';
import { shouldFastSkipAmbient } from './addressee';
import { discordClientOptions } from './client-options';
import { loadBotConfig, type BotConfig } from './config';
import { startGuild, type Guild } from './guild';
import {
  createChannelHistoryBuffer, createKeyedLock, createSemaphore, createShutdownLifecycle,
  mentionsBot, retryUntil, stripMentions, takeRevisionFlag,
} from './helpers';
import { isCancelEmoji, type RoleCheckMember } from './router';

const ROOT = resolve(dirname(import.meta.path), '..', '..');
const TICK_MS = 5_000;
const SNAPSHOT_KEEP_MS = 7 * 24 * 3_600_000;
const EVENT_KEEP_MS = 14 * 24 * 3_600_000;
const SHUTDOWN_CAP_MS = 25_000;
const HISTORY_LINES = 8;

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const errDetail = (err: unknown) => (err instanceof Error ? err.stack ?? err.message : String(err));

export interface BotMainDeps {
  env?: Record<string, string | undefined>;
  root?: string;
  loadConfig?: (env: Record<string, string | undefined>, rootDir: string) => BotConfig;
  readTokenFile?: (path: string) => string;
  openDb?: (path: string) => OrchestratorDb;
  prepareCgroup?: typeof prepareJobCgroup;
  connectGameLink?: typeof connectGameLink;
  openLocalGameLink?: typeof openLocalGameLink;
  createAnthropic?: () => Anthropic;
  createKnowledgePack?: typeof createKnowledgePack;
  readApiReference?: (rootDir: string) => string;
  createClient?: (content: boolean) => Client;
  startGuild?: typeof startGuild;
  notify?: (state: string) => boolean;
  startWatchdog?: (onTick: () => boolean) => WatchdogHandle | null;
  exit?: (code: number) => void;
  writeErr?: (line: string) => void;
  registerSignals?: (handlers: {
    onInt: () => void;
    onTerm: () => void;
    onUncaught: (err: unknown) => void;
    onUnhandled: (err: unknown) => void;
  }) => () => void;
  tickMs?: number;
  shutdownCapMs?: number;
  gamelinkRetry?: { deadlineMs?: number; delayMs?: number };
  revisionFs?: { read(p: string): string; remove(p: string): void };
  now?: () => number;
}

export interface BotMainHandle {
  shutdown: (code: number) => Promise<void>;
  tick: () => void;
  guilds: readonly Guild[];
  client: () => Client;
  isShuttingDown: () => boolean;
}

export async function runBot(deps: BotMainDeps = {}): Promise<BotMainHandle> {
  const env = deps.env ?? process.env;
  const root = deps.root ?? ROOT;
  const exit = deps.exit ?? (code => process.exit(code));
  const writeErr = deps.writeErr ?? (line => console.error(line));
  const nowFn = deps.now ?? Date.now;

  let cfg: BotConfig;
  try {
    cfg = (deps.loadConfig ?? loadBotConfig)(env, root);
  } catch (err) {
    writeErr(`configuration error: ${errText(err)}`);
    exit(2);
    return {
      shutdown: async () => {},
      tick: () => {},
      guilds: [],
      client: () => null as unknown as Client,
      isShuttingDown: () => true,
    };
  }

  let gamelinkToken = '';
  if (cfg.gamelink) {
    try {
      gamelinkToken = (deps.readTokenFile ?? readTokenFile)(cfg.gamelink.tokenFile);
    } catch (err) {
      writeErr(`configuration error: ${errText(err)}`);
      exit(2);
      return {
        shutdown: async () => {},
        tick: () => {},
        guilds: [],
        client: () => null as unknown as Client,
        isShuttingDown: () => true,
      };
    }
  }

  const straySplitPasswords = (() => {
    if (!cfg.gamelink) return { names: [] as string[], values: [] as string[] };
    const names: string[] = [];
    const values: string[] = [];
    if (env.RS_PASSWORD) { names.push('RS_PASSWORD'); values.push(env.RS_PASSWORD); }
    if (env.GUILDS_FILE) {
      try {
        const p = isAbsolute(env.GUILDS_FILE) ? env.GUILDS_FILE : resolve(root, env.GUILDS_FILE);
        const list = JSON.parse(readFileSync(p, 'utf8'));
        if (Array.isArray(list)) {
          for (const e of list) {
            const envName = typeof (e as { passwordEnv?: unknown })?.passwordEnv === 'string' ? (e as { passwordEnv: string }).passwordEnv : '';
            const val = envName ? env[envName] : undefined;
            if (val) { names.push(envName); values.push(val); }
          }
        }
      } catch { /* already validated by loadBotConfig */ }
    }
    return { names: [...new Set(names)], values };
  })();

  const baseSecrets = [
    ...cfg.guilds.map(g => g.game.account.password), ...straySplitPasswords.values, cfg.discordToken, gamelinkToken,
    env.ANTHROPIC_API_KEY ?? '', env.ANTHROPIC_AUTH_TOKEN ?? '',
  ].filter(s => s.length >= 4);
  const accounts = cfg.guilds.map(g => g.game.account.name);
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  let link: GameLink | null = null;
  const allSecrets = (): string[] => {
    const tokens = link ? [...link.guilds.values()].map(g => g.bootToken).filter(b => b.length >= 4) : [];
    return tokens.length > 0 ? [...baseSecrets, ...tokens] : baseSecrets;
  };
  const log = (line: string) => {
    let out = sanitizeDiscordText(`[bot ${new Date(nowFn()).toISOString()}] ${line}`, allSecrets, accounts, '<account>', undefined, true);
    for (const a of accounts) if (a.length >= 4) out = out.replace(new RegExp(escapeRe(a), 'gi'), '<account>');
    writeErr(out);
  };

  mkdirSync(cfg.dataDir, { recursive: true });
  const dbPath = join(cfg.dataDir, 'bot.sqlite');
  const REVISION_FLAG = join(cfg.dataDir, 'revision-changed');
  const db = (deps.openDb ?? openDb)(dbPath);
  for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) { try { chmodSync(p, 0o600); } catch { /* not created yet */ } }
  const recovered = db.recoverAfterRestart();
  if (recovered > 0) log(`${recovered} instruction(s) that ran at the last stop wait in the queue again`);

  let cgroup: JobCgroup | null = null;
  const cg = (deps.prepareCgroup ?? prepareJobCgroup)();
  if (!cg.ok) {
    log(`job limits are off: ${cg.reason}`);
  } else {
    cgroup = cg.value;
    const lim = cfg.jobLimits;
    const base = cgroup.setLimits({ memoryBytes: lim.memoryBytes, pids: lim.pids });
    if (!base.ok) log(`job limits not set: ${base.reason}`);
    const cpu = cgroup.setLimits({ cpu: { quotaUs: lim.cpuPercent * 1_000, periodUs: 100_000 } });
    if (!cpu.ok) log(`job CPU limit not set: ${cpu.reason}`);
    log(`job cgroup ${cgroup.path}: memory ${lim.memoryBytes / 1_048_576} MB, ${lim.pids} processes, ${cpu.ok ? `${lim.cpuPercent}% CPU` : 'no CPU limit'} for all jobs together`);
  }

  const guilds: Guild[] = [];
  let ticker: ReturnType<typeof setInterval> | null = null;
  let watchdog: WatchdogHandle | null = null;
  let unregister = () => {};

  const makeClient = deps.createClient ?? ((content: boolean) => new Client(discordClientOptions(content)));
  let discord = makeClient(cfg.readAll);

  const lifecycle = createShutdownLifecycle({
    capMs: deps.shutdownCapMs ?? SHUTDOWN_CAP_MS,
    onCap: () => { try { cgroup?.killAll(); } catch { /* no cgroup */ } },
    onShutdown: () => log('shutting down'),
    cleanup: async () => {
      unregister();
      watchdog?.stop();
      watchdog = null;
      if (ticker) clearInterval(ticker);
      ticker = null;
      await Promise.all(guilds.map(g => g.stop().catch(err => log(`[${g.name}] stop failed: ${errText(err)}`))));
      if (cgroup) {
        const k = cgroup.killAll();
        if (!k.ok) log(`job cgroup not emptied: ${k.reason}`);
      }
      await discord.destroy().catch(() => {});
      await link?.close().catch(() => {});
      try { db.close(); } catch { /* already closed */ }
    },
    exit,
  });

  const shutdown = (code: number) => lifecycle.shutdown(code);
  const onInt = () => { void shutdown(0); };
  const onTerm = () => { void shutdown(0); };
  const onUncaught = (err: unknown) => { log(`uncaught exception: ${errDetail(err)}`); void shutdown(1); };
  const onUnhandled = (err: unknown) => { log(`unhandled rejection: ${errDetail(err)}`); void shutdown(1); };

  unregister = deps.registerSignals
    ? deps.registerSignals({ onInt, onTerm, onUncaught, onUnhandled })
    : (() => {
        process.on('SIGINT', onInt);
        process.on('SIGTERM', onTerm);
        process.on('uncaughtException', onUncaught);
        process.on('unhandledRejection', onUnhandled);
        return () => {
          process.off('SIGINT', onInt);
          process.off('SIGTERM', onTerm);
          process.off('uncaughtException', onUncaught);
          process.off('unhandledRejection', onUnhandled);
        };
      })();

  const handleEarlyExit = async (): Promise<BotMainHandle> => ({
    shutdown,
    tick: () => {},
    guilds,
    client: () => discord,
    isShuttingDown: lifecycle.isShuttingDown,
  });

  try {
    log(`${cfg.guilds.length} guild(s), model ${cfg.model}, effort ${cfg.effort}, jobs up to ${cfg.maxJobMin} min${cfg.notesReviewHourUtc !== null ? `, notes review ${cfg.notesReviewHourUtc}:00 UTC` : ''}${cfg.escalationModel ? `, escalation ${cfg.escalationModel}` : ''}`);
    await lifecycle.trackStartup((async () => {
      if (cfg.gamelink) {
        if (straySplitPasswords.names.length > 0) {
          log(`WARNING: split mode, but ${straySplitPasswords.names.join(', ')} set in the environment of the bot. Do not load game passwords in the bot.`);
        }
        log(`game parts in the gamelink process at ${cfg.gamelink.socketPath}`);
        const gl = cfg.gamelink;
        const connectFn = deps.connectGameLink ?? connectGameLink;
        link = await retryUntil(() => connectFn({
          socketPath: gl.socketPath,
          token: gamelinkToken,
          log,
          guilds: cfg.guilds.map(g => ({ name: g.name, account: g.game.account.name })),
          signal: lifecycle.startupSignal,
        }), {
          deadlineMs: deps.gamelinkRetry?.deadlineMs ?? 120_000,
          delayMs: deps.gamelinkRetry?.delayMs ?? 3_000,
          signal: lifecycle.startupSignal,
          shouldRetry: err => !lifecycle.startupSignal.aborted && (!(err instanceof GameLinkError) || /HTTP 5\d\d/.test(err.message)),
          onRetry: (err, n) => { if (n === 1 || n % 10 === 0) log(`gamelink is not ready yet (${gamelinkWaitReason(err, gl.socketPath)}); waiting`); },
        });
      } else {
        const openLocal = deps.openLocalGameLink ?? openLocalGameLink;
        link = await openLocal({
          guilds: cfg.guilds,
          idleGuard: cfg.idleGuard,
          cards: cfg.cards,
          log,
          signal: lifecycle.startupSignal,
          onBrowserGone: () => { void shutdown(1); },
        });
      }

      if (lifecycle.isShuttingDown() || lifecycle.startupSignal.aborted) return;

      const knowledge = (deps.createKnowledgePack ?? createKnowledgePack)(root);
      const readyCount = await waitKnowledgeReady(knowledge, 2_000);
      if (readyCount > 0) log(`wiki body index ready: ${readyCount} item and shop pages`);
      else if (knowledge.bodyReady) {
        void knowledge.bodyReady.then(n => { if (n > 0) log(`wiki body index ready: ${n} item and shop pages`); });
      }
      if (lifecycle.isShuttingDown() || lifecycle.startupSignal.aborted) return;
      const apiReference = deps.readApiReference
        ? deps.readApiReference(root)
        : readFileSync(join(root, 'vendor', 'rs-sdk', 'sdk', 'API.md'), 'utf8');
      const shared = {
        cfg,
        root,
        link: link!,
        anthropic: (deps.createAnthropic ?? (() => new Anthropic()))(),
        db,
        cgroup,
        knowledge,
        apiReference,
        secrets: baseSecrets,
        accounts,
        log,
        wakes: createWakeScheduler({ watchdogMs: cfg.watchdogMs, notesReviewHourUtc: cfg.notesReviewHourUtc }),
        withLock: createKeyedLock(),
        cardSemaphore: createSemaphore(4),
      };
      const startFn = deps.startGuild ?? startGuild;
      for (const g of cfg.guilds) {
        if (lifecycle.isShuttingDown() || lifecycle.startupSignal.aborted) break;
        guilds.push(await startFn(shared, g));
      }
      if (!cfg.boxUser && cfg.guilds.some(g => !g.boxUser)) {
        log('WARNING: BOT_ALLOW_UNSANDBOXED=1. Jobs run as the bot user and can read its secret files. Use this for local development only.');
      }
    })());
  } catch (err) {
    if (!lifecycle.isShuttingDown()) log(`start failed: ${errText(err)}`);
    await shutdown(1);
    return handleEarlyExit();
  }

  if (lifecycle.isShuttingDown()) {
    await shutdown(0);
    return handleEarlyExit();
  }

  const byChannel = new Map(guilds.map(g => [g.channelId, g]));
  const historyBuffer = createChannelHistoryBuffer<RoleCheckMember>(HISTORY_LINES);
  let lastPrune = 0;
  let lastRevision: string | null = null;
  const revFs = deps.revisionFs ?? { read: p => readFileSync(p, 'utf8'), remove: p => rmSync(p, { force: true }) };

  const tick = () => {
    for (const g of guilds) {
      try { g.tick(); } catch (err) { log(`[${g.name}] tick failed: ${errText(err)}`); }
    }
    const revision = takeRevisionFlag(REVISION_FLAG, revFs);
    if (revision !== null && revision !== lastRevision) {
      lastRevision = revision;
      log(`game revision changed: ${revision}`);
      for (const g of guilds) g.refreshCard();
    }
    const now = nowFn();
    if (now - lastPrune > 3_600_000) {
      lastPrune = now;
      try {
        const n = db.pruneSnapshots(now - SNAPSHOT_KEEP_MS);
        if (n > 0) log(`pruned ${n} old snapshot(s)`);
        const e = db.pruneEvents(now - EVENT_KEEP_MS);
        if (e > 0) log(`pruned ${e} old event(s)`);
        const before90d = now - 90 * 24 * 3_600_000;
        const ins = db.pruneOldInstructions(before90d);
        if (ins > 0) log(`pruned ${ins} old instruction(s)`);
        const sp = db.pruneOldSpend(before90d);
        if (sp > 0) log(`pruned ${sp} old spend row(s)`);
        db.maintenance();
        Bun.gc(false);
      } catch (err) {
        log(`prune failed: ${errText(err)}`);
      }
    }
  };

  let readAll = cfg.readAll;

  function attachHandlers(client: Client) {
    client.on(Events.MessageCreate, async (message: Message) => {
      const g = byChannel.get(message.channelId);
      if (!g || !client.user) return;
      const botId = client.user.id;
      historyBuffer.push(message.channelId, {
        id: message.id,
        author: message.member?.displayName ?? message.author.username,
        isBot: message.author.id === botId,
        otherBot: message.author.bot && message.author.id !== botId,
        member: (message.member ?? null) as RoleCheckMember,
        text: message.content,
      });

      if (message.author.bot) return;
      const botRoleId = message.guild?.members.me?.roles.botRole?.id ?? null;
      const mentioned = mentionsBot(message.mentions.users.keys(), message.mentions.roles.keys(), botId, botRoleId);
      const repliedId = message.mentions.repliedUser?.id ?? null;
      const direct = mentioned || repliedId === botId;
      if (!readAll && !direct) return;

      if (message.content === '' && message.attachments.size === 0) {
        if (direct) {
          await message.reply({
            content: `I cannot read that message. Mention me as a user: type @${client.user.username} and pick the entry with my picture, not the role.`,
            allowedMentions: { parse: [], repliedUser: false },
          }).catch(() => {});
        }
        return;
      }

      const stripped = stripMentions(message.content, [botId, botRoleId]);
      if (stripped === '') {
        if (direct) {
          await message.reply({ content: 'Give me an instruction.', allowedMentions: { parse: [], repliedUser: false } }).catch(() => {});
        }
        return;
      }

      // O5: Fast-skip non-direct messages replying to/mentioning others, or pure URL/emoji chatter.
      if (!direct) {
        const hasOtherMentions = message.mentions.users.size > 0 || message.mentions.roles.size > 0;
        const isReplyToOther = (repliedId !== null && repliedId !== botId) || Boolean(message.reference?.messageId);
        if (shouldFastSkipAmbient(stripped, { hasOtherMentions, isReplyToOther })) return;
      }

      const loadHistory = async () => {
        if (!historyBuffer.isSeeded(message.channelId)) {
          const before = await message.channel.messages.fetch({ limit: HISTORY_LINES * 2, before: message.id }).catch(() => null);
          const seeded = before
            ? [...before.values()].reverse().map(m => ({
                id: m.id,
                author: m.member?.displayName ?? m.author.username,
                isBot: m.author.id === botId,
                otherBot: m.author.bot && m.author.id !== botId,
                member: (m.member ?? null) as RoleCheckMember,
                text: m.content,
              }))
            : [];
          historyBuffer.seed(message.channelId, seeded);
        }
        return historyBuffer.getBefore(message.channelId, message.id, m => g.allowed(m));
      };

      await g.onMessage(message, stripped, direct, loadHistory, client.user.username)
        .catch(err => log(`[${g.name}] message failed: ${errText(err)}`));
    });

    client.on(Events.MessageUpdate, (_oldMsg, newMsg) => {
      if (!byChannel.has(newMsg.channelId) || typeof newMsg.content !== 'string') return;
      historyBuffer.update(newMsg.channelId, newMsg.id, newMsg.content);
    });

    client.on(Events.MessageReactionAdd, async (reaction, user) => {
      const g = byChannel.get(reaction.message.channelId);
      if (!g) return;
      const input = await reactionInput(reaction, user, (messageId, emoji) =>
        (isThumbsUp(emoji) || isCancelEmoji(emoji)) && db.waitingByMessage(g.name, messageId) !== null);
      if (input) await g.onReaction(input).catch(err => log(`[${g.name}] reaction failed: ${errText(err)}`));
    });

    client.on(Events.InteractionCreate, async (interaction: Interaction) => {
      if (!interaction.isButton()) return;
      const g = interaction.channelId ? byChannel.get(interaction.channelId) : undefined;
      if (g) await g.onButton(interaction).catch(err => log(`[${g.name}] button failed: ${errText(err)}`));
    });

    client.once(Events.ClientReady, c => {
      log(`Discord ready as ${c.user.tag}${readAll ? ', reading every message of the channel' : ', answering mentions only'}`);
      for (const g of guilds) {
        void g.attach(client, why => { log(`[${g.name}] ${why}: exit so that systemd restarts the bot`); void shutdown(1); })
          .catch(err => log(`[${g.name}] attach failed: ${errText(err)}`));
      }
    });

    client.on(Events.Invalidated, () => {
      log('Discord session invalidated');
      void shutdown(1);
    });
    client.on(Events.ShardDisconnect, (event, id) => {
      log(`Discord shard ${id} disconnected (code ${event.code})`);
    });
    client.on(Events.ShardReconnecting, id => {
      log(`Discord shard ${id} reconnecting`);
    });
    client.on(Events.ShardResume, (id, replayed) => {
      log(`Discord shard ${id} resumed (${replayed} replayed)`);
    });
    client.on(Events.Error, err => log(`Discord error: ${errText(err)}`));
  }

  attachHandlers(discord);
  let loggedIn = false;
  try {
    await discord.login(cfg.discordToken);
    loggedIn = true;
  } catch (err) {
    if (lifecycle.isShuttingDown()) {
      return handleEarlyExit();
    }
    if (readAll && /disallowed intents/i.test(errText(err))) {
      log('Discord refused the Message Content intent. Turn it on in the developer portal (Bot > Message Content Intent) so that I read every message. Until then I answer mentions only.');
      readAll = false;
      await discord.destroy().catch(() => {});
      if (lifecycle.isShuttingDown()) return handleEarlyExit();
      discord = makeClient(false);
      attachHandlers(discord);
      try {
        await discord.login(cfg.discordToken);
        loggedIn = true;
      } catch (e) {
        if (!lifecycle.isShuttingDown()) log(`Discord login failed: ${errText(e)}`);
        await shutdown(1);
        return handleEarlyExit();
      }
    } else {
      log(`Discord login failed: ${errText(err)}`);
      await shutdown(1);
      return handleEarlyExit();
    }
  }

  if (lifecycle.isShuttingDown() || !loggedIn) {
    await shutdown(0);
    return handleEarlyExit();
  }

  // Start ticker only after discord.login succeeds.
  ticker = setInterval(tick, deps.tickMs ?? TICK_MS);
  (deps.notify ?? (s => sdNotify(s, { env })))('READY=1');
  watchdog = deps.startWatchdog
    ? deps.startWatchdog(() => !lifecycle.isShuttingDown())
    : startWatchdog({ env, onTick: () => !lifecycle.isShuttingDown() });

  return {
    shutdown,
    tick,
    guilds,
    client: () => discord,
    isShuttingDown: lifecycle.isShuttingDown,
  };
}

if (import.meta.main) {
  void runBot();
}
