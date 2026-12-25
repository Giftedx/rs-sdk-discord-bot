// The account of one guild comes and goes: it rests when nobody plays, and work waits until it is back.
// After IDLE_LOGOUT_MIN with no work, the bot asks gamelink to log the game tab out
// (POST /guilds/:name/logout). Gamelink then keeps the tab out, with no relogin, and reports it as
// out_of_game with the reason LOGGED_OUT_REASON ("resting"). Work for a resting account asks for a
// login (POST /guilds/:name/login).
// Work that needs the game starts only while the tab is in the game. During a login, a reload or an
// outage of the game server it keeps its place in the queue, because a job without the game fails and
// still costs model turns. After OUT_WAIT_MS out of the game, or when the game refuses the login, it
// ends with a message.
import { LOGGED_OUT_REASON, type GuildLink } from '../gamelink/link';
import type { InstructionRow } from '../orchestrator/db';
import { errText } from '../shared/runtime';

/** The time that one login request gets: the relogin delay (20 to 30 s) and the login itself. Then the bot asks again. */
export const LOGIN_WAIT_MS = 90_000;
/** Work waits this long for an account that is out of the game. The supervisor of gamelink tries a login at least every 9 minutes. */
export const OUT_WAIT_MS = 15 * 60_000;
/** The channel notes when a player request waits for the game. */
export const RESTING_NOTE = 'I was resting, so I log in now. Your request starts in about a minute.';
export const STARTING_NOTE = 'I am logging in to the game. Your request starts in about a minute.';
export const OUT_NOTE = 'I lost the connection to the game. Your request starts when I am back.';
export const REFUSED_TEXT = 'The game refuses my login, so this did not start. An operator has to check the account.';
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
  /** True when work waits: a row in the queue, or a timer due within idleMs. Only when a logout is due or a login did not start. */
  workAhead(now: number): boolean;
  log(line: string): void;
  now(): number;
  /** Ends a held row that cannot start, with a message for the channel. */
  endRow(row: InstructionRow, text: string): void;
  /** A player request waits for the game: the note for the channel. Once for each time out of the game. */
  onWait?(note: string): void;
  /** The tab logged out, or a login started or ended. */
  onChange?(): void;
}

export interface IdleLogout {
  /** Once per poller tick: logs the tab out after idleMs with no work. */
  tick(now?: number): void;
  /** True when this row does not start now: it waits for the game, or it ended with a message. Asks a resting tab for a login. */
  hold(row: InstructionRow): boolean;
  /** Why no work can start now, and none waits: the game refuses the login, or the account is out of it for too long. Else null. */
  closed(now?: number): string | null;
  /** True while the tab rests after an idle logout. */
  resting(): boolean;
}

export function createIdleLogout(d: IdleLogoutDeps): IdleLogout {
  const started = d.now();
  let lastBusyAt = d.lastGameWakeEnd != null && Number.isSafeInteger(d.lastGameWakeEnd)
    && d.lastGameWakeEnd > 0 && d.lastGameWakeEnd <= started ? d.lastGameWakeEnd : started;
  let loggingOut: Promise<void> | null = null;
  // Since when the tab is out of the game. A rest does not count, but a login for waiting work does.
  let outSince: number | null = null;
  let loginAskedAt: number | null = null;
  let noted = false;

  const resting = () => isResting(d.link.tabStatus(), d.link.tabReason());

  function look(now: number): string {
    const status = d.link.tabStatus();
    if (status === 'in_game') {
      if (loginAskedAt !== null) {
        d.log(`the game tab is in the game again after ${Math.round((now - outSince!) / 1000)} s`);
        lastBusyAt = now;
      }
      outSince = loginAskedAt = null;
      noted = false;
    } else if (!resting()) outSince ??= now;
    else if (loginAskedAt === null) outSince = null;
    return status;
  }

  function tick(now = d.now()): void {
    look(now);
    // Gamelink did not take the login, and the request left the queue meanwhile: the account rests on.
    if (loginAskedAt !== null && resting() && !d.workAhead(now)) {
      outSince = loginAskedAt = null;
      noted = false;
    }
    if (d.idleMs <= 0 || loggingOut) return;
    if (d.working()) {
      lastBusyAt = now;
      return;
    }
    if (now - lastBusyAt < d.idleMs || d.link.tabStatus() !== 'in_game') return;
    // A row that waits for the end of a pause, or a timer that is due soon, needs the game.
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

  function closed(now = d.now()): string | null {
    if (look(now) === 'login_refused') return REFUSED_TEXT;
    return outSince !== null && now - outSince >= OUT_WAIT_MS
      ? `I have been out of the game for ${Math.round((now - outSince) / 60_000)} minutes, so this did not start. Ask again when the status card says Ready.` : null;
  }

  function hold(row: InstructionRow): boolean {
    // The daily notes review has no game tools (src/orchestrator/wakes.ts REVIEW_TEXT).
    if (row.wake === 'review') return false;
    if (loggingOut) return true;
    const now = d.now();
    const status = look(now);
    if (status === 'in_game') return false;
    const why = closed(now);
    if (why) {
      d.log(`instruction ${row.id} did not start: the game tab is ${status}`);
      // A restart can cut a row that ran. And nobody asked for a timer or a safety check.
      const text = row.startedAt === null ? why : why.replace('this did not start', 'I could not go on with this');
      d.endRow(row, row.wake === 'instruction' || row.wake === 'continue' ? text : text.replace(/ Ask again.*$/, ''));
      d.onChange?.();
      return true;
    }
    outSince ??= now;
    if (!noted && row.wake === 'instruction') {
      noted = true;
      d.onWait?.(resting() ? RESTING_NOTE : status === 'starting' ? STARTING_NOTE : OUT_NOTE);
    }
    if (resting() && (loginAskedAt === null || now - loginAskedAt >= LOGIN_WAIT_MS)) {
      loginAskedAt = now;
      d.log(`logging the game tab in for instruction ${row.id} (${row.wake} wake)`);
      void d.link.login().then(
        ok => { if (!ok) d.log('gamelink did not take the login request'); },
        err => d.log(`login request failed: ${errText(err)}`),
      );
      d.onChange?.();
    }
    return true;
  }

  return { tick, hold, closed, resting };
}
