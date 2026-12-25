import { describe, expect, test } from 'bun:test';
import { compactState, createWakeCoordinator, FULL_INVENTORY_TEXT, parseNotesReviewHour, REVIEW_TEXT, reviewWindowStart, type CompactState, type WakeInput } from './wakes';

const MIN = 60_000;

const st = (over: Partial<CompactState> = {}): CompactState => ({
  hp: 40, maxHp: 40, x: 3200, z: 3200, plane: 0, level: 0, inCombat: false,
  skills: { Fishing: { level: 10, xp: 1200 } }, inventory: { 'Raw shrimps': 3 }, ...over,
});

const input = (over: Partial<WakeInput> = {}): WakeInput => ({
  guild: 'g1', now: 0, state: st(), instructionRunning: false, jobRunning: false, hasWaiting: false, dueTimers: [], budgetOk: true, ...over,
});

const types = (a: { type: string }[]) => a.map(x => x.type);

describe('compactState', () => {
  test('keeps hp, position, skills, inventory counts and combat', () => {
    const s = compactState({
      inGame: true,
      player: { hp: 5, maxHp: 10, worldX: 3222, worldZ: 3218, level: 0, combat: { inCombat: true } },
      skills: [{ name: 'Attack', level: 3, baseLevel: 2, experience: 150 }],
      inventory: [{ name: 'Coins', count: 10 }, { name: 'Coins', count: 5 }, { name: 'Bread', count: 1 }],
    } as never)!;
    expect(s).toEqual({ hp: 5, maxHp: 10, x: 3222, z: 3218, plane: 0, level: 0, inCombat: true, skills: { Attack: { level: 2, xp: 150 } }, inventory: { Coins: 15, Bread: 1 }, equipment: {}, slots: 3, bankOpen: false, xp: 150 });
    expect(compactState({ inGame: false, player: null } as never)).toBeNull();
    expect(compactState(null)).toBeNull();
    expect(compactState({
      inGame: true,
      player: { hp: 0, maxHp: 0, worldX: 3222, worldZ: 3218, level: 0 },
      skills: [{ name: 'Attack', level: 1, baseLevel: 1, experience: 0 }],
      inventory: [],
    } as never)).toBeNull();
    expect(compactState({
      inGame: true,
      player: { hp: 10, maxHp: 10, worldX: 3222, worldZ: 3218, level: 0 },
      skills: [{ name: 'Stat18', level: 1, baseLevel: 1, experience: 0 }],
      inventory: [],
    } as never)).toBeNull();
    expect(compactState({
      inGame: true,
      player: { hp: 10, maxHp: 10, worldX: 3222, worldZ: 3218, level: 0 },
      skills: [{ name: 'Attack', level: 0, baseLevel: 0, experience: 0 }],
      inventory: [],
    } as never)).toBeNull();
  });
});

describe('wake scheduler', () => {
  test('a waiting instruction gives no wake action (guild.ts starts it)', () => {
    const w = createWakeCoordinator();
    expect(w.tick(input({ hasWaiting: true }))).toEqual([]);
    expect(w.tick(input({ hasWaiting: true, instructionRunning: true }))).toEqual([]);
    expect(w.tick(input({ hasWaiting: true, budgetOk: false }))).toEqual([]);
  });

  test('a due timer wakes with its note as the instruction, user "timer", only when idle', () => {
    const w = createWakeCoordinator();
    const due = [{ id: 4, note: 'check the job' }];
    expect(w.tick(input({ dueTimers: due, instructionRunning: true }))).toEqual([]);
    expect(w.tick(input({ dueTimers: due, hasWaiting: true }))).toEqual([]);
    expect(w.tick(input({ dueTimers: due }))).toEqual([{ type: 'wake', kind: 'timer', user: 'timer', text: 'check the job', timerId: 4 }]);
  });

  test('low HP fires once below 30% and arms again after recovery', () => {
    const w = createWakeCoordinator();
    w.tick(input({ state: st({ hp: 40 }) }));
    const a = w.tick(input({ now: 1000, state: st({ hp: 10 }) }));
    expect(a.find(x => x.type === 'wake')).toMatchObject({ kind: 'trigger', trigger: 'low_hp', user: 'trigger' });
    expect(w.tick(input({ now: 2000, state: st({ hp: 9 }) })).some(x => x.type === 'wake')).toBe(false);
    w.tick(input({ now: 3000, state: st({ hp: 30 }) }));
    expect(w.tick(input({ now: 4000, state: st({ hp: 5 }) })).some(x => x.type === 'wake')).toBe(true);
  });

  test('death by HP 0 fires once; the respawn right after does not fire again', () => {
    const w = createWakeCoordinator();
    w.tick(input({ state: st({ hp: 10, inCombat: true }) }));
    const a = w.tick(input({ now: 1000, state: st({ hp: 0, inCombat: true }) }));
    expect(a.find(x => x.type === 'wake')).toMatchObject({ trigger: 'death' });
    const b = w.tick(input({ now: 3000, state: st({ hp: 40, x: 3222, z: 3218 }) }));
    expect(b.some(x => x.type === 'wake')).toBe(false);
  });

  test('a jump to the spawn point after combat counts as a death', () => {
    const w = createWakeCoordinator();
    w.tick(input({ state: st({ hp: 20, inCombat: true }) }));
    const a = w.tick(input({ now: 5000, state: st({ hp: 40, x: 3222, z: 3218 }) }));
    expect(a.find(x => x.type === 'wake')).toMatchObject({
      trigger: 'death',
      text: 'I think we died. I look at where we are and what is left.\nThe account respawned at the spawn point after combat. It probably died.',
    });
  });

  test('a trigger wake has a line for the players first, and the event keeps the bare fact', () => {
    const texts = (hp: number, now: number, w = createWakeCoordinator()) => {
      w.tick(input({ state: st({ hp: 40 }) }));
      return w.tick(input({ now, state: st({ hp }) })).map(x => (x.type === 'abort_job' ? '' : `${x.type}: ${x.text}`));
    };
    expect(texts(0, 1000)).toEqual(['event: The account died (HP 0).', 'wake: We died. I look at where we are and what is left.\nThe account died (HP 0).']);
    expect(texts(5, 1000)).toEqual(['event: HP is low: 5/40.', 'wake: Our health is low. I look after us first.\nHP is low: 5/40.']);
  });

  test('a death during a request wakes the AI after it with the same line for the players', () => {
    const w = createWakeCoordinator();
    w.tick(input({ state: st({ hp: 10 }), instructionRunning: true }));
    w.tick(input({ now: 1000, state: st({ hp: 0 }), instructionRunning: true }));
    expect(w.tick(input({ now: 2000, state: st({ hp: 40 }) })).find(x => x.type === 'wake'))
      .toMatchObject({ text: 'We died. I look at where we are and what is left.\nThe account died (HP 0).' });
  });

  test('a walk to the spawn point with no combat is not a death', () => {
    const w = createWakeCoordinator();
    w.tick(input({ state: st() }));
    expect(w.tick(input({ now: 5000, state: st({ x: 3222, z: 3218 }) })).some(x => x.type === 'wake')).toBe(false);
  });

  test('low HP in combat during a running job stops the job instead of a new wake', () => {
    const w = createWakeCoordinator();
    w.tick(input({ instructionRunning: true, jobRunning: true }));
    const a = w.tick(input({ now: 1000, instructionRunning: true, jobRunning: true, state: st({ hp: 5, inCombat: true }) }));
    expect(types(a)).toEqual(['event', 'abort_job']);
  });

  test('low HP out of combat (>= 15%) does not stop the job: it may be the walk away from danger', () => {
    const w = createWakeCoordinator();
    w.tick(input({ instructionRunning: true, jobRunning: true }));
    const a = w.tick(input({ now: 60_000, instructionRunning: true, jobRunning: true, state: st({ hp: 10, inCombat: false }) }));
    expect(types(a)).toEqual(['event']);
  });

  test('low HP job kill conflict: aborts only on critical <15% HP or fighting without food; hasFood=true >=15% lets protections eat', () => {
    // Fighting with hasFood=true and hp/maxHp >= 0.15 (10/40 = 0.25) -> emits alert event only, does NOT kill job.
    const wFood = createWakeCoordinator();
    wFood.tick(input({ instructionRunning: true, jobRunning: true }));
    const aFood = wFood.tick(input({ now: 1_000, instructionRunning: true, jobRunning: true, hasFood: true, state: st({ hp: 10, inCombat: true }) }));
    expect(types(aFood)).toEqual(['event']);

    // Fighting with hasFood=false and hp/maxHp >= 0.15 -> aborts job.
    const wNoFood = createWakeCoordinator();
    wNoFood.tick(input({ instructionRunning: true, jobRunning: true }));
    const aNoFood = wNoFood.tick(input({ now: 1_000, instructionRunning: true, jobRunning: true, hasFood: false, state: st({ hp: 10, inCombat: true }) }));
    expect(types(aNoFood)).toEqual(['event', 'abort_job']);

    // Critical emergency (< 15%, e.g. 5/40 = 0.125) aborts even when hasFood=true and out of combat.
    const wCrit = createWakeCoordinator();
    wCrit.tick(input({ instructionRunning: true, jobRunning: true }));
    const aCrit = wCrit.tick(input({ now: 1_000, instructionRunning: true, jobRunning: true, hasFood: true, state: st({ hp: 5, inCombat: false }) }));
    expect(types(aCrit)).toEqual(['event', 'abort_job']);

    // Death always aborts immediately even when hasFood=true.
    const wDead = createWakeCoordinator();
    wDead.tick(input({ instructionRunning: true, jobRunning: true }));
    const aDead = wDead.tick(input({ now: 1_000, instructionRunning: true, jobRunning: true, hasFood: true, state: st({ hp: 0, inCombat: false }) }));
    expect(types(aDead)).toEqual(['event', 'abort_job']);
  });

  test('watchdog: no progress for 5 minutes while a job runs stops the job', () => {
    const w = createWakeCoordinator();
    const run = (now: number, s = st()) => w.tick(input({ now, state: s, instructionRunning: true, jobRunning: true }));
    expect(run(0)).toEqual([]);
    expect(run(4 * MIN)).toEqual([]);
    expect(run(5 * MIN).find(x => x.type === 'abort_job')).toBeDefined();
    // It fires again only after another full period.
    expect(run(6 * MIN)).toEqual([]);
    // Progress resets the clock.
    expect(run(9 * MIN, st({ skills: { Fishing: { level: 10, xp: 1300 } } }))).toEqual([]);
    expect(run(13 * MIN, st({ skills: { Fishing: { level: 10, xp: 1300 } } }))).toEqual([]);
    expect(run(14 * MIN, st({ skills: { Fishing: { level: 10, xp: 1300 } } })).some(x => x.type === 'abort_job')).toBe(true);
  });

  test('the progress watchdog tells the AI that pacing inside a 4-tile area is no progress', () => {
    const w = createWakeCoordinator({ watchdogMs: 5 * MIN });
    const run = (now: number, x: number) => w.tick(input({ now, instructionRunning: true, jobRunning: true, state: st({ x }) }));
    run(0, 3200);
    run(2 * MIN, 3203);
    expect(run(5 * MIN, 3200).find(x => x.type === 'abort_job')).toEqual({
      type: 'abort_job',
      reason: 'No XP, inventory or floor change, and no move out of a 4-tile area, for 5 minutes',
    });
  });

  test('watchdog clock starts again with each new job', () => {
    const w = createWakeCoordinator({ watchdogMs: 2 * MIN });
    w.tick(input({ now: 0, jobRunning: true, instructionRunning: true }));
    w.tick(input({ now: 1 * MIN, jobRunning: false, instructionRunning: true }));
    expect(w.tick(input({ now: 2.5 * MIN, jobRunning: true, instructionRunning: true }))).toEqual([]);
    expect(w.tick(input({ now: 4.5 * MIN, jobRunning: true, instructionRunning: true })).some(x => x.type === 'abort_job')).toBe(true);
  });

  test('at most 6 timer and trigger wakes per hour per guild', () => {
    const w = createWakeCoordinator();
    const due = [{ id: 1, note: 'n' }];
    let wakes = 0;
    for (let i = 0; i < 10; i++) if (w.tick(input({ now: i * MIN, dueTimers: due })).some(x => x.type === 'wake')) wakes++;
    expect(wakes).toBe(6);
    expect(w.tick(input({ guild: 'g2', now: 10 * MIN, dueTimers: due })).some(x => x.type === 'wake')).toBe(true);
    expect(w.tick(input({ now: 61 * MIN, dueTimers: due })).some(x => x.type === 'wake')).toBe(true);
    // A trigger past the limit of death and low-HP wakes leaves an event and no wake.
    const v = createWakeCoordinator();
    let triggerWakes = 0;
    for (let i = 0; i < 6; i++) {
      if (v.tick(input({ now: i * 10, state: st({ hp: 5 }) })).some(x => x.type === 'wake')) triggerWakes++;
      v.tick(input({ now: i * 10 + 5, state: st({ hp: 40 }) }));
    }
    expect(triggerWakes).toBe(6);
    const t = v.tick(input({ now: 100, state: st({ hp: 5 }) }));
    expect(t.some(x => x.type === 'wake')).toBe(false);
    expect(t.find(x => x.type === 'event' && x.event === 'wake_skipped')).toEqual({
      type: 'event', event: 'wake_skipped', text: 'No wake for "low_hp": at most 6 death and low-HP wakes per hour.',
    });
  });

  test('timer wakes alone never use up the hourly room of low-HP and death wakes', () => {
    const w = createWakeCoordinator();
    const due = [{ id: 1, note: 'check again in 10 minutes' }];
    let timerWakes = 0;
    for (let i = 0; i < 6; i++) if (w.tick(input({ now: i * 9 * MIN, dueTimers: due })).some(x => x.type === 'wake')) timerWakes++;
    expect(timerWakes).toBe(6);
    expect(w.tick(input({ now: 55 * MIN, dueTimers: due })).some(x => x.type === 'wake')).toBe(false);
    const lowHp = w.tick(input({ now: 55 * MIN + 1, state: st({ hp: 8 }) }));
    expect(lowHp.find(x => x.type === 'wake')).toMatchObject({ kind: 'trigger', trigger: 'low_hp' });
    expect(lowHp.some(x => x.type === 'event' && x.event === 'wake_skipped')).toBe(false);
    w.tick(input({ now: 56 * MIN, state: st({ hp: 40 }) }));
    const death = w.tick(input({ now: 57 * MIN, state: st({ hp: 0 }) }));
    expect(death.find(x => x.type === 'wake')).toMatchObject({ kind: 'trigger', trigger: 'death' });
  });

  test('no wake when the budget is used up, but the trigger event is still kept', () => {
    const w = createWakeCoordinator();
    w.tick(input({ budgetOk: false }));
    const a = w.tick(input({ now: 1000, budgetOk: false, state: st({ hp: 5 }), dueTimers: [{ id: 1, note: 'n' }] }));
    expect(a.some(x => x.type === 'wake')).toBe(false);
    expect(a.filter(x => x.type === 'event').map(x => (x as { event: string }).event)).toEqual(['low_hp', 'wake_skipped']);
  });
});

describe('client death signal', () => {
  test('a new lastDeathTick wakes once; the respawn guess is off with the signal', () => {
    const w = createWakeCoordinator();
    w.tick(input({ now: 0, state: st({ deathTick: null }) }));
    const a = w.tick(input({ now: 1_000, state: st({ deathTick: 50 }) }));
    expect(a.filter(x => x.type === 'wake').map(x => (x as { trigger?: string }).trigger)).toEqual(['death']);
    expect(w.tick(input({ now: 2_000, state: st({ deathTick: 50 }) })).filter(x => x.type === 'wake')).toEqual([]);
    // Combat far away, then a jump to the spawn with the signal: no death guess.
    const v = createWakeCoordinator();
    v.tick(input({ now: 0, state: st({ inCombat: true, x: 3100, z: 3100, deathTick: null }) }));
    expect(v.tick(input({ now: 1_000, state: st({ x: 3222, z: 3218, deathTick: null }) })).filter(x => x.type === 'wake')).toEqual([]);
  });

  test('compactState keeps lastDeathTick', () => {
    const s = compactState({
      inGame: true,
      player: { hp: 1, maxHp: 1, worldX: 0, worldZ: 0, level: 0, combat: { inCombat: false }, lastDeathTick: 7 },
      skills: [{ name: 'Hitpoints', level: 10, baseLevel: 10, experience: 1154 }],
      inventory: [],
    } as never)!;
    expect(s.deathTick).toBe(7);
  });
});

describe('full inventory wake', () => {
  const full = (n = 28) => st({ slots: n });
  test('wakes once when the inventory gets full, again only after it had room, at most once per 30 min', () => {
    const w = createWakeCoordinator();
    expect(w.tick(input({ now: 0, state: full() }))).toEqual([{ type: 'wake', kind: 'trigger', user: 'trigger', text: FULL_INVENTORY_TEXT, trigger: 'inventory_full' }]);
    expect(w.tick(input({ now: 29 * MIN, state: full() }))).toEqual([]);
    // Still full after the cooldown: no new wake until the inventory had room.
    expect(w.tick(input({ now: 30 * MIN, state: full() }))).toEqual([]);
    w.tick(input({ now: 31 * MIN, state: full(20) }));
    expect(types(w.tick(input({ now: 32 * MIN, state: full() })))).toEqual(['wake']);
  });

  test('no wake with 27 slots, a job, an instruction, a waiting request or no budget', () => {
    const w = createWakeCoordinator();
    expect(w.tick(input({ state: full(27) }))).toEqual([]);
    expect(w.tick(input({ state: full(), jobRunning: true })).filter(x => x.type === 'wake')).toEqual([]);
    expect(w.tick(input({ state: full(), instructionRunning: true }))).toEqual([]);
    expect(w.tick(input({ state: full(), hasWaiting: true }))).toEqual([]);
    expect(w.tick(input({ state: full(), budgetOk: false }))).toEqual([]);
    expect(types(w.tick(input({ state: full() })))).toEqual(['wake']);
  });

  test('the rate limit skips it once per cooldown, with an event', () => {
    const w = createWakeCoordinator({ maxWakesPerHour: 0 });
    expect(w.tick(input({ now: 0, state: full() })).map(x => x.type === 'event' ? x.event : x.type)).toEqual(['wake_skipped']);
    expect(w.tick(input({ now: MIN, state: full() }))).toEqual([]);
  });
});

describe('daily notes review wake', () => {
  const H = 3_600_000;
  const DAY = 24 * H;
  const review = { type: 'wake', kind: 'review', user: 'review', text: REVIEW_TEXT } as const;
  test('parses NOTES_REVIEW_HOUR_UTC', () => {
    expect(parseNotesReviewHour(undefined)).toBeNull();
    expect(parseNotesReviewHour('')).toBeNull();
    expect(parseNotesReviewHour('4')).toBe(4);
    expect(() => parseNotesReviewHour('24')).toThrow(/NOTES_REVIEW_HOUR_UTC/);
    expect(() => parseNotesReviewHour('4.5')).toThrow(/NOTES_REVIEW_HOUR_UTC/);
  });

  test('the window starts at the hour today, or yesterday before the hour', () => {
    expect(reviewWindowStart(10 * DAY + 5 * H, 4)).toBe(10 * DAY + 4 * H);
    expect(reviewWindowStart(10 * DAY + 3 * H, 4)).toBe(9 * DAY + 4 * H);
  });

  test('off when no hour is set', () => {
    const w = createWakeCoordinator();
    expect(w.tick(input({ now: 10 * DAY + 5 * H, state: null }))).toEqual([]);
  });

  test('once a day at the hour, counted by the rate limit, not over a database record', () => {
    const w = createWakeCoordinator({ notesReviewHourUtc: 4, maxWakesPerHour: 1 });
    expect(w.tick(input({ now: 10 * DAY + 3 * H, state: null, lastReviewAt: 9 * DAY + 4 * H }))).toEqual([]);
    expect(w.tick(input({ now: 10 * DAY + 4 * H, state: null, lastReviewAt: 9 * DAY + 4 * H }))).toEqual([review]);
    // The review used the one wake of the hour: a due timer waits.
    expect(w.tick(input({ now: 10 * DAY + 4 * H + MIN, state: null, dueTimers: [{ id: 1, note: 'x' }] }))).toEqual([]);
    expect(w.tick(input({ now: 10 * DAY + 6 * H, state: null }))).toEqual([]);
    expect(types(w.tick(input({ now: 11 * DAY + 4 * H, state: null })))).toEqual(['wake']);
    // After a restart, the database record stops a second review on the same day.
    const v = createWakeCoordinator({ notesReviewHourUtc: 4 });
    expect(v.tick(input({ now: 10 * DAY + 8 * H, state: null, lastReviewAt: 10 * DAY + 4 * H }))).toEqual([]);
  });

  test('no review while a job, an instruction or a waiting request runs, or without budget', () => {
    const w = createWakeCoordinator({ notesReviewHourUtc: 0 });
    const now = 10 * DAY + H;
    expect(w.tick(input({ now, state: null, jobRunning: true }))).toEqual([]);
    expect(w.tick(input({ now, state: null, instructionRunning: true }))).toEqual([]);
    expect(w.tick(input({ now, state: null, budgetOk: false }))).toEqual([]);
    expect(w.tick(input({ now, state: null, hasWaiting: true }))).toEqual([]);
    expect(w.tick(input({ now, state: null }))).toEqual([review]);
  });

  test('watchdog resets when jobId changes between back-to-back jobs', () => {
    const w = createWakeCoordinator({ watchdogMs: 5 * MIN });
    const s = st({ x: 3200, z: 3200 });
    expect(w.tick(input({ now: 0, state: s, jobRunning: true, jobId: 1 }))).toEqual([]);
    expect(w.tick(input({ now: 5 * MIN, state: s, jobRunning: true, jobId: 2 }))).toEqual([]);
    expect(w.tick(input({ now: 10 * MIN, state: s, jobRunning: true, jobId: 2 })).map(a => a.type)).toEqual(['abort_job', 'event']);
  });

  test('blocked low_hp stays armed, suppresses wake_skipped spam for 5 min, and fires once unblocked', () => {
    const w = createWakeCoordinator();
    w.tick(input({ now: 0, budgetOk: false }));
    const first = w.tick(input({ now: 1_000, budgetOk: false, state: st({ hp: 5 }) }));
    expect(first.map(x => x.type === 'event' ? x.event : x.type)).toEqual(['low_hp', 'wake_skipped']);
    // 5 s later while still blocked: no spam.
    expect(w.tick(input({ now: 6_000, budgetOk: false, state: st({ hp: 5 }) }))).toEqual([]);
    // Once budget returns, low_hp is still armed and wakes immediately.
    const unblocked = w.tick(input({ now: 12_000, budgetOk: true, state: st({ hp: 5 }) }));
    expect(unblocked.find(x => x.type === 'wake')).toMatchObject({ trigger: 'low_hp' });
    // After waking, low_hp is disarmed until recovery.
    expect(w.tick(input({ now: 18_000, budgetOk: true, state: st({ hp: 5 }) }))).toEqual([]);

    // Cooldown allows another wake_skipped after 5 min.
    const v = createWakeCoordinator();
    v.tick(input({ now: 0, budgetOk: false }));
    expect(v.tick(input({ now: 1_000, budgetOk: false, state: st({ hp: 5 }) })).some(x => x.type === 'event' && x.event === 'wake_skipped')).toBe(true);
    expect(v.tick(input({ now: 4 * MIN, budgetOk: false, state: st({ hp: 5 }) }))).toEqual([]);
    expect(v.tick(input({ now: 1_000 + 5 * MIN, budgetOk: false, state: st({ hp: 5 }) })).some(x => x.type === 'event' && x.event === 'wake_skipped')).toBe(true);
  });

  test('clientDeath fires within deathCooldownMs when deathTick advances', () => {
    const w = createWakeCoordinator({ deathCooldownMs: 60_000 });
    w.tick(input({ now: 0, state: st({ deathTick: null }) }));
    const d1 = w.tick(input({ now: 1_000, state: st({ deathTick: 50 }) }));
    expect(d1.some(x => x.type === 'wake' && x.trigger === 'death')).toBe(true);
    // Same deathTick does not fire again.
    expect(w.tick(input({ now: 2_000, state: st({ deathTick: 50 }) }))).toEqual([]);
    // New deathTick within 60 s cooldown still fires.
    const d2 = w.tick(input({ now: 10_000, state: st({ deathTick: 75 }) }));
    expect(d2.some(x => x.type === 'wake' && x.trigger === 'death')).toBe(true);
  });

  test('dueTimers wait while a job is running', () => {
    const w = createWakeCoordinator();
    const due = [{ id: 9, note: 'check' }];
    expect(w.tick(input({ now: 0, jobRunning: true, dueTimers: due }))).toEqual([]);
    expect(w.tick(input({ now: 5_000, jobRunning: false, dueTimers: due }))).toEqual([{ type: 'wake', kind: 'timer', user: 'timer', text: 'check', timerId: 9 }]);
  });

  test('first boot before today review hour waits for today review hour instead of double-firing', () => {
    const w = createWakeCoordinator({ notesReviewHourUtc: 4 });
    // Boot at 03:00 UTC with no prior review (lastReviewAt: null): must not fire yesterday's 04:00 window.
    expect(w.tick(input({ now: 10 * DAY + 3 * H, state: null, lastReviewAt: null }))).toEqual([]);
    // Fires once when today's 04:00 UTC arrives.
    expect(w.tick(input({ now: 10 * DAY + 4 * H, state: null, lastReviewAt: null }))).toEqual([review]);
    expect(w.tick(input({ now: 10 * DAY + 5 * H, state: null, lastReviewAt: 10 * DAY + 4 * H }))).toEqual([]);
  });

  test('low_hp during instructionRunning event-only path is throttled, stays armed, and resets on rearm or death', () => {
    const w = createWakeCoordinator();
    w.tick(input({ now: 0, instructionRunning: true, jobRunning: false }));
    expect(w.tick(input({ now: 1_000, instructionRunning: true, jobRunning: false, state: st({ hp: 5 }) }))).toEqual([
      { type: 'event', event: 'low_hp', text: 'HP is low: 5/40.' },
    ]);
    // Repeated ticks while waiting on API or walking out of combat do not spam events.
    expect(w.tick(input({ now: 6_000, instructionRunning: true, jobRunning: false, state: st({ hp: 5 }) }))).toEqual([]);
    expect(w.tick(input({ now: 12_000, instructionRunning: true, jobRunning: true, state: st({ hp: 10, inCombat: false }) }))).toEqual([]);
    // Cooldown allows another event after 5 min.
    expect(w.tick(input({ now: 1_000 + 5 * MIN, instructionRunning: true, jobRunning: false, state: st({ hp: 5 }) }))).toEqual([
      { type: 'event', event: 'low_hp', text: 'HP is low: 5/40.' },
    ]);
    // Still armed when the instruction ends.
    const post = w.tick(input({ now: 2_000 + 5 * MIN, instructionRunning: false, jobRunning: false, state: st({ hp: 5 }) }));
    expect(post.find(x => x.type === 'wake')).toMatchObject({ kind: 'trigger', trigger: 'low_hp' });

    // Recovery above lowHpRearmFraction resets the event cooldown immediately.
    const v = createWakeCoordinator();
    v.tick(input({ now: 0, instructionRunning: true }));
    expect(v.tick(input({ now: 1_000, instructionRunning: true, state: st({ hp: 5 }) })).length).toBe(1);
    v.tick(input({ now: 2_000, instructionRunning: true, state: st({ hp: 20 }) }));
    expect(v.tick(input({ now: 3_000, instructionRunning: true, state: st({ hp: 5 }) }))).toEqual([
      { type: 'event', event: 'low_hp', text: 'HP is low: 5/40.' },
    ]);
    // Death also resets the event cooldown.
    v.tick(input({ now: 4_000, instructionRunning: true, state: st({ hp: 0 }) }));
    v.tick(input({ now: 5_000, instructionRunning: true, state: st({ hp: 40 }) }));
    expect(v.tick(input({ now: 6_000, instructionRunning: true, state: st({ hp: 5 }) }))).toEqual([
      { type: 'event', event: 'low_hp', text: 'HP is low: 5/40.' },
    ]);
  });

  test('A-04: latches pendingDeathWake during mid-LLM turn or wrappingUp abort and emits when !instructionRunning', () => {
    const w = createWakeCoordinator();
    w.tick(input({ now: 0, instructionRunning: true, jobRunning: false, state: st({ hp: 20 }) }));
    // Death during mid-LLM thinking (instructionRunning && !jobRunning).
    const mid = w.tick(input({ now: 1_000, instructionRunning: true, jobRunning: false, state: st({ hp: 0 }) }));
    expect(mid.some(a => a.type === 'wake')).toBe(false);
    expect(mid.some(a => a.type === 'event' && a.event === 'death')).toBe(true);
    // Once instruction ends, latched death wake fires even if another request waits.
    const post = w.tick(input({ now: 2_000, instructionRunning: false, jobRunning: false, hasWaiting: true, state: st({ hp: 40, x: 3222, z: 3218 }) }));
    expect(post.find(a => a.type === 'wake')).toMatchObject({ kind: 'trigger', trigger: 'death' });
    // Fires only once.
    expect(w.tick(input({ now: 3_000, instructionRunning: false, hasWaiting: true, state: st({ hp: 40, x: 3222, z: 3218 }) }))).toEqual([]);

    // Also latches when abort_job fires on a wrappingUp (cap-ending) turn.
    const v = createWakeCoordinator();
    v.tick(input({ now: 0, instructionRunning: true, jobRunning: true, state: st({ hp: 20 }) }));
    const wrap = v.tick(input({ now: 1_000, instructionRunning: true, jobRunning: true, wrappingUp: true, state: st({ hp: 0 }) }));
    expect(wrap.some(a => a.type === 'abort_job')).toBe(true);
    const wrapPost = v.tick(input({ now: 2_000, instructionRunning: false, jobRunning: false, state: st({ hp: 40, x: 3222, z: 3218 }) }));
    expect(wrapPost.find(a => a.type === 'wake')).toMatchObject({ kind: 'trigger', trigger: 'death' });
  });

  test('A-04: resetSession clears prev/lastCombatAt while transient state=null ticks preserve them', () => {
    const w = createWakeCoordinator();
    w.tick(input({ now: 0, state: st({ hp: 20, x: 3100, z: 3100, inCombat: true }) }));
    // Transient null state tick does NOT reset prev/lastCombatAt.
    expect(w.tick(input({ now: 1_000, state: null }))).toEqual([]);
    const respawn = w.tick(input({ now: 2_000, state: st({ hp: 40, x: 3222, z: 3218 }) }));
    expect(respawn.find(a => a.type === 'wake')).toMatchObject({ trigger: 'death' });

    // Explicit resetSession clears prev and lastCombatAt so relogin at spawn is not treated as a death.
    const v = createWakeCoordinator();
    v.tick(input({ now: 0, state: st({ hp: 20, x: 3100, z: 3100, inCombat: true }) }));
    v.resetSession('g1');
    const relog = v.tick(input({ now: 2_000, state: st({ hp: 40, x: 3222, z: 3218 }) }));
    expect(relog.some(a => a.type === 'wake')).toBe(false);
  });

  test('A-04: watchdog catches 2-4 tile pacing loops while allowing long travel', () => {
    const w = createWakeCoordinator({ watchdogMs: 5 * MIN });
    const run = (now: number, x: number, z: number) =>
      w.tick(input({ now, instructionRunning: true, jobRunning: true, state: st({ x, z }) }));
    expect(run(0, 3200, 3200)).toEqual([]);
    expect(run(1 * MIN, 3203, 3200)).toEqual([]);
    expect(run(2 * MIN, 3200, 3202)).toEqual([]);
    expect(run(4 * MIN, 3204, 3201)).toEqual([]);
    expect(run(5 * MIN, 3201, 3200).some(a => a.type === 'abort_job')).toBe(true);

    // Travelling > 4 tiles resets the watchdog clock.
    const t = createWakeCoordinator({ watchdogMs: 5 * MIN });
    expect(t.tick(input({ now: 0, instructionRunning: true, jobRunning: true, state: st({ x: 3200, z: 3200 }) }))).toEqual([]);
    expect(t.tick(input({ now: 4 * MIN, instructionRunning: true, jobRunning: true, state: st({ x: 3210, z: 3200 }) }))).toEqual([]);
    expect(t.tick(input({ now: 6 * MIN, instructionRunning: true, jobRunning: true, state: st({ x: 3211, z: 3200 }) }))).toEqual([]);
    expect(t.tick(input({ now: 9 * MIN, instructionRunning: true, jobRunning: true, state: st({ x: 3212, z: 3200 }) })).some(a => a.type === 'abort_job')).toBe(true);

    // Slow step-by-step travel across 20+ ticks (beyond old 16-sample ring) does not false-kill once span > 4.
    const slow = createWakeCoordinator({ watchdogMs: 5 * MIN });
    for (let i = 0; i < 20; i++) {
      expect(slow.tick(input({ now: i * 10_000, instructionRunning: true, jobRunning: true, state: st({ x: 3200, z: 3200 }) }))).toEqual([]);
    }
    expect(slow.tick(input({ now: 210_000, instructionRunning: true, jobRunning: true, state: st({ x: 3203, z: 3200 }) }))).toEqual([]);
    for (let i = 0; i < 20; i++) {
      expect(slow.tick(input({ now: 220_000 + i * 2_000, instructionRunning: true, jobRunning: true, state: st({ x: 3203, z: 3200 }) }))).toEqual([]);
    }
    // Moving to x=3205 gives span=5 from x=3200 and resets the watchdog clock cleanly.
    expect(slow.tick(input({ now: 299_000, instructionRunning: true, jobRunning: true, state: st({ x: 3205, z: 3200 }) }))).toEqual([]);
    expect(slow.tick(input({ now: 350_000, instructionRunning: true, jobRunning: true, state: st({ x: 3205, z: 3200 }) }))).toEqual([]);
  });

  test('watchdog reports repeated wall and tower circuits despite combat flicker, but allows detours and real gains', () => {
    const tower = [[2565,3356],[2563,3359],[2559,3356],[2565,3359],[2559,3356],[2559,3355],[2559,3357],[2565,3356],[2564,3353]];
    const wall = [[2552,3320],[2553,3320],[2552,3320],[2553,3320],[2555,3320]];
    const run = (tiles: number[][], gain = false, travel = false, newJob = false) => {
      const w = createWakeCoordinator();
      for (let i = 0; i < 25; i++) {
        const [x, z] = tiles[i % tiles.length]!;
        const state = st({ x: travel ? 2600 + i : x!, z: z!, inCombat: i % 2 === 0,
          inventory: { fish: gain ? Math.floor(i / 6) : 1 } });
        const actions = w.tick(input({ now: i * 5000, jobRunning: true, jobId: newJob ? Math.floor(i / 8) : 1,
          instructionRunning: true, state, activityKey: 'combat' + i }));
        const stop = actions.find(a => a.type === 'abort_job');
        if (stop) return stop.reason;
      }
      return '';
    };
    expect(run(tower)).toMatch(/watchdog.*2565,3356/i);
    expect(run(wall)).toContain('2552,3320');
    expect(run(tower, true)).toBe('');
    expect(run(tower, false, true)).toBe('');
    expect(run(tower, false, false, true)).toBe('');
    expect(run([[2600,3300],[2601,3300],[2602,3300], ...Array(25).fill([2603,3300])])).toBe('');
  });

  test('watchdog incorporates activityKey, bankOpen, equipment and REVIEW_TEXT checks list_scripts', () => {
    const w = createWakeCoordinator({ watchdogMs: 5 * MIN });
    expect(w.tick(input({ now: 0, instructionRunning: true, jobRunning: true, activityKey: 'bank:open', state: st({ bankOpen: true }) }))).toEqual([]);
    expect(w.tick(input({ now: 4 * MIN, instructionRunning: true, jobRunning: true, activityKey: 'shop:buy', state: st({ bankOpen: false }) }))).toEqual([]);
    // 4 min after activityKey change (t=8m total, 4m since t=4m): not killed yet.
    expect(w.tick(input({ now: 8 * MIN, instructionRunning: true, jobRunning: true, activityKey: 'shop:buy', state: st({ bankOpen: false }) }))).toEqual([]);
    // Equipment change also resets watchdog.
    expect(w.tick(input({ now: 8 * MIN + 1_000, instructionRunning: true, jobRunning: true, activityKey: 'shop:buy', state: st({ bankOpen: false, equipment: { 'Bronze sword': 1 } }) }))).toEqual([]);
    // 5 min of no change after equipment update aborts.
    expect(w.tick(input({ now: 13 * MIN + 1_000, instructionRunning: true, jobRunning: true, activityKey: 'shop:buy', state: st({ bankOpen: false, equipment: { 'Bronze sword': 1 } }) })).some(a => a.type === 'abort_job')).toBe(true);

    expect(REVIEW_TEXT).toContain('list_scripts');
    expect(REVIEW_TEXT).toContain('Do not edit scripts, run jobs, or take any game action.');
  });

  test('F-030: paused guild emits "the bot is paused." instead of blaming budget', () => {
    const w = createWakeCoordinator();
    w.tick(input({ now: 0, paused: true, budgetOk: true, state: st({ hp: 40 }) }));
    const onDeath = w.tick(input({ now: 1_000, paused: true, budgetOk: true, state: st({ hp: 0 }) }));
    expect(onDeath).toEqual([
      { type: 'event', event: 'death', text: 'The account died (HP 0).' },
      { type: 'event', event: 'wake_skipped', text: 'No wake for "death": the bot is paused.' },
    ]);
    // Full inventory, due timers, and review do not wake while paused.
    expect(w.tick(input({
      now: 2_000, paused: true, budgetOk: true,
      state: st({ hp: 40, slots: 28 }),
      dueTimers: [{ id: 1, note: 'ping' }],
    }))).toEqual([]);
  });
});

describe('autopilot wakes', () => {
  const AP = 'Autopilot run: shark-combo';
  const wakeOf = (a: ReturnType<ReturnType<typeof createWakeCoordinator>['tick']>) => a.filter(x => x.type === 'wake');

  test('queues an autopilot wake when nothing else waits', () => {
    const w = createWakeCoordinator();
    expect(wakeOf(w.tick(input({ autopilot: AP })))).toEqual([{ type: 'wake', kind: 'autopilot', user: 'autopilot', text: AP }]);
  });

  test('waits for waiting requests, due timers, a running instruction or job, and a pause', () => {
    const w = createWakeCoordinator();
    expect(wakeOf(w.tick(input({ autopilot: AP, hasWaiting: true })))).toEqual([]);
    expect(wakeOf(w.tick(input({ autopilot: AP, instructionRunning: true })))).toEqual([]);
    expect(wakeOf(w.tick(input({ autopilot: AP, jobRunning: true })))).toEqual([]);
    expect(wakeOf(w.tick(input({ autopilot: AP, paused: true })))).toEqual([]);
    const fired = wakeOf(w.tick(input({ autopilot: AP, dueTimers: [{ id: 4, note: 'check' }] })));
    expect(fired).toEqual([{ type: 'wake', kind: 'timer', user: 'timer', text: 'check', timerId: 4 }]);
  });

  test('a due timer that the hourly limit holds back keeps the autopilot waiting', () => {
    const w = createWakeCoordinator({ maxWakesPerHour: 1 });
    w.tick(input({ dueTimers: [{ id: 1, note: 'a' }] }));
    expect(wakeOf(w.tick(input({ now: MIN, autopilot: AP, dueTimers: [{ id: 2, note: 'b' }] })))).toEqual([]);
  });

  test('runs when the daily allowance blocks model wakes, and then ignores timers that cannot fire', () => {
    const w = createWakeCoordinator();
    expect(wakeOf(w.tick(input({ autopilot: AP, budgetOk: false, dueTimers: [{ id: 1, note: 'a' }] }))))
      .toEqual([{ type: 'wake', kind: 'autopilot', user: 'autopilot', text: AP }]);
  });

  test('a full inventory between autopilot runs wakes nobody but the autopilot', () => {
    const w = createWakeCoordinator();
    const full = st({ slots: 28 });
    expect(wakeOf(w.tick(input({ state: full, autopilot: AP })))).toEqual([{ type: 'wake', kind: 'autopilot', user: 'autopilot', text: AP }]);
    expect(wakeOf(createWakeCoordinator().tick(input({ state: full })))).toEqual([
      { type: 'wake', kind: 'trigger', user: 'trigger', text: FULL_INVENTORY_TEXT, trigger: 'inventory_full' },
    ]);
  });

  test('the daily review goes first, and the autopilot follows on a later tick', () => {
    const w = createWakeCoordinator({ notesReviewHourUtc: 0 });
    const now = 3_600_000;
    expect(wakeOf(w.tick(input({ now, autopilot: AP }))).map(a => a.type === 'wake' && a.kind)).toEqual(['review']);
    expect(wakeOf(w.tick(input({ now: now + MIN, autopilot: AP }))).map(a => a.type === 'wake' && a.kind)).toEqual(['autopilot']);
  });
});
