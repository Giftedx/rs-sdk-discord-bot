import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createKnowledgePack, queryTerms, searchKnowledge } from './knowledge';

describe('knowledge ranking', () => {
  test('boosts verified repo knowledge/*.md pages clearly above vendor/rs-sdk/learnings/*.md', () => {
    const root = mkdtempSync(join(tmpdir(), 'know-boost-'));
    mkdirSync(join(root, 'knowledge'), { recursive: true });
    mkdirSync(join(root, 'vendor', 'rs-sdk', 'learnings'), { recursive: true });
    mkdirSync(join(root, 'vendor', 'rs-sdk', 'wiki'), { recursive: true });

    writeFileSync(
      join(root, 'vendor', 'rs-sdk', 'learnings', 'mining.md'),
      '# Mining\nMine copper ore and tin ore at Lumbridge swamp.',
    );
    writeFileSync(
      join(root, 'knowledge', 'mining-guide.md'),
      '# Mining\nMine copper ore and tin ore at SE Varrock.',
    );

    const pack = createKnowledgePack(root);
    const res = searchKnowledge(pack, 'mine copper ore tin', 2);
    const sources = [...res.matchAll(/^\[([^\]]+)\]$/gm)].map(m => m[1]);
    expect(sources[0]).toBe('knowledge/mining-guide.md');
    expect(sources[1]).toBe('learnings/mining.md');
  });

  test('does not prepend 3 wiki hits ahead of higher-scoring knowledge/*.md pages', () => {
    const root = mkdtempSync(join(tmpdir(), 'know-wiki-order-'));
    mkdirSync(join(root, 'knowledge'), { recursive: true });
    mkdirSync(join(root, 'vendor', 'rs-sdk', 'learnings'), { recursive: true });
    mkdirSync(join(root, 'vendor', 'rs-sdk', 'wiki', 'items'), { recursive: true });

    writeFileSync(
      join(root, 'knowledge', 'woodcutting-axes.md'),
      '# Woodcutting axes\nBronze axe, iron axe, steel axe, mithril axe, adamant axe, rune axe. No woodcutting level needed for axes.',
    );
    writeFileSync(join(root, 'vendor', 'rs-sdk', 'wiki', 'items', 'iron-axe.md'), '# Iron axe\nA basic axe.');
    writeFileSync(join(root, 'vendor', 'rs-sdk', 'wiki', 'items', 'steel-axe.md'), '# Steel axe\nA steel axe.');
    writeFileSync(join(root, 'vendor', 'rs-sdk', 'wiki', 'items', 'mithril-axe.md'), '# Mithril axe\nA mithril axe.');

    const pack = createKnowledgePack(root);
    const res = searchKnowledge(pack, 'which woodcutting axe level can I use', 3);
    const sources = [...res.matchAll(/^\[([^\]]+)\]$/gm)].map(m => m[1]);
    expect(sources.length).toBeLessThanOrEqual(3);
    expect(sources[0]).toBe('knowledge/woodcutting-axes.md');
  });

  test('strips conversational filler words from queryTerms', () => {
    expect(queryTerms('slayer just came out')).toEqual(['slayer']);
    expect(queryTerms('tell me about slayer')).toEqual(['slayer']);
  });

  test('ranks knowledge/slayer.md first for conversational and direct Slayer questions', async () => {
    const root = resolve(import.meta.dir, '..', '..');
    const pack = createKnowledgePack(root);
    await pack.bodyReady;

    const firstSource = (res: string) => /^\[([^\]]+)\]$/m.exec(res)?.[1];

    const released = searchKnowledge(pack, 'slayer just came out', 5, 1_500, { minScore: 2.5 });
    expect(firstSource(released)).toBe('knowledge/slayer.md');
    expect(released).toContain('Turael');
    expect(released).not.toContain('knowledge/fishing-and-cooking.md');

    for (const q of ['tell me about slayer', 'slayer masters']) {
      const res = searchKnowledge(pack, q, 5, 1_500, { minScore: 2.5 });
      expect(firstSource(res)).toBe('knowledge/slayer.md');
    }

    const banshee = searchKnowledge(pack, 'what do i need for banshees', 5, 1_500, { minScore: 2.5 });
    expect(banshee).toContain('[knowledge/slayer.md]');
    expect(banshee).toContain('Earmuffs');
    const slayerChunks = released.split('\n\n---\n\n').filter(s => s.startsWith('[knowledge/slayer.md]'));
    expect(slayerChunks.length).toBe(4);
    for (const chunk of slayerChunks) expect(chunk).not.toContain('[... truncated ...]');
  });

  test('indexes wiki/quests bodies so Biohazard is not dropped behind item and NPC pages', async () => {
    const root = resolve(import.meta.dir, '..', '..');
    const pack = createKnowledgePack(root);
    await pack.bodyReady;

    const res1 = searchKnowledge(pack, 'Biohazard Hops DeVinci Chancy vial', 5, 1_500);
    expect(res1).toContain('[wiki/quests/biohazard.md]');

    const res2 = searchKnowledge(pack, 'Biohazard Dancing Donkey Inn vials Guidor', 5, 1_500);
    expect(res2).toContain('[wiki/quests/biohazard.md]');

    expect(pack.wiki.search('bronze axe', 1)[0]?.source).toBe('wiki/items/bronze-axe.md');
    const axe = searchKnowledge(pack, 'bronze axe', 5, 1_500);
    expect(axe).toContain('[wiki/items/bronze-axe.md]');

    expect(pack.wiki.search('vial', 1)[0]?.source).toBe('wiki/items/vial.md');
    const vial = searchKnowledge(pack, 'vial', 5, 1_500);
    expect(/^\[([^\]]+)\]$/m.exec(vial)?.[1]).toBe('wiki/items/vial.md');
  });

  test('the wiki page of a quest is found by its name, alone or in a request', async () => {
    const pack = createKnowledgePack(resolve(import.meta.dir, '..', '..'));
    await pack.bodyReady;
    for (const [name, page] of [
      ['Waterfall Quest', 'waterfall-quest'], ["Heroes' Quest", 'heros-quest'], ['Lost City', 'lost-city'], ['Dragon Slayer', 'dragon-slayer'], ['Shield of Arrav', 'shield-of-arrav'],
    ]) {
      for (const query of [name!, `how do I start ${name}`, `complete ${name}`]) {
        expect({ query, found: searchKnowledge(pack, query, 3).includes(`[wiki/quests/${page}.md]`) }).toEqual({ query, found: true });
      }
    }
  });
});
