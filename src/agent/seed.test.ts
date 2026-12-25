import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createStore } from './store';
import * as helpers from '../box/helpers';
import { fileSeedRecord, parseSeed, readSeeds, readSeedSource, seedStore } from './seed';

const SEED_DIR = resolve(import.meta.dir, '..', '..', 'seed');

describe('seed scripts', () => {
  test('parseSeed splits the description line from the body', () => {
    expect(parseSeed('a', '// Do a thing\nreturn 1;\n')).toEqual({ name: 'a', description: 'Do a thing', body: 'return 1;\n' });
    expect(() => parseSeed('b', 'return 1;')).toThrow();
  });

  test('seedStore adds missing scripts and keeps existing ones', () => {
    const dir = mkdtempSync(join(tmpdir(), 'seed-'));
    const seeds = join(dir, 'seed');
    mkdirSync(seeds);
    writeFileSync(join(seeds, 'one.ts'), '// First\nreturn 1;\n');
    writeFileSync(join(seeds, 'two.ts'), '// Second\nreturn 2;\n');
    writeFileSync(join(seeds, 'Bad Name.ts'), '// skipped\n');
    mkdirSync(join(seeds, 'dir.ts'));
    const store = createStore(join(dir, 'data'));
    store.saveScript('two', 'Mine', 'return 22;\n');
    expect(seedStore(store, seeds)).toEqual(['one']);
    expect(store.readScript('one')).toBe('// First\nreturn 1;\n');
    expect(store.readScript('two')).toBe('// Mine\nreturn 22;\n');
    expect(seedStore(store, seeds)).toEqual([]);
    expect(seedStore(store, join(dir, 'missing'))).toEqual([]);
  });

  test('every shipped seed has a description, a loop, a limit, and parses as an async function body', () => {
    const seeds = readSeeds(SEED_DIR);
    expect(seeds.length).toBe(9);
    const transpiler = new Bun.Transpiler({ loader: 'ts' });
    for (const s of seeds) {
      expect(s.description.length).toBeGreaterThan(10);
      expect(s.body).toMatch(/\b(for|while)\s*\(|\bhelpers\.(?:safeWalkTo|walkRoute|depositAllExcept)\s*\(/);
      expect(s.body).toMatch(/const MAX_MS = /);
      expect(s.body).toMatch(/\breturn\b/);
      expect(() => transpiler.transformSync(`export async function job(bot: any, sdk: any, protections: any, args: Record<string, any>, helpers: any) {\n${s.body}\n}`)).not.toThrow();
    }
  });
});

describe('seed updates', () => {
  function setup() {
    const root = mkdtempSync(join(tmpdir(), 'seedupd-'));
    mkdirSync(join(root, 'seed'));
    writeFileSync(join(root, 'seed', 'walk.ts'), '// Walk v1\nreturn 1;\n');
    const store = createStore(join(root, 'data'));
    const record = fileSeedRecord(join(root, 'data', 'seed-hashes.json'));
    return { root, store, record };
  }
  test('a new seed version replaces a stored seed that nobody changed', () => {
    const { root, store, record } = setup();
    expect(seedStore(store, join(root, 'seed'), record)).toEqual(['walk']);
    writeFileSync(join(root, 'seed', 'walk.ts'), '// Walk v2\nreturn 2;\n');
    expect(seedStore(store, join(root, 'seed'), record)).toEqual(['walk']);
    expect(store.readScript('walk')).toContain('return 2;');
    expect(seedStore(store, join(root, 'seed'), record)).toEqual([]);
  });
  test('a seed from before the record is replaced only when nobody changed it', () => {
    const { store, record } = setup();
    // skip-tutorial as it shipped in November 2026.
    const [first, ...body] = [
      '// Skip the tutorial (up to 3 tries) and report where the player ends up',
      'const MAX_MS = 3 * 60_000;',
      'const MAX_TRIES = 3;',
      'const deadline = Date.now() + MAX_MS;',
      'let last = \'not tried\';',
      'for (let i = 1; i <= MAX_TRIES && Date.now() < deadline; i++) {',
      '  const r = await bot.skipTutorial();',
      '  last = `try ${i}: ${r.success ? \'ok\' : \'failed\'} ${r.message ?? \'\'}`.trim();',
      '  console.log(last);',
      '  if (r.success) break;',
      '  await sdk.waitForTicks(5);',
      '}',
      'const p = sdk.getState()?.player;',
      'return `${last}; at (${p?.worldX}, ${p?.worldZ})`;',
    ];
    const save = (code: string) => store.saveScript('skip-tutorial', first!.slice(3), code);
    save(`${body.join('\n')}\nreturn 9;\n`);
    expect(seedStore(store, SEED_DIR, record)).not.toContain('skip-tutorial');
    save(`${body.join('\n')}\n`);
    expect(seedStore(store, SEED_DIR, record)).toContain('skip-tutorial');
    expect(seedStore(store, SEED_DIR, record)).toEqual([]);
  });
  test('a stored seed that the AI changed stays as it is', () => {
    const { root, store, record } = setup();
    seedStore(store, join(root, 'seed'), record);
    store.saveScript('walk', 'Walk mine', 'return 9;');
    writeFileSync(join(root, 'seed', 'walk.ts'), '// Walk v2\nreturn 2;\n');
    expect(seedStore(store, join(root, 'seed'), record)).toEqual([]);
    expect(store.readScript('walk')).toContain('return 9;');
  });
  test('a seed that the AI archived or deleted stays gone, and its archived version can come back', () => {
    const { root, store, record } = setup();
    for (const name of ['chop', 'mine']) writeFileSync(join(root, 'seed', `${name}.ts`), `// ${name} v1\nreturn 1;\n`);
    expect(seedStore(store, join(root, 'seed'), record)).toEqual(['chop', 'mine', 'walk']);
    store.saveScript('chop', 'Chop better', 'return 9;');
    store.archiveScript('chop', 'merged into walk');
    store.archiveScript('mine', 'deleted');
    writeFileSync(join(root, 'seed', 'new.ts'), '// New\nreturn 1;\n');
    writeFileSync(join(root, 'seed', 'mine.ts'), '// mine v2\nreturn 2;\n');
    expect(seedStore(store, join(root, 'seed'), record)).toEqual(['new']);
    store.restoreArchivedScript('chop');
    expect(store.readScript('chop')).toContain('return 9;');
  });
  test('a store without scripts gets every seed again, also when the record knows them', () => {
    const { root, store, record } = setup();
    writeFileSync(join(root, 'seed', 'mine.ts'), '// Mine\nreturn 1;\n');
    seedStore(store, join(root, 'seed'), record);
    for (const { name } of store.listScripts()) store.archiveScript(name, 'deleted');
    expect(seedStore(store, join(root, 'seed'), record)).toEqual(['mine', 'walk']);
  });
  test('ignores non-object hash file and does not confuse prototype keys or long descriptions', () => {
    const root = mkdtempSync(join(tmpdir(), 'seedobj-'));
    mkdirSync(join(root, 'seed'));
    const longDesc = 'D'.repeat(250);
    writeFileSync(join(root, 'seed', 'walk.ts'), `// ${longDesc}\nreturn 1;\n`);
    const store = createStore(join(root, 'data'));
    writeFileSync(join(root, 'data', 'seed-hashes.json'), '[]');
    const record = fileSeedRecord(join(root, 'data', 'seed-hashes.json'));
    expect(record.get('toString')).toBeUndefined();
    expect(seedStore(store, join(root, 'seed'), record)).toEqual(['walk']);
    expect(seedStore(store, join(root, 'seed'), record)).toEqual([]);
    expect(existsSync(join(root, 'data', 'seed-hashes.json.tmp'))).toBe(false);
    expect(JSON.parse(readFileSync(join(root, 'data', 'seed-hashes.json'), 'utf8'))).toHaveProperty('walk');
  });
});

describe('seed script behavior fixes', () => {
  const transpiler = new Bun.Transpiler({ loader: 'ts' });
  const runSeed = (name: string, bot: unknown, sdk: unknown, args: unknown = {}): Promise<string> => {
    const seed = readSeeds(SEED_DIR).find(s => s.name === name)!;
    const js = transpiler.transformSync(`async function run(bot: any, sdk: any, args: any, helpers: any) {\n${seed.body}\n}`);
    const fn = new Function(`${js}\nreturn run;`)() as (b: unknown, s: unknown, a: unknown, h: typeof helpers) => Promise<string>;
    return fn(bot, sdk, args, helpers);
  };

  test('bank-deposit-all keeps tools, deposits battleaxe/warhammer/throwing knife by item object, and skips failed IDs', async () => {
    const inv = [
      { slot: 0, id: 1, name: 'Bronze axe' },
      { slot: 1, id: 2, name: 'Bronze battleaxe' },
      { slot: 2, id: 3, name: 'Steel warhammer' },
      { slot: 3, id: 4, name: 'Iron throwing knife' },
      { slot: 4, id: 5, name: 'Logs' },
    ];
    const depositedTargets: unknown[] = [];
    const bot = {
      walkTo: async () => ({ success: true }),
      openBank: async () => ({ success: true }),
      closeBank: async () => ({ success: true }),
      depositItem: async (target: unknown) => {
        depositedTargets.push(target);
        const it = target as { id: number };
        if (it.id === 3) return { success: false, message: 'full' };
        const idx = inv.findIndex(x => x.id === it.id);
        if (idx >= 0) inv.splice(idx, 1);
        return { success: true };
      },
    };
    const sdk = {
      getState: () => ({ player: { worldX: 3092, worldZ: 3243 } }),
      getInventory: () => inv,
    };
    const res = await runSeed('bank-deposit-all', bot, sdk);
    expect(depositedTargets.map(t => (t as { id: number }).id)).toEqual([2, 3, 4, 5]);
    expect(inv.map(i => i.name)).toEqual(['Bronze axe', 'Steel warhammer']);
    expect(res).toContain('deposited 3 kinds of item');
  });

  test('fish-and-cook counts cooked without burnt, drops all burnt IDs, and stops before walking when full', async () => {
    const inv: { slot: number; id: number; name: string }[] = [
      { slot: 0, id: 10, name: 'Small fishing net' },
    ];
    const walks: [number, number][] = [];
    const droppedIds: number[] = [];
    let cookStep = 0;
    const bot = {
      walkTo: async (x: number, z: number) => { walks.push([x, z]); return { success: true }; },
      interactNpc: async () => {
        while (inv.length < 28) inv.push({ slot: inv.length, id: 20, name: 'Raw shrimps' });
        return { success: true };
      },
      dismissBlockingUI: async () => {},
      useItemOnLoc: async () => {
        const idx = inv.findIndex(i => i.name === 'Raw shrimps');
        if (idx >= 0) {
          inv.splice(idx, 1);
          // Alternate burnt shrimp (id 30), burnt anchovies (id 31), and cooked shrimps (id 40).
          const s = cookStep++ % 3;
          const id = s === 0 ? 30 : s === 1 ? 31 : 40;
          const name = id === 40 ? 'Shrimps' : id === 30 ? 'Burnt shrimp' : 'Burnt anchovies';
          inv.push({ slot: idx, id, name });
        }
        return { success: true };
      },
      dropItem: async (target: { id: number }) => {
        droppedIds.push(target.id);
        for (let i = inv.length - 1; i >= 0; i--) if (inv[i]!.id === target.id) inv.splice(i, 1);
        return { success: true };
      },
    };
    const sdk = {
      getState: () => ({
        player: { worldX: 3087, worldZ: 3230 },
        nearbyNpcs: [{ name: 'Fishing spot', distance: 1, optionsWithIndex: [{ text: 'Net', opIndex: 1 }] }],
      }),
      getInventory: () => inv,
      findInventoryItem: (re: RegExp) => inv.find(i => re.test(i.name)) ?? null,
      findNearbyLoc: () => ({ name: 'Fireplace' }),
      waitForTicks: async () => {},
      waitForCondition: async () => true,
    };
    const res = await runSeed('fish-and-cook', bot, sdk);
    expect([...new Set(droppedIds)].sort()).toEqual([30, 31]);
    expect(res).toContain('cooked 19');

    // Full inventory of cooked fish stops before walking to SPOT.
    walks.length = 0;
    while (inv.length < 28) inv.push({ slot: inv.length, id: 40, name: 'Shrimps' });
    await runSeed('fish-and-cook', bot, sdk);
    expect(walks).toEqual([]);
  });

  test('kill-chickens skips unreachable, breaks on respawn without incrementing kills, and checks feathers() === 0', async () => {
    let lifeId = 1;
    const attacked: number[] = [];
    const inv = Array.from({ length: 28 }, (_, i) => ({ slot: i, id: 100 + i, name: 'Logs' }));
    const bot = {
      walkTo: async () => ({ success: true }),
      openDoor: async () => ({ success: true }),
      attack: async (npc: { index: number }) => { attacked.push(npc.index); return { success: true }; },
      pickupItem: async () => ({ success: true }),
    };
    const sdk = {
      getState: () => ({
        player: { isDead: false, lifeId },
        nearbyNpcs: [
          { index: 1, name: 'Chicken', inCombat: false, reachable: false, distance: 1, optionsWithIndex: [{ text: 'Attack' }] },
          { index: 2, name: 'Chicken', inCombat: false, reachable: true, distance: 2, optionsWithIndex: [{ text: 'Attack' }] },
        ],
      }),
      getInventory: () => inv,
      countInventoryItems: () => 0,
      scanGroundItems: async () => [],
      waitForTicks: async () => {},
      waitForCondition: async () => { lifeId = 2; return true; },
    };
    const res = await runSeed('kill-chickens', bot, sdk);
    expect(attacked).toEqual([2]);
    expect(res).toMatchObject({ __jobOutcome: 'fail', reason: expect.stringContaining('killed 0 chickens') });
    expect(res).toMatchObject({ reason: expect.stringContaining('inventory full: no room for feathers') });
  });

  test('chop-and-bank rejects battleaxe and takes ROUTE_TO_TREES when west of Lumbridge', async () => {
    const inv = [{ slot: 0, id: 1, name: 'Bronze battleaxe' }];
    const walks: [number, number][] = [];
    const bot = { walkTo: async (x: number, z: number) => { walks.push([x, z]); return { success: true }; } };
    const sdk = {
      getState: () => ({ player: { worldX: 3092, worldZ: 3243, isDead: false, combat: { inCombat: false } } }),
      getInventory: () => inv,
      findInventoryItem: (re: RegExp) => inv.find(i => re.test(i.name)) ?? null,
      findEquipmentItem: () => null,
    };
    const noAxeRes = await runSeed('chop-and-bank', bot, sdk) as unknown;
    expect(noAxeRes).toMatchObject({ __jobOutcome: 'fail', ok: false });
    expect((noAxeRes as { reason: string }).reason).toContain('no axe');

    inv[0] = { slot: 0, id: 2, name: 'Bronze axe' };
    let chops = 0;
    const res = await runSeed('chop-and-bank', {
      ...bot,
      chopTree: async () => { chops++; return { success: false, message: 'fail' }; },
    }, sdk);
    expect(walks.slice(0, 4)).toEqual([[3092, 3260], [3110, 3260], [3150, 3260], [3230, 3270]]);
    expect(chops).toBe(5);
    expect(res).toMatchObject({ __jobOutcome: 'fail', reason: expect.stringContaining('chopped 0 logs') });
  });

  test('mine-and-bank guards missing player state and skips return walk on final trip', async () => {
    const sdkNoPlayer = {
      getState: () => ({ player: null }),
      getInventory: () => [],
      findInventoryItem: () => null,
      findEquipmentItem: () => null,
    };
    expect(await runSeed('mine-and-bank', {}, sdkNoPlayer)).toMatchObject({ __jobOutcome: 'fail', ok: false, reason: 'no player state' });

    const walks: [number, number][] = [];
    const inv = Array.from({ length: 28 }, (_, i) => ({
      slot: i,
      id: i === 0 ? 1 : 2,
      name: i === 0 ? 'Bronze pickaxe' : 'Copper ore',
    }));
    let bankTrips = 0;
    const bot = {
      walkTo: async (x: number, z: number) => { walks.push([x, z]); return { success: true }; },
      openBank: async () => ({ success: true }),
      closeBank: async () => ({ success: true }),
      depositItem: async () => {
        bankTrips++;
        inv.splice(1, inv.length - 1);
        return { success: true };
      },
      mineRock: async () => {
        while (inv.length < 28) inv.push({ slot: inv.length, id: 2, name: 'Copper ore' });
        return { success: true };
      },
    };
    const sdk = {
      getState: () => ({ player: { worldX: 3285, worldZ: 3365, isDead: false, lifeId: 1 } }),
      getInventory: () => inv,
      findInventoryItem: (re: RegExp) => inv.find(i => re.test(i.name)) ?? null,
      findEquipmentItem: () => null,
      findNearbyLoc: () => ({ name: 'Copper ore' }),
      waitForTicks: async () => {},
      waitForCondition: async () => true,
    };
    const res = await runSeed('mine-and-bank', bot, sdk);
    expect(bankTrips).toBe(4);
    expect(res).toContain('in 4 trips');
    // Final trip ends at Varrock West bank (3185, 3436) without walking back to mine.
    expect(walks.at(-1)).toEqual([3185, 3436]);
  });

  test('bank-deposit-all uses safe north waypoints to Draynor, supports F2P banks and args.keep', async () => {
    const walks: [number, number][] = [];
    const inv = [
      { slot: 0, id: 1, name: 'Bronze axe' },
      { slot: 1, id: 2, name: 'Oak logs' },
      { slot: 2, id: 3, name: 'Lobsters' },
    ];
    const deposited: string[] = [];
    const bot = {
      walkTo: async (x: number, z: number) => { walks.push([x, z]); return { success: true }; },
      openBank: async () => ({ success: true }),
      closeBank: async () => ({ success: true }),
      depositItem: async (it: { id: number; name: string }) => {
        deposited.push(it.name);
        const idx = inv.findIndex(x => x.id === it.id);
        if (idx >= 0) inv.splice(idx, 1);
        return { success: true };
      },
    };
    const sdk = {
      getState: () => ({ player: { worldX: 3222, worldZ: 3218 } }),
      getInventory: () => inv,
    };
    await runSeed('bank-deposit-all', bot, sdk);
    expect(walks).toEqual([[3230, 3270], [3150, 3260], [3110, 3260], [3092, 3260], [3092, 3243]]);
    expect(walks.slice(0, 4).every(([, z]) => z >= 3260)).toBe(true);

    // Near Falador West picks Falador West instead of Draynor, and args.keep preserves Lobsters.
    walks.length = 0;
    deposited.length = 0;
    const inv2 = [
      { slot: 0, id: 1, name: 'Bronze axe' },
      { slot: 1, id: 2, name: 'Oak logs' },
      { slot: 2, id: 3, name: 'Lobsters' },
    ];
    const seed = readSeeds(SEED_DIR).find(s => s.name === 'bank-deposit-all')!;
    const js = transpiler.transformSync(`async function run(bot: any, sdk: any, args: any, helpers: any) {\n${seed.body}\n}`);
    const fn = new Function(`${js}\nreturn run;`)() as (b: unknown, s: unknown, a: unknown, h: typeof helpers) => Promise<string>;
    const res = await fn(bot, { getState: () => ({ player: { worldX: 2950, worldZ: 3370 } }), getInventory: () => inv2 }, { keep: 'lobsters|axe' }, helpers);
    expect(walks).toEqual([[2947, 3368]]);
    expect(res).toContain('Falador West bank');
    expect(deposited).toEqual(['Oak logs']);
  });

  test('walk-to verifies the actual tile and returns a structured failure without repeating dead ends', async () => {
    let calls = 0;
    const player = { worldX: 2566, worldZ: 3356, level: 0 };
    const sdk = { getState: () => ({ player }) };
    const args = { x: 2563, z: 3355 };
    const bot = { walkTo: async () => ({ success: ++calls === 1 }) };
    expect(await runSeed('walk-to', bot, sdk, args)).toMatchObject({ __jobOutcome: 'fail' });
    expect(calls).toBe(1);
    expect(await runSeed('walk-to', bot, sdk, args)).toMatchObject({ __jobOutcome: 'fail' });
    expect(calls).toBe(2);
    player.level = 1;
    expect(await runSeed('walk-to', bot, sdk, { place: 'ardougne north bank' })).toMatchObject({ __jobOutcome: 'fail' });
    expect(calls).toBe(2);
  });

  test('walk-to reads args.place', async () => {
    const walks: [number, number][] = [];
    const seed = readSeeds(SEED_DIR).find(s => s.name === 'walk-to')!;
    const js = transpiler.transformSync(`async function run(bot: any, sdk: any, args: any, helpers: any) {\n${seed.body}\n}`);
    const fn = new Function(`${js}\nreturn run;`)() as (b: unknown, s: unknown, a: unknown, h: typeof helpers) => Promise<string>;
    const res = await fn(
      { walkTo: async (x: number, z: number) => { walks.push([x, z]); return { success: true }; } },
      { getState: () => ({ player: { worldX: 3185, worldZ: 3436 } }) },
      { place: 'varrock west bank' },
      helpers,
    );
    expect(walks).toEqual([[3185, 3436]]);
    expect(res).toContain('at varrock west bank');
  });

  test('chop-and-bank and fish-and-cook detect startLifeId respawn death and anchovies count', async () => {
    let lifeId = 1;
    const inv = [{ slot: 0, id: 1, name: 'Bronze axe' }];
    const resChop = await runSeed('chop-and-bank', {
      walkTo: async () => ({ success: true }),
      chopTree: async () => { lifeId = 2; return { success: false, message: 'died' }; },
    }, {
      getState: () => ({ player: { worldX: 3195, worldZ: 3220, isDead: false, lifeId, combat: { inCombat: false } } }),
      getInventory: () => inv,
      findInventoryItem: (re: RegExp) => inv.find(i => re.test(i.name)) ?? null,
      findEquipmentItem: () => null,
    });
    expect(resChop).toMatchObject({ __jobOutcome: 'fail', reason: expect.stringContaining('lost player state or died') });

    let fishLife = 1;
    const fishInv: { slot: number; id: number; name: string }[] = [
      { slot: 0, id: 10, name: 'Small fishing net' },
      { slot: 1, id: 41, name: 'Anchovies' },
    ];
    const resFish = await runSeed('fish-and-cook', {
      walkTo: async () => ({ success: true }),
      interactNpc: async () => { fishLife = 2; return { success: true }; },
      dismissBlockingUI: async () => {},
    }, {
      getState: () => ({
        player: { worldX: 3087, worldZ: 3230, isDead: false, lifeId: fishLife },
        nearbyNpcs: [{ name: 'Fishing spot', distance: 1, optionsWithIndex: [{ text: 'Net', opIndex: 1 }] }],
      }),
      getInventory: () => fishInv,
      findInventoryItem: (re: RegExp) => fishInv.find(i => re.test(i.name)) ?? null,
      waitForCondition: async () => true,
    });
    expect(resFish).toMatchObject({ __jobOutcome: 'fail', reason: expect.stringContaining('lost player state or died') });

    // Anchovies are counted in fish-and-cook summary when cooked.
    const fishDoneInv = [
      { slot: 0, id: 10, name: 'Small fishing net' },
      { slot: 1, id: 21, name: 'Raw anchovies' },
    ];
    const resAnch = await runSeed('fish-and-cook', {
      walkTo: async () => ({ success: true }),
      interactNpc: async () => ({ success: true }),
      dismissBlockingUI: async () => {},
      useItemOnLoc: async () => {
        fishDoneInv.splice(1, 1, { slot: 1, id: 41, name: 'Anchovies' });
        return { success: true };
      },
      dropItem: async () => ({ success: true }),
    }, {
      getState: () => ({
        player: { worldX: 3087, worldZ: 3230, isDead: false, lifeId: 1 },
        nearbyNpcs: [{ name: 'Fishing spot', distance: 1, optionsWithIndex: [{ text: 'Net', opIndex: 1 }] }],
      }),
      getInventory: () => fishDoneInv,
      findInventoryItem: (re: RegExp) => fishDoneInv.find(i => re.test(i.name)) ?? null,
      findNearbyLoc: () => ({ name: 'Fireplace' }),
      waitForTicks: async () => {},
      waitForCondition: async () => true,
    });
    expect(resAnch).toContain('1 shrimps/anchovies held');
  });

  test('B-08: safeWalkTo covers required destinations, invalid args.keep falls back safely, and underground/upper levels exit early', async () => {
    for (const key of [
      'lumbridge', 'draynor bank', 'draynor fishing', 'varrock west bank',
      'varrock east bank', 'falador west bank', 'falador east bank', 'edgeville bank',
      'bobs axes', 'gerrants', 'se varrock mine',
    ]) {
      expect(helpers.SAFE_DESTINATIONS[key]).toBeDefined();
    }

    // Lumbridge -> Varrock West Bank routes west of Varrock South Gate Dark Wizards.
    const varrockWalks: [number, number][] = [];
    const wr = await helpers.safeWalkTo(
      { walkTo: async (x, z) => { varrockWalks.push([x, z]); return { success: true }; } },
      { getState: () => ({ player: { worldX: 3222, worldZ: 3218, isDead: false, lifeId: 1 } as never }) },
      'varrock west bank',
    );
    expect(wr).toBe('ok');
    expect(varrockWalks.length).toBeGreaterThan(1);
    expect(varrockWalks.every(([x, z]) => !(x >= 3200 && x <= 3245 && z >= 3350 && z <= 3385))).toBe(true);

    // Invalid regex in args.keep falls back to default KEEP instead of throwing.
    const inv = [
      { slot: 0, id: 1, name: 'Bronze axe' },
      { slot: 1, id: 2, name: 'Logs' },
    ];
    const resInvalid = await runSeed('bank-deposit-all', {
      walkTo: async () => ({ success: true }),
      openBank: async () => ({ success: true }),
      closeBank: async () => ({ success: true }),
      depositItem: async (it: { id: number }) => {
        const idx = inv.findIndex(x => x.id === it.id);
        if (idx >= 0) inv.splice(idx, 1);
        return { success: true };
      },
    }, {
      getState: () => ({ player: { worldX: 3092, worldZ: 3243, level: 0, isDead: false, lifeId: 1 } }),
      getInventory: () => inv,
    }, { keep: '[unclosed-regex' });
    expect(resInvalid).toContain('deposited 1 kinds of item');
    expect(inv.map(i => i.name)).toEqual(['Bronze axe']);

    // Upper floor / underground returns explicit level warning.
    const resUpstairs = await runSeed('bank-deposit-all', {}, {
      getState: () => ({ player: { worldX: 3200, worldZ: 3200, level: 2, isDead: false, lifeId: 1 } }),
      getInventory: () => [],
    });
    expect(resUpstairs).toMatchObject({ __jobOutcome: 'fail', reason: expect.stringContaining('cannot walk to a surface bank') });
  });

  test('B-08: skip-tutorial, restock-tools, and smelt-and-smith seeds run cleanly with helpers', async () => {
    const skipRes = await runSeed('skip-tutorial', {
      skipTutorial: async () => ({ success: true, message: 'done' }),
    }, {
      getState: () => ({ player: { worldX: 3222, worldZ: 3218, isDead: false } }),
      waitForTicks: async () => {},
    });
    expect(skipRes).toContain('try 1: ok');

    const restockInv: { slot: number; id: number; name: string }[] = [
      { slot: 0, id: 995, name: 'Coins' },
    ];
    const boughtItems: string[] = [];
    const restockRes = await runSeed('restock-tools', {
      walkTo: async () => ({ success: true }),
      openShop: async () => ({ success: true }),
      closeShop: async () => ({ success: true }),
      buyFromShop: async (re: RegExp) => {
        boughtItems.push(String(re));
        return { success: true };
      },
    }, {
      getState: () => ({ player: { worldX: 3222, worldZ: 3218, isDead: false, lifeId: 1 } }),
      getInventory: () => restockInv,
      findInventoryItem: (re: RegExp) => restockInv.find(i => re.test(i.name)) ?? null,
      findEquipmentItem: () => null,
    }, { tools: ['axe', 'hammer'] });
    expect(boughtItems).toHaveLength(2);
    expect(restockRes).toContain('restocked [axe, hammer]');

    const smithInv: { slot: number; id: number; name: string }[] = [
      { slot: 0, id: 1, name: 'Copper ore' },
      { slot: 1, id: 2, name: 'Tin ore' },
      { slot: 2, id: 3, name: 'Hammer' },
    ];
    const smithRes = await runSeed('smelt-and-smith', {
      walkTo: async () => ({ success: true }),
      dismissBlockingUI: async () => {},
      useItemOnLoc: async () => {
        smithInv.splice(0, 2, { slot: 0, id: 4, name: 'Bronze bar' });
        return { success: true };
      },
      smithAtAnvil: async () => {
        const idx = smithInv.findIndex(i => i.name === 'Bronze bar');
        if (idx >= 0) smithInv.splice(idx, 1);
        return { success: true };
      },
    }, {
      getState: () => ({ player: { worldX: 3222, worldZ: 3218, isDead: false, lifeId: 1 } }),
      getInventory: () => smithInv,
      findInventoryItem: (re: RegExp) => smithInv.find(i => re.test(i.name)) ?? null,
      findNearbyLoc: () => ({ name: 'Furnace' }),
      waitForCondition: async () => true,
    }, { product: 'bronze dagger' });
    expect(smithRes).toContain('smelted 1 bronze bars, smithed 1x bronze dagger');
  });

  test('safeWaypoints keeps the SE Varrock mine clear of the south gate and sends only Varrock trips past Varrock West', () => {
    const mine = { x: 3285, z: 3365 };
    for (const far of [{ x: 2946, z: 3368 }, { x: 3013, z: 3355 }, { x: 2895, z: 3445 }, { x: 3185, z: 3436 }]) {
      expect(helpers.safeWaypoints(mine, far)[0]).toEqual({ x: 3270, z: 3380 });
      expect(helpers.safeWaypoints(far, mine).at(-2)).toEqual({ x: 3270, z: 3380 });
    }
    const west = { x: 3175, z: 3415 }, lumbridge = { x: 3222, z: 3218 };
    for (const [end, wanted] of [[{ x: 3094, z: 3491 }, false], [{ x: 3082, z: 3420 }, false], [{ x: 3185, z: 3436 }, true]] as const) {
      expect(helpers.safeWaypoints(lumbridge, end).some(p => p.x === west.x && p.z === west.z)).toBe(wanted);
      expect(helpers.safeWaypoints(end, lumbridge).some(p => p.x === west.x && p.z === west.z)).toBe(wanted);
    }
  });

  test('F-013: safeWaypoints routes around Draynor Dark Wizard and Jail Guard hazard zone', () => {
    const distToSeg = (p: helpers.HelperPoint, a: helpers.HelperPoint, b: helpers.HelperPoint) => {
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const lenSq = dx * dx + dz * dz;
      if (lenSq === 0) return Math.hypot(p.x - a.x, p.z - a.z);
      const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.z - a.z) * dz) / lenSq));
      return Math.hypot(p.x - (a.x + t * dx), p.z - (a.z + t * dz));
    };
    const minHazardClearance = (from: helpers.HelperPoint, route: helpers.HelperPoint[]) => {
      let prev = from;
      let min = Infinity;
      for (const pt of route) {
        min = Math.min(
          min,
          distToSeg({ x: 3084, z: 3236 }, prev, pt),
          distToSeg({ x: 3109, z: 3237 }, prev, pt),
        );
        prev = pt;
      }
      return min;
    };

    // Gerrant's (3014, 3224) <-> Draynor Bank (3092, 3243) routes north (z=3260) / west of 3075
    const gToBank = helpers.safeWaypoints({ x: 3014, z: 3224 }, { x: 3092, z: 3243 });
    expect(gToBank.length).toBeGreaterThan(1);
    expect(gToBank.some(p => p.z === 3260 && p.x < 3075)).toBe(true);
    expect(minHazardClearance({ x: 3014, z: 3224 }, gToBank)).toBeGreaterThanOrEqual(10);

    const bankToG = helpers.safeWaypoints({ x: 3092, z: 3243 }, { x: 3014, z: 3224 });
    expect(bankToG.length).toBeGreaterThan(1);
    expect(bankToG.some(p => p.z === 3260 && p.x < 3075)).toBe(true);
    expect(minHazardClearance({ x: 3092, z: 3243 }, bankToG)).toBeGreaterThanOrEqual(10);

    // Draynor fishing (3087, 3230) <-> north road (3100, 3256) goes along the shore, south and east of the jail
    const fishToNorth = helpers.safeWaypoints({ x: 3087, z: 3230 }, { x: 3100, z: 3256 });
    expect(fishToNorth.length).toBeGreaterThan(1);
    expect(fishToNorth[0]).toEqual({ x: 3114, z: 3210 });
    expect(fishToNorth.some(p => p.x === 3150 && p.z === 3260)).toBe(true);
    expect(distToSeg({ x: 3084, z: 3236 }, { x: 3087, z: 3230 }, fishToNorth[0]!)).toBeGreaterThanOrEqual(6);
    expect(minHazardClearance(fishToNorth[0]!, fishToNorth.slice(1))).toBeGreaterThanOrEqual(12);

    const northToFish = helpers.safeWaypoints({ x: 3100, z: 3256 }, { x: 3087, z: 3230 });
    expect(northToFish.length).toBeGreaterThan(1);
    expect(northToFish.at(-2)).toEqual({ x: 3114, z: 3210 });

    // Draynor bank (3092, 3243) <-> east of jail (3130, 3240) stays at z=3260 across jail guard zone
    const bankToEast = helpers.safeWaypoints({ x: 3092, z: 3243 }, { x: 3130, z: 3240 });
    expect(bankToEast.length).toBeGreaterThan(1);
    expect(minHazardClearance({ x: 3092, z: 3243 }, bankToEast)).toBeGreaterThanOrEqual(10);

    // Non-hazard west-side routes (e.g. Gerrant's -> south of Falador) stay direct
    expect(helpers.safeWaypoints({ x: 3014, z: 3224 }, { x: 3014, z: 3300 })).toEqual([{ x: 3014, z: 3300 }]);
  });

  test('F-006: cross-boundary east <-> Draynor/Port Sarim routes clear Dark Wizards and Jail Guards', () => {
    const darkWizards = { x: 3084, z: 3236 };
    const jailGuards = { x: 3109, z: 3237 };
    const distToSeg = (p: helpers.HelperPoint, a: helpers.HelperPoint, b: helpers.HelperPoint) => {
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const lenSq = dx * dx + dz * dz;
      if (lenSq === 0) return Math.hypot(p.x - a.x, p.z - a.z);
      const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.z - a.z) * dz) / lenSq));
      return Math.hypot(p.x - (a.x + t * dx), p.z - (a.z + t * dz));
    };
    const assertNoConsecutiveDuplicates = (pts: helpers.HelperPoint[]) => {
      for (let i = 1; i < pts.length; i++) {
        expect(pts[i]!.x === pts[i - 1]!.x && pts[i]!.z === pts[i - 1]!.z).toBe(false);
      }
    };

    const eastOrigins = Object.entries(helpers.SAFE_DESTINATIONS)
      .filter(([, pt]) => pt.x > 3150)
      .map(([name, pt]) => ({ name, pt }));
    expect(eastOrigins.some(e => e.name === 'lumbridge')).toBe(true);
    expect(eastOrigins.some(e => e.name === 'se varrock mine')).toBe(true);

    const westTargets = ['draynor bank', 'gerrants', 'draynor fishing'] as const;
    for (const { pt: eastPt } of eastOrigins) {
      for (const westName of westTargets) {
        const westPt = helpers.SAFE_DESTINATIONS[westName]!;
        for (const [from, to] of [[eastPt, westPt], [westPt, eastPt]] as const) {
          const route = helpers.safeWaypoints(from, to);
          assertNoConsecutiveDuplicates(route);
          expect(route.length).toBeGreaterThan(1);

          let prev = from;
          for (const pt of route) {
            const touchesFishingSpot =
              westName === 'draynor fishing' &&
              ((prev.x === westPt.x && prev.z === westPt.z) || (pt.x === westPt.x && pt.z === westPt.z));
            const dwDist = distToSeg(darkWizards, prev, pt);
            const jgDist = distToSeg(jailGuards, prev, pt);
            expect(jgDist).toBeGreaterThanOrEqual(10);
            if (touchesFishingSpot) {
              // Draynor fishing spot (3087, 3230) itself is ~6.7 tiles from Dark Wizards; the entry and exit leg goes along the shore.
              expect(dwDist).toBeGreaterThanOrEqual(6);
            } else {
              expect(dwDist).toBeGreaterThanOrEqual(10);
            }
            prev = pt;
          }
        }
      }
    }

    // Cross-boundary routes terminating at or starting from (3150, 3260) deduplicate consecutive waypoints.
    const toBridge = helpers.safeWaypoints({ x: 3222, z: 3218 }, { x: 3150, z: 3260 });
    assertNoConsecutiveDuplicates(toBridge);
    expect(toBridge).toEqual([{ x: 3230, z: 3270 }, { x: 3150, z: 3260 }]);

    const fromBridge = helpers.safeWaypoints({ x: 3150, z: 3260 }, { x: 3222, z: 3218 });
    assertNoConsecutiveDuplicates(fromBridge);
    expect(fromBridge).toEqual([{ x: 3150, z: 3260 }, { x: 3230, z: 3270 }, { x: 3222, z: 3218 }]);

    // Non-Draynor routes remain unchanged.
    expect(helpers.safeWaypoints({ x: 3222, z: 3218 }, { x: 3268, z: 3228 })).toEqual([{ x: 3268, z: 3228 }]);
  });

  test('F-009: smelt-and-smith skips inert decoy Furnace and selects the Smelt Furnace', async () => {
    const smithInv: { slot: number; id: number; name: string }[] = [
      { slot: 0, id: 1, name: 'Copper ore' },
      { slot: 1, id: 2, name: 'Tin ore' },
    ];
    const usedLocs: unknown[] = [];
    const locs = [
      { name: 'Furnace', x: 3225, z: 3255, distance: 1, optionsWithIndex: [] as { text: string; opIndex: number }[] },
      { name: 'Furnace', x: 3227, z: 3255, distance: 3, optionsWithIndex: [{ text: 'Smelt', opIndex: 1 }] },
    ];
    const smithRes = await runSeed('smelt-and-smith', {
      walkTo: async () => ({ success: true }),
      dismissBlockingUI: async () => {},
      useItemOnLoc: async (_item: unknown, loc: unknown) => {
        usedLocs.push(loc);
        smithInv.splice(0, 2, { slot: 0, id: 4, name: 'Bronze bar' });
        return { success: true };
      },
      openBank: async () => ({ success: false }),
    }, {
      getState: () => ({ player: { worldX: 3222, worldZ: 3218, isDead: false, lifeId: 1 } }),
      getInventory: () => smithInv,
      findInventoryItem: (re: RegExp) => smithInv.find(i => re.test(i.name)) ?? null,
      findNearbyLoc: (pattern: string | RegExp, options?: { withOption?: string | RegExp }) => {
        const re = typeof pattern === 'string' ? new RegExp(pattern, 'i') : pattern;
        const optRe = options?.withOption
          ? (typeof options.withOption === 'string' ? new RegExp(options.withOption, 'i') : options.withOption)
          : null;
        return locs.find(l => re.test(l.name) && (!optRe || l.optionsWithIndex.some(o => optRe.test(o.text)))) ?? null;
      },
      waitForCondition: async () => true,
    });
    expect(usedLocs).toHaveLength(1);
    expect((usedLocs[0] as { x: number }).x).toBe(3227);
    expect(smithRes).toContain('smelted 1 bronze bars');
  });

  test('F-021: chop-and-bank from Varrock (worldX >= 3160) routes via safeWaypoints avoiding Dark Wizards and stops on combat', async () => {
    const inv = [{ slot: 0, id: 2, name: 'Bronze axe' }];
    const walks: [number, number][] = [];
    let pos = { x: 3185, z: 3436 };
    let chops = 0;
    const expectedRoute = helpers.safeWaypoints(pos, { x: 3195, z: 3220 }).map(p => [p.x, p.z] as [number, number]);
    const res = await runSeed('chop-and-bank', {
      walkTo: async (x: number, z: number) => {
        walks.push([x, z]);
        pos = { x, z };
        return { success: true };
      },
      chopTree: async () => { chops++; return { success: false, message: 'fail' }; },
    }, {
      getState: () => ({ player: { worldX: pos.x, worldZ: pos.z, isDead: false, lifeId: 1, combat: { inCombat: false } } }),
      getInventory: () => inv,
      findInventoryItem: (re: RegExp) => inv.find(i => re.test(i.name)) ?? null,
      findEquipmentItem: () => null,
    });
    expect(walks.slice(0, expectedRoute.length)).toEqual(expectedRoute);
    expect(walks.every(([x, z]) => !(x >= 3200 && x <= 3245 && z >= 3350 && z <= 3385))).toBe(true);
    expect(chops).toBe(5);
    expect(res).toMatchObject({ __jobOutcome: 'fail', reason: expect.stringContaining('chopped 0 logs') });

    // Combat mid-walk from Varrock (worldX >= 3160) aborts safely before chopping.
    let inCombat = false;
    let combatChops = 0;
    const combatRes = await runSeed('chop-and-bank', {
      walkTo: async () => { inCombat = true; return { success: true }; },
      chopTree: async () => { combatChops++; return { success: true }; },
    }, {
      getState: () => ({ player: { worldX: 3185, worldZ: 3436, isDead: false, lifeId: 1, combat: { inCombat } } }),
      getInventory: () => inv,
      findInventoryItem: (re: RegExp) => inv.find(i => re.test(i.name)) ?? null,
      findEquipmentItem: () => null,
    });
    expect(combatChops).toBe(0);
    expect(combatRes).toMatchObject({ __jobOutcome: 'fail', reason: expect.stringContaining('attacked on the way to the trees') });
  });

  test('F-027: bank-deposit-all returns cleanly without calling openBank when safeWalkTo fails', async () => {
    const inv = [
      { slot: 0, id: 1, name: 'Bronze axe' },
      { slot: 1, id: 2, name: 'Logs' },
    ];
    let openBankCalls = 0;
    const res = await runSeed('bank-deposit-all', {
      walkTo: async () => ({ success: false, message: 'path blocked' }),
      openBank: async () => { openBankCalls++; return { success: true }; },
      closeBank: async () => ({ success: true }),
      depositItem: async () => ({ success: true }),
    }, {
      getState: () => ({ player: { worldX: 3222, worldZ: 3218, isDead: false, lifeId: 1 } }),
      getInventory: () => inv,
    });
    expect(openBankCalls).toBe(0);
    expect(res).toMatchObject({ __jobOutcome: 'fail', reason: expect.stringMatching(/^could not reach the .+: failed$/) });
  });

  test('readSeedSource returns normalized source for valid seeds and null for missing/invalid names', () => {
    const walkSrc = readSeedSource(SEED_DIR, 'walk-to');
    expect(walkSrc).toContain('// Walk to a named place');
    expect(walkSrc).not.toContain('\r\n');
    expect(readSeedSource(SEED_DIR, 'no-such-seed')).toBeNull();
    expect(readSeedSource(SEED_DIR, '../etc/passwd')).toBeNull();
  });

  test('seedStore populates origin=seed and category/tags/argsDoc metadata without breaking seed-hashes upgrade', () => {
    const root = mkdtempSync(join(tmpdir(), 'seedmeta-'));
    const store = createStore(join(root, 'data'));
    const record = fileSeedRecord(join(root, 'data', 'seed-hashes.json'));
    const added = seedStore(store, SEED_DIR, record);
    expect(added.length).toBe(9);
    const walk = store.listScripts().find(s => s.name === 'walk-to')!;
    expect(walk.origin).toBe('seed');
    expect(walk.category).toBe('travel');
    expect(walk.tags).toContain('walk');
    expect(walk.argsDoc).toContain('place');
    // Re-running seedStore finds no changes.
    expect(seedStore(store, SEED_DIR, record)).toEqual([]);
  });

  test('smelt-and-smith with bars and no hammer counts the bars that it banked', async () => {
    const run = (works: boolean) => {
      let inv = [{ slot: 0, id: 2349, name: 'Bronze bar' }];
      return runSeed('smelt-and-smith', {
        walkTo: async () => ({ success: true }),
        openBank: async () => ({ success: works }),
        depositItem: async () => { inv = []; return { success: true }; },
        closeBank: async () => ({ success: true }),
      }, {
        getState: () => ({ player: { worldX: 3185, worldZ: 3436, isDead: false, lifeId: 1, combat: { inCombat: false } } }),
        getInventory: () => inv,
        findInventoryItem: () => null,
        findEquipmentItem: () => null,
      });
    };
    expect(await run(true)).toContain('0 bars held');
    expect(await run(false)).toMatchObject({ __jobOutcome: 'fail' });
  });

  test('M6: smelt-and-smith counts items smithed, restock-tools rejects unknown tools and fails when 0 bought, bank-deposit-all checks plane', async () => {
    const smithInv: { slot: number; id: number; name: string }[] = Array.from({ length: 5 }, (_, i) => ({ slot: i, id: 4, name: 'Bronze bar' }));
    smithInv.push({ slot: 5, id: 3, name: 'Hammer' });
    const smithRes = await runSeed('smelt-and-smith', {
      walkTo: async () => ({ success: true }),
      dismissBlockingUI: async () => {},
      smithAtAnvil: async () => {
        // Platebody consumes 5 bars in 1 smith call -> smithed must be 1, not 5.
        smithInv.splice(0, 5);
        return { success: true };
      },
    }, {
      getState: () => ({ player: { worldX: 3222, worldZ: 3218, isDead: false, lifeId: 1 } }),
      getInventory: () => smithInv,
      findInventoryItem: (re: RegExp) => smithInv.find(i => re.test(i.name)) ?? null,
    }, { product: 'bronze platebody' });
    expect(smithRes).toContain('smithed 1x bronze platebody');

    const badTool = await runSeed('restock-tools', {}, {
      getState: () => ({ player: { worldX: 3222, worldZ: 3218, isDead: false, lifeId: 1 } }),
      getInventory: () => [],
    }, { tools: ['dragon_axe'] });
    expect(badTool).toMatchObject({ __jobOutcome: 'fail', ok: false });

    const failBuy = await runSeed('restock-tools', {
      walkTo: async () => ({ success: true }),
      openShop: async () => ({ success: false, message: 'closed' }),
    }, {
      getState: () => ({ player: { worldX: 3222, worldZ: 3218, isDead: false, lifeId: 1 } }),
      getInventory: () => [{ slot: 0, id: 995, name: 'Coins' }],
      findInventoryItem: (re: RegExp) => (re.test('Coins') ? { slot: 0, id: 995, name: 'Coins' } : null),
      findEquipmentItem: () => null,
    }, { tools: ['axe'] });
    expect(failBuy).toMatchObject({ __jobOutcome: 'fail', ok: false });

    // bank-deposit-all preserves plane from resolvePlace (Gnome Stronghold south bank is plane 1).
    const planeMismatch = await runSeed('bank-deposit-all', {}, {
      getState: () => ({ player: { worldX: 2445, worldZ: 3425, level: 0, isDead: false, lifeId: 1 } }),
      getInventory: () => [],
    }, { bank: 'gnome stronghold south bank' });
    expect(planeMismatch).toMatchObject({ __jobOutcome: 'fail', reason: expect.stringContaining('cannot walk to a surface bank from level 0') });
  });
});
