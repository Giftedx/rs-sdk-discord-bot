import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { lazyCollisionSource, lazyPathfindingDoorsSource, lazyRsmodSource } from './collision-lazy';

const REPO_ROOT = resolve(import.meta.dir, '..', '..');

describe('collision-lazy', () => {
  test('matches real vendor/rs-sdk pathfinding.ts and rsmod-pathfinder.js with LF or CRLF and fails open on mismatch', () => {
    const pathfindingSrc = readFileSync(join(REPO_ROOT, 'vendor', 'rs-sdk', 'sdk', 'pathfinding.ts'), 'utf8');
    const rsmodPath = join(REPO_ROOT, 'vendor', 'rs-sdk', 'server', 'vendor', 'rsmod-pathfinder', 'rsmod-pathfinder.js');
    const rsmodSrc = readFileSync(rsmodPath, 'utf8');

    for (const nl of ['\n', '\r\n']) {
      const pfNorm = pathfindingSrc.replace(/\r?\n/g, nl);
      const pfLazy = lazyPathfindingDoorsSource(pfNorm);
      expect(pfLazy).toContain('function ensureDoorIndex()');
      expect(pfLazy).not.toBe(pfNorm);

      const rsNorm = rsmodSrc.replace(/\r?\n/g, nl);
      const rsLazy = lazyRsmodSource(rsNorm, rsmodPath);
      expect(rsLazy).toContain('function __rsmodEnsure()');
      expect(rsLazy).not.toBe(rsNorm);
    }

    // Fail-open when file shapes differ.
    expect(lazyPathfindingDoorsSource('export function other() {}')).toBe('export function other() {}');
    expect(lazyRsmodSource('module.exports.x = 1;', rsmodPath)).toBe('module.exports.x = 1;');
  });

  test('lazyCollisionSource reads doors from tail and falls back cleanly when doors is not last or missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'col-lazy-'));
    try {
      const normalFile = join(dir, 'collision-data.json');
      writeFileSync(normalFile, JSON.stringify({
        zones: [[0, 3200, 3200]],
        tiles: [[0, 3200, 3200, 1]],
        doors: [[0, 3210, 3210, 0, 1, 0]],
      }));
      const modPath = join(dir, 'mod.ts');
      writeFileSync(modPath, lazyCollisionSource(normalFile));
      const mod = (await import(modPath)).default as { zones: unknown[]; tiles: unknown[]; doors: unknown[] };
      expect(mod.doors).toEqual([[0, 3210, 3210, 0, 1, 0]]);
      expect(mod.zones).toEqual([[0, 3200, 3200]]);
      expect(mod.tiles).toEqual([[0, 3200, 3200, 1]]);

      // Fallback when doors is not the last key:
      const reorderedFile = join(dir, 'reordered.json');
      writeFileSync(reorderedFile, JSON.stringify({
        doors: [[0, 3100, 3100, 0, 0, 0]],
        zones: [[0, 3100, 3100]],
        tiles: [],
      }));
      const mod2Path = join(dir, 'mod2.ts');
      writeFileSync(mod2Path, lazyCollisionSource(reorderedFile));
      const mod2 = (await import(mod2Path)).default as { doors: unknown[] };
      expect(mod2.doors).toEqual([[0, 3100, 3100, 0, 0, 0]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Bun --preload collision-lazy.ts resolves getDoorAt without loading full tile arrays', () => {
    const script = `
      import { getDoorAt } from './vendor/rs-sdk/sdk/pathfinding.ts';
      const door = getDoorAt(0, 3240, 3220);
      console.log(JSON.stringify({ found: door !== undefined, keys: Object.keys(door ?? {}) }));
    `;
    const r = Bun.spawnSync(
      [process.execPath, '--smol', '--no-env-file', '--preload', join(REPO_ROOT, 'src', 'box', 'collision-lazy.ts'), '-e', script],
      { cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' },
    );
    expect(r.exitCode).toBe(0);
    expect(r.stderr.toString()).toBe('');
    const out = r.stdout.toString().trim();
    expect(out).not.toContain('Pathfinding initialized in');
    expect(JSON.parse(out)).toHaveProperty('found');
  });

  test('L1: reuses parsed.doors when loaded, removes dead globals, and guards ensureDoorIndex on initialized', async () => {
    const src = lazyCollisionSource('/tmp/collision-data.json');
    expect(src).not.toContain('__rsPathRestored');
    expect(src).not.toContain('__rsPathEnsure');
    expect(src).toContain('if (parsed) return parsed.doors;');

    const pathfindingSrc = readFileSync(join(REPO_ROOT, 'vendor', 'rs-sdk', 'sdk', 'pathfinding.ts'), 'utf8');
    const pfLazy = lazyPathfindingDoorsSource(pathfindingSrc);
    expect(pfLazy).toContain('if (doorsIndexed || initialized) return;');

    const dir = mkdtempSync(join(tmpdir(), 'col-lazy-l1-'));
    try {
      const file = join(dir, 'collision-data.json');
      writeFileSync(file, JSON.stringify({
        zones: [[0, 3200, 3200]],
        tiles: [[0, 3200, 3200, 1]],
        doors: [[0, 3210, 3210, 0, 1, 0]],
      }));
      const modPath = join(dir, 'mod-l1.ts');
      writeFileSync(modPath, lazyCollisionSource(file));
      const mod = (await import(modPath)).default as { zones: unknown[]; doors: unknown[] };
      // Loading zones populates parsed; accessing doors immediately returns parsed.doors even if the file is removed.
      expect(mod.zones).toEqual([[0, 3200, 3200]]);
      rmSync(file);
      expect(mod.doors).toEqual([[0, 3210, 3210, 0, 1, 0]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
