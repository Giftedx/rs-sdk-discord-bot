// The Discord bot. It serves one guild, or several from GUILDS_FILE. Each guild has its own job
// runner, store and queue (src/bot/guild.ts) and a game link (src/gamelink/link.ts). Without
// GAMELINK_SOCKET the game parts run in this process: one browser, one card tab. With it, they run
// in the gamelink process (src/gamelink/main.ts) and this process holds no game password.
// Start: bun src/bot/main.ts (docs/running-the-bot.md).
import Anthropic from '@anthropic-ai/sdk';
import { DiscordjsErrorCodes, Events, MessageFlags, SlashCommandBuilder, type Client, type ClientUser, type Interaction, type Message } from 'discord.js';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statfsSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { ACCOUNT_LIMIT_SUMMARY } from '../agent/api-errors';
import { createKnowledgePack, waitKnowledgeReady } from '../agent/knowledge';
import { prepareJobCgroup, type JobCgroup } from '../box/cgroup';
import { createLockoutCoordinator, probeBoxUser, type LockoutCoordinator } from '../box/job-runner';
import { reactionInput } from '../discord/adapters';
import { GameArt } from '../discord/game-art';
import { missingPermissions, type ChannelWithPermissions } from '../discord/permissions';
import { isThumbsUp } from '../discord/queue-votes';
import { connectGameLink, GameLinkError, gamelinkWaitReason } from '../gamelink/client';
import { openLocalGameLink, readTokenFile, type GameLink, type GuildLink } from '../gamelink/link';
import { openDb, type OrchestratorDb } from '../orchestrator/db';
import { createWakeCoordinator } from '../orchestrator/wakes';
import {
  createKeyedLock, createRateLimit, createSemaphore, createShutdownLifecycle, retryUntil,
} from '../shared/concurrency';
import { acquireLock, defaultLockDeps } from '../shared/pid-lock';
import { errText } from '../shared/runtime';
import type { GuildConfig } from '../shared/game-config';
import { DISCORD_MAX, escapeRe, sanitizeDiscordText } from '../shared/sanitize';
import { sdNotify, startWatchdog, type WatchdogHandle } from '../shared/sd-notify';
import { isUnambiguousStop, shouldFastSkipAmbient, type ChannelLine } from './addressee';
import { createDiscordClient } from './client-options';
import { startDiscordArt } from './discord-art';
import { boxLockKey, loadBotConfig, unknownSettings, type BotConfig } from './config';
import { watchModelCalls } from './model-watch';
import { isPermanentDiscordError, startGuild, type Guild } from './guild';
import { isResting } from './idle-logout';
import { ADMIT_TEXT, isCancelEmoji, isPromoteEmoji, MAX_INSTRUCTION_CHARS, type RoleCheckMember } from './router';

const ROOT = resolve(dirname(import.meta.path), '..', '..');
const TICK_MS = 5_000;
const HEALTH_POLL_MS = 60_000;
const ALERT_COOLDOWN_MS = 30 * 60_000;
const ACCOUNT_LIMIT_ALERT_KEY = 'api-account-limit';
const API_KEY_ALERT_KEY = 'api-key';
// A health alert carries the start time of its poll, and polls start at least HEALTH_POLL_MS apart,
// so a failed health alert is retried at the very next poll however long the /health calls before
// it took, in split mode with several sockets too. Alerts raised by the tick are retried about once
// a minute, so the tick still cannot hammer Discord.
const ALERT_RETRY_MS = HEALTH_POLL_MS - TICK_MS;
const DISCONNECT_ALERT_MS = 5 * 60_000;
const DISK_POLL_MS = 60_000;
const DISK_LOW_MB = 300;
// The notice clears this much higher, so that a disk at the limit does not alert again and again.
const DISK_CLEAR_MB = 400;
const SHM_ALERT_RATIO = 0.8;
const PSS_SPIKE_MB = 2_048;
const SNAPSHOT_KEEP_MS = 7 * 24 * 3_600_000;
const EVENT_KEEP_MS = 14 * 24 * 3_600_000;
const SHUTDOWN_CAP_MS = 28_000;
const LOGIN_DELAY_MS = 5_000;
const LOGIN_DELAY_MAX_MS = 60_000;
// Longer than the 4 REST requests of 15 s that discord.js makes before it reports no answer.
const LOGIN_TRY_MS = 90_000;
// Twice as long as one login try with the delay after it.
const LOGIN_EXTEND_MS = 2 * (LOGIN_TRY_MS + LOGIN_DELAY_MAX_MS);
const HISTORY_LINES = 8;
const HISTORY_SEED_RETRY_MS = 30_000;

const errDetail = (err: unknown) => (err instanceof Error ? err.stack ?? err.message : String(err));

/** Reads and removes the flag file of the revision check. Null when there is no flag. */
export function takeRevisionFlag(path: string, fs: { read(p: string): string; remove(p: string): void }): string | null {
  let text: string;
  try { text = fs.read(path); } catch { return null; }
  try { fs.remove(path); } catch { /* the next tick tries again; the line is the same */ }
  return text.trim().split('\n')[0]!.slice(0, 300);
}

/** True when the message mentions the bot user or the bot's managed role. */
export function mentionsBot(userIds: Iterable<string>, roleIds: Iterable<string>, botId: string, botRoleId: string | null): boolean {
  for (const id of userIds) if (id === botId) return true;
  if (botRoleId !== null) for (const id of roleIds) if (id === botRoleId) return true;
  return false;
}

/** Strips mentions of the bot (or all mentions when no botIds are given). */
export function stripMentions(content: string, botIds?: readonly (string | null | undefined)[]): string {
  if (!botIds) return content.replace(/<@[!&]?\d+>/g, '').trim();
  const ids = botIds.filter((id): id is string => typeof id === 'string' && /^\d+$/.test(id));
  if (ids.length === 0) return content.trim();
  const re = new RegExp(`<@[!&]?(?:${ids.map(escapeRe).join('|')})>`, 'g');
  return content.replace(re, '').trim();
}

/**
 * Discord sends mentions and custom emoji as ids. People, the AI and the cards need the names.
 * A user picks the own name, so it can hold an order for the AI. The name becomes one word of plain letters.
 */
export function readableMentions(content: string, nameOf: (id: string) => string | undefined): string {
  return content
    .replace(/<@!?(\d+)>/g, (raw, id: string) => { const name = nameOf(id)?.normalize('NFKC').replace(/[^\p{L}\p{M}\p{N}_-]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 32).toWellFormed(); return name ? `@${name}` : raw; })
    .replace(/<a?(:\w{2,32}:)\d+>/g, '$1');
}

/** The name of a user in the server of a message, from what Discord sent with it. */
const mentionName = (m: { mentions?: Message['mentions'] }) => (id: string): string | undefined =>
  m.mentions?.members?.get(id)?.displayName ?? m.mentions?.users.get(id)?.displayName;

export interface BufferedChannelMessage<TMember = unknown> {
  id: string;
  author: string;
  isBot: boolean;
  otherBot: boolean;
  member: TMember;
  text: string;
}

/**
 * Per-channel in-memory ring buffer for recent Discord lines.
 * Seeded once from Discord REST on first miss so normal messages require no messages.fetch().
 */
export function createChannelHistoryBuffer<TMember = unknown>(limit = 8, maxRetained = 24) {
  const channels = new Map<string, { seeded: boolean; lines: BufferedChannelMessage<TMember>[] }>();
  const ensure = (channelId: string) => {
    let entry = channels.get(channelId);
    if (!entry) {
      entry = { seeded: false, lines: [] };
      channels.set(channelId, entry);
    }
    return entry;
  };
  const trim = (lines: BufferedChannelMessage<TMember>[]) => {
    if (lines.length > maxRetained) lines.splice(0, lines.length - maxRetained);
  };
  return {
    isBotMessage: (channelId: string, id: string) =>
      channels.get(channelId)?.lines.some(m => m.id === id && m.isBot) ?? false,
    isSeeded: (channelId: string) => channels.get(channelId)?.seeded === true,
    push(channelId: string, msg: BufferedChannelMessage<TMember>): void {
      const entry = ensure(channelId);
      const idx = entry.lines.findIndex(m => m.id === msg.id);
      if (idx >= 0) entry.lines[idx] = msg;
      else entry.lines.push(msg);
      trim(entry.lines);
    },
    update(channelId: string, id: string, text: string): void {
      const entry = channels.get(channelId);
      if (!entry) return;
      const found = entry.lines.find(m => m.id === id);
      if (found) found.text = text;
    },
    remove(channelId: string, id: string): void {
      const entry = channels.get(channelId);
      if (!entry) return;
      const idx = entry.lines.findIndex(m => m.id === id);
      if (idx >= 0) entry.lines.splice(idx, 1);
    },
    seed(channelId: string, initialOldestFirst: BufferedChannelMessage<TMember>[]): void {
      const entry = ensure(channelId);
      const byId = new Map<string, BufferedChannelMessage<TMember>>();
      for (const m of initialOldestFirst) byId.set(m.id, m);
      for (const m of entry.lines) byId.set(m.id, m);
      entry.lines = [...byId.values()];
      trim(entry.lines);
      entry.seeded = true;
    },
    getBefore(channelId: string, beforeId: string, allowedMember: (m: TMember) => boolean): ChannelLine[] {
      const entry = channels.get(channelId);
      if (!entry) return [];
      const out: ChannelLine[] = [];
      for (const m of entry.lines) {
        if (m.id === beforeId) break;
        if (m.otherBot) continue;
        if (!m.isBot && !allowedMember(m.member)) continue;
        out.push({ ...(m.isBot ? { id: m.id } : {}), author: m.author, isBot: m.isBot, text: m.text });
      }
      return out.slice(-limit);
    },
  };
}

export const SLASH_COMMANDS = [
  new SlashCommandBuilder().setName('status').setDescription('See what the character does now, the last request and what waits'),
  new SlashCommandBuilder()
    .setName('queue')
    .setDescription('Show the waiting queue or add a request for the character')
    .addStringOption(o => o.setName('request').setDescription('What you want the character to do').setRequired(false).setMaxLength(MAX_INSTRUCTION_CHARS)),
  new SlashCommandBuilder().setName('stop').setDescription('Stop what the character is currently doing'),
  new SlashCommandBuilder()
    .setName('story')
    .setDescription('Show our story: the latest feats and the players who made them')
    .addBooleanOption(o => o.setName('forget_me').setDescription('True to take your name out of the story').setRequired(false)),
  new SlashCommandBuilder()
    .setName('goal')
    .setDescription('Show the goal, its progress and the autopilot')
    .addBooleanOption(o => o.setName('clear').setDescription('True to clear the goal and stop the autopilot').setRequired(false)),
  new SlashCommandBuilder()
    .setName('pause')
    .setDescription('Pause or resume the bot (operators only)')
    .addBooleanOption(o => o.setName('paused').setDescription('True to pause, false to resume').setRequired(false)),
  new SlashCommandBuilder()
    .setName('cancel')
    .setDescription('Cancel a waiting request (defaults to your latest if id is omitted)')
    .addIntegerOption(o => o.setName('id').setDescription('Waiting request ID (optional)').setRequired(false)),
  new SlashCommandBuilder().setName('help').setDescription('How to play: what to say, what a result means and eight examples'),
].map(c => c.toJSON());

export interface BotMainDeps {
  env?: Record<string, string | undefined>;
  root?: string;
  loadConfig?: (env: Record<string, string | undefined>, rootDir: string) => BotConfig;
  readTokenFile?: (path: string) => string;
  // Takes DATA_DIR/bot.lock and returns its release; throws while another bot holds it.
  acquireLock?: (path: string) => () => void;
  openDb?: (path: string) => OrchestratorDb;
  prepareCgroup?: typeof prepareJobCgroup;
  connectGameLink?: typeof connectGameLink;
  openLocalGameLink?: typeof openLocalGameLink;
  createAnthropic?: () => Anthropic;
  createKnowledgePack?: typeof createKnowledgePack;
  readApiReference?: (rootDir: string) => string;
  createClient?: (content: boolean) => Client;
  startGuild?: typeof startGuild;
  probeBoxUser?: typeof probeBoxUser;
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
  healthPollMs?: number;
  shutdownCapMs?: number;
  gamelinkRetry?: { deadlineMs?: number; delayMs?: number };
  /** The wait between two tries of the Discord login. */
  loginSleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  loginTryMs?: number;
  revisionFs?: { read(p: string): string; remove(p: string): void };
  statfs?: (path: string) => { bavail: number; bsize: number };
  now?: () => number;
}

const TRANSIENT_NET_RE = /EAI_AGAIN|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT|socket hang up|fetch failed|WebSocket connection to|no connection to the gateway/i;

const isTimeoutError = (err: unknown) => ['AbortError', 'TimeoutError'].includes((err as Error | null)?.name ?? '');

/** True for a DNS or socket error, no answer in time, an HTTP 5xx or no connection to the gateway: it can go away by itself (not a bad token or a refused intent). */
export function isTransientNetworkError(err: unknown): boolean {
  const { code, status } = (err ?? {}) as { code?: unknown; status?: unknown };
  return (typeof status === 'number' && status >= 500) || isTimeoutError(err)
    || (typeof code === 'string' && TRANSIENT_NET_RE.test(code)) || TRANSIENT_NET_RE.test(errText(err));
}

function loginFailure(err: unknown): string {
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status === 'number') return `HTTP ${status} ${errText(err)}`;
  return isTimeoutError(err) ? 'no answer in time' : errText(err);
}

/**
 * One login try that ends. When the gateway drops the connection or stays silent, discord.js itself
 * connects again for ever and reports nothing.
 */
function loginOnce(client: Client, token: string, limitMs: number, stop: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const end = AbortSignal.any([stop, AbortSignal.timeout(limitMs)]);
    end.addEventListener('abort', () => reject(end.reason), { once: true });
    client.once(Events.ShardError, reject);
    client.once(Events.ShardReconnecting, () => reject(new Error('no connection to the gateway')));
    client.login(token).then(() => resolve(), reject);
  });
}

/** A start problem that only the operator can solve: one log line with the next step, and exit code 2. */
class StartRefused extends Error {}

/** The next step for a database that does not open. Null for an error that nobody expects: its stack says more. */
function databaseAdvice(err: unknown): string | null {
  const backup = '(docs/deploy-server.md#restore-a-backup)';
  const code = String((err as { code?: unknown } | null)?.code);
  if (/is newer than this program/.test(errText(err))) return `Install the newer build again, or restore a backup from before the update ${backup}.`;
  if (/^SQLITE_(NOTADB|CORRUPT)/.test(code)) return `The file is damaged. Restore a backup ${backup}.`;
  if (/^SQLITE_(CANTOPEN|READONLY|PERM|IOERR|FULL)/.test(code)) return 'Check the owner of the file and the free space on its disk.';
  if (/^SQLITE_BUSY/.test(code)) return 'Another program uses the file, for example sqlite3. Close it, then start the bot again.';
  return null;
}

function collectStraySplitPasswords(
  cfg: BotConfig,
  env: Record<string, string | undefined>,
  root: string,
): { names: string[]; values: string[] } {
  if (!cfg.gamelink) return { names: [], values: [] };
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
}

/** True when a guild's channel cannot be used until someone changes the channel, the bot's access
 *  or GUILDS_FILE: a channel that is not a text channel, or a permanent Discord API error. */
function isPermanentAttachFailure(why: string, err?: unknown): boolean {
  return why === 'channel is not a text channel' || isPermanentDiscordError(err);
}

function initJobCgroup(
  cfg: BotConfig,
  prepareCgroup: typeof prepareJobCgroup,
  log: (line: string) => void,
): JobCgroup | null {
  const cg = prepareCgroup();
  if (!cg.ok) {
    log(`job limits are off: ${cg.reason}`);
    return null;
  }
  const cgroup = cg.value;
  const lim = cfg.jobLimits;
  const base = cgroup.setLimits({ memoryBytes: lim.memoryBytes, pids: lim.pids });
  if (!base.ok) log(`job limits not set: ${base.reason}`);
  const cpu = cgroup.setLimits({ cpu: { quotaUs: lim.cpuPercent * 1_000, periodUs: 100_000 } });
  if (!cpu.ok) log(`job CPU limit not set: ${cpu.reason}`);
  log(`job cgroup ${cgroup.path}: memory ${lim.memoryBytes / 1_048_576} MB, ${lim.pids} processes, ${cpu.ok ? `${lim.cpuPercent}% CPU` : 'no CPU limit'} for all jobs together`);
  return cgroup;
}

async function registerGuildSlashCommands(
  c: Client<true>,
  guilds: readonly Guild[],
  cfg: BotConfig,
  env: Record<string, string | undefined>,
  log: (line: string) => void,
): Promise<void> {
  if (cfg.registerSlashCommands === false || env.DISCORD_REGISTER_SLASH_COMMANDS === '0') return;
  const registeredGuildIds = new Set<string>();
  for (const g of guilds) {
    const ch = c.channels?.cache?.get(g.channelId) as { guild?: { id: string; commands?: { set(cmds: unknown[]): Promise<unknown> } } } | undefined;
    const dGuild = ch?.guild;
    if (dGuild && !registeredGuildIds.has(dGuild.id) && typeof dGuild.commands?.set === 'function') {
      registeredGuildIds.add(dGuild.id);
      await dGuild.commands.set(SLASH_COMMANDS).catch(err => log(`slash command registration failed: ${errText(err)}`));
    }
  }
  if (registeredGuildIds.size === 0 && c.guilds?.cache) {
    for (const dGuild of c.guilds.cache.values()) {
      if (!registeredGuildIds.has(dGuild.id) && typeof (dGuild as { commands?: { set(cmds: unknown[]): Promise<unknown> } }).commands?.set === 'function') {
        registeredGuildIds.add(dGuild.id);
        await (dGuild as { commands: { set(cmds: unknown[]): Promise<unknown> } }).commands.set(SLASH_COMMANDS)
          .catch(err => log(`slash command registration failed: ${errText(err)}`));
      }
    }
  }
}

// `configured` holds every guild of the configuration, detached ones included: only a guild that is
// no longer configured (removed from GUILDS_FILE or renamed) loses its queue, and its rows after 90 days.
function pruneOldDbData(db: OrchestratorDb, now: number, configured: readonly string[], log: (line: string) => void): void {
  const before90d = now - 90 * 24 * 3_600_000;
  // Its own try: a failed sweep must not skip the retention prunes and maintenance below for the hour.
  try {
    const orphans = db.pruneOrphanGuilds(configured, before90d);
    if (orphans.stopped > 0) log(`stopped ${orphans.stopped} instruction(s) of guilds that are no longer configured`);
    if (orphans.purged.length > 0) log(`deleted the data of guilds that are no longer configured: ${orphans.purged.join(', ')}`);
  } catch (err) {
    log(`prune of guilds that are no longer configured failed: ${errText(err)}`);
  }
  try {
    const n = db.pruneSnapshots(now - SNAPSHOT_KEEP_MS);
    if (n > 0) log(`pruned ${n} old snapshot(s)`);
    const e = db.pruneEvents(now - EVENT_KEEP_MS);
    if (e > 0) log(`pruned ${e} old event(s)`);
    const ins = db.pruneOldInstructions(before90d);
    if (ins > 0) log(`pruned ${ins} old instruction(s)`);
    const sp = db.pruneOldSpend(before90d);
    if (sp > 0) log(`pruned ${sp} old spend row(s)`);
    const led = db.pruneItemLedger(before90d);
    if (led > 0) log(`pruned ${led} item ledger row(s)`);
    db.maintenance();
    Bun.gc(false);
  } catch (err) {
    log(`prune failed: ${errText(err)}`);
  }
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
  const notifySystemd = deps.notify ?? ((state: string) => sdNotify(state, { env }));
  const refuseStart = (): BotMainHandle => {
    exit(2);
    return { shutdown: async () => {}, tick: () => {}, guilds: [], client: () => null as unknown as Client, isShuttingDown: () => true };
  };

  let cfg: BotConfig;
  try {
    cfg = (deps.loadConfig ?? loadBotConfig)(env, root);
  } catch (err) {
    writeErr(`configuration error: ${errText(err)}`);
    return refuseStart();
  }

  let gamelinkToken = '';
  if (cfg.gamelink) {
    try {
      gamelinkToken = (deps.readTokenFile ?? readTokenFile)(cfg.gamelink.tokenFile);
    } catch (err) {
      writeErr(`configuration error: ${errText(err)}`);
      return refuseStart();
    }
  }

  const straySplitPasswords = collectStraySplitPasswords(cfg, env, root);

  const baseSecrets = [
    ...cfg.guilds.map(g => g.game.account.password), ...straySplitPasswords.values, cfg.discordToken, gamelinkToken,
    env.ANTHROPIC_API_KEY ?? '', env.ANTHROPIC_AUTH_TOKEN ?? '',
  ].filter(s => s.length >= 4);
  const accounts = cfg.guilds.map(g => g.game.account.name);

  let link: GameLink | null = null;
  const allSecrets = (): string[] => {
    const tokens = link ? [...link.guilds.values()].map(g => g.bootToken).filter(b => b.length >= 4) : [];
    return tokens.length > 0 ? [...baseSecrets, ...tokens] : baseSecrets;
  };
  const log = (line: string) => {
    writeErr(sanitizeDiscordText(`[bot ${new Date(nowFn()).toISOString()}] ${line}`, allSecrets, accounts, '<account>', undefined, true));
  };

  // One bot per DATA_DIR: a second one would requeue the running instruction of the first in
  // recoverAfterRestart() and drive the same account. Take the lock before opening the database.
  let releaseLock: () => void;
  try {
    mkdirSync(cfg.dataDir, { recursive: true });
    releaseLock = (deps.acquireLock ?? (p => acquireLock(p, defaultLockDeps({}, 'bot'), 'bot')))(join(cfg.dataDir, 'bot.lock'));
  } catch (err) {
    log(`start refused: ${errText(err)}`);
    return refuseStart();
  }
  const dbPath = join(cfg.dataDir, 'bot.sqlite');
  const REVISION_FLAG = join(cfg.dataDir, 'revision-changed');
  let db: OrchestratorDb;
  let recovered: number;
  try {
    db = (deps.openDb ?? openDb)(dbPath);
    for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) { try { chmodSync(p, 0o600); } catch { /* not created yet */ } }
    recovered = db.recoverAfterRestart();
  } catch (err) {
    releaseLock();
    const advice = databaseAdvice(err);
    if (!advice) throw err;
    log(`start refused: cannot open the database ${dbPath}: ${errText(err).replace(/\.?$/, '.')} ${advice}`);
    return refuseStart();
  }
  if (recovered > 0) log(`${recovered} instruction(s) that ran at the last stop wait in the queue again`);

  const cgroup = initJobCgroup(cfg, deps.prepareCgroup ?? prepareJobCgroup, log);

  const guilds: Guild[] = [];
  const guildByName = new Map<string, Guild>();
  const byChannel = new Map<string, Guild>();
  const detachedStops: Promise<void>[] = [];
  const detachedNames = new Set<string>();
  const gamelinkLinks: { socketPath: string; link: GameLink; counterGuild: string }[] = [];
  const healthSummaryByGuild = new Map<string, string>();
  const historyBuffer = createChannelHistoryBuffer<RoleCheckMember>(HISTORY_LINES);
  const inflightSeeds = new Map<string, Promise<void>>();
  const seedRetryAfter = new Map<string, number>();
  // The replies to an unreadable or empty mention spend no model call: bound them like the router's
  // refusals, one per user every 30 s and 10 a minute per guild. Past the bound the bot stays silent.
  const refusalUserLimit = createRateLimit(1, 30_000, nowFn);
  const refusalGuildLimit = createRateLimit(10, 60_000, nowFn);
  const mayRefuse = (guildName: string, userId: string) => refusalUserLimit(`${guildName}:${userId}`) && refusalGuildLimit(guildName);
  const reactionLimiters = new Map<string, ReturnType<typeof createRateLimit>>();
  const reactionLimiterFor = (guildName: string) => {
    let limiter = reactionLimiters.get(guildName);
    if (!limiter) {
      limiter = createRateLimit(5, 10_000, nowFn, 512);
      reactionLimiters.set(guildName, limiter);
    }
    return limiter;
  };
  let ticker: ReturnType<typeof setInterval> | null = null;
  let watchdog: WatchdogHandle | null = null;
  let unregister = () => {};

  const makeClient = deps.createClient ?? createDiscordClient;
  let discord = makeClient(cfg.readAll);
  const art = new GameArt();
  let tickArt: ReturnType<typeof startDiscordArt> | undefined;

  const lifecycle = createShutdownLifecycle({
    capMs: deps.shutdownCapMs ?? SHUTDOWN_CAP_MS,
    onCap: async () => {
      try { cgroup?.killAll(); } catch { /* no cgroup */ }
      await link?.forceClose?.().catch(() => {});
      releaseLock();
    },
    onShutdown: () => log('shutting down'),
    cleanup: async () => {
      unregister();
      watchdog?.stop();
      watchdog = null;
      if (ticker) clearInterval(ticker);
      ticker = null;
      await Promise.all([
        ...guilds.map(g => g.stop().catch(err => log(`[${g.name}] stop failed: ${errText(err)}`))),
        ...detachedStops,
      ]);
      if (cgroup) {
        const k = cgroup.killAll();
        if (!k.ok) log(`job cgroup not emptied: ${k.reason}`);
      }
      await discord.destroy().catch(() => {});
      await link?.close().catch(() => {});
      try { db.close(); } catch { /* already closed */ }
      releaseLock();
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

  // S3: Coalesce SSE status/state events into immediate poller ticks without re-entrancy.
  const pendingSseTicks = new Set<string>();
  let sseScheduled = false;
  const scheduleSseTick = (guildName: string, kind: string) => {
    if (lifecycle.isShuttingDown()) return;
    if (kind !== 'status' && kind !== 'state') return;
    if (!guildByName.has(guildName)) return;
    pendingSseTicks.add(guildName);
    if (sseScheduled) return;
    sseScheduled = true;
    queueMicrotask(() => {
      sseScheduled = false;
      if (lifecycle.isShuttingDown()) return;
      const names = [...pendingSseTicks];
      pendingSseTicks.clear();
      for (const name of names) {
        tickArt?.(nowFn(), name);
        try { guildByName.get(name)?.tick(); } catch (err) { logFailure(`[${name}] SSE tick failed`, err); }
      }
    });
  };

  // E4: Deduplicated health & disconnect monitoring alerts to ALERT_CHANNEL_ID or main channel.
  const alertSentAt = new Map<string, number>();
  const disconnectedSince = new Map<string, number>();
  const healthCounters = new Map<string, { value: number; time: number }>();
  const prevPssBySocket = new Map<string, number>();
  const healthSamples = new Map<string, { loggedAt: number; peakMs: number }>();
  type NoticeChannel = ChannelWithPermissions & { isThread?(): boolean; send(opts: { content: string; allowedMentions: { parse: [] } }): Promise<unknown> };
  const noticeChannels = new Map<string, Promise<NoticeChannel>>();
  let lastHealthPollAt = 0;
  let healthPollInFlight = false;
  const healthIgnoredGuilds = new Set<string>();

  type AlertAttempt = { result: Promise<boolean> };
  const alertInFlight = new Map<string, AlertAttempt>();
  const alertFailedAt = new Map<string, number>();
  // A recovered condition clears its key, so that the next occurrence alerts at once.
  const clearNotice = (key: string) => {
    alertSentAt.delete(key);
    alertInFlight.delete(key);
    alertFailedAt.delete(key);
  };
  // A failed fetch is not kept, so the next alert tries again.
  const noticeChannel = (id: string): Promise<NoticeChannel> => {
    const known = noticeChannels.get(id);
    if (known) return known;
    const found = (async () => {
      const ch = (discord.channels?.cache?.get(id) ?? await discord.channels?.fetch?.(id)) as unknown as Partial<NoticeChannel> | null | undefined;
      if (typeof ch?.send !== 'function') throw new Error('no channel for messages has this ID');
      return ch as NoticeChannel;
    })();
    noticeChannels.set(id, found);
    found.catch(() => noticeChannels.delete(id));
    return found;
  };
  const postNotice = async (attempt: AlertAttempt, key: string, content: string, targetId: string, at: number, guildChannelId?: string): Promise<boolean> => {
    const send = async (id: string) => { await (await noticeChannel(id)).send({ content, allowedMentions: { parse: [] } }); };
    try {
      await send(targetId).catch(async err => {
        // Only when Discord refuses the channel for good, and only for an alert that goes to the guild
        // channel without ALERT_CHANNEL_ID too: an outage must not show players the operator's alerts.
        if (!guildChannelId || guildChannelId === targetId || !isPermanentDiscordError(err)) throw err;
        log(`alert ${key} goes to the guild channel, because ALERT_CHANNEL_ID cannot be used: ${errText(err)}`);
        await send(guildChannelId);
      });
      if (alertInFlight.get(key) === attempt) {
        alertSentAt.set(key, at);
        alertFailedAt.delete(key);
      }
      return true;
    } catch (err) {
      log(`alert not posted to Discord (${key}): ${errText(err)}`);
      if (alertInFlight.get(key) === attempt) alertFailedAt.set(key, at);
      return false;
    } finally {
      if (alertInFlight.get(key) === attempt) alertInFlight.delete(key);
    }
  };
  // The cooldown starts only once Discord took the post (or when there is no channel to post to).
  // A failed post is tried again after ALERT_RETRY_MS. Resolves false when the alert was due but
  // not delivered; a call while the same alert is being posted shares that outcome. `at` is the
  // time the alert is stamped with (the cooldown, the retry window and the sent and failed times);
  // the health poll passes its start time, every other caller the current time.
  const sendNotice = (key: string, text: string, guildChannelId?: string, at?: number): Promise<boolean> => {
    const pending = alertInFlight.get(key);
    if (pending) return pending.result;
    const now = at ?? nowFn();
    const prev = alertSentAt.get(key);
    if (prev !== undefined && now - prev < ALERT_COOLDOWN_MS) return Promise.resolve(true);
    const failedAt = alertFailedAt.get(key);
    if (failedAt !== undefined && now - failedAt < ALERT_RETRY_MS) return Promise.resolve(false);
    const noticePrefix = '⚠️ ';
    const safe = sanitizeDiscordText(text, allSecrets, accounts, '<account>', DISCORD_MAX - noticePrefix.length, true);
    log(`ALERT ${safe}`);
    const targetId = cfg.alertChannelId ?? guildChannelId;
    if (!targetId) {
      alertSentAt.set(key, now);
      return Promise.resolve(true);
    }
    const attempt = {} as AlertAttempt;
    alertInFlight.set(key, attempt);
    attempt.result = postNotice(attempt, key, `${noticePrefix}${safe}`, targetId, now, guildChannelId);
    return attempt.result;
  };
  // Without this line at the start, nobody would know that the alerts get lost.
  const checkAlertChannel = async (id: string, bot: ClientUser): Promise<void> => {
    let problem = '';
    try {
      const channel = await noticeChannel(id);
      // A thread has the permissions of its channel, but a post in it needs another one.
      const needed = ['ViewChannel', channel.isThread?.() ? 'SendMessagesInThreads' : 'SendMessages'];
      problem = missingPermissions(channel, bot).filter(p => needed.includes(p.flag)).map(p => `no ${p.name}`).join(', ');
    } catch (err) {
      problem = errText(err);
    }
    if (problem) log(`ALERT the bot cannot post in the channel of ALERT_CHANNEL_ID (${problem}). Check the ID, and let the bot view that channel and send messages there.`);
  };

  // Problems of the setup that the start finds. The tick posts them, and tries again until the
  // operator has them.
  const setupNotices = new Map<string, string>();

  // With a box user that cannot run a job, a request fails only after the model calls are paid.
  const checkBoxUsers = async (): Promise<void> => {
    const broken: GuildConfig[] = [];
    const byBox = Map.groupBy(cfg.guilds.filter(g => g.boxUser), g => boxLockKey(cfg.boxdSocket, g));
    await Promise.all([...byBox].map(async ([key, sharing]) => {
      const boxUser = sharing[0]!.boxUser!;
      const reason = await (deps.probeBoxUser ?? probeBoxUser)({
        rootDir: root, boxUser, bunPath: cfg.boxBunPath, boxdSocket: cfg.boxdSocket ?? undefined, inCgroup: cgroup !== null,
      });
      if (reason === null) return;
      broken.push(...sharing);
      const guide = `docs/deploy-server.md#${cfg.boxdSocket ? 'optional-socket-activated-rs-boxd' : 'the-box-user'}`;
      setupNotices.set(key, `[${sharing.map(g => g.name).join(', ')}] No job can run as BOX_USER ${boxUser} (${reason}). Check the steps of ${guide}, then restart the bot.`);
    }));
    if (broken.length === cfg.guilds.length) throw new StartRefused([...setupNotices.values()].join(' '));
  };

  // On a full disk the database saves nothing: no request ends, and no new one is taken.
  let diskFull = false;
  const reportDisk = (full: boolean) => {
    let freeMb: number | null = null;
    try {
      const { bavail, bsize } = (deps.statfs ?? statfsSync)(cfg.dataDir);
      freeMb = Math.floor((bavail * bsize) / 1_048_576);
    } catch { /* unknown is not low */ }
    if (full || (freeMb !== null && freeMb < DISK_LOW_MB)) {
      const free = `${freeMb ?? '?'} MB free in ${cfg.dataDir}`;
      void sendNotice('disk', full
        ? `The disk was full when the bot saved its data. Now ${free}. Requests fail while there is no room.`
        : `The disk is nearly full: ${free}. Make room, or requests will start to fail.`);
    } else if (freeMb !== null && freeMb >= DISK_CLEAR_MB) clearNotice('disk');
  };
  const logFailure = (what: string, err: unknown) => {
    log(`${what}: ${errText(err)}`);
    if ((err as { code?: unknown } | null)?.code !== 'SQLITE_FULL') return;
    diskFull = true;
    reportDisk(true);
  };

  // Stops a guild whose channel the bot cannot use and removes it from routing, ticks and slash
  // command registration. The other guilds keep serving; the operator gets an alert.
  const detachGuild = async (g: Guild, why: string): Promise<void> => {
    detachedNames.add(g.name);
    const i = guilds.indexOf(g);
    if (i >= 0) guilds.splice(i, 1);
    guildByName.delete(g.name);
    if (byChannel.get(g.channelId) === g) byChannel.delete(g.channelId);
    void sendNotice(
      `detach:${g.name}`,
      `[${g.name}] ${why}: this guild is detached and takes no requests; the other guilds keep running. Fix the channel or remove the guild from GUILDS_FILE, then restart the bot.`,
    );
    const stopped = g.stop().catch(err => log(`[${g.name}] stop failed: ${errText(err)}`));
    detachedStops.push(stopped);
    await stopped;
  };

  let readAll = cfg.readAll;
  let resolveReady!: () => void;
  let rejectReady!: (err: unknown) => void;
  const readyAttachedPromise = new Promise<void>((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });
  readyAttachedPromise.catch(() => {});

  // Returns a function that marks the Discord session of this client as established (login()
  // resolved). Before that, a shard that closes for good is the login's to report: login() rejects,
  // and a 4014 there falls back to mentions only.
  function attachHandlers(client: Client): () => void {
    let sessionEstablished = false;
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
      const target = message.reference?.messageId;
      let direct = mentioned || repliedId === botId || (!!target && (historyBuffer.isBotMessage(message.channelId, target) || db.isReceipt(g.name, target)));
      if (!readAll && !direct) return;

      if (message.content === '' && message.attachments.size === 0) {
        if (direct && mayRefuse(g.name, message.author.id)) {
          await message.reply({
            content: `I cannot read that message. Mention me as a user: type @${client.user.username} and pick the entry with my picture, not the role.`,
            allowedMentions: { parse: [], repliedUser: false },
          }).catch(() => {});
        }
        return;
      }

      const stripped = stripMentions(message.content, [botId, botRoleId]);
      if (stripped === '') {
        if (direct && mayRefuse(g.name, message.author.id)) {
          await message.reply({ content: ADMIT_TEXT.empty, allowedMentions: { parse: [], repliedUser: false } }).catch(() => {});
        }
        return;
      }

      // "cancel" under the message of an own request is for the bot, although a person wrote that message.
      if (!direct && target && isUnambiguousStop(stripped)) direct = db.rowByMessage(g.name, target)?.userId === message.author.id;

      // O5: Fast-skip non-direct messages replying to/mentioning others (including @everyone), or pure URL/emoji chatter.
      if (!direct) {
        const hasOtherMentions = Boolean(message.mentions.everyone) || message.mentions.users.size > 0 || message.mentions.roles.size > 0;
        const isReplyToOther = (repliedId !== null && repliedId !== botId) || Boolean(message.reference?.messageId);
        if (shouldFastSkipAmbient(stripped, { hasOtherMentions, isReplyToOther })) return;
      }

      const loadHistory = async () => {
        if (!historyBuffer.isSeeded(message.channelId) && nowFn() >= (seedRetryAfter.get(message.channelId) ?? 0)) {
          let p = inflightSeeds.get(message.channelId);
          if (!p) {
            p = (async () => {
              let fetchErr: unknown = null;
              const before = await message.channel.messages.fetch({ limit: HISTORY_LINES * 2, before: message.id }).catch(err => {
                fetchErr = err;
                return null;
              });
              if (!before) {
                if (isPermanentDiscordError(fetchErr)) {
                  historyBuffer.seed(message.channelId, []);
                  seedRetryAfter.delete(message.channelId);
                } else {
                  seedRetryAfter.set(message.channelId, nowFn() + HISTORY_SEED_RETRY_MS);
                }
                return;
              }
              seedRetryAfter.delete(message.channelId);
              const raw = [...before.values()].reverse();
              const resolvedMembers = new Map<string, RoleCheckMember>();
              const membersMgr = message.guild?.members ?? ('guild' in message.channel ? message.channel.guild?.members : undefined);
              if (!g.allowed(null) && membersMgr && typeof membersMgr.fetch === 'function') {
                const missingIds = [...new Set(
                  raw
                    .filter(m => !m.author.bot && m.author.id !== botId && !m.member && Boolean(m.author.id))
                    .map(m => m.author.id),
                )];
                await Promise.all(
                  missingIds.map(async authorId => {
                    const member = authorId === message.author.id && message.member
                      ? (message.member as RoleCheckMember)
                      : ((await membersMgr.fetch({ user: authorId, cache: false }).catch(() => null)) as RoleCheckMember);
                    resolvedMembers.set(authorId, member ?? null);
                  }),
                );
              }
              const seeded = raw.map(m => {
                const resolved = (m.member ?? resolvedMembers.get(m.author.id) ?? null) as RoleCheckMember;
                const displayName = (resolved as { displayName?: string } | null)?.displayName;
                return {
                  id: m.id,
                  author: displayName ?? m.author.username,
                  isBot: m.author.id === botId,
                  otherBot: m.author.bot && m.author.id !== botId,
                  member: resolved,
                  text: m.content,
                };
              });
              historyBuffer.seed(message.channelId, seeded);
            })().finally(() => { inflightSeeds.delete(message.channelId); });
            inflightSeeds.set(message.channelId, p);
          }
          await p;
        }
        return historyBuffer.getBefore(message.channelId, message.id, m => g.allowed(m));
      };

      // The name people see and type for the bot in this server: its nickname, else its username.
      const botName = message.guild?.members.me?.displayName || client.user.username;
      await g.onMessage(message, readableMentions(stripped, mentionName(message)), direct, loadHistory, botName)
        .catch(err => logFailure(`[${g.name}] message failed`, err));
    });

    client.on(Events.MessageUpdate, (_oldMsg, newMsg) => {
      if (!byChannel.has(newMsg.channelId) || typeof newMsg.content !== 'string') return;
      historyBuffer.update(newMsg.channelId, newMsg.id, newMsg.content);
      if (newMsg.author?.bot || !client.user) return;
      const g = byChannel.get(newMsg.channelId)!;
      const botRoleId = newMsg.guild?.members.me?.roles.botRole?.id ?? null;
      void g.onMessageEdit(newMsg as Message, readableMentions(stripMentions(newMsg.content, [client.user.id, botRoleId]), mentionName(newMsg)))
        .catch(err => logFailure(`[${g.name}] message edit failed`, err));
    });

    client.on(Events.MessageDelete, msg => {
      const g = byChannel.get(msg.channelId);
      if (!g) return;
      historyBuffer.remove(msg.channelId, msg.id);
      g.onMessageDelete(msg.id);
    });

    client.on(Events.MessageBulkDelete, (msgs, ch) => {
      const g = byChannel.get(ch.id);
      if (!g) return;
      for (const id of msgs.keys()) {
        historyBuffer.remove(ch.id, id);
        g.onMessageDelete(id);
      }
    });

    client.on(Events.MessageReactionAdd, async (reaction, user) => {
      const g = byChannel.get(reaction.message.channelId);
      if (!g) return;
      const input = await reactionInput(reaction, user, {
        shouldCheckUser: (messageId, emoji) =>
          // A 🤖 goes to a message that was not queued: the router knows which messages it did not take.
          isPromoteEmoji(emoji)
          || ((isThumbsUp(emoji) || isCancelEmoji(emoji)) && db.waitingByMessage(g.name, messageId) !== null),
        allowUser: reactionLimiterFor(g.name),
      });
      if (input) await g.onReaction(input).catch(err => logFailure(`[${g.name}] reaction failed`, err));
    });

    client.on(Events.InteractionCreate, async (interaction: Interaction) => {
      const g = interaction.channelId ? byChannel.get(interaction.channelId) : undefined;
      if (!g) {
        if (!interaction.isRepliable()) return;
        // Discord offers the commands in every channel of the server, also in the threads of the bot.
        const homes = guilds.filter(h => (client.channels.cache.get(h.channelId) as { guild?: { id: string } } | undefined)?.guild?.id === interaction.guildId);
        const content = homes.length > 0 ? `I play in ${homes.map(h => `<#${h.channelId}>`).join(' and ')}. My commands and buttons work there.` : 'I do not play in this server right now.';
        await interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => {});
        return;
      }
      if (interaction.isButton()) {
        await g.onButton(interaction).catch(err => logFailure(`[${g.name}] button failed`, err));
      } else if (interaction.isModalSubmit?.()) {
        await g.onModal(interaction).catch(err => logFailure(`[${g.name}] answer failed`, err));
      } else if (interaction.isChatInputCommand()) {
        await g.onCommand?.(interaction).catch(err => logFailure(`[${g.name}] command failed`, err));
      }
    });

    client.once(Events.ClientReady, c => {
      sessionEstablished = true;
      log(`Discord ready as ${c.user.tag}${readAll ? ', reading every message of the channel' : ', answering mentions only'}`);
      if (cfg.alertChannelId) void checkAlertChannel(cfg.alertChannelId, c.user);
      const detaching: Promise<void>[] = [];
      // D-07: an attach failure exits so that systemd restarts the bot, except a permanent one in a
      // bot that still serves other guilds: that guild is stopped and detached, and the others stay.
      const onFatal = (g: Guild, why: string, err?: unknown) => {
        if (!guilds.includes(g)) return; // detached already
        if (guilds.length > 1 && isPermanentAttachFailure(why, err)) {
          detaching.push(detachGuild(g, why));
          return;
        }
        log(`[${g.name}] ${why}: exit so that systemd restarts the bot`);
        rejectReady(new Error(why));
        void shutdown(1);
      };
      void Promise.all(
        [...guilds].map(g =>
          g.attach(
            client,
            (why: string, err?: unknown) => onFatal(g, why, err),
            text => { setupNotices.set(`permissions:${g.name}`, `[${g.name}] ${text}`); },
          ).catch(err => {
            log(`[${g.name}] attach failed: ${errText(err)}`);
            onFatal(g, 'attach failed', err);
          }),
        ),
      ).then(async () => {
        await Promise.all(detaching);
        if (!lifecycle.isShuttingDown() && link) {
          try {
            tickArt = startDiscordArt(c, cfg, art, guilds, link, db, () => lifecycle.isShuttingDown(), log);
            tickArt(nowFn());
          } catch { log('Discord game art is unavailable. The bot will use text.'); }
        }
        await registerGuildSlashCommands(c, guilds, cfg, env, log);
        resolveReady();
      });
    });

    // discord.js emits ShardDisconnect only for a close it will not recover from (4004 authentication
    // failed, 4014 disallowed intents, ...) and then never reconnects. A bot without a gateway
    // cannot hear messages, the Stop button or /stop, so it exits and systemd restarts it.
    client.on(Events.ShardDisconnect, (event, id) => {
      if (!sessionEstablished) {
        log(`Discord shard ${id} disconnected (code ${event.code})`);
        return;
      }
      log(`Discord shard ${id} disconnected for good (code ${event.code}): exit so that systemd restarts the bot`);
      void shutdown(1);
    });
    client.on(Events.ShardError, (err, id) => {
      if (sessionEstablished) log(`Discord shard ${id} error: ${errText(err)}`);
    });
    const reconnecting = new Map<number, number>();
    client.on(Events.ShardReady, id => { reconnecting.delete(id); });
    client.on(Events.ShardReconnecting, id => {
      if (!sessionEstablished) return;
      if (!reconnecting.has(id)) reconnecting.set(id, nowFn());
      log(`Discord shard ${id} reconnecting`);
    });
    client.on(Events.ShardResume, (id, replayed) => {
      const start = reconnecting.get(id);
      reconnecting.delete(id);
      const elapsed = start === undefined ? '' : ` after ${Math.max(0, nowFn() - start)} ms`;
      log(`Discord shard ${id} resumed (${replayed} replayed)${elapsed}`);
    });
    client.on(Events.Error, err => log(`Discord error: ${errText(err)}`));
    return () => { sessionEstablished = true; };
  }

  try {
    log(`${cfg.guilds.length} guild(s), model ${cfg.model}, escalation ${cfg.escalationModel ?? 'off'}, effort ${cfg.effort}, monthly cap $${cfg.monthlyCapUsd.toFixed(2)}, jobs up to ${cfg.maxJobMin} min${cfg.notesReviewHourUtc !== null ? `, notes review ${cfg.notesReviewHourUtc}:00 UTC` : ''}`);
    const settingsList = join(root, '.env.example');
    if (existsSync(settingsList)) unknownSettings(env, readFileSync(settingsList, 'utf8')).forEach(log);
    await lifecycle.trackStartup((async () => {
      await checkBoxUsers();
      if (lifecycle.isShuttingDown() || lifecycle.startupSignal.aborted) return;
      if (cfg.gamelink) {
        if (straySplitPasswords.names.length > 0) {
          log(`WARNING: split mode, but ${straySplitPasswords.names.join(', ')} set in the environment of the bot. Do not load game passwords in the bot.`);
        }
        const gl = cfg.gamelink;
        const connectFn = deps.connectGameLink ?? connectGameLink;
        const bySocket = new Map<string, { name: string; account: string }[]>();
        for (const g of cfg.guilds) {
          const sock = g.gamelinkSocket ?? gl.socketPath;
          const list = bySocket.get(sock) ?? [];
          list.push({ name: g.name, account: g.game.account.name });
          bySocket.set(sock, list);
        }
        log(`game parts in the gamelink process at ${[...bySocket.keys()].join(', ')}`);

        const connectSocket = (socketPath: string, socketGuilds: { name: string; account: string }[]) =>
          retryUntil(() => connectFn({
            socketPath,
            token: gamelinkToken,
            log,
            guilds: socketGuilds,
            onEvent: scheduleSseTick,
            signal: lifecycle.startupSignal,
          }), {
            deadlineMs: deps.gamelinkRetry?.deadlineMs ?? 120_000,
            delayMs: deps.gamelinkRetry?.delayMs ?? 3_000,
            signal: lifecycle.startupSignal,
            shouldRetry: err => !lifecycle.startupSignal.aborted && (!(err instanceof GameLinkError) || /HTTP 5\d\d/.test(err.message)),
            onRetry: (err, n) => { if (n === 1 || n % 10 === 0) log(`gamelink is not ready yet (${gamelinkWaitReason(err, socketPath)}); waiting`); },
          });

        if (bySocket.size === 1) {
          const [socketPath, socketGuilds] = [...bySocket.entries()][0]!;
          link = await connectSocket(socketPath, socketGuilds);
          gamelinkLinks.push({ socketPath, link, counterGuild: socketGuilds[0]!.name });
        } else {
          const entries = [...bySocket.entries()];
          const opened: GameLink[] = [];
          try {
            const links = await Promise.all(entries.map(async ([sock, list]) => {
              const sub = await connectSocket(sock, list);
              opened.push(sub);
              return sub;
            }));
            const mergedGuilds = new Map<string, GuildLink>();
            for (let i = 0; i < entries.length; i++) {
              const sub = links[i]!;
              const [socketPath, socketGuilds] = entries[i]!;
              gamelinkLinks.push({ socketPath, link: sub, counterGuild: socketGuilds[0]!.name });
              for (const [k, v] of sub.guilds) mergedGuilds.set(k, v);
            }
            link = {
              guilds: mergedGuilds,
              async close() { await Promise.all(links.map(l => l.close())); },
              async forceClose() { await Promise.all(links.map(l => l.forceClose?.())); },
            };
          } catch (err) {
            await Promise.allSettled(opened.map(l => l.close()));
            throw err;
          }
        }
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
        link.subscribe?.(ev => scheduleSseTick(ev.guild, ev.type));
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
      const lockouts = new Map<string, LockoutCoordinator>();
      const lockoutFor = (g: GuildConfig): LockoutCoordinator => {
        const key = boxLockKey(cfg.boxdSocket, g);
        let coord = lockouts.get(key);
        if (!coord) {
          coord = createLockoutCoordinator();
          lockouts.set(key, coord);
        }
        return coord;
      };
      const apiKey = env.ANTHROPIC_API_KEY?.trim();
      const authToken = env.ANTHROPIC_AUTH_TOKEN?.trim();
      let keyProblem = `The Anthropic API refuses the key. Check ${authToken && !apiKey ? 'ANTHROPIC_AUTH_TOKEN' : 'ANTHROPIC_API_KEY'} and restart the bot.`;
      if (!deps.createAnthropic && !apiKey && !authToken) {
        log('warning: neither ANTHROPIC_API_KEY nor ANTHROPIC_AUTH_TOKEN is set; model calls will fail until configured');
        keyProblem = 'The bot has no key for the Anthropic API. Set ANTHROPIC_API_KEY and restart the bot.';
        setupNotices.set(API_KEY_ALERT_KEY, keyProblem);
      }
      // Each model that the API refuses, with the key of its notice. Only a success of the same model
      // ends the notice: with a wrong AI_MODEL, the small model still answers.
      const refusedModels = new Map<string, string>();
      const shared = {
        art,
        cfg,
        root,
        link: link!,
        // A provider spend or credit limit stops every sort and every instruction, so the operator gets
        // one alert (deduplicated like the others). The next successful call clears it.
        anthropic: watchModelCalls((deps.createAnthropic ?? (() => new Anthropic()))(), {
          onAccountLimit: () => {
            void sendNotice(ACCOUNT_LIMIT_ALERT_KEY, `${ACCOUNT_LIMIT_SUMMARY} Until then the bot cannot sort messages or run instructions.`);
          },
          onSetupError: (problem, model) => {
            const key = problem === 'key' ? API_KEY_ALERT_KEY : `api-model:${model}`;
            refusedModels.set(model, key);
            const settings = Object.entries({ AI_MODEL: cfg.model, SMALL_MODEL: cfg.smallModel, ESCALATION_MODEL: cfg.escalationModel });
            const holds = settings.filter(([, id]) => id === model).map(([name]) => name).join(' and ');
            void sendNotice(key, problem === 'key'
              ? keyProblem
              : `The Anthropic API does not know the model \`${model}\`. Check ${holds} and restart the bot.`);
          },
          onSuccess: model => {
            // This drops an alert that is still being posted too, so it cannot set a stale cooldown.
            clearNotice(ACCOUNT_LIMIT_ALERT_KEY);
            const key = refusedModels.get(model);
            refusedModels.delete(model);
            if (key && ![...refusedModels.values()].includes(key)) clearNotice(key);
          },
        }),
        db,
        cgroup,
        knowledge,
        apiReference,
        secrets: baseSecrets,
        accounts,
        log,
        wakes: createWakeCoordinator({ watchdogMs: cfg.watchdogMs, notesReviewHourUtc: cfg.notesReviewHourUtc }),
        withLock: createKeyedLock(),
        lockoutFor,
        cardSemaphore: createSemaphore(4),
        getHealthSummary: (guildName: string) => healthSummaryByGuild.get(guildName) ?? null,
      };
      const startFn = deps.startGuild ?? startGuild;
      for (const g of cfg.guilds) {
        if (lifecycle.isShuttingDown() || lifecycle.startupSignal.aborted) break;
        const started = await startFn(shared, g);
        guilds.push(started);
        guildByName.set(started.name, started);
        byChannel.set(started.channelId, started);
      }
      if (!cfg.boxUser && cfg.guilds.some(g => !g.boxUser)) {
        log('WARNING: BOT_ALLOW_UNSANDBOXED=1. Jobs run as the bot user and can read its secret files. Use this for local development only.');
      }
      if (lifecycle.isShuttingDown() || lifecycle.startupSignal.aborted) return;

      // A failed login can leave the client half-open, so each try after the first uses a new client.
      let clientUsed = false;
      const tryLogin = async () => {
        if (clientUsed) discord = makeClient(readAll);
        clientUsed = true;
        const client = discord;
        const markSessionEstablished = attachHandlers(client);
        // TimeoutStartSec=180 would end the wait for Discord, so each try asks systemd for more time.
        notifySystemd(`EXTEND_TIMEOUT_USEC=${LOGIN_EXTEND_MS * 1000}`);
        try {
          await loginOnce(client, cfg.discordToken, deps.loginTryMs ?? LOGIN_TRY_MS, lifecycle.startupSignal);
        } catch (err) {
          void client.destroy().catch(() => {});
          if ((err as { code?: unknown } | null)?.code !== DiscordjsErrorCodes.TokenInvalid) throw err;
          throw new StartRefused('Discord does not accept DISCORD_TOKEN. In the developer portal, make a new token (Bot > Reset Token), put it in the environment file of the bot and start the bot again.');
        }
        markSessionEstablished();
      };
      // An outage at start (29 Nov 2026: EAI_AGAIN for 2 min) must not stop the bot: 3 fast exits
      // use up StartLimitBurst and systemd then stops restarting it. So it tries until Discord is back.
      const loginDelay = (n: number) => Math.min(LOGIN_DELAY_MS * 2 ** (n - 1), LOGIN_DELAY_MAX_MS);
      const login = () => retryUntil(tryLogin, {
        deadlineMs: Infinity,
        delayMs: loginDelay,
        sleep: deps.loginSleep,
        signal: lifecycle.startupSignal,
        shouldRetry: isTransientNetworkError,
        onRetry: (err, n) => log(`Discord login failed (${loginFailure(err)}); try ${n + 1} in ${loginDelay(n) / 1000} s`),
      });
      try {
        await login();
      } catch (err) {
        if (lifecycle.isShuttingDown()) return;
        if (!readAll || !/disallowed intents/i.test(errText(err))) throw err;
        log('Discord refused the Message Content intent. Turn it on in the developer portal (Bot > Message Content Intent) so that I read every message. Until then I answer mentions only.');
        readAll = false;
        cfg.readAll = false;
        await login();
      }

      if (lifecycle.isShuttingDown() || lifecycle.startupSignal.aborted) return;
      await new Promise<void>((resolve, reject) => {
        if (lifecycle.startupSignal.aborted) { reject(new Error('aborted')); return; }
        const onAbort = () => reject(new Error('aborted'));
        lifecycle.startupSignal.addEventListener('abort', onAbort, { once: true });
        readyAttachedPromise.then(
          () => { lifecycle.startupSignal.removeEventListener('abort', onAbort); resolve(); },
          err => { lifecycle.startupSignal.removeEventListener('abort', onAbort); reject(err); },
        );
      });
    })());
  } catch (err) {
    const refused = err instanceof StartRefused;
    if (!lifecycle.isShuttingDown()) log(`start ${refused ? 'refused' : 'failed'}: ${errText(err)}`);
    await shutdown(refused ? 2 : 1);
    return handleEarlyExit();
  }

  if (lifecycle.isShuttingDown()) {
    await shutdown(0);
    return handleEarlyExit();
  }

  // `pollAt` is the start time of this poll. Every alert the poll raises is stamped with it, so the
  // /health latency of the sockets polled before cannot push a failed alert's retry past the next poll.
  const pollHealth = async (pollAt: number) => {
    if (healthPollInFlight || lifecycle.isShuttingDown() || gamelinkLinks.length === 0) return;
    healthPollInFlight = true;
    const healthNotice = (key: string, text: string, guildChannelId?: string) => sendNotice(key, text, guildChannelId, pollAt);
    try {
      for (const { socketPath: sock, link: subLink, counterGuild } of gamelinkLinks) {
        let h: Awaited<ReturnType<NonNullable<GameLink['health']>>> | undefined;
        const started = nowFn();
        try {
          h = await subLink.health?.();
        } catch (err) {
          log(`health poll failed (${sock}): ${errText(err)}`);
          continue;
        }
        if (!h || lifecycle.isShuttingDown()) continue;
        const ms = Math.max(0, nowFn() - started);
        if (h.browser?.connected === false) {
          void healthNotice(`browser:${sock}`, `Browser disconnected on ${sock}`);
        } else if (h.browser?.connected === true) {
          clearNotice(`browser:${sock}`);
        }
        // A bot restart can leave gamelink running. Only restore acknowledged
        // counts from this gamelink lifetime. A failed alert must still retry.
        const since = typeof h.uptimeMs === 'number' && Number.isFinite(h.uptimeMs)
          ? pollAt - h.uptimeMs : null;
        const counter = (key: string, guild: string, value: number | undefined, notify: (prev: number) => Promise<boolean>) => {
          if (value === undefined || !Number.isFinite(value)) return;
          const seenKey = `health:${key}`;
          let last = healthCounters.get(key);
          if (!last && since !== null) {
            try {
              const saved = db.getSeen<number>(guild, seenKey);
              if (saved && Number.isFinite(saved.value)) last = saved;
            } catch (err) { log(`health counter read failed: ${errText(err)}`); }
          }
          if (!last || (since !== null && last.time < since)) last = { value: 0, time: pollAt };
          healthCounters.set(key, last);
          const acknowledge = () => {
            if (healthCounters.get(key) !== last) return;
            healthCounters.set(key, { value, time: pollAt });
            if (since === null || lifecycle.isShuttingDown()) return;
            try { db.setSeen(guild, seenKey, value, pollAt); }
            catch (err) { log(`health counter write failed: ${errText(err)}`); }
          };
          if (value < last.value) acknowledge();
          if (value > last.value) void notify(last.value).then(ok => { if (ok) acknowledge(); });
        };
        counter(`authFail:${sock}`, counterGuild, h.authFailures, prev =>
          healthNotice(`authFail:${sock}`, `Gamelink auth failures increased (${prev} -> ${h.authFailures}) on ${sock}`));
        if (h.shm && h.shm.totalBytes > 0) {
          const ratio = h.shm.usedBytes / h.shm.totalBytes;
          if (ratio > SHM_ALERT_RATIO) {
            void healthNotice(`shm:${sock}`, `/dev/shm usage high (${Math.round(ratio * 100)}%) on ${sock}`);
          }
        }
        const pss = h.browser?.pssMb;
        // Reuse the existing poll. Keep one peak per socket between log entries.
        const sample = healthSamples.get(sock);
        const peakMs = Math.max(sample?.peakMs ?? 0, ms);
        if (!sample || pollAt - sample.loggedAt >= 15 * 60_000) {
          const browser = typeof pss === 'number' && Number.isFinite(pss) ? `${Math.round(pss)} MiB` : 'unknown';
          const rss = Math.round(process.memoryUsage().rss / 1_048_576);
          log(`Gamelink ${sock} health ${ms} ms (peak ${peakMs} ms), browser PSS ${browser}, bot RSS ${rss} MiB`);
          healthSamples.set(sock, { loggedAt: pollAt, peakMs: 0 });
        } else {
          sample.peakMs = peakMs;
        }
        if (typeof pss === 'number' && Number.isFinite(pss)) {
          const prev = prevPssBySocket.get(sock);
          if (pss > PSS_SPIKE_MB || (prev !== undefined && pss > prev * 2 && pss > 1_024)) {
            void healthNotice(`pss:${sock}`, `Browser PSS memory spike (${Math.round(pss)} MB) on ${sock}`);
          }
          prevPssBySocket.set(sock, pss);
        }
        for (const [gName, gh] of Object.entries(h.guilds ?? {})) {
          const g = guildByName.get(gName);
          // A guild that this bot does not serve, a detached one included, has no channel here: its
          // counters raise no alert. The gamelink still keeps its account logged in to the game.
          if (!g) {
            if (!healthIgnoredGuilds.has(gName)) {
              healthIgnoredGuilds.add(gName);
              log(detachedNames.has(gName)
                ? `[${gName}] gamelink /health counters are ignored: this guild is detached. Remove it from the GUILDS_FILE of the gamelink too, or its account stays logged in to the game.`
                : `[${gName}] gamelink /health counters are ignored: this bot does not serve this guild`);
            }
            continue;
          }
          const parts: string[] = [];
          if (h.browser?.connected === false) parts.push('browser down');
          if (typeof pss === 'number') parts.push(`PSS ${Math.round(pss)}MB`);
          if (h.shm && h.shm.totalBytes > 0) parts.push(`/dev/shm ${Math.round((h.shm.usedBytes / h.shm.totalBytes) * 100)}%`);
          if (typeof h.authFailures === 'number' && h.authFailures > 0) parts.push(`authFailures ${h.authFailures}`);
          if (typeof gh.cardErrors === 'number' && gh.cardErrors > 0) parts.push(`cardErrors ${gh.cardErrors}`);
          if (typeof gh.proxyAuthFailures === 'number' && gh.proxyAuthFailures > 0) parts.push(`proxyAuthFailures ${gh.proxyAuthFailures}`);
          // Proxy slot counters: refused (HTTP 429), evicted idle unauthenticated, and handshake
          // timeouts. A rise means box connections were turned away or closed early, for example
          // by another local process holding proxy slots.
          const slotCounts = [gh.proxyConnectionsRefused, gh.proxyConnectionsEvicted, gh.proxyHandshakeTimeouts]
            .map(n => (typeof n === 'number' && Number.isFinite(n) ? n : 0));
          const [refused, evicted, timeouts] = slotCounts as [number, number, number];
          const slotEvents = refused + evicted + timeouts;
          const slotText = `refused ${refused}, evicted ${evicted}, handshake timeouts ${timeouts}`;
          if (slotEvents > 0) parts.push(`proxy ${slotText}`);
          healthSummaryByGuild.set(gName, parts.length > 0 ? parts.join(' · ') : 'ok');
          counter(`cardErr:${gName}`, gName, gh.cardErrors, prev =>
            healthNotice(`cardErr:${gName}`, `[${gName}] Card rendering errors increased (${prev} -> ${gh.cardErrors})`, g.channelId));
          counter(`proxyAuthFail:${gName}`, gName, gh.proxyAuthFailures, prev =>
            healthNotice(`proxyAuthFail:${gName}`, `[${gName}] Proxy auth failures increased (${prev} -> ${gh.proxyAuthFailures})`, g.channelId));
          counter(`proxySlots:${gName}`, gName, slotEvents, prev =>
            healthNotice(`proxySlots:${gName}`, `[${gName}] Proxy slot counters increased (${prev} -> ${slotEvents}: ${slotText})`, g.channelId));
        }
      }
    } catch (err) {
      log(`health poll failed: ${errText(err)}`);
    } finally {
      healthPollInFlight = false;
    }
  };

  let lastPrune = 0;
  let diskReportedAt = 0;
  let lastRevision: string | null = null;
  const revFs = deps.revisionFs ?? { read: p => readFileSync(p, 'utf8'), remove: p => rmSync(p, { force: true }) };

  const tick = () => {
    const now = nowFn();
    tickArt?.(now);
    for (const g of guilds) {
      try { g.tick(); } catch (err) { logFailure(`[${g.name}] tick failed`, err); }
      const tab = g.tabStatus?.();
      if (tab === 'login_refused') {
        void sendNotice(`login:${g.name}`, `[${g.name}] Game login refused: ${g.tabReason?.() ?? 'unknown reason'}`, g.channelId);
      } else {
        clearNotice(`login:${g.name}`);
      }
      const ps = g.proxyStatus?.();
      // After an idle logout the gateway connection may drop by design: the 5 minutes start at the login.
      if (ps && !ps.connected && isResting(tab ?? '', g.tabReason?.())) {
        disconnectedSince.delete(g.name);
      } else if (ps && !ps.connected) {
        const since = disconnectedSince.get(g.name) ?? now;
        disconnectedSince.set(g.name, since);
        if (now - since >= DISCONNECT_ALERT_MS) {
          void sendNotice(`disconnect:${g.name}`, `[${g.name}] Gateway disconnected for >5 minutes${ps.lastError ? ` (${ps.lastError})` : ''}`, g.channelId);
        }
      } else if (ps?.connected) {
        disconnectedSince.delete(g.name);
        clearNotice(`disconnect:${g.name}`);
      }
    }
    if (gamelinkLinks.length > 0 && now - lastHealthPollAt >= (deps.healthPollMs ?? HEALTH_POLL_MS)) {
      lastHealthPollAt = now;
      void pollHealth(now);
    }
    for (const [key, text] of setupNotices) {
      void sendNotice(key, text).then(sent => { if (sent) setupNotices.delete(key); });
    }
    if (now - diskReportedAt >= DISK_POLL_MS) {
      diskReportedAt = now;
      reportDisk(diskFull);
      diskFull = false;
    }
    const revision = takeRevisionFlag(REVISION_FLAG, revFs);
    if (revision !== null && revision !== lastRevision) {
      lastRevision = revision;
      log(`game revision changed: ${revision}`);
      for (const g of guilds) g.refreshCard();
    }
    if (now - lastPrune > 3_600_000) {
      lastPrune = now;
      pruneOldDbData(db, now, cfg.guilds.map(g => g.name), log);
    }
  };

  // Start ticker and READY=1 only after discord.login AND ClientReady/attach complete.
  ticker = setInterval(tick, deps.tickMs ?? TICK_MS);
  notifySystemd('READY=1');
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
