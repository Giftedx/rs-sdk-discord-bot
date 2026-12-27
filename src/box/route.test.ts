import { beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { worldKnowledge, type WorldLink } from '../shared/world-knowledge';
import { planRoute, travelTo, type HelperBot, type HelperSdk } from './helpers';
import { describeRoute, loadWalkMap, planOnMap, type RoutePlan, type WalkMap } from './route';

/** Rooms are rows of 10 tiles: room n covers x 0-9 at z = n, with a wall between the rows. */
const rooms: WalkMap = {
  open: (x, z) => x >= 1 && x <= 10 && z >= 1 && z <= 9,
  step: (x, _z, _l, dx, dz) => dz === 0 && x + dx >= 1 && x + dx <= 10,
};
const link = (id: number, from: [number, number], to: [number, number], extra: Partial<WorldLink> = {}): WorldLink =>
  ({ id, name: `Ladder ${id}`, at: [from[0], from[1]], ops: ['Climb-up'], from: [...from, 0, from[1]], to: [...to, 0, to[1]], ...extra });
const world = (...links: WorldLink[]) => ({ links: () => links, voids: () => [] });
const tile = (x: number, z: number) => ({ x, z, level: 0 });
const used = (plan: RoutePlan) => plan.steps.flatMap(s => (s.kind === 'walk' ? [] : [s.link.id ?? s.link.trip]));

describe('route planner', () => {
  test('a place in the same area is a plain walk, also with no link at all', () => {
    expect(planOnMap(rooms, tile(1, 1), tile(9, 1), { world: world() })).toEqual({ ok: true, steps: [{ kind: 'walk', to: tile(9, 1) }], needs: [] });
    expect(planOnMap(rooms, tile(1, 1), tile(9, 1), { world: world(link(1, [5, 1], [5, 2])) }).steps).toHaveLength(1);
  });

  test('a route goes through several links in order and walks between them', () => {
    const w = world(link(1, [5, 1], [5, 2]), link(2, [8, 2], [8, 3]), link(3, [5, 2], [5, 1]));
    const plan = planOnMap(rooms, tile(1, 1), tile(2, 3), { world: w });
    expect(used(plan)).toEqual([1, 2]);
    expect(plan.steps.map(s => s.kind)).toEqual(['walk', 'use', 'walk', 'use', 'walk']);
    expect(describeRoute(plan)).toContain('2. Climb-up: Ladder 1 at (5, 1). It leads to (5, 2).');
  });

  test('a known low level closes a link, an unknown condition only makes it dearer', () => {
    const hard = link(1, [2, 1], [2, 2], { needs: ['mining level 60'] });
    const far = link(2, [10, 1], [10, 2], { needs: ['a pickaxe'] });
    expect(used(planOnMap(rooms, tile(1, 1), tile(1, 2), { world: world(hard, far), skill: () => 60 }))).toEqual([1]);
    const low = planOnMap(rooms, tile(1, 1), tile(1, 2), { world: world(hard, far), skill: () => 10 });
    expect(used(low)).toEqual([2]);
    expect(low.needs).toEqual(['a pickaxe']);
    const closed = planOnMap(rooms, tile(1, 1), tile(1, 2), { world: world(hard), skill: () => 10 });
    expect(closed).toMatchObject({ ok: false });
    expect(closed.reason).toContain('mining level 60');
  });

  test('a failed link is left out, and a trip is used only when it is allowed', () => {
    const near = link(1, [2, 1], [2, 2]);
    const boat: WorldLink = { ...link(0, [3, 1], [3, 2]), id: undefined, trip: 'boat:x', name: 'boat to X', ops: [] };
    const w = world(near, boat);
    expect(used(planOnMap(rooms, tile(1, 1), tile(1, 2), { world: w }))).toEqual([1]);
    expect(used(planOnMap(rooms, tile(1, 1), tile(1, 2), { world: w, avoid: new Set([near]) }))).toEqual(['boat:x']);
    expect(planOnMap(rooms, tile(1, 1), tile(1, 2), { world: w, avoid: new Set([near]), trips: false }).ok).toBe(false);
  });

  test('the Wilderness and a place with no open tile are refused with the reason', () => {
    expect(planOnMap(rooms, tile(1, 1), tile(3100, 3600), { world: world() }).reason).toContain('Wilderness');
    expect(planOnMap(rooms, tile(1, 1), tile(500, 500), { world: world() }).reason).toContain('No open tile near the destination (500, 500)');
    expect(planOnMap(rooms, tile(1, 1), tile(1, 5), { world: world() }).reason).toContain('No known way leaves');
  });
});

describe.skipIf(!existsSync(resolve(import.meta.dir, '../../vendor/rs-sdk/sdk/collision-data.json')))('route planner on the real map', () => {
  let map: WalkMap;
  beforeAll(async () => { map = await loadWalkMap(); });
  const lumbridge = tile(3222, 3218);
  const plan = (from: { x: number; z: number; level: number }, to: { x: number; z: number; level: number }, level = 99) =>
    planOnMap(map, from, to, { skill: () => level });

  test('the Ice Queen is reached through the rock slide and the ladders of the ice cave', () => {
    const way = plan(tile(2843, 3435), tile(2866, 9956));
    expect(way.ok).toBe(true);
    expect(way.needs).toEqual(['a pickaxe']);
    expect(way.steps.flatMap(s => (s.kind === 'use' ? [[s.name, s.at.x, s.at.z]] : []))).toEqual([
      ['Rock slide', 2838, 3517], ['Ladder', 2848, 3513], ['Ladder', 2824, 9907],
      ['Ladder', 2827, 3510], ['Ladder', 2857, 9917], ['Ladder', 2859, 3519],
    ]);
    expect(plan(tile(2843, 3435), tile(2866, 9956), 40).reason).toContain('mining level 50');
  });

  test('a dungeon has a way in and a way out', () => {
    // Moss giants of the Varrock sewers, and Edgeville dungeon.
    for (const place of [tile(3158, 9904), tile(3096, 9867)]) {
      expect(describeRoute(plan(lumbridge, place))).toMatch(/Climb[- ]down/i);
      expect(describeRoute(plan(place, lumbridge))).toMatch(/Climb[- ]up/i);
    }
  });

  test('an upper floor is reached by the stairs of the same building', () => {
    const bank = plan(lumbridge, { x: 3208, z: 3220, level: 2 });
    expect(bank.steps.filter(s => s.kind === 'use')).toHaveLength(2);
    expect(bank.steps.at(-1)).toMatchObject({ kind: 'walk', to: { level: 2 } });
  });

  test('an island is reached by a trip, never on foot over the sea', () => {
    const way = plan(lumbridge, tile(2925, 3175));
    expect(way.steps.some(s => s.kind === 'trip')).toBe(true);
    expect(planOnMap(map, lumbridge, tile(2925, 3175), { skill: () => 1, trips: false }).ok).toBe(false);
  });

  /** A game of the real links: walkTo jumps to the tile, and an option does what its script does. */
  function game(start: { x: number; z: number; level: number }, broken: (l: WorldLink, uses: number) => boolean = () => false) {
    const me = { ...start };
    const uses: string[] = [];
    const opened = new Set<string>();
    const count = new Map<WorldLink, number>();
    const links = worldKnowledge().links().filter(l => l.at);
    const spot = (l: WorldLink) => l.at!.join();
    const here = () => links.filter(l => l.from[2] === me.level && Math.max(Math.abs(l.at![0] - me.x), Math.abs(l.at![1] - me.z)) <= 15);
    const optionsOf = (l: WorldLink) => (opened.has(spot(l)) ? (l.through ? [] : l.ops.slice(-1)) : l.ops.slice(0, 1));
    const sdk = {
      getState: () => ({ player: { name: 'T', worldX: me.x, worldZ: me.z, level: me.level, hp: 10, maxHp: 10, isDead: false, lifeId: 1, combat: { inCombat: false } }, dialog: { isOpen: false, isWaiting: false, options: [] } }),
      getInventory: () => [],
      getSkill: (name: string) => ({ name, baseLevel: 99, level: 99 }),
      getNearbyLocs: () => here().map(l => ({ id: l.id!, name: l.name, x: l.at![0], z: l.at![1], distance: 1, optionsWithIndex: optionsOf(l).map(text => ({ text, opIndex: 1 })) })),
      waitForTicks: async () => {},
      sendWalk: async (x: number, z: number) => { me.x = x; me.z = z; return { success: true, message: '' }; },
      sendInteractLoc: async (x: number, z: number, id: number) => {
        // The script starts on the side of the object where the player stands.
        const l = here().filter(o => o.id === id && o.at![0] === x && o.at![1] === z)
          .sort((a, b) => Math.hypot(a.from[0] - me.x, a.from[1] - me.z) - Math.hypot(b.from[0] - me.x, b.from[1] - me.z))[0]!;
        const option = optionsOf(l)[0]!;
        uses.push(`${option} ${l.name}`);
        count.set(l, (count.get(l) ?? 0) + 1);
        if (broken(l, count.get(l)!)) return { success: true, message: '' };
        if (l.through || (l.ops.length > 1 && !opened.has(spot(l)))) opened.add(spot(l));
        else [me.x, me.z, me.level] = [l.to[0], l.to[1], l.to[2]];
        return { success: true, message: '' };
      },
    } as unknown as HelperSdk;
    const bot = { walkTo: async (x: number, z: number) => { me.x = x; me.z = z; return { success: true }; } } as unknown as HelperBot;
    return { me, uses, sdk, bot };
  }
  const quiet = { log: () => {} };

  test('travelTo climbs through the ice cave to the Ice Queen and out again', async () => {
    const g = game(tile(2843, 3435));
    expect(await travelTo(g.bot, g.sdk, { x: 2866, z: 9956 }, quiet)).toMatchObject({ ok: true, used: ['Rock slide', 'Ladder', 'Ladder', 'Ladder', 'Ladder', 'Ladder'] });
    expect(g.me).toEqual(tile(2866, 9956));
    expect(await travelTo(g.bot, g.sdk, tile(2843, 3435), quiet)).toMatchObject({ ok: true });
  });

  test('travelTo opens a manhole first and slashes a web until it gives way', async () => {
    const g = game(lumbridge, (l, uses) => l.name === 'Web' && uses < 4);
    expect(await travelTo(g.bot, g.sdk, tile(3158, 9904), quiet)).toMatchObject({ ok: true });
    expect(g.uses).toEqual(['Open Manhole', 'Climb down Manhole', 'Slash Web', 'Slash Web', 'Slash Web', 'Slash Web']);
  });

  test('travelTo leaves out an object that does nothing twice and says what it needs', async () => {
    const g = game(tile(2843, 3435), l => l.name === 'Rock slide');
    const res = await travelTo(g.bot, g.sdk, { x: 2866, z: 9956 }, quiet);
    expect(res).toMatchObject({ ok: false, reason: 'blocked', used: [] });
    expect(res.message).toContain('It needs: a pickaxe.');
    // The slide has one planned tile on each side, and each gets two tries.
    expect(g.uses.length).toBeLessThanOrEqual(4);
  });

  test('travelTo stops before a boat, and planRoute moves nothing', async () => {
    const g = game(lumbridge);
    const plan = await planRoute(g.sdk, tile(2925, 3175));
    expect(plan.text).toContain('Take the boat to Karamja');
    expect(g.me).toEqual(lumbridge);
    expect(await travelTo(g.bot, g.sdk, tile(2925, 3175), quiet)).toMatchObject({ ok: false, reason: 'trip', trip: { id: 'captain_tobias:karamja-musa-point', needs: ['30 coins'] } });
  });

  test('travelTo takes the safe way outside, also when the goal is an upper floor', async () => {
    const g = game(lumbridge);
    const walks: number[] = [];
    const bot = { walkTo: async (x: number, z: number) => { walks.push(z); return g.bot.walkTo(x, z); } } as unknown as HelperBot;
    expect(await travelTo(bot, g.sdk, { x: 3104, z: 3161, level: 2 }, quiet)).toMatchObject({ ok: true });
    // The straight way passes the Draynor jail guards.
    expect(walks.some(z => z >= 3260)).toBe(true);
  });

  test('travelTo ends after a death and does not walk back from the respawn place', async () => {
    const g = game(tile(2843, 3435));
    let walks = 0;
    let lifeId = 1;
    const state = g.sdk.getState.bind(g.sdk);
    const sdk = { ...g.sdk, getState: () => { const s = state()!; return { ...s, player: { ...s.player!, lifeId } }; } } as unknown as HelperSdk;
    const bot = { walkTo: async () => { walks++; lifeId = 2; g.me.x = 3222; g.me.z = 3218; return { success: false }; } } as unknown as HelperBot;
    expect(await travelTo(bot, sdk, { x: 2866, z: 9956 }, quiet)).toMatchObject({ ok: false, reason: 'dead' });
    expect(walks).toBe(1);
  });
});
