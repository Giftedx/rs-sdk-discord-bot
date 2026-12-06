// Keeps one game tab in the game. Each check reads inGame(). If the tab is out of the game
// for longer than outGraceMs, the supervisor waits reloginDelayMs() (always more than 10 s)
// times a back-off factor and reloads the page. After n failed reloads in a row the factor is
// min(2^(n-1), 16); it is 1 again when the tab is in the game. With startDelayMs set, the tab
// opened without a login, and the supervisor makes the first login after that delay.
// The login message of the client changes the plan: a refused login stops all retries
// (status login_refused); "RuneScape has been updated!" reloads the page at once, one time.
// With the idle guard on, it resets the idle timer of the client on each check, so that a
// waiting account is not logged out after 10 minutes.
import { errText } from '../shared/runtime';

export const RELOGIN_BASE_MS = 20_000;
export const RELOGIN_JITTER_MS = 10_000;

/** Wait before a new login after a game session ended (>10 s, jittered). */
export function reloginDelayMs(random: () => number = Math.random): number {
  const r = Math.min(Math.max(random(), 0), 1);
  return RELOGIN_BASE_MS + Math.floor(r * RELOGIN_JITTER_MS);
}

export interface SupervisedTab {
  inGame(): Promise<boolean>;
  loggedIn?(): Promise<boolean>;
  keepAlive(): Promise<void>;
  reload(opts?: { ignoreCache?: boolean }): Promise<void>;
  // The login message of the client, or null.
  loginMessage?(): Promise<string | null>;
}

export interface SupervisorOptions {
  tab: SupervisedTab;
  idleGuard: boolean;
  checkMs?: number;            // default 5_000
  outGraceMs?: number;         // default 60_000: the time a login or a map load can take
  reloginDelay?: () => number; // default reloginDelayMs
  // Set when the tab opened without a login: the time from creation to the first login.
  startDelayMs?: number;
  // Called each time the tab comes into the game.
  onInGame?: () => void;
  onStatusChange?: (status: TabStatus) => void;
  now?: () => number;
  log?: (line: string) => void;
}

export type TabStatus = 'starting' | 'in_game' | 'out_of_game' | 'reloading' | 'login_refused';

export interface Supervisor {
  status(): TabStatus;
  // The last login message of the client while out of the game; null in the game.
  reason(): string | null;
  // One check. The timer calls it; tests call it directly.
  check(): Promise<void>;
  // Stops the timer. Resolves when a check that already runs has finished, so that the caller
  // can log out with no reload still in flight.
  stop(): Promise<void>;
  // Starts the timer.
  start(): void;
}

export const MAX_BACKOFF_FACTOR = 16;
export const FIRST_LOGIN_GAP_MS = 15_000;

export type LoginClass = 'refused' | 'updated' | 'other';

// The texts come from the login responses in the client (Client.ts, loginMes1 and loginMes2).
export function classifyLoginMessage(text: string | null): LoginClass | null {
  const t = (text ?? '').trim().toLowerCase();
  if (!t) return null;
  if (
    t.includes('invalid username or password')
    || t.includes('account has been disabled')
    || t.includes('need a members account')
    || t.includes('standing in a members-only area')
  ) return 'refused';
  // Response 6. Not response 14 ("The server is being updated."): that one asks for a wait.
  if (t.includes('has been updated')) return 'updated';
  return 'other';
}

export function backoffFactor(failedReloads: number): number {
  return failedReloads <= 0 ? 1 : Math.min(2 ** (failedReloads - 1), MAX_BACKOFF_FACTOR);
}

// The time of the first login of the next tab: its own delay, and at least gapMs after the
// first login of the tab before it.
export function nextFirstLoginAt(prevAt: number | null, nowMs: number, delayMs: number, gapMs = FIRST_LOGIN_GAP_MS): number {
  const own = nowMs + delayMs;
  return prevAt === null ? own : Math.max(own, prevAt + gapMs);
}

export function createSupervisor(opts: SupervisorOptions): Supervisor {
  const checkMs = opts.checkMs ?? 5_000;
  const outGraceMs = opts.outGraceMs ?? 60_000;
  const reloginDelay = opts.reloginDelay ?? (() => reloginDelayMs());
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => {});

  let status: TabStatus = 'starting';
  const setStatus = (next: TabStatus) => {
    if (status === next) return;
    status = next;
    try { opts.onStatusChange?.(next); } catch { /* a failing listener must not stop the supervisor */ }
  };
  let reason: string | null = null;
  let firstLoginAt: number | null = opts.startDelayMs === undefined ? null : now() + Math.max(0, opts.startDelayMs);
  let outSince: number | null = null;
  let reloadAt: number | null = null;
  let failedReloads = 0;
  let updateReloaded = false;
  let busy = false;
  let stopped = false;
  let inFlight: Promise<void> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  async function reload(line: string, reloadOpts?: { ignoreCache?: boolean }): Promise<void> {
    if (stopped) return;
    setStatus('reloading');
    log(line);
    try {
      await (reloadOpts ? opts.tab.reload(reloadOpts) : opts.tab.reload());
    } catch (err) {
      setStatus('out_of_game');
      log(`reload failed: ${errText(err)}`);
    }
    // Give the new page a full grace time before the next reload.
    outSince = now();
    reloadAt = null;
  }

  async function readMessage(): Promise<string | null> {
    if (!opts.tab.loginMessage) return null;
    try {
      return await opts.tab.loginMessage();
    } catch {
      return null;
    }
  }

  function check(): Promise<void> {
    if (busy || stopped || status === 'login_refused') return inFlight ?? Promise.resolve();
    busy = true;
    inFlight = runCheck().finally(() => { busy = false; inFlight = null; });
    return inFlight;
  }

  async function runCheck(): Promise<void> {
    if (firstLoginAt !== null) {
      if (now() < firstLoginAt) return;
      firstLoginAt = null;
      await reload('first login of the game tab');
      return;
    }
    let inGame = false;
    try {
      inGame = await opts.tab.inGame();
    } catch {
      inGame = false;   // a page that is loading or closed counts as out of the game
    }
    if (stopped) return;
    const t = now();
    if (inGame) {
      const wasInGame = status === 'in_game';
      setStatus('in_game');
      reason = null;
      outSince = null;
      reloadAt = null;
      failedReloads = 0;
      updateReloaded = false;
      if (!wasInGame) {
        log('game tab is in the game');
        try { opts.onInGame?.(); } catch { /* a failing hook must not stop the supervisor */ }
      }
      if (opts.idleGuard) await opts.tab.keepAlive().catch(() => {});
      return;
    }
    if (outSince === null) outSince = t;
    if (status === 'in_game') {
      // Map/floor loads briefly drop sceneState below 2 while gameClient.ingame stays true.
      const stillLoggedIn = opts.tab.loggedIn ? await opts.tab.loggedIn().catch(() => false) : false;
      if (stopped) return;
      if (stillLoggedIn && t - outSince < outGraceMs) {
        if (opts.idleGuard) await opts.tab.keepAlive().catch(() => {});
        return;
      }
      setStatus('out_of_game');
      log('game tab left the game');
    } else if (status === 'reloading') { setStatus('out_of_game'); }

    const message = await readMessage();
    if (stopped) return;
    const cls = classifyLoginMessage(message);
    if (cls !== null) reason = message!.trim().slice(0, 200);
    if (cls === 'refused') {
      setStatus('login_refused');
      if (timer) { clearInterval(timer); timer = null; }
      log(`the game refused the login (${reason}); no more retries until gamelink restarts`);
      return;
    }
    if (cls === 'updated' && !updateReloaded) {
      updateReloaded = true;
      failedReloads++;
      await reload('the game was updated; reloading the game tab now for the new client', { ignoreCache: true });
      return;
    }

    if (t - outSince < outGraceMs) return;
    if (reloadAt === null) {
      const wait = reloginDelay() * backoffFactor(failedReloads);
      reloadAt = t + wait;
      setStatus('out_of_game');
      log(`game tab out of the game for ${Math.round((t - outSince) / 1000)} s; reload in ${Math.round(wait / 1000)} s`);
      return;
    }
    if (t < reloadAt) return;
    failedReloads++;
    await reload('reloading the game tab');
  }

  return {
    status: () => status,
    reason: () => reason,
    check,
    start() {
      stopped = false;
      if (timer) return;
      timer = setInterval(() => { void check(); }, checkMs);
      void check();
    },
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
      return inFlight ?? Promise.resolve();
    },
  };
}
