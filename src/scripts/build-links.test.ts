// Tests of scripts/build-links.ts: the small interpreter on short scripts, and the file that it made.
import { describe, expect, test } from 'bun:test';
import { addScripts, LUCK, movingScripts, needText, runOption, type Library, type LocUse } from '../../scripts/build-links';
import { worldKnowledge } from '../shared/world-knowledge';

const library = (text: string): Library => {
  const lib: Library = { scripts: new Map(), constants: new Map() };
  addScripts(lib, text);
  return lib;
};
const ladder: LocUse = { type: 'ladder', at: { x: 3200, z: 3200, p: 0 }, angle: 0, shape: 10 };
const stand = { x: 3200, z: 3199, p: 0 };

describe('runOption', () => {
  test('follows a teleport through a procedure and its parameter', () => {
    const lib = library('[oploc1,ladder]\n~climb(movecoord(coord, 0, 1, 0));\n\n[proc,climb](coord $dest)\nanim(human_reachforladder, 0);\np_delay(0);\np_telejump($dest);\n');
    expect(movingScripts(lib)).toEqual(new Set(['proc,climb', 'oploc1,ladder']));
    expect(runOption(lib, ladder, 1, stand)).toEqual([{ to: { x: 3200, z: 3199, p: 1 }, needs: [], choices: [] }]);
  });

  test('keeps the condition of the branch that moves the player', () => {
    const lib = library('[oploc1,ladder]\nif (stat(agility) < 20) {\n  mes("You need 20 Agility.");\n  return;\n}\np_telejump(0_50_50_3_4);\n');
    const ends = runOption(lib, ladder, 1, stand);
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ to: { x: 3203, z: 3204, p: 0 } });
    expect(ends[0]!.needs.map(n => needText(n, id => id))).toEqual(['agility level 20']);
  });

  test('an object with no teleport leads nowhere', () => {
    expect(runOption(library('[oploc1,ladder]\nmes("Nothing happens.");\n'), ladder, 1, stand)).toEqual([]);
  });
});

describe('knowledge/world/links.json', () => {
  const links = worldKnowledge().links();
  const at = (x: number, z: number, op: RegExp) => links.filter(l => l.at?.[0] === x && l.at[1] === z && l.ops.some(o => op.test(o)));

  test('has the ways that the game map shows', () => {
    expect(at(3237, 3458, /climb/i)[0]).toMatchObject({ name: 'Manhole', ops: ['Open', 'Climb down'] });
    expect(at(2838, 3517, /mine/i)[0]).toMatchObject({ name: 'Rock slide', needs: ['a pickaxe', 'mining level 50'] });
    const web = at(3210, 9898, /slash/i)[0]!;
    expect(web).toMatchObject({ name: 'Web', through: true });
    expect(web.needs).toContain(LUCK);
    expect(links.find(l => l.trip === 'captain_tobias:karamja-musa-point')).toMatchObject({ needs: ['30 coins'] });
  });

  test('each link goes from one closed area to another', () => {
    expect(links.length).toBeGreaterThan(1_500);
    expect(links.filter(l => l.from[3] === l.to[3] || l.from[3] <= 0 || l.to[3] <= 0)).toEqual([]);
    expect(links.filter(l => l.trip === undefined && (!l.at || l.ops.length === 0))).toEqual([]);
  });
});
