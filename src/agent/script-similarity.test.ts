import { describe, expect, test } from 'bun:test';
import { coordinates, findSimilarScripts, inferCategory, literalNames, scriptSimilarity, wordTokens } from './script-similarity';

describe('script similarity', () => {
  test('tokens drop stop words and plural s; coordinates and literal names come from code', () => {
    expect([...wordTokens('Fish sharks at Catherby until inv full, args.minutes')]).toEqual(['fish', 'shark', 'catherby']);
    expect(coordinates('walkTo(2817, 3443); const B = [2809,3441]; x = 12, 3456')).toEqual([{ x: 2817, z: 3443 }, { x: 2809, z: 3441 }]);
    expect([...literalNames('sdk.findNearbyNpc(/^knight of ardougne$/i); interact("Pickpocket");')].sort()).toEqual(['ardougne', 'knight', 'pickpocket']);
  });

  test('two variants of one task score high with reasons; unrelated scripts score low', () => {
    const a = { name: 'thief-bench', description: 'Pickpocket knights of Ardougne near the bench', code: 'await bot.walkTo(2669, 3310);\nsdk.findNearbyNpc(/knight of ardougne/i);' };
    const b = { name: 'thief-bench2', description: 'Pickpocket knights, Ardougne bench, args.target', code: 'await bot.walkTo(2668, 3311);\nsdk.findNearbyNpc(/knight of ardougne/i);' };
    const c = { name: 'walk-to', description: 'Walk to a named place', code: 'await bot.walkTo(3210, 3424);' };
    const ab = scriptSimilarity(a, b);
    expect(ab.score).toBeGreaterThan(0.5);
    expect(ab.reasons).toEqual([
      'name shares thief, bench',
      'description shares pickpocket, knight, ardougne, bench',
      'same coordinates (2669, 3310)',
      'same names in code: knight, ardougne',
    ]);
    expect(scriptSimilarity(a, c).score).toBeLessThan(0.3);
    expect(findSimilarScripts(b, [a, b, c]).map(s => s.name)).toEqual(['thief-bench']);
  });

  test('inferCategory keeps a saved category and infers one from the name first, then the description', () => {
    expect(inferCategory('anything', 'x', 'Mining')).toBe('mining');
    expect(inferCategory('cook-sharks-catherby', 'Cook raw sharks at the range')).toBe('cooking');
    expect(inferCategory('shark-combo-catherby', 'Fish and cook')).toBe('fishing');
    expect(inferCategory('knight-thieve', 'Pickpocket knights')).toBe('thieving');
    expect(inferCategory('magic-chop-seers', 'Chop magic trees')).toBe('woodcutting');
    expect(inferCategory('edgeville-men-melee', 'Kill men')).toBe('combat');
    expect(inferCategory('walk-to', 'Walk to a place')).toBe('travel');
    expect(inferCategory('bank-deposit-all', 'Deposit all')).toBe('banking');
    expect(inferCategory('skip-tutorial', 'Finish the tutorial')).toBe('quest');
    expect(inferCategory('talk-npc', 'Talk to an NPC')).toBe('other');
    expect(inferCategory('task-a', 'Mine copper ore and bank')).toBe('mining');
  });
});
