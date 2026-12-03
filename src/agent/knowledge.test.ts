import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKnowledgePack, searchKnowledge } from './knowledge';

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
});
