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
  expect(p.check({ type: 'walkTo' }, { jobActive: true, nowMs: 100 }).allow).toBe(true);
  expect(p.check({ type: 'walkTo' }, { jobActive: true, nowMs: 200 }).allow).toBe(true);
  expect(p.check({ type: 'say', message: 'hi' }, { jobActive: true, nowMs: 300 }).allow).toBe(true);
  expect(p.check({ type: 'walkTo' }, { jobActive: true, nowMs: 400 })).toEqual({ allow: false, reason: 'action_rate' });
  // Denied by action_rate must not burn chat_rate quota.
  expect(p.check({ type: 'say', message: 'hi' }, { jobActive: true, nowMs: 500 })).toEqual({ allow: false, reason: 'action_rate' });
  expect(p.check({ type: 'say', message: 'hi' }, { jobActive: true, nowMs: 60_200 }).allow).toBe(true);
});

test('validates optionIndex and locId bounds across action types', () => {
  const p = createActionPolicy();

  // Required optionIndex 1..5 (no default in Client.ts)
  for (const type of ['interactNpc', 'useInventoryItem', 'interactGroundItem']) {
    for (let opt = 1; opt <= 5; opt++) {
      expect(p.check({ type, optionIndex: opt }, on).allow).toBe(true);
    }
    for (const bad of [undefined, 0, -1, 6, 1.5, '1', Number.NaN, null]) {
      expect(p.check({ type, optionIndex: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
    }
  }

  // interactLoc requires both optionIndex 1..5 and locId 0..65535
  expect(p.check({ type: 'interactLoc', locId: 0, optionIndex: 1 }, on).allow).toBe(true);
  expect(p.check({ type: 'interactLoc', locId: 65535, optionIndex: 5 }, on).allow).toBe(true);
  for (const badOpt of [undefined, 0, -1, 6, 1.5, '1', Number.NaN]) {
    expect(p.check({ type: 'interactLoc', locId: 100, optionIndex: badOpt }, on)).toEqual({ allow: false, reason: 'malformed' });
  }
  for (const badLoc of [undefined, -1, 65536, 1.5, '100', Number.NaN, null]) {
    expect(p.check({ type: 'interactLoc', locId: badLoc, optionIndex: 1 }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'useItemOnLoc', locId: badLoc }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'spellOnLoc', locId: badLoc }, on)).toEqual({ allow: false, reason: 'malformed' });
  }
  expect(p.check({ type: 'useItemOnLoc', locId: 1234 }, on).allow).toBe(true);
  expect(p.check({ type: 'spellOnLoc', locId: 1234 }, on).allow).toBe(true);

  // Actions with safe default optionIndex = 1 in Client.ts allow undefined, reject 0/-1/non-int
  expect(p.check({ type: 'clickComponentWithOption', componentId: 100 }, on).allow).toBe(true);
  expect(p.check({ type: 'clickComponentWithOption', componentId: 100, optionIndex: 3 }, on).allow).toBe(true);
  expect(p.check({ type: 'useEquipmentItem', slot: 0 }, on).allow).toBe(true);
  expect(p.check({ type: 'useEquipmentItem', slot: 0, optionIndex: 2 }, on).allow).toBe(true);
  for (const bad of [0, -1, 6, 2.5, '1', Number.NaN, null]) {
    expect(p.check({ type: 'clickComponentWithOption', componentId: 100, optionIndex: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'useEquipmentItem', slot: 0, optionIndex: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
  }

  // clickDialogOption defaults to 0 (continue) in Client.ts
  expect(p.check({ type: 'clickDialogOption' }, on).allow).toBe(true);
  expect(p.check({ type: 'clickDialogOption', optionIndex: 0 }, on).allow).toBe(true);
  expect(p.check({ type: 'clickDialogOption', optionIndex: 3 }, on).allow).toBe(true);
  for (const bad of [-1, 1.5, '0', Number.NaN, null]) {
    expect(p.check({ type: 'clickDialogOption', optionIndex: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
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
  for (const bad of [1.5, Number.NaN, Infinity, -Infinity, '3200', null]) {
    expect(p.check({ type: 'walkTo', x: bad, z: 3200 }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'walkTo', x: 3200, z: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
  }

  expect(p.check({ type: 'dropItem', slot: 0 }, on).allow).toBe(true);
  expect(p.check({ type: 'bankWithdraw', slot: 100, amount: 1 }, on).allow).toBe(true);
  expect(p.check({ type: 'useItemOnItem', sourceSlot: 0, targetSlot: 27 }, on).allow).toBe(true);
  for (const bad of [-1, 65536, 1.5, '0', Number.NaN, Infinity, null]) {
    expect(p.check({ type: 'dropItem', slot: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'useItemOnItem', sourceSlot: bad, targetSlot: 1 }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'useItemOnItem', sourceSlot: 1, targetSlot: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
  }

  expect(p.check({ type: 'spellOnNpc', spellComponent: 1152 }, on).allow).toBe(true);
  expect(p.check({ type: 'spellOnLoc', locId: 100, spellComponent: 1152 }, on).allow).toBe(true);
  for (const bad of [-1, 65536, 1.5, '1152', Number.NaN, Infinity, null]) {
    expect(p.check({ type: 'spellOnNpc', spellComponent: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'spellOnItem', slot: 0, spellComponent: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'spellOnGroundItem', spellComponent: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'spellOnLoc', locId: 100, spellComponent: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
  }

  expect(p.check({ type: 'searchGE', query: '' }, on).allow).toBe(true);
  expect(p.check({ type: 'searchGE', query: 'a'.repeat(48) }, on).allow).toBe(true);
  for (const bad of [undefined, 123, null, 'a'.repeat(49)]) {
    expect(p.check({ type: 'searchGE', query: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
  }

  expect(p.check({ type: 'useItemOnLoc', locId: 100, itemSlot: 0 }, on).allow).toBe(true);
  expect(p.check({ type: 'useItemOnNpc', itemSlot: 27 }, on).allow).toBe(true);
  for (const bad of [-1, 65536, 1.5, '0', Number.NaN, Infinity, null]) {
    expect(p.check({ type: 'useItemOnLoc', locId: 100, itemSlot: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
    expect(p.check({ type: 'useItemOnNpc', itemSlot: bad }, on)).toEqual({ allow: false, reason: 'malformed' });
  }

  expect(p.check({ type: 'privateMessage', targetName: 'friend', message: 'hello' }, on).allow).toBe(true);
  for (const badTarget of [undefined, 123, null, {}]) {
    expect(p.check({ type: 'privateMessage', targetName: badTarget, message: 'hello' }, on)).toEqual({ allow: false, reason: 'malformed' });
  }
});
