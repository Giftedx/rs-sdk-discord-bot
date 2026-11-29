import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadKnowledge, searchKnowledge } from './knowledge';
import { createStore, formatScriptDescription, StoreError } from './store';
import { costUsd, createSpendTracker } from './spend';
import { redactNames, sanitizeForDiscord } from '../shared/sanitize';

describe('store', () => {
  test('a good run marks a script known good; a failure, a new save or a delete clears it', () => {
    let t = Date.UTC(2026, 0, 2, 3, 4);
    const s = createStore(mkdtempSync(join(tmpdir(), 'store-')), () => new Date(t));
    s.saveScript('fish', 'Fish', 'return 1;');
    expect(s.listScripts()).toEqual([{ name: 'fish', description: 'Fish' }]);
    s.markScriptRun('fish', true);
    expect(s.listScripts()).toEqual([{ name: 'fish', description: 'Fish', knownGoodAt: t }]);
    s.markScriptRun('fish', false);
    expect(s.listScripts()[0]!.knownGoodAt).toBeUndefined();
    s.markScriptRun('fish', true);
    s.saveScript('fish', 'Fish', 'return 2;');
    expect(s.listScripts()[0]!.knownGoodAt).toBeUndefined();
    s.markScriptRun('fish', true);
    s.deleteScript('fish');
    s.saveScript('fish', 'Fish', 'return 3;');
    expect(s.listScripts()[0]!.knownGoodAt).toBeUndefined();
    // No script: no mark file.
    s.markScriptRun('nope', true);
    expect(s.listScripts().map(x => x.name)).toEqual(['fish']);
  });

  test('saves, lists, reads and deletes a script', () => {
    const s = createStore(mkdtempSync(join(tmpdir(), 'store-')));
    s.saveScript('chop-trees', 'Chop trees\nnear Lumbridge', 'await bot.chopTree();');
    expect(s.listScripts()).toEqual([{ name: 'chop-trees', description: 'Chop trees near Lumbridge' }]);
    expect(s.readScript('chop-trees')).toContain('await bot.chopTree();');
    s.deleteScript('chop-trees');
    expect(s.listScripts()).toEqual([]);
  });

  test('refuses a name with a path in it', () => {
    const s = createStore(mkdtempSync(join(tmpdir(), 'store-')));
    expect(() => s.saveScript('../x', '', '')).toThrow(StoreError);
  });

  test('listScripts ignores .ts files whose name does not match SCRIPT_NAME', () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-'));
    const s = createStore(dir);
    s.saveScript('fish', 'Fish', 'return 1;');
    writeFileSync(join(dir, 'scripts', 'Bad Name.ts'), '// stray file\n');
    writeFileSync(join(dir, 'scripts', '.hidden.ts'), '// hidden file\n');
    expect(s.listScripts()).toEqual([{ name: 'fish', description: 'Fish' }]);
  });

  test('notes backup, accidental-wipe guard, and restorePrevNotes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-notes-'));
    const s = createStore(dir);
    expect(s.readNotes()).toBe('');
    s.writeNotes('bank is east of the castle and south of the square');
    expect(s.readNotes()).toBe('bank is east of the castle and south of the square');
    expect(() => s.writeNotes('')).toThrow(StoreError);
    expect(() => s.writeNotes('tiny')).toThrow(StoreError);
    expect(s.readNotes()).toBe('bank is east of the castle and south of the square');

    // Intentional shrink works with allowShrink and saves 1-deep notes.md.prev backup.
    s.writeNotes('new short note', { allowShrink: true });
    expect(s.readNotes()).toBe('new short note');
    expect(readFileSync(join(dir, 'notes.md.prev'), 'utf8')).toBe('bank is east of the castle and south of the square');
    expect(s.restorePrevNotes()).toBe('bank is east of the castle and south of the square');
    expect(s.readNotes()).toBe('bank is east of the castle and south of the square');
  });

  test('markScriptRun(true) saves <name>.good.ts and restoreGoodScript recovers after broken edits', () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-good-'));
    const s = createStore(dir);
    s.saveScript('chop', 'Chop', 'return 1;');
    s.markScriptRun('chop', true);
    expect(existsSync(join(dir, 'scripts', 'chop.good.ts'))).toBe(true);
    // Overwrite with broken logic and clear known-good mark; listScripts ignores .good.ts.
    s.saveScript('chop', 'Chop v2', 'return 2;');
    s.markScriptRun('chop', false);
    expect(s.listScripts()).toEqual([{ name: 'chop', description: 'Chop v2' }]);
    expect(s.restoreGoodScript('chop')).toBe('// Chop\nreturn 1;');
    expect(s.readScript('chop')).toBe('// Chop\nreturn 1;');
    s.deleteScript('chop');
    expect(existsSync(join(dir, 'scripts', 'chop.good.ts'))).toBe(false);
    expect(() => s.restoreGoodScript('chop')).toThrow(StoreError);
  });

  test('saveScript validates TS syntax and preflight rules, strips U+2028/U+2029 in descriptions, and waitReady awaits bodyReady', async () => {
    let resolveReady!: (n: number) => void;
    const bodyReady = new Promise<number>(r => { resolveReady = r; });
    const s = createStore(mkdtempSync(join(tmpdir(), 'store-')), () => new Date(), { bodyReady });

    expect(() => s.saveScript('bad-syntax', 'Broken', 'return 1; }')).toThrow(StoreError);
    expect(() => s.saveScript('bad-trade', 'PvP', 'await bot.tradeWith("x");')).toThrow(StoreError);

    expect(formatScriptDescription('line1\u2028line2\u2029line3\r\nline4')).toBe('line1 line2 line3 line4');
    const pf = s.saveScript('sep-desc', 'Safe\u2028await bot.tradeWith("x");\u2029end', 'bot.chopTree();');
    expect(pf.warnings.some(w => w.includes('bot.chopTree'))).toBe(true);
    const saved = s.readScript('sep-desc');
    expect(saved).not.toContain('\u2028');
    expect(saved).not.toContain('\u2029');
    expect(saved.split('\n')[0]).toBe('// Safe await bot.tradeWith("x"); end');

    expect(await s.waitReady(10)).toBe(0);
    resolveReady(42);
    expect(await s.waitReady(500)).toBe(42);
  });

  test('knowledge search finds the best section', () => {
    const dir = mkdtempSync(join(tmpdir(), 'know-'));
    const f = join(dir, 'fishing.md');
    writeFileSync(f, '# Fishing\nshrimp at draynor\n## Cooking\nrange in lumbridge\n');
    const chunks = loadKnowledge([f]);
    expect(chunks.length).toBe(2);
    expect(searchKnowledge(chunks, 'shrimp')).toContain('draynor');
    expect(searchKnowledge(chunks, 'zzz')).toBe('No match.');
  });
});

describe('spend', () => {
  test('cost and cap', () => {
    expect(costUsd('claude-opus-5-5', { input_tokens: 1_000_000, output_tokens: 0 })).toBeCloseTo(4);
    const file = join(mkdtempSync(join(tmpdir(), 'spend-')), 'spend.json');
    const t = createSpendTracker(file, 1, () => new Date('2026-11-27T00:00:00Z'));
    t.add('claude-opus-5-5', { input_tokens: 0, output_tokens: 60_000 });
    expect(t.overCap()).toBe(true);
    const next = createSpendTracker(file, 1, () => new Date('2026-12-01T00:00:00Z'));
    expect(next.spentUsd()).toBe(0);
  });
});

describe('sanitizeForDiscord', () => {
  test('removes secrets and mentions and caps the length', () => {
    const out = sanitizeForDiscord('hi @everyone <@123> tok-secret', ['tok-secret']);
    expect(out).not.toContain('@everyone');
    expect(out).not.toContain('<@123>');
    expect(out).toContain('<secret>');
    expect(sanitizeForDiscord('x'.repeat(5000), []).length).toBeLessThanOrEqual(2000);
  });
  test('hides a secret in any letter case, with regex characters in it', () => {
    expect(sanitizeForDiscord('Hero42 and HERO42 and hErO42', ['hero42'])).toBe('<secret> and <secret> and <secret>');
    expect(sanitizeForDiscord('pw a.b$c+ end, aXb$c+ stays', ['a.b$c+'])).toBe('pw <secret> end, aXb$c+ stays');
  });
});

describe('redactNames', () => {
  test('replaces the account name in any letter case, as a whole word', () => {
    expect(redactNames('my character Hero42 is near HERO42.', ['hero42'], 'X')).toBe('my character X is near X.');
    expect(redactNames('hero423 stays', ['hero42'], 'X')).toBe('hero423 stays');
    expect(redactNames('ab', ['ab'], 'X')).toBe('ab');
  });
});
