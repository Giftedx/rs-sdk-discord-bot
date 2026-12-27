import { describe, expect, test } from 'bun:test';
import {
  baseSkillLevel,
  checked,
  checkJobActions,
  chooseDialog,
  talkThrough,
  climbStairs,
  currentHp,
  depositAllExcept,
  disembark,
  ensureBank,
  fail,
  hasTool,
  hpRatio,
  lootNearby,
  maxHp,
  messageTally,
  nearestBank,
  nearestSites,
  ok,
  openNearbyDoor,
  resolveDestination,
  SAFE_DESTINATIONS,
  safeWalkTo,
  sail,
  scanSummary,
  setJobDeadline,
  shouldWrapUp,
  skillLevel,
  timeLeftMs,
  waitTicks,
  waitUntil,
  walkRoute,
  walkExact,
  crossGuardedGate,
  crossTollGate,
  exitVarrockGate,
  questDialogue,
  withdrawItems,
  type HelperSdk,
} from './helpers';

const invItem = (slot: number, name: string, id = slot + 100) => ({
  slot,
  id,
  name,
  count: 1,
  optionsWithIndex: [{ text: 'Use', opIndex: 1 }],
});

const alivePlayer = () => ({
  name: 'p',
  combatLevel: 3,
  hp: 10,
  maxHp: 10,
  x: 0,
  z: 0,
  worldX: 3092,
  worldZ: 3243,
  level: 0,
  runEnergy: 100,
  runWeight: 0,
  animId: -1,
  spotanimId: -1,
  isDead: false,
  lifeId: 0,
  respawnCount: 0,
  lastDeathTick: null,
  combat: { inCombat: false, targetIndex: -1, targetType: 'none' as const, lastDamageTick: -1 },
});

describe('job route checks', () => {
  test('stops short paths before walking, but accepts nearby endpoints and complete routes', async () => {
    const player = { ...alivePlayer(), worldX: 2616, worldZ: 3333 };
    const end = { x: 2559, z: 3307 };
    const sdk = { getState: () => ({ player }), findPath: (x: number) => ({
      success: true, reachedDestination: x === end.x, waypoints: [end],
    }) };
    let calls = 0;
    const bot = { async walkTo(_x: number, _z: number, tolerance = 3) {
      calls++;
      player.worldX = end.x;
      player.worldZ = end.z;
      return { success: true, message: String(tolerance) };
    } };
    checkJobActions(bot, sdk);
    expect(await bot.walkTo(2530, 3305)).toMatchObject({ success: false, message: expect.stringContaining('2559,3307') });
    expect((await bot.walkTo(2530, 3305)).success).toBe(false);
    await expect(bot.walkTo(2530, 3305)).rejects.toThrow('Partial route');
    expect(calls).toBe(0);
    expect((await bot.walkTo(2558, 3307, 1)).success).toBe(true);
    expect((await bot.walkTo(2559, 3307, 0)).success).toBe(true);
    expect(calls).toBe(2);
  });

  test('repeated contested attacks stop even if ignored, but a success resets the count', async () => {
    const sdk = { getState: () => ({ player: alivePlayer() }) };
    const bot = { async attack(success: unknown) {
      return { success: Boolean(success), targetType: 'npc', message: 'busy', reason: 'already_in_combat' };
    } };
    checkJobActions(bot, sdk);
    for (const ok of [false, false, true, false, false, false]) await bot.attack(ok);
    await expect(bot.attack(false)).rejects.toThrow('already_in_combat');
  });
});

describe('quest dialogue', () => {
  const decline = "Oh, it's a rune shop. No thank you, then.";
  async function conversation(fault = '') {
    const player = alivePlayer();
    const npc = { name: 'Aubury', index: 42, reachable: true, optionsWithIndex: [{ text: 'Talk-to', opIndex: 1 }] };
    const clicks: string[] = [];
    let page = -1;
    const sdk: HelperSdk = {
      getInventory: () => [],
      getState: () => {
        const speaker = page === 2 ? player.name : fault === 'wrong speaker' ? 'Guard' : 'Aubury';
        const options = page === 1 ? ['Yes please!', fault === 'prefix' ? decline + ' Buy these.' : decline] : ['Click here to continue'];
        if (page === 1 && fault === 'duplicate') options.push(decline);
        return { player, nearbyNpcs: [npc], dialog: {
          isOpen: page >= 0 && page < (fault === 'no reply' ? 3 : 4),
          pageId: fault === 'stale' ? 'same' : String(page), isWaiting: false,
          allComponents: [{ text: speaker }, { text: 'Hello' }],
          options: options.map((text,i) => ({ text, index: i+1, componentId: 120+i })),
        } } as unknown as ReturnType<HelperSdk['getState']>;
      },
      sendInteractNpc: async (index, op) => {
        expect([index, op]).toEqual([42, 1]);
        page++;
        return { success: true, message: '' };
      },
      clickDialogByText: async pattern => {
        const matches = sdk.getState()!.dialog!.options.filter(o => pattern instanceof RegExp && pattern.test(o.text));
        expect(matches).toHaveLength(1);
        clicks.push(matches[0]!.text);
        page++;
        return { success: true, message: '' };
      },
      waitForTicks: async () => { if (fault === 'combat') player.combat.inCombat = true; },
    };
    const result = await questDialogue(sdk, { npc: 'aubury', choices: [decline.toLowerCase()] });
    return { clicks, ok: result.success };
  }
  test('requires an exact choice and a later reply from the named NPC before closure', async () => {
    const next = 'Click here to continue';
    expect(await conversation()).toEqual({ clicks: [next, decline, next, next], ok: true });
    expect((await conversation('no reply')).ok).toBe(false);
  });
  test('never guesses a choice or replays a stale page', async () => {
    for (const fault of ['prefix', 'duplicate', 'stale', 'wrong speaker', 'combat']) {
      const r = await conversation(fault);
      expect(r.ok).toBe(false);
      expect(r.clicks.length).toBeLessThanOrEqual(1);
      expect(r.clicks).not.toContain(decline);
    }
  });
});

test('westbound Varrock exit opens once from the east and requires the west tile without dialogue', async () => {
  for (const fault of ['', 'wrong side', 'stuck', 'dialogue', 'vial']) {
    const player = { ...alivePlayer(), worldX: fault === 'wrong side' ? 3263 : 3264, worldZ: 3405 };
    const gate = { id: 2050, name: 'Gate', x: 3264, z: 3405, level: 0, distance: 0,
      optionsWithIndex: [{ opIndex: 1, text: 'Open' }], options: ['Open'] };
    let clicks = 0;
    const sdk: HelperSdk = {
      getState: () => ({ player, nearbyLocs: [gate], dialog: { isOpen: clicks > 0 && fault === 'dialogue' } } as ReturnType<HelperSdk['getState']>),
      getInventory: () => fault === 'vial' ? [invItem(0, 'Liquid honey', 416)] : [],
      sendInteractLoc: async (...args) => {
        expect(args).toEqual([3264, 3405, 2050, 1]);
        clicks++;
        return { success: true, message: '' };
      },
      waitForTicks: async () => { if (fault !== 'stuck') player.worldX = 3263; },
    };
    expect((await exitVarrockGate(sdk)).success).toBe(!fault);
    expect(clicks).toBe(fault === 'wrong side' || fault === 'vial' ? 0 : 1);
  }
});

describe('crossGuardedGate', () => {
  async function crossing(fault = '') {
    const player = { ...alivePlayer(), worldX: 3263, worldZ: 3406 };
    const gate = { id: 2051, name: 'Gate', x: 3264, z: 3406, level: 0, distance: 1,
      optionsWithIndex: [{ opIndex: 1, text: 'Open' }], options: ['Open'] };
    const calls: string[] = [];
    let tick = 0;
    const sdk: HelperSdk = {
      getInventory: () => fault === 'vial' ? [invItem(0, 'Liquid honey', 416)] : [],
      getState: () => {
        const open = tick >= 1 && tick <= 4;
        const first = tick <= 2;
        const page = first ? 'search' : 'pass';
        const text = first ? 'Halt. I need to conduct a search on you.' : 'You may now pass.';
        return { player, tick, nearbyLocs: [gate], dialog: {
          isOpen: open, isWaiting: false, pageId: page,
          options: [{ text: fault === 'choice' ? 'Buy' : 'Click here to continue', index: 1, componentId: 4892 }],
          allComponents: [{ text: fault === 'stranger' ? 'Shopkeeper' : 'Guard' },
            { text: fault === 'wrong page' ? 'Hello' : text }],
        } } as ReturnType<HelperSdk['getState']>;
      },
      sendInteractLoc: async (x, z, id, op) => {
        calls.push([x, z, id, op].join(','));
        return { success: true, message: '' };
      },
      clickDialogByText: async pattern => {
        expect('Click here to continue').toMatch(pattern);
        calls.push('continue');
        return { success: true, message: '' };
      },
      waitForTicks: async () => {
        tick++;
        if (tick === 2 && fault === 'combat') player.combat.inCombat = true;
        if (tick === 6 && fault !== 'stuck') { player.worldX++; player.worldZ--; }
      },
    };
    const result = await crossGuardedGate(sdk, gate);
    return { calls, result };
  }

  test('opens once and clicks each distinct guard Continue page once before crossing', async () => {
    expect(await crossing()).toEqual({ calls: ['3264,3406,2051,1', 'continue', 'continue'], result: 'Guard search complete' });
  });

  test('refuses confiscation, other speakers, choices, combat, wrong pages and missing movement', async () => {
    for (const fault of ['vial', 'stranger', 'choice', 'combat', 'wrong page', 'stuck']) {
      const { calls, result } = await crossing(fault);
      expect(result).toMatchObject({ __jobOutcome: 'fail' });
      if (fault === 'vial') expect(calls).toEqual([]);
      if (['stranger', 'choice', 'wrong page'].includes(fault)) expect(calls).toHaveLength(1);
      expect(calls.filter(c => c !== 'continue').length).toBeLessThanOrEqual(1);
    }
  });
});

describe('walkExact', () => {
  const route = async (waypoints: { x: number; z: number; level?: number }[], reachedDestination = true) => {
    const player = alivePlayer();
    const calls: number[] = [];
    const result = await walkExact({
      getState: () => ({ player: { ...player } }),
      findPath: () => ({ success: true, waypoints, reachedDestination }),
      sendClickComponent: async id => { calls.push(id); return { success: true, message: '' }; },
      sendWalk: async (x, z, running) => {
        expect(running).toBe(false);
        expect(Math.max(Math.abs(x - player.worldX), Math.abs(z - player.worldZ))).toBe(1);
        calls.push(x);
        player.worldX = x;
        player.worldZ = z;
        return { success: true, message: '' };
      },
      waitForTicks: async () => {},
    }, waypoints.at(-1)!);
    return { result, calls };
  };

  test('opens the door on the route before the client can reroute through another entrance', async () => {
    const player = { ...alivePlayer(), worldX: 3279, worldZ: 3382 };
    const door = { id: 1533, name: 'Door', level: 0, x: 3278, z: 3382, distance: 1,
      options: ['Open'], optionsWithIndex: [{ text: 'Open', opIndex: 1 }] };
    const calls: string[] = [];
    const result = await walkExact({
      getState: () => ({ player: { ...player }, nearbyLocs: calls.includes('open') ? [] : [door] }),
      findPath: () => ({ success: true, waypoints: [{ x: 3278, z: 3382 }] }),
      sendClickComponent: async () => ({ success: true, message: '' }),
      sendWalk: async x => {
        player.worldX = calls.includes('open') ? x : 3280;
        calls.push('walk');
        return { success: true, message: '' };
      },
      sendInteractLoc: async () => { calls.push('open'); return { success: true, message: '' }; },
      waitForTicks: async () => {},
    }, { x: 3278, z: 3382, dialogueRoute: true });
    expect(calls).toEqual(['open', 'walk']);
    expect(result).toBe('Reached exact tile');
  });

  test('a dialogue approach can open a blocking ordinary door once, never a quest door or unrelated door', async () => {
    for (const fault of ['', 'restricted', 'off path', 'walk only', 'stuck', 'rejected']) {
      const player = { ...alivePlayer(), worldX: 3283, worldZ: 3389 };
      const door = { id: fault === 'restricted' ? 2032 : 1533, name: 'Door', level: 0,
        x: fault === 'off path' ? 3284 : 3283, z: 3389, distance: 0, options: ['Open'],
        optionsWithIndex: [{ text: 'Open', opIndex: 1 }] };
      let opens = 0;
      const result = await walkExact({
        getState: () => ({ player: { ...player }, nearbyLocs: opens && fault !== 'stuck' ? [] : [door] }),
        findPath: () => ({ success: true, waypoints: [{ x: 3283, z: 3387 }] }),
        sendClickComponent: async () => ({ success: true, message: '' }),
        sendWalk: async (_, z) => {
          if (opens && fault !== 'stuck') player.worldZ = z;
          return { success: fault !== 'rejected' || opens > 0, message: '' };
        },
        sendInteractLoc: async (...args) => {
          expect(args).toEqual([3283, 3389, 1533, 1]);
          opens++;
          return { success: true, message: '' };
        },
        waitForTicks: async () => {},
      }, { x: 3283, z: 3387, dialogueRoute: fault !== 'walk only' });
      expect(opens).toBe(['restricted', 'off path', 'walk only'].includes(fault) ? 0 : 1);
      expect(result === 'Reached exact tile').toBe(!fault || fault === 'rejected');
    }
  });

  test('follows a long path around an obstacle without asking for intermediate coordinates', async () => {
    const walked = await route([{ x: 3092, z: 3263 }, { x: 3160, z: 3263 }, { x: 3160, z: 3243 }]);
    expect(walked.result).toBe('Reached exact tile');
    expect(walked.calls).toHaveLength(109); // Walk mode plus 108 single steps.
  });

  test('preflights the entire path before changing mode or sending a step', async () => {
    const end = { x: 3160, z: 3243 };
    expect((await route([end], false)).calls).toEqual([]);
    expect((await route([{ ...end, level: 1 }])).calls).toEqual([]);
    expect((await route([{ x: 3092, z: 3530 }, { x: 3160, z: 3530 }, end])).calls).toEqual([]);
    expect((await route([{ x: 3092, z: 3244 }, end])).calls).toEqual([]);
    try {
      setJobDeadline(Date.now() + 15_000);
      expect((await route([end])).calls).toEqual([]);
    } finally {
      setJobDeadline(NaN);
    }
  });

  const leg = async (stop: number, mode = true, drift = false, partial = false) => {
    const calls: unknown[] = [];
    let tick = 0, dest = 3092;
    const player = alivePlayer();
    const result = await walkExact({
      getState: () => ({ tick, player: { ...player } }),
      findPath: () => ({ success: true, waypoints: [{ x: partial ? 3099 : 3100, z: 3243 }] }),
      sendClickComponent: async id => { calls.push(id); return { success: mode, message: '' }; },
      sendWalk: async (...args) => { calls.push(args); dest = args[0]; return { success: true, message: '' }; },
      waitForTicks: async n => {
        tick += n;
        // The client always runs up to two tiles, ignoring the false flag.
        player.worldX = Math.min(stop, dest, player.worldX + 2 * n);
        if (drift && player.worldX === 3100 && n === 2) player.worldX++;
      },
    }, { x: 3100, z: 3243 });
    return { result, calls };
  };

  test('an always-running client gets only the adjacent tile, even on a long straight segment', async () => {
    expect(await leg(3100)).toEqual({
      result: 'Reached exact tile', calls: [152, ...Array.from({ length: 8 }, (_, i) => [3093 + i, 3243, false])],
    });
    expect((await leg(3100, false)).calls).toEqual([152]);
  });

  test('rejects a partial path before moving and stops on a blocked step or drift', async () => {
    expect((await leg(3100, true, false, true)).calls).toEqual([]);
    const blocked = await leg(3096);
    expect(blocked.result).toMatchObject({ ok: false });
    expect(blocked.calls.at(-1)).toEqual([3097, 3243, false]);
    expect((await leg(3100, true, true)).result).toMatchObject({ ok: false });
  });
});

describe('depositAllExcept', () => {
  test('deposits non-kept items, skips kept and already-attempted items, and reports counts', async () => {
    const items = [
      invItem(0, 'Bronze axe', 1),
      invItem(1, 'Logs', 2),
      invItem(2, 'Oak logs', 3),
      invItem(3, 'Coins', 4),
    ];
    const depositedNames: string[] = [];
    const logs: string[] = [];
    const sdk = {
      getState: () => ({ player: alivePlayer() }),
      getInventory: () => items,
    } as unknown as HelperSdk;
    const bot = {
      depositItem: async (target: { id: number; name: string } | string | RegExp) => {
        const name = typeof target === 'object' && target !== null && 'name' in target ? target.name : String(target);
        depositedNames.push(name);
        if (name === 'Oak logs') return { success: false, message: 'bank full' };
        const idx = items.findIndex(it => it.name === name);
        if (idx >= 0) items.splice(idx, 1);
        return { success: true };
      },
    };

    const res = await depositAllExcept(bot, sdk, /axe|coins/i, { log: l => logs.push(l) });
    expect(depositedNames).toEqual(['Logs', 'Oak logs']);
    expect(res).toEqual({ deposited: 1, failed: 1, remaining: 3 });
    expect(logs).toEqual(['deposit Oak logs: bank full']);
  });

  test('keeps every matching item when keep is a global or sticky RegExp', async () => {
    for (const keep of [/axe/gi, /\w+ axe/y]) {
      const items = [invItem(0, 'Iron axe', 1), invItem(1, 'Bronze axe', 2), invItem(2, 'Logs', 3)];
      const depositedNames: string[] = [];
      const sdk = {
        getState: () => ({ player: alivePlayer() }),
        getInventory: () => items,
      } as unknown as HelperSdk;
      const bot = {
        depositItem: async (target: { id: number; name: string } | string | RegExp) => {
          const name = typeof target === 'object' && target !== null && 'name' in target ? target.name : String(target);
          depositedNames.push(name);
          items.splice(items.findIndex(it => it.name === name), 1);
          return { success: true };
        },
      };
      const res = await depositAllExcept(bot, sdk, keep, { log: () => {} });
      expect(depositedNames).toEqual(['Logs']);
      expect(res).toEqual({ deposited: 1, failed: 0, remaining: 2 });
    }
  });

  test('breaks when deadline is reached before or during deposit loop', async () => {
    const items = [invItem(0, 'Logs', 1), invItem(1, 'Trout', 2), invItem(2, 'Coal', 3)];
    const deposited: string[] = [];
    const sdk = {
      getState: () => ({ player: alivePlayer() }),
      getInventory: () => items,
    } as unknown as HelperSdk;

    // Already expired before first deposit:
    const expiredRes = await depositAllExcept(
      { depositItem: async () => { deposited.push('unexpected'); return { success: true }; } },
      sdk,
      () => false,
      { deadline: Date.now() - 1 },
    );
    expect(deposited).toEqual([]);
    expect(expiredRes).toEqual({ deposited: 0, failed: 0, remaining: 3 });

    // Expires after first deposit:
    let deadline = Date.now() + 60_000;
    const midRes = await depositAllExcept(
      {
        depositItem: async target => {
          const item = target as { name: string };
          deposited.push(item.name);
          items.shift();
          deadline = Date.now() - 1;
          return { success: true };
        },
      },
      sdk,
      () => false,
      { get deadline() { return deadline; } },
    );
    expect(deposited).toEqual(['Logs']);
    expect(midRes).toEqual({ deposited: 1, failed: 0, remaining: 2 });
  });

  test('stops after maxDeposits attempts', async () => {
    const items = [
      invItem(0, 'Logs', 1),
      invItem(1, 'Trout', 2),
      invItem(2, 'Coal', 3),
      invItem(3, 'Iron ore', 4),
    ];
    const deposited: string[] = [];
    const sdk = {
      getState: () => ({ player: alivePlayer() }),
      getInventory: () => items,
    } as unknown as HelperSdk;

    const res = await depositAllExcept(
      {
        depositItem: async target => {
          const item = target as { name: string };
          deposited.push(item.name);
          items.shift();
          return { success: true };
        },
      },
      sdk,
      () => false,
      { maxDeposits: 2 },
    );
    expect(deposited).toEqual(['Logs', 'Trout']);
    expect(res).toEqual({ deposited: 2, failed: 0, remaining: 2 });
  });

  test('breaks out of loop when deposit fails and player state is absent', async () => {
    const items = [
      invItem(0, 'Logs', 1),
      invItem(1, 'Trout', 2),
      invItem(2, 'Coal', 3),
    ];
    const attempted: string[] = [];
    const logs: string[] = [];
    let connected = true;
    const sdk = {
      getState: () => (connected ? { player: alivePlayer() } : { player: null }),
      getInventory: () => items,
    } as unknown as HelperSdk;

    const res = await depositAllExcept(
      {
        depositItem: async target => {
          const item = target as { name: string };
          attempted.push(item.name);
          connected = false;
          return { success: false, message: 'disconnected' };
        },
      },
      sdk,
      () => false,
      { log: l => logs.push(l) },
    );
    expect(attempted).toEqual(['Logs']);
    expect(res).toEqual({ deposited: 0, failed: 1, remaining: 3 });
    expect(logs).toEqual(['deposit Logs: disconnected']);
  });
});

describe('destinations, budget, outcomes, and stats helpers', () => {
  test('SAFE_DESTINATIONS and resolveDestination handle F2P, Members, normalization, and nearest bank', () => {
    for (const key of [
      'catherby bank', 'catherby fishing', 'catherby range', 'seers bank', 'seers village', 'camelot',
      'ardougne north bank', 'ardougne south bank', 'ardougne market', 'yanille bank', 'taverley',
      'burthorpe', 'karamja', 'port sarim', 'rimmington', 'wizards tower', 'al kharid bank',
      'lumbridge spinning wheel',
    ]) {
      expect(SAFE_DESTINATIONS[key]).toBeDefined();
    }
    expect(resolveDestination("  Seers'  Village ")).toEqual(SAFE_DESTINATIONS['seers village']);
    expect(resolveDestination('VARROCK_WEST_BANK')).toEqual(SAFE_DESTINATIONS['varrock west bank']);
    expect(resolveDestination('unknown place')).toBeNull();
    // Lumbridge has no bank in this game version: the name must not lead to a place without one.
    expect(resolveDestination('lumbridge bank')).toBeNull();
    const sdk = { getState: () => ({ player: { ...alivePlayer(), worldX: 2810, worldZ: 3440, level: 0 } }) } as unknown as HelperSdk;
    expect(resolveDestination('nearest bank', sdk)).toEqual({ x: 2809, z: 3441 });
  });

  test('job budget rails and structured outcomes', () => {
    setJobDeadline(Date.now() + 120_000);
    expect(timeLeftMs()).toBeGreaterThan(100_000);
    expect(shouldWrapUp(60_000)).toBe(false);
    setJobDeadline(Date.now() + 20_000);
    expect(shouldWrapUp(60_000)).toBe(true);
    setJobDeadline(Number.NaN);
    expect(timeLeftMs()).toBe(Infinity);
    expect(shouldWrapUp()).toBe(false);

    expect(ok('done', { count: 5 })).toEqual({ __jobOutcome: 'ok', ok: true, summary: 'done', count: 5 });
    expect(fail('no axe', { code: 'missing' })).toEqual({ __jobOutcome: 'fail', ok: false, reason: 'no axe', code: 'missing' });
  });

  test('HP and skill getters safely read player and skills', () => {
    const sdk = {
      getState: () => ({
        player: { ...alivePlayer(), hp: 14, maxHp: 20 },
        skills: [
          { name: 'Hitpoints', level: 14, baseLevel: 20, experience: 4500 },
          { name: 'Woodcutting', level: 33, baseLevel: 30, experience: 14000 },
        ],
      }),
      getInventory: () => [],
    } as unknown as HelperSdk;
    expect(currentHp(sdk)).toBe(14);
    expect(maxHp(sdk)).toBe(20);
    expect(hpRatio(sdk)).toBeCloseTo(0.7);
    expect(skillLevel(sdk, 'hp')).toBe(14);
    expect(baseSkillLevel(sdk, 'hp')).toBe(20);
    expect(skillLevel(sdk, 'Woodcutting')).toBe(33);
    expect(baseSkillLevel(sdk, 'woodcutting')).toBe(30);
    expect(skillLevel(sdk, 'Mining')).toBe(0);
  });
});

describe('tick, message, dialog, world interaction, and walking rails', () => {
  test('waitTicks, waitUntil, messageTally, and checked track ticks, ring messages, and op rejections', async () => {
    let tick = 10;
    const msgs: { type: number; text: string; tick: number; observationId?: number; sender: string; fromSelf: boolean }[] = [
      { type: 0, text: 'old', tick: 9, observationId: 1, sender: '', fromSelf: false },
    ];
    let opRejectedCount = 0;
    const sdk = {
      getState: () => ({
        tick,
        player: alivePlayer(),
        gameMessages: msgs,
        opFeedback: { mapFlagUnsetCount: 0, lastMapFlagUnsetTick: -1, opRejectedCount, lastOpRejectedTick: -1 },
      }),
      getInventory: () => [],
      waitForTicks: async (n = 1) => {
        tick += n;
        if (tick === 12) msgs.push({ type: 0, text: 'You swing your axe.', tick, observationId: 2, sender: '', fromSelf: false });
      },
    } as unknown as HelperSdk;

    const tally = messageTally(sdk);
    expect(tally.pull().map(m => m.text)).toEqual(['old']);
    expect(await waitTicks(sdk, 2)).toEqual({ ok: true, waited: 2 });
    expect(tally.count(/swing/i)).toBe(1);
    // Evicting old messages does not lose count.
    msgs.splice(0, 1);
    msgs.push({ type: 0, text: 'You swing your axe.', tick: 13, observationId: 3, sender: '', fromSelf: false });
    expect(tally.count(/swing/i)).toBe(2);

    const wu = await waitUntil(sdk, s => (s?.tick ?? 0) >= 15, { maxTicks: 5 });
    expect(wu.ok).toBe(true);
    expect(wu.ticks).toBe(3);

    const chkOk = await checked(sdk, 'chop', async () => ({ success: true }));
    expect(chkOk.ok).toBe(true);
    const chkRej = await checked(sdk, 'interact', async () => {
      opRejectedCount++;
      return { success: true };
    });
    expect(chkRej.ok).toBe(false);
    expect(chkRej.rejected).toBe(true);
  });

  test('advanceDialog and chooseDialog click once per page and pick options cleanly', async () => {
    const clicks: number[] = [];
    let step = 0;
    const pages = [
      { isOpen: true, isWaiting: true, pageId: 'p1', options: [] },
      { isOpen: true, isWaiting: false, pageId: 'p1', options: [] },
      { isOpen: true, isWaiting: false, pageId: 'p2', options: [{ index: 1, text: 'Yes please.', componentId: 10 }, { index: 2, text: 'No.', componentId: 11 }] },
      { isOpen: false, isWaiting: false, options: [] },
    ];
    const sdk = {
      getState: () => ({ player: alivePlayer(), dialog: pages[Math.min(step, pages.length - 1)] }),
      getDialog: () => pages[Math.min(step, pages.length - 1)]!,
      getInventory: () => [],
      waitForTicks: async () => { step++; },
      sendClickDialog: async (opt = 0) => { clicks.push(opt); return { success: true, message: 'ok' }; },
      clickDialogByText: async (pat: string | RegExp) => {
        const re = typeof pat === 'string' ? new RegExp(pat, 'i') : pat;
        const m = pages[2]!.options.find(o => re.test(o.text));
        if (m) clicks.push(m.index);
        return { success: !!m, message: m ? 'ok' : 'no match' };
      },
    } as unknown as HelperSdk;

    const res = await chooseDialog({}, sdk, /yes/i);
    expect(res).toEqual({ ok: true, chosen: 'Yes please.' });
    // Waited through p1.isWaiting without double-clicking, clicked continue once, then chose option 1.
    expect(clicks).toEqual([0, 1]);
  });

  test('the fortress guard continue button advances to the choice without taking the refusal', async () => {
    const pages = [
      { pageId: 'warning', options: [{ index: 1, componentId: 4899, text: 'Click here to continue' }] },
      { pageId: 'choice', options: [
        { index: 1, componentId: 2461, text: "Ok I won't." },
        { index: 2, componentId: 2462, text: "I don't care. I'm going in anyway." },
      ] },
    ];
    let page = 0;
    const clicked: number[] = [];
    const sdk = {
      getState: () => null,
      getDialog: () => ({ isOpen: true, isWaiting: false, ...pages[page]! }),
      waitForTicks: async () => {},
      clickDialogByText: async (pattern: RegExp) => {
        const option = pages[page]!.options.find(o => pattern.test(o.text));
        if (!option) return { success: false, message: 'no match' };
        clicked.push(option.componentId);
        page++;
        return { success: true, message: 'ok' };
      },
    } as unknown as HelperSdk;
    expect(await chooseDialog({}, sdk, /going in anyway/i)).toEqual({ ok: true, chosen: pages[1]!.options[1]!.text });
    expect(clicked).toEqual([4899, 2462]);
  });

  test('chooseDialog uses the server index and reports missing or rejected clicks', async () => {
    const dialog = { isOpen: true, isWaiting: false, options: [{ index: 3, text: 'Enter' }] };
    const sdk = { getState: () => null, getDialog: () => dialog, waitForTicks: async () => {} };
    const clicks: number[] = [];
    const rejected = {
      ...sdk,
      sendClickDialog: async (index = 0) => {
        clicks.push(index);
        return { success: false, message: 'Click rejected' };
      },
    };
    expect(await chooseDialog({}, rejected, 1)).toEqual({ ok: false, reason: 'no_match' });
    for (const choice of [3, 'Enter']) {
      expect(await chooseDialog({}, sdk, choice)).toEqual({ ok: false, reason: 'no_click_method' });
      expect(await chooseDialog({}, rejected, choice)).toEqual({ ok: false, reason: 'Click rejected' });
    }
    expect(clicks).toEqual([3, 3]);
  });

  test('chooseDialog stops on cancellation, expiry or a stale page without an unguarded retry', async () => {
    const options = [{ index: 1, componentId: 10, text: 'Enter?' }, { index: 2, componentId: 11, text: 'Enter' }];
    const clicks: number[] = [];
    const sdk = {
      getState: () => null,
      getDialog: () => ({ isOpen: true, isWaiting: false, pageId: 'a', options }),
      waitForTicks: async () => {},
      clickDialogByText: async (pattern: string | RegExp) => {
        const re = new RegExp(pattern);
        if (pattern instanceof RegExp) re.lastIndex = pattern.lastIndex;
        clicks.push(options.find(o => re.test(o.text))?.index ?? -1);
        return { success: false, reason: 'stale_dialog', message: 'Changed' };
      },
      sendClickDialog: async () => { throw new Error('unguarded click'); },
    };
    expect(await chooseDialog({}, sdk, 'Enter', { signal: AbortSignal.abort() })).toEqual({ ok: false, reason: 'aborted' });
    expect(await chooseDialog({}, sdk, 2, { deadline: 0 })).toEqual({ ok: false, reason: 'deadline' });
    for (const choice of [2, /^Enter$/g]) {
      expect(await chooseDialog({}, sdk, choice)).toEqual({ ok: false, reason: 'stale_dialog' });
    }
    expect(clicks).toEqual([2, 2]);
  });

  test('chooseDialog rejects a changed page, an ambiguous guarded index and a failed continue', async () => {
    const options = [{ index: 1, componentId: 10, text: 'Yes' }, { index: 2, componentId: 11, text: 'Yes' }];
    const page = { isOpen: true, isWaiting: false, pageId: 'a', options };
    let reads = 0;
    const sdk = {
      getState: () => null,
      getDialog: () => ({ ...page, pageId: reads++ ? 'b' : 'a' }),
      clickDialogByText: async () => { throw new Error('unexpected click'); },
    };
    expect(await chooseDialog({}, sdk, 1)).toEqual({ ok: false, reason: 'stale_dialog' });
    expect(await chooseDialog({}, sdk, 2)).toEqual({ ok: false, reason: 'ambiguous_reply' });
    const failed = {
      ...sdk,
      getDialog: () => ({ ...page, options: [] }),
      sendClickDialog: async () => ({ success: false, message: 'Disconnected' }),
    };
    expect(await chooseDialog({}, failed, 1)).toEqual({ ok: false, reason: 'Disconnected' });
  });

  /** A talk as a list of pages: a string is a continue page, an array holds replies, a number is a pause in ticks. */
  function talkSdk(script: (string | string[] | number)[], saves: () => void = () => {}) {
    let at = 0;
    let pause = 0;
    const clicked: string[] = [];
    const settle = () => {
      const now = script[at];
      if (typeof now === 'number') { pause = now; at++; }
      if (at >= script.length) saves();
    };
    settle();
    const click = (text: string) => { clicked.push(text); at++; settle(); return { success: true, message: 'ok' }; };
    const page = () => {
      const now = script[at];
      if (pause > 0 || now === undefined || typeof now === 'number') return { isOpen: false, isWaiting: false, options: [] };
      const texts = typeof now === 'string' ? ['Click here to continue'] : now;
      return { isOpen: true, isWaiting: false, pageId: `p${at}`, options: texts.map((text, i) => ({ index: i + 1, componentId: at * 10 + i, text })) };
    };
    const sdk = {
      getState: () => ({ player: alivePlayer(), dialog: page() }),
      getDialog: page,
      waitForTicks: async () => { if (pause > 0) pause--; },
      sendClickDialog: async () => { throw new Error('unguarded click'); },
      clickDialogByText: async (pattern: RegExp) => {
        const option = page().options.find(o => pattern.test(o.text));
        if (!option) return { success: false, message: 'no match' };
        const now = script[at];
        return click(typeof now === 'string' ? now : option.text);
      },
    } as unknown as HelperSdk;
    return { sdk, clicked };
  }
  const narnode = [
    'Welcome.', 'It is a pleasure.', ["You seem worried, what's up?", 'Nice place.'], 'Come with me.', 6,
    'The Grand Tree is dying.', ["I'd be happy to help!", "I'm sorry I don't want to be involved."],
    ...Array.from({ length: 12 }, (_, i) => `After ${i}`),
  ];

  test('talkThrough follows a quest talk through a pause to the last page, where the quest starts', async () => {
    let started = false;
    const reply = talkSdk(narnode, () => { started = true; });
    await chooseDialog({}, reply.sdk, /worried/i);
    expect(started).toBe(false);

    const { sdk, clicked } = talkSdk(narnode, () => { started = true; });
    const res = await talkThrough({}, sdk, [/happy to help/gi, 'you seem worried']);
    expect(res).toEqual({ ok: true, pages: 16, chosen: ["You seem worried, what's up?", "I'd be happy to help!"], left: [], options: [] });
    expect(started).toBe(true);
    expect(clicked.at(-1)).toBe('After 11');
  });

  test('talkThrough leaves an unknown choice open and goes on from there', async () => {
    const { sdk, clicked } = talkSdk(narnode);
    const first = await talkThrough({}, sdk, [/worried/i]);
    expect(first).toMatchObject({ ok: false, reason: 'unexpected_choice', pages: 4, options: narnode[6] });
    expect(clicked.at(-1)).toBe('The Grand Tree is dying.');
    expect(await talkThrough({}, sdk, [/happy/i])).toMatchObject({ ok: true, pages: 12 });
  });

  test('talkThrough reports a talk that did not open, ended early, stalled or was stopped', async () => {
    expect(await talkThrough({}, talkSdk([]).sdk)).toMatchObject({ ok: false, reason: 'no_dialog' });
    expect(await talkThrough({}, talkSdk(['Go away.']).sdk, ['Yes'])).toMatchObject({ ok: false, reason: 'choices_left', left: ['Yes'], pages: 1 });
    expect(await talkThrough({}, talkSdk(['a', 'b', 'c']).sdk, [], { maxPages: 2 })).toMatchObject({ ok: false, reason: 'page_limit', pages: 2 });
    expect(await talkThrough({}, talkSdk(['a']).sdk, [], { signal: AbortSignal.abort() })).toMatchObject({ ok: false, reason: 'aborted', pages: 0 });
    expect(await talkThrough({}, talkSdk(['a']).sdk, [], { deadline: 0 })).toMatchObject({ ok: false, reason: 'deadline', pages: 0 });
    const stuck = { ...talkSdk(['a']).sdk, getDialog: () => ({ isOpen: true, isWaiting: true, options: [] }) } as unknown as HelperSdk;
    expect(await talkThrough({}, stuck)).toMatchObject({ ok: false, reason: 'stalled' });
    const refused = { ...talkSdk(['a']).sdk, clickDialogByText: async () => ({ success: false, message: 'Disconnected' }) } as unknown as HelperSdk;
    expect(await talkThrough({}, refused)).toMatchObject({ ok: false, reason: 'Disconnected' });
  });

  test('sail stops on an unknown reply or a failed click', async () => {
    const clicks: number[] = [];
    const options = [{ index: 1, text: 'No' }];
    const sdk = {
      getState: () => ({ player: alivePlayer(), nearbyNpcs: [{ name: 'Captain Tobias', index: 7 }] }),
      getDialog: () => ({ isOpen: true, isWaiting: false, options }),
      sendTalkToNpc: async () => ({ success: true, message: 'ok' }),
      sendClickDialog: async (index = 0) => {
        clicks.push(index);
        return { success: false, message: 'Disconnected' };
      },
    } as unknown as HelperSdk;
    expect(await sail({}, sdk, 'karamja')).toMatchObject({ ok: false, message: 'No matching sailing reply' });
    options.push({ index: 2, text: 'Yes' });
    expect(await sail({}, sdk, 'karamja')).toMatchObject({ ok: false, message: 'Sailing reply failed: Disconnected' });
    expect(clicks).toEqual([2]);
  });

  test('openNearbyDoor, climbStairs, sail, and disembark interact cleanly with locs and NPCs', async () => {
    const locs: any[] = [
      { id: 1530, name: 'Door', x: 3210, z: 3210, level: 0, distance: 2, options: ['Open'], optionsWithIndex: [{ text: 'Open', opIndex: 1 }], reachable: true },
      { id: 1667, name: 'Staircase', x: 3205, z: 3209, level: 0, distance: 3, options: ['Climb-up'], optionsWithIndex: [{ text: 'Climb-up', opIndex: 1 }], reachable: true },
    ];
    let plane = 0;
    const interacted: number[] = [];
    const sdk = {
      getState: () => ({
        player: { ...alivePlayer(), level: plane },
        nearbyLocs: locs,
        nearbyNpcs: [{ kind: 'npc', id: 1, index: 7, name: 'Captain Tobias', x: 3029, z: 3217, distance: 2, combatLevel: 0, hp: null, maxHp: null, healthPercent: null, targetIndex: -1, inCombat: false, lastCombatTick: null, animId: -1, spotanimId: -1, options: ['Talk-to'], optionsWithIndex: [{ text: 'Talk-to', opIndex: 1 }] }],
        dialog: { isOpen: false, isWaiting: false, options: [] },
      }),
      getInventory: () => [],
      waitForTicks: async () => {},
      sendInteractLoc: async (_x: number, _z: number, id: number) => {
        interacted.push(id);
        if (id === 1530) locs[0].optionsWithIndex = [{ text: 'Close', opIndex: 1 }];
        if (id === 1667) plane = 1;
        if (id === 2082) plane = 0;
        return { success: true, message: 'ok' };
      },
    } as unknown as HelperSdk;

    const doorRes = await openNearbyDoor({}, sdk);
    expect(doorRes.opened).toBe(true);
    const climbRes = await climbStairs({}, sdk, 'up');
    expect(climbRes.ok).toBe(true);
    expect(climbRes.toPlane).toBe(1);

    // Ship deck exit plank disembark
    locs.push({ id: 2082, name: 'Gangplank', x: 2956, z: 3145, level: 1, distance: 1, options: ['Cross'], optionsWithIndex: [{ text: 'Cross', opIndex: 1 }], reachable: true });
    const disRes = await disembark({}, sdk);
    expect(disRes.ok).toBe(true);
    expect(plane).toBe(0);

    // Sail while on deck delegates to disembark cleanly
    plane = 1;
    const sailRes = await sail({}, sdk, 'karamja');
    expect(sailRes.ok).toBe(true);
    expect(plane).toBe(0);
  });

  test('hasTool, nearestBank, ensureBank, withdrawItems, and scanSummary cover gear, banks, and scans', async () => {
    let bankOpen = false;
    const inv = [invItem(0, 'Tinderbox', 590)];
    const eq = [invItem(3, 'Rune axe', 1359)];
    const bankItems = [{ slot: 0, id: 379, name: 'Lobster', count: 10 }];
    const sdk = {
      getState: () => ({
        player: { ...alivePlayer(), worldX: 3092, worldZ: 3243, level: 0 },
        inventory: inv,
        equipment: eq,
        bank: { isOpen: bankOpen, items: bankItems, noteMode: false },
        nearbyNpcs: [{ kind: 'npc', id: 1, index: 2, name: 'Banker', x: 3092, z: 3245, distance: 2, combatLevel: 0, hp: null, maxHp: null, healthPercent: null, targetIndex: -1, inCombat: false, lastCombatTick: null, animId: -1, spotanimId: -1, options: ['Bank'], optionsWithIndex: [{ text: 'Bank', opIndex: 1 }] }],
        nearbyLocs: [{ id: 2213, name: 'Bank booth', x: 3092, z: 3244, level: 0, distance: 1, options: ['Bank'], optionsWithIndex: [{ text: 'Bank', opIndex: 1 }] }],
        groundItems: [{ id: 526, name: 'Bones', count: 1, x: 3093, z: 3243, distance: 1 }],
      }),
      getInventory: () => inv,
      getEquipment: () => eq,
      isBankOpen: () => bankOpen,
      getBankItems: () => bankItems,
    } as unknown as HelperSdk;

    expect(hasTool(sdk, /axe$/i)).toBe(true);
    expect(hasTool(sdk, 'tinderbox')).toBe(true);
    expect(hasTool(sdk, 'pickaxe')).toBe(false);
    expect(nearestBank(sdk)?.name).toBe('Draynor');

    const bot = {
      walkTo: async () => ({ success: true }),
      openBank: async () => { bankOpen = true; return { success: true }; },
      withdrawItem: async (target: any) => ({ success: true, amountWithdrawn: 5, item: target }),
    };
    const ensured = await ensureBank(bot, sdk);
    expect(ensured.ok).toBe(true);
    const wd = await withdrawItems(bot, sdk, [{ name: 'Lobster', amount: 5 }, { name: 'Shark', optional: true }]);
    expect(wd.ok).toBe(true);
    expect(wd.withdrew).toEqual(['Lobster']);
    expect(wd.missing).toEqual(['Shark']);

    const summary = await scanSummary(sdk, 12);
    expect(summary.place).toBe('Draynor Village (3092, 3243)');
    expect(summary.npcs[0]?.name).toBe('Banker');
    expect(summary.locs[0]?.name).toBe('Bank booth');
    expect(summary.groundItems[0]?.name).toBe('Bones');
  });

  test('walkRoute and safeWalkTo refuse Wilderness by default and yield to protections.fleeing', async () => {
    const walks: [number, number][] = [];
    const bot = { walkTo: async (x: number, z: number) => { walks.push([x, z]); return { success: true }; } };
    const sdk = { getState: () => ({ player: { ...alivePlayer(), worldX: 3094, worldZ: 3510 } }) } as unknown as HelperSdk;

    const wildyBlocked = await safeWalkTo(bot, sdk, { x: 3094, z: 3530 });
    expect(wildyBlocked).toBe('wilderness');
    expect(walks).toEqual([]);

    const wildyAllowed = await safeWalkTo(bot, sdk, { x: 3094, z: 3530 }, { allowWilderness: true });
    expect(wildyAllowed).toBe('ok');
    expect(walks).toEqual([[3094, 3530]]);

    const ac = new AbortController();
    ac.abort('fleeing');
    const fled = await walkRoute(bot, sdk, [{ x: 3094, z: 3500 }], { protections: { fleeing: true, signal: ac.signal } });
    expect(fled).toBe('fleeing');
  });

  test('M7 & L2: withdrawItems deadline, questDialogue normalization, sail literal escaping, crossTollGate signal/deadline, and nearestSites area deferral', async () => {
    // 1. withdrawItems hitting deadline adds remaining items to missing and returns ok: false.
    const wdDeadline = await withdrawItems(
      {
        walkTo: async () => ({ success: true }),
        openBank: async () => ({ success: true }),
        withdrawItem: async () => ({ success: true }),
      },
      {
        getState: () => ({ player: alivePlayer(), bank: { isOpen: true, items: [{ id: 1, name: 'Lobster', count: 5, slot: 0 }] } }),
        isBankOpen: () => true,
        getBankItems: () => [{ id: 1, name: 'Lobster', count: 5, slot: 0 }],
      } as unknown as HelperSdk,
      [{ name: 'Lobster', amount: 1 }, { name: 'Coins', amount: 10 }],
      { deadline: Date.now() - 1 },
    );
    expect(wdDeadline.ok).toBe(false);
    expect(wdDeadline.missing).toEqual(['Lobster', 'Coins']);
    expect(wdDeadline.withdrew).toEqual([]);

    // 2. questDialogue normalizes plan.npc and plan.choices (case, whitespace, curly apostrophe).
    const qState: any = {
      player: { ...alivePlayer(), name: 'Hero' },
      nearbyNpcs: [{
        index: 7, name: "Bob's Twin", distance: 1, reachable: true,
        optionsWithIndex: [{ text: 'Talk-to', opIndex: 1 }],
      }],
      dialog: { isOpen: false, isWaiting: false, options: [] },
    };
    let qTick = 0;
    const qSdk: any = {
      getState: () => qState,
      sendInteractNpc: async () => ({ success: true }),
      clickDialogByText: async () => {
        qTick++;
        if (qTick === 1) {
          qState.dialog = {
            isOpen: true, isWaiting: false, pageId: 'p2',
            options: [{ index: 1, componentId: 10, text: "I'm ready!" }, { index: 2, componentId: 11, text: 'No' }],
          };
        } else if (qTick === 2) {
          qState.dialog = {
            isOpen: true, isWaiting: false, pageId: 'p3',
            allComponents: [{ text: "Bob's Twin" }, { text: 'Good luck.' }],
            options: [{ index: 0, componentId: 12, text: 'Click here to continue' }],
          };
        } else {
          qState.dialog = { isOpen: false, isWaiting: false, options: [] };
        }
        return { success: true };
      },
      waitForTicks: async () => {
        if (qTick === 0) {
          qState.dialog = {
            isOpen: true, isWaiting: false, pageId: 'p1',
            allComponents: [{ text: "Bob's Twin" }, { text: 'Ready?' }],
            options: [{ index: 0, componentId: 9, text: 'Click here to continue' }],
          };
        }
      },
    };
    const qRes = await questDialogue(qSdk, { npc: '  bob\u2019s   twin  ', choices: ['  i\u2019m   ready! '] });
    expect(qRes.success).toBe(true);

    // 3. sail escapes string npc names via toNameRegex (so "a|b" does NOT match "a").
    const sailRes = await sail(
      {},
      {
        getState: () => ({
          player: { ...alivePlayer(), level: 0 },
          nearbyNpcs: [{ index: 1, name: 'Captain Tobias', distance: 2, optionsWithIndex: [{ text: 'Talk-to', opIndex: 1 }] }],
          nearbyLocs: [],
        }),
      } as unknown as HelperSdk,
      { npc: 'Captain|Tobias' },
    );
    expect(sailRes.ok).toBe(false);
    expect(sailRes.message).toContain('No sailor NPC found');

    // 4. crossTollGate enforces deadline and aborts cleanly via signal without unhandled rejection.
    const tollSdk = {
      getState: () => ({ player: { ...alivePlayer(), worldX: 3250, worldZ: 3227 } }),
    } as unknown as HelperSdk;
    const tollDeadline = await crossTollGate({ walkTo: async () => ({ success: true }) }, tollSdk, { deadline: Date.now() - 1 });
    expect(tollDeadline.ok).toBe(false);
    expect(tollDeadline.message).toContain('Deadline');

    const tollAc = new AbortController();
    let rejectWalk!: (err: Error) => void;
    const tollPromise = crossTollGate(
      { walkTo: () => new Promise((_, rej) => { rejectWalk = rej; }) },
      tollSdk,
      { signal: tollAc.signal },
    );
    tollAc.abort('fleeing');
    const tollAborted = await tollPromise;
    rejectWalk(new Error('late walk failure must not be unhandled'));
    await Bun.sleep(5);
    expect(tollAborted.ok).toBe(false);
    expect(tollAborted.message).toContain('Aborted');

    // 5. nearestSites populates area label on NPC results after slicing to limit.
    const npcSites = nearestSites(
      { getState: () => ({ player: { ...alivePlayer(), worldX: 3222, worldZ: 3218 } }) } as unknown as HelperSdk,
      'goblin',
      { limit: 2 },
    );
    expect(npcSites.length).toBeGreaterThan(0);
    expect(npcSites.length).toBeLessThanOrEqual(2);
    for (const s of npcSites) {
      expect(typeof s.area).toBe('string');
      expect(s.area.length).toBeGreaterThan(0);
    }
  });

  test('lootNearby filters useful loot, handles stackables at 28/28, eatForSpace, unreachable, and failures without looping', async () => {
    const pickedNames: string[] = [];
    const eatenNames: string[] = [];
    let inv: any[] = [
      ...Array.from({ length: 27 }, (_, i) => ({ slot: i, id: 900 + i, name: 'Junk', count: 1 })),
      { slot: 27, id: 995, name: 'Coins', count: 10 },
    ];
    let ground: any[] = [
      { id: 526, name: 'Bones', count: 1, x: 3200, z: 3200, distance: 1, reachable: true },
      { id: 1617, name: 'Uncut diamond', count: 1, x: 3202, z: 3200, distance: 2, reachable: false },
      { id: 995, name: 'Coins', count: 25, x: 3201, z: 3200, distance: 1, reachable: true },
      { id: 207, name: 'Herb', count: 1, x: 3202, z: 3201, distance: 2, reachable: true },
    ];
    const makeSdk = (override: Partial<HelperSdk> = {}) => ({
      getState: () => ({ player: alivePlayer(), inventory: inv, groundItems: ground }),
      getInventory: () => inv,
      scanGroundItems: async () => ground,
      waitForTicks: async () => {},
      ...override,
    }) as unknown as HelperSdk;
    const makeBot = (failId?: number) => ({
      pickupItem: async (target: any) => {
        if (target.id === failId) return { success: false, message: 'cant reach', reason: 'cant_reach' };
        pickedNames.push(target.name);
        ground = ground.filter(g => !(g.id === target.id && g.x === target.x && g.z === target.z));
        return { success: true };
      },
      eatFood: async (food: any) => {
        eatenNames.push(food.name);
        inv = inv.filter(i => i.slot !== food.slot);
        return { success: true };
      },
    });

    // At 28/28, Coins stacks so it is picked; Herb cannot stack so it is skippedFull; Bones ignored by default; Diamond unreachable.
    const r1 = await lootNearby(makeBot(), makeSdk(), { maxItems: 5 });
    expect(pickedNames).toEqual(['Coins']);
    expect(r1.picked.map(p => p.name)).toEqual(['Coins']);
    expect(r1.skippedFull).toBe(1);
    expect(r1.failed).toBe(0);

    // With eatForSpace and a Lobster in inventory, eats Lobster to make room for Herb.
    inv[0] = { slot: 0, id: 379, name: 'Lobster', count: 1 };
    const r2 = await lootNearby(makeBot(), makeSdk(), { eatForSpace: true, maxItems: 3 });
    expect(eatenNames).toEqual(['Lobster']);
    expect(r2.picked.map(p => p.name)).toEqual(['Herb']);

    // Failed pickup is only attempted once per call (no loop).
    ground = [{ id: 563, name: 'Law rune', count: 2, x: 3201, z: 3201, distance: 1, reachable: true }];
    inv = [];
    const r3 = await lootNearby(makeBot(563), makeSdk(), { maxItems: 5 });
    expect(r3.failed).toBe(1);
    expect(r3.picked).toEqual([]);

    // stopOnCombat halts immediately.
    const r4 = await lootNearby(makeBot(), makeSdk({
      getState: () => ({ player: { ...alivePlayer(), combat: { inCombat: true, targetIndex: 1, targetType: 'npc', lastDamageTick: 0 } }, inventory: [], groundItems: ground }),
    }), { stopOnCombat: true });
    expect(r4.picked).toEqual([]);
  });

  test('sail pays the customs officer with "Ok." and refuses the ship that goes elsewhere', async () => {
    const trip = async (destination: string, startX: number) => {
      const pages: string[][] = [
        ['Can I journey on this ship?', 'Does Karamja have unusual customs then?'],
        ['Why?', 'Search away, I have nothing to hide.', "You're not putting your hands on my things!"],
        ['Ok.', "Oh, I'll not bother then."],
      ];
      const said: string[] = [];
      let page = -1;
      const player = { ...alivePlayer(), worldX: startX, worldZ: 3147, level: 0 };
      const state = () => ({
        player,
        nearbyLocs: [],
        nearbyNpcs: [{ index: 1, name: 'Customs officer', distance: 1, optionsWithIndex: [{ text: 'Talk-to', opIndex: 1 }] }],
        dialog: page >= 0 && page < pages.length
          ? { isOpen: true, isWaiting: false, pageId: 'p' + page, options: pages[page]!.map((text, i) => ({ index: i + 1, componentId: 10 + i, text })) }
          : { isOpen: false, isWaiting: false, options: [] },
      });
      const click = (text: string) => {
        said.push(text);
        page++;
        if (page === pages.length) player.worldX += 100;
        return { success: true, message: 'ok' };
      };
      const sdk = {
        getState: state,
        waitForTicks: async () => {},
        sendTalkToNpc: async () => { page = 0; return { success: true, message: 'ok' }; },
        sendClickDialog: async (i: number) => click(pages[page]![i - 1]!),
        clickDialogByText: async (p: string | RegExp) => click(pages[page]!.find(t => (typeof p === 'string' ? t === p : p.test(t)))!),
      } as unknown as HelperSdk;
      const r = await sail({}, sdk, destination);
      return { ok: r.ok, message: r.message, said };
    };
    const paid = ['Can I journey on this ship?', 'Search away, I have nothing to hide.', 'Ok.'];
    expect(await trip('port sarim', 2953)).toMatchObject({ ok: true, said: paid });
    expect(await trip('ardougne', 2772)).toMatchObject({ ok: true, said: paid });
    expect(await trip('mainland', 2772)).toMatchObject({ ok: true, said: paid });
    const wrong = await trip('port sarim', 2772);
    expect(wrong).toMatchObject({ ok: false, said: [] });
    expect(wrong.message).toContain('sails to ardougne');
    expect(await trip('ardougne', 2953)).toMatchObject({ ok: false, said: [] });
  });

  test('ensureBank closes an open shop first, because openBank takes any open interface for a bank', async () => {
    const calls: string[] = [];
    let shopOpen = true;
    const sdk = {
      getState: () => ({ player: { ...alivePlayer(), worldX: 3092, worldZ: 3243, level: 0 }, interface: { isOpen: shopOpen, interfaceId: 3824, options: [] }, bank: { isOpen: false, items: [] } }),
      isBankOpen: () => false,
    } as unknown as HelperSdk;
    const bot = {
      walkTo: async () => ({ success: true }),
      closeInterface: async () => { calls.push('close'); shopOpen = false; return { success: true }; },
      openBank: async () => { calls.push(shopOpen ? 'open over shop' : 'open'); return { success: true }; },
    } as unknown as Parameters<typeof ensureBank>[0];
    expect((await ensureBank(bot, sdk)).ok).toBe(true);
    expect(calls).toEqual(['close', 'open']);

    shopOpen = true;
    const stuck = await ensureBank({ ...bot, closeInterface: async () => ({ success: false, message: 'timeout' }) }, sdk);
    expect(stuck).toMatchObject({ ok: false });
    expect(stuck.message).toContain('timeout');
    expect(calls).toEqual(['close', 'open']);
  });

  test('withdrawItems reports a partial fill as withdrawn and still fails a required item', async () => {
    const items = [{ id: 379, name: 'Lobster', count: 3, slot: 0 }];
    const sdk = {
      getState: () => ({ player: alivePlayer(), bank: { isOpen: true, items } }),
      isBankOpen: () => true,
      getBankItems: () => items,
    } as unknown as HelperSdk;
    const bot = {
      walkTo: async () => ({ success: true }),
      openBank: async () => ({ success: true }),
      withdrawItem: async () => ({ success: false, reason: 'partial_fill', amountWithdrawn: 3, message: 'Withdrew Lobster x3 of 5 requested' }),
    };
    expect(await withdrawItems(bot, sdk, [{ name: 'Lobster', amount: 5 }]))
      .toEqual({ ok: false, withdrew: ['Lobster'], missing: [], message: 'Withdrew Lobster x3 of 5 requested' });
    expect(await withdrawItems(bot, sdk, [{ name: 'Lobster', amount: 5, optional: true }]))
      .toEqual({ ok: true, withdrew: ['Lobster'], missing: [], message: 'Withdrew 1 item(s); only part of: Lobster x3 of 5' });
  });

  test('lootNearby takes every identical item on one tile', async () => {
    let ground = [1, 2, 3].map(() => ({ id: 207, name: 'Herb', count: 1, x: 3200, z: 3200, distance: 0, reachable: true }));
    const sdk = {
      getState: () => ({ player: alivePlayer() }),
      getInventory: () => [],
      scanGroundItems: async () => ground,
    } as unknown as HelperSdk;
    const bot = { pickupItem: async () => { ground = ground.slice(1); return { success: true }; } };
    expect((await lootNearby(bot, sdk)).picked.length).toBe(3);
    ground = [1, 2, 3].map(() => ({ id: 207, name: 'Herb', count: 1, x: 3200, z: 3200, distance: 0, reachable: true }));
    expect((await lootNearby(bot, sdk, { maxItems: 2 })).picked.length).toBe(2);
  });

  test('lootNearby eats for space only when the bite frees a slot', async () => {
    const run = async (food: string, keepsSlot: boolean, eatForSpace: boolean | RegExp = true) => {
      let inv = [{ slot: 0, id: 1, name: food, count: 1 }, ...Array.from({ length: 27 }, (_, i) => ({ slot: i + 1, id: 900 + i, name: 'Junk', count: 1 }))];
      const ate: string[] = [];
      const picked: string[] = [];
      const ground = [1, 2].map(i => ({ id: 200 + i, name: 'Herb', count: 1, x: 3200 + i, z: 3200, distance: i, reachable: true }));
      const sdk = {
        getState: () => ({ player: alivePlayer() }),
        getInventory: () => inv,
        scanGroundItems: async () => ground.filter(g => !picked.includes(String(g.id))),
      } as unknown as HelperSdk;
      const r = await lootNearby({
        eatFood: async (f: any) => { ate.push(f.name); if (!keepsSlot) inv = inv.filter(i => i.slot !== f.slot); return { success: true }; },
        pickupItem: async (g: any) => { picked.push(String(g.id)); inv = [...inv, { slot: 0, id: g.id, name: g.name, count: 1 }]; return { success: true }; },
      }, sdk, { eatForSpace });
      return { ate, picked: r.picked.length, skippedFull: r.skippedFull };
    };
    expect(await run('Lobster', false)).toEqual({ ate: ['Lobster'], picked: 1, skippedFull: 1 });
    // A cake has three bites and a stew leaves a bowl, so neither is eaten by default.
    expect(await run('Cake', true)).toEqual({ ate: [], picked: 0, skippedFull: 2 });
    expect(await run('Stew', true)).toEqual({ ate: [], picked: 0, skippedFull: 2 });
    // A caller can name one. One bite that keeps the slot ends the eating.
    expect(await run('Cake', true, /cake/i)).toEqual({ ate: ['Cake'], picked: 0, skippedFull: 2 });
  });
});
