import { describe, expect, test } from 'bun:test';
import type { InstructionResult } from '../agent/loop';
import type { RunningInstruction } from './guild-context';
import type { CompactState } from '../events/compact';
import { addStepProgress, checkCompletion, type StepProgress } from './request-outcome';

const done = { summary: 'I did it.', stopReason: 'finished', finishStatus: 'done' } as unknown as InstructionResult;
const noQuests = { count: () => 0, state: () => null };
const check = (request: string, gainedItems: Record<string, number>, bank: RunningInstruction['bank'] = {}) =>
  checkCompletion(request, { gainedItems, bank } as unknown as RunningInstruction, null, null, noQuests, done);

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

// The shapes of real requests that ended as "unverified" on a live server in December 2026.
describe('checkCompletion proves the short requests that players write', () => {
  const at = (x: number, z: number, inventory: Record<string, number> = {}, plane = 0) =>
    ({ x, z, plane, inventory, slots: Object.keys(inventory).length, skills: {} }) as unknown as CompactState;
  const run = (request: string, cur: Partial<RunningInstruction>, after: CompactState | null, quests = 0, earlier?: StepProgress) =>
    checkCompletion(request, { gainedItems: {}, bank: {}, ...cur } as unknown as RunningInstruction, null, after, { ...noQuests, count: () => quests }, done, earlier);

  test('going to a bank needs the account to end at that bank', () => {
    expect(run('go to bank', {}, at(3185, 3440))).toBeNull();
    expect(run('Can you go to the nearest bank?', {}, at(3190, 3436))).toBeNull();
    expect(run('walk to varrock west bank', {}, at(3185, 3440))).toBeNull();
    expect(run('walk to varrock west bank', {}, at(3254, 3420))?.summary).toContain('not at the requested bank');
    expect(run("go to seers bank", {}, at(2727, 3493))).toBeNull();
    expect(run('go to draynor village bank', {}, at(3092, 3243))).toBeNull();
    expect(run('go to bank', {}, at(3222, 3218))?.finishStatus).toBe('unverified');
    expect(run('go to bank', {}, at(3185, 3440, {}, 1))?.finishStatus).toBe('unverified');
    expect(run('go to the atlantis bank', {}, at(3185, 3440))?.finishStatus).toBe('unverified');
    expect(run('go to bank', {}, null)?.finishStatus).toBe('unverified');
  });

  test('banking without a count needs more in the bank and none in the backpack', () => {
    const bank = { first: new Map([['Oak logs', 1]]), last: new Map([['Oak logs', 21], ['Coins', 5]]) };
    expect(run('bank everything', { bank }, at(0, 0))).toBeNull();
    expect(run('bank all of your items in varrock', { bank }, at(0, 0))).toBeNull();
    expect(run('deposit the oak logs', { bank }, at(0, 0, { 'Bronze axe': 1 }))).toBeNull();
    expect(run('bank everything', { bank }, at(0, 0, { 'Bronze axe': 1 }))?.summary).toContain('still holds 1 used slots');
    expect(run('bank the oak logs', { bank }, at(0, 0, { 'Oak logs': 3 }))?.summary).toContain('still holds 3 of them');
    expect(run('bank everything', {}, at(0, 0))?.finishStatus).toBe('unverified');
    expect(run('bank the lobsters', { bank }, at(0, 0))?.finishStatus).toBe('unverified');
    expect(run('bank and then check your slayer task', { bank }, at(0, 0))?.finishStatus).toBe('unverified');
  });

  test('a Slayer task needs the words of the game, in the right order', () => {
    expect(run('get a new slayer task', { slayer: ['assigned'] }, null)).toBeNull();
    expect(run('get a slayer task', {}, null)?.summary).toContain('did not see a Slayer Master');
    expect(run('go finish your slayer task', { slayer: ['done'] }, null)).toBeNull();
    expect(run('finish your slayer task', { slayer: ['assigned'] }, null)?.summary).toContain('ends a Slayer task');
    expect(run('get a new task and complete it', { slayer: ['assigned', 'done'] }, null)).toBeNull();
    expect(run('get a new task and complete it', { slayer: ['done', 'assigned'] }, null)?.finishStatus).toBe('unverified');
    const earlier = addStepProgress(undefined, { slayer: ['assigned'] });
    expect(run('get a new task and complete it', { slayer: ['done'] }, null, 0, earlier)).toBeNull();
    expect(run('finish the task', { slayer: ['done'] }, null)?.finishStatus).toBe('unverified');
  });

  test('"more", "another" and "the" quest use the quest messages of the request', () => {
    expect(run('complete 4 more quests', {}, null, 4)).toBeNull();
    expect(run('complete 4 more quests', {}, null, 3)?.summary).toContain('3 of 4');
    expect(run('do another quest', {}, null, 1)).toBeNull();
    expect(run('finish the quest', {}, null, 1)).toBeNull();
    expect(run('finish the quest', {}, null, 0)?.finishStatus).toBe('unverified');
  });

  test('the quest list of the game decides about a quest with a name', () => {
    const ask = (request: string, stage: 'new' | 'started' | 'done' | null) =>
      checkCompletion(request, { gainedItems: {}, bank: {} } as unknown as RunningInstruction, null, null,
        { count: () => 0, state: name => (/^(?:the )?biohazard(?: quest)?$/.test(name) ? stage : null) }, done);
    expect(ask('Finish the Biohazard quest', 'done')).toBeNull();
    expect(ask('complete biohazard', 'started')).toMatchObject({ finishStatus: 'unsuccessful', summary: expect.stringContaining('started, but not finished') });
    expect(ask('start the biohazard quest', 'started')).toBeNull();
    expect(ask('start biohazard', 'new')?.finishStatus).toBe('unsuccessful');
    expect(ask('complete biohazard', null)?.finishStatus).toBe('unverified');
    expect(ask('complete biohazard and sell the loot', 'done')?.finishStatus).toBe('unverified');
  });

  test('the report of the agent comes first, then what the bot could not check', () => {
    expect(run('repair the bridge', {}, null)?.summary).toBe('I did it.\nI could not check this in the game.');
    const bare = { ...done, summary: 'Done.' } as InstructionResult;
    expect(checkCompletion('repair the bridge', { gainedItems: {}, bank: {} } as unknown as RunningInstruction, null, null, noQuests, bare)?.summary).toBe('I could not check this in the game.');
  });
});
