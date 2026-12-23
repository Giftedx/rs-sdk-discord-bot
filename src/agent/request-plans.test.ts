import { describe, expect, test } from 'bun:test';
import { requestedSteps } from './steps';
import { requestedWalk, requiresWalkMode } from './walk';

describe('requestedWalk', () => {
  test('a tile that the player forbids is never a destination', () => {
    for (const request of [
      'Walk to (3200, 3210). Do not go to (3205, 3215). No running.', 'Walk to (3200, 3210), not (3205, 3215). No running.',
      'Walk to (3200, 3210), avoid (3205, 3215). No running.', "Walk to (3200, 3210). Don't enter (3205, 3215). No running.",
    ]) expect({ request, plan: requestedWalk(request) }).toEqual({ request, plan: null });
    expect(requestedWalk('Walk to (3200, 3210), then (3205, 3215). No running.')?.steps).toHaveLength(2);
  });
  test('"running into" and "run out of" are no limit on running', () => {
    expect(requiresWalkMode('Walk to Falador without running into the dark wizards and buy a pickaxe')).toBe(false);
    expect(requiresWalkMode("Walk to Barbarian Village and fish trout, don't run out of feathers")).toBe(false);
    expect(requiresWalkMode('Walk to Falador without running')).toBe(true);
    expect(requiresWalkMode("Walk to Falador, don't run")).toBe(true);
  });
});

describe('requestedSteps', () => {
  const kinds = (request: string) => requestedSteps(request)?.map(s => s.kind) ?? null;
  test('a plan opens the bank before a transfer and closes it before gear', () => {
    expect(kinds('Walk to Varrock West bank and withdraw 10 coins')).toBeNull();
    expect(requestedSteps('Deposit 1 coin, then withdraw 1 coin, then close the bank', true)?.map(s => s.kind)).toEqual(['deposit', 'withdraw', 'close']);
    expect(requestedSteps('Deposit 1 coin, then withdraw 1 coin, then close the bank', true)?.map(s => s.kind)).toEqual(['deposit', 'withdraw', 'close']);
    expect(kinds('Withdraw 20 lobsters and equip my rune scimitar')).toBeNull();
    expect(kinds('Open the bank, withdraw 1 rune scimitar, equip my rune scimitar')).toBeNull();
    expect(kinds('Walk to Varrock West bank, open the bank, withdraw 10 coins, close the bank, equip my rune scimitar'))
      .toEqual(['walk', 'open', 'withdraw', 'close', 'equip']);
  });
  test('words that name no item leave the request to the agent', () => {
    for (const request of ['Take off all armour and put on monk robes', 'Equip best armour and wear rune scimitar', 'put on a helmet and take off the cape']) expect(kinds(request)).toBeNull();
    expect(kinds('take off the leather body and wear my monk robe')).toEqual(['unequip', 'equip']);
  });
  test('gems in the plural with no number are not one gem', () => {
    expect(kinds('Cut sapphires')).toBeNull();
    expect(kinds('Cut uncut rubies')).toBeNull();
    expect(kinds('Cut 3 sapphires')).toEqual(['craft', 'craft', 'craft']);
    expect(kinds('Cut a sapphire')).toEqual(['craft']);
    expect(kinds('make leather boots')).toEqual(['craft']);
  });
});
