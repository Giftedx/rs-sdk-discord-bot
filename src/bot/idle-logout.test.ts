import { describe, expect, test } from 'bun:test';
import { LOGGED_OUT_REASON } from '../gamelink/link';
import type { InstructionRow } from '../orchestrator/db';
import { createIdleLogout, isResting, LOGIN_WAIT_MS, LOGOUT_RETRY_MS, OUT_NOTE, OUT_WAIT_MS, REFUSED_TEXT, RESTING_NOTE, STARTING_NOTE } from './idle-logout';

const MIN = 60_000;

function row(id: number, wake: InstructionRow['wake'] = 'instruction'): InstructionRow {
  return {
    id, guild: 'main', user: 'ann', userId: '1', text: 'chop trees', wake, status: 'waiting',
    createdAt: 0, startedAt: null, endedAt: null, summary: null, usd: 0,
  } as InstructionRow;
}

function fixture(opts: { idleMs?: number; logoutOk?: boolean; loginOk?: boolean; lastGameWakeEnd?: number } = {}) {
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
  const notes: string[] = [];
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
        if (opts.loginOk === false) return false;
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
    onWait: note => notes.push(note),
  });
  return {
    idle, calls, logs, ended, notes,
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
  test('a tab in the game holds nothing', () => {
    const fx = fixture();
    expect(fx.idle.hold(row(1))).toBe(false);
    expect([fx.calls, fx.notes, fx.ended]).toEqual([[], [], []]);
  });

  test('work waits for a tab that logs in, reloads or lost the game, with one note for a player request', () => {
    for (const [status, reason, note] of [
      ['starting', null, STARTING_NOTE], ['reloading', null, OUT_NOTE], ['out_of_game', 'Connecting to server...', OUT_NOTE],
    ] as const) {
      const fx = fixture();
      fx.setStatus(status, reason);
      // A timer waits too, but nobody has to read about it.
      expect(fx.idle.hold(row(1, 'timer'))).toBe(true);
      expect(fx.notes).toEqual([]);
      expect(fx.idle.hold(row(2))).toBe(true);
      expect(fx.idle.hold(row(2))).toBe(true);
      expect(fx.notes).toEqual([note]);
      // The supervisor of gamelink brings the tab back by itself.
      expect(fx.calls).toEqual([]);
      // The daily notes review has no game tools, so it runs at once.
      expect(fx.idle.hold(row(3, 'review'))).toBe(false);
      fx.setStatus('in_game');
      expect(fx.idle.hold(row(2))).toBe(false);
      expect(fx.ended).toEqual([]);
    }
  });

  test('the word for work that does not start fits what happened to it, and who asked', () => {
    const fx = fixture();
    fx.setStatus('out_of_game');
    fx.idle.tick();
    fx.advance(OUT_WAIT_MS);
    const cut = { ...row(1), startedAt: 5 };
    for (const r of [row(2), cut, row(3, 'timer')]) expect(fx.idle.hold(r)).toBe(true);
    const out = 'I have been out of the game for 15 minutes, so';
    expect(fx.ended).toEqual([
      { id: 2, text: `${out} this did not start. Ask again when the status card says Ready.` },
      { id: 1, text: `${out} I could not go on with this. Ask again when the status card says Ready.` },
      { id: 3, text: `${out} this did not start.` },
    ]);
  });

  test('closed() says why no work can start, and nothing while work can still wait', () => {
    const fx = fixture();
    expect(fx.idle.closed()).toBeNull();
    fx.setStatus('out_of_game');
    expect(fx.idle.closed()).toBeNull();
    fx.advance(OUT_WAIT_MS - 1);
    expect(fx.idle.closed()).toBeNull();
    fx.advance(1);
    expect(fx.idle.closed()).toStartWith('I have been out of the game for 15 minutes');
    fx.setStatus('login_refused');
    expect(fx.idle.closed()).toBe(REFUSED_TEXT);
    fx.setStatus('in_game');
    expect(fx.idle.closed()).toBeNull();
    // A rest is no outage, however long it takes.
    fx.setStatus('out_of_game', LOGGED_OUT_REASON);
    fx.advance(10 * OUT_WAIT_MS);
    expect(fx.idle.closed()).toBeNull();
  });

  test('after OUT_WAIT_MS out of the game the work ends with a message, and later requests end at once', () => {
    const fx = fixture();
    fx.setStatus('out_of_game', 'Connection lost.');
    fx.idle.tick();
    fx.advance(OUT_WAIT_MS - 1);
    expect(fx.idle.hold(row(1))).toBe(true);
    expect(fx.ended).toEqual([]);
    fx.advance(1);
    expect(fx.idle.hold(row(1))).toBe(true);
    expect(fx.ended).toEqual([{ id: 1, text: 'I have been out of the game for 15 minutes, so this did not start. Ask again when the status card says Ready.' }]);
    fx.advance(25 * MIN);
    fx.idle.tick();
    expect(fx.idle.hold(row(2))).toBe(true);
    expect(fx.ended[1]!.text).toStartWith('I have been out of the game for 40 minutes');
    // Back in the game, the count starts again.
    fx.setStatus('in_game');
    fx.idle.tick();
    fx.setStatus('reloading');
    expect(fx.idle.hold(row(3))).toBe(true);
    expect(fx.ended).toHaveLength(2);
    expect(fx.notes).toEqual([OUT_NOTE, OUT_NOTE]);
  });

  test('the rest itself does not count as time out of the game', async () => {
    const fx = fixture();
    // The tab is out of the game for a moment before gamelink gives the reason.
    fx.setStatus('out_of_game');
    fx.idle.tick();
    fx.setStatus('out_of_game', LOGGED_OUT_REASON);
    fx.idle.tick();
    fx.advance(8 * 60 * MIN);
    fx.idle.tick();
    expect(fx.idle.hold(row(1))).toBe(true);
    await settle();
    expect(fx.ended).toEqual([]);
    expect(fx.calls).toEqual(['login']);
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
    expect(fx.notes).toEqual([RESTING_NOTE]);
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
      expect(fx.notes).toEqual([]);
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

  test('a login that gamelink did not take is asked again after LOGIN_WAIT_MS, until OUT_WAIT_MS', async () => {
    const fx = fixture({ loginOk: false });
    fx.setStatus('out_of_game', LOGGED_OUT_REASON);
    fx.setAhead(true);
    expect(fx.idle.hold(row(1))).toBe(true);
    await settle();
    expect(fx.logs.at(-1)).toBe('gamelink did not take the login request');
    fx.advance(LOGIN_WAIT_MS - 1);
    expect(fx.idle.hold(row(1))).toBe(true);
    expect(fx.calls).toEqual(['login']);
    fx.advance(1);
    fx.idle.tick();
    expect(fx.idle.hold(row(1))).toBe(true);
    expect(fx.calls).toEqual(['login', 'login']);
    expect(fx.notes).toEqual([RESTING_NOTE]);
    fx.advance(OUT_WAIT_MS - LOGIN_WAIT_MS);
    fx.idle.tick();
    expect(fx.idle.hold(row(1))).toBe(true);
    expect(fx.ended.map(e => e.id)).toEqual([1]);
    // With the queue empty the account rests on, and the next request starts a new login.
    fx.setAhead(false);
    fx.idle.tick();
    expect(fx.idle.hold(row(2))).toBe(true);
    expect(fx.ended).toHaveLength(1);
    expect(fx.calls).toEqual(['login', 'login', 'login']);
  });

  test('a login whose request was cancelled meanwhile counts as work, so the idle logout comes a full interval later', async () => {
    const fx = fixture();
    fx.setStatus('out_of_game', LOGGED_OUT_REASON);
    expect(fx.idle.hold(row(1))).toBe(true);
    await settle();
    // The request leaves the queue; the tab comes into the game with no work.
    fx.setStatus('in_game');
    fx.advance(30_000);
    fx.idle.tick();
    expect(fx.logs.at(-1)).toBe('the game tab is in the game again after 30 s');
    fx.advance(60 * MIN - 1);
    fx.idle.tick();
    await settle();
    expect(fx.calls).toEqual(['login']);
    fx.advance(1);
    fx.idle.tick();
    await settle();
    expect(fx.calls).toEqual(['login', 'logout']);
  });

  test('a refused login ends the work at once: only an operator can help', async () => {
    const fx = fixture();
    fx.setStatus('out_of_game', LOGGED_OUT_REASON);
    expect(fx.idle.hold(row(1))).toBe(true);
    await settle();
    fx.setStatus('login_refused', 'Invalid username or password.');
    expect(fx.idle.hold(row(1))).toBe(true);
    expect(fx.ended).toEqual([{ id: 1, text: REFUSED_TEXT }]);
    expect(fx.logs.at(-1)).toBe('instruction 1 did not start: the game tab is login_refused');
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
