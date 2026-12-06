import { describe, expect, test } from 'bun:test';
import { backoffFactor, classifyLoginMessage, createSupervisor, nextFirstLoginAt, reloginDelayMs } from './supervisor';

function fakeTab(states: boolean[]) {
  const calls = { keepAlive: 0, reload: 0 };
  let i = 0;
  return {
    calls,
    tab: {
      inGame: async () => states[Math.min(i++, states.length - 1)] as boolean,
      keepAlive: async () => { calls.keepAlive++; },
      reload: async () => { calls.reload++; },
    },
  };
}

describe('supervisor', () => {
  test('in game with the idle guard on resets the idle timer', async () => {
    const f = fakeTab([true, true]);
    const s = createSupervisor({ tab: f.tab, idleGuard: true });
    await s.check();
    await s.check();
    expect(s.status()).toBe('in_game');
    expect(f.calls.keepAlive).toBe(2);
  });

  test('idle guard off sends no keepAlive', async () => {
    const f = fakeTab([true]);
    const s = createSupervisor({ tab: f.tab, idleGuard: false });
    await s.check();
    expect(f.calls.keepAlive).toBe(0);
  });

  test('reloads only after the grace time and the relogin wait', async () => {
    let t = 0;
    const f = fakeTab([true, false]);
    const s = createSupervisor({ tab: f.tab, idleGuard: false, outGraceMs: 60_000, reloginDelay: () => 20_000, now: () => t });
    await s.check();                 // in game
    t = 1_000; await s.check();      // out, grace starts
    expect(s.status()).toBe('out_of_game');
    t = 50_000; await s.check();     // still in grace
    expect(f.calls.reload).toBe(0);
    t = 61_000; await s.check();     // grace over, wait scheduled
    expect(f.calls.reload).toBe(0);
    t = 70_000; await s.check();     // wait not over
    expect(f.calls.reload).toBe(0);
    t = 81_000; await s.check();     // reload
    expect(f.calls.reload).toBe(1);
    t = 100_000; await s.check();    // new grace time after a reload
    expect(f.calls.reload).toBe(1);
  });

  test('stop() waits for a reload in flight, and a stopped supervisor reloads no more', async () => {
    let t = 0;
    let finish: () => void = () => {};
    let reloads = 0;
    let reloadDone = false;
    const s = createSupervisor({
      tab: {
        inGame: async () => false,
        keepAlive: async () => {},
        reload: () => { reloads++; return new Promise<void>(r => { finish = () => { reloadDone = true; r(); }; }); },
      },
      idleGuard: false, startDelayMs: 0, now: () => t,
    });
    const running = s.check();          // first login: the reload hangs
    expect(reloads).toBe(1);
    let stopped = false;
    const stopping = s.stop().then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);        // the reload is still in flight
    finish();
    await stopping;
    await running;
    expect(reloadDone).toBe(true);
    t = 1_000_000;
    await s.check();                    // stopped: no check, no reload
    expect(reloads).toBe(1);
  });

  test('an error from inGame counts as out of the game', async () => {
    const s = createSupervisor({
      tab: { inGame: async () => { throw new Error('page closed'); }, keepAlive: async () => {}, reload: async () => {} },
      idleGuard: false,
    });
    await s.check();
    expect(s.status()).toBe('starting');
  });

  test('back-off: delay * min(2^(n-1), 16) after n failed reloads; reset in the game', async () => {
    expect([0, 1, 2, 3, 4, 5, 6, 9].map(backoffFactor)).toEqual([1, 1, 2, 4, 8, 16, 16, 16]);
    let t = 0;
    let inGame = false;
    const reloads: number[] = [];
    const s = createSupervisor({
      tab: { inGame: async () => inGame, keepAlive: async () => {}, reload: async () => { reloads.push(t); } },
      idleGuard: false, outGraceMs: 10_000, reloginDelay: () => 20_000, now: () => t,
    });
    // Each round: the grace time ends, the wait is scheduled, then the reload comes.
    const round = async () => {
      const start = t;
      t = start + 10_000; await s.check();                  // grace over: wait scheduled
      const before = reloads.length;
      for (let i = 0; i < 400 && reloads.length === before; i++) { t += 1_000; await s.check(); }
      return reloads.at(-1)! - (start + 10_000);
    };
    await s.check();                                         // out since 0
    expect(await round()).toBe(20_000);                      // n = 0
    expect(await round()).toBe(20_000);                      // n = 1
    expect(await round()).toBe(40_000);                      // n = 2
    expect(await round()).toBe(80_000);                      // n = 3
    inGame = true; await s.check();
    expect(s.status()).toBe('in_game');
    inGame = false; await s.check();
    expect(await round()).toBe(20_000);                      // reset
  });

  test('start delay: no login before it, then one reload as the first login', async () => {
    let t = 1_000;
    const f = fakeTab([false]);
    const s = createSupervisor({ tab: f.tab, idleGuard: false, startDelayMs: 25_000, now: () => t });
    await s.check();
    t = 25_999; await s.check();
    expect(f.calls.reload).toBe(0);
    expect(s.status()).toBe('starting');
    t = 26_000; await s.check();
    expect(f.calls.reload).toBe(1);
    t = 30_000; await s.check();                             // in the new grace time
    expect(f.calls.reload).toBe(1);
  });

  test('first logins of several tabs are at least 15 s apart', () => {
    expect(nextFirstLoginAt(null, 0, 22_000)).toBe(22_000);
    expect(nextFirstLoginAt(22_000, 1_000, 20_000)).toBe(37_000);
    expect(nextFirstLoginAt(22_000, 10_000, 29_000)).toBe(39_000);
  });

  test('classifies the login messages of the client', () => {
    expect(classifyLoginMessage(' Invalid username or password.')).toBe('refused');
    expect(classifyLoginMessage('Your account has been disabled. Please check your message-centre for details.')).toBe('refused');
    expect(classifyLoginMessage('You need a members account to login to this world. Please subscribe, or use a different world.')).toBe('refused');
    expect(classifyLoginMessage('You are standing in a members-only area. To play on this world move to a free area first')).toBe('refused');
    expect(classifyLoginMessage('RuneScape has been updated! Please reload this page.')).toBe('updated');
    expect(classifyLoginMessage('The server is being updated. Please wait 1 minute and try again.')).toBe('other');
    expect(classifyLoginMessage('')).toBeNull();
    expect(classifyLoginMessage(null)).toBeNull();
  });

  test('a refused login stops all reloads and reports the reason', async () => {
    let t = 0;
    const f = fakeTab([false]);
    const lines: string[] = [];
    const s = createSupervisor({ tab: { ...f.tab, loginMessage: async () => 'Invalid username or password.' }, idleGuard: false, outGraceMs: 1_000, reloginDelay: () => 11_000, now: () => t, log: l => lines.push(l) });
    for (; t < 600_000; t += 5_000) await s.check();
    expect(f.calls.reload).toBe(0);
    expect(s.status()).toBe('login_refused');
    expect(s.reason()).toBe('Invalid username or password.');
    expect(lines.filter(l => l.includes('refused'))).toHaveLength(1);
  });

  test('an updated client reloads at once with ignoreCache, one time; then the normal back-off', async () => {
    let t = 0;
    const reloadCalls: (unknown | undefined)[] = [];
    const s = createSupervisor({
      tab: {
        inGame: async () => false,
        keepAlive: async () => {},
        reload: async o => { reloadCalls.push(o); },
        loginMessage: async () => 'RuneScape has been updated! Please reload this page.',
      },
      idleGuard: false, outGraceMs: 60_000, reloginDelay: () => 20_000, now: () => t,
    });
    await s.check();
    expect(reloadCalls).toEqual([{ ignoreCache: true }]);
    expect(s.reason()).toMatch(/updated/);
    t = 5_000; await s.check();
    expect(reloadCalls).toHaveLength(1);
    t = 60_000; await s.check();                             // grace over: wait scheduled
    t = 80_000; await s.check();
    expect(reloadCalls).toEqual([{ ignoreCache: true }, undefined]);
  });

  test('onInGame observes status === "in_game", and reload error resets status to out_of_game', async () => {
    const seen: string[] = [];
    let inGame = true;
    const s = createSupervisor({
      tab: {
        inGame: async () => inGame,
        keepAlive: async () => {},
        reload: async () => { throw new Error('nav failed'); },
      },
      idleGuard: false,
      outGraceMs: 0,
      reloginDelay: () => 0,
      now: () => 1_000,
      onInGame: () => { seen.push(s.status()); },
    });
    await s.check();
    expect(seen).toEqual(['in_game']);
    inGame = false;
    await s.check(); // schedules reload
    await s.check(); // triggers reload which throws
    expect(s.status()).toBe('out_of_game');
  });

  test('onInGame runs on each entry into the game; reason clears', async () => {
    let n = 0;
    const f = fakeTab([false, true, true, false, true]);
    const s = createSupervisor({ tab: { ...f.tab, loginMessage: async () => 'Connecting to server...' }, idleGuard: false, onInGame: () => { n++; } });
    await s.check();
    expect(s.reason()).toBe('Connecting to server...');
    for (let i = 0; i < 4; i++) await s.check();
    expect(n).toBe(2);
    expect(s.reason()).toBeNull();
  });

  test('reloginDelayMs is always above 10 s, from 20 s to 30 s, and varies', () => {
    for (const r of [0, 0.25, 0.5, 0.999999, 1, -1, 2]) {
      const d = reloginDelayMs(() => r);
      expect(d).toBeGreaterThan(10_000);
      expect(d).toBeGreaterThanOrEqual(20_000);
      expect(d).toBeLessThanOrEqual(30_000);
    }
    const values = new Set(Array.from({ length: 50 }, () => reloginDelayMs()));
    expect(values.size).toBeGreaterThan(1);
    expect(reloginDelayMs(() => 0)).not.toBe(reloginDelayMs(() => 0.5));
  });

  test('F-004: transitions reloading -> out_of_game on first !inGame check without logging left the game', async () => {
    let t = 0;
    const logs: string[] = [];
    const statuses: string[] = [];
    const f = fakeTab([false]);
    const s = createSupervisor({
      tab: f.tab,
      idleGuard: false,
      startDelayMs: 0,
      outGraceMs: 60_000,
      now: () => t,
      log: line => logs.push(line),
      onStatusChange: next => statuses.push(next),
    });
    await s.check(); // first login triggers reload -> status is 'reloading'
    expect(s.status()).toBe('reloading');
    t = 1_000;
    await s.check(); // !inGame while within 60s outGraceMs -> must transition to 'out_of_game' immediately
    expect(s.status()).toBe('out_of_game');
    expect(statuses).toEqual(['reloading', 'out_of_game']);
    expect(logs.some(l => l.includes('left the game'))).toBe(false);
  });

  test('tolerates transient map loads while loggedIn() is true, and transitions if stuck past outGraceMs', async () => {
    let t = 0;
    let inGame = true;
    let loggedIn = true;
    let keepAlives = 0;
    let reloads = 0;
    const logs: string[] = [];
    const statuses: string[] = [];
    const s = createSupervisor({
      tab: {
        inGame: async () => inGame,
        loggedIn: async () => loggedIn,
        keepAlive: async () => { keepAlives++; },
        reload: async () => { reloads++; inGame = true; loggedIn = true; },
      },
      idleGuard: true,
      outGraceMs: 60_000,
      reloginDelay: () => 20_000,
      now: () => t,
      log: line => logs.push(line),
      onStatusChange: next => statuses.push(next),
    });

    await s.check();
    expect(s.status()).toBe('in_game');
    expect(keepAlives).toBe(1);

    // Map/floor transition: inGame drops briefly, loggedIn stays true.
    inGame = false;
    t = 10_000;
    await s.check();
    expect(s.status()).toBe('in_game');
    expect(keepAlives).toBe(2);
    expect(statuses).toEqual(['in_game']);
    expect(logs.some(l => l.includes('left the game'))).toBe(false);

    // Map finishes loading: outSince resets cleanly.
    inGame = true;
    t = 15_000;
    await s.check();
    expect(s.status()).toBe('in_game');
    expect(statuses).toEqual(['in_game']);

    // Stuck loading for >= outGraceMs must still transition to out_of_game and reload.
    inGame = false;
    t = 20_000;
    await s.check();
    expect(s.status()).toBe('in_game');
    t = 80_000;
    await s.check();
    expect(s.status()).toBe('out_of_game');
    expect(logs.some(l => l.includes('left the game'))).toBe(true);
    t = 100_000;
    await s.check();
    expect(reloads).toBe(1);
  });
});
