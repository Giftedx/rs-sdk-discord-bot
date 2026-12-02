import { isAbsolute, resolve } from 'node:path';

export interface AccountConfig {
  name: string;
  password: string;
}

export interface Config {
  serverHost: string;
  gatewayUrl: string;
  botPageUrl: string;
  fps: number;
  proxyPort: number;
  account: AccountConfig;
  // The Chrome binary to launch, from RS_CHROME_PATH; null means the puppeteer default.
  chromePath: string | null;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export const DEMO_HOST = 'rs-sdk.maxbittker.com';
export const SNOWFLAKE = /^\d{17,20}$/;
export const DEFAULT_MAX_JOB_MIN = 15;
export const MAX_JOB_MIN = 60;
// The platform host name of the demo deployment. vendor/rs-sdk/fly.toml names it. The public
// name of the demo world is DEMO_HOST.
const REJECTED_HOSTS = new Set(['rs-sdk-demo.fly.dev']);
const ACCOUNT_PATTERN = /^[a-z0-9]{1,12}$/;
const FPS_MIN = 10;
const FPS_MAX = 50;
const PASSWORD_MAX = 20;
// The bootstrap makes 20 characters from A-Za-z0-9 (scripts/server-bootstrap.sh).
const PASSWORD_PATTERN = /^[A-Za-z0-9]{1,20}$/;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);
// The host rule of game_host in scripts/server-firewall.sh, applied to the normalised name, so
// every game host that the bot and gamelink accept gets game egress rules. Like game_host, it
// refuses an underscore and an IPv6 literal such as [2001:db8::1]. It is ASCII only and runs
// before toLowerCase(), which would turn the Kelvin sign (U+212A) into an ASCII k.
const HOST_PATTERN = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
// The white space that normalize_host trims: bash [[:space:]] in the C locale. String.trim() also
// strips a no-break space, which bash keeps in every locale, so game_host would refuse the name.
const HOST_SPACE = /^[ \t\n\v\f\r]+|[ \t\n\v\f\r]+$/g;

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

// The URL parser takes text that the shell scripts read differently (scripts/server-firewall.sh,
// scripts/server-revision-check.sh, and curl there): a backslash for a slash, any number of slashes after
// the scheme, white space and controls, characters that IDNA maps away in a host (a fullwidth letter, a
// soft hyphen), percent escapes in a host, and a second @ in the userinfo. So a game URL must be plain
// text: a lower-case scheme://host in printable ASCII with no backslash, and its host written as the
// parser reads it.
const PLAIN_URL = /^[a-z][a-z0-9+.-]*:\/\/[^/\\]/;
const URL_BAD_CHAR = /[^!-~]|\\/;

function parseUrl(name: string, raw: string): URL {
  if (!PLAIN_URL.test(raw) || URL_BAD_CHAR.test(raw)) {
    throw new ConfigError(`${name} must be a plain URL: a lower-case scheme://host in printable ASCII, with no backslash or space`);
  }
  // The game tab adds its query after the bot page URL, which a fragment would swallow, and a WebSocket
  // URL takes no fragment.
  if (raw.includes('#')) throw new ConfigError(`${name} must have no # fragment`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`${name} must be a URL`);
  }
  // The authority runs from :// to the first /, ? or #; the host is what follows its one @, before any port.
  const authority = raw.slice(raw.indexOf('://') + 3).split(/[/?#]/, 1)[0]!;
  const at = authority.split('@');
  const hostText = at[at.length - 1]!.replace(/:\d*$/, '').toLowerCase();
  if (at.length > 2 || hostText !== url.hostname) {
    throw new ConfigError(`${name} must write its host as the URL parser reads it: one @ at most before it, and no percent escape`);
  }
  return url;
}

// The gateway URL and the bot page URL get the game password. They must use wss:// and
// https:// on RS_SERVER_HOST. The one exception is the local stack: when both URLs point at
// localhost or 127.0.0.1, ws:// and http:// are allowed too.
export function checkGameUrls(serverHost: string, gatewayUrl: string, botPageUrl: string): void {
  const gw = parseUrl('RS_GATEWAY_URL', gatewayUrl);
  const page = parseUrl('RS_BOT_PAGE_URL', botPageUrl);
  if (LOCAL_HOSTS.has(gw.hostname) && LOCAL_HOSTS.has(page.hostname)) {
    if (gw.protocol !== 'ws:' && gw.protocol !== 'wss:') throw new ConfigError('RS_GATEWAY_URL must start with ws:// or wss://');
    if (page.protocol !== 'http:' && page.protocol !== 'https:') throw new ConfigError('RS_BOT_PAGE_URL must start with http:// or https://');
    return;
  }
  const host = serverHost.toLowerCase();
  if (gw.protocol !== 'wss:' || gw.hostname !== host) {
    throw new ConfigError('RS_GATEWAY_URL must start with wss:// and use the host of RS_SERVER_HOST');
  }
  if (page.protocol !== 'https:' || page.hostname !== host) {
    throw new ConfigError('RS_BOT_PAGE_URL must start with https:// and use the host of RS_SERVER_HOST');
  }
}

// RS_CHROME_PATH names the Chrome binary. On the server it is the root-owned copy that the
// AppArmor profile allows to create user namespaces. Unset or empty gives null.
export function parseChromePath(raw: string | undefined): string | null {
  if (raw === undefined || raw === '') return null;
  return absPath('RS_CHROME_PATH', raw);
}

// Error messages name the variable only. They never include a value,
// because RS_PASSWORD is a secret. With requirePassword false (the bot in split mode, where
// gamelink holds the password), an empty RS_PASSWORD gives an empty password.
export function loadConfig(env: Record<string, string | undefined>, opts: { requirePassword?: boolean } = {}): Config {
  const rawHost = (env.RS_SERVER_HOST || DEMO_HOST).replace(HOST_SPACE, '').replace(/\.+$/, '') || DEMO_HOST;
  if (!HOST_PATTERN.test(rawHost)) {
    throw new ConfigError('RS_SERVER_HOST must be a host name: letters, digits, dots and hyphens');
  }
  const serverHost = rawHost.toLowerCase();
  if (REJECTED_HOSTS.has(serverHost)) {
    throw new ConfigError('RS_SERVER_HOST names a retired host; use rs-sdk.maxbittker.com');
  }

  const fps = int(env, 'RS_FPS', 15, FPS_MIN, FPS_MAX);
  const proxyPort = int(env, 'PROXY_PORT', 7790, 1, 65535);

  const name = env.RS_ACCOUNT ?? '';
  if (!ACCOUNT_PATTERN.test(name)) {
    throw new ConfigError('RS_ACCOUNT must match ^[a-z0-9]{1,12}$');
  }

  const password = env.RS_PASSWORD ?? '';
  if (password === '' && opts.requirePassword !== false) {
    throw new ConfigError('RS_PASSWORD must not be empty');
  }
  // The rs-sdk client and engine refuse a password longer than 20 characters
  // (webclient Client.login and engine World.ts: "Password must be 1-20 characters.").
  if (password.length > PASSWORD_MAX) {
    throw new ConfigError(`RS_PASSWORD must be at most ${PASSWORD_MAX} characters`);
  }
  if (password !== '' && !PASSWORD_PATTERN.test(password)) {
    throw new ConfigError('RS_PASSWORD must match ^[A-Za-z0-9]{1,20}$');
  }

  const gatewayUrl = env.RS_GATEWAY_URL || `wss://${serverHost}/gateway`;
  const botPageUrl = env.RS_BOT_PAGE_URL || `https://${serverHost}/bot`;
  checkGameUrls(serverHost, gatewayUrl, botPageUrl);

  return {
    serverHost,
    gatewayUrl,
    botPageUrl,
    fps,
    proxyPort,
    account: { name, password },
    chromePath: parseChromePath(env.RS_CHROME_PATH),
  };
}
