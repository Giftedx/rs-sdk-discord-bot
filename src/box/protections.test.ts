import { describe, expect, test } from 'bun:test';
import { bestFood, fleeTarget, startProtections, type ProtectionSdk, type Protections } from './protections';

const item = (slot: number, name: string, eat = true) => ({
  slot, id: slot, name, count: 1, optionsWithIndex: eat ? [{ text: 'Eat', opIndex: 1 }] : [{ text: 'Use', opIndex: 1 }],
});

function player(hp: number, maxHp: number, extra: Record<string, unknown> = {}) {
  return {
    name: 'p', combatLevel: 3, hp, maxHp, x: 0, z: 0, worldX: 3200, worldZ: 3200, level: 0, runEnergy: 100, runWeight: 0,
    animId: -1, spotanimId: -1, isDead: false, lifeId: 0, respawnCount: 0, lastDeathTick: null,
    combat: { inCombat: true, targetIndex: 5, targetType: 'npc' as const, lastDamageTick: 1 }, ...extra,
  };
}

function rig(state: ReturnType<typeof player>, inventory: ReturnType<typeof item>[], npcs: unknown[] = []) {
  const eaten: string[] = [];
  const walks: [number, number][] = [];
  const logs: string[] = [];
  let tickFn: (() => void) | null = null;
  let cleared = false;
  let t = 0;
  const sdk = {
    getState: () => ({ player: state }),
    getInventory: () => inventory,
    getNearbyNpc: (i: number) => (npcs as { index: number }[]).find(n => n.index === i) ?? null,
    getNearbyNpcs: () => npcs,
    sendWalk: async (x: number, z: number) => { walks.push([x, z]); return { success: true }; },
  } as unknown as ProtectionSdk;
  const bot = { eatFood: async (f: unknown) => { eaten.push((f as { name: string }).name); return { success: true, hpGained: 3, message: '' }; } };
  const p = startProtections(bot, sdk, {
    log: l => logs.push(l), now: () => t,
    setTimer: fn => { tickFn = fn; return 1; }, clearTimer: () => { cleared = true; },
  });
  return { p, eaten, walks, logs, advance: (ms: number) => { t += ms; }, hasTimer: () => tickFn !== null, cleared: () => cleared };
}

describe('protections', () => {
  test('bestFood picks the food that heals the most, allows Drink for FOOD_HEAL items, and skips other Drink items', () => {
    expect(bestFood([item(0, 'Shrimps'), item(1, 'Lobster'), item(2, 'Bones', false)])?.name).toBe('Lobster');
    expect(bestFood([item(0, 'Bones', false)])).toBeNull();
    expect(bestFood([item(0, 'Strange fruit'), item(1, 'Shrimps')])?.name).toBe('Shrimps');
    const drinkItem = (slot: number, name: string) => ({
      slot, id: slot + 100, name, count: 1, optionsWithIndex: [{ text: 'Drink', opIndex: 1 }],
    });
    expect(bestFood([drinkItem(0, 'Strength potion(4)'), drinkItem(1, 'Jug of wine')])?.name).toBe('Jug of wine');
    expect(bestFood([drinkItem(0, 'Beer')])).toBeNull();
    expect(bestFood([item(0, 'Nightshade'), item(1, 'Rock cake')])).toBeNull();
    // Two items have the name "Cooked karambwan". 3144 heals 18, and 3146 is the poorly cooked one that poisons.
    const lobster = { ...item(0, 'Lobster'), id: 379 };
    const karambwan = (id: number) => ({ ...item(1, 'Cooked karambwan'), id });
    expect(bestFood([lobster, karambwan(3146)])?.id).toBe(379);
    expect(bestFood([lobster, karambwan(3144)])?.id).toBe(3144);
    expect(bestFood([karambwan(3146)])).toBeNull();
  });

  test('each flight ends farther from the attacker, and never goes back into the fight', async () => {
    const me = { ...player(10, 10), worldX: 3203, worldZ: 3400 };
    const npc = { kind: 'npc', index: 5, name: 'Mugger', x: 3216, z: 3400, distance: 1, inCombat: true };
    const r = rig(me, [], [npc]);
    for (; me.worldX < 3215; me.worldX++) { r.advance(600); await r.p.tick(); }
    me.hp = 2;
    let far = 1;
    for (let i = 0; i < 4; i++) {
      const before = r.walks.length;
      r.advance(5_000);
      await r.p.tick();
      const [x, z] = r.walks.at(-1)!;
      expect(r.walks.length).toBeGreaterThan(before);
      Object.assign(me, { worldX: x, worldZ: z });
      expect(Math.hypot(x - npc.x, z - npc.z)).toBeGreaterThan(far + 8);
      far = Math.hypot(x - npc.x, z - npc.z);
    }
  });

  test('fleeTarget walks away from the attacker', () => {
    expect(fleeTarget({ worldX: 10, worldZ: 10 }, { x: 9, z: 10 }, 10)).toEqual({ x: 20, z: 10 });
    expect(fleeTarget({ worldX: 10, worldZ: 10 }, { x: 10, z: 10 }, 5)).toEqual({ x: 15, z: 10 });
  });

  test('above 40% HP nothing happens', async () => {
    const r = rig(player(9, 10), [item(0, 'Shrimps')]);
    await r.p.tick();
    expect(r.eaten).toEqual([]);
    expect(r.hasTimer()).toBe(true);
  });

  test('at 40% HP it eats the best food', async () => {
    const r = rig(player(4, 10), [item(0, 'Shrimps'), item(1, 'Trout')]);
    await r.p.tick();
    expect(r.eaten).toEqual(['Trout']);
    expect(r.p.status().eats).toBe(1);
  });

  test('at 25% HP with no food it runs from the attacker, at most once per interval', async () => {
    const npc = { kind: 'npc', index: 5, name: 'Goblin', x: 3199, z: 3200, distance: 1, inCombat: true };
    const r = rig(player(2, 10), [], [npc]);
    await r.p.tick();
    expect(r.walks).toEqual([[3210, 3200]]);
    await r.p.tick();
    expect(r.walks.length).toBe(1);
    r.advance(5_000);
    await r.p.tick();
    expect(r.walks.length).toBe(2);
    expect(r.logs.some(l => l.includes('ran from Goblin'))).toBe(true);
  });

  test('between 25% and 40% with no food it does not run', async () => {
    const r = rig(player(3, 10), []);
    await r.p.tick();
    expect(r.walks).toEqual([]);
  });

  test('off() stops the checks, on() starts them again, stop() clears the timer', async () => {
    const r = rig(player(1, 10), [item(0, 'Shrimps')]);
    r.p.off();
    await r.p.tick();
    expect(r.eaten).toEqual([]);
    r.p.on();
    await r.p.tick();
    expect(r.eaten).toEqual(['Shrimps']);
    r.p.stop();
    expect(r.cleared()).toBe(true);
    expect(r.p.status().enabled).toBe(false);
  });

  test('an error inside a check is caught and printed once', async () => {
    const logs: string[] = [];
    const sdk = { getState: () => { throw new Error('boom'); } } as unknown as ProtectionSdk;
    const p = startProtections({ eatFood: async () => ({ success: true, hpGained: 0, message: '' }) }, sdk, {
      log: l => logs.push(l), setTimer: () => 1, clearTimer: () => {},
    });
    await p.tick();
    await p.tick();
    expect(logs).toEqual(['[protections] error (shown once): boom']);
  });

  test('falls through to flee when eating fails at or below flee HP, and ignores Object.prototype keys in FOOD_HEAL', async () => {
    const walks: [number, number][] = [];
    const sdk = {
      getState: () => ({ player: { ...player(2, 10), combat: { inCombat: true, targetIndex: -1, targetType: null, lastDamageTick: 0 } }, inventory: [item(0, 'constructor')], nearbyNpcs: [] }),
      getInventory: () => [item(0, 'constructor')],
      getNearbyNpc: () => null,
      getNearbyNpcs: () => [],
      sendWalk: async (x: number, z: number) => { walks.push([x, z]); return { success: true }; },
    } as unknown as ProtectionSdk;
    const p = startProtections({ eatFood: async () => ({ success: false, hpGained: 0, message: 'busy' }) }, sdk, {
      setTimer: () => 1, clearTimer: () => {}, log: () => {},
    });
    await p.tick();
    expect(walks.length).toBe(1);
    expect(p.status().flees).toBe(1);
  });

  test('detects ranged/magic attacker via lastDamageTick within 8 ticks and widens fallback search to distance <= 10', async () => {
    const wizard = { kind: 'npc', index: 9, name: 'Dark wizard', x: 3192, z: 3200, distance: 8, inCombat: true };
    const st = {
      tick: 100,
      player: { ...player(2, 10), combat: { inCombat: false, targetIndex: -1, targetType: 'none' as const, lastDamageTick: 92 } },
    };
    const walks: [number, number][] = [];
    const logs: string[] = [];
    const sdk = {
      getState: () => st,
      getInventory: () => [],
      getNearbyNpc: () => null,
      getNearbyNpcs: () => [wizard],
      sendWalk: async (x: number, z: number) => { walks.push([x, z]); return { success: true }; },
    } as unknown as ProtectionSdk;
    const p = startProtections({ eatFood: async () => ({ success: false, hpGained: 0, message: '' }) }, sdk, {
      log: l => logs.push(l), setTimer: () => 1, clearTimer: () => {},
    });
    await p.tick();
    expect(walks).toEqual([[3210, 3200]]);
    expect(logs.some(l => l.includes('Dark wizard'))).toBe(true);

    // Older than 8 ticks: does not flee when not inCombat.
    st.tick = 101;
    const walksOld: [number, number][] = [];
    const p2 = startProtections({ eatFood: async () => ({ success: false, hpGained: 0, message: '' }) }, {
      ...sdk, sendWalk: async (x: number, z: number) => { walksOld.push([x, z]); return { success: true }; },
    } as unknown as ProtectionSdk, {
      log: () => {}, setTimer: () => 1, clearTimer: () => {},
    });
    await p2.tick();
    expect(walksOld).toEqual([]);
  });

  test('re-checks enabled after eatFood and puts failed food on 5s cooldown, resetting noFoodShown when food reappears', async () => {
    const inv = [item(0, 'Lobster'), item(1, 'Shrimps')];
    const logs: string[] = [];
    const eaten: string[] = [];
    const walks: [number, number][] = [];
    let t = 0;
    const st = player(3, 10);
    const sdk = {
      getState: () => ({ tick: 10, player: st }),
      getInventory: () => inv,
      getNearbyNpc: () => null,
      getNearbyNpcs: () => [],
      sendWalk: async (x: number, z: number) => { walks.push([x, z]); return { success: true }; },
    } as unknown as ProtectionSdk;
    const p = startProtections({
      eatFood: async f => {
        const it = f as { name: string };
        eaten.push(it.name);
        if (it.name === 'Lobster') return { success: false, hpGained: 0, message: 'busy' };
        return { success: true, hpGained: 3, message: '' };
      },
    }, sdk, { log: l => logs.push(l), now: () => t, setTimer: () => 1, clearTimer: () => {} });

    await p.tick();
    expect(eaten).toEqual(['Lobster']);
    expect(logs.at(-1)).toContain('failed to eat Lobster (busy)');
    await p.tick();
    expect(eaten).toEqual(['Lobster', 'Shrimps']);
    expect(p.status().eats).toBe(1);
    t += 5_001;
    await p.tick();
    expect(eaten).toEqual(['Lobster', 'Shrimps', 'Lobster']);

    // noFoodShown resets when food reappears.
    const saved = inv.splice(0, inv.length);
    st.hp = 2;
    await p.tick();
    expect(logs.filter(l => l.includes('and no food')).length).toBe(1);
    inv.push(saved[1]!); // Shrimps reappear
    await p.tick();
    inv.splice(0, inv.length);
    await p.tick();
    expect(logs.filter(l => l.includes('and no food')).length).toBe(2);

    // Calling off() while eatFood is awaiting skips eat counting and fleeing.
    inv.push(item(0, 'Shrimps'));
    const walksBefore = walks.length;
    let offDuringEat!: Protections;
    const pOff = startProtections({
      eatFood: async () => { offDuringEat.off(); return { success: false, hpGained: 0, message: 'cancelled' }; },
    }, sdk, { log: () => {}, setTimer: () => 1, clearTimer: () => {} });
    offDuringEat = pOff;
    await pOff.tick();
    expect(pOff.status().eats).toBe(0);
    expect(walks.length).toBe(walksBefore); // did not flee after off()
  });

  test('tries rotated fallback flee angles when primary fails and only sets lastFleeAt after a successful walk', async () => {
    const npc = { kind: 'npc', index: 5, name: 'Goblin', x: 3199, z: 3200, distance: 1, inCombat: true };
    const attempts: [number, number][] = [];
    let allowThird = false;
    let t = 0;
    const sdk = {
      getState: () => ({ tick: 10, player: player(2, 10) }),
      getInventory: () => [],
      getNearbyNpc: (i: number) => (i === 5 ? npc : null),
      getNearbyNpcs: () => [npc],
      sendWalk: async (x: number, z: number) => {
        attempts.push([x, z]);
        if (allowThird && attempts.length >= 3) return { success: true };
        return { success: false, message: 'blocked' };
      },
    } as unknown as ProtectionSdk;
    const p = startProtections({ eatFood: async () => ({ success: false, hpGained: 0, message: '' }) }, sdk, {
      log: () => {}, now: () => t, setTimer: () => 1, clearTimer: () => {},
    });

    // All walks fail: tries primary + 4 rotated angles (5 total), flees stays 0, lastFleeAt not set.
    await p.tick();
    expect(attempts).toEqual([
      [3210, 3200],
      [3204, 3204],
      [3204, 3196],
      [3200, 3206],
      [3200, 3194],
    ]);
    expect(p.status().flees).toBe(0);

    // Since lastFleeAt wasn't set, next tick at same timestamp retries immediately.
    attempts.length = 0;
    allowThird = true;
    await p.tick();
    expect(attempts.length).toBe(3);
    expect(p.status().flees).toBe(1);
    // Now on cooldown.
    attempts.length = 0;
    await p.tick();
    expect(attempts.length).toBe(0);
  });

  test('loops over remaining edible items at <= fleeAt before declaring no food / fleeing', async () => {
    const npc = { kind: 'npc', index: 5, name: 'Goblin', x: 3199, z: 3200, distance: 1, inCombat: true };
    const inv = [item(0, 'Lobster'), item(1, 'Trout'), item(2, 'Shrimps')];
    const eaten: string[] = [];
    const walks: [number, number][] = [];
    const logs: string[] = [];
    const sdk = {
      getState: () => ({ tick: 10, player: player(2, 10) }),
      getInventory: () => inv,
      getNearbyNpc: (i: number) => (i === 5 ? npc : null),
      getNearbyNpcs: () => [npc],
      sendWalk: async (x: number, z: number) => { walks.push([x, z]); return { success: true }; },
    } as unknown as ProtectionSdk;
    const p = startProtections({
      eatFood: async f => {
        const name = (f as { name: string }).name;
        eaten.push(name);
        if (name === 'Shrimps') return { success: true, hpGained: 3, message: '' };
        return { success: false, hpGained: 0, message: 'cant eat' };
      },
    }, sdk, { log: l => logs.push(l), setTimer: () => 1, clearTimer: () => {} });

    await p.tick();
    expect(eaten).toEqual(['Lobster', 'Trout', 'Shrimps']);
    expect(p.status().eats).toBe(1);
    expect(walks).toEqual([]);
    expect(logs.some(l => l.includes('and no food'))).toBe(false);
  });

  test('skips out-of-combat auto-eat when bank/shop/dialog is open, but still eats in combat', async () => {
    const eaten: string[] = [];
    let inCombat = false;
    let bankOpen = true;
    const sdk = {
      getState: () => ({
        tick: 10,
        player: { ...player(3, 10), combat: { inCombat, targetIndex: -1, targetType: 'none' as const, lastDamageTick: -1 } },
        bank: { isOpen: bankOpen },
      }),
      getInventory: () => [item(0, 'Shrimps')],
      getNearbyNpc: () => null,
      getNearbyNpcs: () => [],
      sendWalk: async () => ({ success: true }),
    } as unknown as ProtectionSdk;
    const p = startProtections({
      eatFood: async f => { eaten.push((f as { name: string }).name); return { success: true, hpGained: 3, message: '' }; },
    }, sdk, { log: () => {}, setTimer: () => 1, clearTimer: () => {} });

    await p.tick();
    expect(eaten).toEqual([]);

    inCombat = true;
    await p.tick();
    expect(eaten).toEqual(['Shrimps']);
  });

  test('verifies tile movement after sendWalk and exposes fleeing, signal, and onFlee', async () => {
    const npc = { kind: 'npc', index: 5, name: 'Goblin', x: 3199, z: 3200, distance: 1, inCombat: true };
    const st = player(2, 10);
    const attempts: [number, number][] = [];
    let fleeEvents = 0;
    const sdk = {
      getState: () => ({ tick: 10, player: st }),
      getInventory: () => [],
      getNearbyNpc: (i: number) => (i === 5 ? npc : null),
      getNearbyNpcs: () => [npc],
      sendWalk: async (x: number, z: number) => {
        attempts.push([x, z]);
        // Primary tile is blocked (worldX stays 3200); second candidate moves the player!
        if (attempts.length >= 2) st.worldX = x;
        return { success: true };
      },
      waitForTicks: async () => {},
    } as unknown as ProtectionSdk;
    const p = startProtections({ eatFood: async () => ({ success: false, hpGained: 0, message: '' }) }, sdk, {
      log: () => {},
      setTimer: () => 1,
      clearTimer: () => {},
      onFlee: () => { fleeEvents++; },
    });
    let listenerCalled = 0;
    p.onFlee(() => { listenerCalled++; });
    expect(p.fleeing).toBe(false);
    expect(p.signal.aborted).toBe(false);

    await p.tick();
    expect(attempts.length).toBe(2);
    expect(p.status().flees).toBe(1);
    expect(p.fleeing).toBe(true);
    expect(p.signal.aborted).toBe(true);
    expect(fleeEvents).toBe(1);
    expect(listenerCalled).toBe(1);

    // Recovering HP resets fleeing and issues a fresh non-aborted signal.
    st.hp = 9;
    await p.tick();
    expect(p.fleeing).toBe(false);
    expect(p.signal.aborted).toBe(false);
  });

  test('F-009: emits onFlee once per flee attempt even when all 5 candidates fail', async () => {
    const npc = { kind: 'npc', index: 5, name: 'Goblin', x: 3199, z: 3200, distance: 1, inCombat: true };
    let abortedBeforeFirstWalk = false;
    let walks = 0;
    let onFleeCount = 0;
    let listenerCount = 0;
    let p!: Protections;
    const sdk = {
      getState: () => ({ tick: 10, player: player(2, 10) }),
      getInventory: () => [],
      getNearbyNpc: (i: number) => (i === 5 ? npc : null),
      getNearbyNpcs: () => [npc],
      sendWalk: async () => {
        if (walks === 0) abortedBeforeFirstWalk = p.signal.aborted;
        walks++;
        return { success: false, message: 'blocked' };
      },
    } as unknown as ProtectionSdk;
    p = startProtections({ eatFood: async () => ({ success: false, hpGained: 0, message: '' }) }, sdk, {
      log: () => {},
      setTimer: () => 1,
      clearTimer: () => {},
      onFlee: () => { onFleeCount++; },
    });
    p.onFlee(() => { listenerCount++; });

    await p.tick();
    expect(abortedBeforeFirstWalk).toBe(true);
    expect(walks).toBe(5);
    expect(onFleeCount).toBe(1);
    expect(listenerCount).toBe(1);
    expect(p.status().flees).toBe(0);
  });

  test('F-009: returns early and resets flee state when player dies or disconnects during flee', async () => {
    const npc = { kind: 'npc', index: 5, name: 'Goblin', x: 3199, z: 3200, distance: 1, inCombat: true };

    // Case 1: player dies during waitForTicks(2) after sendWalk returns success
    const stDead = player(2, 10);
    const logsDead: string[] = [];
    let walksDead = 0;
    const sdkDead = {
      getState: () => ({ tick: 10, player: stDead }),
      getInventory: () => [],
      getNearbyNpc: (i: number) => (i === 5 ? npc : null),
      getNearbyNpcs: () => [npc],
      sendWalk: async () => { walksDead++; return { success: true }; },
      waitForTicks: async () => { stDead.isDead = true; stDead.hp = 0; },
    } as unknown as ProtectionSdk;
    const pDead = startProtections({ eatFood: async () => ({ success: false, hpGained: 0, message: '' }) }, sdkDead, {
      log: l => logsDead.push(l), setTimer: () => 1, clearTimer: () => {},
    });
    await pDead.tick();
    expect(walksDead).toBe(1);
    expect(pDead.status().flees).toBe(0);
    expect(pDead.fleeing).toBe(false);
    expect(pDead.signal.aborted).toBe(false);
    expect(logsDead.some(l => l.includes('ran from'))).toBe(false);

    // Case 2: player disconnects (player: null) during failed sendWalk — stops without trying remaining candidates
    let connected = true;
    let walksDisc = 0;
    const sdkDisc = {
      getState: () => (connected ? { tick: 10, player: player(2, 10) } : { tick: 11, player: null }),
      getInventory: () => [],
      getNearbyNpc: (i: number) => (i === 5 ? npc : null),
      getNearbyNpcs: () => [npc],
      sendWalk: async () => { walksDisc++; connected = false; return { success: false, message: 'disconnected' }; },
    } as unknown as ProtectionSdk;
    const pDisc = startProtections({ eatFood: async () => ({ success: false, hpGained: 0, message: '' }) }, sdkDisc, {
      log: () => {}, setTimer: () => 1, clearTimer: () => {},
    });
    await pDisc.tick();
    expect(walksDisc).toBe(1);
    expect(pDisc.status().flees).toBe(0);
    expect(pDisc.fleeing).toBe(false);
    expect(pDisc.signal.aborted).toBe(false);
  });

  test('F-008: recaptures player position before each flee candidate so prior partial movement does not mask zero movement', async () => {
    const npc = { kind: 'npc', index: 5, name: 'Goblin', x: 3199, z: 3200, distance: 1, inCombat: true };
    const st = { tick: 10, player: player(2, 10) };
    const attempts: [number, number][] = [];
    const sdk = {
      getState: () => ({ tick: st.tick, player: { ...st.player } }),
      getInventory: () => [],
      getNearbyNpc: (i: number) => (i === 5 ? npc : null),
      getNearbyNpcs: () => [npc],
      sendWalk: async (x: number, z: number) => {
        attempts.push([x, z]);
        if (attempts.length === 1) {
          // Candidate 1 moves 1 tile then fails.
          st.player.worldX += 1;
          return { success: false, message: 'blocked partway' };
        }
        // Candidate 2+ succeed at RPC level, but produce zero movement across waitForTicks(2).
        return { success: true };
      },
      waitForTicks: async () => {
        st.tick += 2;
      },
    } as unknown as ProtectionSdk;
    const p = startProtections({ eatFood: async () => ({ success: false, hpGained: 0, message: '' }) }, sdk, {
      log: () => {}, setTimer: () => 1, clearTimer: () => {},
    });

    await p.tick();
    // Candidate 2 produced zero movement across waitForTicks(2), so protections must continue through all 5 candidates and record 0 flees.
    expect(attempts.length).toBe(5);
    expect(p.status().flees).toBe(0);
  });

  test('configure() adjusts eatAt, fleeAt, and reserve, and FOOD_HEAL covers expanded rev-289 foods', async () => {
    expect(bestFood([item(0, 'Trout'), item(1, 'Cooked karambwan'), item(2, 'Manta ray')])?.name).toBe('Manta ray');
    expect(bestFood([item(0, 'Trout'), item(1, 'Lobster')], undefined, ['Lobster'])?.name).toBe('Trout');

    const st = player(15, 20);
    const inv = [item(0, 'Shark'), item(1, 'Tuna')];
    const eaten: string[] = [];
    let t = 0;
    const sdk = {
      getState: () => ({ tick: 1, player: st }),
      getInventory: () => inv,
      getNearbyNpc: () => null,
      getNearbyNpcs: () => [],
      sendWalk: async () => ({ success: true }),
    } as unknown as ProtectionSdk;
    const p = startProtections({
      eatFood: async f => { eaten.push((f as { name: string }).name); return { success: true, hpGained: 10, message: '' }; },
    }, sdk, { log: () => {}, now: () => t, setTimer: () => 1, clearTimer: () => {} });

    // At 15/20 (75%) default eatAt (40%) does nothing.
    await p.tick();
    expect(eaten).toEqual([]);

    // Configure eatAt=0.80 and reserve Shark -> eats Tuna instead of Shark.
    p.configure({ eatAt: 0.8, reserve: /shark/i });
    await p.tick();
    expect(eaten).toEqual(['Tuna']);
    expect(p.status().eats).toBe(1);
  });

  test('dynamic HP floor (2 * recentMaxHit), 1800ms eat cooldown, and critical-HP eat with UI open', async () => {
    const st = player(15, 50);
    const inv = [item(0, 'Lobster')];
    const eaten: string[] = [];
    let bankOpen = true;
    let t = 0;
    const events: Array<{ tick: number; type: 'damage_taken'; damage: number; sourceType: 'npc'; sourceIndex: number; targetType: 'player'; targetIndex: number }> = [];
    const sdk = {
      getState: () => ({
        tick: 10,
        player: st,
        combatEvents: events,
        bank: { isOpen: bankOpen },
      }),
      getInventory: () => inv,
      getNearbyNpc: () => null,
      getNearbyNpcs: () => [],
      sendWalk: async () => ({ success: true }),
    } as unknown as ProtectionSdk;
    const p = startProtections({
      eatFood: async f => { eaten.push((f as { name: string }).name); return { success: true, hpGained: 12, message: '' }; },
    }, sdk, { log: () => {}, now: () => t, setTimer: () => 1, clearTimer: () => {} });

    // Above 40% (15/50 = 30% -> wait, use 25/50 = 50% with max hit 14 => floor 28!).
    st.hp = 25;
    st.combat = { inCombat: true, targetIndex: -1, targetType: 'none' as 'npc' | 'none', lastDamageTick: 9 } as typeof st.combat;
    events.push({ tick: 9, type: 'damage_taken', damage: 14, sourceType: 'npc', sourceIndex: 1, targetType: 'player', targetIndex: 0 });
    await p.tick();
    expect(eaten).toEqual(['Lobster']);

    // Within 1800ms cooldown -> does not spam eat on next tick.
    t += 600;
    await p.tick();
    expect(eaten).toEqual(['Lobster']);

    // Past 1800ms cooldown + critical HP (<= 25% = 12/50) even out of combat with bank open -> eats!
    t += 1_300;
    st.hp = 12;
    st.combat = { inCombat: false, targetIndex: -1, targetType: 'none' as 'npc' | 'none', lastDamageTick: -1 } as typeof st.combat;
    events.length = 0;
    await p.tick();
    expect(eaten).toEqual(['Lobster', 'Lobster']);
    void bankOpen;
  });

  test.each([0, 6400])('wilderness flee prefers a lower bracket with offset %i', async offset => {
    const npc = { kind: 'npc', index: 5, name: 'Skeleton', x: 3088, z: 3545 + offset, distance: 1, inCombat: true };
    const st = player(10, 10);
    // Walk north into deeper Wilderness along a trail: (3088, 3530) -> (3088, 3540) -> (3088, 3546)
    st.worldX = 3088;
    st.worldZ = 3530 + offset;
    const walks: [number, number][] = [];
    const sdk = {
      getState: () => ({ tick: 20, player: { ...st } }),
      getInventory: () => [item(0, 'Shrimps')],
      getNearbyNpc: (i: number) => (i === 5 ? npc : null),
      getNearbyNpcs: () => [npc],
      sendWalk: async (x: number, z: number) => { walks.push([x, z]); return { success: true }; },
    } as unknown as ProtectionSdk;
    let invEmpty = false;
    const sdkDynamic = {
      ...sdk,
      getInventory: () => (invEmpty ? [] : [item(0, 'Shrimps')]),
    } as unknown as ProtectionSdk;
    const p = startProtections({ eatFood: async () => ({ success: false, hpGained: 0, message: '' }) }, sdkDynamic, {
      log: () => {}, setTimer: () => 1, clearTimer: () => {},
    });

    // Record trail while HP is full.
    await p.tick();
    st.worldZ = 3540 + offset;
    await p.tick();
    st.worldZ = 3546 + offset;
    await p.tick();

    // Now drop HP to 2/10 with no food while attacker is south (z=3545) — primary vector points north (deeper wildy),
    // but Wilderness-safe + trail backtrack must flee SOUTH to lower wildernessLevel!
    invEmpty = true;
    st.hp = 2;
    await p.tick();
    expect(walks.length).toBe(1);
    expect(walks[0]![1]).toBeLessThan(st.worldZ);
  });

  test('M6: deduplicates persistent combatEvents and snapshots existing events on lifeId respawn', async () => {
    const st = player(30, 50);
    st.combat = { inCombat: true, targetIndex: -1, targetType: 'none' as 'npc' | 'none', lastDamageTick: 9 } as typeof st.combat;
    const events: Array<{ tick: number; observationId: number; type: 'damage_taken'; damage: number; sourceType: 'npc'; sourceIndex: number; targetType: 'player'; targetIndex: number }> = [
      { tick: 9, observationId: 100, type: 'damage_taken', damage: 18, sourceType: 'npc', sourceIndex: 1, targetType: 'player', targetIndex: 0 },
    ];
    const eaten: string[] = [];
    let t = 0;
    const sdk = {
      getState: () => ({ tick: 10, player: st, combatEvents: events }),
      getInventory: () => [item(0, 'Lobster')],
      getNearbyNpc: () => null,
      getNearbyNpcs: () => [],
      sendWalk: async () => ({ success: true }),
    } as unknown as ProtectionSdk;
    const p = startProtections({
      eatFood: async f => { eaten.push((f as { name: string }).name); return { success: true, hpGained: 12, message: '' }; },
    }, sdk, { log: () => {}, now: () => t, setTimer: () => 1, clearTimer: () => {} });

    // First tick records hit 18 -> floor 36 -> eats at 30/50 (60% > 40% eatAt).
    await p.tick();
    expect(eaten).toEqual(['Lobster']);

    // Advance past MAX_HIT_WINDOW_MS (30s) with the SAME persistent combatEvents buffer still holding obs 100.
    // Must NOT re-record obs 100, so 30/50 must NOT trigger another eat.
    t += 35_000;
    await p.tick();
    expect(eaten).toEqual(['Lobster']);

    // Add a fresh high hit in obs 200 (damage 20 -> floor 40) on the same lifeId, then respawn to lifeId=1
    // while obs 200 stays in the rolling buffer. On the new life, obs 200 must be snapshotted as seen and NOT eat!
    events.push({ tick: 60, observationId: 200, type: 'damage_taken', damage: 20, sourceType: 'npc', sourceIndex: 1, targetType: 'player', targetIndex: 0 });
    st.lifeId = 1;
    st.hp = 35;
    await p.tick();
    expect(eaten).toEqual(['Lobster']);
    // Next tick on the same new lifeId with obs 200 still present also must NOT eat.
    t += 2_000;
    await p.tick();
    expect(eaten).toEqual(['Lobster']);
  });

  test('L2: configure({ reserve }) updates cached reserve matcher', async () => {
    const st = player(10, 50);
    const inv = [item(0, 'Shark'), item(1, 'Tuna')];
    const eaten: string[] = [];
    let t = 0;
    const sdk = {
      getState: () => ({ tick: 1, player: st }),
      getInventory: () => inv,
      getNearbyNpc: () => null,
      getNearbyNpcs: () => [],
      sendWalk: async () => ({ success: true }),
    } as unknown as ProtectionSdk;
    const p = startProtections({
      eatFood: async f => { eaten.push((f as { name: string }).name); return { success: true, hpGained: 10, message: '' }; },
    }, sdk, { log: () => {}, now: () => t, setTimer: () => 1, clearTimer: () => {}, reserve: ['Shark'] });

    await p.tick();
    expect(eaten).toEqual(['Tuna']);
    t += 2_000;
    p.configure({ reserve: null });
    await p.tick();
    expect(eaten).toEqual(['Tuna', 'Shark']);
  });

  test('a hit by another player on an NPC near us is no damage to us', async () => {
    const hit = (targetType: string) => ({ tick: 5, type: 'damage_taken', damage: 20, sourceType: 'other_player', sourceIndex: 1, targetType, targetIndex: 7 });
    for (const [targetType, meals] of [['npc', 0], ['player', 1]] as const) {
      const eaten: string[] = [];
      const state = { player: player(39, 40, { combat: { inCombat: false, targetIndex: -1, targetType: 'none', lastDamageTick: -1 } }), combatEvents: [hit(targetType)] };
      const sdk = { getState: () => state, getInventory: () => [item(0, 'Lobster')], getNearbyNpc: () => null, getNearbyNpcs: () => [], sendWalk: async () => ({ success: true }) } as unknown as ProtectionSdk;
      const p = startProtections({ eatFood: async (f: unknown) => { eaten.push((f as { name: string }).name); return { success: true, hpGained: 1, message: '' }; } }, sdk,
        { log: () => {}, now: () => 0, setTimer: () => 1, clearTimer: () => {} });
      await p.tick();
      p.off();
      expect(eaten.length).toBe(meals);
    }
  });

  test('a successful escape ends the flee state while HP is still low', async () => {
    const fighting = { inCombat: true, targetIndex: 5, targetType: 'npc' as const, lastDamageTick: 1 };
    const me = player(5, 40, { combat: fighting });
    const sdk = {
      getState: () => ({ player: me }), getInventory: () => [], getNearbyNpc: () => null, getNearbyNpcs: () => [],
      sendWalk: async (x: number, z: number) => { me.worldX = x; me.worldZ = z; return { success: true }; },
    } as unknown as ProtectionSdk;
    const p = startProtections({ eatFood: async () => ({ success: false, hpGained: 0, message: '' }) }, sdk, { log: () => {}, now: () => 60_000, setTimer: () => 1, clearTimer: () => {} });
    await p.tick();
    expect(p.fleeing).toBe(true);
    me.combat = { inCombat: false, targetIndex: -1, targetType: 'none' as never, lastDamageTick: -1 };
    await p.tick();
    expect(p.fleeing).toBe(false);
    expect(p.signal.aborted).toBe(false);
    p.off();
  });
});
