import { existsSync } from 'node:fs';
import puppeteer, { type Browser, type LaunchOptions, type Page } from 'puppeteer';
import { parseChromePath } from '../shared/config';
import { readOutfit, type Outfit } from '../shared/outfit';
import { readChathead, type Chathead } from '../shared/chathead';
import { journalOf, questLogOf, type QuestJournal, type QuestLogEntry } from '../shared/quest-log';
import { errText, withDeadline as runtimeWithDeadline } from '../shared/runtime';
import { LOGOUT_COMPONENT } from './policy';

export const CHROMIUM_ARGS: readonly string[] = [
  '--mute-audio',
  '--disable-gpu',
  '--disable-dev-shm-usage',
  '--disable-extensions',
  '--disable-component-update',
  '--disable-background-networking',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  '--disk-cache-size=67108864',
  '--media-cache-size=1048576',
  '--no-first-run',
  '--disable-sync',
  '--disable-features=BackForwardCache,Translate,MediaRouter,OptimizationHints',
  // No crash dumps: a dump of the renderer can hold the password of the login page.
  '--disable-crash-reporter',
  '--disable-breakpad',
];

export type FrameMode = 'view' | 'full' | 'portrait';

// The game view is 512x334 at (4,4) of the canvas; the client draws the player at its centre.
export const VIEW_RECT = { x: 4, y: 4, w: 512, h: 334 } as const;
export const PORTRAIT_SIZE = 128;   // source pixels, square; the PNG is 2x
export function portraitRect(): { x: number; y: number; w: number; h: number } {
  const cx = VIEW_RECT.x + VIEW_RECT.w / 2;
  const cy = VIEW_RECT.y + VIEW_RECT.h / 2;
  return { x: cx - PORTRAIT_SIZE / 2, y: cy - PORTRAIT_SIZE / 2, w: PORTRAIT_SIZE, h: PORTRAIT_SIZE };
}

export class TabNotReadyError extends Error {}
export class RigCheckError extends Error {}

export interface GameTabOptions {
  browser: Browser;
  botPageUrl: string;
  account: string;
  password: string;
  fps: number;
  // Open the page without a login. The first reload() logs in (the supervisor start delay).
  deferLogin?: boolean;
  gotoTimeoutMs?: number;
  evalDeadlineMs?: number;
}

export interface GameTab {
  chathead?(): Promise<Chathead | null>;
  outfit?(): Promise<Outfit | null>;
  // The quest list of the side panel, or null until the server filled it. Reads only.
  quests?(): Promise<QuestLogEntry[] | null>;
  // Opens the journal page of one quest, reads it and closes it. It opens nothing while another window
  // or a dialogue is open, and then gives null. The caller keeps it away from a running job.
  journal?(name: string): Promise<QuestJournal | null>;
  selfCheck(): Promise<void>;
  inGame(): Promise<boolean>;
  // True while the client is logged in, including brief map/floor loads (sceneState !== 2).
  loggedIn?(): Promise<boolean>;
  // The login message of the client (loginMes1 and loginMes2 of Client.ts), or null.
  loginMessage(): Promise<string | null>;
  frame(mode: FrameMode): Promise<Uint8Array>;
  keepAlive(): Promise<void>;
  reload(opts?: { ignoreCache?: boolean }): Promise<void>;
  // Parks the tab on about:blank while resting so the login screen canvas stops burning CPU.
  park?(): Promise<void>;
  // Clicks the logout button of the client until the page is out of the game. True when it left.
  logout(deadlineMs?: number): Promise<boolean>;
  close(): Promise<void>;
}

// Components of the pinned game client (interface.pack): questlist, questjournal_scroll and its scroll layer.
const QUEST_LIST_ID = 638;
const JOURNAL_ID = 8134;
const JOURNAL_SCROLL_ID = 8143;
const JOURNAL_WAIT_MS = 4_000;

interface IfPart { id: number; type: number; buttonType: number; text: string; colour: number; children: number[] | null; childY: number[] | null }
interface QuestPage {
  ingame: boolean;
  sideIcon?: ArrayLike<number>;
  mainModalId: number;
  chatModalId: number;
  sideModalId: number;
  dialogInputOpen?: boolean;
  // The class of any component holds every component.
  chatInterface?: { constructor: { list?: (IfPart | undefined)[] } };
  clickComponent(id: number): boolean;
  closeBotModal(): boolean;
}

// The logout button of the client. The click sets logoutTimer first: 250 is the value that the
// client itself sets before its idle logout.
const LOGOUT_TIMER = 250;

const CANVAS_WIDTH = 765;
const CANVAS_HEIGHT = 503;
const CANVAS_WAIT_MS = 4_500;

// Environment variables that hold secrets. The allow list below never passes them.
export const SECRET_ENV_NAMES: readonly string[] = ['RS_PASSWORD', 'DISCORD_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];

// The only variables of the current environment that the browser gets.
export const BROWSER_ENV_ALLOW: readonly string[] = [
  'PATH', 'HOME', 'TMPDIR', 'TZ', 'LANG', 'LANGUAGE',
  'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'FONTCONFIG_PATH',
];

const WIN32_BROWSER_ENV_ALLOW: readonly string[] = [
  'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA',
];

const SECRET_ENV_LOWER = new Set(SECRET_ENV_NAMES.map(n => n.toLowerCase()));
const BROWSER_ENV_WIN32_LOWER = new Set([...BROWSER_ENV_ALLOW, ...WIN32_BROWSER_ENV_ALLOW].map(n => n.toLowerCase()));

function allowedEnvName(name: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') {
    const lower = name.toLowerCase();
    if (SECRET_ENV_LOWER.has(lower) || lower === PUPPETEER_NO_SANDBOX_ENV.toLowerCase()) return false;
    return BROWSER_ENV_WIN32_LOWER.has(lower) || lower.startsWith('lc_');
  }
  if (SECRET_ENV_NAMES.includes(name) || name === PUPPETEER_NO_SANDBOX_ENV) return false;
  return BROWSER_ENV_ALLOW.includes(name) || name.startsWith('LC_');
}

// The browser environment: an allow list of the current environment, and the
// accessibility bridge and the D-Bus session bus off. Without the last two, Chromium
// makes the user's systemd start dbus-daemon and at-spi-bus-launcher, which
// stay after the browser stops.
export function browserLaunchEnv(
  base: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v !== undefined && allowedEnvName(k, platform)) env[k] = v;
  }
  env.NO_AT_BRIDGE = '1';
  env.DBUS_SESSION_BUS_ADDRESS = 'disabled:';
  return env;
}

export class ChromePathError extends Error {}
export class SandboxOffError extends Error {}

// Puppeteer reads this variable from the environment of this process, not from the browser
// environment above, and adds the flag that turns the Chromium sandbox off when it is 'true'.
// Gamelink refuses to launch while it holds any value (ADR-0003). launchBrowser builds the options
// and calls puppeteer.launch in one step, so the check sees the environment that puppeteer reads.
export const PUPPETEER_NO_SANDBOX_ENV = 'PUPPETEER_DANGEROUS_NO_SANDBOX';

function refuseSandboxOff(envs: readonly Record<string, string | undefined>[]): void {
  for (const env of envs) {
    const value = env[PUPPETEER_NO_SANDBOX_ENV];
    if (value !== undefined && value !== '') {
      throw new SandboxOffError(`${PUPPETEER_NO_SANDBOX_ENV} is set. Unset it: Chromium runs only with its sandbox on (docs/adr/0003-chromium-sandbox-invariant.md).`);
    }
  }
}

export interface BrowserLaunchOpts {
  userDataDir?: string;
  // The Chrome binary. When absent, RS_CHROME_PATH gives it; when both are absent, puppeteer picks its default.
  executablePath?: string;
}

export interface BrowserLaunchDeps {
  env: Record<string, string | undefined>;
  fileExists: (path: string) => boolean;
  platform?: NodeJS.Platform;
}

// The puppeteer launch options. A Chrome path that is set but has no file is an error:
// on the server, a fallback to the default copy would start a Chrome that the AppArmor profile does not cover.
// The sandbox check reads both deps.env and process.env, since puppeteer reads process.env itself.
export function browserLaunchOptions(
  opts: BrowserLaunchOpts = {},
  deps: BrowserLaunchDeps = { env: process.env, fileExists: existsSync },
): LaunchOptions {
  refuseSandboxOff([deps.env, process.env]);
  let executablePath: string | null;
  try {
    executablePath = parseChromePath(opts.executablePath ?? deps.env.RS_CHROME_PATH);
  } catch (err) {
    throw new ChromePathError(errText(err));
  }
  if (executablePath !== null && !deps.fileExists(executablePath)) {
    throw new ChromePathError(`The Chrome binary ${executablePath} (RS_CHROME_PATH) does not exist.`);
  }
  const platform = deps.platform ?? process.platform;
  return {
    headless: true,
    // DevTools over a pipe, not a loopback port: code of a job cannot connect to the browser.
    // Bun on Windows cannot open the extra pipes, and the launch hangs, so Windows uses a
    // loopback port. Windows has no box user either, so the bot is for Linux only.
    pipe: platform !== 'win32',
    args: [...CHROMIUM_ARGS],
    env: browserLaunchEnv(deps.env, platform),
    // The process has its own handlers: SIGTERM and SIGINT log the tabs out before the browser
    // closes, and SIGHUP logs them out and in again. Puppeteer's default handlers would kill the
    // browser first.
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    ...(opts.userDataDir ? { userDataDir: opts.userDataDir } : {}),
    ...(executablePath !== null ? { executablePath } : {}),
  };
}

export function launchBrowser(opts: BrowserLaunchOpts = {}): Promise<Browser> {
  return puppeteer.launch(browserLaunchOptions(opts));
}

export function buildBotUrl(botPageUrl: string, account: string, fps: number): string {
  const e = encodeURIComponent;
  const sep = botPageUrl.includes('?') ? '&' : '?';
  return `${botPageUrl}${sep}bot=${e(account)}&fps=${e(String(fps))}&minimal`;
}

// The engine answers only POST on this path (server/engine/src/web/pages/api.ts), so a block of
// every method on it blocks exactly the screenshot upload. The CDP block list has no method filter.
export const SCREENSHOT_BLOCK_PATTERNS: readonly { urlPattern: string; block: boolean }[] = [
  { urlPattern: '*://*:*/api/screenshot', block: true },
  { urlPattern: '*://*:*/*/api/screenshot', block: true },
];

export interface CdpSender {
  send(method: 'Network.enable' | 'Network.setBlockedURLs', params?: Record<string, unknown>): Promise<unknown>;
}

/** Blocks the screenshot upload in the browser by the CDP block list. It keeps the browser cache
 *  on, which page.setRequestInterception turns off. */
export async function blockScreenshotUpload(session: CdpSender): Promise<void> {
  await session.send('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0, maxPostDataSize: 0 });
  await session.send('Network.setBlockedURLs', { urlPatterns: [...SCREENSHOT_BLOCK_PATTERNS] });
}

const FRAME_DEADLINE_MS = 5_000;
const EVAL_DEADLINE_MS = 5_000;
const GOTO_DEADLINE_MS = 15_000;
// The wait for the client checks on a timer. The default of puppeteer checks in
// requestAnimationFrame, and a page that is not at the front gets no such call. The card tab
// moves its own page to the front before each draw.
export const CLIENT_POLL_MS = 100;
const AUTO_LOGIN_DEADLINE_MS = 30_000;

const withDeadline = <T>(work: Promise<T>, ms: number, errorMessage: string): Promise<T> =>
  runtimeWithDeadline(work, ms, () => new TabNotReadyError(errorMessage));

// The bot page as error text names it: origin and path only. RS_BOT_PAGE_URL may carry basic-auth
// userinfo or a token in its query, and the errors of the game tab reach the log.
export function safePageUrl(botPageUrl: string): string {
  try {
    const u = new URL(botPageUrl);
    return `${u.origin}${u.pathname}`;
  } catch {
    return 'the bot page (RS_BOT_PAGE_URL)';
  }
}

async function gotoRedacted(page: Page, safeUrl: string, url: string, timeoutMs = GOTO_DEADLINE_MS): Promise<void> {
  try {
    await withDeadline(
      page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs }),
      timeoutMs,
      `navigation to ${safeUrl} failed: timeout`,
    );
  } catch (err) {
    if (err instanceof TabNotReadyError) throw err;
    const code = /net::ERR_[A-Z_]+/.exec(err instanceof Error ? err.message : '')?.[0] ?? 'navigation error';
    throw new TabNotReadyError(`navigation to ${safeUrl} failed: ${code}`);
  }
}

async function reloadRedacted(page: Page, safeUrl: string, url: string, timeoutMs = GOTO_DEADLINE_MS, ignoreCache = false): Promise<void> {
  const current = page.url();
  if (!ignoreCache || !current || current.startsWith('about:') || current.startsWith('chrome-error:')) {
    await gotoRedacted(page, safeUrl, url, timeoutMs);
    return;
  }
  try {
    await withDeadline(
      page.reload({ ignoreCache: true, waitUntil: 'domcontentloaded', timeout: timeoutMs }),
      timeoutMs,
      `reload of ${safeUrl} failed: timeout`,
    );
  } catch (err) {
    if (err instanceof TabNotReadyError) throw err;
    const code = /net::ERR_[A-Z_]+/.exec(err instanceof Error ? err.message : '')?.[0] ?? 'navigation error';
    throw new TabNotReadyError(`reload of ${safeUrl} failed: ${code}`);
  }
}

const IN_GAME_TIMEOUT_UNHEALTHY_LIMIT = 2;

function isTabTimeoutError(err: unknown): boolean {
  return err instanceof TabNotReadyError && /timeout|timed out|did not become ready/.test(err.message);
}

// Sends CDP Page.close first so an unhealthy page stuck in Puppeteer's screenshot mutex releases
// the browser-wide lock without deadlocking newPage() or close().
async function closePageViaCdp(p: Page): Promise<void> {
  if (p.isClosed()) return;
  try {
    const session = await p.createCDPSession();
    await session.send('Page.close');
  } catch { /* fallback to close() below */ }
  if (!p.isClosed()) await p.close().catch(() => {});
}

export async function openGameTab(opts: GameTabOptions): Promise<GameTab> {
  let page: Page = await opts.browser.newPage();
  const url = buildBotUrl(opts.botPageUrl, opts.account, opts.fps);
  const safeUrl = safePageUrl(opts.botPageUrl);
  const gotoTimeoutMs = opts.gotoTimeoutMs ?? GOTO_DEADLINE_MS;
  const evalDeadlineMs = opts.evalDeadlineMs ?? EVAL_DEADLINE_MS;
  let fpsApplied = false;
  let pageUnhealthy = false;
  let consecutiveInGameTimeouts = 0;
  let pageGen = 0;
  let closed = false;

  async function attachPage(p: Page): Promise<void> {
    p.on('close', () => { if (page === p) pageUnhealthy = true; });
    p.on('error', () => { if (page === p) pageUnhealthy = true; });
    await blockScreenshotUpload(await p.createCDPSession() as unknown as CdpSender);
    // A worker has its own target and network: it gets the same block list.
    p.on('workercreated', w => { void blockScreenshotUpload(w.client as unknown as CdpSender).catch(() => {}); });
  }

  async function applyFramerateIfInGame(): Promise<void> {
    if (fpsApplied) return;
    const applied = await withDeadline(
      page.evaluate((targetFps: number) => {
        const gc = (window as unknown as {
          gameClient?: {
            ingame?: unknown; sceneState?: unknown; setTargetedFramerate?: unknown;
            captureDialogToHistory?(): void;
            getDialogHistory?(): { interfaceId: number; speechSeq?: number; speechNpc?: number }[];
            debugDialogComponents?(): { id: number; type: number; text: string }[];
            chatInterface?: { constructor: { list?: { model1Type: number; model1Id: number; modelAnim: number; text?: unknown }[] } };
          };
        }).gameClient;
        if (gc?.ingame === true && gc.sceneState === 2) {
          if (typeof gc.setTargetedFramerate === 'function') {
            (gc.setTargetedFramerate as (fps: number) => void)(targetFps);
          }
          // The client reuses chat components. Snapshot the two numeric IDs when it
          // records a new page, before the next line can replace its expression.
          // StateCollector copies these extra fields into recentDialogs.
          const capture = gc.captureDialogToHistory;
          if (capture && gc.getDialogHistory && gc.chatInterface && !Object.hasOwn(gc, 'captureDialogToHistory')) {
            gc.captureDialogToHistory = function () {
              const previous = this.getDialogHistory?.()[0];
              capture.call(this);
              const page = this.getDialogHistory?.()[0];
              if (!page || page === previous) return;
              const id = page.interfaceId;
              const player = [968, 973, 979, 986].includes(id);
              if (!player && ![4882, 4887, 4893, 4900].includes(id)) return;
              // com_0 is the model in each of the eight speech interfaces.
              const model = this.chatInterface?.constructor.list?.[id + 1];
              if (!model || model.model1Type !== (player ? 3 : 2)) return;
              if (Number.isInteger(model.modelAnim) && model.modelAnim >= 0 && model.modelAnim < 65535) {
                page.speechSeq = model.modelAnim;
              }
              if (!player && Number.isInteger(model.model1Id) && model.model1Id >= 0 && model.model1Id < 65535) {
                page.speechNpc = model.model1Id;
              }
            };
          }
          // The client cuts each line of the open dialogue to 50 characters. A Slayer Master names the task
          // after that, so the state gets the full line.
          const parts = gc.debugDialogComponents;
          if (parts && gc.chatInterface && !Object.hasOwn(gc, 'debugDialogComponents')) {
            gc.debugDialogComponents = function () {
              const list = this.chatInterface?.constructor.list;
              return parts.call(this).map(c => {
                const full = c.type === 4 && c.text.length === 50 ? list?.[c.id]?.text : null;
                return typeof full === 'string' && full.startsWith(c.text) ? { ...c, text: full.slice(0, 500) } : c;
              });
            };
          }
          return true;
        }
        return false;
      }, opts.fps),
      evalDeadlineMs,
      'applyFramerate timed out',
    ).catch(() => false);
    if (applied) fpsApplied = true;
  }

  async function loginPage(): Promise<void> {
    fpsApplied = false;
    try {
      await withDeadline(
        page.waitForFunction(
          () => typeof (window as unknown as { gameClient?: { autoLogin?: unknown } }).gameClient?.autoLogin === 'function',
          { timeout: gotoTimeoutMs, polling: CLIENT_POLL_MS },
        ),
        gotoTimeoutMs,
        `client autoLogin on ${safeUrl} did not become ready`,
      );
      await withDeadline(
        page.evaluate(async (account: string, password: string) => {
          const gc = (window as unknown as {
            gameClient?: { autoLogin?: (u: string, p: string) => Promise<void> };
          }).gameClient;
          if (gc && typeof gc.autoLogin === 'function') {
            await gc.autoLogin(account, password);
          }
        }, opts.account, opts.password),
        Math.max(gotoTimeoutMs, AUTO_LOGIN_DEADLINE_MS),
        `client autoLogin on ${safeUrl} timed out`,
      );
    } catch (err) {
      if (err instanceof TabNotReadyError) throw err;
      throw new TabNotReadyError(`client autoLogin on ${safeUrl} failed`);
    }
    await applyFramerateIfInGame();
  }

  try {
    await attachPage(page);
    await page.goto('about:blank');
    if (!opts.deferLogin) {
      await gotoRedacted(page, safeUrl, url, gotoTimeoutMs);
      await loginPage();
    }
  } catch (err) {
    await page.close().catch(() => {});
    throw err;
  }

  async function waitForCanvas(): Promise<void> {
    try {
      await page.waitForSelector('#canvas', { timeout: CANVAS_WAIT_MS });
    } catch {
      throw new TabNotReadyError('The page has no canvas with the ID "canvas".');
    }
  }

  async function appearance(body: boolean) {
    return withDeadline(page.evaluate((body) => {
      const client = (window as unknown as { gameClient?: {
        ingame: boolean; sceneState: number;
        localPlayer?: { ready: boolean; transmog?: unknown; gender: number; appearance: Uint16Array;
          colour: Uint16Array; readyanim: number };
      } }).gameClient;
      const p = client?.localPlayer;
      if (!client?.ingame || client.sceneState !== 2 || !p?.ready || p.transmog) return null;
      const a = p.appearance;
      if (!body) return { gender: p.gender, hat: a[0], cape: a[1], hair: a[8], jaw: a[11],
        hairColour: p.colour[0], skinColour: p.colour[4] };
      // Resolve the palette in the client. Torso and trim share one selection.
      const palette = p.constructor as unknown as { recol1d?: number[][]; recol2d?: number[] };
      if (!palette.recol1d || !palette.recol2d || a.length !== 12 || p.colour.length !== 5) return null;
      const colours = Array.from(p.colour, (index, part) => palette.recol1d![part]?.[index]);
      colours.push(palette.recol2d[p.colour[1]]);
      return { gender: p.gender, parts: Array.from(a), colours, ready: p.readyanim };
    }, body), evalDeadlineMs, 'appearance timed out');
  }

  return {
    async selfCheck() {
      const size = await withDeadline(page.evaluate(() => {
        const c = document.getElementById('canvas');
        return c instanceof HTMLCanvasElement ? { w: c.width, h: c.height } : null;
      }), evalDeadlineMs, 'selfCheck timed out');
      if (!size || size.w !== CANVAS_WIDTH || size.h !== CANVAS_HEIGHT) {
        throw new RigCheckError(
          `The canvas must be #canvas at ${CANVAS_WIDTH}x${CANVAS_HEIGHT}. Found: ${size ? `${size.w}x${size.h}` : 'none'}.`,
        );
      }
    },

    async inGame() {
      const checkedPage = page;
      let ready: boolean;
      try {
        ready = await withDeadline(checkedPage.evaluate(() => {
          // The map is loaded only at sceneState 2; ingame is true already while it loads (docs/design.md section 4).
          const gc = (window as unknown as { gameClient?: { ingame?: unknown; sceneState?: unknown } }).gameClient;
          return gc?.ingame === true && gc.sceneState === 2;
        }), evalDeadlineMs, 'inGame check timed out');
      } catch (err) {
        if (page === checkedPage && isTabTimeoutError(err)) {
          consecutiveInGameTimeouts++;
          if (consecutiveInGameTimeouts >= IN_GAME_TIMEOUT_UNHEALTHY_LIMIT) pageUnhealthy = true;
        }
        throw err;
      }
      if (page === checkedPage) consecutiveInGameTimeouts = 0;
      if (ready && !fpsApplied) await applyFramerateIfInGame();
      return ready;
    },

    async chathead() {
      return readChathead(await appearance(false));
    },

    async outfit() {
      return readOutfit(await appearance(true));
    },

    async quests() {
      return questLogOf(await withDeadline(page.evaluate((root) => {
        const gc = (window as unknown as { gameClient?: QuestPage }).gameClient;
        const list = gc?.chatInterface?.constructor?.list;
        // The login scripts colour the names first and then show the tab. Without the tab the colours are not set.
        if (!gc?.ingame || !list || !Array.from(gc.sideIcon ?? []).includes(root)) return null;
        const under = (id: number): IfPart[] => [list[id]!, ...(list[id]?.children ?? []).flatMap(under)];
        return under(root).filter(c => c?.type === 4 && c.buttonType === 1).map(c => ({ name: c.text, colour: c.colour }));
      }, QUEST_LIST_ID), evalDeadlineMs, 'quest list timed out'));
    },

    async journal(name) {
      const read = await withDeadline(page.evaluate(async (name, ids, waitMs) => {
        const gc = (window as unknown as { gameClient?: QuestPage }).gameClient;
        const list = gc?.chatInterface?.constructor?.list;
        if (!gc?.ingame || !list || !Array.from(gc.sideIcon ?? []).includes(ids.list)) return null;
        if (gc.mainModalId !== -1 || gc.chatModalId !== -1 || gc.sideModalId !== -1 || gc.dialogInputOpen) return null;
        const under = (id: number): IfPart[] => [list[id]!, ...(list[id]?.children ?? []).flatMap(under)];
        const quest = under(ids.list).find(c => c?.type === 4 && c.buttonType === 1 && c.text === name);
        if (!quest || !gc.clickComponent(quest.id)) return null;
        const start = performance.now();
        let clicked = start;
        while (gc.mainModalId !== ids.page) {
          const now = performance.now();
          if (now - start > waitMs) return null;
          // The server drops a click in the tick that closes another page, or while the account is busy.
          if (now - clicked > 1_300 && gc.mainModalId === -1 && gc.chatModalId === -1) {
            gc.clickComponent(quest.id);
            clicked = now;
          }
          await new Promise(r => setTimeout(r, 50));
        }
        const scroll = list[ids.scroll];
        const lines = (scroll?.children ?? []).map((id, i) => ({ y: scroll!.childY?.[i] ?? i, text: list[id]?.text }))
          .sort((a, b) => a.y - b.y).map(l => l.text);
        gc.closeBotModal();
        // One tick later the server has closed the page too, and a job or the next page can start.
        await new Promise(r => setTimeout(r, 650));
        return { lines };
      }, name, { list: QUEST_LIST_ID, page: JOURNAL_ID, scroll: JOURNAL_SCROLL_ID }, JOURNAL_WAIT_MS), JOURNAL_WAIT_MS + evalDeadlineMs, 'quest journal timed out');
      return read && journalOf(name, read.lines);
    },

    async loggedIn() {
      return withDeadline(page.evaluate(() => {
        const gc = (window as unknown as { gameClient?: { ingame?: unknown } }).gameClient;
        return gc?.ingame === true;
      }), evalDeadlineMs, 'loggedIn check timed out');
    },

    async loginMessage() {
      const text = await withDeadline(page.evaluate(() => {
        const gc = (window as unknown as { gameClient?: { loginMes1?: unknown; loginMes2?: unknown } }).gameClient;
        if (!gc) return null;
        const part = (v: unknown) => (typeof v === 'string' ? v.slice(0, 200) : '');
        return `${part(gc.loginMes1)} ${part(gc.loginMes2)}`.trim();
      }), evalDeadlineMs, 'loginMessage timed out').catch(() => null);
      return text ? text : null;
    },

    async frame(mode) {
      return withDeadline(capture(mode), FRAME_DEADLINE_MS, 'The frame did not finish in time.');
    },

    // Resets the idle timer of the client, so that a waiting account stays logged in.
    // Use it on a game server that you run, or with the agreement of the person who runs it.
    async keepAlive() {
      await withDeadline(page.evaluate(() => {
        const gc = (window as unknown as { gameClient?: { idleTimer?: unknown } }).gameClient;
        if (gc && typeof gc.idleTimer === 'number') gc.idleTimer = performance.now();
      }), evalDeadlineMs, 'keepAlive timed out');
    },

    async reload(reloadOpts) {
      if (closed) throw new TabNotReadyError('game tab is closed');
      const myGen = ++pageGen;
      if (pageUnhealthy || page.isClosed()) {
        const oldPage = page;
        const oldClose = !oldPage.isClosed() ? closePageViaCdp(oldPage) : Promise.resolve();
        const fresh = await opts.browser.newPage();
        try {
          if (closed || myGen !== pageGen) {
            await fresh.close().catch(() => {});
            throw new TabNotReadyError('game tab changed during reload');
          }
          await attachPage(fresh);
          await fresh.goto('about:blank');
          if (closed || myGen !== pageGen) {
            await fresh.close().catch(() => {});
            throw new TabNotReadyError('game tab changed during reload');
          }
          page = fresh;
          pageUnhealthy = false;
          consecutiveInGameTimeouts = 0;
          fpsApplied = false;
        } catch (err) {
          await fresh.close().catch(() => {});
          throw err;
        }
        await oldClose;
      }
      if (closed || myGen !== pageGen) throw new TabNotReadyError('game tab changed during reload');
      try {
        await reloadRedacted(page, safeUrl, url, gotoTimeoutMs, reloadOpts?.ignoreCache === true);
        await loginPage();
      } catch (err) {
        if (myGen === pageGen && isTabTimeoutError(err)) pageUnhealthy = true;
        throw err;
      }
    },

    async park() {
      fpsApplied = false;
      const browserGone = () => opts.browser.connected === false;
      if (closed || page.isClosed() || browserGone() || page.url() === 'about:blank') return;
      const parkGen = ++pageGen;
      const parkTimeoutMs = Math.min(5_000, gotoTimeoutMs);
      let timedOut = false;
      const isStale = () => timedOut || closed || browserGone() || pageGen !== parkGen;
      const replacePage = async () => {
        const fresh = await opts.browser.newPage();
        try {
          if (isStale()) {
            await fresh.close().catch(() => {});
            return;
          }
          await attachPage(fresh);
          await fresh.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: parkTimeoutMs });
          if (isStale()) {
            await fresh.close().catch(() => {});
            return;
          }
          const oldPage = page;
          page = fresh;
          pageUnhealthy = false;
          consecutiveInGameTimeouts = 0;
          fpsApplied = false;
          if (!oldPage.isClosed()) await oldPage.close().catch(() => {});
        } catch (err) {
          await fresh.close().catch(() => {});
          throw err;
        }
      };
      try {
        await withDeadline(replacePage(), parkTimeoutMs, 'park to about:blank timed out');
      } catch {
        timedOut = true;
        if (!closed && pageGen === parkGen && !page.isClosed() && !browserGone() && page.url() !== 'about:blank') {
          await withDeadline(
            page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: gotoTimeoutMs }),
            parkTimeoutMs,
            'park to about:blank timed out',
          ).catch(() => {});
        }
      }
    },

    async logout(deadlineMs = 15_000) {
      const start = Date.now();
      const leftMs = () => Math.max(50, deadlineMs - (Date.now() - start));
      const click = () => withDeadline(page.evaluate((timer: number, component: number) => {
        const gc = (window as unknown as { gameClient?: { logoutTimer?: unknown; clickComponent?: unknown } }).gameClient;
        if (!gc || typeof gc.clickComponent !== 'function') return false;
        gc.logoutTimer = timer;
        (gc.clickComponent as (id: number) => unknown).call(gc, component);
        return true;
      }, LOGOUT_TIMER, LOGOUT_COMPONENT), Math.min(2_500, leftMs()), 'logout click timed out').catch(() => false);
      // 'gone': the browser connection dropped (a crash, an OOM kill). Puppeteer pages do not report
      // isClosed() then, and no click can land, so the logout ends at once, unconfirmed.
      type LogoutProbe = 'in_game' | 'out_of_game' | 'unknown' | 'gone';
      const browserGone = () => opts.browser.connected === false;
      const probe = async (): Promise<LogoutProbe> => {
        if (page.isClosed()) return 'out_of_game';
        if (browserGone()) return 'gone';
        try {
          const on = await withDeadline(page.evaluate(() =>
            (window as unknown as { gameClient?: { ingame?: unknown } }).gameClient?.ingame === true), Math.min(2_500, leftMs()), 'logout check timed out');
          return on ? 'in_game' : 'out_of_game';
        } catch {
          if (page.isClosed()) return 'out_of_game';
          return browserGone() ? 'gone' : 'unknown';
        }
      };
      let lastClick = 0;
      while (Date.now() - start < deadlineMs) {
        const state = await probe();
        if (state === 'out_of_game') return true;
        if (state === 'gone') return false;
        if (state === 'in_game' && Date.now() - lastClick >= 2_500) { await click(); lastClick = Date.now(); }
        const waitMs = Math.min(250, Math.max(1, deadlineMs - (Date.now() - start)));
        await new Promise(r => setTimeout(r, waitMs));
      }
      return (await probe()) === 'out_of_game';
    },

    async close() {
      closed = true;
      pageGen++;
      if (!page.isClosed()) await page.close();
    },
  };

  async function capture(mode: FrameMode): Promise<Uint8Array> {
    const evalCapture = () => page.evaluate((m: FrameMode, p: { x: number; y: number; w: number; h: number }) => {
      const el = document.getElementById('canvas');
      if (!el) return '__NO_CANVAS__';
      const src = el as HTMLCanvasElement;
      if (src.width <= 0 || src.height <= 0) return '';
      const win = window as unknown as { __rsBotCaptureCanvas?: HTMLCanvasElement };
      const out = win.__rsBotCaptureCanvas ?? (win.__rsBotCaptureCanvas = document.createElement('canvas'));
      const targetW = m === 'portrait' ? p.w * 2 : m === 'view' ? 1024 : src.width;
      const targetH = m === 'portrait' ? p.h * 2 : m === 'view' ? 668 : src.height;
      if (out.width !== targetW || out.height !== targetH) {
        out.width = targetW;
        out.height = targetH;
      }
      const ctx = out.getContext('2d')!;
      if (m === 'portrait') {
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(src, p.x, p.y, p.w, p.h, 0, 0, targetW, targetH);
      } else if (m === 'view') {
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(src, 4, 4, 512, 334, 0, 0, targetW, targetH);
      } else {
        ctx.drawImage(src, 0, 0);
      }
      return out.toDataURL('image/png');
    }, mode, portraitRect());

    let dataUrl: string;
    try {
      dataUrl = await evalCapture();
    } catch {
      throw new TabNotReadyError('The page changed or closed while the frame was read.');
    }
    if (dataUrl === '__NO_CANVAS__') {
      await waitForCanvas();
      try {
        dataUrl = await evalCapture();
      } catch {
        throw new TabNotReadyError('The page changed or closed while the frame was read.');
      }
    }
    if (!dataUrl || dataUrl === '__NO_CANVAS__' || !dataUrl.startsWith('data:image/png;base64,')) {
      throw new TabNotReadyError('The game canvas is empty.');
    }
    const buf = Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
}
