import { describe, expect, test } from 'bun:test';
import { matchNpcs, matchSites, type NpcSpawn, type WorldSite } from './world-knowledge';

describe('world-knowledge', () => {
  test('matchNpcs ignores inherited Object.prototype keys and handles exact/plural/substring lookups', () => {
    const npcs: Record<string, NpcSpawn[]> = {
      goblin: [[3245, 3245, 0, 1, 1]],
      'lesser demon': [[2838, 9562, 0, 1, 1]],
    };
    for (const proto of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', 'constructors', 'toStrings']) {
      expect(matchNpcs(npcs, proto)).toEqual([]);
    }
    expect(matchNpcs(npcs, 'Goblin')).toEqual([['goblin', [[3245, 3245, 0, 1, 1]]]]);
    expect(matchNpcs(npcs, 'goblins')).toEqual([['goblin', [[3245, 3245, 0, 1, 1]]]]);
    expect(matchNpcs(npcs, 'demon')).toEqual([['lesser demon', [[2838, 9562, 0, 1, 1]]]]);
    expect(matchNpcs(npcs, '')).toEqual([]);
  });

  test('matchSites filters by kind and terms while memoizing siteText per site object', () => {
    let nameReads = 0;
    const site: WorldSite = {
      kind: 'fishing-spot',
      get name() {
        nameReads++;
        return 'Catherby fishing spots';
      },
      x: 2840,
      z: 3430,
      p: 0,
      area: 'Catherby',
      f2p: false,
      wild: 0,
      what: { 'net/bait': 1 },
      fish: [{ op: 'Harpoon', tool: ['harpoon'], catches: [['Shark', 76]], src: 'test' }],
      id: 'catherby-fish',
    };
    const other: WorldSite = {
      kind: 'bank',
      name: 'Catherby bank',
      x: 2808,
      z: 3441,
      p: 0,
      area: 'Catherby',
      f2p: false,
      wild: 0,
      what: { bank: 1 },
      id: 'catherby-bank',
    };

    expect(matchSites([site, other], 'fishing-spot', 'catherby sharks')).toEqual([site]);
    expect(nameReads).toBe(1);
    expect(matchSites([site, other], 'fishing-spot', 'catherby harpoon')).toEqual([site]);
    expect(nameReads).toBe(1);
    expect(matchSites([site, other], 'fishing-spot', 'lumbridge')).toEqual([]);
    expect(nameReads).toBe(1);
    expect(matchSites([site, other], 'bank', '')).toEqual([other]);
  });
});
