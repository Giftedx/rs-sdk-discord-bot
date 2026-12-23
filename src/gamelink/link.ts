// The interface between the bot and the game parts of one guild: game tab, supervisor, proxy,
// frame store and card tab. Two implementations: openLocalGameLink runs the parts in this process;
// connectGameLink (client.ts) talks to the gamelink process over its Unix socket (service.ts).
// The bot (src/bot/guild.ts, src/bot/main.ts) uses only this interface.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type CardDataMap, type CardKind, isCardFrame } from '../cards/schema';
import type { Config } from '../shared/config';
import type { Outfit } from '../shared/outfit';
import type { Chathead } from '../shared/chathead';
import type { QuestJournal, QuestLogEntry } from '../shared/quest-log';
import { bounded, errText } from '../shared/runtime';
import { launchBrowserWithProfile, sweepStaleProfiles, type ProfiledBrowser } from './browser-profile';
import { openCardTab, type CardTab } from './card-tab';
import { createFrameStore, type FrameStore, type StoredFrame } from './frame-store';
import { openGameTab, type GameTab } from './game-tab';
import { createActionPolicy } from './policy';
import { startProxy, WAIT_IDLE_CAP_MS, type AuditStats, type ProxyHandle, type ProxyStatus } from './proxy';
import { createSupervisor, nextFirstLoginAt, reloginDelayMs, type Supervisor, type TabStatus } from './supervisor';

export { WAIT_IDLE_CAP_MS };

export interface GamelinkHealthSnapshot {
  uptimeMs?: number;
  authFailures?: number;
  browser?: { connected: boolean | null; pid: number | null; processCount: number | null; pssMb: number | null };
  shm?: { totalBytes: number; freeBytes: number; usedBytes: number } | null;
  guilds?: Record<string, {
    tab?: string;
    proxyConnected?: boolean;
    cardErrors?: number;
    proxyAuthFailures?: number;
    // Proxy slot counters (AuditStats): box connections refused with HTTP 429, idle unauthenticated
    // ones evicted for a newer one, and ones closed for no sdk_connect within the handshake time.
    proxyConnectionsRefused?: number;
    proxyConnectionsEvicted?: number;
    proxyHandshakeTimeouts?: number;
  }>;
}

// The client sends the bank items only while the bank is open. A visit shorter than one poll of the bot would
// make a withdrawal look like a gain, so a state with a closed bank carries the items that the bank last had.
const OPEN_BANK = '"bank":{"isOpen":true,';
const CLOSED_BANK = '"bank":{"isOpen":false,"items":[]';
export function createBankMemory(): (json: string) => string {
  let items: string | null = null;
  return json => {
    if (json.includes(OPEN_BANK)) {
      try {
        const bank = (JSON.parse(json) as { bank?: { items?: unknown } }).bank;
        if (Array.isArray(bank?.items)) items = JSON.stringify(bank.items);
      } catch { /* the reader of the state reports a bad one */ }
      return json;
    }
    return items === null ? json : json.replace(CLOSED_BANK, () => CLOSED_BANK.slice(0, -2) + items);
  };
}

export type GameLinkEventKind = 'status' | 'state' | 'frame';
export interface GameLinkEvent {
  type: GameLinkEventKind;
  guild: string;
  at: number;
}

export interface GuildLink {
  chathead?(): Promise<Chathead | null>;
  outfit?(): Promise<Outfit | null>;
  // Where every quest stands, from the quest list of the game. Null out of the game.
  quests?(): Promise<QuestLogEntry[] | null>;
  // The journal page of one quest by its name in quests(). Null while a job runs, or when the page did not open.
  journal?(name: string): Promise<QuestJournal | null>;
  readonly name: string;
  readonly account: string;
  readonly serverHost?: string;
  // The loopback port of the proxy, and the token that the box sends to it. Not the game password.
  readonly proxyPort: number;
  readonly bootToken: string;
  tabStatus(): TabStatus;
  // The last login message of the client while out of the game (why a login failed), or null.
  tabReason(): string | null;
  proxyStatus(): ProxyStatus;
  auditStats?(): AuditStats;
  // The newest state from the state tap and the time it came, or null.
  state(): { state: unknown; at: number } | null;
  // Raw JSON slice of `state` + timestamp, avoiding parse/stringify on every state tick.
  // Required on a ServedGuildLink.
  rawState?(): { json: string; at: number } | null;
  // Monotonic sequence number incremented on each state update. Required on a ServedGuildLink.
  stateSeq?(): number;
  latestFrame(): StoredFrame | null;
  // The newest stored frame if it is fresh, else a new capture while the tab is in the game.
  frame(): Promise<Uint8Array | null>;
  // A PNG of the game view around the player, at 2x with sharp pixels; null out of the game.
  portrait(): Promise<Uint8Array | null>;
  framesActive(): boolean;
  startFrames(): void;
  stopFrames(): void;
  setJobActive(active: boolean): Promise<{ bootToken: string; jobActions?: number } | void>;
  // Actions sent to the game whose result has not come yet.
  actionsInFlight(): number;
  // True when no action is in flight within timeoutMs (capped at 30 s). For the end of a job.
  waitIdle(timeoutMs: number): Promise<boolean>;
  // Null when there is no card tab.
  // Optional game view, portrait or map PNG up to CARD_FRAME_MAX_BYTES. 'latest' uses latestFrame.
  drawCard<K extends CardKind>(kind: K, data: CardDataMap[K], frame?: Uint8Array | 'latest' | null): Promise<Uint8Array | null>;
  // True when the tab left the game: it then stays out, with no relogin, until login() or a relog
  // (SIGHUP), and tabReason() is LOGGED_OUT_REASON. False when the logout did not finish: the tab
  // stays supervised as before the call.
  logout(): Promise<boolean>;
  // After logout(): a new supervisor logs the tab in again (autoLogin on a page reload), at the
  // earliest a relogin delay after the logout. True when the tab is supervised (also when it already
  // was). False after a refused login (only a relog clears it) or while the link closes.
  login(): Promise<boolean>;
  // In-process: log out and stop the parts. Socket client: stop polling; gamelink keeps the session.
  close(): Promise<void>;
}

export interface GameLink {
  readonly guilds: ReadonlyMap<string, GuildLink>;
  browserConnected?(): boolean;
  browserPid?(): number | null;
  health?(): Promise<GamelinkHealthSnapshot | null>;
  subscribe?(cb: (event: GameLinkEvent) => void): () => void;
  forceClose?(): Promise<void>;
  close(): Promise<void>;
}

// A guild link that serveGameLink serves (service.ts). The bot side fetches GET /state again only
// when stateSeq changes (client.ts), so a served link counts its state messages; GET /state serves
// rawState.
export interface ServedGuildLink extends GuildLink {
  rawState(): { json: string; at: number } | null;
  stateSeq(): number;
}

export interface ServedGameLink extends GameLink {
  readonly guilds: ReadonlyMap<string, ServedGuildLink>;
}

// The in-process link adds the operator actions of gamelink/main.ts (signals, not Discord).
export interface LocalGuildLink extends ServedGuildLink {
  // Logs the tab out, then a new supervisor logs it in after reloginDelayMs (SIGHUP).
  relog(firstLoginDelayMs?: number): Promise<boolean>;
  // Drops the gateway socket of the proxy and connects again (SIGUSR1).
  reconnectProxy(): void;
}

export interface LocalGameLink extends ServedGameLink {
  readonly guilds: ReadonlyMap<string, LocalGuildLink>;
}

/** SIGHUP: every tab logs out and logs in again (staggered via nextFirstLoginAt). One failing guild does not stop the others. */
export async function relogAll(
  link: LocalGameLink,
  log: (line: string) => void,
  startDelay: () => number = () => reloginDelayMs(),
  now: () => number = Date.now,
): Promise<void> {
  let prevLoginAt: number | null = null;
  const scheduled = [...link.guilds.values()].map(g => {
    const loginAt = nextFirstLoginAt(prevLoginAt, now(), startDelay());
    prevLoginAt = loginAt;
    return { g, delayMs: Math.max(0, loginAt - now()) };
  });
  await Promise.all(scheduled.map(async ({ g, delayMs }) => {
    const out = await g.relog(delayMs).catch(err => { log(`[${g.name}] relog failed: ${errText(err)}`); return false; });
    log(`[${g.name}] ${out ? 'logged out; the login follows' : 'logout did not finish; the login follows'}`);
  }));
}

/** SIGUSR1: every proxy drops its gateway socket and connects again. */
export function reconnectAll(link: LocalGameLink, log: (line: string) => void): void {
  for (const g of link.guilds.values()) {
    try { g.reconnectProxy(); } catch (err) { log(`[${g.name}] proxy reconnect failed: ${errText(err)}`); }
  }
}

export const FRAME_FRESH_MS = 15_000;
// The tab reason while the tab is out of the game after logout() and before login().
export const LOGGED_OUT_REASON = 'logged out on request';
export const TOKEN_MIN_CHARS = 32;

// The token file holds one line. Error messages never contain the token.
export function readTokenFile(path: string, read: (p: string) => string = p => readFileSync(p, 'utf8')): string {
  let text: string;
  try {
    text = read(path);
  } catch {
    throw new Error('GAMELINK_TOKEN_FILE cannot be read');
  }
  const token = text.trim();
  if (token.length < TOKEN_MIN_CHARS || /\s/.test(token)) throw new Error(`GAMELINK_TOKEN_FILE must hold one token of at least ${TOKEN_MIN_CHARS} characters`);
  return token;
}

export interface LocalGuildSpec {
  name: string;
  game: Config;
}

export const SHUTDOWN_LOGOUT_MS = 10_000;
export const STOP_PART_DEADLINE_MS = 2_500;

export interface LocalLinkDeps {
  sweep?: () => number;
  launch?: (opts: { executablePath?: string }) => Promise<ProfiledBrowser>;
  openCardTab?: typeof openCardTab;
  openGameTab?: typeof openGameTab;
  startProxy?: typeof startProxy;
  shutdownLogoutMs?: number;
  stopPartTimeoutMs?: number;
  supervisorCheckMs?: number;
  now?: () => number;
  onBrowser?: (pb: ProfiledBrowser) => void;
}

export interface LocalLinkOptions {
  guilds: LocalGuildSpec[];
  idleGuard: boolean;
  cards: boolean;
  log(line: string): void;
  // The wait before the first login of each tab. Default reloginDelayMs: 20 to 30 s.
  startDelay?: () => number;
  // Called when the browser stops by itself (a crash, an OOM kill). Every tab is then dead, so
  // the caller exits and systemd starts a new browser.
  onBrowserGone?: () => void;
  signal?: AbortSignal;
  deps?: LocalLinkDeps;
}

// Launches one browser for all guilds, with its profile on tmpfs, and starts the parts of each guild.
export async function openLocalGameLink(opts: LocalLinkOptions): Promise<LocalGameLink> {
  if (opts.signal?.aborted) throw new Error('aborted');
  const swept = (opts.deps?.sweep ?? sweepStaleProfiles)();
  if (swept > 0) opts.log(`removed ${swept} browser profile(s) left by an earlier run`);
  const first = opts.guilds[0]!.game;

  let aborted = false;
  let onAbort: (() => void) | null = null;
  const abortPromise = opts.signal
    ? new Promise<never>((_, reject) => {
        onAbort = () => { aborted = true; reject(new Error('aborted')); };
        if (opts.signal!.aborted) onAbort();
        else opts.signal!.addEventListener('abort', onAbort, { once: true });
      })
    : null;
  abortPromise?.catch(() => {});

  const launchFn = opts.deps?.launch ?? ((o: { executablePath?: string }) => launchBrowserWithProfile(o));
  const pbPromise = launchFn(first.chromePath ? { executablePath: first.chromePath } : {});
  let pb: ProfiledBrowser;
  try {
    pb = abortPromise ? await Promise.race([pbPromise, abortPromise]) : await pbPromise;
  } catch (err) {
    pbPromise.then(p => p.close().catch(() => {}), () => {});
    if (onAbort && opts.signal) opts.signal.removeEventListener('abort', onAbort);
    throw err;
  }
  if (aborted || opts.signal?.aborted) {
    if (onAbort && opts.signal) opts.signal.removeEventListener('abort', onAbort);
    await pb.close().catch(() => {});
    throw new Error('aborted');
  }

  opts.deps?.onBrowser?.(pb);
  opts.log(pb.profile.onTmpfs ? 'browser profile on tmpfs' : (pb.profile.shmWarning ?? 'WARNING: /dev/shm is missing; the browser profile is on disk'));
  const initialPages = typeof pb.browser.pages === 'function' ? await pb.browser.pages().catch(() => []) : [];
  let started = false;
  let browserGone = false;
  pb.onGone(() => {
    browserGone = true;
    opts.log('the browser stopped by itself');
    if (started) opts.onBrowserGone?.();
  });
  let cards: CardTab | null = null;
  const guilds = new Map<string, LocalGuildLink>();
  const pendingCleanups: Promise<void>[] = [];
  const stopPartTimeoutMs = opts.deps?.stopPartTimeoutMs ?? STOP_PART_DEADLINE_MS;
  const closeAll = async () => {
    await bounded(Promise.allSettled(pendingCleanups), stopPartTimeoutMs);
    await Promise.all([...guilds.values()].map(g => g.close().catch(err => opts.log(`[${g.name}] stop failed: ${errText(err)}`))));
    await bounded(cards?.close(), stopPartTimeoutMs);
    await pb.close().catch(() => {});
  };
  try {
    if (opts.cards) {
      const cardTabFn = opts.deps?.openCardTab ?? openCardTab;
      const cardP = cardTabFn(pb.browser, { iconHost: new URL(first.botPageUrl).origin })
        .catch(err => { opts.log(`card tab not open, posts go without cards: ${errText(err)}`); return null; });
      const cardCleanupP = cardP.then(c => {
        if (!cards && (aborted || opts.signal?.aborted)) return bounded(c?.close(), stopPartTimeoutMs).then(() => {});
      }, () => {});
      pendingCleanups.push(cardCleanupP);
      cards = abortPromise ? await Promise.race([cardP, abortPromise]) : await cardP;
    }
    const startDelay = opts.startDelay ?? (() => reloginDelayMs());
    const subscribers = new Set<(event: GameLinkEvent) => void>();
    const emitEvent = (guild: string, type: GameLinkEventKind) => {
      if (subscribers.size === 0) return;
      const ev: GameLinkEvent = { type, guild, at: (opts.deps?.now ?? Date.now)() };
      for (const cb of [...subscribers]) {
        try { cb(ev); } catch { /* a failing listener must not break gamelink */ }
      }
    };
    let prevLoginAt: number | null = null;
    for (const g of opts.guilds) {
      if (aborted || opts.signal?.aborted) throw new Error('aborted');
      const log = (line: string) => opts.log(`[${g.name}] ${line}`);
      const loginAt: number = nextFirstLoginAt(prevLoginAt, Date.now(), startDelay());
      prevLoginAt = loginAt;
      log(`game server ${g.game.serverHost}, proxy port ${g.game.proxyPort}, first login in ${Math.round((loginAt - Date.now()) / 1000)} s`);
      const guildP = startLocalGuild(pb, cards, g, opts.idleGuard, loginAt, log, opts.deps, opts.signal, kind => emitEvent(g.name, kind), startDelay);
      const guildCleanupP = guildP.then(lg => {
        if (!guilds.has(g.name) && (aborted || opts.signal?.aborted)) {
          return lg.close().catch(err => opts.log(`[${g.name}] stop failed: ${errText(err)}`));
        }
      }, () => {});
      pendingCleanups.push(guildCleanupP);
      const lg = abortPromise ? await Promise.race([guildP, abortPromise]) : await guildP;
      guilds.set(g.name, lg);
    }
    for (const p of initialPages) {
      if (!p.isClosed?.() && p.url?.() === 'about:blank') {
        await p.close().catch(() => {});
      }
    }
    if (browserGone || pb.browser.connected === false) {
      throw new Error('browser exited during startup');
    }
    started = true;
    let closing: Promise<void> | null = null;
    return {
      guilds,
      browserConnected: () => !browserGone && pb.browser.connected !== false,
      browserPid: () => pb.browser.process?.()?.pid ?? null,
      subscribe(cb) {
        subscribers.add(cb);
        return () => { subscribers.delete(cb); };
      },
      async forceClose() {
        await (pb.forceKill ? pb.forceKill() : pb.close()).catch(() => {});
      },
      close() {
        return (closing ??= closeAll());
      },
    };
  } catch (err) {
    aborted = true;
    await closeAll();
    throw err;
  } finally {
    if (onAbort && opts.signal) opts.signal.removeEventListener('abort', onAbort);
  }
}

async function startLocalGuild(
  pb: ProfiledBrowser,
  cards: CardTab | null,
  g: LocalGuildSpec,
  idleGuard: boolean,
  firstLoginAt: number,
  log: (line: string) => void,
  deps?: LocalLinkDeps,
  signal?: AbortSignal,
  emitEvent: (kind: GameLinkEventKind) => void = () => {},
  reloginDelay: () => number = () => reloginDelayMs(),
): Promise<LocalGuildLink> {
  const now = deps?.now ?? Date.now;
  const bootToken = randomBytes(24).toString('base64url');
  let tab: GameTab | null = null;
  let sup: Supervisor | null = null;
  let proxy: ProxyHandle | null = null;
  const UNPARSED = Symbol('unparsed');
  const withBank = createBankMemory();
  let lastRawState: string | null = null;
  let lastParsedState: unknown = UNPARSED;
  let lastStateAt = 0;
  let stateSeq = 0;
  let frames: FrameStore | null = null;
  let newSupervisor: ((startDelayMs: number) => Supervisor) | null = null;
  const logoutCapMs = deps?.shutdownLogoutMs ?? SHUTDOWN_LOGOUT_MS;
  const stopPartTimeoutMs = deps?.stopPartTimeoutMs ?? STOP_PART_DEADLINE_MS;

  const stopParts = async () => {
    await bounded(sup?.stop(), stopPartTimeoutMs);
    if (tab) {
      const out = (await bounded(tab.logout(logoutCapMs), logoutCapMs)) ?? false;
      log(out ? 'logged out of the game' : 'logout did not finish');
    }
    await bounded(proxy?.stop(), stopPartTimeoutMs);
    await bounded(tab?.close(), stopPartTimeoutMs);
  };

  try {
    const gameTabFn = deps?.openGameTab ?? openGameTab;
    tab = await gameTabFn({ browser: pb.browser, botPageUrl: g.game.botPageUrl, account: g.game.account.name, password: g.game.account.password, fps: g.game.fps, deferLogin: true });
    if (signal?.aborted) throw new Error('aborted');
    // The source checks that the tab is still in the game after each capture.
    // Only latest() is served to Discord cards; keeping 3 frames avoids pinning 12 PNGs per guild in RAM.
    frames = createFrameStore({ source: tab, keep: 3, log, now, onFrame: () => emitEvent('frame') });
    const store = frames;
    const t = tab;
    newSupervisor = (startDelayMs: number) => createSupervisor({
      tab: t, idleGuard, log, startDelayMs,
      ...(deps?.supervisorCheckMs !== undefined ? { checkMs: deps.supervisorCheckMs } : {}),
      // The rig check runs once, after the first login; a failure turns frames off for this tab.
      onInGame: () => { void store.checkRig(); },
      onStatusChange: () => emitEvent('status'),
    });
    sup = newSupervisor(Math.max(0, firstLoginAt - Date.now()));
    sup.start();
    const startProxyFn = deps?.startProxy ?? startProxy;
    proxy = await startProxyFn({
      upstreamUrl: g.game.gatewayUrl,
      account: g.game.account.name,
      password: g.game.account.password,
      bootToken,
      listenPort: g.game.proxyPort,
      policy: createActionPolicy(),
      onRawState: (json, at) => {
        lastRawState = withBank(json);
        lastParsedState = UNPARSED;
        lastStateAt = at;
        stateSeq++;
        emitEvent('state');
      },
      onStatusChange: () => emitEvent('status'),
      log,
    });
    if (signal?.aborted) throw new Error('aborted');
  } catch (err) {
    await stopParts();
    throw err;
  }
  const gameTab = tab;
  let supervisor = sup;
  const makeSupervisor = newSupervisor!;
  const prx = proxy;
  const store = frames!;
  let closing: Promise<void> | null = null;
  let epoch = 0;
  let logoutInFlight = false;
  let postLogoutStatus: TabStatus | null = null;
  let loggedOutAt = 0;
  const currentTabStatus = (): TabStatus => postLogoutStatus ?? supervisor.status();
  let currentBootToken = bootToken;
  let frameInFlight: Promise<Uint8Array | null> | null = null;
  let onDemandFrame: StoredFrame | null = null;
  let portraitInFlight: Promise<Uint8Array | null> | null = null;
  let jobActive = false;
  let journalTail: Promise<void> = Promise.resolve();

  async function frame(): Promise<Uint8Array | null> {
    const f = store.latest();
    if (f && now() - f.at < FRAME_FRESH_MS) return f.png;
    if (store.disabled) return null;
    if (!store.active && onDemandFrame && now() - onDemandFrame.at < FRAME_FRESH_MS) return onDemandFrame.png;
    // Never an older picture: the caller takes this one as the view of now. latestFrame() has the last one with its time.
    if (currentTabStatus() !== 'in_game') return null;
    if (frameInFlight) return frameInFlight;
    const myEpoch = epoch;
    frameInFlight = (async () => {
      try {
        const png = await gameTab.frame('view');
        if (epoch !== myEpoch || closing) return null;
        const stillInGame = await gameTab.inGame().catch(() => false);
        if (epoch === myEpoch && !closing && stillInGame) {
          onDemandFrame = { at: now(), png };
          return png;
        }
        return null;
      } catch {
        return null;
      } finally {
        frameInFlight = null;
      }
    })();
    return frameInFlight;
  }

  return {
    name: g.name,
    account: g.game.account.name,
    serverHost: g.game.serverHost,
    proxyPort: prx.port,
    get bootToken() { return currentBootToken; },
    tabStatus: currentTabStatus,
    tabReason: () => (postLogoutStatus !== null ? LOGGED_OUT_REASON : supervisor.reason()),
    proxyStatus: () => prx.status(),
    auditStats: () => prx.auditStats?.() ?? { authFailures: 0, policyDenials: {}, connectionsRefused: 0, connectionsEvicted: 0, handshakeTimeouts: 0 },
    rawState: () => (lastRawState === null || lastRawState === 'null' ? null : { json: lastRawState, at: lastStateAt }),
    stateSeq: () => stateSeq,
    state: () => {
      if (lastParsedState !== UNPARSED) {
        return lastParsedState === null ? null : { state: lastParsedState, at: lastStateAt };
      }
      if (lastRawState === null || lastRawState === 'null') {
        lastParsedState = null;
        return null;
      }
      try {
        lastParsedState = JSON.parse(lastRawState);
      } catch {
        lastParsedState = null;
      }
      return lastParsedState === null ? null : { state: lastParsedState, at: lastStateAt };
    },
    latestFrame: () => store.latest(),
    frame,
    async chathead() {
      if (currentTabStatus() !== 'in_game' || !gameTab.chathead) return null;
      return gameTab.chathead();
    },
    async outfit() {
      if (currentTabStatus() !== 'in_game' || !gameTab.outfit) return null;
      return gameTab.outfit();
    },
    async quests() {
      if (currentTabStatus() !== 'in_game' || !gameTab.quests) return null;
      return gameTab.quests();
    },
    journal(name) {
      // One page at a time. A job and a logout wait for the page to close.
      const next = journalTail.then(() =>
        jobActive || logoutInFlight || closing || currentTabStatus() !== 'in_game' || !gameTab.journal ? null : gameTab.journal(name));
      journalTail = next.then(() => {}, () => {});
      return next;
    },
    async portrait() {
      if (currentTabStatus() !== 'in_game' || store.disabled) return null;
      if (portraitInFlight) return portraitInFlight;
      portraitInFlight = (async () => {
        try {
          const png = await gameTab.frame('portrait');
          return (await gameTab.inGame().catch(() => false)) ? png : null;
        } catch {
          return null;
        } finally {
          portraitInFlight = null;
        }
      })();
      return portraitInFlight;
    },
    framesActive: () => store.active,
    startFrames: () => { store.start(); emitEvent('status'); },
    stopFrames: () => { store.stop(); emitEvent('status'); },
    async setJobActive(active) {
      jobActive = active;
      if (active) await journalTail;
      // A job can end in that wait. The late start must not open the gate again.
      const jobActions = prx.setJobActive(jobActive);
      if (!active && prx.rotateBootToken) currentBootToken = prx.rotateBootToken();
      emitEvent('status');
      return { bootToken: currentBootToken, ...(typeof jobActions === 'number' ? { jobActions } : {}) };
    },
    actionsInFlight: () => prx.actionsInFlight(),
    waitIdle: timeoutMs => prx.waitIdle(timeoutMs),
    async drawCard(kind, data, frame) {
      if (!cards) return null;
      const resolved = frame === 'latest' ? (store.latest()?.png ?? null) : (frame ?? null);
      return cards.draw(kind, data, resolved && isCardFrame(resolved) ? resolved : null);
    },
    async logout() {
      const myEpoch = ++epoch;
      logoutInFlight = true;
      onDemandFrame = null;
      store.stop();
      try {
        await journalTail;
        await supervisor.stop();
        const out = await gameTab.logout().catch(() => false);
        if (out && epoch === myEpoch && !closing) {
          await gameTab.park?.().catch(() => {});
        }
        if (epoch === myEpoch && !closing) {
          if (out) {
            postLogoutStatus = 'out_of_game';
            loggedOutAt = now();
            prx.noteTabOutOfGame?.();
          }
          // The account may still be in the game: supervision (status, idle guard, relogin) goes on,
          // unless the game refused the login: that supervisor stays stopped until a relog.
          else if (postLogoutStatus === null && supervisor.status() !== 'login_refused') supervisor.start();
        }
        emitEvent('status');
        return out;
      } finally {
        if (epoch === myEpoch) logoutInFlight = false;
      }
    },
    async login() {
      if (closing || supervisor.status() === 'login_refused') return false;
      if (postLogoutStatus === null && !logoutInFlight) return true;
      epoch++;
      logoutInFlight = false;
      onDemandFrame = null;
      postLogoutStatus = null;
      // A session ended at the logout: the next login waits a relogin delay after it (docs/development.md).
      const delayMs = Math.max(0, loggedOutAt + reloginDelay() - now());
      log(`login requested; the login follows in ${Math.round(delayMs / 1000)} s`);
      supervisor = makeSupervisor(delayMs);
      sup = supervisor;
      supervisor.start();
      emitEvent('status');
      return true;
    },
    async relog(firstLoginDelayMs) {
      if (closing) return false;
      const myEpoch = ++epoch;
      logoutInFlight = false;
      onDemandFrame = null;
      await supervisor.stop();
      const out = await gameTab.logout().catch(() => false);
      if (closing || epoch !== myEpoch) return out;
      // A new supervisor also clears a refused login; its first login waits reloginDelayMs (or staggered delay).
      postLogoutStatus = null;
      supervisor = makeSupervisor(firstLoginDelayMs ?? reloginDelayMs());
      sup = supervisor;
      supervisor.start();
      emitEvent('status');
      return out;
    },
    reconnectProxy: () => prx.reconnect(),
    close() {
      if (closing) return closing;
      epoch++;
      onDemandFrame = null;
      store.stop();
      return (closing = stopParts());
    },
  };
}
