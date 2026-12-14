import { expect, test } from 'bun:test';
import { dialogueData } from './dialogue';
import { validateCardData } from '../cards/schema';

const guard = { name: 'Pirate Guard', id: 799 };
const recentDialogs = [
  { tick: 12, observationId: 24, interfaceId: 4887, text: ['Pirate Guard', 'Hello', 'there!'] },
  { tick: 11, observationId: 23, interfaceId: 968, text: ['mybot1', 'Hello, mybot1'] },
  { tick: 10, observationId: 22, interfaceId: 2459, text: ['Select an Option', 'Buy'] },
  { tick: 9, observationId: 21, interfaceId: 4882, text: ['Guide', 'Earlier conversation'] },
];
const clean = (s: string) => s.replaceAll('mybot1', 'Adventurer');
const state = { tick: 13, revision: 25, recentDialogs, nearbyNpcs: [guard, guard] };

test('speech pages are chronological, cleaned and scoped to the running request', () => {
  const card = dialogueData(state, clean, { tick: 10, revision: 21 });
  expect(card?.lines).toEqual([
    { player: true, speaker: 'Adventurer', text: 'Hello, Adventurer' },
    { player: false, speaker: guard.name, text: 'Hello there!', npcId: guard.id },
  ]);
  expect(dialogueData(state, clean, state)).toBeNull();
  expect(dialogueData(state, clean, { tick: 11 })?.lines).toHaveLength(1);
  expect(dialogueData(state, clean)?.lines).toHaveLength(3);
  expect(dialogueData({ ...state, recentDialogs: [recentDialogs[2]] }, clean)).toBeNull();
});

test('no guessed portrait for ambiguous speakers and only six pages in a card', () => {
  const data = dialogueData({ ...state, nearbyNpcs: [guard, { ...guard, id: 99 }],
    recentDialogs: Array(10).fill(recentDialogs[0]) }, clean)!;
  expect(data.lines).toHaveLength(6);
  expect(data.lines[0].npcId).toBeUndefined();
  expect(validateCardData('dialogue', data)).toEqual(data);
  expect(() => validateCardData('dialogue', { lines: [] })).toThrow();
  expect(() => validateCardData('dialogue', { lines: Array(7).fill(data.lines[0]) })).toThrow();
  const line = { player: true, text: 'Hello', speaker: 'mybot1', npcId: 799 };
  expect(validateCardData('dialogue', { lines: [line] }).lines[0]).toEqual({ player: true, speaker: 'Adventurer', text: 'Hello' });
});
