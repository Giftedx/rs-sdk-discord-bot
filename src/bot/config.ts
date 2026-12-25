// Settings of the Discord bot. Error messages name the variable only, never a value.
import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { editDistance } from '../agent/world-data';
import { parseNotesReviewHour } from '../orchestrator/wakes';
import {
  absPath, access, checkDemo, ConfigError, DEFAULT_MAX_JOB_MIN, int, loadConfig, MAX_JOB_MIN, num, parseBoolFlag,
  parseBoxUser, parseOptionalSnowflake, readGuildsFile, SNOWFLAKE, type Config,
} from '../shared/config';
import {
  parseGuildsFile,
  type GamelinkClientConfig, type GuildConfig,
} from '../shared/game-config';
import { CONTINUE_DEFAULT_MAX_STEPS, CONTINUE_DEFAULT_MAX_USD } from '../shared/continuation';
import { readJobLimits, type JobLimitSettings } from '../shared/job-limits';
import { errText } from '../shared/runtime';

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

// JOB_MEMORY_MB, JOB_PIDS and JOB_CPU_PERCENT, with the defaults and ranges rs-boxd uses too.
export type JobLimitConfig = JobLimitSettings;

export interface BotConfig {
  // The game settings of the first guild. Kept for callers that serve one guild.
  game: Config;
  guilds: GuildConfig[];
  discordToken: string;
  channelId: string;
  allowedRoleId: string | null;
  operatorRoleId?: string | null;
  registerSlashCommands?: boolean;
  alertChannelId?: string | null;
  confirmDestructive?: boolean;
  boxdSocket?: string | null;
  model: string;
  escalationModel: string | null;
  // The small model that sorts channel messages and answers short questions.
  smallModel: string;
  // Read every message of the channel (needs the Message Content intent in the portal).
  readAll: boolean;
  /** DISCORD_DEDICATED_CHANNEL: the channel is only for the bot, so an unsure sort goes to the bot. A GUILDS_FILE entry can override it. */
  dedicatedChannel?: boolean;
  effort: Effort;
  maxTurns: number;
  maxInstructionUsd: number;
  // The wall-clock limit of one instruction (AI_MAX_INSTRUCTION_MIN).
  maxInstructionMs: number;
  // Continue mode: continuation steps per player instruction (AI_CONTINUE_MAX_STEPS, 0 = off) and the
  // USD limit of a player instruction and its continuations together (AI_CONTINUE_MAX_USD).
  continueMaxSteps: number;
  continueMaxUsd: number;
  monthlyCapUsd: number;
  spendResetDay: number;
  watchdogMs: number;
  dataDir: string;
  idleGuard: boolean;
  // IDLE_LOGOUT_MIN in ms: the bot logs the game tab out after this long with no work. 0: off.
  idleLogoutMs: number;
  queueMax: number;
  userCooldownMs: number;
  boxUser: string | null;
  boxBunPath: string;
  jobLimits: JobLimitConfig;
  postsPerHour: number;
  // The skill levels that get a main-channel post; null = the default list of posts.ts.
  milestoneLevels: number[] | null;
  recapHourUtc: number | undefined;
  /** DISCORD_SHOW_SPEND: show turns and dollars under results, and the month's spend on the status card and to players in /status. */
  showSpend: boolean;
  gameEmojis?: boolean;
  gameAvatar?: boolean;
  gameBanner?: boolean;
  /** DISCORD_WELCOME: greet each member once, on their first message in the channel. */
  welcome: boolean;
  logThreadName: string;
  // The thread with pictures of deaths and level milestones (DISCORD_GALLERY_THREAD).
  galleryThreadName: string;
  // DISCORD_SILENT: true sends every post with no notification, false notifies on every post,
  // undefined keeps the defaults (log and gallery silent, main posts notify).
  suppressNotifications: boolean | undefined;
  // The longest job in minutes (AI_MAX_JOB_MIN).
  maxJobMin: number;
  // UTC hour of the daily notes review wake (NOTES_REVIEW_HOUR_UTC). Null: off.
  notesReviewHourUtc: number | null;
  cards: boolean;
  // Split mode: the game parts run in the gamelink process (src/gamelink/main.ts). Then the bot
  // opens no browser and holds no game password. Null: the game parts run in this process.
  gamelink: GamelinkClientConfig | null;
}

export function loadBotConfig(
  env: Record<string, string | undefined>,
  rootDir: string,
  readFile: (path: string) => string = p => readFileSync(p, 'utf8'),
): BotConfig {
  // All of them in one line. A new host would else learn one name at each start.
  const oneGuild = env.GUILDS_FILE ? [] : ['DISCORD_CHANNEL_ID', 'RS_ACCOUNT', ...(env.GAMELINK_SOCKET || env.GAMELINK_TOKEN_FILE ? [] : ['RS_PASSWORD'])];
  const missing = ['DISCORD_TOKEN', ...oneGuild].filter(name => !env[name]);
  if (missing.length) throw new ConfigError(`missing settings: ${missing.join(', ')} (docs/running-the-bot.md#settings-reference)`);
  const discordToken = env.DISCORD_TOKEN!;
  const effort = (env.AI_EFFORT || 'medium') as Effort;
  if (!EFFORTS.includes(effort)) throw new ConfigError(`AI_EFFORT must be one of ${EFFORTS.join(', ')}`);
  const model = env.AI_MODEL || 'claude-sonnet-5-5';
  if (!/^[a-z0-9.-]+$/.test(model)) throw new ConfigError('AI_MODEL must be a model ID');
  // ESCALATION_MODEL=off or none turns escalation off.
  const escRaw = env.ESCALATION_MODEL || 'claude-opus-5-5';
  const escalationModel = /^(off|none)$/i.test(escRaw) ? null : escRaw;
  const smallModel = env.SMALL_MODEL || 'claude-haiku-5-5';
  if (!/^[a-z0-9.-]+$/.test(smallModel)) throw new ConfigError('SMALL_MODEL must be a model ID');
  if (escalationModel !== null && !/^[a-z0-9.-]+$/.test(escalationModel)) throw new ConfigError('ESCALATION_MODEL must be a model ID');
  const dataRaw = env.DATA_DIR || 'data';
  const dataDir = isAbsolute(dataRaw) ? dataRaw : resolve(rootDir, dataRaw);
  const boxUser = parseBoxUser(env.BOX_USER);
  const boxdSocket = env.BOXD_SOCKET ? absPath('BOXD_SOCKET', env.BOXD_SOCKET) : null;
  const operatorRoleId = parseOptionalSnowflake(env.DISCORD_OPERATOR_ROLE_ID, 'DISCORD_OPERATOR_ROLE_ID');
  const alertChannelId = parseOptionalSnowflake(env.ALERT_CHANNEL_ID, 'ALERT_CHANNEL_ID', 'Discord channel ID');
  const registerSlashCommands = parseBoolFlag(env, 'DISCORD_REGISTER_SLASH_COMMANDS', true);
  const confirmDestructive = parseBoolFlag(env, 'DISCORD_CONFIRM_DESTRUCTIVE', false);

  let gamelink: GamelinkClientConfig | null = null;
  if (env.GAMELINK_SOCKET) {
    if (!env.GAMELINK_TOKEN_FILE) throw new ConfigError('GAMELINK_TOKEN_FILE must be set when GAMELINK_SOCKET is set');
    gamelink = { socketPath: absPath('GAMELINK_SOCKET', env.GAMELINK_SOCKET), tokenFile: absPath('GAMELINK_TOKEN_FILE', env.GAMELINK_TOKEN_FILE) };
  } else if (env.GAMELINK_TOKEN_FILE && !env.GUILDS_FILE) {
    throw new ConfigError('GAMELINK_SOCKET must be set when GAMELINK_TOKEN_FILE is set');
  }
  const hasTokenFileOnly = !env.GAMELINK_SOCKET && Boolean(env.GAMELINK_TOKEN_FILE);
  const requirePassword = !env.GAMELINK_SOCKET && !hasTokenFileOnly;

  let guilds: GuildConfig[];
  if (env.GUILDS_FILE) {
    guilds = parseGuildsFile(readGuildsFile(env, rootDir, readFile), env, dataDir, boxUser, requirePassword);
    if (hasTokenFileOnly) {
      if (guilds.every(g => Boolean(g.gamelinkSocket))) {
        gamelink = { socketPath: guilds[0]!.gamelinkSocket!, tokenFile: absPath('GAMELINK_TOKEN_FILE', env.GAMELINK_TOKEN_FILE!) };
      } else {
        throw new ConfigError('GAMELINK_SOCKET must be set when GAMELINK_TOKEN_FILE is set');
      }
    }
    if (!gamelink && guilds.some(g => Boolean(g.gamelinkSocket))) {
      throw new ConfigError('GAMELINK_TOKEN_FILE must be set when gamelinkSocket is used in GUILDS_FILE');
    }
  } else {
    const game = loadConfig(env, { requirePassword });
    checkDemo(game, env);
    const channelId = env.DISCORD_CHANNEL_ID ?? '';
    if (!SNOWFLAKE.test(channelId)) throw new ConfigError('DISCORD_CHANNEL_ID must be a Discord channel ID');
    const role = access('DISCORD_ALLOWED_ROLE_ID', env.DISCORD_ALLOWED_ROLE_ID, env.DISCORD_ALLOW_EVERYONE === '1');
    // The single-guild form keeps the data layout of earlier versions: DATA_DIR itself.
    guilds = [{
      name: 'main',
      channelId,
      allowedRoleId: role,
      ...(operatorRoleId !== null ? { operatorRoleId } : {}),
      game,
      dataDir,
      boxUser,
    }];
  }
  // Fail closed: without a box user for every guild, AI-written code can read the secrets of the bot.
  if (env.BOT_ALLOW_UNSANDBOXED !== '1' && guilds.some(g => !g.boxUser)) {
    throw new ConfigError('BOX_USER must be set (docs/deploy-server.md#the-box-user). For local development only, set BOT_ALLOW_UNSANDBOXED=1.');
  }
  // rs-boxd binds one BOX_USER for all requests; a per-guild boxUser other than BOX_USER cannot be honored,
  // also when BOX_USER is unset here (rs-boxd then still runs its own), so it is refused, not ignored.
  if (boxdSocket !== null) {
    const distinctBoxUsers = new Set(guilds.map(g => g.boxUser));
    if (distinctBoxUsers.size > 1 || guilds.some(g => g.boxUser !== boxUser)) {
      throw new ConfigError('BOXD_SOCKET runs every job as the BOX_USER of rs-boxd.service: set BOX_USER to it and leave each guild boxUser unset or equal to it');
    }
  }
  // In split mode the bot never keeps a game password, even when the environment has one.
  if (gamelink) guilds = guilds.map(g => ({ ...g, game: { ...g.game, account: { ...g.game.account, password: '' } } }));
  const first = guilds[0]!;
  const logThreadName = env.DISCORD_LOG_THREAD || 'adventure-log';
  if (!/^[a-z0-9 _-]{1,64}$/i.test(logThreadName)) throw new ConfigError('DISCORD_LOG_THREAD must be 1 to 64 letters, digits, spaces, _ or -');
  const galleryThreadName = env.DISCORD_GALLERY_THREAD || 'gallery';
  if (!/^[a-z0-9 _-]{1,64}$/i.test(galleryThreadName)) throw new ConfigError('DISCORD_GALLERY_THREAD must be 1 to 64 letters, digits, spaces, _ or -');
  if (galleryThreadName.toLowerCase() === logThreadName.toLowerCase()) throw new ConfigError('DISCORD_GALLERY_THREAD must differ from DISCORD_LOG_THREAD');
  const suppressNotifications = parseBoolFlag(env, 'DISCORD_SILENT', undefined);
  const readAll = parseBoolFlag(env, 'DISCORD_READ_ALL', true);
  const dedicatedChannel = parseBoolFlag(env, 'DISCORD_DEDICATED_CHANNEL', false);
  const idleGuard = parseBoolFlag(env, 'GAMELINK_IDLE_GUARD', true);
  const cards = parseBoolFlag(env, 'DISCORD_CARDS', true);
  const showSpend = parseBoolFlag(env, 'DISCORD_SHOW_SPEND', false);
  const welcome = parseBoolFlag(env, 'DISCORD_WELCOME', true);
  const asConfig = <T>(f: () => T): T => {
    try { return f(); } catch (err) { throw new ConfigError(errText(err)); }
  };
  const maxJobMin = asConfig(() => parseMaxJobMin(env.AI_MAX_JOB_MIN));
  const notesReviewHourUtc = asConfig(() => parseNotesReviewHour(env.NOTES_REVIEW_HOUR_UTC));

  return {
    game: first.game,
    guilds,
    discordToken,
    channelId: first.channelId,
    allowedRoleId: first.allowedRoleId,
    operatorRoleId,
    registerSlashCommands,
    alertChannelId,
    confirmDestructive,
    boxdSocket,
    model,
    escalationModel,
    smallModel,
    readAll,
    dedicatedChannel,
    effort,
    maxTurns: int(env, 'AI_MAX_TURNS', 25, 1, 200),
    maxInstructionUsd: num(env, 'AI_MAX_INSTRUCTION_USD', 2, 0.01, 100),
    maxInstructionMs: num(env, 'AI_MAX_INSTRUCTION_MIN', 120, 1, 1_440) * 60_000,
    continueMaxSteps: int(env, 'AI_CONTINUE_MAX_STEPS', CONTINUE_DEFAULT_MAX_STEPS, 0, 50),
    continueMaxUsd: num(env, 'AI_CONTINUE_MAX_USD', CONTINUE_DEFAULT_MAX_USD, 0, 100),
    monthlyCapUsd: num(env, 'AI_MONTHLY_CAP_USD', 30, 0, 10_000),
    spendResetDay: int(env, 'SPEND_RESET_DAY', 1, 1, 28),
    watchdogMs: num(env, 'WATCHDOG_MINUTES', 5, 1, 120) * 60_000,
    dataDir,
    idleGuard,
    idleLogoutMs: int(env, 'IDLE_LOGOUT_MIN', 30, 0, 1_440) * 60_000,
    queueMax: int(env, 'QUEUE_MAX', 5, 1, 50),
    userCooldownMs: num(env, 'USER_COOLDOWN_S', 30, 0, 3_600) * 1000,
    boxUser,
    boxBunPath: absPath('BOX_BUN_PATH', env.BOX_BUN_PATH || '/usr/local/bin/bun'),
    jobLimits: readJobLimits(env),
    postsPerHour: int(env, 'DISCORD_POSTS_PER_HOUR', 4, 0, 60),
    milestoneLevels: parseLevels(env.MILESTONE_LEVELS),
    recapHourUtc: parseRecapHour(env),
    showSpend,
    gameEmojis: parseBoolFlag(env, 'DISCORD_GAME_EMOJIS', true),
    gameAvatar: parseBoolFlag(env, 'DISCORD_GAME_AVATAR', true),
    gameBanner: parseBoolFlag(env, 'DISCORD_GAME_BANNER', true),
    welcome,
    logThreadName,
    galleryThreadName,
    suppressNotifications,
    maxJobMin,
    notesReviewHourUtc,
    cards,
    gamelink,
  };
}

/**
 * One warning for each AI_ or DISCORD_ variable that .env.example does not list. A test keeps that
 * file in step with the code. Other prefixes stay out: each guild picks its own passwordEnv name.
 */
export function unknownSettings(env: Record<string, string | undefined>, envExample: string): string[] {
  const known = [...envExample.matchAll(/^#?\s*([A-Z][A-Z0-9_]+)=/gm)].map(m => m[1]!);
  // A missing end (AI_MONTHLY_CAP) or an extra start (AI_SMALL_MODEL) first, then up to 3 wrong letters.
  const nearest = (name: string) => known.find(k => k.startsWith(name) || name.endsWith(k))
    ?? [1, 2, 3].flatMap(d => known.filter(k => editDistance(name, k, d) <= d))[0];
  return Object.keys(env).filter(name => /^(AI|DISCORD)_/.test(name) && !known.includes(name)).map(name => {
    const near = nearest(name);
    return `warning: the bot does not know the setting ${name}, so it has no effect.${near ? ` Did you mean ${near}?` : ''}`;
  });
}

/** The UTC hour of the daily recap when DISCORD_RECAP_HOUR_UTC is unset or empty. */
export const DEFAULT_RECAP_HOUR_UTC = 18;

/** DISCORD_RECAP_HOUR_UTC: a UTC hour from 0 to 23, unset or empty for DEFAULT_RECAP_HOUR_UTC, or "off" for no recap. */
function parseRecapHour(env: Record<string, string | undefined>): number | undefined {
  const raw = env.DISCORD_RECAP_HOUR_UTC;
  if (raw === undefined || raw.trim() === '') return DEFAULT_RECAP_HOUR_UTC;
  if (raw.trim().toLowerCase() === 'off') return undefined;
  return int(env, 'DISCORD_RECAP_HOUR_UTC', DEFAULT_RECAP_HOUR_UTC, 0, 23);
}

// MILESTONE_LEVELS: skill levels split by commas, each from 2 to 99, such as "10,25,50,75,99".
export function parseLevels(raw: string | undefined): number[] | null {
  if (raw === undefined || raw.trim() === '') return null;
  const levels = raw.split(',').map(s => s.trim());
  if (!levels.every(s => /^\d{1,2}$/.test(s) && Number(s) >= 2 && Number(s) <= 99)) {
    throw new ConfigError('MILESTONE_LEVELS must be skill levels from 2 to 99, split by commas');
  }
  return [...new Set(levels.map(Number))].sort((a, b) => a - b);
}

/** Shared serialization/lockout key for a guild's sandbox runner. */
export function boxLockKey(
  boxdSocket: string | null | undefined,
  guildCfg: Pick<GuildConfig, 'boxUser' | 'name'>,
): string {
  return boxdSocket
    ? `boxd:${boxdSocket}`
    : guildCfg.boxUser
      ? `box:${guildCfg.boxUser}`
      : `guild:${guildCfg.name}`;
}

/** AI_MAX_JOB_MIN: a whole number of minutes, 1..60, default 15. Throws on a bad value. */
function parseMaxJobMin(value: string | undefined): number {
  if (value === undefined || value.trim() === '') return DEFAULT_MAX_JOB_MIN;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > MAX_JOB_MIN) throw new Error(`AI_MAX_JOB_MIN must be a whole number from 1 to ${MAX_JOB_MIN}`);
  return n;
}
