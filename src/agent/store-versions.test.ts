import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore, MAX_SCRIPT_VERSIONS, StoreError } from './store';

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const versionFiles = (dir: string, name: string) =>
  readdirSync(join(dir, 'scripts')).filter(f => f.startsWith(`${name}.v`)).sort();

describe('script versions', () => {
  test('each change keeps the old source as <name>.v<N>.ts with a changelog note; only the newest versions stay', () => {
    const dir = tmp('ver-');
    let t = 1_000;
    const s = createStore(dir, () => new Date(t));
    expect(s.saveScript('fish', 'Fish', 'return 1;').version).toBe(1);
    for (let i = 2; i <= 9; i++) {
      t += 1_000;
      const res = s.saveScript('fish', 'Fish', `return ${i};`, undefined, { changeNote: `try ${i}` });
      expect(res.version).toBe(i);
    }
    // Versions 1..8 were older sources; only the newest MAX_SCRIPT_VERSIONS remain.
    expect(versionFiles(dir, 'fish')).toEqual(['fish.v4.ts', 'fish.v5.ts', 'fish.v6.ts', 'fish.v7.ts', 'fish.v8.ts']);
    expect(MAX_SCRIPT_VERSIONS).toBe(5);
    expect(readFileSync(join(dir, 'scripts', 'fish.v8.ts'), 'utf8')).toBe('// Fish\nreturn 8;');
    expect(s.listScripts()[0]).toMatchObject({ version: 9, lastChange: 'try 9' });
    expect(s.listVersions('fish').map(v => v.v)).toEqual([9, 8, 7, 6, 5, 4]);
    expect(s.listVersions('fish')[1]).toMatchObject({ v: 8, current: false, note: 'try 8' });
  });

  test('the known-good version is pinned: it survives pruning, and restore last_good brings it back as a new version', () => {
    const dir = tmp('ver-good-');
    const s = createStore(dir);
    s.saveScript('chop', 'Chop', 'return "good";');
    s.markScriptRun('chop', 'ok');
    for (let i = 2; i <= 8; i++) s.saveScript('chop', 'Chop', `return ${i};`);
    s.markScriptRun('chop', 'fail', 'Error: no axe');
    expect(versionFiles(dir, 'chop')).toContain('chop.v1.ts');
    expect(s.listScripts()[0]).toMatchObject({ version: 8, knownGoodVersion: 1, hasGoodBackup: true, lastOutcome: 'fail' });

    const res = s.restoreScript('chop', 'last_good');
    expect(res.version).toBe(9);
    expect(s.readScript('chop')).toBe('// Chop\nreturn "good";');
    // The restored code takes the pin, so the old v1 file can go once it is out of the newest five.
    expect(s.listScripts()[0]).toMatchObject({ knownGoodVersion: 9, lastChange: 'restored from v1' });
    expect(versionFiles(dir, 'chop')).not.toContain('chop.v1.ts');
  });

  test('restore version N restores that source; a missing version names the kept versions', () => {
    const s = createStore(tmp('ver-restore-'));
    s.saveScript('mine', 'Mine', 'return 1;');
    s.saveScript('mine', 'Mine', 'return 2;');
    s.saveScript('mine', 'Mine', 'return 3;');
    expect(s.restoreScript('mine', 'version', 1).version).toBe(4);
    expect(s.readScript('mine')).toBe('// Mine\nreturn 1;');
    expect(() => s.restoreScript('mine', 'version', 42)).toThrow(/no version 42; kept versions: 4, 3, 2, 1/);
    expect(() => s.restoreScript('mine', 'version', 0)).toThrow(StoreError);
  });

  test('an identical save keeps the version and the run status', () => {
    const s = createStore(tmp('ver-same-'));
    s.saveScript('walk', 'Walk', 'return 1;');
    s.markScriptRun('walk', true);
    const res = s.saveScript('walk', 'Walk', 'return 1;');
    expect(res.version).toBe(1);
    expect(s.listScripts()[0]).toMatchObject({ version: 1, lastOutcome: 'ok', runs: 1, oks: 1 });
    expect(s.listScripts()[0]!.knownGoodAt).toBeDefined();
  });

  test('outcomes: a productive timeout keeps knownGoodAt and counts as ok; a failure clears it; a change resets the counts', () => {
    let t = 5_000;
    const s = createStore(tmp('ver-outcome-'), () => new Date(t));
    s.saveScript('shark', 'Shark', 'return 1;');
    s.markScriptRun('shark', 'ok');
    t += 1_000;
    s.markScriptRun('shark', 'timeout');
    expect(s.listScripts()[0]).toMatchObject({ knownGoodAt: 5_000, lastOutcome: 'timeout', runs: 2, oks: 2, lastRunAt: 6_000 });
    s.markScriptRun('shark', 'fail', 'Error: no harpoon');
    expect(s.listScripts()[0]).toMatchObject({ lastOutcome: 'fail', lastError: 'Error: no harpoon', runs: 3, oks: 2 });
    expect(s.listScripts()[0]!.knownGoodAt).toBeUndefined();
    s.saveScript('shark', 'Shark', 'return 2;');
    const after = s.listScripts()[0]!;
    expect(after.runs).toBeUndefined();
    expect(after.lastOutcome).toBeUndefined();
    expect(after.lastRunAt).toBe(6_000);   // last use stays for the catalog order
  });
});

describe('legacy .good.ts migration', () => {
  const legacyDir = (files: Record<string, string>) => {
    const dir = tmp('legacy-');
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, 'scripts', f), text);
    return dir;
  };

  test('a .good.ts equal to the live source pins version 1 and is removed', () => {
    const dir = legacyDir({ 'fish.ts': '// Fish\nreturn 1;', 'fish.good.ts': '// Fish\nreturn 1;', 'fish.json': JSON.stringify({ knownGoodAt: 123 }) });
    const s = createStore(dir);
    expect(existsSync(join(dir, 'scripts', 'fish.good.ts'))).toBe(false);
    expect(s.listScripts()[0]).toMatchObject({ version: 1, knownGoodVersion: 1, knownGoodAt: 123, hasGoodBackup: true });
  });

  test('a different .good.ts becomes v1, the live file v2; restore last_good returns the old good code', () => {
    const dir = legacyDir({ 'thief.ts': '// Thief\nreturn "v7";', 'thief.good.ts': '// Thief\nreturn "good";', 'thief.json': JSON.stringify({ category: 'thieving' }) });
    const s = createStore(dir);
    expect(existsSync(join(dir, 'scripts', 'thief.good.ts'))).toBe(false);
    expect(readFileSync(join(dir, 'scripts', 'thief.v1.ts'), 'utf8')).toBe('// Thief\nreturn "good";');
    expect(s.listScripts()[0]).toMatchObject({ version: 2, knownGoodVersion: 1, category: 'thieving' });
    expect(s.readScript('thief')).toBe('// Thief\nreturn "v7";');
    s.restoreScript('thief', 'last_good');
    expect(s.readScript('thief')).toBe('// Thief\nreturn "good";');
  });

  test('a .good.ts without a live script is left alone, and a second start changes nothing', () => {
    const dir = legacyDir({ 'orphan.good.ts': '// Orphan\nreturn 1;', 'walk.ts': '// Walk\nreturn 1;', 'walk.good.ts': '// Walk\nreturn 0;' });
    createStore(dir);
    const before = readdirSync(join(dir, 'scripts')).sort();
    const meta = readFileSync(join(dir, 'scripts', 'walk.json'), 'utf8');
    createStore(dir);
    expect(readdirSync(join(dir, 'scripts')).sort()).toEqual(before);
    expect(readFileSync(join(dir, 'scripts', 'walk.json'), 'utf8')).toBe(meta);
    expect(existsSync(join(dir, 'scripts', 'orphan.good.ts'))).toBe(true);
  });
});

describe('duplicates, replaces and the archive', () => {
  const sharkCode = 'const BANK = [2809, 3441];\nconst SPOT = [2837, 3433];\nconst spot = sdk.findNearbyNpc(/fishing spot/i);\nawait bot.interactNpc(spot, "Harpoon");\nreturn sdk.findInventoryItem(/raw shark/i);';

  test('a new name that looks like an existing script still saves, with the reasons', () => {
    const s = createStore(tmp('dup-'));
    s.saveScript('shark-catherby', 'Fish sharks at Catherby and bank', sharkCode);
    const res = s.saveScript('shark-combo-catherby', 'Fish sharks at Catherby, cook, bank', `${sharkCode}\nawait bot.useItemOnLoc("Raw shark", "Range");`);
    expect(res.similar.map(x => x.name)).toEqual(['shark-catherby']);
    expect(res.similar[0]!.reasons.join(' ')).toMatch(/name shares shark, catherby/);
    expect(res.similar[0]!.reasons.join(' ')).toMatch(/same coordinates \(2809, 3441\)/);
    expect(s.listScripts().map(x => x.name)).toEqual(['shark-catherby', 'shark-combo-catherby']);
    // No note for an unrelated script, or for a save over an existing name.
    expect(s.saveScript('walk-varrock', 'Walk to Varrock', 'await bot.walkTo(3210, 3424);').similar).toEqual([]);
    expect(s.saveScript('shark-combo-catherby', 'Fish sharks', sharkCode).similar).toEqual([]);
  });

  test('replaces archives the old scripts with their files, carries their run counts as lineage, and restores from the archive', () => {
    const dir = tmp('replace-');
    let t = 10_000;
    const s = createStore(dir, () => new Date(t));
    s.saveScript('thief-bench', 'Thieve knights', 'return 1;');
    s.saveScript('thief-bench', 'Thieve knights', 'return 2;');
    s.markScriptRun('thief-bench', 'ok');
    s.markScriptRun('thief-bench', 'fail', 'Error: caught');
    s.saveScript('thief-bench2', 'Thieve knights again', 'return 3;');
    t += 1_000;

    expect(() => s.saveScript('knight-thieve', 'x', 'return 0;', undefined, { replaces: ['nope'] })).toThrow(/no saved script: nope/);
    expect(() => s.saveScript('knight-thieve', 'x', 'return 0;', undefined, { replaces: ['knight-thieve'] })).toThrow(StoreError);
    expect(s.listScripts().map(x => x.name)).toEqual(['thief-bench', 'thief-bench2']);

    const res = s.saveScript('knight-thieve', 'Thieve knights with args', 'return args.target;', undefined, { replaces: ['thief-bench', 'thief-bench2'] });
    expect(res.archived).toEqual(['thief-bench', 'thief-bench2']);
    expect(res.similar).toEqual([]);
    expect(s.listScripts().map(x => x.name)).toEqual(['knight-thieve']);
    expect(s.listScripts()[0]!.lineage).toEqual([
      { name: 'thief-bench', version: 2, runs: 2, oks: 1, archivedAt: 11_000 },
      { name: 'thief-bench2', version: 1, runs: 0, oks: 0, archivedAt: 11_000 },
    ]);
    const archived = s.listArchivedScripts();
    expect(archived.map(a => [a.name, a.replacedBy])).toEqual([['thief-bench', 'knight-thieve'], ['thief-bench2', 'knight-thieve']]);
    const folder = join(dir, 'scripts', 'archive', archived[0]!.folder);
    expect(readdirSync(folder).sort()).toEqual(['thief-bench.json', 'thief-bench.ts', 'thief-bench.v1.ts']);
    expect(existsSync(join(dir, 'scripts', 'thief-bench.ts'))).toBe(false);

    s.restoreArchivedScript('thief-bench');
    expect(s.readScript('thief-bench')).toBe('// Thieve knights\nreturn 2;');
    expect(s.listScripts().find(x => x.name === 'thief-bench')).toMatchObject({ version: 2, runs: 2 });
    expect(existsSync(folder)).toBe(false);
    expect(() => s.restoreArchivedScript('thief-bench')).toThrow(/live script named thief-bench exists/);
    expect(() => s.restoreArchivedScript('never')).toThrow(/no archived script/);
  });

  test('archiveScript archives one script; the same name can be archived twice', () => {
    const dir = tmp('archive-');
    const s = createStore(dir);
    s.saveScript('chop-timed', 'One-off chop', 'return 1;');
    s.archiveScript('chop-timed', 'unused for 7 days');
    s.saveScript('chop-timed', 'One-off chop again', 'return 2;');
    s.archiveScript('chop-timed', 'unused again');
    expect(s.listScripts()).toEqual([]);
    expect(s.listArchivedScripts().map(a => a.reason).sort()).toEqual(['unused again', 'unused for 7 days']);
    expect(() => s.archiveScript('chop-timed', 'x')).toThrow(/no script named/);
  });
});

describe('review marks', () => {
  test('markReviewed records the source hash; a later change drops the mark', () => {
    let t = 50_000;
    const s = createStore(tmp('review-'), () => new Date(t));
    s.saveScript('walk', 'Walk', 'return 1;');
    expect(s.markReviewed(['walk', 'missing'])).toEqual(['walk']);
    expect(s.listScripts()[0]!.reviewedUnchangedAt).toBe(50_000);
    s.editScript('walk', 'return 1;', 'return 2;');
    expect(s.listScripts()[0]!.reviewedUnchangedAt).toBeUndefined();
  });

  test('M5: markReviewed validates all names before writing any file', () => {
    const s = createStore(tmp('review-atomic-'));
    s.saveScript('walk', 'Walk', 'return 1;');
    expect(() => s.markReviewed(['walk', '../bad'])).toThrow(StoreError);
    expect(s.listScripts()[0]!.reviewedUnchangedAt).toBeUndefined();
  });
});

describe('H4: restoreArchivedScript validation', () => {
  test('validates archived code, restricts moved entries, and rejects target collisions', () => {
    const dir = tmp('restore-guard-');
    const s = createStore(dir);
    s.saveScript('safe', 'Safe', 'return 1;');
    s.archiveScript('safe', 'retired');
    const entry = s.listArchivedScripts()[0]!;
    const folder = join(dir, 'scripts', 'archive', entry.folder);

    // Extra unexpected file in the archive folder must NOT be moved to scriptsDir.
    writeFileSync(join(folder, 'unexpected.ts'), '// stray');
    // Colliding live version file must abort before moving anything.
    writeFileSync(join(dir, 'scripts', 'safe.json'), '{}');
    expect(() => s.restoreArchivedScript('safe')).toThrow(/already exists/);
    expect(existsSync(join(dir, 'scripts', 'safe.ts'))).toBe(false);
    expect(existsSync(join(folder, 'safe.ts'))).toBe(true);

    // Removing the collision allows restore, while ignoring unexpected.ts.
    require('node:fs').rmSync(join(dir, 'scripts', 'safe.json'));
    s.restoreArchivedScript('safe');
    expect(existsSync(join(dir, 'scripts', 'safe.ts'))).toBe(true);
    expect(existsSync(join(dir, 'scripts', 'unexpected.ts'))).toBe(false);
    expect(existsSync(join(folder, 'unexpected.ts'))).toBe(true);

    // Corrupt/invalid archived code must be rejected before moving anything.
    s.saveScript('bad', 'Bad', 'return 1;');
    s.archiveScript('bad', 'retired');
    const badEntry = s.listArchivedScripts().find(a => a.name === 'bad')!;
    const badFolder = join(dir, 'scripts', 'archive', badEntry.folder);
    writeFileSync(join(badFolder, 'bad.ts'), '// Bad\nconst x = {;');
    expect(() => s.restoreArchivedScript('bad')).toThrow(StoreError);
    expect(existsSync(join(dir, 'scripts', 'bad.ts'))).toBe(false);
  });
});
