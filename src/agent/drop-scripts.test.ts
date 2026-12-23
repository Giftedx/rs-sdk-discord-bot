import { describe, expect, test } from 'bun:test';
import { createDropScriptReader, DEATH_DROP, type DropNpc } from './drop-scripts';

const add = (item: string, qty = '1') => `obj_add(npc_coord, ${item}, ${qty}, ^lootdrop_duration);`;

function read(body: string, opts: { npc?: DropNpc; procs?: Record<string, string>; labels?: Record<string, string> } = {}) {
  const reader = createDropScriptReader({
    procs: new Map(Object.entries(opts.procs ?? {})),
    labels: new Map(Object.entries(opts.labels ?? {})),
  });
  const drops = reader.read(body, opts.npc);
  return {
    drops,
    tables: drops.tables,
    /** `{ item: 'always' | '4/128' | 'if' | '?' }` */
    odds: Object.fromEntries(drops.items.map(i => [i.itemDebug,
      i.note ?? (i.weight !== undefined ? `${i.weight}/${i.denom}` : i.conditional ? 'if' : '?')])),
  };
}

describe('drop script reader', () => {
  test('a ladder of checks with return gives each drop only the values that are left', () => {
    const { odds } = read(`
      ${add('bones')}
      def_int $random = random(128);
      if ($random < 5) { ${add('iron_dagger')} return; }
      if ($random < 9) { ${add('coins')} return; }
      if ($random = 9) { ${add('lawrune')} return; }
      ${add('feather')}
    `);
    expect(odds).toEqual({ bones: 'always', iron_dagger: '5/128', coins: '4/128', lawrune: '1/128', feather: '118/128' });
  });

  test('an else ladder with braces on their own line gives the same odds', () => {
    const { odds } = read(`
      def_int $random = random(128);
      if ($random < 5)
      {
        ${add('iron_dagger')}
      }
      else if ($random < 9)
      {
        ${add('coins')}
      }
      else
      {
        ${add('feather')}
      }
    `);
    expect(odds).toEqual({ iron_dagger: '5/128', coins: '4/128', feather: '119/128' });
  });

  test('a nested roll multiplies the odds, and two ways to one item add up', () => {
    const { odds } = read(`
      def_int $random = random(128);
      if ($random < 4) {
        if (random(4) = 0) { ${add('dragon_med_helm')} } else { ${add('coins')} }
      } else if ($random < 10) { ${add('coins')} }
    `);
    expect(odds.dragon_med_helm).toBe('4/512');
    const coins = odds.coins!.split('/').map(Number);
    expect(coins[0]! / coins[1]!).toBeCloseTo(3 / 128 + 6 / 128, 10);
  });

  test('follows a proc and comes back, and follows a label jump and does not', () => {
    const { odds } = read(`~guard_drops(npc_coord); ${add('bones')} @rest; ${add('never')}`, {
      procs: { guard_drops: `(coord $c) if (random(128) < 2) { obj_add($c, bodytalisman, 1, ^lootdrop_duration); return; }` },
      labels: { rest: add('ashes') },
    });
    expect(odds).toEqual({ bodytalisman: '2/128', bones: 'always', ashes: 'always' });
  });

  test('npc_type and npc_category checks follow the NPC', () => {
    const body = `
      if (npc_type = guard_a) { ${add('sword')} }
      if (npc_category = giant) { ${add('big_bones')} } else { ${add('bones')} }
    `;
    expect(read(body, { npc: { debug: 'guard_a' } }).odds).toEqual({ sword: 'always', bones: 'always' });
    expect(read(body, { npc: { debug: 'hill', category: 'giant' } }).odds).toEqual({ big_bones: 'always' });
    const reader = createDropScriptReader({ procs: new Map(), labels: new Map() });
    expect(reader.dependsOnNpc(body)).toBe(true);
    expect(reader.dependsOnNpc(add('bones'))).toBe(false);
  });

  test('a quest check is a condition and not a chance', () => {
    const { drops, odds } = read(`if (%blackknight = 2) { ${add('quest_key')} } ${add('bones')}`);
    expect(odds).toEqual({ quest_key: 'if', bones: 'always' });
    expect(drops.items.find(i => i.itemDebug === 'quest_key')?.conditional).toBe(true);
  });

  test('reads amounts: a number, a range, a base plus a roll, and a missing amount', () => {
    const { drops } = read(`
      ${add('coins', '~random_range(10, 20)')}
      ${add('arrow', 'add(3, randominc(2))')}
      ${add('rune', 'calc(random(11) + 2)')}
      ${add('bolt', '7')}
      obj_add(npc_coord, bones, ^lootdrop_duration);
      obj_add(npc_coord, npc_param(death_drop), 1, ^lootdrop_duration);
    `);
    expect(drops.items.map(i => [i.itemDebug, i.minQty, i.maxQty])).toEqual([
      ['coins', 10, 20], ['arrow', 3, 5], ['rune', 2, 12], ['bolt', 7, 7], ['bones', 1, 1], [DEATH_DROP, 1, 1],
    ]);
  });

  test('reads the shared tables and the clue rolls with their odds', () => {
    const { tables } = read(`
      ~trail_easycluedrop(128, npc_coord);
      def_int $random = random(128);
      if ($random < 3) { obj_add(npc_coord, ~randomherb, ^lootdrop_duration); return; }
      if ($random < 5) { obj_add(npc_coord, ~randomjewel, ^lootdrop_duration); }
    `);
    expect(tables).toEqual([
      { kind: 'clue_easy', weight: 1, denom: 128 },
      { kind: 'herb', weight: 3, denom: 128 },
      { kind: 'jewel', weight: 2, denom: 128 },
    ]);
  });

  test('ignores comments, and text in quotes does not end a statement', () => {
    const { odds } = read(`
      // ${add('ghost')}
      /* ${add('spirit')} */
      mes("It says: } ; obj_add(");
      ${add('bones')}
    `);
    expect(odds).toEqual({ bones: 'always' });
  });

  test('broken or recursive input ends and keeps what it read', () => {
    expect(read(`${add('bones')} if ($a < 3 { ${add('coins')}`).odds.bones).toBe('always');
    expect(read(`} } ) ${add('bones')}`).drops).toBeDefined();
    expect(read('').drops).toEqual({ items: [], tables: [] });
    const loop = read(`~a;`, { procs: { a: `${add('bones')} ~b;`, b: `~a; ${add('ashes')}` } });
    expect(Object.keys(loop.odds).sort()).toEqual(['ashes', 'bones']);
  });
});
