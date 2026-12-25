// Shared game & multi-guild configuration parser used by both bot and gamelink processes.
// Error messages name the variable only, never a secret value.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  absPath, access, checkDemo, ConfigError, int, loadConfig, parseBoolFlag,
  parseBoxUser, parseOptionalSnowflake, readGuildsFile, SNOWFLAKE, type Config,
} from './config';
import { errText } from './runtime';

export const DEFAULT_GAMELINK_SOCKET = '/run/rs-gamelink/gamelink.sock';
export const GUILD_NAME = /^[a-z0-9_-]{1,32}$/;
export const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;

// One Discord channel with its own game account, game tab, proxy and queue.
export interface GuildConfig {
  // Key in the database and in log lines. Not a secret.
  name: string;
  channelId: string;
  allowedRoleId: string | null;
  operatorRoleId?: string | null;
  // Overrides DISCORD_DEDICATED_CHANNEL for this guild. Unset: the env value applies.
  dedicatedChannel?: boolean;
  game: Config;
  dataDir: string;
  boxUser: string | null;
  monthlyCapUsd?: number;
  gamelinkSocket?: string;
}

export interface GamelinkClientConfig {
  socketPath: string;
  tokenFile: string;
}

// The settings of the gamelink process. It needs no Discord token and no API key.
export interface GameConfig {
  guilds: { name: string; game: Config }[];
  idleGuard: boolean;
  cards: boolean;
  socketPath: string;
  tokenFile: string;
}

interface GuildEntry {
  name?: unknown;
  channelId?: unknown;
  allowedRoleId?: unknown;
  allowEveryone?: unknown;
  operatorRoleId?: unknown;
  dedicatedChannel?: unknown;
  account?: unknown;
  passwordEnv?: unknown;
  dataSubdir?: unknown;
  boxUser?: unknown;
  monthlyCapUsd?: unknown;
  gamelinkSocket?: unknown;
}

// GUILDS_FILE holds a JSON list of guild entries. Passwords are never in the file: each entry
// names the environment variable that holds its password.
export function parseGuildsFile(
  text: string,
  env: Record<string, string | undefined>,
  dataDir: string,
  defaultBoxUser: string | null,
  requirePassword: boolean | ((guildName: string) => boolean) = true,
): GuildConfig[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ConfigError('GUILDS_FILE must hold a JSON list');
  }
  if (!Array.isArray(raw) || raw.length === 0) throw new ConfigError('GUILDS_FILE must hold a list of at least one guild');
  if (raw.length > 20) throw new ConfigError('GUILDS_FILE can hold at most 20 guilds');
  const basePort = int(env, 'PROXY_PORT', 7790, 1, 65535 - (raw.length - 1));
  const defaultOperatorRoleId = parseOptionalSnowflake(env.DISCORD_OPERATOR_ROLE_ID, 'DISCORD_OPERATOR_ROLE_ID');
  const seen = { name: new Set<string>(), channelId: new Set<string>(), account: new Set<string>(), dataSubdir: new Set<string>() };
  return raw.map((entry: unknown, i): GuildConfig => {
    const at = `GUILDS_FILE entry ${i + 1}`;
    if (typeof entry !== 'object' || entry === null) throw new ConfigError(`${at} must be an object`);
    const e = entry as GuildEntry;
    const name = typeof e.name === 'string' ? e.name : '';
    if (!GUILD_NAME.test(name)) throw new ConfigError(`${at}: name must match ${GUILD_NAME.source}`);
    const channelId = typeof e.channelId === 'string' ? e.channelId : '';
    if (!SNOWFLAKE.test(channelId)) throw new ConfigError(`${at}: channelId must be a Discord channel ID`);
    if (e.allowedRoleId !== undefined && e.allowedRoleId !== null && typeof e.allowedRoleId !== 'string') {
      throw new ConfigError(`${at}: allowedRoleId must be a string or null`);
    }
    if (e.allowEveryone !== undefined && typeof e.allowEveryone !== 'boolean') {
      throw new ConfigError(`${at}: allowEveryone must be true or false`);
    }
    const role = access(`${at}: allowedRoleId`, typeof e.allowedRoleId === 'string' ? e.allowedRoleId : null, e.allowEveryone === true);
    const operatorRoleId = e.operatorRoleId !== undefined
      ? parseOptionalSnowflake(e.operatorRoleId, `${at}: operatorRoleId`)
      : defaultOperatorRoleId;
    if (e.dedicatedChannel !== undefined && typeof e.dedicatedChannel !== 'boolean') {
      throw new ConfigError(`${at}: dedicatedChannel must be true or false`);
    }
    const passwordEnv = typeof e.passwordEnv === 'string' ? e.passwordEnv : '';
    if (!ENV_NAME.test(passwordEnv)) throw new ConfigError(`${at}: passwordEnv must be the name of an environment variable`);
    if (e.dataSubdir !== undefined && typeof e.dataSubdir !== 'string') {
      throw new ConfigError(`${at}: dataSubdir must be a string`);
    }
    const dataSubdir = typeof e.dataSubdir === 'string' ? e.dataSubdir : name;
    if (!GUILD_NAME.test(dataSubdir)) throw new ConfigError(`${at}: dataSubdir must match ${GUILD_NAME.source}`);
    // The backup leaves every jobs directory out, and DATA_DIR/revision-changed is the flag of the revision check.
    if (dataSubdir === 'jobs' || dataSubdir === 'revision-changed') {
      throw new ConfigError(`${at}: dataSubdir (by default the name) cannot be "${dataSubdir}"`);
    }
    if (e.boxUser !== undefined && typeof e.boxUser !== 'string') throw new ConfigError(`${at}: boxUser must be a string`);
    const boxUser = typeof e.boxUser === 'string' && e.boxUser !== '' ? parseBoxUser(e.boxUser, `${at}: boxUser`) : defaultBoxUser;
    let monthlyCapUsd: number | undefined;
    if (e.monthlyCapUsd !== undefined) {
      if (typeof e.monthlyCapUsd !== 'number' || !Number.isFinite(e.monthlyCapUsd) || e.monthlyCapUsd < 0 || e.monthlyCapUsd > 10_000) {
        throw new ConfigError(`${at}: monthlyCapUsd must be a number from 0 to 10000`);
      }
      monthlyCapUsd = e.monthlyCapUsd;
    }
    let gamelinkSocket: string | undefined;
    if (e.gamelinkSocket !== undefined && e.gamelinkSocket !== null && e.gamelinkSocket !== '') {
      if (typeof e.gamelinkSocket !== 'string') throw new ConfigError(`${at}: gamelinkSocket must be an absolute path`);
      gamelinkSocket = absPath(`${at}: gamelinkSocket`, e.gamelinkSocket);
    }
    let game: Config;
    const needPassword = typeof requirePassword === 'function' ? requirePassword(name) : requirePassword;
    try {
      game = loadConfig({
        ...env,
        RS_ACCOUNT: typeof e.account === 'string' ? e.account : '',
        RS_PASSWORD: env[passwordEnv] ?? '',
        PROXY_PORT: String(basePort + i),
      }, { requirePassword: needPassword });
    } catch (err) {
      const msg = errText(err);
      throw new ConfigError(`${at}: ${msg.replace('RS_ACCOUNT', 'account').replace('RS_PASSWORD', 'the variable named by passwordEnv')}`);
    }
    checkDemo(game, env);
    const keys = { name, channelId, account: game.account.name, dataSubdir } as const;
    for (const k of Object.keys(keys) as (keyof typeof keys)[]) {
      if (seen[k].has(keys[k])) throw new ConfigError(`${at}: two guilds have the same ${k}`);
      seen[k].add(keys[k]);
    }
    return {
      name,
      channelId,
      allowedRoleId: role,
      ...(operatorRoleId !== null ? { operatorRoleId } : {}),
      ...(e.dedicatedChannel !== undefined ? { dedicatedChannel: e.dedicatedChannel } : {}),
      game,
      dataDir: resolve(dataDir, dataSubdir),
      boxUser,
      ...(monthlyCapUsd !== undefined ? { monthlyCapUsd } : {}),
      ...(gamelinkSocket !== undefined ? { gamelinkSocket } : {}),
    };
  });
}

export function loadGameConfig(
  env: Record<string, string | undefined>,
  rootDir: string,
  readFile: (path: string) => string = p => readFileSync(p, 'utf8'),
  guildFilter?: string,
): GameConfig {
  const tokenFile = env.GAMELINK_TOKEN_FILE ?? '';
  if (tokenFile === '') throw new ConfigError('GAMELINK_TOKEN_FILE must be set');
  const selectedGuild = (guildFilter ?? env.GAMELINK_GUILD)?.trim() || undefined;
  const socketPath = absPath('GAMELINK_SOCKET', env.GAMELINK_SOCKET || DEFAULT_GAMELINK_SOCKET);
  let guilds: { name: string; game: Config }[];
  if (env.GUILDS_FILE) {
    const text = readGuildsFile(env, rootDir, readFile);
    // Without GAMELINK_GUILD this is the all-guild gamelink (rs-gamelink.service). A guild whose
    // gamelinkSocket names another socket has its own rs-gamelink@<guild> instance, which logs in
    // the same account and binds the same proxy port (ports follow the order of the file), so the
    // all-guild gamelink refuses to start instead of racing that instance. This check runs before
    // the password check, because such a guild's password is often only in its instance's env.
    if (!selectedGuild) {
      const own = parseGuildsFile(text, env, rootDir, null, false)
        .filter(g => g.gamelinkSocket !== undefined && resolve(g.gamelinkSocket) !== resolve(socketPath))
        .map(g => g.name);
      if (own.length > 0) {
        const one = own.length === 1;
        throw new ConfigError(
          `GUILDS_FILE gives ${own.join(', ')} ${one ? 'its' : 'their'} own gamelinkSocket: run rs-gamelink@<guild>.service for ${one ? 'it' : 'them'}, not the all-guild gamelink, or set GAMELINK_GUILD`,
        );
      }
    }
    // The data directory and the box users are settings of the bot; gamelink does not use them.
    const requirePassword = selectedGuild ? (name: string) => name === selectedGuild : true;
    const parsed = parseGuildsFile(text, env, rootDir, null, requirePassword);
    // With GAMELINK_GUILD this is a per-guild gamelink (rs-gamelink@<guild>), listening on
    // GAMELINK_SOCKET. The bot dials the guild's gamelinkSocket (else its own GAMELINK_SOCKET, the
    // all-guild socket), so the two must name the same socket or the bot never reaches this one.
    // An unknown GAMELINK_GUILD is named below.
    const selected = selectedGuild ? parsed.find(g => g.name === selectedGuild) : undefined;
    if (selected && selected.gamelinkSocket === undefined) {
      throw new ConfigError(`GUILDS_FILE gives GAMELINK_GUILD "${selected.name}" no gamelinkSocket: set it to the GAMELINK_SOCKET of this gamelink`);
    }
    if (selected?.gamelinkSocket !== undefined && resolve(selected.gamelinkSocket) !== resolve(socketPath)) {
      throw new ConfigError(`the gamelinkSocket of GAMELINK_GUILD "${selected.name}" in GUILDS_FILE is not GAMELINK_SOCKET: the bot would dial a socket that this gamelink does not listen on`);
    }
    guilds = parsed.map(g => ({ name: g.name, game: g.game }));
  } else {
    const game = loadConfig(env);
    checkDemo(game, env);
    guilds = [{ name: 'main', game }];
  }
  if (selectedGuild) {
    const matched = guilds.filter(g => g.name === selectedGuild);
    if (matched.length === 0) {
      throw new ConfigError(`unknown GAMELINK_GUILD "${selectedGuild}" (configured: ${guilds.map(g => g.name).join(', ')})`);
    }
    guilds = matched;
  }
  return {
    guilds,
    idleGuard: parseBoolFlag(env, 'GAMELINK_IDLE_GUARD', true),
    cards: parseBoolFlag(env, 'DISCORD_CARDS', true),
    socketPath,
    tokenFile: absPath('GAMELINK_TOKEN_FILE', tokenFile),
  };
}
