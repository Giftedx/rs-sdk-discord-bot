import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createWorldData, sharedWorldData } from './world-data';

const ROOT = resolve(import.meta.dir, '..', '..');
const REAL_CONTENT = join(ROOT, 'vendor', 'rs-sdk', 'server', 'content');

function makeFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'world-data-'));
  mkdirSync(join(dir, 'pack'), { recursive: true });
  mkdirSync(join(dir, 'maps'), { recursive: true });
  mkdirSync(join(dir, 'scripts', 'core', 'configs'), { recursive: true });
  mkdirSync(join(dir, 'scripts', 'core', 'scripts'), { recursive: true });

  writeFileSync(join(dir, 'pack', 'obj.pack'), '1=bronze_axe\n2=raw_shrimp\n3=shrimp\n4=feather\n5=bones\n');
  writeFileSync(join(dir, 'pack', 'npc.pack'), '10=chicken\n11=bob\n12=dark_wizard\n');
  writeFileSync(join(dir, 'pack', 'loc.pack'), '20=tree\n21=bank_booth\n');
  writeFileSync(join(dir, 'pack', 'inv.pack'), '30=axeshop\n31=skill_guide\n');

  writeFileSync(join(dir, 'scripts', 'core', 'configs', 'items.obj'), [
    '[bronze_axe]',
    'name=Bronze axe',
    'cost=16',
    'wearpos=righthand',
    'param=slashattack,4',
    'param=strengthbonus,5',
    '',
    '[raw_shrimp]',
    'name=Raw shrimps',
    'cost=5',
    '',
    '[shrimp]',
    'name=Shrimps',
    'cost=5',
    'iop1=Eat',
    '',
    '[feather]',
    'name=Feather',
    'cost=2',
    'stackable=yes',
    '',
    '[bones]',
    'name=Bones',
    'cost=1',
  ].join('\n'));

  writeFileSync(join(dir, 'scripts', 'core', 'configs', 'hunts.hunt'), [
    '[ranged]',
    'type=player',
    'check_nottoostrong=outside_wilderness',
    'find_newmode=applayer2',
  ].join('\n'));

  writeFileSync(join(dir, 'scripts', 'core', 'configs', 'npcs.npc'), [
    '[chicken]',
    'name=Chicken',
    'vislevel=1',
    'hitpoints=3',
    'op2=Attack',
    'wanderrange=5',
    'category=chicken',
    'param=death_drop,bones',
    '',
    '[bob]',
    'name=Bob',
    'op1=Talk-to',
    'op3=Trade',
    'param=owned_shop,axeshop',
    'param=shop_title,Bobs Axes',
    '',
    '[dark_wizard]',
    'name=Dark wizard',
    'vislevel=20',
    'hitpoints=24',
    'attack=17',
    'strength=15',
    'defence=14',
    'magic=22',
    'op2=Attack',
    'huntmode=ranged',
    'huntrange=5',
    'wanderrange=4',
  ].join('\n'));

  writeFileSync(join(dir, 'scripts', 'core', 'configs', 'locs.loc'), [
    '[tree]',
    'name=Tree',
    'op1=Chop down',
    '',
    '[bank_booth]',
    'name=Bank booth',
    'op2=Use-quickly',
  ].join('\n'));

  writeFileSync(join(dir, 'scripts', 'core', 'configs', 'shops.inv'), [
    '[axeshop]',
    'scope=shared',
    'stock1=bronze_axe,10',
    '[skill_guide]',
    'stock1=bronze_axe,1',
  ].join('\n'));

  writeFileSync(join(dir, 'scripts', 'core', 'scripts', 'drops.rs2'), [
    '[ai_queue3,_chicken]',
    'obj_add(npc_coord, npc_param(death_drop), 1, ^lootdrop_duration);',
    'obj_add(npc_coord, feather, 15, ^lootdrop_duration);',
  ].join('\n'));

  writeFileSync(join(dir, 'maps', 'm50_50.jm2'), [
    '==== MAP ====',
    '==== NPC ====',
    '0 30 3 (11):', // invalid ignored
    '0 30 3: 11',   // Bob at (3230, 3203)
    '0 37 35: 10',  // Chicken at (3237, 3235)
    '==== OBJ ====',
    '0 20 20: 1 1', // Bronze axe at (3220, 3220)
    '0 10 10: 4 5', // Feather at (3210, 3210)
  ].join('\n'));

  return dir;
}

describe('world-data', () => {
  test('uses exact NPC names and .jm2 spawn positions for missing world sites', () => {
    const wd = createWorldData(makeFixture());
    expect(wd.npcSpawns?.('NPC chicken')?.[0]).toContain('Lumbridge (3237,3235,0)');
    expect(wd.npcSpawns?.('chick')).toEqual([]);
  });
  test('sharedWorldData gives one instance per content directory', () => {
    const a = makeFixture();
    const b = makeFixture();
    const wd = sharedWorldData(a);
    expect(sharedWorldData(join(a, '.'))).toBe(wd);
    expect(sharedWorldData(b)).not.toBe(wd);
    expect(wd.lookupGameData('bronze axe')).toBe(createWorldData(a).lookupGameData('bronze axe'));
  });

  test('falls back gracefully when contentDir is missing', () => {
    const wd = createWorldData(join(tmpdir(), 'missing-content-dir-xyz'));
    expect(wd.checkRev289Names('sdk.findInventoryItem("Bronze hatchet");')).toEqual([]);
    expect(wd.lookupGameData('bronze axe')).toContain('unavailable');
    expect(wd.findItemSource('bronze axe')).toContain('unavailable');
    expect(wd.inspectNpc('chicken')).toContain('unavailable');
  });

  test('checkRev289Names warns on non-existent names with suggestions and ignores regexes/dynamic expressions', () => {
    const wd = createWorldData(makeFixture());
    const code = [
      'const item = sdk.findInventoryItem("Raw shrimp");',
      'const axe = sdk.findInventoryItem("Bronze hatchet");',
      'const ok = sdk.findInventoryItem("Bronze axe");',
      'const re = sdk.findInventoryItem(/raw shrimp/i);',
      'const dyn = sdk.findInventoryItem(`${kind} axe`);',
      'const short = sdk.findInventoryItem("x");',
      'const npc = sdk.findNearbyNpc("Chiken");',
      'const loc = sdk.findNearbyLoc("Bank booth");',
      'await bot.eatFood("Shrimps");',
      'await bot.equipItem("Bronze hatchet");',
    ].join('\n');
    const warnings = wd.checkRev289Names(code);
    expect(warnings.some(w => w.includes('"Raw shrimp"') && w.includes('"Raw shrimps"'))).toBe(true);
    expect(warnings.some(w => w.includes('"Bronze hatchet"') && w.includes('"Bronze axe"'))).toBe(true);
    expect(warnings.some(w => w.includes('"Chiken"') && w.includes('"Chicken"'))).toBe(true);
    expect(warnings.some(w => w.startsWith('"Bronze axe"') && w.includes('findInventoryItem'))).toBe(false);
    expect(warnings.some(w => w.includes('"Bank booth"'))).toBe(false);
    expect(warnings.some(w => w.includes('"Shrimps"'))).toBe(false);
    expect(warnings.some(w => w.includes('raw shrimp/i'))).toBe(false);
    expect(warnings.some(w => w.includes('${kind}'))).toBe(false);
    expect(warnings.some(w => w.includes('"x"'))).toBe(false);
  });

  test('lookupGameData, findItemSource, and inspectNpc format structured facts and respect nearPos/combatLevel', () => {
    const wd = createWorldData(makeFixture());

    const itemLookup = wd.lookupGameData('bronze axe', 'item');
    expect(itemLookup).toContain('[Item] Bronze axe');
    expect(itemLookup).toContain('cost 16 gp');
    expect(itemLookup).toContain('slot: righthand');

    const shopLookup = wd.lookupGameData('bob', 'shop');
    expect(shopLookup).toContain('[Shop] Bobs Axes');
    expect(shopLookup).toContain('Bronze axe x10');

    const locLookup = wd.lookupGameData('tree', 'loc');
    expect(locLookup).toContain('[Loc] Tree');
    expect(locLookup).toContain('Chop down');

    const src = wd.findItemSource('bronze axe', { x: 3225, z: 3210 });
    expect(src).toContain('Bobs Axes (Bob)');
    expect(src).not.toContain('skill_guide');
    expect(src).toContain('(3230,3203,0)');
    expect(src).toContain('Ground spawns (1)');
    expect(src).toContain('(3220,3220,0)');

    const chicken = wd.inspectNpc('chicken', 10);
    expect(chicken).toContain('Chicken');
    expect(chicken).toContain('Aggressive: No');
    expect(chicken).toContain('Feather');
    expect(chicken).toContain('Bones (always)');

    const wizLow = wd.inspectNpc('dark wizard', 25);
    expect(wizLow).toContain('Aggressive: YES');
    expect(wizLow).toContain('dangerous at combat 25');

    const wizHigh = wd.inspectNpc('dark wizard', 45);
    expect(wizHigh).toContain('SAFE for combat 45 outside Wilderness');
  });

  test.skipIf(!existsSync(join(REAL_CONTENT, 'pack', 'obj.pack')))('real rev-289 content: fast lazy startup, accurate lookups, and zero false positives on seed scripts', () => {
    // The fastest of 3 starts: one stall of the scheduler is longer than the limit.
    const starts = [0, 1, 2].map(() => {
      const t0 = performance.now();
      const data = createWorldData(REAL_CONTENT);
      return { data, ms: performance.now() - t0 };
    });
    const wd = starts[0]!.data;
    expect(Math.min(...starts.map(s => s.ms))).toBeLessThan(10);

    const warnings = wd.checkRev289Names([
      'sdk.findInventoryItem("Raw shrimp");',
      'bot.equipItem("Bronze hatchet");',
      'sdk.findInventoryItem("axe");',
      'sdk.findInventoryItem("Bronze axe");',
      'sdk.findNearbyNpc("Chicken");',
      'sdk.findNearbyLoc("Bank booth");',
    ].join('\n'));
    expect(warnings.some(w => w.includes('"Raw shrimp"') && w.includes('"Raw shrimps"'))).toBe(true);
    expect(warnings.some(w => w.includes('"Bronze hatchet"') && w.includes('"Bronze axe"'))).toBe(true);
    expect(warnings.some(w => w.includes('"axe"'))).toBe(false);
    expect(warnings.some(w => w.startsWith('"Bronze axe"'))).toBe(false);
    expect(warnings.some(w => w.includes('"Chicken"'))).toBe(false);
    expect(warnings.some(w => w.includes('"Bank booth"'))).toBe(false);

    // Zero false positives across all shipped seed scripts.
    const seedDir = join(ROOT, 'seed');
    for (const file of readdirSync(seedDir).filter(f => f.endsWith('.ts'))) {
      const code = readFileSync(join(seedDir, file), 'utf8');
      expect(wd.checkRev289Names(code)).toEqual([]);
    }

    const axeData = wd.lookupGameData('bronze axe', 'item');
    expect(axeData).toContain('Bronze axe');
    expect(axeData.length).toBeLessThanOrEqual(3_500);

    const spellData = wd.lookupGameData('wind strike', 'spell');
    expect(spellData).toContain('Wind Strike');
    expect(spellData).toContain('Spells.WIND_STRIKE');

    const axeSources = wd.findItemSource('bronze axe', { x: 3222, z: 3218 });
    expect(axeSources).toContain('Bob');
    expect(axeSources.length).toBeLessThanOrEqual(3_500);

    const wiz = wd.inspectNpc('dark wizard', 10);
    expect(wiz).toContain('Dark wizard');
    expect(wiz).toContain('Aggressive: YES');
    expect(wiz.length).toBeLessThanOrEqual(3_500);

    // H1: delegated @label drop tables (zombie_unarmed -> @unarmed_zombie) must be extracted.
    const zombie = wd.inspectNpc('zombie', 10);
    expect(zombie).toContain('Bronze med helm');
    expect(zombie).toContain('Iron axe');

    const devinci = wd.searchScripts?.('not sufficiently moved to talk') ?? '';
    expect(devinci).toContain('quests/quest_biohazard/scripts/devinci.rs2');
    expect(devinci).toContain('devinci_ethenea');
    expect(devinci).toContain('^devinci_correct');
    expect(devinci).toContain('[opnpc1,artist2]');

    const hopsByMsg = wd.searchScripts?.('fit state to talk') ?? '';
    expect(hopsByMsg).toContain('quests/quest_biohazard/scripts/hops.rs2');
    expect(hopsByMsg).toContain('hops_sulphuricbroline');
    expect(hopsByMsg).toContain('^hops_correct');
    expect(hopsByMsg).toContain('[opnpc1,drunk2]');

    const hopsByNpc = wd.searchScripts?.('Hops') ?? '';
    expect(hopsByNpc).toContain('quests/quest_biohazard/scripts/hops.rs2');
    expect(hopsByNpc).toContain('[opnpc1,drunk1]');
    expect(hopsByNpc).toContain('[opnpc1,drunk2]');

    const chancy = wd.searchScripts?.('Chancy') ?? '';
    expect(chancy).toContain('quests/quest_biohazard/scripts/chancy.rs2');
    expect(chancy).toContain('[opnpc1,gambler1]');
    expect(chancy).toContain('[opnpc1,gambler2]');
    expect(chancy).toContain('chancy_liquidhoney');

    expect(wd.searchScripts?.('zzzznonexistentscriptphrase')).toContain('No rev-289 server script match');
    expect(createWorldData(join(tmpdir(), 'missing-world-data-dir')).searchScripts?.('Hops')).toContain('unavailable');
    // This test reads the real content from the disk: 0.7 s with a warm file cache, and more than
    // the default 5 s with a cold one.
  }, 30_000);

  test('H1: extractFromBody follows delegated @label/gosub drops and stays cycle-safe', () => {
    const dir = makeFixture();
    writeFileSync(join(dir, 'scripts', 'core', 'scripts', 'drops.rs2'), [
      '[ai_queue3,_chicken]',
      '@chicken_delegated;',
      '[label,chicken_delegated]',
      'gosub(chicken_nested);',
      'obj_add(npc_coord, feather, 15, ^lootdrop_duration);',
      '[proc,chicken_nested]',
      'obj_add(npc_coord, raw_shrimp, 1, ^lootdrop_duration);',
      '@chicken_delegated;',
    ].join('\n'));
    const wd = createWorldData(dir);
    const chicken = wd.inspectNpc('chicken', 10);
    expect(chicken).toContain('Feather');
    expect(chicken).toContain('Raw shrimps');
  });
});
