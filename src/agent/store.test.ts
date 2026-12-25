import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadKnowledge, searchKnowledge, waitKnowledgeReady } from './knowledge';
import { createStore, formatScriptDescription, StoreError } from './store';

describe('store', () => {
  test('a good run marks a script known good; a failure, a new save or a delete clears it', () => {
    let t = Date.UTC(2026, 0, 2, 3, 4);
    const s = createStore(mkdtempSync(join(tmpdir(), 'store-')), () => new Date(t));
    s.saveScript('fish', 'Fish', 'return 1;');
    expect(s.listScripts()).toEqual([{
      name: 'fish', description: 'Fish', lines: 2, hasGoodBackup: false, version: 1, lastChange: 'first version', updatedAt: t,
    }]);
    s.markScriptRun('fish', true);
    expect(s.listScripts()).toEqual([{
      name: 'fish', description: 'Fish', knownGoodAt: t, lines: 2, hasGoodBackup: true, version: 1, knownGoodVersion: 1,
      lastOutcome: 'ok', lastChange: 'first version', lastRunAt: t, updatedAt: t, runs: 1, oks: 1,
    }]);
    s.markScriptRun('fish', false, 'no shrimp spot');
    expect(s.listScripts()[0]!.knownGoodAt).toBeUndefined();
    expect(s.listScripts()[0]!.lastError).toBe('no shrimp spot');
    s.markScriptRun('fish', true);
    expect(s.listScripts()[0]!.lastError).toBeUndefined();
    s.saveScript('fish', 'Fish', 'return 2;');
    expect(s.listScripts()[0]!.knownGoodAt).toBeUndefined();
    s.markScriptRun('fish', true);
    expect(() => s.archiveScript('fishes', 'old')).toThrow('no script named fishes');
    s.archiveScript('fish', 'old');
    s.saveScript('fish', 'Fish', 'return 3;');
    expect(s.listScripts()[0]!.knownGoodAt).toBeUndefined();
    // No script: no mark file.
    s.markScriptRun('nope', true);
    expect(s.listScripts().map(x => x.name)).toEqual(['fish']);
  });

  test('saves, lists, reads and archives a script', () => {
    const s = createStore(mkdtempSync(join(tmpdir(), 'store-')));
    s.saveScript('chop-trees', 'Chop trees\nnear Lumbridge', 'await bot.chopTree();');
    expect(s.listScripts()).toMatchObject([{ name: 'chop-trees', description: 'Chop trees near Lumbridge', lines: 2, hasGoodBackup: false, version: 1 }]);
    expect(s.readScript('chop-trees')).toContain('await bot.chopTree();');
    s.archiveScript('chop-trees', 'old');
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
    expect(s.listScripts().map(x => x.name)).toEqual(['fish']);
  });

  test('notes backup and accidental-wipe guard', () => {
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
  });

  test('the task notes are free to replace or clear, have no guard, and leave the facts and their peak alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-task-'));
    const s = createStore(dir);
    s.writeNotes('f'.repeat(2000));
    expect(s.readTask()).toBe('');
    s.writeTask('1. Talk to Father Aereck.\n2. Get the amulet from Father Urhney.\n'.repeat(20));
    s.writeTask('3. Find the skull.');
    expect(s.readTask()).toBe('3. Find the skull.');
    s.writeTask('   ');
    expect(s.readTask()).toBe('');
    expect(existsSync(join(dir, 'task.md'))).toBe(false);
    expect(() => s.writeTask('t'.repeat(4_001))).toThrow('4000 characters');
    s.writeTask('t'.repeat(4_000));
    expect(s.readTask()).toHaveLength(4_000);
    expect(s.readNotes()).toBe('f'.repeat(2000));
    expect(readFileSync(join(dir, 'notes.md.peak'), 'utf8')).toBe('2000');
    expect(() => s.writeNotes('g'.repeat(900))).toThrow(StoreError);
  });

  test('notes_search searches the facts, the task notes and the diary', () => {
    const s = createStore(mkdtempSync(join(tmpdir(), 'store-task-search-')), () => new Date('2026-12-06T10:00:00Z'));
    s.writeNotes('# Places\nSharks: harpoon at Catherby (2837, 3431)');
    s.writeTask('Restless Ghost: get the skull from the Wizard Tower basement');
    s.appendDiary('Caught 20 sharks at Catherby');
    const out = s.searchNotes('skull');
    expect(out).toBe('[task.md:1] Restless Ghost: get the skull from the Wizard Tower basement');
    expect(s.searchNotes('catherby')).toContain('[notes.md:2]');
  });

  test('notes cannot wear down below half of their largest size over many small writes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-notes-peak-'));
    const s = createStore(dir);
    s.writeNotes('a'.repeat(2000));
    s.writeNotes('b'.repeat(1400));
    // 900 is more than 20% of the last write (1400), but less than half of the largest (2000).
    expect(() => s.writeNotes('c'.repeat(900))).toThrow('half of their largest size (2000 chars)');
    expect(s.readNotes()).toBe('b'.repeat(1400));
    // The largest size is kept on disk: a new store sees it.
    expect(() => createStore(dir).writeNotes('c'.repeat(900))).toThrow(StoreError);
  });

  test('a confirmed shrink of the notes resets their largest size', () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-notes-reset-'));
    const s = createStore(dir);
    s.writeNotes('a'.repeat(4000));
    s.writeNotes('b'.repeat(2000), { allowShrink: true });
    s.writeNotes('c'.repeat(1200));
    expect(s.readNotes()).toBe('c'.repeat(1200));
    expect(() => s.writeNotes('d'.repeat(900))).toThrow(StoreError);
  });

  test('small notes keep the old rule: a cut to 20% of the last write', () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-notes-small-'));
    const s = createStore(dir);
    s.writeNotes('a'.repeat(120));
    s.writeNotes('b'.repeat(50));
    expect(s.readNotes()).toBe('b'.repeat(50));
    expect(() => s.writeNotes('c'.repeat(9))).toThrow(StoreError);
  });

  test('medium notes (>= 200 chars) are protected by the peak guard against wearing down', () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-notes-medium-'));
    const s = createStore(dir);
    s.writeNotes('a'.repeat(529));
    expect(() => s.writeNotes('b'.repeat(211))).toThrow('half of their largest size (529 chars)');
    expect(s.readNotes()).toBe('a'.repeat(529));
  });

  test('a confirmed shrink keeps the old notes in a dated archive, the newest 20 only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-notes-archive-'));
    let t = Date.UTC(2026, 11, 6, 8, 0, 0);
    const s = createStore(dir, () => new Date(t));
    s.writeNotes('a'.repeat(2000));
    s.writeNotes('short', { allowShrink: true });
    expect(readFileSync(join(dir, 'notes-archive', 'notes-20261206T080000Z.md'), 'utf8')).toBe('a'.repeat(2000));
    for (let i = 0; i < 25; i++) {
      t += 1000;
      s.writeNotes(`note ${i}`, { allowShrink: true });
    }
    expect(readdirSync(join(dir, 'notes-archive'))).toHaveLength(20);
  });

  test('markScriptRun(true) pins the known-good version; archiveScript takes every version away', () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-good-'));
    const s = createStore(dir);
    s.saveScript('chop', 'Chop', 'return 1;');
    s.markScriptRun('chop', true);
    // No single overwritten slot any more.
    expect(existsSync(join(dir, 'scripts', 'chop.good.ts'))).toBe(false);
    // Overwrite with broken logic and clear known-good mark; listScripts ignores version files.
    s.saveScript('chop', 'Chop v2', 'return 2;');
    s.markScriptRun('chop', false);
    expect(s.listScripts()).toMatchObject([{ name: 'chop', description: 'Chop v2', lines: 2, hasGoodBackup: true, version: 2, knownGoodVersion: 1 }]);
    expect(readFileSync(join(dir, 'scripts', 'chop.v1.ts'), 'utf8')).toBe('// Chop\nreturn 1;');
    s.archiveScript('chop', 'old');
    expect(existsSync(join(dir, 'scripts', 'chop.v1.ts'))).toBe(false);
    expect(existsSync(join(dir, 'scripts', 'chop.json'))).toBe(false);
  });

  test('saveScript validates TS syntax and preflight rules, strips U+2028/U+2029 in descriptions, and waitKnowledgeReady awaits bodyReady', async () => {
    let resolveReady!: (n: number) => void;
    const bodyReady = new Promise<number>(r => { resolveReady = r; });
    const s = createStore(mkdtempSync(join(tmpdir(), 'store-')));

    expect(() => s.saveScript('bad-syntax', 'Broken', 'return 1; }')).toThrow(StoreError);
    expect(() => s.saveScript('bad-trade', 'PvP', 'await bot.tradeWith("x");')).toThrow(StoreError);

    expect(formatScriptDescription('line1\u2028line2\u2029line3\r\nline4')).toBe('line1 line2 line3 line4');
    const pf = s.saveScript('sep-desc', 'Safe\u2028await bot.tradeWith("x");\u2029end', 'bot.chopTree();');
    expect(pf.warnings.some(w => w.includes('bot.chopTree'))).toBe(true);
    const saved = s.readScript('sep-desc');
    expect(saved).not.toContain('\u2028');
    expect(saved).not.toContain('\u2029');
    expect(saved.split('\n')[0]).toBe('// Safe await bot.tradeWith("x"); end');

    const pack = { learnings: [], wiki: {} as never, bodyReady };
    expect(await waitKnowledgeReady(pack, 10)).toBe(0);
    resolveReady(42);
    expect(await waitKnowledgeReady(pack, 500)).toBe(42);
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

  test('saveScript strips leading // comment line to prevent header stacking and supports metadata', () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-meta-'));
    let t = 1_000_000;
    const s = createStore(dir, () => new Date(t));
    s.saveScript('mine', 'Old desc', '// Old desc\nconst a = 1;\nreturn a;', {
      category: 'mining',
      tags: ['ore', 'copper', 'ore'],
      argsDoc: '{ ore?: string }',
      origin: 'ai',
    });
    expect(s.readScript('mine')).toBe('// Old desc\nconst a = 1;\nreturn a;');
    s.saveScript('mine', 'New desc', '// Old desc\nconst a = 2;\nreturn a;');
    expect(s.readScript('mine')).toBe('// New desc\nconst a = 2;\nreturn a;');

    const [listed] = s.listScripts();
    expect(listed).toMatchObject({
      name: 'mine',
      description: 'New desc',
      category: 'mining',
      tags: ['ore', 'copper'],
      argsDoc: '{ ore?: string }',
      origin: 'ai',
      lines: 3,
      hasGoodBackup: false,
      version: 2,
    });
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, 'scripts', 'mine.json')).mode & 0o777).toBe(0o600);
    }
  });

  test('markScriptRun merges into existing <name>.json and stays compatible with legacy { knownGoodAt }', () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-merge-'));
    let t = 2_000_000;
    const s = createStore(dir, () => new Date(t));
    s.saveScript('chop', 'Chop logs', 'return 1;', { category: 'woodcutting', tags: ['logs'], origin: 'seed' });
    s.markScriptRun('chop', true);
    t += 5_000;
    s.markScriptRun('chop', false, 'Error:  no axe   found\n── State ──');
    const [afterFail] = s.listScripts();
    expect(afterFail).toMatchObject({
      name: 'chop',
      category: 'woodcutting',
      tags: ['logs'],
      origin: 'seed',
      lastError: 'Error: no axe found ── State ──',
      hasGoodBackup: true,
    });
    expect(afterFail!.knownGoodAt).toBeUndefined();

    // Legacy sidecar with only { knownGoodAt } still reads cleanly.
    writeFileSync(join(dir, 'scripts', 'chop.json'), JSON.stringify({ knownGoodAt: 12345 }));
    expect(s.listScripts()[0]!.knownGoodAt).toBe(12345);
  });

  test('editScript performs unique search-and-replace, validates, preserves .good.ts, and restoreScript restores backups', () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-edit-'));
    let t = 3_000_000;
    const s = createStore(dir, () => new Date(t));
    s.saveScript('cook', 'Cook fish', 'const x = 1;\nconst y = 1;\nreturn x + y;', { category: 'cooking', origin: 'seed' });
    s.markScriptRun('cook', true);

    // Rejects 0 or >1 matches cleanly.
    expect(() => s.editScript('cook', 'missing_snippet', 'z')).toThrow(/not found/);
    expect(() => s.editScript('cook', '= 1;', '= 2;')).toThrow(/matched 2 times/);

    // Rejects invalid TS or extraCheck errors without modifying disk or .good.ts.
    expect(() => s.editScript('cook', 'const x = 1;', 'const x = ;')).toThrow(StoreError);
    expect(() => s.editScript('cook', 'const x = 1;', 'const x = 2;', undefined, () => ({ errors: ['bad rev289 name'] }))).toThrow(/bad rev289 name/);
    expect(s.readScript('cook')).toContain('const x = 1;');

    // Successful edit keeps the known-good version, clears knownGoodAt, sets updatedAt, updates origin seed -> ai, keeps extraCheck warnings.
    t += 10_000;
    const pf = s.editScript('cook', 'const x = 1;', 'const x = 42;', { tags: ['shrimps'] }, () => ['warn: check name'], 'answer');
    expect(pf.warnings).toContain('warn: check name');
    expect(pf.version).toBe(2);
    expect(s.readScript('cook')).toContain('const x = 42;');
    expect(readFileSync(join(dir, 'scripts', 'cook.v1.ts'), 'utf8')).toContain('const x = 1;');
    expect(s.listScripts()[0]).toMatchObject({ version: 2, knownGoodVersion: 1, lastChange: 'answer' });
    expect(s.listScripts()[0]!.knownGoodAt).toBeUndefined();
    expect(s.listScripts()[0]!.origin).toBe('ai');
    expect(s.listScripts()[0]!.tags).toEqual(['shrimps']);

    // Restore from last_good.
    s.restoreScript('cook', 'last_good');
    expect(s.readScript('cook')).toContain('const x = 1;');

    // Restore from seed.
    s.restoreScript('cook', 'seed', '// Cook fish seed\nreturn 99;');
    expect(s.readScript('cook')).toBe('// Cook fish seed\nreturn 99;');
    expect(s.listScripts()[0]!.origin).toBe('seed');
  });

  test('listScripts filters by category, tag, and query', () => {
    const s = createStore(mkdtempSync(join(tmpdir(), 'store-filter-')));
    s.saveScript('chop-oaks', 'Chop oak trees', 'return 1;', { category: 'woodcutting', tags: ['oak', 'logs'] });
    s.saveScript('mine-tin', 'Mine tin ore', 'return 2;', { category: 'mining', tags: ['ore', 'tin'] });
    expect(s.listScripts({ category: 'WOODCUTTING' }).map(x => x.name)).toEqual(['chop-oaks']);
    expect(s.listScripts({ tag: 'TIN' }).map(x => x.name)).toEqual(['mine-tin']);
    expect(s.listScripts({ query: 'oak' }).map(x => x.name)).toEqual(['chop-oaks']);
    expect(s.listScripts({ query: 'missing' })).toEqual([]);
  });

  test('appendDiary strips accidental leading YYYY-MM-DD( HH:MM)? prefix to prevent double-stamping', () => {
    const s = createStore(mkdtempSync(join(tmpdir(), 'store-diary-')), () => new Date('2026-12-03T08:00:00Z'));
    expect(s.appendDiary('2026-12-03 07:45 Chopped oak logs')).toBe('2026-12-03 08:00 Chopped oak logs');
    expect(s.appendDiary('2026-12-01: Caught shrimps')).toBe('2026-12-03 08:00 Caught shrimps');
    expect(s.appendDiary('2026-12-01 - Mined copper')).toBe('2026-12-03 08:00 Mined copper');
  });

  test('M5: preserves origin on unchanged save, clears metadata with empty values, deduplicates notes archive, and exposes readScriptMeta', () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-m5-'));
    const fixedNow = new Date('2026-12-03T08:00:00Z');
    const s = createStore(dir, () => fixedNow);
    s.saveScript('walk', 'Walk', 'return 1;', { origin: 'seed', category: 'travel', tags: ['safe'], argsDoc: '{ x, z }' });
    expect(s.readScriptMeta('walk')).toMatchObject({ origin: 'seed', category: 'travel', tags: ['safe'], argsDoc: '{ x, z }' });
    // Re-saving identical source keeps origin=seed and allows clearing category/tags/argsDoc.
    s.saveScript('walk', 'Walk', 'return 1;', { category: '', tags: [], argsDoc: '' });
    const meta = s.readScriptMeta('walk');
    expect(meta.origin).toBe('seed');
    expect(meta.category).toBeUndefined();
    expect(meta.tags).toBeUndefined();
    expect(meta.argsDoc).toBeUndefined();
    expect(() => s.readScriptMeta('missing')).toThrow(StoreError);

    // Two allowShrink writes at the exact same timestamp both stay in notes-archive with -2 suffix.
    s.writeNotes('a'.repeat(300));
    s.writeNotes('b'.repeat(300), { allowShrink: true });
    s.writeNotes('c'.repeat(50), { allowShrink: true });
    const archives = require('node:fs').readdirSync(join(dir, 'notes-archive')).sort();
    expect(archives).toEqual(['notes-20261203T080000Z-2.md', 'notes-20261203T080000Z.md']);
  });
});
