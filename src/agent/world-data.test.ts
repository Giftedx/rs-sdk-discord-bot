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

    // A server script rolls these hits itself.
    for (const [npc, hit] of [
      ['green dragon', 'dragonfire 50, or 5 with a Dragonfire shield'], ['steel dragon', 'dragonfire 50, or 5'], ['elvarg', 'dragonfire 70, or 10'],
      ['king black dragon', 'dragonfire 65, or 15'], ['kalphite queen', 'magic and ranged 31'], ['aberrant spectre', 'always 14 without a Nose peg'],
      ['banshee', '10% of the Hitpoints level without Earmuffs'], ['basilisk', '13% of the Hitpoints level'], ['cockatrice', '12% of the Hitpoints level'],
    ] as const) expect([npc, wd.inspectNpc(npc, 60)]).toEqual([npc, expect.stringContaining(hit)]);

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

  test('loot intelligence: shared drop tables, clue rolls, noted items, null death_drop, default bones, ground loot and summary', () => {
    const dir = makeFixture();
    writeFileSync(join(dir, 'pack', 'obj.pack'), [
      readFileSync(join(dir, 'pack', 'obj.pack'), 'utf8').trim(),
      '199=unidentified_guam',
      '207=unidentified_ranarr',
      '1617=uncut_diamond',
      '1147=rune_med_helm',
      '1436=blankrune',
      '1437=cert_blankrune',
      '995=coins',
      '563=lawrune',
      '379=lobster',
      '175=bolt',
    ].join('\n') + '\n');
    writeFileSync(join(dir, 'scripts', 'core', 'configs', 'loot.obj'), [
      '[unidentified_guam]',
      'name=Herb',
      'cost=0',
      'members=yes',
      '[unidentified_ranarr]',
      'name=Herb',
      'cost=0',
      'members=yes',
      '[uncut_diamond]',
      'name=Uncut diamond',
      'cost=200',
      '[rune_med_helm]',
      'name=Rune med helm',
      'cost=19200',
      '[blankrune]',
      'name=Rune essence',
      'cost=4',
      '[coins]',
      'name=Coins',
      'cost=1',
      'stackable=yes',
      '[lawrune]',
      'name=Law rune',
      'cost=240',
      'stackable=yes',
      '[lobster]',
      'name=Lobster',
      'cost=150',
      'iop1=Eat',
      '[bolt]',
      'name=Bolt',
      'cost=2',
      'stackable=yes',
    ].join('\n'));
    writeFileSync(join(dir, 'pack', 'npc.pack'), [
      readFileSync(join(dir, 'pack', 'npc.pack'), 'utf8').trim(),
      '50=test_monster',
      '51=test_spider',
    ].join('\n') + '\n');
    writeFileSync(join(dir, 'scripts', 'core', 'configs', 'loot.npc'), [
      '[test_monster]',
      'name=Test monster',
      'vislevel=40',
      'hitpoints=50',
      'attack=20',
      'strength=20',
      'defence=20',
      'op2=Attack',
      '[test_spider]',
      'name=Test spider',
      'vislevel=5',
      'hitpoints=10',
      'param=death_drop,null',
      'op2=Attack',
    ].join('\n'));
    writeFileSync(join(dir, 'scripts', 'core', 'scripts', 'loot.rs2'), [
      '[proc,randomherb]()(namedobj, int)',
      'return (unidentified_ranarr, 1);',
      '[proc,randomjewel]()(namedobj, int)',
      'return (uncut_diamond, 1);',
      '[proc,ultrarare_getitem]()(namedobj, int)',
      'return (rune_med_helm, 1);',
      '[ai_queue3,test_monster]',
      'gosub(npc_death);',
      'if (npc_findhero = ^false) {',
      '    return;',
      '}',
      'obj_add(npc_coord, npc_param(death_drop), 1, ^lootdrop_duration);',
      'obj_add(npc_coord, lobster, 1, ^lootdrop_duration);',
      '~trail_hardcluedrop(128, npc_coord);',
      'if (random(512) = 0) {',
      '    obj_add(npc_coord, rune_med_helm, 1, ^lootdrop_duration);',
      '    return;',
      '}',
      'def_int $random = random(128);',
      'if ($random < 10) {',
      '    obj_add(npc_coord, cert_blankrune, 30, ^lootdrop_duration);',
      '} else if ($random < 30) {',
      '    obj_add(npc_coord, ~randomherb, ^lootdrop_duration);',
      '} else if ($random < 40) {',
      '    obj_add(npc_coord, bolt, ~random_range(2, 12), ^lootdrop_duration);',
      '} else if ($random < 45) {',
      '    obj_add(npc_coord, ~randomjewel, ^lootdrop_duration);',
      '} else if ($random < 47) {',
      '    obj_add(npc_coord, ~ultrarare_getitem, ^lootdrop_duration);',
      '}',
      '[ai_queue3,test_spider]',
      'gosub(npc_death);',
      'obj_add(npc_coord, npc_param(death_drop), 1, ^lootdrop_duration);',
    ].join('\n'));

    const wd = createWorldData(dir);
    const mon = wd.inspectNpc('test monster', 30);
    expect(mon).toContain('Bones (always)');
    expect(mon).toContain('Lobster (always');
    expect(mon).toContain('Herb table (unidentified herbs) (~20/128)');
    expect(mon).toContain('Gem/Rare table (~5/128)');
    expect(mon).toContain('Rare drop table');
    expect(mon).toContain('Hard clue scroll (1/128)');
    expect(mon).toContain('Rune med helm (1/512, 19.2k gp / alch 11.5k)');
    expect(mon).toContain('Rune essence (noted) x30');
    expect(mon).toContain('Bolt x2-12');

    const spider = wd.inspectNpc('test spider', 10);
    expect(spider).not.toContain('null (always)');

    const lootLine = wd.describeGroundItems?.([
      { id: 526, name: 'Bones', count: 1, distance: 1 },
      { id: 1147, name: 'Rune med helm', count: 1, distance: 3 },
      { id: 207, name: 'Herb', count: 1, distance: 2 },
      { id: 1617, name: 'Uncut diamond', count: 1, distance: 4, reachable: false },
    ]) ?? '';
    expect(lootLine).toContain('Notable ground loot:');
    expect(lootLine).toContain('Rune med helm (19.2k gp / alch 11.5k, 3t)');
    expect(lootLine).toContain('Herb (herb, 2t)');
    expect(lootLine).not.toContain('Uncut diamond');
    expect(lootLine).not.toContain('Bones');

    expect(wd.describeGroundItems?.([{ id: 526, name: 'Bones', count: 1, distance: 1 }])).toBeNull();
    expect(wd.npcLootSummary?.('test monster')).toContain('Drops for Test monster:');
  });

  test.skipIf(!existsSync(join(REAL_CONTENT, 'pack', 'obj.pack')))('real rev-289 loot intelligence: skeleton, chaos druid, abyssal demon, black dragon, giant spider, shared tables', () => {
    const wd = createWorldData(REAL_CONTENT);

    const skel = wd.inspectNpc('skeleton', 30);
    expect(skel.indexOf('skeleton_unagressive')).toBeGreaterThan(-1);
    expect(skel).not.toContain('skull_skeleton');
    expect(skel).toContain('Bones (always)');
    expect(skel).toContain('Herb table');
    expect(skel).toContain('Gem/Rare table');
    expect(skel).toContain('Coins x2-48');
    expect(skel.length).toBeLessThanOrEqual(3_500);

    const druid = wd.inspectNpc('chaos druid', 30);
    expect(druid).toContain('Herb table');
    expect(druid).toContain('Gem/Rare table');
    expect(druid).toContain('Law rune');

    const abyssal = wd.inspectNpc('abyssal demon', 100);
    expect(abyssal).toContain('Ashes (always)');
    expect(abyssal).toContain('Abyssal whip');
    expect(abyssal).toContain('1/512');
    expect(abyssal).toContain('Rune essence (noted)');
    expect(abyssal).toContain('Lobster');
    expect(abyssal).toContain('food');
    expect(abyssal).toContain('Herb table');
    expect(abyssal).toContain('Rare drop table');

    const dragon = wd.inspectNpc('black dragon', 100);
    expect(dragon).toContain('Dragon bones (always)');
    expect(dragon).toContain('Dragonhide (always)');
    expect(dragon).toContain('Hard clue scroll (1/128)');
    expect(dragon).toContain('Rare drop table');

    const spider = wd.inspectNpc('giant spider', 10);
    expect(spider).not.toContain('null (always)');

    const hill = wd.inspectNpc('hill giant', 40);
    expect(hill).toContain('Big bones (always)');
    expect(hill).toContain('Limpwurt root');
    expect(hill).toContain('Herb table');

    const ranarr = wd.findItemSource('unidentified ranarr', { x: 3222, z: 3218 });
    expect(ranarr).toContain('Shared drop table: Herb table (~randomherb)');

    const diamond = wd.findItemSource('uncut diamond', { x: 3222, z: 3218 });
    expect(diamond).toContain('Shared drop table: Gem/Rare table (~randomjewel)');
    expect(diamond).toContain('Rare drop table (~ultrarare_getitem)');
  }, 30_000);

  describe.if(existsSync(join(REAL_CONTENT, 'pack', 'obj.pack')))('with the pinned server content', () => {
    test('an item answer names the common item first, one line per NPC name, and the odds', () => {
      const wd = sharedWorldData(REAL_CONTENT);
      const bones = wd.findItemSource('Bones');
      expect(bones.startsWith('=== Bones (id 526')).toBe(true);
      const lines = bones.split('\n').filter(l => l.startsWith('- Dropped by: Al-Kharid warrior'));
      expect(lines.length).toBe(1);
      expect(lines[0]).toContain('always');
      expect(wd.findItemSource('Rune scimitar')).toContain('- Dropped by: Fire giant (lvl 86, 1/128)');
    }, 30_000);

    test('a clue scroll names the NPCs of each difficulty, and only those of the one that was asked for', () => {
      const wd = sharedWorldData(REAL_CONTENT);
      const all = wd.findItemSource('clue scroll');
      expect(all).toMatch(/- Easy clue scroll, dropped by: .*Goblin \(lvl 2, 1\/128\)/);
      expect(all).toMatch(/- Medium clue scroll, dropped by: \w/);
      expect(all).toMatch(/- Hard clue scroll, dropped by: \w/);
      expect(all).not.toContain('Dropped by: no NPC');
      // The items of a trail share their name. One block is enough for all of them.
      expect(all.match(/===/g)).toHaveLength(2);
      const hard = wd.findItemSource('hard clue');
      expect(hard).toContain('- Hard clue scroll, dropped by: Hellhound (lvl 122, 1/64)');
      expect(hard).not.toMatch(/Easy|Medium|Casket/);
      expect(wd.findItemSource('casket')).toContain('- Dropped by: Dagannoth');
    }, 30_000);

    test('an item answer says near its start that it leaves out the gathering spots', () => {
      const wd = sharedWorldData(REAL_CONTENT);
      for (const item of ['coal', 'flax', 'oak logs']) {
        expect(wd.findItemSource(item).split('\n')[1]).toBe('- Gathering spots (rocks, trees, fishing, picking) are not listed here.');
      }
      expect(wd.findItemSource('oak logs')).toContain('- Dropped by: no NPC');
      expect(wd.findItemSource('unidentified ranarr').match(/Gathering spots/g)).toHaveLength(1);
    }, 30_000);

    test('an item that hurts when it is eaten is not called edible', () => {
      const wd = sharedWorldData(REAL_CONTENT);
      const karambwan = wd.lookupGameData('cooked karambwan').split('\n');
      expect(karambwan.find(l => l.includes('(id 3144,'))).toContain('edible (+18 HP)');
      expect(karambwan.find(l => l.includes('(id 3146,'))).not.toContain('edible');
      for (const item of ['nightshade', 'rock cake']) expect(wd.lookupGameData(item).split('\n')[0]).not.toContain('edible');
    }, 30_000);

    test('the shop price uses the sell multiplier of the shop', () => {
      const bread = sharedWorldData(REAL_CONTENT).findItemSource('Bread');
      expect(bread).toContain("Ardougne Baker's Stall. (Baker) \u2014 stock 10, price ~12 gp");
      expect(bread).toContain("Jiminua's Jungle Store. (Jiminua) \u2014 stock 10, price ~18 gp");
    }, 30_000);

    test('a place above the ground is not called near when the item is in a dungeon', () => {
      const wd = sharedWorldData(REAL_CONTENT);
      // Fire giants are at z 9886, which is 6400 north of the square above them.
      const near = wd.findItemSource('Rune scimitar', { x: 2562, z: 3486 }).split('\n').find(l => l.includes('Fire giant'))!;
      expect(near).toContain('(2562,9886,0)');
      expect(near).not.toMatch(/\b6\d{3} tiles/);
    }, 30_000);

    test('paladins, trolls and metal dragons have drops', () => {
      const wd = sharedWorldData(REAL_CONTENT);
      expect(wd.inspectNpc('Paladin')).toContain('Medium clue scroll (1/128)');
      expect(wd.inspectNpc('Troll')).toContain('- Always drops: Big bones (always)');
      expect(wd.inspectNpc('Bronze dragon')).toContain('Rune longsword (1/128');
    }, 30_000);

    test('NPCs with the same drops say so once', () => {
      expect(sharedWorldData(REAL_CONTENT).inspectNpc('Guard')).toMatch(/- Drops: the same as id \d+/);
    }, 30_000);

    test('findNameIn finds a real name in a phrase and nothing in plain words', () => {
      const wd = sharedWorldData(REAL_CONTENT);
      expect(wd.findNameIn!('item', 'a rune scimitar')).toBe('Rune scimitar');
      expect(wd.findNameIn!('npc', 'which monster')).toBeNull();
      expect(wd.findNameIn!('npc', '')).toBeNull();
    }, 30_000);

    test('the loot summary follows the NPC id and is null for an unknown name', () => {
      const wd = sharedWorldData(REAL_CONTENT);
      expect(wd.npcLootSummary!('Paladin', 20)).toContain('Drops for Paladin');
      expect(wd.npcLootSummary!('Paladin', 20)).toBe(wd.npcLootSummary!('Paladin', 20));
      expect(wd.npcLootSummary!('No such monster')).toBeNull();
    }, 30_000);
  });
});
