import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKnowledgePack, createWikiIndex, readKnowledgeSection, searchKnowledge, waitKnowledgeReady } from './knowledge';
import { createStore, formatScriptDescription, StoreError } from './store';

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

describe('personality and diary', () => {
  test('writes the default personality only when the file is missing', () => {
    const dir = tmp('pers-');
    const initial = createStore(dir).readPersonality();
    expect(initial).toStartWith('# Personality\n');
    expect(initial).toContain('cheerful, curious adventurer');
    writeFileSync(join(dir, 'personality.md'), 'A grumpy dwarf.');
    expect(createStore(dir).readPersonality()).toBe('A grumpy dwarf.');
    expect(readFileSync(join(dir, 'personality.md'), 'utf8')).toBe('A grumpy dwarf.');
  });

  test('a diary line is dated, one line, capped, and the file keeps the last 200 lines', () => {
    let t = Date.parse('2026-11-27T09:05:00Z');
    const s = createStore(tmp('diary-'), () => new Date(t));
    expect(s.appendDiary('Chopped\nlogs   near the bank')).toBe('2026-11-27 09:05 Chopped logs near the bank');
    expect(() => s.appendDiary('  \n ')).toThrow(StoreError);
    expect(s.appendDiary('x'.repeat(500)).length).toBe(17 + 300);
    for (let i = 0; i < 250; i++) { t += 60_000; s.appendDiary(`entry ${i}`); }
    const tail = s.diaryTail(250);
    expect(tail.length).toBe(200);
    expect(tail.at(-1)).toEndWith('entry 249');
    expect(s.diaryTail(10).length).toBe(10);
    expect(s.diaryTail(0)).toEqual([]);
  }, 30_000); // 252 safe writes to the disk

  test('notes_search finds notes and diary lines with their file and line', () => {
    const s = createStore(tmp('ns-'), () => new Date('2026-11-27T10:00:00Z'));
    expect(s.searchNotes('fish')).toBe('No match.');
    s.writeNotes('# Places\nbank is east of the castle\nfishing spot at Draynor');
    s.appendDiary('Caught shrimp at Draynor');
    const out = s.searchNotes('draynor fishing');
    expect(out.split('\n')[0]).toBe('[notes.md:3] fishing spot at Draynor');
    expect(out).toContain('[diary.md:1] 2026-11-27 10:00 Caught shrimp at Draynor');
    expect(s.searchNotes('?')).toBe('Give some search words.');
  });
});

describe('wiki knowledge', () => {
  function fixture() {
    const root = tmp('wiki-');
    const base = join(root, 'vendor', 'rs-sdk');
    for (const d of ['wiki/items', 'wiki/shops', 'learnings']) mkdirSync(join(base, d), { recursive: true });
    writeFileSync(join(base, 'wiki/items/bronze-axe.md'), '# Bronze axe\n- Sold by: Bob\'s Brilliant Axes for 16 gp');
    writeFileSync(join(base, 'wiki/items/bronze-pickaxe.md'), '# Bronze pickaxe');
    writeFileSync(join(base, 'wiki/shops/bobs-brilliant-axes.md'), '# Bob\'s Brilliant Axes');
    writeFileSync(join(base, 'learnings/woodcutting.md'), '# Woodcutting\nuse an axe on a tree');
    return root;
  }

  test('a pack searches the wiki and the learnings, and shows the source path', () => {
    const pack = createKnowledgePack(fixture());
    expect(pack.wiki.size).toBe(3);
    const out = searchKnowledge(pack, 'who sells a bronze axe');
    expect(out.startsWith('[wiki/items/bronze-axe.md]\n# Bronze axe')).toBe(true);
    expect(out).toContain('[learnings/woodcutting.md]');
    expect(searchKnowledge(pack, 'zzz')).toBe('No match.');
  });

  test('the index reads only the pages that it returns', () => {
    const reads: string[] = [];
    const pages = Array.from({ length: 3000 }, (_, i) => ({ source: `wiki/items/thing-${i}.md`, file: `/w/thing-${i}.md` }));
    pages.push({ source: 'wiki/npcs/chicken.md', file: '/w/chicken.md' });
    // The fastest of 3 searches, each on a new index: the test files run in parallel, and one
    // stall of the scheduler is longer than the limit. A slow search is slow in all 3.
    let ms = Infinity;
    for (let i = 0; i < 2; i++) {
      const spare = createWikiIndex(pages, f => `page ${f}`);
      const s0 = performance.now();
      spare.search('where are chickens');
      ms = Math.min(ms, performance.now() - s0);
    }
    const idx = createWikiIndex(pages, f => { reads.push(f); return `page ${f}`; });
    const t0 = performance.now();
    const hits = idx.search('where are chickens');
    ms = Math.min(ms, performance.now() - t0);
    expect(hits.map(h => h.source)).toEqual(['wiki/npcs/chicken.md']);
    expect(reads).toEqual(['/w/chicken.md']);
    expect(idx.search('thing', 3).length).toBe(3);
    expect(reads.length).toBe(4);
    expect(ms).toBeLessThan(50);
  });

  const root = join(import.meta.dir, '..', '..');
  test.skipIf(!existsSync(join(root, 'vendor', 'rs-sdk', 'wiki', 'items')))('the real wiki: indexed, and a query is under 50 ms', async () => {
    const pack = createKnowledgePack(root);
    expect(pack.wiki.size).toBeGreaterThan(2000);
    // The fastest of 3 queries: the test files run in parallel, and one stall of the scheduler
    // is longer than the limit. A slow search is slow in all 3.
    let out = '';
    let ms = Infinity;
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      out = searchKnowledge(pack, 'bronze axe');
      ms = Math.min(ms, performance.now() - t0);
    }
    expect(out).toContain('[wiki/items/bronze-axe.md]');
    expect(out.length).toBeLessThan(5 * 1_600);
    expect(ms).toBeLessThan(50);
    await pack.bodyReady;
    expect(pack.wiki.search('shops in port sarim', 10).map(h => h.source)).toContain('wiki/shops/gerrants-fishy-business.md');
    expect(pack.wiki.search('where to buy a fishing net')[0]!.source).toMatch(/fishing-net\.md$/);
    // A skill-page heading ("## Axes") finds the page with the table of all the axes.
    expect(pack.wiki.search('which axe can I use')[0]!.source).toBe('wiki/skills/woodcutting.md');
    expect(pack.wiki.search('pickaxe')[0]!.source).toBe('wiki/skills/mining.md');
    expect(pack.wiki.search('bronze axe')[0]!.source).toBe('wiki/items/bronze-axe.md');
    expect(searchKnowledge(pack, 'which axe can I use')).toContain('[knowledge/woodcutting-axes.md]');
    const firstLearning = (q: string) => /^\[((?:learnings|knowledge)\/[^\]]+)\]$/m.exec(searchKnowledge(pack, q))?.[1];
    expect(firstLearning('where is runite ore')).toBe('knowledge/mining-and-smithing.md');
    expect(firstLearning('harralander herblore level')).toBe('knowledge/crafting-fletching-firemaking-herblore.md');
    expect(firstLearning('what defence for rune platebody')).toBe('knowledge/armour-rune.md');
    expect(firstLearning('walk to a far location')).toBe('learnings/walking.md');
    expect(firstLearning('how to open the bank')).toBe('learnings/banking.md');
    // The weapon tables made from the item configs.
    expect(firstLearning('whats the best melee weapon for stab')).toBe('knowledge/best-melee-weapon-stab.md');
    expect(firstLearning('best crush weapon')).toBe('knowledge/best-melee-weapon-crush.md');
    // The weapon lists by metal and by type.
    expect(firstLearning('list all the adamant weapons')).toBe('knowledge/weapons-adamant-melee.md');
    expect(firstLearning('best scimitar for attack 56')).toBe('knowledge/weapons-scimitar.md');
    expect(firstLearning('which bows can I use')).toBe('knowledge/weapons-bows-part1.md');
    expect(searchKnowledge(pack, 'what sword can you use at your current stats')).toContain('- Rune sword: Attack 40;');
    // The armour and food pages; "bodies" in a file name finds "body".
    expect(searchKnowledge(pack, 'what body armour can you wear at your current defence')).toContain('[knowledge/best-armour-bodies.md]');
    expect(firstLearning('list all the rune armour')).toBe('knowledge/armour-rune.md');
    expect(firstLearning('best helmet you can wear')).toBe('knowledge/best-armour-helmets.md');
    expect(firstLearning('what food heals the most')).toBe('knowledge/food-healing-part1.md');
    expect(searchKnowledge(pack, 'best slash weapon')).toContain('- Attack 40 to 59: Rune 2h sword (+69 slash, +70 strength, speed 7; needs Attack 40).');
    // The wield check from the server code is at the top of the item page.
    expect(searchKnowledge(pack, 'rune axe')).toContain('[wiki/items/rune-axe.md]\n# Rune axe\n\n> Server code: to wield or wear this item needs Attack 40.');

    // A-03: WikiIndex.search minScore filters weak noise while keeping valid queries ("lobster", "varrock"),
    // and searchKnowledge strictly caps combined results to `limit`.
    const lobsterHits = pack.wiki.search('lobster', 5, 7);
    expect(lobsterHits.length).toBeGreaterThan(0);
    expect(lobsterHits[0]!.source).toBe('wiki/items/lobster.md');
    const varrockHits = pack.wiki.search('varrock', 5, 7);
    expect(varrockHits.some(h => h.source.includes('varrock'))).toBe(true);
    // Body-only weak hits (score 4) are filtered when minScore = 7.
    expect(varrockHits.some(h => h.source === 'wiki/items/adamant-dagger.md')).toBe(false);
    // Strict limit cap on KnowledgePack (never returns 4 chunks on limit = 3).
    const capped = searchKnowledge(pack, 'bronze axe', 3, 1_500);
    const chunkHeaders = capped.match(/^\[[^\]]+\]$/gm) ?? [];
    expect(chunkHeaders.length).toBeLessThanOrEqual(3);
    const cappedWithMin = searchKnowledge(pack, 'which axe can I use', 3, 1_500, { minScore: 2.5 });
    const minHeaders = cappedWithMin.match(/^\[[^\]]+\]$/gm) ?? [];
    expect(minHeaders.length).toBeLessThanOrEqual(3);

    // A-09: server-verified knowledge pages are searchable.
    expect(searchKnowledge(pack, 'runecrafting air altar talisman')).toContain('[knowledge/runecrafting.md]');
    expect(searchKnowledge(pack, 'dark wizards dangerous zones')).toContain('[knowledge/dangerous-zones.md]');
    expect(searchKnowledge(pack, 'free to play quests quest points')).toContain('[knowledge/quests-f2p.md]');
  });

  test('learnings: whole words, rare words count more, repeats add less, the file name counts', () => {
    const chunks = [
      { source: 'learnings/banking.md', text: '## Depositing\nDeposit the ore. More ore, ore, ore, ore, ore, ore, ore before you store the ore.' },
      { source: 'knowledge/mining.md', text: '## Where the ores are\nRunite: only 5 rocks. No runite in Al Kharid.' },
      { source: 'learnings/walking.md', text: '## Long walks\nWalk in steps.' },
      { source: 'learnings/herbs.md', text: '## Farming\nThere is no Farming skill. Herbs cannot be farmed. A location.' },
    ];
    const first = (q: string) => /^\[([^\]]+)\]/.exec(searchKnowledge(chunks, q))![1];
    expect(first('where is runite ore')).toBe('knowledge/mining.md');
    expect(first('walk to a far location')).toBe('learnings/walking.md');
    // "ore" is not in "before", "more" or "store"; "far" is not in "farming".
    expect(searchKnowledge(chunks, 'far')).toBe('No match.');
  });

  test('a page in knowledge/ is a learning, with its path from the repository root', () => {
    const root = fixture();
    mkdirSync(join(root, 'knowledge'));
    writeFileSync(join(root, 'knowledge', 'axes.md'), '# Axes\nNo axe needs a Woodcutting level.');
    const out = searchKnowledge(createKnowledgePack(root), 'woodcutting level');
    expect(out).toContain('[knowledge/axes.md]\n# Axes\nNo axe needs a Woodcutting level.');
  });
});

describe('wiki skill headings', () => {
  const skill = ['# Woodcutting', '## Axes', '| Rune | 41 |', '## Trees', '### Wilderness Course (Level 52+)', '## Woodcutting Guild', '## Notes', '## Training Tips'].join('\n');

  test('heading topic words are indexed while generic headings and digits are ignored', async () => {
    const root = tmp('skill-head-');
    const base = join(root, 'vendor', 'rs-sdk');
    for (const d of ['wiki/items', 'wiki/skills']) mkdirSync(join(base, d), { recursive: true });
    writeFileSync(join(base, 'wiki/items/bronze-axe.md'), '# Bronze axe\n- Sold by: [Bob\'s Brilliant Axes](x.md)');
    writeFileSync(join(base, 'wiki/skills/woodcutting.md'), skill);
    const pack = createKnowledgePack(root);
    expect(await waitKnowledgeReady(pack)).toBe(1);
    expect(pack.wiki.search('axe').map(h => h.source)).toEqual(['wiki/skills/woodcutting.md', 'wiki/items/bronze-axe.md']);
    expect(pack.wiki.search('tree').map(h => h.source)).toEqual(['wiki/skills/woodcutting.md']);
    expect(pack.wiki.search('wilderness').map(h => h.source)).toEqual(['wiki/skills/woodcutting.md']);
    expect(pack.wiki.search('guild').map(h => h.source)).toEqual(['wiki/skills/woodcutting.md']);
    expect(pack.wiki.search('note')).toEqual([]);
    expect(pack.wiki.search('tip')).toEqual([]);
    expect(pack.wiki.search('52')).toEqual([]);
    expect(pack.wiki.search('bronze axe')[0]!.source).toBe('wiki/items/bronze-axe.md');
  });
});

describe('wiki body index', () => {
  const item = ['# Small fishing net', '', '## Sources', '', '- Sold by: [Gerrant\'s Fishy Business](../shops/gerrants-fishy-business.md) for 5 gp',
    '- Dropped by: [Giant rat](../npcs/giant-rat.md) (1/128)', '| **Value** | 5 gp |'].join('\n');
  const shop = ['# Gerrant\'s Fishy Business', '| **Owner** | [Gerrant](../npcs/gerrant.md) |', '| **Location** | Port Sarim |', '| **Coordinates** | (3013, 3225) |',
    '| [Small fishing net](../items/small-fishing-net.md) | 5 | 5 gp | 3 gp |'].join('\n');

  test('indexes sold-by, dropped-by, owner and location names (ignoring drops/value); title counts more', async () => {
    const root = tmp('body-idx-');
    const base = join(root, 'vendor', 'rs-sdk');
    for (const d of ['wiki/items', 'wiki/shops', 'wiki/npcs']) mkdirSync(join(base, d), { recursive: true });
    writeFileSync(join(base, 'wiki/items/small-fishing-net.md'), item);
    writeFileSync(join(base, 'wiki/shops/gerrants-fishy-business.md'), shop);
    writeFileSync(join(base, 'wiki/npcs/giant-rat.md'), '# Giant rat');
    writeFileSync(join(base, 'wiki/npcs/port-guard.md'), '# Port guard');
    writeFileSync(join(base, 'wiki/npcs/goblin.md'), '# Goblin\n## Drops\n| Bones | Always |');

    const pack = createKnowledgePack(root);
    // Before background body load settles, title-only matches work.
    expect(pack.wiki.search('items from giant rat').map(h => h.source)).toEqual(['wiki/npcs/giant-rat.md']);
    expect(await waitKnowledgeReady(pack)).toBe(2);
    expect(pack.wiki.bodyWords).toBeGreaterThan(0);
    expect(pack.wiki.search('items from giant rat').map(h => h.source)).toEqual(['wiki/npcs/giant-rat.md', 'wiki/items/small-fishing-net.md']);
    // "shop" picks the shops folder and is not a title word.
    expect(pack.wiki.search('shops in port sarim').map(h => h.source)[0]).toBe('wiki/shops/gerrants-fishy-business.md');
    expect(pack.wiki.search('gerrant').map(h => h.source)).toEqual(expect.arrayContaining(['wiki/shops/gerrants-fishy-business.md', 'wiki/items/small-fishing-net.md']));
    expect(pack.wiki.search('bones')).toEqual([]);
    expect(pack.wiki.search('value')).toEqual([]);
  });

  test('an empty or missing page does not stop body loading or search', async () => {
    const root = tmp('missing-page-');
    const base = join(root, 'vendor', 'rs-sdk');
    mkdirSync(join(base, 'wiki', 'items'), { recursive: true });
    writeFileSync(join(base, 'wiki/items/a.md'), '');
    writeFileSync(join(base, 'wiki/items/b.md'), '- Sold by: [Bob](x.md)');
    const pack = createKnowledgePack(root);
    expect(await waitKnowledgeReady(pack)).toBe(1);
    expect(pack.wiki.search('bob').map(h => h.source)).toEqual(['wiki/items/b.md']);

    const idx = createWikiIndex(
      [{ source: 'wiki/items/a.md', file: '/a', body: 'bob' }, { source: 'wiki/items/b.md', file: '/b', body: 'bob' }],
      f => { if (f === '/a') throw new Error('gone'); return f; },
    );
    expect(idx.search('bob').map(h => h.source)).toEqual(['wiki/items/b.md']);
  });

  test('atomic writes leave no temp files and slice truncations stay well-formed', () => {
    const dir = tmp('atomic-');
    const s = createStore(dir);
    s.saveScript('chop', `${'a'.repeat(199)}😀`, 'return 1;');
    s.markScriptRun('chop', true);
    s.writeNotes(`${'b'.repeat(299)}😀`);
    s.appendDiary(`${'c'.repeat(299)}😀`);
    expect(readdirSync(dir).some(f => f.includes('.tmp.'))).toBe(false);
    expect(readdirSync(join(dir, 'scripts')).some(f => f.includes('.tmp.'))).toBe(false);
    expect(formatScriptDescription(`${'d'.repeat(199)}😀`).isWellFormed()).toBe(true);
    expect(s.diaryTail(1)[0]!.isWellFormed()).toBe(true);
    expect(s.searchNotes('b').isWellFormed()).toBe(true);
    const kOut = searchKnowledge([{ source: 'learnings/a.md', text: `${'word '.repeat(500)}😀` }], 'word', 5, 1_500);
    expect(kOut.isWellFormed()).toBe(true);
  });

  test('deduplicates stemmed query terms in wiki index and knowledge search', () => {
    const pages = [
      { source: 'wiki/items/axe.md', file: '/axe.md' },
      { source: 'wiki/items/bronze-axe.md', file: '/bronze-axe.md', body: 'axe' },
    ];
    const idx = createWikiIndex(pages, f => f);
    // "axe axes" stems both to "axe"; exact title hit on axe.md still gets full exact bonus.
    expect(idx.search('axe axes')).toEqual(idx.search('axe'));
    expect(idx.search('axe axes').map(h => h.source)).toEqual(['wiki/items/axe.md', 'wiki/items/bronze-axe.md']);
    const chunks = [
      { source: 'learnings/a.md', text: 'Use an axe to chop.' },
      { source: 'learnings/b.md', text: 'Use an axe and a sword.' },
    ];
    expect(searchKnowledge(chunks, 'axe axes')).toBe(searchKnowledge(chunks, 'axe'));
  });

  test('searchNotes uses word boundaries + stemming and searchKnowledge selects matching ## sections on long wiki pages', async () => {
    const s = createStore(tmp('stem-'));
    s.writeNotes('before the store opens\nbring a bronze axe\ndeposit iron ore');
    // "ore" must not false-match "before" or "store"; "axes" must match "axe".
    const oreHits = s.searchNotes('ore');
    expect(oreHits).toContain('deposit iron ore');
    expect(oreHits).not.toContain('before');
    expect(oreHits).not.toContain('store');
    expect(s.searchNotes('axes')).toContain('bronze axe');

    const longPage = [
      '# Crafting',
      'Crafting turns raw materials into items.',
      '## Gems',
      'Cut gems.\n' + 'Gem row details here.\n'.repeat(80),
      '## Glassmaking',
      'Use molten glass with a glassblowing pipe to craft beer glasses and orbs.',
      '## Crafting Guild',
      'Requires level 40 Crafting and a brown apron.',
    ].join('\n');
    const craftRoot = tmp('craft-');
    const craftBase = join(craftRoot, 'vendor', 'rs-sdk');
    mkdirSync(join(craftBase, 'wiki', 'skills'), { recursive: true });
    writeFileSync(join(craftBase, 'wiki/skills/crafting.md'), longPage);
    const pack = createKnowledgePack(craftRoot);
    expect(await waitKnowledgeReady(pack, 500)).toBe(0);
    const out = searchKnowledge(pack, 'crafting guild', 3, 1_500);
    expect(out).toContain('# Crafting');
    expect(out).toContain('## Crafting Guild');
    expect(out).toContain('brown apron');
    expect(out).toContain('[... truncated ...]');
    expect(out.length).toBeLessThanOrEqual(1_600);

    // readKnowledgeSection reads a targeted section or full page cleanly.
    const sec = readKnowledgeSection(pack, 'wiki/skills/crafting.md', 'glassmaking');
    expect(sec).toContain('## Glassmaking');
    expect(sec).toContain('glassblowing pipe');
    expect(sec).not.toContain('brown apron');
  });
});
