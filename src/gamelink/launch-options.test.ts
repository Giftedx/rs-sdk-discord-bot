import { expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer';
import { browserLaunchEnv, browserLaunchOptions, ChromePathError, CHROMIUM_ARGS, launchBrowser, safePageUrl, SandboxOffError } from './game-tab';

const CHROME = '/opt/rs-chrome/148.0.7778.97/chrome-linux64/chrome';
const exists = (paths: string[]) => (p: string) => paths.includes(p);

test('no Chrome path: puppeteer picks its default', () => {
  const o = browserLaunchOptions({}, { env: { HOME: '/h' }, fileExists: exists([]), platform: 'linux' });
  expect(o.executablePath).toBeUndefined();
  expect(o.headless).toBe(true);
  expect(o.pipe).toBe(true);
  expect(o.args).toEqual([...CHROMIUM_ARGS]);
  expect(o.env).toEqual({ HOME: '/h', NO_AT_BRIDGE: '1', DBUS_SESSION_BUS_ADDRESS: 'disabled:' });
});

test('DevTools uses a pipe on Linux and a loopback port on Windows', () => {
  expect(browserLaunchOptions({}, { env: {}, fileExists: exists([]), platform: 'linux' }).pipe).toBe(true);
  expect(browserLaunchOptions({}, { env: {}, fileExists: exists([]), platform: 'win32' }).pipe).toBe(false);
});

test('RS_CHROME_PATH gives the executable path when the file exists', () => {
  const o = browserLaunchOptions({}, { env: { RS_CHROME_PATH: CHROME }, fileExists: exists([CHROME]) });
  expect(o.executablePath).toBe(CHROME);
});

test('an explicit executablePath wins over RS_CHROME_PATH', () => {
  const other = '/opt/rs-chrome/1/chrome-linux64/chrome';
  const o = browserLaunchOptions({ executablePath: other }, { env: { RS_CHROME_PATH: CHROME }, fileExists: exists([other]) });
  expect(o.executablePath).toBe(other);
});

test('a Chrome path with no file is an error, not a fallback', () => {
  expect(() => browserLaunchOptions({}, { env: { RS_CHROME_PATH: CHROME }, fileExists: exists([]) })).toThrow(ChromePathError);
  expect(() => browserLaunchOptions({ executablePath: CHROME }, { env: {}, fileExists: exists([]) })).toThrow(ChromePathError);
});

test('a relative Chrome path is an error', () => {
  expect(() => browserLaunchOptions({}, { env: { RS_CHROME_PATH: 'chrome' }, fileExists: () => true })).toThrow(ChromePathError);
});

test('the browser environment keeps no password', () => {
  const o = browserLaunchOptions({}, { env: { RS_PASSWORD: 'sekret1234', RS_CHROME_PATH: CHROME }, fileExists: exists([CHROME]) });
  expect(Object.values(o.env ?? {})).not.toContain('sekret1234');
});

test('userDataDir passes through', () => {
  expect(browserLaunchOptions({ userDataDir: '/tmp/u' }, { env: {}, fileExists: exists([]) }).userDataDir).toBe('/tmp/u');
});

test('the browser environment is an allow list', () => {
  const env = browserLaunchEnv({
    PATH: '/bin', HOME: '/h', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TZ: 'UTC', XDG_RUNTIME_DIR: '/run/user/1',
    DISCORD_TOKEN: 'tok', ANTHROPIC_API_KEY: 'key', RS_ACCOUNT: 'acc', BOX_USER: 'box', SSH_AUTH_SOCK: '/s',
    NODE_OPTIONS: '--require x', LD_PRELOAD: '/x.so', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/b', UNSET: undefined,
  });
  expect(env).toEqual({
    PATH: '/bin', HOME: '/h', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TZ: 'UTC', XDG_RUNTIME_DIR: '/run/user/1',
    NO_AT_BRIDGE: '1', DBUS_SESSION_BUS_ADDRESS: 'disabled:',
  });
});

test('the crash reporter is off', () => {
  expect(CHROMIUM_ARGS).toContain('--disable-crash-reporter');
  expect(CHROMIUM_ARGS).toContain('--disable-breakpad');
});

test('puppeteer does not handle the signals of the process', () => {
  const o = browserLaunchOptions({}, { env: { HOME: '/h' }, fileExists: exists([]), platform: 'linux' });
  expect(o.handleSIGINT).toBe(false);
  expect(o.handleSIGTERM).toBe(false);
  expect(o.handleSIGHUP).toBe(false);
});

// Puppeteer reads PUPPETEER_DANGEROUS_NO_SANDBOX from the environment of this process and then
// adds the flag that turns the Chromium sandbox off (ADR-0003). The path below has no file, so no
// browser can start here even without the guard.
const NO_SANDBOX_ENV = 'PUPPETEER_DANGEROUS_NO_SANDBOX';
const NO_CHROME = '/nonexistent/rs-chrome/chrome-linux64/chrome';

async function withProcessEnv<T>(name: string, value: string, fn: () => Promise<T>): Promise<T> {
  const before = process.env[name];
  process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  }
}

test('launchBrowser refuses to start Chromium while puppeteer\'s sandbox-off switch is set', async () => {
  const err = await withProcessEnv(NO_SANDBOX_ENV, 'true', () =>
    Promise.resolve().then(() => launchBrowser({ executablePath: NO_CHROME })).then(() => null, (e: unknown) => e));
  expect(err).toBeInstanceOf(SandboxOffError);
  expect((err as Error).message).toContain(NO_SANDBOX_ENV);
  expect(() => browserLaunchOptions({}, { env: { [NO_SANDBOX_ENV]: 'true' }, fileExists: exists([]) })).toThrow(SandboxOffError);
});

// A stand-in for Chrome records the arguments that puppeteer spawns it with, then exits: no browser
// starts, so this checks the real launch arguments without a Chrome binary.
test.skipIf(process.platform === 'win32')('the spawned browser arguments keep the sandbox on', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rs-launch-argv-'));
  try {
    const standIn = join(dir, 'chrome');
    const argvFile = join(dir, 'argv.txt');
    writeFileSync(standIn, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvFile}'\nexit 1\n`);
    chmodSync(standIn, 0o755);
    const o = browserLaunchOptions({ executablePath: standIn, userDataDir: join(dir, 'profile') });
    await puppeteer.launch(o).then(b => b.close(), () => {});
    const argv = readFileSync(argvFile, 'utf8').split('\n');
    expect(argv).toContain('--disable-crash-reporter');
    expect(argv.filter(a => /no-sandbox|disable-setuid-sandbox/.test(a))).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D-324: the bot page in game tab errors is its origin and path only, with no browser needed', () => {
  // RS_BOT_PAGE_URL may carry basic-auth userinfo or a token in its query or fragment; the errors reach the log.
  expect(safePageUrl('https://u:secret9@game.example.org:8443/bot?token=tok9#frag9')).toBe('https://game.example.org:8443/bot');
  expect(safePageUrl('https://game.example.org/bot')).toBe('https://game.example.org/bot');
  expect(safePageUrl('http://localhost:8888/bot?x=1')).toBe('http://localhost:8888/bot');
  // A value that is no URL is named by its setting, never shown.
  expect(safePageUrl('not a url secret9')).toBe('the bot page (RS_BOT_PAGE_URL)');
});

test('L16: browserLaunchEnv on win32 matches case-insensitively, keeps required Windows vars, and drops secrets and sandbox-off', () => {
  const env = browserLaunchEnv({
    path: 'C:\\Windows\\System32',
    SYSTEMROOT: 'C:\\Windows',
    windir: 'C:\\Windows',
    Temp: 'C:\\Temp',
    tmp: 'C:\\Tmp',
    UserProfile: 'C:\\Users\\u',
    localappdata: 'C:\\Users\\u\\AppData\\Local',
    lc_all: 'en_US.UTF-8',
    rs_password: 'secret-pw',
    discord_token: 'secret-tok',
    puppeteer_dangerous_no_sandbox: 'true',
    UNRELATED: 'nope',
  }, 'win32');
  expect(env).toEqual({
    path: 'C:\\Windows\\System32',
    SYSTEMROOT: 'C:\\Windows',
    windir: 'C:\\Windows',
    Temp: 'C:\\Temp',
    tmp: 'C:\\Tmp',
    UserProfile: 'C:\\Users\\u',
    localappdata: 'C:\\Users\\u\\AppData\\Local',
    lc_all: 'en_US.UTF-8',
    NO_AT_BRIDGE: '1',
    DBUS_SESSION_BUS_ADDRESS: 'disabled:',
  });
});
