import { describe, expect, test } from 'bun:test';
import { LOGGED_OUT_REASON } from '../gamelink/link';
import type { InstructionRow } from '../orchestrator/db';
import { createIdleLogout, isResting, LOGIN_WAIT_MS, LOGOUT_RETRY_MS } from './idle-logout';

const MIN = 60_000;

function row(id: number, wake: InstructionRow['wake'] = 'instruction'): InstructionRow {
  return {
    id, guild: 'main', user: 'ann', userId: '1', text: 'chop trees', wake, status: 'waiting',
    createdAt: 0, startedAt: null, endedAt: null, summary: null, usd: 0,
  } as InstructionRow;
}

function fixture(opts: { idleMs?: number; logoutOk?: boolean; lastGameWakeEnd?: number } = {}) {
  let clock = 1_000_000;
  let status = 'in_game';
  let reason: string | null = null;
  let busy = false;
  let ahead = false;
  let releaseLogout: (() => void) | null = null;
  let holdLogout = false;
  const calls: string[] = [];
  const logs: string[] = [];
  const ended: { id: number; text: string }[] = [];
  const loginNotes: number[] = [];
  const idle = createIdleLogout({
    idleMs: opts.idleMs ?? 60 * MIN,
    lastGameWakeEnd: opts.lastGameWakeEnd ?? null,
    link: {
      tabStatus: () => status as never,
      tabReason: () => reason,
      logout: async () => {
        calls.push('logout');
        if (holdLogout) await new Promise<void>(r => { releaseLogout = r; });
        if (opts.logoutOk === false) return false;
        status = 'out_of_game';
        reason = LOGGED_OUT_REASON;
        return true;
      },
      login: async () => {
        calls.push('login');
        status = 'starting';
        reason = null;
        return true;
      },
    },
    working: () => busy,
    workAhead: () => ahead,
    log: l => logs.push(l),
    now: () => clock,
    endRow: (r, text) => ended.push({ id: r.id, text }),
    onLogin: r => loginNotes.push(r.id),
  });
  return {
    idle, calls, logs, ended, loginNotes,
    advance: (ms: number) => { clock += ms; },
    setStatus: (s: string, r: string | null = null) => { status = s; reason = r; },
    setBusy: (b: boolean) => { busy = b; },
    setAhead: (b: boolean) => { ahead = b; },
    holdLogout: () => { holdLogout = true; },
    releaseLogout: () => { holdLogout = false; releaseLogout?.(); },
  };
}

const settle = () => new Promise(r => setTimeout(r, 0));

describe('isResting', () => {
  test('is true only out of the game after a logout of the bot', () => {
    expect(isResting('out_of_game', LOGGED_OUT_REASON)).toBe(true);
    expect(isResting('out_of_game', null)).toBe(false);
    expect(isResting('out_of_game', 'gamelink does not answer')).toBe(false);
    expect(isResting('in_game', LOGGED_OUT_REASON)).toBe(false);
    expect(isResting('login_refused', LOGGED_OUT_REASON)).toBe(false);
  });
});

describe('idle logout', () => {
  test('an expired clock on restart still respects active and pending work', async () => {
    for (const active of [true, false]) {
      const fx = fixture({ idleMs: MIN, lastGameWakeEnd: 1 });
      fx.setBusy(active);
      fx.setAhead(!active);
      fx.idle.tick();
      fx.setBusy(false);
      fx.setAhead(false);
      fx.advance(MIN - 1);
      fx.idle.tick();
      expect(fx.calls).toEqual([]);
      fx.advance(1);
      fx.idle.tick();
      await settle();
      expect(fx.calls).toEqual(['logout']);
    }
  });

  test('invalid and future timestamps allow one full interval', () => {
    for (const lastGameWakeEnd of [NaN, -1, 2_000_000]) {
      const fx = fixture({ idleMs: MIN, lastGameWakeEnd });
      fx.idle.tick();
      expect(fx.calls).toEqual([]);
      fx.advance(MIN);
      fx.idle.tick();
      expect(fx.calls).toEqual(['logout']);
    }
  });

  test('logs the tab out once after the idle time with no work, and logs one line', async () => {
    const fx = fixture();
    fx.idle.tick();
    fx.advance(60 * MIN - 1);
    fx.idle.tick();
    expect(fx.calls).toEqual([]);
    fx.advance(1);
    fx.idle.tick();
    fx.idle.tick();
    await settle();
    expect(fx.calls).toEqual(['logout']);
    expect(fx.logs).toEqual(['idle logout: no work for 60 min, so the game tab logged out']);
    expect(fx.idle.resting()).toBe(true);
    fx.advance(120 * MIN);
    fx.idle.tick();
    await settle();
    expect(fx.calls).toEqual(['logout']);
  });

  test('work restarts the idle time, and IDLE_LOGOUT_MIN=0 turns the logout off', async () => {
    const fx = fixture();
    fx.advance(50 * MIN);
    fx.setBusy(true);
    fx.idle.tick();
    fx.setBusy(false);
    fx.advance(59 * MIN);
    fx.idle.tick();
    await settle();
    expect(fx.calls).toEqual([]);
    // Work that waits (a paused queue, a timer due soon) counts when the logout is due.
    fx.setAhead(true);
    fx.advance(MIN);
    fx.idle.tick();
    await settle();
    expect(fx.calls).toEqual([]);
    fx.setAhead(false);
    fx.advance(60 * MIN);
    fx.idle.tick();
    await settle();
    expect(fx.calls).toEqual(['logout']);

    const off = fixture({ idleMs: 0 });
    off.advance(48 * 60 * MIN);
    off.idle.tick();
    await settle();
    expect(off.calls).toEqual([]);
  });

  test('a tab that is not in the game is not logged out', async () => {
    const fx = fixture();
    fx.setStatus('reloading');
    fx.advance(61 * MIN);
    fx.idle.tick();
    await settle();
    expect(fx.calls).toEqual([]);
  });

  test('a logout that does not finish is tried again after LOGOUT_RETRY_MS', async () => {
    const fx = fixture({ logoutOk: false });
    fx.advance(60 * MIN);
    fx.idle.tick();
    await settle();
    expect(fx.calls).toEqual(['logout']);
    expect(fx.logs.at(-1)).toContain('did not finish');
    fx.advance(LOGOUT_RETRY_MS - 1);
    fx.idle.tick();
    await settle();
    expect(fx.calls).toEqual(['logout']);
    fx.advance(1);
    fx.idle.tick();
    await settle();
    expect(fx.calls).toEqual(['logout', 'logout']);
  });
});

describe('login before work', () => {
  test('a tab in the game, or one out of the game for another reason, holds nothing', () => {
    const fx = fixture();
    expect(fx.idle.hold(row(1))).toBe(false);
    fx.setStatus('out_of_game', 'Connecting to server...');
    expect(fx.idle.hold(row(1))).toBe(false);
    expect(fx.calls).toEqual([]);
  });

  test('a resting tab logs in for the next work, which waits until the tab is in the game', async () => {
    const fx = fixture();
    fx.setStatus('out_of_game', LOGGED_OUT_REASON);
    // The daily notes review has no game tools: it runs at once and logs nothing in.
    expect(fx.idle.hold(row(1, 'review'))).toBe(false);
    expect(fx.calls).toEqual([]);

    expect(fx.idle.hold(row(2))).toBe(true);
    await settle();
    expect(fx.calls).toEqual(['login']);
    expect(fx.loginNotes).toEqual([2]);
    expect(fx.logs).toEqual(['logging the game tab in for instruction 2 (instruction wake)']);
    fx.advance(20_000);
    fx.setStatus('reloading');
    expect(fx.idle.hold(row(2))).toBe(true);
    fx.advance(10_000);
    fx.setStatus('in_game');
    expect(fx.idle.hold(row(2))).toBe(false);
    expect(fx.calls).toEqual(['login']);
    expect(fx.logs.at(-1)).toBe('the game tab is in the game again after 30 s');
    // The login counts as work: no logout follows at once.
    fx.idle.tick();
    await settle();
    expect(fx.calls).toEqual(['login']);
  });

  test('timer, trigger and autopilot wakes log in too', async () => {
    for (const wake of ['timer', 'trigger', 'trigger_urgent', 'autopilot'] as const) {
      const fx = fixture();
      fx.setStatus('out_of_game', LOGGED_OUT_REASON);
      expect(fx.idle.hold(row(1, wake))).toBe(true);
      await settle();
      expect(fx.calls).toEqual(['login']);
      // Only a player request gets a note in the channel.
      expect(fx.loginNotes).toEqual([]);
    }
  });

  test('work waits while an idle logout runs, then logs in', async () => {
    const fx = fixture();
    fx.holdLogout();
    fx.advance(60 * MIN);
    fx.idle.tick();
    await settle();
    expect(fx.calls).toEqual(['logout']);
    expect(fx.idle.hold(row(1))).toBe(true);
    fx.releaseLogout();
    await settle();
    await settle();
    expect(fx.idle.hold(row(1))).toBe(true);
    await settle();
    expect(fx.calls).toEqual(['logout', 'login']);
  });

  test('without the game after LOGIN_WAIT_MS the work ends with a clear message, and the next work is not held', async () => {
    const fx = fixture();
    fx.setStatus('out_of_game', LOGGED_OUT_REASON);
    expect(fx.idle.hold(row(1))).toBe(true);
    await settle();
    fx.advance(LOGIN_WAIT_MS - 1);
    expect(fx.idle.hold(row(1))).toBe(true);
    expect(fx.ended).toEqual([]);
    fx.advance(1);
    expect(fx.idle.hold(row(1))).toBe(true);
    expect(fx.ended).toEqual([{ id: 1, text: 'The game did not log in within 90 s, so this did not start. Try again in a few minutes.' }]);
    expect(fx.logs.at(-1)).toBe('the game tab did not log in within 90 s; instruction 1 did not start');
    // The supervisor of gamelink goes on with the login; the next work runs as before the idle logout.
    expect(fx.idle.hold(row(2))).toBe(false);
    expect(fx.calls).toEqual(['login']);
  });

  test('a login whose request was cancelled meanwhile ends in tick, so a later idle logout still happens', async () => {
    const fx = fixture();
    fx.setStatus('out_of_game', LOGGED_OUT_REASON);
    expect(fx.idle.hold(row(1))).toBe(true);
    await settle();
    // The request leaves the queue; the tab comes into the game with no work.
    fx.setStatus('in_game');
    fx.advance(30_000);
    fx.idle.tick();
    expect(fx.logs.at(-1)).toBe('the game tab is in the game again after 30 s');
    fx.advance(60 * MIN);
    fx.idle.tick();
    await settle();
    expect(fx.calls).toEqual(['login', 'logout']);

    // The same when the tab does not come into the game: the wait ends after LOGIN_WAIT_MS.
    const stuck = fixture();
    stuck.setStatus('out_of_game', LOGGED_OUT_REASON);
    expect(stuck.idle.hold(row(1))).toBe(true);
    await settle();
    stuck.advance(LOGIN_WAIT_MS);
    stuck.idle.tick();
    expect(stuck.logs.at(-1)).toBe('the game tab did not log in within 90 s');
    stuck.setStatus('in_game');
    stuck.advance(60 * MIN);
    stuck.idle.tick();
    await settle();
    expect(stuck.calls).toEqual(['login', 'logout']);
  });

  test('a refused login ends the wait at once, so the existing alert and tab line apply', async () => {
    const fx = fixture();
    fx.setStatus('out_of_game', LOGGED_OUT_REASON);
    expect(fx.idle.hold(row(1))).toBe(true);
    await settle();
    fx.setStatus('login_refused', 'Invalid username or password.');
    expect(fx.idle.hold(row(1))).toBe(false);
    expect(fx.ended).toEqual([]);
  });

  test('a failed login request is logged, and the work still waits for its time limit', async () => {
    const fx = fixture();
    fx.setStatus('out_of_game', LOGGED_OUT_REASON);
    const failing = createIdleLogout({
      idleMs: 60 * MIN,
      link: {
        tabStatus: () => 'out_of_game',
        tabReason: () => LOGGED_OUT_REASON,
        logout: async () => true,
        login: async () => { throw new Error('gamelink socket: connect ENOENT'); },
      },
      working: () => false,
      workAhead: () => false,
      log: l => fx.logs.push(l),
      now: () => 0,
      endRow: () => {},
    });
    expect(failing.hold(row(1))).toBe(true);
    await settle();
    expect(fx.logs.at(-1)).toBe('login request failed: gamelink socket: connect ENOENT');
    expect(failing.hold(row(1))).toBe(true);
  });
});
