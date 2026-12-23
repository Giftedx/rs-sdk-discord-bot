import { describe, expect, test } from 'bun:test';
import type { InstructionResult } from '../agent/loop';
import type { RunningInstruction } from './guild-context';
import { checkCompletion } from './request-outcome';

const done = { summary: 'I did it.', stopReason: 'finished', finishStatus: 'done' } as unknown as InstructionResult;
const check = (request: string, gainedItems: Record<string, number>, bank: RunningInstruction['bank'] = {}) =>
  checkCompletion(request, { gainedItems, bank } as unknown as RunningInstruction, null, null, () => 0, done);

describe('checkCompletion counts what a player asked for', () => {
  test('a place after the item is not a part of its name', () => {
    expect(check('Chop 20 oak logs near Draynor, then stop.', { 'Oak logs': 20 })).toBeNull();
    expect(check('mine 5 iron at Al Kharid', { 'Iron ore': 5 })).toBeNull();
    expect(check('chop 20 oak logs near Draynor', { 'Oak logs': 12 })?.summary).toContain('12 of the requested 20');
    expect(check('mine 5 iron in Varrock and bank them', { 'Iron ore': 5 })?.finishStatus).toBe('unverified');
    expect(check('get 20 oak logs near Draynor, then sell them', { 'Oak logs': 20 })?.finishStatus).toBe('unverified');
    expect(check('bank 20 oak logs in Varrock', {}, { first: new Map(), last: new Map([['Oak logs', 20]]) } as never)).toBeNull();
  });
  test('common verbs for a count use the items gained', () => {
    expect(check('fish 10 lobsters', { 'Raw lobster': 10 })).toBeNull();
    expect(check('cut 4 willow logs', { 'Willow logs': 4 })).toBeNull();
    expect(check('cook 3 lobsters', { Lobster: 3 })).toBeNull();
    expect(check('cook 3 lobsters', { 'Raw lobster': 3 })?.finishStatus).toBe('unverified');
    expect(check('smelt 5 bronze bars', { 'Bronze bar': 5 })).toBeNull();
    expect(check('smelt 5 bronze', { 'Bronze bar': 5 })).toBeNull();
    expect(check('get 7 eggs', { Egg: 6 })?.summary).toContain('6 of the requested 7');
    expect(check('get 5 kills', {})?.summary).not.toContain('items gained');
  });
  test('a method that nobody can check keeps the result unverified', () => {
    expect(check('chop 20 oak logs with a bronze axe', { 'Oak logs': 20 })?.finishStatus).toBe('unverified');
  });
});
