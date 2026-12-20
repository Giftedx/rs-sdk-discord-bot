import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { cardUnlocks, SPELL_CELLS } from './skill-unlocks';
import { validateCardData, xpForLevel } from './schema';

const vendorTest = test.skipIf(!existsSync(new URL('../../vendor/rs-sdk/server/content/scripts/levelup/configs/levelup_unlocks.enum', import.meta.url)));
const level = (skill: string, n: number, from = n - 1) => cardUnlocks('level_up',
  validateCardData('level_up', { skill, from, level: n, xp: xpForLevel(n) }));

vendorTest('Slayer unlocks use the installed content only', () => {
  const script = new URL('../../vendor/rs-sdk/server/content/scripts/levelup/scripts/levelup_unlocks_slayer.rs2', import.meta.url);
  const rows = level('Slayer', 5);
  if (existsSync(script)) expect(rows[0]).toMatchObject({ level: 5, label: 'Kill Crawling Hands', items: [4133] });
  else expect(rows).toEqual([]);
});

vendorTest('a level jump uses the actual object pairs and shows the highest two crossed unlocks', () => {
  expect(level('Fishing', 41, 29).map(r => [r.level, r.label, r.items, r.remaining])).toEqual([
    [40, 'Catch Lobsters', [377, 301], undefined],
    [35, 'Harpoon Tuna', [359, 311], undefined],
  ]);
  expect(level('Crafting', 8)[0].items).toHaveLength(2);
  expect(level('Crafting', 40)[0].label).toContain('Crafting Guild');
  expect(level('Fishing', 76)[0].label).toContain('(members)');
});

vendorTest('quest requirements and commented cases are not unlocks', () => {
  expect(level('Woodcutting', 40)[0]).toMatchObject({ level: 45, remaining: xpForLevel(45) - xpForLevel(40) });
  expect(level('Runecraft', 11)[0].level).toBe(14);
  expect(level('Herblore', 47)[0].label).toBe('Make Super Antipoison Potions and identify Avantoe');
  expect(level('Fishing', 99)).toEqual([]);
});

vendorTest('uses the correct spell and prayer sprites even when a level has several spells', () => {
  expect(level('Magic', 50)[0].symbols).toEqual(['spell:50:snare']);
  expect(SPELL_CELLS['spell:50:snare']).toMatchObject({ sheet: 'magicon2', index: 1 });
  expect(level('Magic', 60)[0].symbols).toEqual(['spell:60:earth_orb']);
  expect(level('Magic', 66)[0].symbols).toEqual(['spell:66:air_orb', 'spell:66:vulnerability']);
  expect(level('Prayer', 43)[0].symbols).toEqual(['prayeron:protectfrommelee']);
});

vendorTest('ranks next skill unlocks by XP from the base level, excluding inconsistent and untrained skills', () => {
  const skills = [
    { name: 'Woodcutting', base: 29, level: 30, xp: xpForLevel(30) - 12 },
    { name: 'Prayer', base: 42, level: 0, xp: xpForLevel(43) - 11 },
    { name: 'Fishing', base: 39, level: 40, xp: xpForLevel(40) - 4 },
    { name: 'Magic', base: 24, level: 24, xp: xpForLevel(25) - 100 },
    { name: 'Mining', base: 99, level: 99, xp: xpForLevel(99) },
    { name: 'Cooking', base: 39, level: 39, xp: xpForLevel(40) + 1 },
    { name: 'Attack', base: 1, level: 1, xp: 0 },
  ];
  const rows = cardUnlocks('skills', validateCardData('skills', { skills }));
  expect(rows.map(r => [r.name, r.remaining])).toEqual([['Fishing', 4], ['Prayer', 11], ['Woodcutting', 12]]);
  expect(cardUnlocks('skills', validateCardData('skills', { skills: skills.slice(4) }))).toEqual([]);
});

vendorTest('receipts only highlight thresholds actually crossed, separate from items acquired', () => {
  const receipt = validateCardData('instruction_receipt', {
    instruction: 'Fish', summary: 'Caught trout', turns: 1, costUsd: 0,
    skills: [{ name: 'Fishing', before: 29, after: 31, xp: 900 }, { name: 'Magic', before: 25, after: 25, xp: 1 }],
  });
  expect(cardUnlocks('instruction_receipt', receipt).map(r => r.items)).toEqual([[331, 309]]);
  expect(receipt.inventory).toBeUndefined();
});

test('unknown names cannot select files or inject unlock data', () => {
  const data = validateCardData('level_up', { skill: '../Fishing', level: 40, xp: 15789, unlocks: [{ items: [1] }] });
  expect(cardUnlocks('level_up', data)).toEqual([]);
  expect(data).not.toHaveProperty('unlocks');
});
