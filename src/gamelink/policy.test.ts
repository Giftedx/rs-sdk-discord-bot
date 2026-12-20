import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createActionPolicy, ALLOWED_ACTION_TYPES, BLOCKED_ACTION_TYPES } from './policy';

const on = { jobActive: true, nowMs: 0 };

test('every action type of the pinned client is in exactly one list', () => {
  const src = readFileSync('vendor/rs-sdk/server/webclient/src/bot/ActionExecutor.ts', 'utf8');
  // Only the first `switch (action.type)` dispatches actions. A later switch only describes them.
  const marker = 'switch (action.type)';
  const start = src.indexOf(marker);
  const end = src.indexOf(marker, start + marker.length);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const types = [...src.slice(start, end).matchAll(/case '([A-Za-z]+)':/g)].map(m => m[1]);
  expect(types.length).toBeGreaterThan(30);
  for (const t of types)
    expect(ALLOWED_ACTION_TYPES.has(t) !== BLOCKED_ACTION_TYPES.has(t)).toBe(true);
  const all = new Set(types);
  for (const t of [...ALLOWED_ACTION_TYPES, ...BLOCKED_ACTION_TYPES]) expect(all.has(t)).toBe(true);
});
test('blocks direct player actions', () => {
  const p = createActionPolicy();
  expect(p.check({ type: 'interactPlayer' }, on)).toEqual({ allow: false, reason: 'blocked_type' });
  expect(p.check({ type: 'spellOnPlayer' }, on)).toEqual({ allow: false, reason: 'blocked_type' });
});
test('drops a type that is not in the allow list', () => {
  expect(createActionPolicy().check({ type: 'brandNewAction' }, on)).toEqual({ allow: false, reason: 'unknown_type' });
});
test('drops every action while no job runs', () => {
  expect(createActionPolicy().check({ type: 'walkTo' }, { jobActive: false, nowMs: 0 })).toEqual({ allow: false, reason: 'no_job' });
});
test('drops a say message that starts with ::', () => {
  expect(createActionPolicy().check({ type: 'say', message: '::give 995 1' }, on)).toEqual({ allow: false, reason: 'client_command' });
  expect(createActionPolicy().check({ type: 'say', message: '  ::x' }, on)).toEqual({ allow: false, reason: 'client_command' });
});
test('drops a private message that starts with ::, the check that holds where preflight cannot see the text', () => {
  // preflight reads the job's source only, and `sdk.dm(t, ':' + ':bank')` builds the text at run time.
  const p = createActionPolicy();
  expect(p.check({ type: 'privateMessage', targetName: 'friend', message: '::give 995 1' }, on)).toEqual({ allow: false, reason: 'client_command' });
  expect(p.check({ type: 'privateMessage', targetName: 'friend', message: '  ::x' }, on)).toEqual({ allow: false, reason: 'client_command' });
  expect(p.check({ type: 'privateMessage', targetName: 'friend', message: 'a ::x' }, on).allow).toBe(true);
});
test('limits chat to 6 messages per minute across say and privateMessage', () => {
  const p = createActionPolicy();
  for (let i = 0; i < 6; i++) expect(p.check({ type: 'say', message: 'hi' }, { jobActive: true, nowMs: i * 1000 }).allow).toBe(true);
  expect(p.check({ type: 'privateMessage', targetName: 'friend', message: 'hi' }, { jobActive: true, nowMs: 7000 })).toEqual({ allow: false, reason: 'chat_rate' });
  expect(p.check({ type: 'say', message: 'hi' }, { jobActive: true, nowMs: 61_000 }).allow).toBe(true);
});
test('drops a malformed action', () => {
  const p = createActionPolicy();
  for (const bad of [null, 'walkTo', 42, {}, { type: 7 }])
    expect(p.check(bad, on)).toEqual({ allow: false, reason: 'malformed' });
});
test('refuses a click on the logout button; other components pass', () => {
  const p = createActionPolicy();
  expect(p.check({ type: 'clickComponent', componentId: 2458 }, on)).toEqual({ allow: false, reason: 'logout_component' });
  expect(p.check({ type: 'clickComponentWithOption', componentId: 2458, optionIndex: 1 }, on)).toEqual({ allow: false, reason: 'logout_component' });
  // Only a plain whole number passes, so the check and the client see the same component.
  for (const odd of ['2458', 2458.5, -1, 70000, null, undefined]) expect(p.check({ type: 'clickComponent', componentId: odd }, on)).toEqual({ allow: false, reason: 'malformed' });
  expect(p.check({ type: 'clickComponent', componentId: 2459 }, on).allow).toBe(true);
});
test('validates wait.ticks, scan radius, and useInventoryItem.interfaceId bounds', () => {
  const p = createActionPolicy();
  expect(p.check({ type: 'wait' }, on).allow).toBe(true);
  expect(p.check({ type: 'wait', ticks: 1 }, on).allow).toBe(true);
  expect(p.check({ type: 'wait', ticks: 100 }, on).allow).toBe(true);
  for (const bad of [0, -1, 101, 1.5, '5', Number.NaN, null]) {
    expect(p.check({ type: 'wait', ticks: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
  }

  for (const scan of ['scanNearbyLocs', 'scanGroundItems']) {
    expect(p.check({ type: scan }, on).allow).toBe(true);
    expect(p.check({ type: scan, radius: 1 }, on).allow).toBe(true);
    expect(p.check({ type: scan, radius: 104 }, on).allow).toBe(true);
    for (const bad of [0, -2, 105, 2.5, '10', Number.NaN, null]) {
      expect(p.check({ type: scan, radius: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
    }
  }

  expect(p.check({ type: 'useInventoryItem', slot: 0, optionIndex: 1 }, on).allow).toBe(true);
  expect(p.check({ type: 'useInventoryItem', slot: 0, optionIndex: 1, interfaceId: 3214 }, on).allow).toBe(true);
  expect(p.check({ type: 'useInventoryItem', slot: 0, optionIndex: 1, interfaceId: 2458 }, on)).toEqual({ allow: false, reason: 'logout_component' });
  for (const bad of [-1, 70000, 1.5, '2458', null]) {
    expect(p.check({ type: 'useInventoryItem', slot: 0, optionIndex: 1, interfaceId: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
  }
});
test('limits total actions per minute and resets after 60 s', () => {
  const p = createActionPolicy({ actionsPerMinute: 3, chatPerMinute: 2 });
  expect(p.check({ type: 'walkTo', x: 3200, z: 3200 }, { jobActive: true, nowMs: 100 }).allow).toBe(true);
  expect(p.check({ type: 'walkTo', x: 3200, z: 3200 }, { jobActive: true, nowMs: 200 }).allow).toBe(true);
  expect(p.check({ type: 'say', message: 'hi' }, { jobActive: true, nowMs: 300 }).allow).toBe(true);
  expect(p.check({ type: 'walkTo', x: 3200, z: 3200 }, { jobActive: true, nowMs: 400 })).toEqual({ allow: false, reason: 'action_rate' });
  // Denied by action_rate must not burn chat_rate quota.
  expect(p.check({ type: 'say', message: 'hi' }, { jobActive: true, nowMs: 500 })).toEqual({ allow: false, reason: 'action_rate' });
  expect(p.check({ type: 'say', message: 'hi' }, { jobActive: true, nowMs: 60_200 }).allow).toBe(true);
});

test('validates optionIndex and locId bounds across action types', () => {
  const p = createActionPolicy();

  // Required optionIndex 1..5 (no default in Client.ts)
  const requiredOptionCases: Record<string, Record<string, unknown>> = {
    interactNpc: { npcIndex: 0 },
    useInventoryItem: { slot: 0 },
    interactGroundItem: { x: 3200, z: 3200, itemId: 995 },
  };
  for (const [type, base] of Object.entries(requiredOptionCases)) {
    for (let opt = 1; opt <= 5; opt++) {
      expect(p.check({ type, ...base, optionIndex: opt }, on).allow).toBe(true);
    }
    for (const bad of [undefined, 0, -1, 6, 1.5, '1', Number.NaN, null]) {
      expect(p.check({ type, ...base, optionIndex: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
    }
  }

  // interactLoc requires x, z, optionIndex 1..5, and locId 0..65535
  expect(p.check({ type: 'interactLoc', x: 3200, z: 3200, locId: 0, optionIndex: 1 }, on).allow).toBe(true);
  expect(p.check({ type: 'interactLoc', x: 3200, z: 3200, locId: 65535, optionIndex: 5 }, on).allow).toBe(true);
  for (const badOpt of [undefined, 0, -1, 6, 1.5, '1', Number.NaN]) {
    expect(p.check({ type: 'interactLoc', x: 3200, z: 3200, locId: 100, optionIndex: badOpt }, on)).toEqual({ allow: false, reason: 'malformed' });
  }
  for (const badLoc of [undefined, -1, 65536, 1.5, '100', Number.NaN, null]) {
    expect(p.check({ type: 'interactLoc', x: 3200, z: 3200, locId: badLoc, optionIndex: 1 }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'useItemOnLoc', itemSlot: 0, x: 3200, z: 3200, locId: badLoc }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'spellOnLoc', x: 3200, z: 3200, locId: badLoc, spellComponent: 1152 }, on)).toEqual({ allow: false, reason: 'malformed' });
  }
  expect(p.check({ type: 'useItemOnLoc', itemSlot: 0, x: 3200, z: 3200, locId: 1234 }, on).allow).toBe(true);
  expect(p.check({ type: 'spellOnLoc', x: 3200, z: 3200, locId: 1234, spellComponent: 1152 }, on).allow).toBe(true);

  // Actions with safe default optionIndex = 1 in Client.ts allow undefined, reject 0/-1/non-int
  expect(p.check({ type: 'clickComponentWithOption', componentId: 100 }, on).allow).toBe(true);
  expect(p.check({ type: 'clickComponentWithOption', componentId: 100, optionIndex: 3 }, on).allow).toBe(true);
  expect(p.check({ type: 'useEquipmentItem', slot: 0 }, on).allow).toBe(true);
  expect(p.check({ type: 'useEquipmentItem', slot: 0, optionIndex: 2 }, on).allow).toBe(true);
  for (const bad of [0, -1, 6, 2.5, '1', Number.NaN, null]) {
    expect(p.check({ type: 'clickComponentWithOption', componentId: 100, optionIndex: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'useEquipmentItem', slot: 0, optionIndex: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
  }

  // clickDialogOption defaults to 0 (continue) in Client.ts and validates optional guard
  expect(p.check({ type: 'clickDialogOption' }, on).allow).toBe(true);
  expect(p.check({ type: 'clickDialogOption', optionIndex: 0 }, on).allow).toBe(true);
  expect(p.check({ type: 'clickDialogOption', optionIndex: 3, guard: { pageId: 'sess:1', componentId: 4900 } }, on).allow).toBe(true);
  for (const bad of [-1, 1.5, '0', Number.NaN, null]) {
    expect(p.check({ type: 'clickDialogOption', optionIndex: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
  }
  for (const badGuard of [null, 'p1', [], {}, { pageId: '', componentId: 10 }, { pageId: 123, componentId: 10 }, { pageId: 'p1', componentId: -1 }, { pageId: 'p1', componentId: 70000 }, { pageId: 'p1' }]) {
    expect(p.check({ type: 'clickDialogOption', optionIndex: 1, guard: badGuard }, on)).toEqual({ allow: false, reason: 'malformed' });
  }
});

test('validates amount, count dialog, tab, prayer, walkTo coords, slots, spellComponent, and searchGE bounds', () => {
  const p = createActionPolicy();

  for (const type of ['bankDeposit', 'bankWithdraw']) {
    for (const ok of [-1, 1, 5, 10, 100, 2147483647]) {
      expect(p.check({ type, slot: 0, amount: ok }, on).allow).toBe(true);
    }
    for (const bad of [undefined, 0, -2, -2147483649, 2147483648, 1.5, '10', Number.NaN, Infinity, null]) {
      expect(p.check({ type, slot: 0, amount: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
    }
  }

  for (const ok of [-2147483648, -1, 0, 1, 2147483647]) {
    expect(p.check({ type: 'submitCountDialog', value: ok }, on).allow).toBe(true);
  }
  for (const bad of [undefined, -2147483649, 2147483648, 1.5, '5', Number.NaN, Infinity, null]) {
    expect(p.check({ type: 'submitCountDialog', value: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
  }

  for (let tab = 0; tab <= 13; tab++) {
    expect(p.check({ type: 'setTab', tabIndex: tab }, on).allow).toBe(true);
  }
  for (const bad of [undefined, -1, 14, 1.5, '3', Number.NaN, Infinity, null]) {
    expect(p.check({ type: 'setTab', tabIndex: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
  }

  for (let prayer = 0; prayer <= 14; prayer++) {
    expect(p.check({ type: 'togglePrayer', prayerIndex: prayer }, on).allow).toBe(true);
  }
  for (const bad of [undefined, -1, 15, 1.5, '0', Number.NaN, Infinity, null]) {
    expect(p.check({ type: 'togglePrayer', prayerIndex: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
  }

  expect(p.check({ type: 'walkTo', x: 3200, z: 3200 }, on).allow).toBe(true);
  expect(p.check({ type: 'walkTo', x: 3200, z: 3200, running: true }, on).allow).toBe(true);
  for (const bad of [undefined, 1.5, Number.NaN, Infinity, -Infinity, '3200', null]) {
    expect(p.check({ type: 'walkTo', x: bad, z: 3200 }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'walkTo', x: 3200, z: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
  }
  for (const badRun of ['true', 1, null]) {
    expect(p.check({ type: 'walkTo', x: 3200, z: 3200, running: badRun }, on)).toEqual({ allow: false, reason: 'malformed' });
  }

  expect(p.check({ type: 'dropItem', slot: 0 }, on).allow).toBe(true);
  expect(p.check({ type: 'dropItem', slot: 27 }, on).allow).toBe(true);
  expect(p.check({ type: 'bankWithdraw', slot: 100, amount: 1 }, on).allow).toBe(true);
  expect(p.check({ type: 'useItemOnItem', sourceSlot: 0, targetSlot: 27 }, on).allow).toBe(true);
  for (const bad of [undefined, -1, 28, 65536, 1.5, '0', Number.NaN, Infinity, null]) {
    expect(p.check({ type: 'dropItem', slot: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'useItemOnItem', sourceSlot: bad, targetSlot: 1 }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'useItemOnItem', sourceSlot: 1, targetSlot: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
  }

  expect(p.check({ type: 'spellOnNpc', npcIndex: 0, spellComponent: 1152 }, on).allow).toBe(true);
  expect(p.check({ type: 'spellOnLoc', x: 3200, z: 3200, locId: 100, spellComponent: 1152 }, on).allow).toBe(true);
  expect(p.check({ type: 'spellOnGroundItem', x: 3200, z: 3200, itemId: 995, spellComponent: 1152 }, on).allow).toBe(true);
  for (const bad of [undefined, -1, 65536, 1.5, '1152', Number.NaN, Infinity, null]) {
    expect(p.check({ type: 'spellOnNpc', npcIndex: 0, spellComponent: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'spellOnItem', slot: 0, spellComponent: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'spellOnGroundItem', x: 3200, z: 3200, itemId: 995, spellComponent: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'spellOnLoc', x: 3200, z: 3200, locId: 100, spellComponent: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
  }

  expect(p.check({ type: 'searchGE', query: '' }, on).allow).toBe(true);
  expect(p.check({ type: 'searchGE', query: 'a'.repeat(48) }, on).allow).toBe(true);
  for (const bad of [undefined, 123, null, 'a'.repeat(49)]) {
    expect(p.check({ type: 'searchGE', query: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
  }

  expect(p.check({ type: 'useItemOnLoc', locId: 100, x: 3200, z: 3200, itemSlot: 0 }, on).allow).toBe(true);
  expect(p.check({ type: 'useItemOnNpc', npcIndex: 5, itemSlot: 27 }, on).allow).toBe(true);
  for (const bad of [undefined, -1, 28, 65536, 1.5, '0', Number.NaN, Infinity, null]) {
    expect(p.check({ type: 'useItemOnLoc', locId: 100, x: 3200, z: 3200, itemSlot: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'useItemOnNpc', npcIndex: 5, itemSlot: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
  }

  expect(p.check({ type: 'privateMessage', targetName: 'friend', message: 'hello' }, on).allow).toBe(true);
  for (const badTarget of [undefined, 123, null, {}]) {
    expect(p.check({ type: 'privateMessage', targetName: badTarget, message: 'hello' }, on)).toEqual({ allow: false, reason: 'malformed' });
  }
});

test('F-001: enforces mandatory parameters and exact bounds for every allowed action type', () => {
  const p = createActionPolicy({ actionsPerMinute: 1000 });

  // No-arg allowed actions
  for (const type of ['none', 'closeShop', 'closeModal', 'acceptCharacterDesign', 'randomizeCharacterDesign']) {
    expect(p.check({ type }, on).allow).toBe(true);
    expect(p.check({ type, reason: 'ok' }, on).allow).toBe(true);
    expect(p.check({ type, reason: 123 }, on)).toEqual({ allow: false, reason: 'malformed' });
  }

  // NPC index required (0..65535)
  expect(p.check({ type: 'talkToNpc', npcIndex: 0 }, on).allow).toBe(true);
  for (const bad of [undefined, -1, 65536, 1.5, '0', null]) {
    expect(p.check({ type: 'talkToNpc', npcIndex: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'interactNpc', npcIndex: bad, optionIndex: 1 }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'useItemOnNpc', itemSlot: 0, npcIndex: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'spellOnNpc', npcIndex: bad, spellComponent: 1152 }, on)).toEqual({ allow: false, reason: 'malformed' });
  }

  // Loc/GroundItem x, z, itemId required
  expect(p.check({ type: 'pickupItem', x: 3200, z: 3200, itemId: 995 }, on).allow).toBe(true);
  for (const badCoord of [undefined, -1, 65536, 1.5, '3200', null]) {
    expect(p.check({ type: 'pickupItem', x: badCoord, z: 3200, itemId: 995 }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'pickupItem', x: 3200, z: badCoord, itemId: 995 }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'interactLoc', x: badCoord, z: 3200, locId: 100, optionIndex: 1 }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'useItemOnLoc', itemSlot: 0, x: 3200, z: badCoord, locId: 100 }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'spellOnGroundItem', x: badCoord, z: 3200, itemId: 995, spellComponent: 1152 }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'spellOnLoc', x: 3200, z: badCoord, locId: 100, spellComponent: 1152 }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'interactGroundItem', x: badCoord, z: 3200, itemId: 995, optionIndex: 3 }, on)).toEqual({ allow: false, reason: 'malformed' });
  }
  for (const badId of [undefined, -1, 65536, 1.5, '995', null]) {
    expect(p.check({ type: 'pickupItem', x: 3200, z: 3200, itemId: badId }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'spellOnGroundItem', x: 3200, z: 3200, itemId: badId, spellComponent: 1152 }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'interactGroundItem', x: 3200, z: 3200, itemId: badId, optionIndex: 3 }, on)).toEqual({ allow: false, reason: 'malformed' });
  }

  // Backpack 0..27 vs equipment 0..13 vs foreign interfaceId slot
  for (const badSlot of [undefined, -1, 28, 1.5, '0', null]) {
    expect(p.check({ type: 'useInventoryItem', slot: badSlot, optionIndex: 1 }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'spellOnItem', slot: badSlot, spellComponent: 1162 }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'bankDeposit', slot: badSlot, amount: 1 }, on)).toEqual({ allow: false, reason: 'malformed' });
  }
  expect(p.check({ type: 'useInventoryItem', slot: 40, optionIndex: 1, interfaceId: 5382 }, on).allow).toBe(true);
  expect(p.check({ type: 'useEquipmentItem', slot: 13 }, on).allow).toBe(true);
  for (const badEquip of [undefined, -1, 14, 1.5, '0', null]) {
    expect(p.check({ type: 'useEquipmentItem', slot: badEquip }, on)).toEqual({ allow: false, reason: 'malformed' });
  }

  // Shop buy/sell: slot (uint16) + amount (1..0x7fffffff)
  for (const type of ['shopBuy', 'shopSell']) {
    expect(p.check({ type, slot: 0, amount: 1 }, on).allow).toBe(true);
    expect(p.check({ type, slot: 39, amount: 0x7fffffff }, on).allow).toBe(true);
    for (const badAmt of [undefined, -1, 0, 0x80000000, 1.5, '5', null]) {
      expect(p.check({ type, slot: 0, amount: badAmt }, on)).toEqual({ allow: false, reason: 'malformed' });
    }
    for (const badSlot of [undefined, -1, 65536, 1.5, '0', null]) {
      expect(p.check({ type, slot: badSlot, amount: 1 }, on)).toEqual({ allow: false, reason: 'malformed' });
    }
  }

  // setCombatStyle 0..3 & setSpecialAttack boolean
  for (let style = 0; style <= 3; style++) {
    expect(p.check({ type: 'setCombatStyle', style }, on).allow).toBe(true);
  }
  for (const badStyle of [undefined, -1, 4, 1.5, '0', null]) {
    expect(p.check({ type: 'setCombatStyle', style: badStyle }, on)).toEqual({ allow: false, reason: 'malformed' });
  }
  expect(p.check({ type: 'setSpecialAttack', on: true }, on).allow).toBe(true);
  expect(p.check({ type: 'setSpecialAttack', on: false }, on).allow).toBe(true);
  for (const badOn of [undefined, 1, 0, 'true', null]) {
    expect(p.check({ type: 'setSpecialAttack', on: badOn }, on)).toEqual({ allow: false, reason: 'malformed' });
  }

  // Non-object / array inputs rejected
  expect(p.check([], on)).toEqual({ allow: false, reason: 'malformed' });
});

test('refuses oversized or control-character chat text, recipient names and reasons', () => {
  const p = createActionPolicy({ chatPerMinute: 1000, actionsPerMinute: 1000 });
  // Chat text: up to 512 characters, above the wire ceiling of ~509 (engine WorldConfig.ts), so
  // every chunk the SDK's say()/dm() makes still passes.
  expect(p.check({ type: 'say', message: 'x'.repeat(512) }, on).allow).toBe(true);
  expect(p.check({ type: 'privateMessage', targetName: 'friend', message: 'x'.repeat(512) }, on).allow).toBe(true);
  for (const bad of ['x'.repeat(513), 'x'.repeat(15_000), 'line1\nline2', 'a\rb', 'a\u0000b', 'a\u2028b', 'a\u0085b']) {
    expect(p.check({ type: 'say', message: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'privateMessage', targetName: 'friend', message: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
  }
  // A command stays a command, whatever its length.
  expect(p.check({ type: 'say', message: `::${'x'.repeat(600)}` }, on)).toEqual({ allow: false, reason: 'client_command' });
  // Recipient: an account name has at most 12 characters.
  expect(p.check({ type: 'privateMessage', targetName: 'a'.repeat(12), message: 'hi' }, on).allow).toBe(true);
  for (const bad of ['a'.repeat(13), 'a'.repeat(30_000), 'fr\niend', 'fr\u0000end']) {
    expect(p.check({ type: 'privateMessage', targetName: bad, message: 'hi' }, on)).toEqual({ allow: false, reason: 'malformed' });
  }
  // Reason, on every action type: at most 256 characters, no control characters.
  expect(p.check({ type: 'walkTo', x: 3200, z: 3200, reason: 'r'.repeat(256) }, on).allow).toBe(true);
  expect(p.check({ type: 'wait', reason: 'SDK' }, on).allow).toBe(true);
  for (const bad of ['r'.repeat(257), 'r'.repeat(60_000), 'SDK\n[Gateway] forged', 'a\u007fb']) {
    expect(p.check({ type: 'walkTo', x: 3200, z: 3200, reason: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'none', reason: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
  }
});

// Both texts go to the third-party gateway as is, like chat and reasons: a line break or another
// control character could forge a line in a gateway log.
test('refuses control-character or oversized searchGE queries and dialog page ids', () => {
  const p = createActionPolicy({ actionsPerMinute: 1000 });
  const dialog = (pageId: unknown) => ({ type: 'clickDialogOption', optionIndex: 1, guard: { pageId, componentId: 4900 } });
  // searchGE query: at most 48 characters.
  expect(p.check({ type: 'searchGE', query: 'rune scimitar' }, on).allow).toBe(true);
  expect(p.check({ type: 'searchGE', query: 'q'.repeat(48) }, on).allow).toBe(true);
  for (const bad of ['q'.repeat(49), 'logs\nforged line', 'a\rb', 'a\u0001b', 'a\u0000b', 'a\u007fb', 'a\u0085b', 'a\u2028b']) {
    expect(p.check({ type: 'searchGE', query: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
  }
  // Dialog page id: 1 to 256 characters.
  expect(p.check(dialog('sess:1'), on).allow).toBe(true);
  expect(p.check(dialog('p'.repeat(256)), on).allow).toBe(true);
  for (const bad of ['', 'p'.repeat(257), 'a\nb', 'a\rb', 'a\u0001b', 'a\u0000b', 'a\u007fb', 'a\r\nb\u2028c']) {
    expect(p.check(dialog(bad), on)).toEqual({ allow: false, reason: 'malformed' });
  }
});

test('M8: circular rate-limit buffer guards cap <= 0, wraps cleanly, and resets on backward clock', () => {
  const zeroChat = createActionPolicy({ chatPerMinute: 0, actionsPerMinute: 5 });
  expect(zeroChat.check({ type: 'say', message: 'hi' }, on)).toEqual({ allow: false, reason: 'chat_rate' });
  expect(zeroChat.check({ type: 'walkTo', x: 3200, z: 3200 }, on).allow).toBe(true);

  const negAct = createActionPolicy({ chatPerMinute: 2, actionsPerMinute: -1 });
  expect(negAct.check({ type: 'walkTo', x: 3200, z: 3200 }, on)).toEqual({ allow: false, reason: 'action_rate' });

  const p = createActionPolicy({ actionsPerMinute: 3, chatPerMinute: 2 });
  // Fill window at t=100_000..100_200
  expect(p.check({ type: 'walkTo', x: 1, z: 1 }, { jobActive: true, nowMs: 100_000 }).allow).toBe(true);
  expect(p.check({ type: 'walkTo', x: 1, z: 1 }, { jobActive: true, nowMs: 100_100 }).allow).toBe(true);
  expect(p.check({ type: 'walkTo', x: 1, z: 1 }, { jobActive: true, nowMs: 100_200 }).allow).toBe(true);
  expect(p.check({ type: 'walkTo', x: 1, z: 1 }, { jobActive: true, nowMs: 100_300 })).toEqual({ allow: false, reason: 'action_rate' });

  // Wrap around after 60s expiry
  expect(p.check({ type: 'walkTo', x: 1, z: 1 }, { jobActive: true, nowMs: 160_000 }).allow).toBe(true);
  expect(p.check({ type: 'walkTo', x: 1, z: 1 }, { jobActive: true, nowMs: 160_100 }).allow).toBe(true);
  expect(p.check({ type: 'walkTo', x: 1, z: 1 }, { jobActive: true, nowMs: 160_200 }).allow).toBe(true);
  expect(p.check({ type: 'walkTo', x: 1, z: 1 }, { jobActive: true, nowMs: 160_250 })).toEqual({ allow: false, reason: 'action_rate' });

  // Backward clock jump does not permanently pin quota
  expect(p.check({ type: 'walkTo', x: 1, z: 1 }, { jobActive: true, nowMs: 50_000 }).allow).toBe(true);
});
