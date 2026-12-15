import { describe, expect, test } from 'bun:test';
import {
  crossTollGate,
  ensureBank,
  estimatePathCost,
  findBank,
  islandOf,
  nearestBank,
  nearestSite,
  nearestSites,
  resolveDestination,
  resolvePlace,
  safeWalkTo,
  safeWaypoints,
  tollGateBetween,
  type HelperSdk,
} from './helpers';

const player = (x: number, z: number, level = 0) => ({
  name: 'p', combatLevel: 3, hp: 10, maxHp: 10, x: 0, z: 0, worldX: x, worldZ: z, level, runEnergy: 100, runWeight: 0,
  animId: -1, spotanimId: -1, isDead: false, lifeId: 0, respawnCount: 0, lastDeathTick: null,
  combat: { inCombat: false, targetIndex: -1, targetType: 'none' as const, lastDamageTick: -1 },
});
const coins = (count: number) => [{ slot: 0, id: 995, name: 'Coins', count, optionsWithIndex: [] }];
const at = (x: number, z: number, extra: Record<string, unknown> = {}) =>
  ({ getState: () => ({ player: player(x, z), ...extra }), getInventory: () => (extra.inventory as never[]) ?? [] }) as unknown as HelperSdk;

describe('place resolver', () => {
  test('resolves banks, areas and "<area> <kind>" names from knowledge/world and cites the source', () => {
    expect(resolvePlace('Catherby')).toMatchObject({ x: 2809, z: 3441, from: 'area:catherby' });
    expect(resolvePlace("seers' village bank")).toMatchObject({ x: 2727, z: 3493, from: 'bank:seers-village-bank:0' });
    expect(resolvePlace('al kharid furnace')).toMatchObject({ x: 3274, z: 3184, from: 'furnace:al-kharid:0' });
    expect(resolvePlace('Fishing Guild')?.from).toBe('area:fishing-guild');
    // SAFE_DESTINATIONS keep precedence.
    expect(resolveDestination('lumbridge')).toEqual({ x: 3222, z: 3218 });
  });

  test('an unknown name resolves to null and safeWalkTo throws with the name instead of walking elsewhere', async () => {
    expect(resolvePlace('narnia')).toBeNull();
    expect(resolveDestination('nearest bank')).toBeNull(); // no player state given
    const walks: [number, number][] = [];
    const bot = { walkTo: async (x: number, z: number) => { walks.push([x, z]); return { success: true }; } };
    await expect(safeWalkTo(bot, at(3222, 3218), 'narnia')).rejects.toThrow('unknown destination "narnia"');
    expect(walks).toEqual([]);
  });

  test('"nearest <kind>" picks the nearest site by path from the player', () => {
    expect(resolvePlace('nearest furnace', at(3222, 3218))).toMatchObject({ x: 3225, z: 3255, from: 'nearest:furnace' });
  });
});

describe('nearest sites and banks', () => {
  test('nearestBank uses the full bank list and named banks resolve exactly', () => {
    expect(nearestBank(at(2810, 3440))?.name).toBe('Catherby');
    expect(nearestBank(at(2600, 3300))?.name).toBe('Ardougne North');
    expect(nearestBank(at(3300, 3200))?.name).toBe('Al Kharid');
    expect(findBank('varrock west bank')).toMatchObject({ x: 3185, z: 3440 });
    expect(findBank('nowhere')).toBeNull();
  });

  test('a bank behind the toll gate wins only with 10 coins on hand', () => {
    expect(nearestBank(at(3240, 3200))?.name).toBe('Draynor');
    const paid = nearestBank(at(3240, 3200, { inventory: coins(50) }));
    expect(paid).toMatchObject({ name: 'Al Kharid', toll: true });
    expect(nearestBank(at(3240, 3200), { tollWaived: true })?.name).toBe('Al Kharid');
  });

  test('banks on another island and behind quest or skill gates are left out', () => {
    // Musa Point on Karamja: Shilo Village bank needs a quest; mainland banks are across the sea.
    expect(islandOf(2920, 3170)).toBe('karamja');
    expect(nearestBank(at(2920, 3170))).toBeNull();
    // The Fishing Guild bank needs Fishing 68.
    const low = nearestBank(at(2600, 3410));
    expect(low?.name).not.toBe('Fishing Guild');
    const high = nearestBank({
      getState: () => ({ player: player(2600, 3410), skills: [{ name: 'Fishing', level: 76, baseLevel: 76, experience: 0 }] }),
      getInventory: () => [],
    } as unknown as HelperSdk);
    expect(high?.name).toBe('Fishing Guild');
  });

  test('nearestSites finds shark spots, willow trees and imp spawns with stand tiles and areas', () => {
    const sharks = nearestSites(at(2810, 3440), 'fishing shark');
    expect(sharks.slice(0, 2).every(s => s.name.includes('near Catherby'))).toBe(true);
    expect(sharks.every(s => s.fish?.some(m => m.op === 'Harpoon' && m.catches.some(([item, lvl]) => item === 'Raw shark' && lvl === 76)))).toBe(true);
    // The Fishing Guild spot needs Fishing 68 unless includeRestricted.
    expect(sharks.some(s => s.area === 'Fishing Guild')).toBe(false);
    expect(nearestSites(at(2810, 3440), 'fishing', { filter: 'shark', includeRestricted: true }).some(s => s.area === 'Fishing Guild')).toBe(true);

    expect(nearestSite(at(3092, 3243), 'willow trees')?.what).toHaveProperty('willow');
    const imps = nearestSites(at(3222, 3218), 'imp', { limit: 3 });
    expect(imps.length).toBe(3);
    expect(imps[0]).toMatchObject({ kind: 'npc', x: 3217, z: 3226 });
    expect(nearestSite(at(3094, 3500), 'imp')?.wild).toBe(0);
  });
});

describe('route rails', () => {
  test('east Varrock shops and Al Kharid use the eastern road in both directions', () => {
    const east = { x: 3280, z: 3324 };
    for (const town of [{ x: 3253, z: 3402 }, { x: 3253, z: 3420 }]) {
      for (const shop of [{ x: 3322, z: 3194 }, { x: 3288, z: 3212 }]) {
        expect(safeWaypoints(town, shop)).toEqual([east, shop]);
        expect(safeWaypoints(shop, town)).toEqual([east, town]);
        expect(tollGateBetween(east, shop)).toBeNull();
      }
    }
  });

  test('Rimmington to Falador walks directly instead of detouring through Draynor and Varrock', () => {
    expect(safeWaypoints({ x: 2956, z: 3214 }, { x: 2947, z: 3368 })).toEqual([{ x: 2947, z: 3368 }]);
    expect(safeWaypoints({ x: 2947, z: 3368 }, { x: 2956, z: 3214 })).toEqual([{ x: 2956, z: 3214 }]);
  });

  test('tollGateBetween detects legs across the Al Kharid fence only', () => {
    expect(tollGateBetween({ x: 3222, z: 3218 }, { x: 3269, z: 3167 })?.label).toBe('Al Kharid toll gate');
    expect(tollGateBetween({ x: 3269, z: 3167 }, { x: 3308, z: 3120 })).toBeNull();
    expect(tollGateBetween({ x: 3222, z: 3218 }, { x: 3308, z: 3120 })).not.toBeNull();
    expect(tollGateBetween({ x: 3253, z: 3420 }, { x: 3300, z: 3309 })).toBeNull();
    expect(estimatePathCost({ x: 3222, z: 3218 }, { x: 3269, z: 3167 })).toBeGreaterThan(Math.hypot(47, 51));
  });
});

/** A fake world around the toll gate: walking moves the player; the gate opens a toll dialog. */
function tollWorld(opts: { coins: number; waived?: boolean }) {
  const pos = { x: 3222, z: 3218 };
  const walks: [number, number][] = [];
  const clicks: number[] = [];
  let dialog: { isOpen: boolean; isWaiting: boolean; options: { index: number; text: string }[] } = { isOpen: false, isWaiting: false, options: [] };
  const gate = { id: 2882, name: 'Gate', x: 3268, z: 3227, level: 0, distance: 1, options: ['Open'], optionsWithIndex: [{ text: 'Open', opIndex: 1 }], reachable: true };
  const sdk = {
    getState: () => ({ player: player(pos.x, pos.z), nearbyLocs: [gate], dialog, inventory: coins(opts.coins) }),
    getInventory: () => (opts.coins > 0 ? coins(opts.coins) : []),
    getDialog: () => dialog,
    waitForTicks: async () => {},
    sendInteractLoc: async () => {
      if (opts.waived) pos.x = 3268;
      else dialog = { isOpen: true, isWaiting: false, options: [{ index: 1, text: 'Yes, ok.' }, { index: 2, text: 'No thank you.' }] };
      return { success: true, message: 'ok' };
    },
    sendClickDialog: async (opt = 0) => {
      clicks.push(opt);
      if (opt === 1) pos.x = 3268;
      dialog = { isOpen: false, isWaiting: false, options: [] };
      return { success: true, message: 'ok' };
    },
  } as unknown as HelperSdk;
  const bot = {
    walkTo: async (x: number, z: number) => {
      walks.push([x, z]);
      // The fence blocks a walk across it; the toll gate is the only way.
      if (tollGateBetween(pos, { x, z })) return { success: false, message: 'blocked by the fence' };
      pos.x = x;
      pos.z = z;
      return { success: true };
    },
  };
  return { sdk, bot, pos, walks, clicks };
}

describe('toll gate crossing', () => {
  test('a rejected reply does not pay the toll or repeat the click', async () => {
    const w = tollWorld({ coins: 25 });
    w.sdk.sendClickDialog = async (index = 0) => {
      w.clicks.push(index);
      return { success: false, reason: 'stale_dialog', message: 'Changed' };
    };
    const res = await crossTollGate(w.bot, w.sdk);
    expect(res).toMatchObject({ ok: false, paid: false });
    expect(res.message).toContain('stale_dialog');
    expect(w.clicks).toEqual([1]);
  });

  test('safeWalkTo pays the Al Kharid toll on the way to the Al Kharid bank', async () => {
    const w = tollWorld({ coins: 25 });
    const logs: string[] = [];
    const res = await safeWalkTo(w.bot, w.sdk, 'al kharid bank', { log: l => logs.push(l) });
    expect(res).toBe('ok');
    expect(w.walks).toEqual([[3266, 3227], [3269, 3167]]);
    expect(w.clicks).toEqual([1]);
    expect(logs).toContain('toll gate: Paid 10 coins at the Al Kharid toll gate');
    expect(w.pos).toEqual({ x: 3269, z: 3167 });
  });

  test('without coins it declines the toll and fails loudly, and passes free when the toll is waived', async () => {
    const poor = tollWorld({ coins: 3 });
    const r = await crossTollGate(poor.bot, poor.sdk);
    expect(r.ok).toBe(false);
    expect(r.message).toContain('costs 10 coins and only 3 are carried');
    expect(poor.clicks).toEqual([2]);
    expect(await safeWalkTo(poor.bot, poor.sdk, { x: 3269, z: 3167 }, { log: () => {} })).toBe('failed');

    const waived = tollWorld({ coins: 0, waived: true });
    const free = await crossTollGate(waived.bot, waived.sdk);
    expect(free).toMatchObject({ ok: true, paid: false });
  });

  test('crossings: false walks the leg as given', async () => {
    const w = tollWorld({ coins: 25 });
    expect(await safeWalkTo(w.bot, w.sdk, { x: 3269, z: 3167 }, { crossings: false, log: () => {} })).toBe('failed');
    expect(w.clicks).toEqual([]);
  });

  test('ensureBank with a named bank uses exactly that bank and rejects unknown names', async () => {
    let opened = false;
    const walks: [number, number][] = [];
    const bot = {
      walkTo: async (x: number, z: number) => { walks.push([x, z]); return { success: true }; },
      openBank: async () => { opened = true; return { success: true }; },
    };
    const sdk = at(3240, 3260);
    const unknown = await ensureBank(bot, sdk, { bank: 'Hogwarts' });
    expect(unknown.ok).toBe(false);
    expect(unknown.message).toContain('unknown bank "Hogwarts"');
    const named = await ensureBank(bot, sdk, { bank: 'varrock east' });
    expect(named.ok).toBe(true);
    expect(opened).toBe(true);
    expect(walks.at(-1)).toEqual([3254, 3420]);
  });
});
