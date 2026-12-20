import { describe, expect, test } from 'bun:test';
import type { BotWorldState } from '../../vendor/rs-sdk/sdk/types';
import { compactState, createDeathEnricher, diffStates, eventText, guessKiller, isRealSkill, lostItems, totalLevel, type CompactState } from './diff';
import { detectDeath } from './compact';

function snap(over: Partial<CompactState> = {}): CompactState {
  return {
    hp: 10,
    maxHp: 10,
    x: 3200,
    z: 3200,
    plane: 0,
    skills: { Attack: { level: 9, xp: 900 }, Woodcutting: { level: 1, xp: 0 } },
    inventory: { Logs: 2 },
    inCombat: false,
    ...over,
  };
}

describe('diffStates', () => {
  test('no events without a previous snapshot or with no change', () => {
    expect(diffStates(null, snap())).toEqual([]);
    expect(diffStates(snap(), snap())).toEqual([]);
  });

  test('level_up per skill', () => {
    const next = snap({ skills: { Attack: { level: 10, xp: 1200 }, Woodcutting: { level: 1, xp: 10 } } });
    expect(diffStates(snap(), next)).toEqual([{ kind: 'level_up', skill: 'Attack', from: 9, level: 10 }]);
  });

  test('total level milestone at each 25', () => {
    const prev = snap({ skills: { A: { level: 12, xp: 0 }, B: { level: 12, xp: 0 } } });
    const next = snap({ skills: { A: { level: 13, xp: 0 }, B: { level: 12, xp: 0 } } });
    expect(diffStates(prev, next)).toContainEqual({ kind: 'total_level', total: 25 });
    const after = snap({ skills: { A: { level: 14, xp: 0 }, B: { level: 12, xp: 0 } } });
    expect(diffStates(next, after).some((e) => e.kind === 'total_level')).toBe(false);
  });

  test('no total level event when a snapshot has no skills', () => {
    expect(diffStates(snap({ skills: {} }), snap()).some((e) => e.kind === 'total_level')).toBe(false);
  });

  test('death on hp 0, reported once', () => {
    const dead = snap({ hp: 0 });
    expect(diffStates(snap(), dead)).toEqual([{ kind: 'death' }]);
    expect(diffStates(dead, snap({ x: 3222, z: 3218 }))).toEqual([]);
  });

  test('death on a jump to max hp with a position jump', () => {
    expect(diffStates(snap({ hp: 3 }), snap({ hp: 10, x: 3100 }))).toEqual([{ kind: 'death' }]);
    expect(diffStates(snap({ hp: 3 }), snap({ hp: 10, x: 3205 }))).toEqual([]);
  });

  test('item_gain groups net gains only', () => {
    const next = snap({ inventory: { Logs: 5, Coins: 100, Bones: 1 } });
    const prev = snap({ inventory: { Logs: 2, Fish: 3 } });
    expect(diffStates(prev, next)).toEqual([
      {
        kind: 'item_gain',
        items: [
          { name: 'Bones', count: 1 },
          { name: 'Coins', count: 100 },
          { name: 'Logs', count: 3 },
        ],
      },
    ]);
  });

  test('eventText templates', () => {
    expect(eventText({ kind: 'level_up', skill: 'Attack', from: 9, level: 10 })).toBe('Attack level 10 (was 9).');
    expect(eventText({ kind: 'item_gain', items: [{ name: 'Logs', count: 3 }] })).toBe('Got 3 x Logs.');
    expect(eventText({ kind: 'instruction_done', instruction: 'chop trees', outcome: 'done' })).toBe(
      'Instruction ended (done): chop trees',
    );
  });
});

describe('compactState', () => {
  test('null when not in game', () => {
    expect(compactState({ inGame: false, player: null } as unknown as BotWorldState)).toBeNull();
  });

  test('leaves out the unused skill slots, so the total level is right', () => {
    const s = {
      inGame: true,
      player: { hp: 7, maxHp: 10, worldX: 3222, worldZ: 3218, level: 0, combat: { inCombat: false } },
      skills: [
        { name: 'Attack', level: 56, baseLevel: 56, experience: 1 },
        { name: 'Stat18', level: 1, baseLevel: 1, experience: 0 },
        { name: 'Stat19', level: 1, baseLevel: 1, experience: 0 },
      ],
      inventory: [],
    } as unknown as BotWorldState;
    const c = compactState(s)!;
    expect(Object.keys(c.skills)).toEqual(['Attack']);
    expect(totalLevel(c)).toBe(56);
    expect(isRealSkill('Stat18')).toBe(false);
    expect(isRealSkill('Runecraft')).toBe(true);
  });

  test('maps the SDK fields', () => {
    const s = {
      inGame: true,
      player: { hp: 7, maxHp: 10, worldX: 3222, worldZ: 3218, level: 0, combat: { inCombat: true } },
      skills: [{ name: 'Attack', level: 12, baseLevel: 10, experience: 1200 }],
      inventory: [
        { slot: 0, id: 1, name: 'Logs', count: 1 },
        { slot: 1, id: 1, name: 'Logs', count: 1 },
        { slot: 2, id: 2, name: 'Coins', count: 50 },
      ],
    } as unknown as BotWorldState;
    expect(compactState(s)).toEqual({
      hp: 7,
      maxHp: 10,
      x: 3222,
      z: 3218,
      plane: 0,
      level: 0,
      skills: { Attack: { level: 10, xp: 1200 } },
      inventory: { Logs: 2, Coins: 50 },
      inCombat: true,
      equipment: {},
      slots: 3,
      bankOpen: false,
      xp: 1200,
    });
  });

  test('keeps the equipment and the client death tick', () => {
    const s = {
      inGame: true,
      player: { hp: 7, maxHp: 10, worldX: 1, worldZ: 2, level: 0, combat: { inCombat: false }, lastDeathTick: 900 },
      skills: [{ name: 'Attack', level: 1, baseLevel: 1, experience: 0 }],
      inventory: [],
      equipment: [{ slot: 3, id: 5, name: 'Bronze sword', count: 1 }],
    } as unknown as BotWorldState;
    expect(compactState(s)).toMatchObject({ equipment: { 'Bronze sword': 1 }, deathTick: 900 });
  });

  test('rejects uninitialized snapshots (maxHp <= 0, empty skills, or real skill level < 1)', () => {
    const baseSkill = [{ name: 'Attack', level: 1, baseLevel: 1, experience: 0 }];
    expect(compactState({
      inGame: true,
      player: { hp: 0, maxHp: 0, worldX: 0, worldZ: 0, level: 0 },
      skills: baseSkill,
    } as unknown as BotWorldState)).toBeNull();
    expect(compactState({
      inGame: true,
      player: { hp: 10, maxHp: 10, worldX: 0, worldZ: 0, level: 0 },
      skills: [],
    } as unknown as BotWorldState)).toBeNull();
    expect(compactState({
      inGame: true,
      player: { hp: 10, maxHp: 10, worldX: 0, worldZ: 0, level: 0 },
      skills: [{ name: 'Stat18', level: 1, baseLevel: 1, experience: 0 }],
    } as unknown as BotWorldState)).toBeNull();
    expect(compactState({
      inGame: true,
      player: { hp: 10, maxHp: 10, worldX: 0, worldZ: 0, level: 0 },
      skills: [{ name: 'Attack', level: 0, baseLevel: 0, experience: 0 }],
    } as unknown as BotWorldState)).toBeNull();
  });
});

describe('client death signal and equipment', () => {
  test('a new lastDeathTick is one death, also when HP and position show nothing', () => {
    expect(diffStates(snap({ deathTick: null }), snap({ deathTick: 120 }))).toEqual([{ kind: 'death' }]);
    expect(diffStates(snap({ deathTick: 120 }), snap({ deathTick: 120 }))).toEqual([]);
    expect(diffStates(snap({ deathTick: 120 }), snap({ deathTick: 300 }))).toEqual([{ kind: 'death' }]);
    // A new client session starts with null: no death.
    expect(diffStates(snap({ deathTick: 120 }), snap({ deathTick: null }))).toEqual([]);
  });

  test('with the signal, the respawn guess makes no death', () => {
    expect(diffStates(snap({ hp: 5, x: 3000, deathTick: null }), snap({ hp: 10, x: 3222, deathTick: null }))).toEqual([]);
    // Without the signal the heuristic still works.
    expect(diffStates(snap({ hp: 5, x: 3000 }), snap({ hp: 10, x: 3222 }))).toEqual([{ kind: 'death' }]);
  });

  test('an item that moves to or from the equipment is no gain; a new worn item is', () => {
    const worn = snap({ inventory: {}, equipment: { 'Bronze sword': 1 } });
    const carried = snap({ inventory: { 'Bronze sword': 1 }, equipment: {} });
    expect(diffStates(worn, carried)).toEqual([]);
    expect(diffStates(carried, worn)).toEqual([]);
    expect(diffStates(snap({ inventory: {}, equipment: {} }), worn)).toEqual([{ kind: 'item_gain', items: [{ name: 'Bronze sword', count: 1 }] }]);
    // An old snapshot without equipment: worn items do not count.
    expect(diffStates(snap({ inventory: {} }), worn)).toEqual([]);
  });
});

describe('death details', () => {
  test('lostItems is the inventory before minus after', () => {
    expect(lostItems({ Logs: 3, 'Bronze axe': 1, Coins: 10 }, { Logs: 1, Coins: 20 })).toEqual([
      { name: 'Bronze axe', count: 1 },
      { name: 'Logs', count: 2 },
    ]);
  });

  test('guessKiller: the NPC of the newest hit, then the combat target', () => {
    const base = {
      player: { combat: { inCombat: true, targetIndex: 7, targetType: 'npc', lastDamageTick: 5 } },
      nearbyNpcs: [{ index: 3, name: 'Goblin' }, { index: 7, name: 'Giant rat' }],
    };
    const hit = (tick: number, sourceIndex: number) => ({ tick, type: 'damage_taken', damage: 1, sourceType: 'npc', sourceIndex, targetType: 'player', targetIndex: 0 });
    expect(guessKiller({ ...base, combatEvents: [hit(9, 3), hit(4, 7)] } as unknown as BotWorldState)).toBe('Goblin');
    expect(guessKiller({ ...base, combatEvents: [hit(9, 99)] } as unknown as BotWorldState)).toBe('Giant rat');
    expect(guessKiller({ player: null, nearbyNpcs: [], combatEvents: [] } as unknown as BotWorldState)).toBeUndefined();
  });

  test('death eventText without details and with killer/lost', () => {
    expect(eventText({ kind: 'death' })).toBe("💀 Oh dear, I'm dead!");
    expect(eventText({ kind: 'death', killer: 'Goblin', lost: [{ name: 'Coins', count: 5 }] })).toBe(
      "💀 Oh dear, I'm dead! Looks like Goblin got me. Lost: 5 x Coins.",
    );
  });

  test('ignores mismatched skill map lengths for total_level and handles nullish state fields', () => {
    const s = compactState({
      inGame: true,
      player: { hp: 10, maxHp: 10, worldX: 3200, worldZ: 3200, level: 0 },
      skills: [{ name: 'Attack', level: 1, baseLevel: 1, experience: 0 }],
    } as unknown as BotWorldState);
    expect(s).not.toBeNull();
    expect(s!.inCombat).toBe(false);
    const a = snap({ skills: { Attack: { level: 9, xp: 900 } } });
    const b = snap({ skills: { Attack: { level: 9, xp: 900 }, Woodcutting: { level: 1, xp: 0 } } });
    expect(diffStates(a, b)).toEqual([]);
  });

  test('ignores login snapshots with uninitialized level 0 and non-combat plane changes', () => {
    const uninit = snap({ skills: { Attack: { level: 0, xp: 0 }, Woodcutting: { level: 0, xp: 0 } } });
    const loaded = snap({ skills: { Attack: { level: 15, xp: 2400 }, Woodcutting: { level: 10, xp: 1200 } } });
    expect(diffStates(uninit, loaded)).toEqual([]);
    expect(diffStates(snap({ hp: 10, maxHp: 10 }), snap({ hp: 0, maxHp: 0 }))).toEqual([]);
    expect(diffStates(snap({ hp: 8, plane: 0, inCombat: false }), snap({ hp: 10, plane: 2 }))).toEqual([]);
    expect(diffStates(snap({ hp: 8, plane: 0, inCombat: true }), snap({ hp: 10, plane: 2 }))).toEqual([{ kind: 'death' }]);
  });

  test('guessKiller bounds combatEvents to 30 ticks and resolves other_player via nearbyPlayers', () => {
    const base = {
      tick: 100,
      player: { combat: { inCombat: false, targetIndex: -1, targetType: 'none', lastDamageTick: -1 } },
      nearbyNpcs: [{ index: 3, name: 'Goblin' }],
      nearbyPlayers: [{ index: 5, name: 'PKer99' }],
    };
    const npcHit = (tick: number, sourceIndex: number) => ({
      tick, type: 'damage_taken', damage: 1, sourceType: 'npc', sourceIndex, targetType: 'player', targetIndex: 0,
    });
    const playerHit = (tick: number, sourceIndex: number) => ({
      tick, type: 'damage_taken', damage: 5, sourceType: 'other_player', sourceIndex, targetType: 'player', targetIndex: 0,
    });
    // Stale event (> 30 ticks old) is ignored.
    expect(guessKiller({ ...base, combatEvents: [npcHit(69, 3)] } as unknown as BotWorldState)).toBeUndefined();
    // Recent event (<= 30 ticks old) matches.
    expect(guessKiller({ ...base, combatEvents: [npcHit(70, 3)] } as unknown as BotWorldState)).toBe('Goblin');
    // Newer other_player hit resolves via nearbyPlayers.
    expect(guessKiller({ ...base, combatEvents: [npcHit(80, 3), playerHit(95, 5)] } as unknown as BotWorldState)).toBe('PKer99');
  });

  test('A-04: records bankOpen, suppresses item_gain when bankOpen in prev or next, and supports bankDelta', () => {
    const banked = compactState({
      inGame: true,
      player: { hp: 10, maxHp: 10, worldX: 3200, worldZ: 3200, level: 0 },
      skills: [{ name: 'Attack', level: 1, baseLevel: 1, experience: 0 }],
      inventory: [{ slot: 0, id: 1, name: 'Lobsters', count: 10 }],
      bank: { isOpen: true, items: [], noteMode: false },
    } as unknown as BotWorldState)!;
    expect(banked.bankOpen).toBe(true);

    // Bank open in next or prev suppresses item_gain.
    expect(diffStates(snap({ bankOpen: false, inventory: {} }), snap({ bankOpen: true, inventory: { Lobsters: 10 } }))).toEqual([]);
    expect(diffStates(snap({ bankOpen: true, inventory: {} }), snap({ bankOpen: false, inventory: { Lobsters: 10 } }))).toEqual([]);

    // Sub-5s bank withdrawal (bankOpen false in both snapshots) suppressed via bankDelta.
    expect(diffStates(
      snap({ bankOpen: false, inventory: {} }),
      snap({ bankOpen: false, inventory: { Lobsters: 10, Coins: 50 } }),
      { bankDelta: { Lobsters: -10, Coins: -40 } },
    )).toEqual([{ kind: 'item_gain', items: [{ name: 'Coins', count: 10 }] }]);

    // Shared detectDeath works directly across zero-HP, respawn jump, and client deathTick.
    expect(detectDeath(snap({ hp: 10 }), snap({ hp: 0 }))).toEqual({ died: true, reason: 'zero_hp' });
    expect(detectDeath(snap({ deathTick: 10 }), snap({ deathTick: 11 }))).toEqual({ died: true, reason: 'client_tick' });
  });
});

describe('createDeathEnricher', () => {
  const alive = snap({ hp: 8, inCombat: true, inventory: { 'Bronze axe': 1, Logs: 3 } });

  test('a death at hp 0 waits for the respawn, then lists the lost items and the killer', () => {
    const enrich = createDeathEnricher();
    expect(enrich([], alive, 'Giant rat')).toEqual([]);
    expect(enrich([{ kind: 'death' }], { ...alive, hp: 0 }, undefined)).toEqual([]);
    expect(enrich([], { ...alive, hp: 10, inventory: { 'Bronze axe': 1 } }, undefined))
      .toEqual([{ kind: 'death', killer: 'Giant rat', lost: [{ name: 'Logs', count: 3 }] }]);
  });

  test('a death found at the respawn is enriched at once; other events pass', () => {
    const enrich = createDeathEnricher();
    enrich([], alive, undefined);
    const gain = { kind: 'item_gain' as const, items: [{ name: 'Coins', count: 1 }] };
    expect(enrich([{ kind: 'death' }, gain], { ...alive, hp: 10, inventory: { Coins: 1 } }, undefined))
      .toEqual([{ kind: 'death', lost: [{ name: 'Bronze axe', count: 1 }, { name: 'Logs', count: 3 }] }, gain]);
  });

  test('without a respawn the death posts after holdMs, with no lost items', () => {
    let t = 0;
    const enrich = createDeathEnricher({ holdMs: 1_000, now: () => t });
    enrich([], alive, 'Goblin');
    expect(enrich([{ kind: 'death' }], { ...alive, hp: 0 }, undefined)).toEqual([]);
    t = 1_000;
    expect(enrich([], { ...alive, hp: 0 }, undefined)).toEqual([{ kind: 'death', killer: 'Goblin' }]);
  });

  test('accounts for worn equipment and flushes pending death on reset', () => {
    const enrich = createDeathEnricher();
    const before = snap({ hp: 8, inventory: { Logs: 2 }, equipment: { 'Bronze axe': 1 } });
    enrich([], before, 'Goblin');
    expect(enrich([{ kind: 'death' }], { ...before, hp: 10, inventory: {}, equipment: {} }, undefined))
      .toEqual([{ kind: 'death', killer: 'Goblin', lost: [{ name: 'Bronze axe', count: 1 }, { name: 'Logs', count: 2 }] }]);

    const pendingEnrich = createDeathEnricher();
    expect(pendingEnrich([{ kind: 'death' }], { ...alive, hp: 0 }, 'Goblin')).toEqual([]);
    expect(pendingEnrich.flushAndReset()).toEqual([{ kind: 'death', killer: 'Goblin' }]);
    expect(pendingEnrich.flushAndReset()).toEqual([]);
  });

  test('suppresses duplicate death emissions for the same deathTick across ticks and flushAndReset', () => {
    let t = 0;
    const enrich = createDeathEnricher({ holdMs: 1_000, now: () => t });
    enrich([], snap({ hp: 10, deathTick: null }), 'Goblin');
    // Death arrives at hp: 0 with deathTick: 500 -> held pending.
    expect(enrich([{ kind: 'death' }], snap({ hp: 0, deathTick: 500 }), undefined)).toEqual([]);
    // Second death event for the same deathTick while still at hp: 0 does not reset or duplicate.
    t = 500;
    expect(enrich([{ kind: 'death' }], snap({ hp: 0, deathTick: 500 }), undefined)).toEqual([]);
    // Respawn emits it once and records deathTick 500.
    expect(enrich([], snap({ hp: 10, deathTick: 500, inventory: {} }), undefined)).toEqual([
      { kind: 'death', killer: 'Goblin', lost: [{ name: 'Logs', count: 2 }] },
    ]);
    // Duplicate death event with same deathTick 500 (even after flushAndReset) is suppressed.
    expect(enrich([{ kind: 'death' }], snap({ hp: 10, deathTick: 500 }), undefined)).toEqual([]);
    expect(enrich.flushAndReset()).toEqual([]);
    expect(enrich([{ kind: 'death' }], snap({ hp: 10, deathTick: 500 }), undefined)).toEqual([]);
    // A new deathTick (e.g. 600) is NOT suppressed.
    expect(enrich([{ kind: 'death' }], snap({ hp: 10, deathTick: 600 }), 'Rat')).toEqual([
      { kind: 'death', killer: 'Rat' },
    ]);
  });

  test('emits prior pending death before overwriting with a second death at hp <= 0', () => {
    const enrich = createDeathEnricher({ holdMs: 60_000, now: () => 0 });
    enrich([], snap({ hp: 10, deathTick: null }), 'Goblin');
    // First death at hp 0 held pending for tick 500.
    expect(enrich([{ kind: 'death' }], snap({ hp: 0, deathTick: 500 }), undefined)).toEqual([]);
    // Second death at hp 0 for tick 600 flushes tick 500 immediately and marks it emitted.
    expect(enrich([{ kind: 'death' }], snap({ hp: 0, deathTick: 600 }), 'Dragon')).toEqual([
      { kind: 'death', killer: 'Goblin' },
    ]);
    // Duplicate of tick 500 is now suppressed while still at hp 0.
    expect(enrich([{ kind: 'death' }], snap({ hp: 0, deathTick: 500 }), undefined)).toEqual([]);
    // Second pending death (600) emits cleanly on respawn (and duplicate 500 stays suppressed).
    expect(enrich([{ kind: 'death' }], snap({ hp: 10, deathTick: 500 }), undefined)).toEqual([
      { kind: 'death', killer: 'Dragon' },
    ]);
    expect(enrich.flushAndReset()).toEqual([]);
  });
});
