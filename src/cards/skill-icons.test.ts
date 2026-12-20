import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import { MAP_FUNCTIONS } from './route-map';
import { join } from 'node:path';
import { SKILL_NAMES } from '../shared/goal';
import { CARD_CELLS, loadSkillSheets, SKILL_CELLS, SKILL_SPRITE_DIR } from './skill-icons';

describe('skill icons', () => {
  const map = join(SKILL_SPRITE_DIR, 'mapfunction.png');
  test.skipIf(!existsSync(map))('every named landmark matches a visible map cell including Slayer master', () => {
    const { width, height, data } = PNG.sync.read(readFileSync(map));
    const cols = width / 15;
    expect(cols).toBe(8);
    expect(MAP_FUNCTIONS[51]).toBe('Slayer master');
    for (let i = 0; i < cols * height / 15; i++) {
      let seen = false;
      for (let j = 0; j < 225; j++) {
        const pixel = data.readUInt32BE(4 * ((Math.floor(i / cols) * 15 + Math.floor(j / 15)) * width + i % cols * 15 + j % 15));
        if (pixel & 255 && pixel >>> 8 !== 0xff00ff) seen = true;
      }
      expect(('landmark:' + i) in CARD_CELLS).toBe(seen);
    }
  });
  test('every skill of the stats tab has its own cell', () => {
    expect(Object.keys(SKILL_CELLS).sort()).toEqual(SKILL_NAMES.map(name => name.toLowerCase()).sort());
    expect(SKILL_CELLS.slayer).toEqual({ sheet: 'staticons2', index: 1 });
    const cells = Object.values(SKILL_CELLS).map(c => `${c.sheet}:${c.index}`);
    expect(new Set(cells).size).toBe(cells.length);
  });

  test('reads both sheets of the vendor submodule as PNG data URLs', () => {
    if (!existsSync(join(SKILL_SPRITE_DIR, 'staticons.png'))) return;
    const s = loadSkillSheets();
    expect(s.staticons).toStartWith('data:image/png;base64,');
    expect(s.staticons2).toStartWith('data:image/png;base64,');
  });

  test('leaves out a missing sheet and a file that is not a PNG', () => {
    const s = loadSkillSheets('/nowhere', p => {
      if (p.includes('staticons2')) throw new Error('ENOENT');
      return new TextEncoder().encode('<svg/>');
    });
    expect(s).toEqual({});
  });
});
