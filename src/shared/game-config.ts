// Shared game & multi-guild configuration parser used by both bot and gamelink processes.
// Error messages name the variable only, never a secret value.
import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { ConfigError, loadConfig, type Config } from './config';

export const DEMO_HOST = 'rs-sdk.maxbittker.com';
export const DEFAULT_GAMELINK_SOCKET = '/run/rs-gamelink/gamelink.sock';
export const SNOWFLAKE = /^\d{17,20}$/;
export const GUILD_NAME = /^[a-z0-9_-]{1,32}$/;
export const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;

// One Discord channel with its own game account, game tab, proxy and queue.
export interface GuildConfig {
  // Key in the database and in log lines. Not a secret.
  name: string;
  channelId: string;
  allowedRoleId: string | null;
  operatorRoleId?: string | null;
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

export function absPath(name: string, raw: string): string {
  if (!isAbsolute(raw)) throw new ConfigError(`${name} must be an absolute path`);
  return raw;
}

export function readGuildsFile(
  env: Record<string, string | undefined>,
  rootDir: string,
  readFile: (path: string) => string,
): string {
  const path = isAbsolute(env.GUILDS_FILE!) ? env.GUILDS_FILE! : resolve(rootDir, env.GUILDS_FILE!);
  try {
    return readFile(path);
  } catch {
    throw new ConfigError('GUILDS_FILE cannot be read');
  }
}

export function parseBoolFlag(env: Record<string, string | undefined>, name: string, fallback: true | false): boolean;
export function parseBoolFlag(env: Record<string, string | undefined>, name: string, fallback: undefined): boolean | undefined;
export function parseBoolFlag(
  env: Record<string, string | undefined>,
  name: string,
  fallback: boolean | undefined,
): boolean | undefined {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  if (raw === '1') return true;
  if (raw === '0') return false;
  throw new ConfigError(`${name} must be 0 or 1`);
}

export function parseBoxUser(raw: string | undefined, name = 'BOX_USER'): string | null {
  if (!raw) return null;
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(raw)) throw new ConfigError(`${name} must be a Unix user name`);
  return raw;
}

export function parseOptionalSnowflake(raw: unknown, name: string, label = 'Discord role ID'): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || !SNOWFLAKE.test(raw)) throw new ConfigError(`${name} must be a ${label}`);
  return raw;
}

export function num(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) throw new ConfigError(`${name} must be a number from ${min} to ${max}`);
  return n;
}

export function int(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const n = num(env, name, fallback, min, max);
  if (!Number.isInteger(n)) throw new ConfigError(`${name} must be an integer from ${min} to ${max}`);
  return n;
}

export function access(prefix: string, role: string | null | undefined, everyone: boolean): string | null {
  const r = role || null;
  if (r !== null && !SNOWFLAKE.test(r)) throw new ConfigError(`${prefix} must be a Discord role ID`);
  if (r === null && !everyone) {
    throw new ConfigError(`Set ${prefix}, or allow every member of the channel to give instructions (DISCORD_ALLOW_EVERYONE=1, or "allowEveryone": true in GUILDS_FILE).`);
  }
  return r;
}

export function checkDemo(game: Config, env: Record<string, string | undefined>): void {
  if (game.serverHost === DEMO_HOST && env.RS_ALLOW_DEMO !== '1') {
    throw new ConfigError('RS_SERVER_HOST is the rs-sdk demo world. Read "Be a good guest on the demo world" in README.md, then set RS_ALLOW_DEMO=1.');
  }
}

interface GuildEntry {
  name?: unknown;
  channelId?: unknown;
  allowedRoleId?: unknown;
  allowEveryone?: unknown;
  operatorRoleId?: unknown;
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
    const role = access(`${at}: allowedRoleId`, typeof e.allowedRoleId === 'string' ? e.allowedRoleId : null, e.allowEveryone === true);
    const operatorRoleId = e.operatorRoleId !== undefined
      ? parseOptionalSnowflake(e.operatorRoleId, `${at}: operatorRoleId`)
      : defaultOperatorRoleId;
    const passwordEnv = typeof e.passwordEnv === 'string' ? e.passwordEnv : '';
    if (!ENV_NAME.test(passwordEnv)) throw new ConfigError(`${at}: passwordEnv must be the name of an environment variable`);
    const dataSubdir = typeof e.dataSubdir === 'string' ? e.dataSubdir : name;
    if (!GUILD_NAME.test(dataSubdir)) throw new ConfigError(`${at}: dataSubdir must match ${GUILD_NAME.source}`);
    if (dataSubdir === 'revision-changed') throw new ConfigError(`${at}: dataSubdir cannot be "revision-changed"`);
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
      const msg = err instanceof Error ? err.message : String(err);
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
  let guilds: { name: string; game: Config }[];
  if (env.GUILDS_FILE) {
    // The data directory and the box users are settings of the bot; gamelink does not use them.
    const requirePassword = selectedGuild ? (name: string) => name === selectedGuild : true;
    guilds = parseGuildsFile(readGuildsFile(env, rootDir, readFile), env, rootDir, null, requirePassword)
      .map(g => ({ name: g.name, game: g.game }));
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
    socketPath: absPath('GAMELINK_SOCKET', env.GAMELINK_SOCKET || DEFAULT_GAMELINK_SOCKET),
    tokenFile: absPath('GAMELINK_TOKEN_FILE', tokenFile),
  };
}
