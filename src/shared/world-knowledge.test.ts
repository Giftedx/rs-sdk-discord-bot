import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { matchNpcs, matchSites, type NpcSpawn, type WorldSite } from './world-knowledge';

const ROOT = resolve(import.meta.dir, '..', '..');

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

  test('knowledge/world/quests.json has no harness artifacts, 25x text, or unclosed trailing parens', () => {
    const data = JSON.parse(readFileSync(join(ROOT, 'knowledge', 'world', 'quests.json'), 'utf8')) as {
      quests: Array<{ id: string; xp: Array<{ skill: string; xp: number }>; hints?: { summary?: string[] } }>;
    };
    const forbidden = [
      'Benches:',
      'extra:sweep-',
      'packages/workers/',
      'before 25x',
      'Reward at 25x',
      'UP_FROM',
      'MM_FROM',
    ];
    for (const q of data.quests) {
      const summary = (q.hints?.summary ?? []).join(' ');
      for (const token of forbidden) {
        expect(summary, `${q.id} should not contain ${token}`).not.toContain(token);
      }
      const open = (summary.match(/\(/g) ?? []).length;
      const close = (summary.match(/\)/g) ?? []).length;
      expect(open, `${q.id} should have balanced parens: ${summary}`).toBe(close);
    }

    const byId = new Map(data.quests.map(q => [q.id, (q.hints?.summary ?? []).join(' ')]));
    expect(byId.get('dragon')).toContain('18,650 Strength and 18,650 Defence XP');
    expect(byId.get('druid')).toContain('250 Herblore XP');
    expect(byId.get('gobdip')).toContain('200 Crafting XP');
    expect(byId.get('grandtree')).toContain('7,900 Agility, 18,400 Attack and 2,150 Magic XP');
    expect(byId.get('tree')).toContain('11,450 Attack XP');
    expect(byId.get('desertrescue')).toContain('4,650 XP');
  });

  test('knowledge/world/skills.json resolves canonical .obj item names cleanly', () => {
    const data = JSON.parse(readFileSync(join(ROOT, 'knowledge', 'world', 'skills.json'), 'utf8')) as {
      actions: Array<{ in?: string[]; out?: string[]; tool?: string[] }>;
    };
    const items = new Set<string>();
    for (const a of data.actions) {
      for (const x of a.in ?? []) items.add(x);
      for (const x of a.out ?? []) items.add(x);
      for (const x of a.tool ?? []) items.add(x);
    }
    expect(items.has('Rune essence')).toBe(true);
    expect(items.has('Prayer potion(3)')).toBe(true);
    expect(items.has('Raw shrimps')).toBe(true);
    expect(items.has('Air rune')).toBe(true);
    expect(items.has('Blankrune')).toBe(false);
    expect(items.has('3doseprayerrestore')).toBe(false);
    expect(items.has('Raw shrimp')).toBe(false);
    expect(items.has('Airrune')).toBe(false);
  });
});
