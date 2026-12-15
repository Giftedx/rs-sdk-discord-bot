// Idle logout of one guild: after IDLE_LOGOUT_MIN with no work, the bot asks gamelink to log the
// game tab out (POST /guilds/:name/logout). Gamelink then keeps the tab out, with no relogin, and
// reports it as out_of_game with the reason LOGGED_OUT_REASON ("resting"). Before the next work that
// needs the game, the bot asks for a login (POST /guilds/:name/login) and holds that work in the
// queue until the tab is in the game, for at most LOGIN_WAIT_MS.
import { LOGGED_OUT_REASON, type GuildLink } from '../gamelink/link';
import type { InstructionRow } from '../orchestrator/db';
import { errText } from '../shared/runtime';

/** The longest wait for the game after a login request: the relogin delay (20 to 30 s) and the login itself. */
export const LOGIN_WAIT_MS = 90_000;
/** The channel note when a player request logs a resting account in. */
export const LOGIN_NOTE = 'The account is resting (logged out while idle). Logging in now; your request starts in about a minute.';
/** The wait before a new try when an idle logout did not finish (for example in combat). */
export const LOGOUT_RETRY_MS = 5 * 60_000;

/** True while the tab is out of the game after a logout that the bot asked for. */
export function isResting(status: string, reason: string | null | undefined): boolean {
  return status === 'out_of_game' && reason === LOGGED_OUT_REASON;
}

export interface IdleLogoutDeps {
  /** IDLE_LOGOUT_MIN in ms. 0: no idle logout (a tab that is resting still logs in for work). */
  idleMs: number;
  /** Restore idle time after a restart. A new guild gets a full idle interval. */
  lastGameWakeEnd?: number | null;
  link: Pick<GuildLink, 'tabStatus' | 'tabReason' | 'logout' | 'login'>;
  /** True while work runs: an instruction or a job, or an autopilot is on. Each tick: keep it free of database queries. */
  working(): boolean;
  /** True when work waits: a row in the queue, or a timer due within idleMs. Only when a logout is due. */
  workAhead(now: number): boolean;
  log(line: string): void;
  now(): number;
  /** Ends a held row that cannot start, with a message for the channel. */
  endRow(row: InstructionRow, text: string): void;
  /** A login started for this row. */
  onLogin?(row: InstructionRow): void;
  /** The tab logged out, or a login started or ended. */
  onChange?(): void;
}

export interface IdleLogout {
  /** Once per poller tick: logs the tab out after idleMs with no work. */
  tick(now?: number): void;
  /** True when this row must wait in the queue for the game. Asks for a login when the tab rests. */
  hold(row: InstructionRow): boolean;
  /** True while the tab rests after an idle logout. */
  resting(): boolean;
}

export function createIdleLogout(d: IdleLogoutDeps): IdleLogout {
  const started = d.now();
  let lastBusyAt = d.lastGameWakeEnd != null && Number.isSafeInteger(d.lastGameWakeEnd)
    && d.lastGameWakeEnd > 0 && d.lastGameWakeEnd <= started ? d.lastGameWakeEnd : started;
  let loggingOut: Promise<void> | null = null;
  let loginSince: number | null = null;

  const resting = () => isResting(d.link.tabStatus(), d.link.tabReason());

  /** Ends a login wait when the tab is in the game or the game refused the login. True when no wait is left. */
  function loginEnded(now: number, status: string): boolean {
    if (loginSince === null) return true;
    if (status === 'in_game') {
      d.log(`the game tab is in the game again after ${Math.round((now - loginSince) / 1000)} s`);
      loginSince = null;
      lastBusyAt = now;
      return true;
    }
    // The tab line and the login alert tell the rest.
    if (status === 'login_refused') {
      loginSince = null;
      return true;
    }
    return false;
  }

  function tick(now = d.now()): void {
    if (!loginEnded(now, d.link.tabStatus())) {
      // A held row ends its own wait in hold(). With no work left (the request was cancelled), end it here.
      if (now - loginSince! < LOGIN_WAIT_MS || d.workAhead(now)) return;
      d.log(`the game tab did not log in within ${Math.round(LOGIN_WAIT_MS / 1000)} s`);
      loginSince = null;
      lastBusyAt = now;
    }
    if (d.idleMs <= 0 || loggingOut) return;
    if (d.working()) {
      lastBusyAt = now;
      return;
    }
    if (now - lastBusyAt < d.idleMs || d.link.tabStatus() !== 'in_game') return;
    // A row that waits (paused, or over the spend cap) or a timer that is due soon needs the game.
    if (d.workAhead(now)) {
      lastBusyAt = now;
      return;
    }
    const mins = Math.round((now - lastBusyAt) / 60_000);
    const failed = (why: string) => {
      d.log(`idle logout did not finish (${why}); next try in ${Math.round(LOGOUT_RETRY_MS / 60_000)} min`);
      lastBusyAt = d.now() - d.idleMs + LOGOUT_RETRY_MS;
    };
    loggingOut = d.link.logout()
      .then(
        ok => {
          if (ok) d.log(`idle logout: no work for ${mins} min, so the game tab logged out`);
          else failed('the account stayed in the game');
        },
        err => failed(errText(err)),
      )
      .finally(() => {
        loggingOut = null;
        d.onChange?.();
      });
  }

  function hold(row: InstructionRow): boolean {
    // The daily notes review has no game tools (src/orchestrator/wakes.ts REVIEW_TEXT).
    if (row.wake === 'review') return false;
    if (loggingOut) return true;
    const now = d.now();
    const status = d.link.tabStatus();
    if (loginSince !== null) {
      if (loginEnded(now, status)) return false;
      if (now - loginSince < LOGIN_WAIT_MS) return true;
      loginSince = null;
      d.log(`the game tab did not log in within ${Math.round(LOGIN_WAIT_MS / 1000)} s; instruction ${row.id} did not start`);
      d.endRow(row, `The game did not log in within ${Math.round(LOGIN_WAIT_MS / 1000)} s, so this did not start. Try again in a few minutes.`);
      d.onChange?.();
      return true;
    }
    if (!isResting(status, d.link.tabReason())) return false;
    loginSince = now;
    d.log(`logging the game tab in for instruction ${row.id} (${row.wake} wake)`);
    void d.link.login().then(
      ok => { if (!ok) d.log('gamelink did not take the login request'); },
      err => d.log(`login request failed: ${errText(err)}`),
    );
    if (row.wake === 'instruction') d.onLogin?.(row);
    d.onChange?.();
    return true;
  }

  return { tick, hold, resting };
}
