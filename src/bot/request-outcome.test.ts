import { describe, expect, test } from 'bun:test';
import type { InstructionResult } from '../agent/loop';
import type { RunningInstruction } from './guild-context';
import type { CompactState } from '../events/compact';
import { diffStates } from '../events/diff';
import { TRAIL_MAX, type Deeds } from './deeds';
import { observeBank, type BankObservations } from './receipt';
import { addStepProgress, judgeRequest, type StepProgress } from './request-outcome';

const checkCompletion = (...args: Parameters<typeof judgeRequest>) => judgeRequest(...args).correction;

const done = { summary: 'I did it.', stopReason: 'finished', finishStatus: 'done' } as unknown as InstructionResult;
const noQuests = { count: () => 0, state: () => null };
const check = (request: string, gainedItems: Record<string, number>, bank: RunningInstruction['bank'] = {}) =>
  checkCompletion(request, { gainedItems, bank } as unknown as RunningInstruction, null, null, noQuests, done);

describe('checkCompletion counts what a player asked for', () => {
  test('a place after the item is not a part of its name', () => {
    expect(check('Chop 20 oak logs near Draynor, then stop.', { 'Oak logs': 20 })).toBeNull();
    expect(check('mine 5 iron at Al Kharid', { 'Iron ore': 5 })).toBeNull();
    expect(check('chop 20 oak logs near Draynor', { 'Oak logs': 12 })?.summary).toContain('12 of 20 new oak logs');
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
    expect(check('get 7 eggs', { Egg: 6 })?.summary).toContain('6 of 7 new eggs');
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
    expect(run('walk to varrock west bank', {}, at(3254, 3420))?.summary).toContain('not at the bank you asked for');
    expect(run("go to seers bank", {}, at(2727, 3493))).toBeNull();
    expect(run('go to draynor village bank', {}, at(3092, 3243))).toBeNull();
    expect(run('go to bank', {}, at(3222, 3218))?.finishStatus).toBe('unverified');
    expect(run('go to bank', {}, at(3185, 3440, {}, 1))?.finishStatus).toBe('unverified');
    expect(run('walk to the bank in Draynor', {}, at(3092, 3243))).toBeNull();
    expect(run('walk to the bank in Draynor', {}, at(3185, 3440))?.summary).toContain('not at the bank you asked for');
    expect(run('go to the atlantis bank', {}, at(3185, 3440))?.finishStatus).toBe('unverified');
    expect(run('go to bank', {}, null)?.finishStatus).toBe('unverified');
  });

  test('banking without a count needs more in the bank and none in the backpack', () => {
    const bank = { first: new Map([['Oak logs', 1]]), last: new Map([['Oak logs', 21], ['Coins', 5]]) };
    expect(run('bank everything', { bank }, at(0, 0))).toBeNull();
    expect(run('bank all of your items in varrock', { bank }, at(0, 0))).toBeNull();
    expect(run('deposit the oak logs', { bank }, at(0, 0, { 'Bronze axe': 1 }))).toBeNull();
    expect(run('bank everything', { bank }, at(0, 0, { 'Bronze axe': 1 }))?.summary).toContain('still holds 1 used slot.');
    expect(run('bank the oak logs', { bank }, at(0, 0, { 'Oak logs': 3 }))?.summary).toContain('still holds 3 of them');
    expect(run('bank everything', {}, at(0, 0))?.finishStatus).toBe('unverified');
    expect(run('bank the lobsters', { bank }, at(0, 0))?.finishStatus).toBe('unverified');
    expect(run('bank and then check your slayer task', { bank }, at(0, 0))).toBeNull();
    expect(run('bank and then check your slayer task', {}, at(0, 0))?.finishStatus).toBe('unverified');
    expect(run('bank everything in pack and worn', { bank }, at(0, 0))).toBeNull();
    expect(run('bank everything in pack and worn', { bank }, { ...at(0, 0), equipment: { 'Iron helm': 1 } })?.summary).toContain('still holds 1');
  });

  // What the bot saw at the bank, in order: is it open, what is in it and what is in the backpack. The first look is from before the work.
  const looks = (...seen: [open: boolean, bank: Record<string, number>, bag: Record<string, number>][]): BankObservations => {
    const bank: BankObservations = {};
    const items = (of: Record<string, number>) => Object.entries(of).map(([name, count], slot) => ({ slot, id: slot, name, count }));
    seen.forEach(([isOpen, inBank, bag], i) => observeBank(bank, { bank: { isOpen, items: items(inBank) }, inventory: items(bag) } as never, i === 0));
    return bank;
  };
  const proofOf = (request: string, cur: Partial<RunningInstruction>, after: CompactState, before: CompactState | null = null) =>
    judgeRequest(request, { gainedItems: {}, bank: {}, ...cur } as unknown as RunningInstruction, before, after, noQuests, done).proof.map(p => p.state + ': ' + p.text);

  test('each step is judged at the time when it ended, not by the backpack at the end of the request', () => {
    const [start, all] = [{ Coins: 5 }, { Coins: 5, Shrimps: 3, 'Bronze axe': 1 }];
    const bag = { Shrimps: 3, 'Bronze axe': 1 };
    const chopped = { gainedItems: { 'Oak logs': 10 } };
    const end = at(3222, 3218, { 'Oak logs': 10 });
    // The bot sees the open bank with an empty backpack, or it sees the bank only after the visit.
    for (const open of [true, false]) {
      const cur = { ...chopped, bank: looks([false, start, bag], [open, all, {}], [false, all, { 'Oak logs': 10 }]) };
      expect(run('bank everything, then chop 10 oak logs', cur, end)).toBeNull();
      expect(proofOf('bank everything, then chop 10 oak logs', cur, end)).toEqual(['yes: Bank: 2 kinds of items added', 'yes: Oak logs +10']);
      // The bank visit can be in an earlier step of the request.
      expect(run('bank everything, then chop 10 oak logs', chopped, end, 0, addStepProgress(undefined, { bank: cur.bank }))).toBeNull();
      // Alone, the same step still needs an empty backpack at the end.
      expect(run('bank everything', cur, end)?.summary).toContain('still holds 1 used slot.');
    }
    expect(run('bank everything, then chop 10 oak logs', { ...chopped, bank: looks([false, start, bag], [true, { ...start, Shrimps: 3 }, { 'Bronze axe': 1 }]) }, end)?.summary)
      .toContain('still held 1 used slot.');
    for (const request of ['bank the oak logs, then chop 5 more oak logs', 'bank them, then chop 5 more oak logs']) {
      const cur = { gainedItems: { 'Oak logs': 5 }, bank: looks([false, start, { 'Oak logs': 20 }], [true, { ...start, 'Oak logs': 20 }, {}]) };
      expect([request, run(request, cur, at(3222, 3218, { 'Oak logs': 5 }))]).toEqual([request, null]);
    }
  });

  test('withdrawn items can be used up by the next step', () => {
    const cur = { gainedItems: { Lobster: 10 }, xp: { Cooking: 1200 }, bank: looks([false, { 'Raw lobster': 50 }, {}], [true, { 'Raw lobster': 40 }, { 'Raw lobster': 10 }]) };
    const end = at(3222, 3218, { Lobster: 10 });
    expect(run('withdraw 10 raw lobsters, then cook them', cur, end)).toBeNull();
    expect(proofOf('withdraw 10 raw lobsters, then cook them', cur, end)).toEqual(['yes: Bank: raw lobsters −10', 'yes: Cooking +1,200 xp']);
    expect(run('withdraw 12 raw lobsters, then cook them', cur, end)?.finishStatus).toBe('unsuccessful');
    expect(run('withdraw 10 raw lobsters', cur, end)?.finishStatus).toBe('unverified');
  });

  test('a low bank count is no failure when another step moves the same items back, or when the bot came late', () => {
    const bag = { Coal: 10 };
    const back = looks([true, { Coal: 5 }, bag], [true, { Coal: 15 }, {}], [true, { Coal: 5 }, bag]);
    for (const request of ['bank 10 coal, then withdraw 10 coal', 'bank everything, then withdraw 10 coal']) {
      expect([request, run(request, { bank: back }, at(3185, 3440, bag))?.finishStatus]).toEqual([request, 'unverified']);
    }
    expect(run('bank 10 coal, then withdraw 10 coal', { bank: back }, at(3185, 3440, bag))?.summary).toContain('moves coal both ways');
    expect(run('bank 10 coal, then withdraw 5 lobsters', { bank: back }, at(3185, 3440, bag))?.finishStatus).toBe('unsuccessful');
    // The first look at the bank came during the work, so some of the logs can be older than the count.
    const late: BankObservations = {};
    for (const count of [8, 20]) observeBank(late, { bank: { isOpen: true, items: [{ id: 1521, name: 'Oak logs', count }] }, inventory: [] } as never);
    expect(run('bank 20 oak logs', { bank: late }, empty)?.finishStatus).toBe('unverified');
    expect(run('bank 20 oak logs', {}, empty, 0, addStepProgress(undefined, { bank: late }))?.finishStatus).toBe('unverified');
    expect(run('bank 12 oak logs', { bank: late }, empty)).toBeNull();
    // After a login the bot does not know the bank. It sees the deposit only when the account opens the bank again.
    const again = looks([false, {}, { 'Oak logs': 20 }], [false, { 'Oak logs': 20 }, {}], [true, { 'Oak logs': 20 }, {}]);
    expect(run('bank 20 oak logs', { bank: again }, empty)?.finishStatus).toBe('unverified');
  });

  test('an empty backpack from before the deposit proves nothing', () => {
    const cur = { gainedItems: { 'Iron ore': 20 }, bank: looks([true, { 'Bronze pickaxe': 1 }, {}], [true, {}, { 'Bronze pickaxe': 1 }], [true, { 'Iron ore': 5 }, { 'Bronze pickaxe': 1, 'Iron ore': 5 }]) };
    expect(run('mine 10 iron, bank everything, then mine 10 more iron', cur, at(3222, 3218, { 'Bronze pickaxe': 1, 'Iron ore': 15 }))?.summary).toContain('still held 2 used slots.');
    expect(run('mine 10 iron, bank the iron ore, then mine 10 more iron', cur, at(3222, 3218, { 'Bronze pickaxe': 1, 'Iron ore': 15 }))?.summary).toContain('still held 5 of them');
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
    expect(run('get a slayer task, then finish the slayer task', { slayer: ['done', 'assigned', 'done'] }, null)).toBeNull();
    // The task that ended was the old one.
    expect(run('get a slayer task, then finish the slayer task', { slayer: ['done', 'assigned'] }, null)?.finishStatus).toBe('unverified');
    for (const request of ['get a slayer task, then finish it', 'get a new slayer task. go do it', 'get a slayer task, then complete the task']) {
      expect([request, run(request, { slayer: ['assigned', 'done'] }, null)]).toEqual([request, null]);
      expect([request, run(request, { slayer: ['done', 'assigned'] }, null)?.finishStatus]).toEqual([request, 'unverified']);
    }
    // Here "it" is no new Slayer task.
    for (const request of ['get 10 mining, then finish it', 'do a slayer task, then finish it']) expect(proofOf(request, { slayer: ['assigned', 'done'] }, at(0, 0)).at(-1)).toBe('unknown: I could not check "finish it" in the game.');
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

  // Each line: the request, what the game showed, the start, the end. Most are requests that players typed.
  const cow = { trail: [], talked: ['Doric'], hit: { Cow: 9 }, felled: { Cow: 3 } };
  const trail = (...spots: [number, number][]) => ({ trail: spots.map(([x, z]) => ({ x, z, plane: 0 })), talked: [], hit: {}, felled: {} });
  const logs = { first: new Map(), last: new Map([['Willow logs', 27]]) };
  const empty = at(3222, 3218);
  const proven: [string, Partial<RunningInstruction>, CompactState | null, CompactState | null, string][] = [
    ['i just did, i said: walk to ardy north bank', {}, null, at(2616, 3332), 'At the bank: Ardougne North'],
    ['please go to the bank for me', {}, null, at(3185, 3440), 'At the bank: Varrock West'],
    ['bank everything', {}, empty, empty, 'The backpack is empty. It was empty before'],
    ['Leave the dungeon', {}, null, at(3222, 3218), 'On the surface: Lumbridge (3222, 3218)'],
    ['look for a way out of the dungeon', {}, null, at(3222, 3218), 'On the surface'],
    ['go back into the dungeon, then walk to varrock west bank', { deeds: trail([3222, 3218], [3237, 9860], [3185, 3440]) }, null, at(3185, 3440), 'Underground | At the bank: Varrock West'],
    ['Walk to Falador and look around', {}, null, at(2965, 3380), 'At Falador'],
    ['walk to (2797, 3155) and bank everything', { bank: logs, deeds: trail([2799, 3158], [2800, 3400]) }, null, at(2809, 3440), 'At Brimhaven (2799, 3158) | Bank: Willow logs +27'],
    ['prepare for and then complete your slayer task', { slayer: ['done'] }, null, null, 'The game ended the Slayer task'],
    ['Chop willow trees in Draynor Village and bank them', { gainedItems: { 'Willow logs': 27 }, bank: logs }, null, at(3092, 3243), 'Willow +27 | Bank: Willow logs +27'],
    ['Chop and bank one bag of willow logs near Draynor, then stop', { gainedItems: { 'Willow logs': 27 }, bank: logs }, null, at(3092, 3243), 'Willow logs +27 | Bank: willow logs +27'],
    ['Mine copper and tin south-east of Varrock and smelt bronze', { gainedItems: { 'Copper ore': 9, 'Tin ore': 8, 'Bronze bar': 8 } }, null, empty, 'Copper +9, Tin +8 | Bronze +8'],
    ['Catch shrimps at Lumbridge Swamp and cook them', { gainedItems: { 'Raw shrimps': 5 }, xp: { Cooking: 750 } }, null, empty, 'Shrimps +5 | Cooking +750 xp'],
    ['Make us some money in a safe way', { gainedItems: { Coins: 1200 } }, null, empty, 'Coins +1,200'],
    ['kill 3 cows', { deeds: cow }, null, empty, '3 cows fell'],
    ['talk to doric once', { deeds: cow }, null, empty, 'Doric spoke with us'],
    ['train fishing for a while', { xp: { Fishing: 40 } }, null, empty, 'Fishing +40 xp'],
  ];
  test.each(proven)('"%s" is done, with the fact that shows it', (request, cur, before, after, fact) => {
    const v = judgeRequest(request, { gainedItems: {}, bank: {}, ...cur } as unknown as RunningInstruction, before, after, noQuests, done);
    expect(v.correction).toBeNull();
    expect(v.proof.filter(p => p.text).map(p => p.text).join(' | ')).toContain(fact);
  });

  test.each([
    ['go back into the dungeon, then walk to varrock west bank', { deeds: trail([3222, 3218], [3185, 3440]) }, at(3185, 3440)],
    ['walk to varrock west bank, then talk to doric', { deeds: trail([3185, 3440]) }, at(3185, 3440)],
    ['walk to Varrock', {}, at(3222, 3218)],
    ['enter the taverley dungeon', {}, at(3237, 9860)],
    ['Walk to Falador. Walk only, no running.', {}, at(2965, 3380)],
    ['kill 4 cows', { deeds: cow }, empty],
    ['kill a chicken', { deeds: cow }, empty],
    ['chop and bank a bag of willow logs', { gainedItems: { 'Willow logs': 3 }, bank: { first: new Map(), last: new Map([['Willow logs', 3]]) } }, empty],
    ['fish trout or salmon', { gainedItems: { 'Raw trout': 9 } }, empty],
    ['bank them', {}, empty],
    ['kill 3 cows and win the lottery', { deeds: cow }, empty],
  ] as [string, Partial<RunningInstruction>, CompactState][])('"%s" stays unverified', (request, cur, after) => {
    expect(run(request, cur, after)?.finishStatus).toBe('unverified');
  });

  test('an order of the parts counts for places: the last place must be the end', () => {
    const there = trail([3185, 3440], [2965, 3380]);
    expect(run('walk to varrock then walk to falador', { deeds: there }, at(2965, 3380))).toBeNull();
    expect(run('walk to falador then walk to varrock', { deeds: there }, at(2965, 3380))?.finishStatus).toBe('unverified');
    expect(run('leave the dungeon', {}, at(3237, 9860))?.finishStatus).toBe('unsuccessful');
  });

  test('two quests in one request both need the quest list', () => {
    const ask = (states: Record<string, 'done' | 'started'>) => checkCompletion('complete both rune mysteries AND sheep shearer', { gainedItems: {}, bank: {} } as unknown as RunningInstruction, null, null,
      { count: () => 0, state: name => states[name] ?? null }, done);
    expect(ask({ 'rune mysteries': 'done', 'sheep shearer': 'done' })).toBeNull();
    expect(ask({ 'rune mysteries': 'done', 'sheep shearer': 'started' })).toMatchObject({ finishStatus: 'unsuccessful', summary: expect.stringContaining('sheep shearer is started') });
    expect(ask({ 'rune mysteries': 'done' })?.finishStatus).toBe('unverified');
  });

  test('the facts lift an unverified report, but only when they cover every part', () => {
    const unsure = { ...done, summary: 'I walked there.\nI could not check this in the game.', finishStatus: 'unverified' } as InstructionResult;
    const ask = (request: string, r = unsure) => judgeRequest(request, { gainedItems: {}, bank: {} } as unknown as RunningInstruction, null, at(3185, 3440), noQuests, r);
    expect(ask('go to the bank').correction).toEqual({ finishStatus: 'done', summary: 'I walked there.' });
    expect(ask('go to the bank and look around').correction).toEqual({ finishStatus: 'unverified', summary: 'I walked there.\nThe rest is my own report.' });
    expect(ask('look around').correction).toBeNull();
  });

  test('a success that the AI did not look at gets the words of the game, not "I could not check this"', () => {
    const ask = (request: string, summary: string) => judgeRequest(request, { gainedItems: { Logs: 1 }, bank: {} } as unknown as RunningInstruction, null, at(3237, 9860), noQuests,
      { ...done, summary, finishStatus: 'unverified' }).correction;
    const unseen = '\nI could not check this in the game.';
    expect(ask('chop 2 logs', 'I chopped 2 logs.' + unseen)).toEqual({ finishStatus: 'unverified', summary: 'I chopped 2 logs.\nI saw 1 of 2 new logs.' });
    expect(ask('leave the dungeon', 'I left the dungeon.' + unseen)).toEqual({ finishStatus: 'unsuccessful', summary: 'The account is still underground.' });
    // The AI says itself what it did not see, so its words stay.
    expect(ask('chop 2 logs', 'I am not sure that I got both logs.')).toBeNull();
    expect(ask('leave the dungeon', 'I climbed a ladder, but I do not know where I am.'))
      .toEqual({ finishStatus: 'unsuccessful', summary: 'I climbed a ladder, but I do not know where I am.\nThe account is still underground.' });
  });

  test('one step never proves the steps after it', () => {
    const did = (over: Partial<RunningInstruction>) => over;
    const xp = did({ xp: { Fishing: 40, Cooking: 120, Firemaking: 40, Smithing: 12 }, deeds: { ...cow, felled: { Cow: 1, Goblin: 1 } } });
    const skills = { Fishing: { level: 20, xp: 1 } };
    const here = { ...at(3222, 3218), skills } as unknown as CompactState;
    for (const request of [
      'train fishing at Draynor, then bank everything', 'train fishing for 5 levels', 'train fishing for an hour',
      'cook the lobsters and bank them', 'burn the logs then kill 10 goblins', 'smelt the iron ore and make 5 iron daggers',
      'walk to (3222, 3218) and kill 5 goblins', 'kill cows for cowhides and bank them', 'kill goblins for an hour', 'kill cows until level 40 attack',
    ]) expect([request, run(request, xp, here)?.finishStatus]).toEqual([request, 'unverified']);
    expect(run('leave the bank and enter the dungeon', xp, here)?.finishStatus).toBe('unsuccessful');
    expect(run('train fishing at Draynor until level 40', xp, here)?.summary).toBe('Fishing is level 20. You asked for level 40.');
    expect(run('train fishing until we hit 20', xp, here)).toBeNull();
    expect(run('train fishing at Draynor', xp, here)).toBeNull();
    expect(run('cook the lobsters', { ...xp, gainedItems: { Lobster: 1 } }, here)).toBeNull();
    // The XP does not say what was cooked.
    expect(run('cook the lobsters', { ...xp, gainedItems: { Shrimps: 1 } }, here)?.finishStatus).toBe('unverified');
    expect(run('kill cows for cowhides', { ...xp, gainedItems: { Cowhide: 1 } }, here)).toBeNull();
    expect(run('kill cows for cowhides', xp, here)?.summary).toContain('I could not check "for cowhides"');
  });

  test('raw material does not prove the work on it, and our own coins are no income', () => {
    const gained = { 'Iron ore': 10, 'Oak logs': 10, Flax: 10, 'Raw shrimps': 5, Coins: 500 };
    for (const request of ['mine and smelt iron ore', 'chop and fletch oak logs', 'pick 10 flax, then spin the flax', 'catch shrimps and cook the raw shrimps']) {
      expect([request, run(request, { gainedItems: gained }, empty)?.finishStatus]).toEqual([request, 'unverified']);
    }
    expect(run('mine and smelt iron ore', { gainedItems: { ...gained, 'Iron bar': 10 }, xp: { Smithing: 125 } }, empty)).toBeNull();
    const deposit = { first: new Map(), last: new Map([['Coins', 500]]) } as never;
    expect(run('make some money', { bank: deposit }, empty)?.finishStatus).toBe('unverified');
    expect(run('make some money', { gainedItems: { Coins: 5 } }, empty)).toBeNull();
  });

  test('money that the work also spent is no income', () => {
    const [rich, poor] = [at(3222, 3218, { Coins: 1000 }), at(3222, 3218, { Coins: 105 })];
    const ask = (request: string, cur: Partial<RunningInstruction>, before: CompactState, after: CompactState) =>
      judgeRequest(request, { bank: {}, ...cur } as unknown as RunningInstruction, before, after, noQuests, done);
    const lost = ask('make money', { gainedItems: { Coins: 5 } }, rich, poor);
    expect(lost.correction).toEqual({ finishStatus: 'unverified', summary: 'I did it.\nThe coins went from 1,000 to 105.' });
    expect(lost.proof).toEqual([{ state: 'unknown', text: 'The coins went from 1,000 to 105.' }]);
    expect(ask('get 5 more coins', { gainedItems: { Coins: 5 } }, rich, poor).correction?.summary).toContain('from 1,000 to 105');
    expect(ask('get 900 more coins', { gainedItems: { Coins: 1200 } }, poor, at(3222, 3218, { Coins: 905 })).proof[0]!.text).toBe('I saw 800 of 900 new coins.');
    expect(ask('make money', { gainedItems: { Coins: 1200 } }, poor, at(3222, 3218, { Coins: 905 })).proof).toEqual([{ state: 'yes', text: 'Coins +800' }]);
    // Coins in the bank count when the bot read it twice: a banked gain is a gain, and our own coins are none.
    const banked = (n: number) => ({ first: new Map([['Coins', 50]]), last: new Map([['Coins', 50 + n]]) });
    expect(ask('make money', { gainedItems: { Coins: 1200 }, bank: banked(1305) }, poor, empty).proof).toEqual([{ state: 'yes', text: 'Coins +1,200' }]);
    expect(ask('make money', { gainedItems: { Coins: 5 }, bank: banked(105) }, poor, empty).proof).toEqual([{ state: 'unknown', text: 'I saw no new coins.' }]);
    expect(ask('make money', { bank: { first: new Map([['Coins', 500]]), last: new Map([['Coins', 0]]) } }, empty, at(3222, 3218, { Coins: 500 })).correction?.finishStatus).toBe('unverified');
  });

  test('the looks of the bot at the coins cover all steps of a request, and coins from the bank are no income', () => {
    const buy = looks([false, {}, { Coins: 1000 }], [false, {}, { Coins: 100 }]);
    const sell = looks([false, {}, { Coins: 100 }], [false, {}, { Coins: 105 }]);
    const steps = addStepProgress(undefined, { gainedItems: { Coins: 5 }, bank: buy });
    expect(run('make money', { gainedItems: { Coins: 5 }, bank: sell }, at(0, 0, { Coins: 105 }), 0, steps)?.summary).toContain('from 1,000 to 105');
    expect(run('make money', { gainedItems: { Coins: 5 }, bank: sell }, at(0, 0, { Coins: 105 }))).toBeNull();
    // After a login the bot does not know the bank. 500 coins come out of it, 400 go into a shop and 300 come back.
    const trade = looks([false, {}, {}], [false, { Coins: 90 }, { Coins: 500 }], [false, { Coins: 90 }, { Coins: 100 }], [false, { Coins: 90 }, { Coins: 400 }]);
    expect(run('make money', { gainedItems: { Coins: 800 }, bank: trade }, at(0, 0, { Coins: 400 }))?.summary).toContain('from 590 to 490');
    // After a restart the bot knows only the coins since then, and they went down. The price of a purchase needs all of them.
    const lost = { gained: {}, banked: {}, partial: true };
    expect(run('make money', { gainedItems: { Coins: 5 }, bank: buy }, at(0, 0, { Coins: 100 }), 0, lost)?.summary).toContain('from 1,000 to 100');
    expect(run('make money', { gainedItems: { Coins: 5 }, bank: sell }, at(0, 0, { Coins: 105 }), 0, lost)).toBeNull();
    expect(run('buy a pot for 900 gp', { gainedItems: { Pot: 1 }, bank: buy }, at(0, 0, { Coins: 100, Pot: 1 }), 0, lost)?.summary).toContain('I could not check the items and the coins.');
    // What a later step spends was income first.
    const spent = looks([false, {}, {}], [false, {}, { Coins: 300 }], [false, {}, { Coins: 20 }]);
    expect(proofOf('make some money, then buy a bronze axe', { gainedItems: { Coins: 300, 'Bronze axe': 1 }, bank: spent }, at(0, 0, { Coins: 20, 'Bronze axe': 1 })))
      .toEqual(['yes: Coins +300', 'yes: Bronze axe +1']);
  });

  test('a deposit in other words is found, and an unknown name is no failure', () => {
    const banked = (name: string, n: number) => ({ bank: { first: new Map(), last: new Map([[name, n]]) } as never });
    for (const [request, name, n] of [
      ['deposit 20 oak logs into the bank', 'Oak logs', 20], ['deposit 1000 coins in our bank', 'Coins', 1000], ['bank 20 of the oak logs', 'Oak logs', 20],
      ['bank 20 more oak logs', 'Oak logs', 20], ['bank 20 iron', 'Iron ore', 20], ['bank 20 lobsters', 'Raw lobster', 20], ['bank 20 logs', 'Oak logs', 20],
      ['deposit 1000 gp', 'Coins', 1000], ['bank 1k gold', 'Coins', 1000], ['bank my money', 'Coins', 1000], ['bank the gold', 'Gold ore', 20],
    ] as const) expect([request, run(request, banked(name, n), empty)]).toEqual([request, null]);
    // The bank got 20 items. "0 of 20" would be untrue.
    expect(run('bank 20 shiny things', banked('Oak logs', 20), empty)).toEqual({ finishStatus: 'unverified', summary: 'I did it.\nI could not check this in the game.' });
    expect(run('bank 20 oak logs', banked('Oak logs', 12), empty)?.finishStatus).toBe('unsuccessful');
  });

  test('plural names of NPCs count', () => {
    const felled = (name: string) => ({ deeds: { ...cow, felled: { [name]: 5 } } });
    for (const [request, name] of [['kill 5 men', 'Man'], ['kill 5 wolves', 'Wolf'], ['kill 5 dwarves', 'Dwarf'], ['kill 5 women', 'Woman'], ['kill 5 jellies', 'Jelly'], ['kill 5 rats', 'Giant rat'], ['kill 5 black knights', 'Black Knight']] as const) {
      expect([request, run(request, felled(name), empty)]).toEqual([request, null]);
    }
    expect(run('kill 5 giant rats', felled('Rat'), empty)?.finishStatus).toBe('unverified');
    expect(run('open the bank', { bank: { opened: true } as never }, empty)).toBeNull();
    expect(run('walk to the nearest bank and open it', { bank: { opened: true } as never }, at(3185, 3440))).toBeNull();
    expect(run('walk to the nearest bank and open it', {}, at(3185, 3440))?.finishStatus).toBe('unverified');
  });

  test('a word that JavaScript knows is a plain word', () => {
    for (const request of ['go to constructor', 'go to the __proto__ bank', 'talk to constructor', 'enter the constructor cave', 'get 5 constructor xp', 'train constructor']) {
      expect([request, run(request, {}, empty)?.finishStatus]).toEqual([request, 'unverified']);
    }
  });

  test('a timer keeps its time, and the AI reports it', () => {
    const ask = (request: string) => judgeRequest(request, { gainedItems: {}, bank: {} } as unknown as RunningInstruction, null, empty, noQuests, { ...done, changedBy: 'set_timer' });
    for (const request of ['remind me in 10 minutes to check the furnace', 'set a timer for 2 hours']) expect([request, ask(request)]).toEqual([request, { correction: null, proof: [] }]);
  });

  test('nothing looks proven when only the AI reported it', () => {
    const facts = (request: string, over: Partial<InstructionResult> = {}) => judgeRequest(request, { gainedItems: {}, bank: {} } as unknown as RunningInstruction, null, at(3185, 3440), noQuests, { ...done, ...over });
    expect(facts('ok, please', { finishStatus: 'unverified' }).correction).toBeNull();
    expect(facts('ok, please').correction?.finishStatus).toBe('unverified');
    expect(facts('go to the bank and check the time')).toEqual({ correction: null, proof: [
      { state: 'yes', text: expect.stringContaining('At the bank') }, { state: 'unknown', text: 'The rest is my own report.' }] });
    expect(facts('walk there', { verifiedWalk: true }).proof).toEqual([{ state: 'yes', text: 'The account stood on each tile of the walk' }]);
    expect(facts('buy it', { verifiedSteps: false, finishStatus: 'unverified' })).toEqual({ correction: null, proof: [] });
  });

  test('steps add up', () => {
    const one = addStepProgress(undefined, { deeds: cow, xp: { Attack: 5 } });
    expect(run('kill 6 cows', { deeds: cow }, empty, 0, one)).toBeNull();
    expect(addStepProgress(one, { xp: { Attack: 2 } }).xp).toEqual({ Attack: 7 });
  });

  test('the report of the agent comes first, then what the bot could not check', () => {
    expect(run('repair the bridge', {}, null)?.summary).toBe('I did it.\nI could not check this in the game.');
    const bare = { ...done, summary: 'Done.' } as InstructionResult;
    expect(checkCompletion('repair the bridge', { gainedItems: {}, bank: {} } as unknown as RunningInstruction, null, null, noQuests, bare)?.summary).toBe('I could not check this in the game.');
  });
});

// Requests in the words of players. Most have two stories: one in which the work was done, and one that only looks like it.
describe('a request as players type it, and what the bot saw', () => {
  type Items = Record<string, number>;
  /** One look of the bot. What a look leaves out did not change. `xp` counts from the start of the request. `bank`: the bank is open and holds this. Before the work it is closed. */
  interface Look { bag?: Items; bank?: Items; worn?: Items; at?: [x: number, z: number]; xp?: Items; level?: Items }
  interface Rest { felled?: Items; hit?: Items; talked?: string[]; quests?: number; list?: Record<string, 'new' | 'started' | 'done'> }
  const slots = (bag: Items) => Object.entries(bag).flatMap(([name, count]) => (name === 'Coins' ? [{ name, count }] : Array.from({ length: count }, () => ({ name, count: 1 }))));

  /** Plays the looks through the code that watches a live game. The AI says "done" at the end of each story. */
  const play = (request: string, looks: Look[], { felled = {}, hit = felled, talked = [], quests = 0, list = {} }: Rest = {}) => {
    const cur = { gainedItems: {} as Items, bank: {}, deeds: { trail: [] as Deeds['trail'], talked, hit, felled } };
    let now: Required<Look> = { bag: {}, bank: {}, worn: {}, at: [3222, 3218], xp: {}, level: {} };
    let [before, last]: (CompactState | null)[] = [null, null];
    const look = (seen: Look, open: boolean) => {
      now = { ...now, ...seen, xp: { ...now.xp, ...seen.xp } };
      const [x, z] = now.at;
      const skills = Object.fromEntries(['Attack', 'Strength', 'Ranged', 'Cooking', 'Firemaking', 'Fishing', 'Mining', 'Prayer', 'Smithing', 'Woodcutting'].map(name => [name, { level: now.level[name] ?? 1, xp: 1 + (now.xp[name] ?? 0) }]));
      const state = { x, z, plane: 0, bankOpen: open, inventory: now.bag, equipment: now.worn, slots: slots(now.bag).length, skills } as unknown as CompactState;
      // A bank always holds something here: an empty list means that the bot does not know the bank yet.
      observeBank(cur.bank, { bank: { isOpen: open, items: slots({ 'Old boot': 1, ...now.bank }) }, inventory: slots(now.bag) } as never, !last);
      const gains = diffStates(last, state).flatMap(e => (e.kind === 'item_gain' ? e.items : []));
      for (const { name, count } of gains) cur.gainedItems[name] = (cur.gainedItems[name] ?? 0) + count;
      // A story about a fight has no XP in it. The fight is then at each of its tiles.
      const xpOf = (s: CompactState | null) => Object.values(s?.skills ?? {}).reduce((n, k) => n + k.xp, 0);
      const worked = last && xpOf(state) > xpOf(last) || Object.keys(felled).length > 0 && !looks.some(l => l.xp);
      cur.deeds.trail.push({ x, z, plane: 0, ...(worked ? { worked: true } : {}), ...(open ? { banked: true } : {}), ...(gains.length ? { got: true } : {}) });
      before ??= state;
      last = state;
    };
    looks.forEach((seen, i) => {
      const open = i > 0 && !!seen.bank;
      look(seen, open);
      // The window closes before the next work starts.
      if (open) look({}, false);
    });
    const { correction, proof } = judgeRequest(request, cur as unknown as RunningInstruction, before, last, { count: () => quests, state: name => list[name] ?? null }, done);
    return { ended: correction?.finishStatus ?? 'done', facts: proof.map(p => ({ yes: '+ ', no: 'x ', unknown: '? ' })[p.state] + p.text) };
  };
  const [axe, pick] = [{ 'Bronze axe': 1 }, { 'Bronze pickaxe': 1 }];
  const V: [number, number] = [3185, 3440];
  type Row = [request: string, ended: 'done' | 'unverified' | 'unsuccessful', facts: string[], looks: Look[], rest?: Rest];
  const check = (rows: Row[]) => {
    for (const [request, ended, facts, looks, rest] of rows) expect({ request, ...play(request, looks, rest) }).toEqual({ request, ended, facts });
  };

  test('a count proves one step, and the next step needs its own', () => {
    const chop = { bag: { ...axe, 'Oak logs': 10 }, xp: { Woodcutting: 375 } };
    const bag = { bag: { ...axe, 'Oak logs': 27 }, xp: { Woodcutting: 1012 } };
    const bank = { bag: axe, bank: { 'Oak logs': 10 }, at: V };
    const cook = { "cook's assistant": 'done', 'sheep shearer': 'done' } as const;
    check([
      ['chop 10 oak logs, bank them, then chop 10 more oak logs', 'done', ['+ Oak logs +20', '+ Bank: Oak logs +10', '+ Oak logs +20'], [{ bag: axe }, chop, bank, chop]],
      ['chop 10 oak logs, bank them, then chop 10 more oak logs', 'unverified', ['+ Oak logs +10', '+ Bank: Oak logs +10', '? I saw 10 of 20 new oak logs.'], [{ bag: axe }, chop, bank]],
      ['chop oak logs until the bag is full, bank them, then chop 10 more', 'done', ['+ Oak logs +37', '+ Bank: Oak logs +27', '+ Oak logs +37'], [{ bag: axe }, bag, { bag: axe, bank: { 'Oak logs': 27 }, at: V }, chop]],
      ['chop oak logs until the bag is full, bank them, then chop 10 more', 'unverified', ['+ Oak logs +27', '+ Bank: Oak logs +27', '? I saw 27 of 30 new oak logs.'], [{ bag: axe }, bag, { bag: axe, bank: { 'Oak logs': 27 }, at: V }]],
      ['chop oak logs until the bag is full, bank them, then chop 10 more', 'unverified', ['? I could not check "chop oak logs until the bag is full" in the game.', '+ Bank: Oak logs +10', '+ Oak logs +10'], [{ bag: axe }, chop, bank]],
      ['kill 5 cows, bank everything, then kill 5 more cows', 'done', ['+ 10 cows fell', '+ Bank: Logs +1', '+ 10 cows fell'], [{ bag: { Logs: 1 } }, { bag: {}, bank: { Logs: 1 } }], { felled: { Cow: 10 } }],
      ['kill 5 cows, bank everything, then kill 5 more cows', 'unverified', ['+ 5 cows fell', '+ Bank: Logs +1', '? I saw 5 of 10 cows fall.'], [{ bag: { Logs: 1 } }, { bag: {}, bank: { Logs: 1 } }], { felled: { Cow: 5 } }],
      ['kill a rat then kill a giant rat', 'done', ['+ 2 rats fell', '+ 1 giant rat fell'], [{}], { felled: { Rat: 1, 'Giant rat': 1 } }],
      ['complete a quest then complete another quest', 'done', ['+ 2 quests complete', '+ 2 quests complete'], [{}], { quests: 2 }],
      ['complete a quest then complete another quest', 'unverified', ['+ 1 quest complete', '? I saw 1 of 2 quests end.'], [{}], { quests: 1 }],
      ["do cook's assistant, then do another quest", 'done', ["+ Quest list: cook's assistant finished", '+ 2 quests complete'], [{}], { quests: 2, list: cook }],
      ["do cook's assistant, then do another quest", 'unverified', ["+ Quest list: cook's assistant finished", '? I saw 1 of 2 quests end.'], [{}], { quests: 1, list: cook }],
      ["do a quest, then do cook's assistant", 'unverified', ['+ 1 quest complete', '? I saw 1 of 2 quests end.'], [{}], { quests: 1, list: cook }],
      // The list names both, so it does not matter when the account did them.
      ["do cook's assistant, then do sheep shearer", 'done', ["+ Quest list: cook's assistant finished", '+ Quest list: sheep shearer finished'], [{}], { quests: 1, list: cook }],
      ['bank 10 coal, mine 10 coal, then bank 10 coal', 'unsuccessful', ['+ Bank: coal +10', '+ Coal +10', 'x I saw 10 of 20 coal go into the bank.'], [{ bag: { ...pick, Coal: 10 } }, { bag: pick, bank: { Coal: 10 } }, { bag: { ...pick, Coal: 10 }, xp: { Mining: 500 } }]],
      ['talk to doric, mine 5 clay, then talk to doric again', 'unverified', ['+ Doric spoke with us', '+ Clay +5', '? I could not check that Doric spoke with us one more time.'], [{ bag: pick }, { bag: { ...pick, Clay: 5 }, xp: { Mining: 25 } }], { talked: ['Doric'] }],
      ['kill 5 men', 'done', ['+ 5 men fell'], [{}], { felled: { Man: 5 } }],
    ]);
  });

  test('"them" and "everything" after a gathering step mean what that step brought', () => {
    const start = { bag: { ...axe, Shrimps: 3 } };
    const chopped = { bag: { ...axe, Shrimps: 3, 'Oak logs': 10 }, xp: { Woodcutting: 375 } };
    const caught = { bag: { ...axe, 'Raw shrimps': 5 }, xp: { Fishing: 50 } };
    const logs = { bag: { ...axe, Logs: 5 }, xp: { Woodcutting: 125 } };
    const banked = { bag: axe, bank: { Logs: 5 }, at: V };
    check([
      ['chop 10 oak logs, then bank them', 'done', ['+ Oak logs +10', '+ Bank: Oak logs +10'], [start, chopped, { ...start, bank: { 'Oak logs': 10 } }]],
      ['chop 10 oak logs, then bank them', 'unverified', ['+ Oak logs +10', '? I did not see the oak logs go into the bank.'], [start, chopped, { bag: { ...axe, 'Oak logs': 10 }, bank: { Shrimps: 3 } }]],
      ['chop 10 oak logs, then bank them', 'unverified', ['+ Oak logs +10', '? The bank got 5 of them.'], [start, chopped, { bag: { ...axe, 'Oak logs': 5 } }, { bag: axe, bank: { 'Oak logs': 5 } }]],
      ['chop 10 oak logs, walk to the bank and bank 10 of them', 'unverified', ['+ Oak logs +10', '+ At the bank: Varrock West', '? I saw 0 of 10 go into the bank.'], [{ bag: { ...axe, Shrimps: 10 } }, { ...chopped, bag: { ...axe, Shrimps: 10, 'Oak logs': 10 } }, { bag: { ...axe, 'Oak logs': 10 }, bank: { Shrimps: 10 }, at: V }]],
      ['mine copper and tin and bank them', 'unverified', ['+ Copper +9, Tin +4', '? I did not see the tin ore go into the bank.'], [{ bag: pick }, { bag: { ...pick, 'Copper ore': 9, 'Tin ore': 4 }, xp: { Mining: 227 } }, { bag: { ...pick, 'Tin ore': 4 }, bank: { 'Copper ore': 9 } }]],
      // A cooked item has another name, so the bot asks only that this request brought it.
      ['catch 5 shrimps, cook them, then bank them', 'done', ['+ Shrimps +5', '+ Cooking +150 xp', '+ Bank: Shrimps +5'], [{ bag: axe }, caught, { bag: { ...axe, Shrimps: 5 }, xp: { Cooking: 150 } }, { bag: axe, bank: { Shrimps: 5 } }]],
      ['catch 5 shrimps, cook them, then bank them', 'unverified', ['+ Shrimps +5', '+ Cooking +150 xp', '? The bank got nothing that this request brought.'], [{ bag: axe }, caught, { bag: { ...axe, Shrimps: 5 }, xp: { Cooking: 150 } }, { bag: { Shrimps: 5 }, bank: axe }]],
      // The oak logs came in after the visit to the bank, because the last step asks for them.
      ...['chop 5 logs, bank them, then chop 5 oak logs', 'chop some logs, bank them, then chop 5 oak logs'].map((request): Row => [request, 'done', ['+ Logs and Oak logs +10', '+ Bank: Logs +5', '+ Oak logs +5'], [{ bag: axe }, logs, banked, { bag: { ...axe, 'Oak logs': 5 }, xp: { Woodcutting: 313 } }]]),
      ['chop 5 logs, bank them, then chop 5 oak logs', 'unverified', ['+ Logs and Oak logs +12', '? I did not see the oak logs go into the bank.', '+ Oak logs +7'], [{ bag: axe }, logs, banked, { bag: { ...axe, 'Oak logs': 7 }, xp: { Woodcutting: 388 } }]],
      ['chop 5 logs, bank them, then chop 5 oak logs', 'unverified', ['+ Logs and Oak logs +10', '? I did not see the logs go into the bank.', '+ Oak logs +5'], [{ bag: axe }, logs, { bank: { Coins: 5 }, at: V }, { bag: { ...axe, Logs: 5, 'Oak logs': 5 }, xp: { Woodcutting: 313 } }]],
      // A level is no item, so nobody misses it in the bank.
      ['get 10 attack, chop 5 logs, then bank them', 'done', ['+ Attack is level 10', '+ Logs +5', '+ Bank: Logs +5'], [{ bag: axe }, { ...logs, level: { Attack: 10 } }, banked]],
      ['get 10 attack, chop 5 logs, then bank them', 'unverified', ['+ Attack is level 10', '+ Logs +5', '? The bank got 4 of them.'], [{ bag: axe }, { ...logs, level: { Attack: 10 } }, { bag: { ...axe, Logs: 1 }, bank: { Logs: 4 } }]],
      // The backpack was empty at the bank once, but that was before the work.
      ['bank everything, chop 10 oak logs, bank everything, then chop 10 more oak logs', 'unverified', ['+ Bank: Shrimps +3', '+ Oak logs +20', '? I did not see the oak logs go into the bank.', '+ Oak logs +20'], [{ bag: { Shrimps: 3 } }, { bag: {}, bank: { Shrimps: 3 } }, { bag: { 'Oak logs': 20 }, xp: { Woodcutting: 750 } }]],
    ]);
  });

  test('a sale needs the items gone and coins for them, and a drop needs the items gone', () => {
    const start = { bag: { ...axe, Coins: 5, 'Oak logs': 20, Logs: 3 } };
    const sold = { bag: { ...axe, Coins: 85, Logs: 3 } };
    check([
      ['sell 20 oak logs', 'done', ['+ Oak logs \u221220, coins +80'], [start, sold]],
      ['sell my oak logs to the general store', 'done', ['+ Oak logs \u221220, coins +80'], [start, sold]],
      ['sell the logs', 'done', ['+ Oak logs \u221220, Logs \u22123, coins +83'], [start, { bag: { ...axe, Coins: 88 } }]],
      ['chop 10 oak logs, then sell them', 'done', ['+ Oak logs +10', '+ Oak logs \u221210, coins +40'], [{ bag: axe }, { bag: { ...axe, 'Oak logs': 10 }, xp: { Woodcutting: 375 } }, { bag: { ...axe, Coins: 40 } }]],
      ['drop 5 oak logs', 'done', ['+ Oak logs \u22125'], [start, { bag: { ...start.bag, 'Oak logs': 15 } }]],
      ['drop the oak logs', 'done', ['+ Oak logs \u221220'], [start, { bag: { ...start.bag, 'Oak logs': 0 } }]],
      // Only a part of them went, or nobody paid, or they lie in the bank, or the account wears it now.
      ['sell 20 oak logs', 'unverified', ['? I saw 8 of 20 leave the backpack.'], [start, { bag: { ...axe, Coins: 37, 'Oak logs': 12, Logs: 3 } }]],
      ['sell my oak logs', 'unverified', ['? The backpack still holds 12 of them.'], [start, { bag: { ...axe, Coins: 37, 'Oak logs': 12, Logs: 3 } }]],
      ['sell 20 oak logs', 'unverified', ['? I saw no coins for it.'], [start, { bag: { ...axe, Coins: 5, Logs: 3 } }]],
      ['sell 20 oak logs', 'unverified', [], [start, { bag: { ...axe, Coins: 5, Logs: 3 }, bank: { 'Oak logs': 20 } }]],
      ['drop the bronze axe', 'unverified', [], [{ bag: axe }, { bag: {}, worn: axe }]],
      ['sell 20 oak logs for 100 gp', 'unverified', [], [start, sold]],
      ['sell everything', 'unverified', [], [start, sold]],
      ['drop everything except the axe', 'unverified', [], [start, { bag: axe }]],
    ]);
  });

  test('a request without a verb asks to get it', () => {
    const cut = { bag: { ...axe, 'Oak logs': 10 }, xp: { Woodcutting: 375 } };
    check([
      ['10 oak logs pls', 'done', ['+ Oak logs +10'], [{ bag: axe }, cut]],
      ['some oak logs', 'done', ['+ Oak logs +10'], [{ bag: axe }, cut]],
      ['20 oak logs', 'unverified', ['? I saw 10 of 20 new oak logs.'], [{ bag: axe }, cut]],
      ['40 woodcutting', 'unsuccessful', ['x Woodcutting is level 1. You asked for level 40.'], [{ bag: axe }, cut]],
      ['5 minutes of fishing', 'unverified', [], [{}, { xp: { Fishing: 40 } }]],
    ]);
  });

  test('"from the bank" needs the bank, and "put it in the bank" is a deposit', () => {
    const stock = { bank: { Lobster: 50, Coins: 900 } };
    const got = { bag: { Lobster: 10 }, bank: { Lobster: 40, Coins: 900 }, at: V };
    const chopped = { bag: { ...axe, Logs: 5 }, xp: { Woodcutting: 125 } };
    check([
      ['take 10 lobsters from the bank', 'done', ['+ Bank: lobsters \u221210'], [stock, got]],
      ['grab some lobsters from the varrock west bank', 'done', ['+ Bank: lobsters \u221210'], [stock, got]],
      ['withdraw some food', 'unverified', [], [stock, got]],
      // The lobsters lay on a table. The bank still has all of its own.
      ...['get 10 lobsters out of the bank', 'get 10 lobsters from the bank in varrock'].map((request): Row => [request, 'unsuccessful', ['x I saw 0 of 10 lobsters leave the bank.'], [stock, { ...stock, at: V }, { bag: { Lobster: 10 } }]]),
      ['take 10 lobsters from the bank', 'unverified', ['? I did not see what the bank held before and after.'], [{}, { bag: { Lobster: 10 } }]],
      ['withdraw all my coins', 'unverified', [], [stock, { bag: { Coins: 100 }, bank: { Lobster: 50, Coins: 800 } }]],
      ['put my logs in the bank', 'done', ['+ Bank: logs +3'], [{ bag: { ...axe, Logs: 3 } }, { bag: axe, bank: { Logs: 3 } }]],
      ['put my logs in the bank', 'unverified', ['? The bank holds more now, but the backpack still holds 1 of them.'], [{ bag: { ...axe, Logs: 3 } }, { bag: { ...axe, Logs: 1 }, bank: { Logs: 2 } }]],
      ['bank some logs', 'done', ['+ Bank: logs +2'], [{ bag: { ...axe, Logs: 3 } }, { bag: { ...axe, Logs: 1 }, bank: { Logs: 2 } }]],
      ['bank a few logs', 'unverified', ['? The bank got 2 of them. You asked for a few.'], [{ bag: { ...axe, Logs: 3 } }, { bag: { ...axe, Logs: 1 }, bank: { Logs: 2 } }]],
      ['bank at varrock', 'done', ['+ Bank: Shrimps +3'], [{ bag: { Shrimps: 3 } }, { bag: {}, bank: { Shrimps: 3 }, at: V }]],
      // "Chop logs and bank" leaves the axe in the backpack. "Bank everything" does not.
      ...['chop 5 logs and bank', 'chop 5 logs, then go bank', 'chop 5 logs and bank it all', 'pls chop 5 logs and bank em all thx', 'chop 5 logs and bank them all in varrock!'].flatMap((request): Row[] => [
        [request, 'done', ['+ Logs +5', '+ Bank: Logs +5'], [{ bag: axe }, chopped, { bag: axe, bank: { Logs: 5 }, at: V }]],
        [request, 'unverified', ['+ Logs +5', '? The bank got 3 of them.'], [{ bag: axe }, chopped, { bag: { ...axe, Logs: 2 }, bank: { Logs: 3 }, at: V }]],
      ]),
      ...['chop 5 logs and bank everything', 'kill 3 cows and bank', 'go bank'].map((request): Row => [request, 'unverified',
        [...(request.startsWith('chop') ? ['+ Logs +5'] : request.startsWith('kill') ? ['+ 3 cows fell'] : []), '? The bank holds more now, but the backpack still holds 1 used slot.'],
        [{ bag: axe }, chopped, { bag: axe, bank: { Logs: 5 }, at: V }], { felled: { Cow: 3 } }]),
      // The trees are near a bank. That is no withdrawal. Without XP the logs can also come from the ground.
      ['get 5 logs from the trees near the bank', 'done', ['+ Logs +5', '? I did not check "from the trees".'], [{ bag: axe }, { bag: { ...axe, Logs: 5 } }]],
    ]);
  });

  test('the items after "for" are a part of the request, and "for a while" is none', () => {
    check([
      ['go fishing for lobsters', 'done', ['+ Fishing +360 xp', '+ Raw lobster +4'], [{}, { bag: { 'Raw lobster': 4 }, xp: { Fishing: 360 } }]],
      ['go fishing for lobsters', 'unverified', ['+ Fishing +40 xp', '? I could not check "for lobsters".'], [{}, { bag: { 'Raw shrimps': 4 }, xp: { Fishing: 40 } }]],
      ['train mining for 20 coal', 'unverified', ['+ Mining +50 xp', '? I could not check "for 20 coal".'], [{ bag: pick }, { bag: { ...pick, Coal: 1 }, xp: { Mining: 50 } }]],
      ['kill cows for their hides', 'unverified', ['+ 2 cows fell', '? I could not check "for their hides".'], [{}], { felled: { Cow: 2 } }],
      ['go fishing for a bit', 'done', ['+ Fishing +40 xp'], [{}, { xp: { Fishing: 40 } }]],
      ['kill some goblins for fun', 'done', ['+ 2 goblins fell'], [{}], { felled: { Goblin: 2 } }],
      ['kill 2 goblins for combat xp', 'done', ['+ 2 goblins fell'], [{}], { felled: { Goblin: 2 } }],
      ['go mining for copper and tin', 'done', ['+ Mining +50 xp', '+ Copper ore +9, Tin ore +4'], [{ bag: pick }, { bag: { ...pick, 'Copper ore': 9, 'Tin ore': 4 }, xp: { Mining: 50 } }]],
      ['go mining for copper and tin', 'unverified', ['+ Mining +50 xp', '? I could not check "for copper and tin".'], [{ bag: pick }, { bag: { ...pick, 'Copper ore': 9 }, xp: { Mining: 50 } }]],
    ]);
  });

  test('"cook them" and "bury the bones" leave none in the backpack', () => {
    const caught = { bag: { 'Raw shrimps': 5 }, xp: { Fishing: 50 } };
    check([
      ['catch 5 shrimps and cook them', 'done', ['+ Shrimps +5', '+ Cooking +90 xp'], [{}, caught, { bag: { Shrimps: 3, 'Burnt shrimp': 2 }, xp: { Cooking: 90 } }]],
      ['catch 5 shrimps and cook them', 'unverified', ['+ Shrimps +5', '? The backpack still holds 4 Raw shrimps.'], [{}, caught, { bag: { 'Raw shrimps': 4, Shrimps: 1 }, xp: { Cooking: 30 } }]],
      ['cook the lobsters', 'unverified', ['? The backpack still holds 7 Raw lobster.'], [{ bag: { 'Raw lobster': 10 } }, { bag: { 'Raw lobster': 7, Lobster: 3 }, xp: { Cooking: 360 } }]],
      // The account cannot cook the shark yet, and nobody asked for it.
      ['cook the lobsters', 'done', ['+ Lobsters +3'], [{ bag: { 'Raw lobster': 3, 'Raw shark': 1 } }, { bag: { Lobster: 3, 'Raw shark': 1 }, xp: { Cooking: 360 } }]],
      ['cook all the food', 'unverified', ['? The backpack still holds 1 Raw shark.'], [{ bag: { 'Raw lobster': 3, 'Raw shark': 1 } }, { bag: { Lobster: 3, 'Raw shark': 1 }, xp: { Cooking: 360 } }]],
      ['cook all the lobsters', 'done', ['+ Lobsters +3'], [{ bag: { 'Raw lobster': 3 } }, { bag: { Lobster: 3 }, xp: { Cooking: 360 } }]],
      ['cook all my raw lobsters', 'unverified', ['? The backpack still holds 2 Raw lobster.'], [{ bag: { 'Raw lobster': 3 } }, { bag: { 'Raw lobster': 2, Lobster: 1 }, xp: { Cooking: 120 } }]],
      ['kill 5 cows and cook the beef', 'done', ['+ 5 cows fell', '+ Cooked meat +5'], [{}, { bag: { 'Raw beef': 5 } }, { bag: { 'Cooked meat': 5 }, xp: { Cooking: 150 } }], { felled: { Cow: 5 } }],
      ['kill 5 cows and cook the beef', 'unverified', ['+ 5 cows fell', '? The backpack still holds 4 Raw beef.'], [{}, { bag: { 'Raw beef': 5 } }, { bag: { 'Raw beef': 4, 'Cooked meat': 1 }, xp: { Cooking: 30 } }], { felled: { Cow: 5 } }],
      ['bury the bones', 'done', ['+ Prayer +22 xp'], [{ bag: { Bones: 5 } }, { bag: {}, xp: { Prayer: 22 } }]],
      ['bury the bones', 'unverified', ['? The backpack still holds 4 Bones.'], [{ bag: { Bones: 5 } }, { bag: { Bones: 4 }, xp: { Prayer: 4 } }]],
      ['burn all the logs', 'unverified', ['? The backpack still holds 4 Logs.'], [{ bag: { Logs: 5 } }, { bag: { Logs: 4 }, xp: { Firemaking: 40 } }]],
      // The shrimps at the end are the next catch.
      ['cook the shrimps, then catch 5 more shrimps', 'done', ['+ Shrimps +5', '+ Shrimps +5'], [caught, { bag: { Shrimps: 5 }, xp: { Cooking: 150 } }, { bag: { Shrimps: 5, 'Raw shrimps': 5 }, xp: { Fishing: 100 } }]],
      // The fire burned the other logs.
      ['burn the oak logs, then walk to falador', 'done', ['+ Firemaking +120 xp', '+ At Falador'], [{ bag: { 'Oak logs': 3, Logs: 2 } }, { bag: { Logs: 2 }, xp: { Firemaking: 120 } }, { at: [2965, 3380] }]],
      ['burn the oak logs, then walk to falador', 'unverified', ['? The backpack still holds 3 Oak logs.', '+ At Falador'], [{ bag: { 'Oak logs': 3, Logs: 2 } }, { bag: { 'Oak logs': 3 }, xp: { Firemaking: 80 } }, { at: [2965, 3380] }]],
      // The next catch or a fight can bring more of them, so there the count of the used logs must show it.
      ['burn the oak logs, then kill 5 cows', 'unverified', ['? I could not check "burn the oak logs" in the game.', '+ 5 cows fell'], [{ bag: { 'Oak logs': 3, Logs: 2 } }, { bag: { 'Oak logs': 3 }, xp: { Firemaking: 80 } }], { felled: { Cow: 5 } }],
    ]);
  });

  test('"them" is used up when the step ends, also when the next step takes the rest to the bank', () => {
    const tools = { Hammer: 1, Tinderbox: 1 };
    const [ore, bars] = [{ bag: { ...pick, ...tools, 'Iron ore': 10 }, xp: { Mining: 350 } }, { bag: { ...tools, 'Bronze bar': 5 }, xp: { Smithing: 31 } }];
    const smelt: Look = { bag: { ...tools, 'Copper ore': 5, 'Tin ore': 5 } };
    const caught = { bag: { 'Raw shrimps': 5 }, xp: { Fishing: 50 } };
    check([
      ['mine 10 iron ore, then smelt them', 'done', ['+ Iron ore +10', '+ Smithing +63 xp'], [{ bag: { ...pick, ...tools } }, ore, { bag: { ...pick, ...tools, 'Iron bar': 5 }, xp: { Smithing: 63 } }]],
      ['mine 10 iron ore, then smelt them', 'unverified', ['+ Iron ore +10', '? The backpack still holds 9 Iron ore.'], [{ bag: { ...pick, ...tools } }, ore, { bag: { ...pick, ...tools, 'Iron ore': 9, 'Iron bar': 1 }, xp: { Smithing: 13 } }]],
      // The furnace gives Smithing XP too. That is no proof of the anvil.
      ['smelt 5 bronze bars, then smith them', 'done', ['+ Bronze bars +5', '+ Smithing +93 xp'], [smelt, bars, { bag: { ...tools, 'Bronze dagger': 5 }, xp: { Smithing: 93 } }]],
      ['smelt 5 bronze bars, then smith them', 'unverified', ['+ Bronze bars +5', '? The backpack still holds 5 Bronze bar.'], [smelt, bars]],
      ['smelt 5 bronze bars, smith them, then walk to falador', 'unverified', ['+ Bronze bars +5', '? The backpack still holds 5 Bronze bar.', '+ At Falador'], [smelt, bars, { at: [2965, 3380] }]],
      ['chop 5 logs and light them', 'done', ['+ Logs +5', '+ Firemaking +200 xp'], [{ bag: tools }, { bag: { ...tools, Logs: 5 }, xp: { Woodcutting: 125 } }, { bag: tools, xp: { Firemaking: 200 } }]],
      ['chop 5 logs and light them', 'unverified', ['+ Logs +5', '? The backpack still holds 4 Logs.'], [{ bag: tools }, { bag: { ...tools, Logs: 5 }, xp: { Woodcutting: 125 } }, { bag: { ...tools, Logs: 4 }, xp: { Firemaking: 40 } }]],
      ['catch 5 shrimps, cook them and bank them', 'unverified', ['+ Shrimps +5', '? The bank got 4 Raw shrimps.', '+ Bank: 2 kinds of items added'], [{}, caught, { bag: { 'Raw shrimps': 4, Shrimps: 1 }, xp: { Cooking: 30 } }, { bag: {}, bank: { 'Raw shrimps': 4, Shrimps: 1 } }]],
      ['cook the shrimps, then bank them', 'done', ['+ Shrimps +5', '+ Bank: Shrimps +5'], [{ bag: { 'Raw shrimps': 5 } }, { bag: { Shrimps: 5 }, xp: { Cooking: 150 } }, { bag: {}, bank: { Shrimps: 5 } }]],
      ['cook the shrimps, then bank them', 'unverified', ['? The bank got 4 Raw shrimps.', '+ Bank: Shrimps +1'], [{ bag: { 'Raw shrimps': 5 } }, { bag: { 'Raw shrimps': 4, Shrimps: 1 }, xp: { Cooking: 30 } }, { bag: {}, bank: { 'Raw shrimps': 4, Shrimps: 1 } }]],
    ]);
  });

  test('the XP of one step is no proof of the next step in the same skill', () => {
    const D: [number, number] = [3092, 3243];
    const caught = { bag: { 'Raw shrimps': 5 }, xp: { Fishing: 50 } };
    const more = (skill: string) => '? I could not check that this step gave more ' + skill + ' XP.';
    check([
      ['fish at draynor, bank everything, then fish again', 'unverified', ['+ Fishing +50 xp', '+ Bank: Raw shrimps +5', more('Fishing')], [{ at: D }, caught, { bag: {}, bank: { 'Raw shrimps': 5 } }]],
      ['chop 5 logs, then train woodcutting', 'unverified', ['+ Logs +5', more('Woodcutting')], [{ bag: axe }, { bag: { ...axe, Logs: 5 }, xp: { Woodcutting: 125 } }]],
      ['light a fire, then light a fire', 'unverified', ['+ Firemaking +40 xp', more('Firemaking')], [{ bag: { Logs: 2 } }, { bag: { Logs: 1 }, xp: { Firemaking: 40 } }]],
      ['train attack, then train strength', 'done', ['+ Attack +40 xp', '+ Strength +40 xp'], [{}, { xp: { Attack: 40, Strength: 40 } }]],
      ['train attack, then train combat', 'unverified', ['+ Attack +40 xp', more('Attack')], [{}, { xp: { Attack: 40 } }]],
    ]);
  });

  test('items prove work only with the XP of that work, and a purchase only with a payment', () => {
    const rich = { bag: { Coins: 100 } };
    const bought = { bag: { Coins: 84, 'Bronze axe': 1 } };
    check([
      // The logs and the shrimps lay on the ground, where another player left them.
      ['chop 5 logs', 'unverified', ['? I saw no new Woodcutting XP.'], [{ bag: axe }, { bag: { ...axe, Logs: 5 } }]],
      ['chop 5 logs', 'done', ['+ Logs +5'], [{ bag: axe }, { bag: { ...axe, Logs: 5 }, xp: { Woodcutting: 125 } }]],
      ['catch some shrimps', 'unverified', ['? I saw no new Fishing XP.'], [{}, { bag: { 'Raw shrimps': 2 } }]],
      ['get 5 logs', 'done', ['+ Logs +5'], [{ bag: axe }, { bag: { ...axe, Logs: 5 } }]],
      ['buy 5 pots', 'done', ['+ Pots +5'], [rich, { bag: { Coins: 95, Pot: 5 } }]],
      ['buy 5 pots', 'unverified', ['? I saw no payment for it.'], [rich, { ...rich, bag: { Coins: 100, Pot: 5 } }]],
      ['buy a bronze axe for 20 gp', 'done', ['+ Bought: bronze axe for 16 gp'], [rich, bought]],
      ['buy a bronze axe for 20 gp', 'unsuccessful', ['x It cost 30 gp. The limit was 20 gp.'], [rich, { bag: { Coins: 70, 'Bronze axe': 1 } }]],
      // The other coins went into the bank.
      ['buy a bronze axe for 20 gp, then bank everything', 'done', ['+ Bought: bronze axe for at most 16 gp', '+ Bank: 2 kinds of items added'], [rich, bought, { bag: {}, bank: bought.bag, at: V }]],
      // The bot knows what both cost, and not what each cost.
      ['buy a bronze axe for 16 gp, then buy a tinderbox for 1 gp', 'unverified', ['? The request cost 17 gp in all, so I could not check the price of the bronze axe.', '? The request cost 17 gp in all, so I could not check the price of the tinderbox.'], [rich, bought, { bag: { ...bought.bag, Coins: 83, Tinderbox: 1 } }]],
      ['buy a bronze axe for 16 gp and a tinderbox for 1 gp', 'unverified', ['? The request cost 17 gp in all, so I could not check the price of the bronze axe.', '? The request cost 17 gp in all, so I could not check the price of the tinderbox.'], [rich, bought, { bag: { ...bought.bag, Coins: 83, Tinderbox: 1 } }]],
      ['buy 2 bronze axes for 40 gp', 'done', ['+ Bought: 2 bronze axes for 32 gp'], [rich, { bag: { Coins: 68, 'Bronze axe': 2 } }]],
      ['buy 2 bronze axes for 20 gp', 'unverified', ['? The request cost 32 gp in all, so I could not check the price of the bronze axes.'], [rich, { bag: { Coins: 68, 'Bronze axe': 2 } }]],
      ['buy a bronze axe for 40 gp, then buy another bronze axe for 40 gp', 'unverified', ['+ Bought: bronze axe for at most 16 gp', '? I could not check the purchase and its price.'], [rich, bought]],
    ]);
  });

  test('numbers, lists and "more" are read the way that players write them', () => {
    const oak = (n: number): Look[] => [{ bag: axe }, { bag: { ...axe, 'Oak logs': n }, xp: { Woodcutting: n * 37 } }];
    const mined = (copper: number, tin: number): Look[] => [{ bag: pick }, { bag: { ...pick, 'Copper ore': copper, 'Tin ore': tin }, xp: { Mining: 170 } }];
    check([
      ['can u chop twenty oak logs for me pls', 'done', ['+ Oak logs +20'], oak(20)],
      ['chop twenty oak logs', 'unverified', ['? I saw 19 of 20 new oak logs.'], oak(19)],
      ['chop at least 10 oak logs', 'done', ['+ Oak logs +12'], oak(12)],
      ['chop at least 10 oak logs', 'unverified', ['? I saw 9 of 10 new oak logs.'], oak(9)],
      // The bot names what did not come, but only when it knows the words: the logs of the third request came.
      ['chop 10 oak logs', 'unverified', ['? I saw no new oak logs.'], [{ bag: axe }]],
      ['chop 10 oak logs', 'unverified', ['? I saw no new oak logs.'], [{ bag: axe }, { bag: { ...axe, Logs: 10 }, xp: { Woodcutting: 250 } }]],
      ['chop 10 oak logs somehow', 'unverified', [], oak(10)],
      // Only a normal tree falls at its first log.
      ['chop 10 trees', 'done', ['+ Logs +10'], [{ bag: axe }, { bag: { ...axe, Logs: 10 }, xp: { Woodcutting: 250 } }]],
      ['chop 10 trees', 'done', ['+ Oak logs +10', '? I did not check "10 trees".'], oak(10)],
      ['cut down 10 oak trees', 'done', ['+ Oak +10', '? I did not check "10 oak trees".'], oak(10)],
      ['chop a few oak trees near lumbridge', 'done', ['+ Oak +10', '? I did not check "a few oak trees".'], oak(10)],
      ['chop an oak tree', 'done', ['+ Oak +3'], oak(3)],
      ['chop 2 bags of oak logs', 'unverified', ['? I saw 27 of 40 new oak logs.'], oak(27)],
      ['chop oak logs until the bag is full', 'done', ['+ Oak logs +27', '+ The backpack is full'], oak(27)],
      ['chop oak logs until the bag is full', 'unverified', ['+ Oak logs +25', '? The backpack still has 2 free slots.'], oak(25)],
      ['chop oak logs until the bag is full', 'unverified', ['+ Oak logs +26', '? The backpack still has 1 free slot.'], oak(26)],
      // The bank visit emptied the backpack, so a whole bag of new items must show it.
      ['mine until the bag is full, then bank everything', 'done', ['+ Mining +945 xp', '+ Bank: Coal +27'], [{}, { bag: { Coal: 27 }, xp: { Mining: 945 } }, { bag: {}, bank: { Coal: 27 }, at: V }]],
      ['fish until full then bank', 'unverified', ['+ Fishing +50 xp', '? I could not check "until the bag is full".', '+ Bank: Raw shrimps +5'], [{}, { bag: { 'Raw shrimps': 5 }, xp: { Fishing: 50 } }, { bag: {}, bank: { 'Raw shrimps': 5 }, at: V }]],
      ['kill cows until the bag is full, then bank everything', 'unverified', ['+ 14 cows fell', '? I could not check "until the bag is full".', '+ Bank: Cowhide +28'], [{}, { bag: { Cowhide: 28 } }, { bag: {}, bank: { Cowhide: 28 }, at: V }], { felled: { Cow: 14 } }],
      ['go kill a couple of goblins', 'done', ['+ 2 goblins fell'], [{}], { felled: { Goblin: 2 } }],
      ['go kill a couple of goblins', 'unverified', ['? I saw 1 of 2 goblins fall.'], [{}], { felled: { Goblin: 1 } }],
      // "A few" is no single one, and nobody can say how many "a lot" is.
      ['kill a few goblins', 'done', ['+ 3 goblins fell'], [{}], { felled: { Goblin: 3 } }],
      ['kill a few goblins', 'unverified', ['? I saw 1 of 3 goblins fall.'], [{}], { felled: { Goblin: 1 } }],
      ['chop several logs', 'unverified', [], [{ bag: axe }, { bag: { ...axe, Logs: 1 }, xp: { Woodcutting: 25 } }]],
      ['kill a lot of goblins', 'unverified', [], [{}], { felled: { Goblin: 1 } }],
      ['kill 5 cows, then a few goblins', 'unverified', ['+ 5 cows fell', '? I saw 2 of 3 goblins fall.'], [{}], { felled: { Cow: 5, Goblin: 2 } }],
      ['make 10k', 'done', ['+ Coins +10,400'], [{ bag: { Coins: 5 } }, { bag: { Coins: 10_405 } }]],
      ['make 10k', 'unverified', ['? I saw 400 of 10,000 new coins.'], [{ bag: { Coins: 5 } }, { bag: { Coins: 405 } }]],
      ['mine 5 copper and 5 tin', 'done', ['+ Copper +5', '+ Tin +5'], mined(5, 5)],
      ['mine 5 copper and 5 tin', 'unverified', ['+ Copper +5', '? I saw 4 of 5 new tin.'], mined(5, 4)],
      // "Them" is the copper too.
      ['mine 5 copper and 5 tin, then bank them', 'done', ['+ Copper +5', '+ Tin +5', '+ Bank: 2 kinds of items added'], [...mined(5, 5), { bag: pick, bank: { 'Copper ore': 5, 'Tin ore': 5 } }]],
      ['mine 5 copper and 5 tin, then bank them', 'unverified', ['+ Copper +5', '+ Tin +5', '? I did not see the copper ore go into the bank.'], [...mined(5, 5), { bag: { ...pick, 'Copper ore': 5 }, bank: { 'Tin ore': 5 } }]],
      ['kill cows and goblins', 'done', ['+ 3 cows fell', '+ 1 goblin fell'], [{}], { felled: { Cow: 3, Goblin: 1 } }],
      ['kill 5 of the goblins', 'unverified', ['? I saw 4 of 5 goblins fall.'], [{}], { felled: { Goblin: 4 } }],
      ['kill cows and goblins', 'unverified', ['+ 3 cows fell', '? I could not check "kill goblins" in the game.'], [{}], { felled: { Cow: 3 } }],
      ['kill 5 cows, then 5 more', 'done', ['+ 10 cows fell', '+ 10 cows fell'], [{}], { felled: { Cow: 10 } }],
      ['kill 5 cows, then 5 more', 'unverified', ['+ 5 cows fell', '? I saw 5 of 10 cows fall.'], [{}], { felled: { Cow: 5 } }],
      // The bot does not know what "more" is here, so it counts nothing.
      ['kill 5 more', 'unverified', [], [{}], { felled: { Cow: 5 } }],
      ['kill 5 cows or goblins', 'unverified', [], [{}], { felled: { Goblin: 5 } }],
    ]);
  });

  test('two verbs for one thing are one step, and "there" is the place of the trip', () => {
    const goblins = { felled: { Goblin: 5 } };
    const iron = (n: number): Look[] => [{ bag: pick }, { bag: { ...pick, 'Iron ore': n }, xp: { Mining: n * 35 } }];
    check([
      ['go fight and kill 5 goblins', 'done', ['+ 5 goblins fell'], [{}], goblins],
      ['find and kill 5 goblins', 'done', ['+ 5 goblins fell'], [{}], goblins],
      ['mine and collect 10 iron ore', 'done', ['+ Iron ore +10'], iron(10)],
      ['mine and collect 10 iron ore', 'unverified', ['? I saw 5 of 10 new iron ore.'], iron(5)],
      // Nobody banks the bones before the account has them.
      ['go bank and collect 5 bones', 'done', ['+ Bank: Logs +1', '+ Bones +5'], [{ bag: { Logs: 1 } }, { bag: {}, bank: { Logs: 1 }, at: V }, { bag: { Bones: 5 } }]],
      ['go to lumbridge and kill 5 goblins there', 'done', ['+ At Lumbridge', '+ 5 goblins fell'], [{}], goblins],
      ['go to draynor and fish there', 'done', ['+ At Draynor Village', '+ Fishing +40 xp'], [{}, { at: [3092, 3243], xp: { Fishing: 40 } }]],
      ['go to falador and kill 5 goblins there', 'unverified', ['? The account ended at Lumbridge (3222, 3218), not at the place you asked for.', '+ 5 goblins fell', '? I did not see the account at work near Falador.'], [{}], goblins],
      // The account started in Falador. That proves the trip and not the fight.
      ['go to falador and kill 5 goblins there', 'unverified', ['+ At Falador', '+ 5 goblins fell', '? I did not see the account at work near Falador.'], [{ at: [2965, 3380] }, { at: [3258, 3240], xp: { Attack: 100 } }], goblins],
      // Five goblins fell, so "I saw 0 of 5" would be untrue.
      ['kill 5 goblins there', 'unverified', [], [{}], goblins],
      ['kill a goblin and bring me the bones', 'unverified', ['+ 5 goblins fell', '? I could not check "bring me the bones" in the game.'], [{}], goblins],
    ]);
  });

  test('a word for a kind of item means each item of that kind', () => {
    const [oak, willow] = [{ 'Oak logs': 5 }, { 'Willow logs': 5 }];
    const cows = { felled: { Cow: 5 } };
    check([
      ['chop 5 logs', 'done', ['+ Oak logs +5'], [{ bag: axe }, { bag: { ...axe, ...oak }, xp: { Woodcutting: 187 } }]],
      ['catch 5 fish', 'done', ['+ Raw salmon and Raw trout +5'], [{}, { bag: { 'Raw trout': 3, 'Raw salmon': 2 }, xp: { Fishing: 290 } }]],
      ['get 5 lobsters', 'done', ['+ Raw lobster +5'], [{}, { bag: { 'Raw lobster': 5 } }]],
      ['cook some fish', 'unverified', [], [{}, { bag: { 'Raw trout': 3 }, xp: { Fishing: 150 } }]],
      ['make 5 iron bars', 'unverified', [], [{ bag: pick }, { bag: { ...pick, 'Iron ore': 5 }, xp: { Mining: 175 } }]],
      ['bank the logs', 'done', ['+ Bank: Oak logs and Willow logs +10'], [{ bag: { ...axe, ...oak, ...willow } }, { bag: axe, bank: { ...oak, ...willow } }]],
      ['bank the logs', 'unverified', ['? The bank holds more now, but the backpack still holds 5 of them.'], [{ bag: { ...axe, ...oak, ...willow } }, { bag: { ...axe, ...willow }, bank: oak }]],
      ['kill 5 cows and bank the hides', 'done', ['+ 5 cows fell', '+ Bank: Cowhide +5'], [{}, { bag: { Cowhide: 5 } }, { bag: {}, bank: { Cowhide: 5 } }], cows],
      ['kill 5 cows and bank the hides', 'unverified', ['+ 5 cows fell', '? I could not check "bank the hides" in the game.'], [{}, { bag: { Cowhide: 5, Bones: 5 } }, { bag: { Cowhide: 5 }, bank: { Bones: 5 } }], cows],
      ['kill 5 cows and loot their hides', 'unverified', ['+ 5 cows fell', '? I could not check "loot their hides" in the game.'], [{}], cows],
    ]);
  });

  test('"fish at Draynor" names the work, and its XP proves it', () => {
    const D: [number, number] = [3092, 3243];
    const xp = { Fishing: 40, Mining: 40, Firemaking: 40, Attack: 40 };
    check([
      ['fish at draynor', 'done', ['+ Fishing +40 xp'], [{ at: D }, { xp }]],
      ['fish at draynor', 'unverified', ['+ Fishing +40 xp', '? I did not see the account at work near Draynor Village.'], [{}, { at: [2965, 3380], xp }]],
      ['fish at draynor', 'unverified', ['? I saw no new Fishing XP.'], [{ at: D }]],
      ['mine for 10 minutes', 'unverified', ['+ Mining +40 xp', '? I could not check "for 10 minutes".'], [{}, { xp }]],
      ['mine near (3285, 3365)', 'unverified', ['+ Mining +40 xp', '? I did not see the account at work near (3285, 3365).'], [{}, { xp }]],
      ['chop 5 logs near (3230, 3240)', 'done', ['+ Logs +5'], [{ bag: axe }, { bag: { ...axe, Logs: 5 }, xp: { Woodcutting: 125 } }]],
      ['fish until lvl 40', 'done', ['+ Fishing is level 40'], [{}, { xp, level: { Fishing: 40 } }]],
      ['fish until lvl 40', 'unsuccessful', ['x Fishing is level 39. You asked for level 40.'], [{}, { xp, level: { Fishing: 39 } }]],
      ['go fishing until level 40', 'unsuccessful', ['x Fishing is level 39. You asked for level 40.'], [{}, { xp, level: { Fishing: 39 } }]],
      ['get our mining level to 20', 'done', ['+ Mining is level 20'], [{}, { xp, level: { Mining: 20 } }]],
      ['get level 20 in mining', 'unsuccessful', ['x Mining is level 19. You asked for level 20.'], [{}, { xp, level: { Mining: 19 } }]],
      // Two hours are enough for this one.
      // That can be 28 pieces of ore. So it is no level that the account missed.
      ['mine until 28', 'unverified', [], [{ bag: pick }, { bag: { ...pick, 'Iron ore': 27 }, xp: { Mining: 945 } }]],
      ['fish for 2 hours or until level 40', 'unverified', ['+ Fishing +40 xp', '? I could not check "for 2 hours or until level 40".'], [{}, { xp, level: { Fishing: 39 } }]],
      ['light a fire', 'done', ['+ Firemaking +40 xp'], [{ bag: { Logs: 2 } }, { bag: { Logs: 1 }, xp }]],
      ['train attack on goblins', 'done', ['+ Attack +40 xp', '+ 2 goblins fell'], [{}, { xp }], { felled: { Goblin: 2 } }],
      ['train attack on goblins', 'unverified', ['+ Attack +40 xp', '? I could not check "fight goblins" in the game.'], [{}, { xp }], { felled: { Cow: 2 } }],
      ['train woodcutting on oaks', 'unverified', ['+ Woodcutting +40 xp', '? I could not check "for oaks".'], [{ bag: axe }, { bag: { ...axe, Logs: 1 }, xp: { Woodcutting: 40 } }]],
      ['train combat', 'done', ['+ Attack +40 xp'], [{}, { xp }]],
      ['train combat', 'unverified', ['? I saw no new combat XP.'], [{}, { xp: { Fishing: 40 } }]],
      ['wield a rune scimitar', 'done', ['+ Worn: rune scimitar'], [{ bag: { 'Rune scimitar': 1 } }, { bag: {}, worn: { 'Rune scimitar': 1 } }]],
      ['kill 5 goblins with magic', 'unverified', ['+ 5 goblins fell', '? I could not check "with magic".'], [{}], { felled: { Goblin: 5 } }],
    ]);
  });

  test('a place on the map and a time are a part of the request too', () => {
    const cut = { bag: { ...axe, Logs: 5 }, xp: { Woodcutting: 125 } };
    const [L, F, D, nearV]: [number, number][] = [[3222, 3218], [2965, 3380], [3092, 3243], [3230, 3370]];
    const eastMine: Look[] = [{ bag: pick, at: [3285, 3365] }, { bag: { ...pick, 'Copper ore': 5 }, xp: { Mining: 88 } }];
    const smelted: Look[] = [{ bag: { 'Copper ore': 5, 'Tin ore': 5 }, at: [3275, 3186] }, { bag: { 'Bronze bar': 5 }, xp: { Smithing: 31 } }];
    check([
      ['chop 5 logs in varrock', 'done', ['+ Logs +5'], [{ bag: axe }, { ...cut, at: V }, { at: L }]],
      ['chop 5 logs in varrock', 'unverified', ['+ Logs +5', '? I did not see the account at work near Varrock.'], [{ bag: axe }, cut]],
      // The account can start in a place and do the work elsewhere, or work there and use another bank.
      ['chop 5 logs in varrock', 'unverified', ['+ Logs +5', '? I did not see the account at work near Varrock.'], [{ bag: axe, at: V }, { ...cut, at: L }]],
      ['kill 5 cows near falador', 'unverified', ['+ 5 cows fell', '? I did not see the account at work near Falador.'], [{ at: F }, { at: L, xp: { Attack: 150 } }], { felled: { Cow: 5 } }],
      ['chop 5 logs in varrock and bank them', 'done', ['+ Logs +5', '+ Bank: Logs +5'], [{ bag: axe, at: V }, cut, { bag: axe, bank: { Logs: 5 }, at: D }]],
      ['get 5 feathers in varrock', 'done', ['+ Feathers +5'], [{ at: V }, { bag: { Feather: 5 } }, { at: L }]],
      ...['get 5 feathers in varrock', 'pick up 5 feathers near varrock'].map((request): Row => [request, 'unverified', ['+ Feathers +5', '? I did not see it happen near Varrock.'], [{ at: V }, { bag: { Feather: 5 }, at: L }]]),
      ['buy a pot in varrock', 'done', ['+ Pot +1'], [{ bag: { Coins: 9 } }, { bag: { Coins: 8, Pot: 1 }, at: V }, { at: L }]],
      ['buy a pot in varrock', 'unverified', ['+ Pot +1', '? I did not see it happen near Varrock.'], [{ bag: { Coins: 9 }, at: V }, { bag: { Coins: 8, Pot: 1 }, at: D }]],
      ['buy a pot in varrock', 'done', ['+ Pot +1', '? I did not check "in varrock".'], [{ bag: { Coins: 9 } }, { bag: { Coins: 8, Pot: 1 }, at: [3130, 3420] }]],
      // The furnace of Al Kharid is near Lumbridge and not in it. The map says so, and the bot does not call it a failure.
      ['smelt 5 bronze bars in al kharid', 'done', ['+ Bronze bars +5'], smelted],
      ['smelt 5 bronze bars in lumbridge', 'done', ['+ Bronze bars +5', '? I did not check "in lumbridge".'], smelted],
      ['smelt 5 bronze bars near lumbridge', 'done', ['+ Bronze bars +5'], smelted],
      ['smelt 5 bronze bars in falador', 'unverified', ['+ Bronze bars +5', '? I did not see the account at work near Falador.'], smelted],
      ['kill 5 goblins near lumbridge', 'unverified', ['+ 5 goblins fell', '? I did not see the account at work near Lumbridge.'], [{ at: F }], { felled: { Goblin: 5 } }],
      ['visit falador', 'done', ['+ At Falador'], [{}, { at: F }]],
      ['visit falador', 'unverified', ['? The account ended at Lumbridge (3222, 3218), not at the place you asked for.'], [{ at: F }, { at: L }]],
      // Another place far away has the same word in its name. A part of the place counts, and "the swamp" can be any swamp.
      ['go to barbarian village', 'unverified', ['? The account ended at Unknown (2552, 3566), not at the place you asked for.'], [{}, { at: [2552, 3566] }]],
      ["go to the wizards' tower", 'unverified', ['? The account ended at Unknown (2907, 3335), not at the place you asked for.'], [{}, { at: [2907, 3335] }]],
      ["go to the dark wizards' tower", 'done', ["+ At Dark Wizards' Tower"], [{}, { at: [2907, 3335] }]],
      ['chop 5 logs in barbarian village', 'unverified', ['+ Logs +5', '? I did not see the account at work near Barbarian Village.'], [{ bag: axe }, { ...cut, at: [2552, 3566] }]],
      ['go to lumbridge', 'done', ['+ At Lumbridge Swamp'], [{}, { at: [3241, 3152] }]],
      ['go to the swamp', 'done', ['+ At Lumbridge Swamp'], [{}, { at: [3241, 3152] }]],
      // The bot stands in the yard of the castle, and the map knows only its cellar. "The trees" are not the Tree Gnome Village, and "the goblins" are not only in Goblin Village.
      ...['go to lumbridge castle', 'go to the castle', 'go to the trees', 'go to the goblins'].map((request): Row => [request, 'unverified', [], [{}, { at: [3222, 3218] }]]),
      ['go to lumbridge castle', 'unverified', ['? The account ended at Varrock West (3185, 3440), not at the place you asked for.'], [{}, { at: V }]],
      ['go to varrock palace', 'unverified', [], [{}, { at: [3212, 3470] }]],
      ['go to the edgeville dungeon', 'unverified', ['? The account ended at Edgeville (3097, 3468), not at the place you asked for.'], [{}, { at: [3097, 3468] }]],
      // These trees grow west of Varrock, near Draynor Manor. That is a place of its own.
      ['chop 5 logs near draynor', 'unverified', ['+ Logs +5', '? I did not see the account at work near Draynor Village.'], [{ bag: axe }, { ...cut, at: [3167, 3420] }]],
      ['chop 5 logs near draynor manor', 'done', ['+ Logs +5'], [{ bag: axe }, { ...cut, at: [3167, 3420] }]],
      // The map has more than one place with this word in its name, and the account was at none of them.
      ['chop 5 logs near ardougne', 'unverified', ['+ Logs +5', '? I did not see the account at work near Ardougne.'], [{ bag: axe }, cut]],
      ['chop 5 logs near ardougne', 'done', ['+ Logs +5'], [{ bag: axe, at: [2620, 3300] }, cut]],
      ...['withdraw 5 logs from the varrock bank', 'get 5 logs from the bank in varrock'].flatMap((request): Row[] => [
        [request, 'done', ['+ Bank: logs \u22125'], [{ bank: { Logs: 9 } }, { bag: { Logs: 5 }, bank: { Logs: 4 }, at: V }]],
        [request, 'unverified', ['+ Bank: logs \u22125', '? I did not see the account at the bank: Varrock.'], [{ bank: { Logs: 9 }, at: nearV }, { bag: { Logs: 5 }, bank: { Logs: 4 }, at: D }]],
      ]),
      // The account came near Varrock, but the logs went into another bank. Lumbridge has no bank at all.
      ['chop 5 logs and bank them in varrock', 'done', ['+ Logs +5', '+ Bank: Logs +5'], [{ bag: axe }, cut, { bag: axe, bank: { Logs: 5 }, at: V }]],
      ['chop 5 logs and bank them in varrock', 'unverified', ['+ Logs +5', '+ Bank: Logs +5', '? I did not see the account at the bank: Varrock.'], [{ bag: axe }, { ...cut, at: nearV }, { bag: axe, bank: { Logs: 5 }, at: D }]],
      // The account started at the bank of Varrock and used another one.
      ['chop 5 logs and bank them in varrock', 'unverified', ['+ Logs +5', '+ Bank: Logs +5', '? I did not see the account at the bank: Varrock.'], [{ bag: axe, at: V }, { ...cut, at: D }, { bag: axe, bank: { Logs: 5 }, at: D }]],
      // Work after a trip is work at its end. The logs of Draynor are none of Varrock.
      ['go to varrock and chop 5 logs', 'done', ['+ At Varrock West', '+ Logs +5'], [{ bag: axe }, { ...cut, at: V }]],
      ['go to varrock and chop 5 logs', 'unverified', ['+ At Varrock West', '+ Logs +5', '? I did not see the account at work near Varrock.'], [{ bag: axe, at: V }, { ...cut, at: D }]],
      ['go to varrock and chop 5 logs near draynor', 'done', ['+ At Varrock West', '+ Logs +5'], [{ bag: axe, at: V }, { ...cut, at: D }]],
      ['go to varrock and buy a pot', 'done', ['+ At Varrock West', '+ Pot +1'], [{ bag: { Coins: 9 } }, { at: V }, { bag: { Coins: 8, Pot: 1 } }]],
      ['go to varrock and buy a pot', 'unverified', ['+ At Varrock West', '+ Pot +1', '? I did not see it happen near Varrock.'], [{ bag: { Coins: 9 }, at: V }, { bag: { Coins: 8, Pot: 1 }, at: D }]],
      ['go to varrock and buy a pot for 5 gp', 'unverified', ['+ At Varrock West', '+ Bought: pot for at most 1 gp', '? I did not see it happen near Varrock.'], [{ bag: { Coins: 9 }, at: V }, { bag: { Coins: 8, Pot: 1 }, at: D }]],
      ...['go to the bank in varrock, then chop 5 logs', 'walk to varrock west bank and chop 5 logs'].map((request): Row => [request, 'done', ['+ At the bank: Varrock West', '+ Logs +5'], [{ bag: axe }, { at: V }, { ...cut, at: D }]]),
      // The bank after a trip is the one at its end. Lumbridge has none, so there the nearest one will do.
      ['chop 5 logs, go to varrock and bank them', 'done', ['+ Logs +5', '+ At Varrock West', '+ Bank: Logs +5'], [{ bag: axe }, { ...cut, at: D }, { bag: axe, bank: { Logs: 5 }, at: V }]],
      ['chop 5 logs, go to varrock and bank them', 'unverified', ['+ Logs +5', '+ At Varrock West', '+ Bank: Logs +5', '? I did not see the account at the bank: Varrock.'], [{ bag: axe, at: V }, { ...cut, at: D }, { bag: axe, bank: { Logs: 5 }, at: D }]],
      ...['open the bank in varrock', 'open a bank near varrock'].flatMap((request): Row[] => [
        [request, 'done', ['+ The bank was open'], [{}, { bank: {}, at: V }, { at: D }]],
        [request, 'unverified', ['+ The bank was open', '? I did not see the account at the bank: Varrock.'], [{ at: V }, { bank: {}, at: D }]],
      ]),
      ['go to varrock and open the bank', 'unverified', ['+ At Varrock West', '+ The bank was open', '? I did not see the account at the bank: Varrock.'], [{ at: V }, { bank: {}, at: D }]],
      ['go to lumbridge and bank everything', 'done', ['+ At Lumbridge', '+ Bank: Logs +5'], [{ bag: { Logs: 5 }, at: F }, { at: L }, { bag: {}, bank: { Logs: 5 }, at: D }]],
      ['chop 5 logs and bank them at varrock east', 'unverified', ['+ Logs +5', '+ Bank: Logs +5', '? I did not see the account at the bank: Varrock East.'], [{ bag: axe }, cut, { bag: axe, bank: { Logs: 5 }, at: V }]],
      ['chop 5 logs and bank them in lumbridge', 'done', ['+ Logs +5', '+ Bank: Logs +5', '? I did not check "in lumbridge".'], [{ bag: axe, at: L }, cut, { bag: axe, bank: { Logs: 5 }, at: D }]],
      ['chop 5 logs near varrock and bank them', 'done', ['+ Logs +5', '+ Bank: Logs +5'], [{ bag: axe }, { ...cut, at: nearV }, { bag: axe, bank: { Logs: 5 }, at: D }]],
      // Near means near, and a dungeon lies below its place.
      ['kill 5 cows near lumbridge', 'done', ['+ 5 cows fell'], [{ at: [3258, 3290] }], { felled: { Cow: 5 } }],
      ['kill 5 hill giants at edgeville', 'done', ['+ 5 hill giants fell'], [{ at: [3115, 9840] }], { felled: { 'Hill Giant': 5 } }],
      ['mine 5 coal in falador', 'done', ['+ Coal +5'], [{ bag: pick, at: [3040, 9780] }, { bag: { ...pick, Coal: 5 }, xp: { Mining: 250 } }]],
      // The mine lies south-east of the town. The bot does not say "yes" to another side, or to "outside" for work in the town.
      ...['south-east of', 'south east of', 'south of', 'outside'].map((way): Row => [`mine 5 copper ${way} varrock`, 'done', ['+ Copper +5'], eastMine]),
      ...['north of', 'south-west of'].map((way): Row => [`mine 5 copper ${way} varrock`, 'done', ['+ Copper +5', `? I did not check "${way} varrock".`], eastMine]),
      ...['south of', 'outside'].map((way): Row => [`chop 5 logs ${way} varrock`, 'done', ['+ Logs +5', `? I did not check "${way} varrock".`], [{ bag: axe, at: V }, cut]]),
      ['mine 5 copper south of falador', 'unverified', ['+ Copper +5', '? I did not see the account at work near Falador.'], eastMine],
      // A name that the map does not have can be anywhere. The receipt gets no seal then.
      ['kill 5 chickens at the old farm', 'done', ['+ 5 chickens fell', '? I did not check "at the old farm".'], [{ at: F }], { felled: { Chicken: 5 } }],
      ['kill 5 goblins in full rune near lumbridge', 'done', ['+ 5 goblins fell', '? I did not check "in full rune".'], [{}], { felled: { Goblin: 5 } }],
      // The bot sees who spoke, and not about what. It never says that a person who spoke said nothing.
      ['talk to ned in draynor about ropes', 'done', ['+ Ned spoke with us', '? I did not check "about ropes".'], [{ at: D }], { talked: ['Ned'] }],
      // Ned spoke, so "no words from him" can be false.
      ...['talk to him', 'talk to him about ropes', 'talk to someone in draynor', 'talk to that guy', 'talk to an npc'].map((request): Row => [request, 'unverified', [], [{ at: D }], { talked: ['Ned'] }]),
      ['talk to aggie about ropes', 'unverified', ['? I saw no words from "aggie about ropes".'], [{ at: D }], { talked: ['Ned'] }],
      ['go to draynor, then talk to ned and aggie', 'unverified', ['+ At Draynor Village', '? I could not check "talk to ned and aggie" in the game.'], [{ at: D }], { talked: ['Ned'] }],
      ['get 20 feathers from chickens', 'done', ['+ Feathers +20'], [{}, { bag: { Feather: 20 } }], { felled: { Chicken: 4 } }],
      ['get 20 feathers from chickens', 'done', ['+ Feathers +20', '? I did not check "from chickens".'], [{}, { bag: { Feather: 20 } }]],
      ['kill 5 goblins in a safe way', 'done', ['+ 5 goblins fell', '? I did not check "in a safe way".'], [{}], { felled: { Goblin: 5 } }],
      // The feathers are still in the backpack. Nobody looked into the bank for them.
      ['get 100 feathers in the bank', 'done', ['+ Feathers +100', '? I did not check "in the bank".'], [{ at: V }, { bag: { Feather: 100 } }]],
      ['get 100 feathers near the bank', 'done', ['+ Feathers +100'], [{ at: V }, { bag: { Feather: 100 } }]],
      // "Range" is a place to cook and a short name for Ranged.
      ['cook 5 shrimps on the range', 'done', ['+ Shrimps +5', '? I did not check "on the range".'], [{ bag: { 'Raw shrimps': 5 } }, { bag: { Shrimps: 5 }, xp: { Cooking: 150 } }]],
      ['get 20 in range', 'done', ['+ Ranged is level 20'], [{}, { level: { Ranged: 20 } }]],
      // The XP and the payment show these places.
      ['chop 5 logs from the trees', 'done', ['+ Logs +5'], [{ bag: axe, at: F }, cut]],
      ['buy a pot from the shop', 'done', ['+ Pot +1'], [{ bag: { Coins: 9 }, at: F }, { bag: { Coins: 8, Pot: 1 } }]],
      ['buy a pot from the general store', 'done', ['+ Pot +1', '? I did not check "from the general store".'], [{ bag: { Coins: 9 }, at: F }, { bag: { Coins: 8, Pot: 1 } }]],
      // Nobody saw if Bob got them, or what they cost. The XP of the work and a quest are only reasons for it.
      ['get 5 logs for bob', 'done', ['+ Logs +5', '? I did not check "for bob".'], [{ bag: axe }, cut]],
      ['chop 5 logs near lumbridge for bob', 'done', ['+ Logs +5', '? I did not check "for bob".'], [{ bag: axe }, cut]],
      ['get a bronze axe for free', 'done', ['+ Bronze axe +1', '? I did not check "for free".'], [{ bag: { Coins: 90 } }, { bag: { ...axe, Coins: 74 } }]],
      ['chop 5 logs for xp', 'done', ['+ Logs +5'], [{ bag: axe }, cut]],
      ['chop 5 logs for firemaking', 'done', ['+ Logs +5'], [{ bag: axe }, cut]],
      ["get 5 logs for doric's quest", 'done', ['+ Logs +5'], [{ bag: axe }, cut], { list: { "doric's quest": 'started' } }],
      ['chop 5 logs in 5 minutes', 'unverified', ['+ Logs +5', '? I could not check "in 5 minutes".'], [{ bag: axe }, cut]],
      ['chop 5 logs in one trip', 'unverified', ['+ Logs +5', '? I could not check "in one trip".'], [{ bag: axe }, cut]],
      ['train fishing for 2h', 'unverified', ['+ Fishing +40 xp', '? I could not check "for 2h".'], [{}, { xp: { Fishing: 40 } }]],
      ['chop 5 logs by tonight', 'unverified', ['+ Logs +5', '? I could not check "by tonight".'], [{ bag: axe }, cut]],
      ['kill 5 goblins without dying', 'done', ['+ 5 goblins fell', '? I did not check the limits in your request.'], [{}], { felled: { Goblin: 5 } }],
      ['kill 5 goblins but keep the key', 'done', ['+ 5 goblins fell', '? I did not check the limits in your request.'], [{}], { felled: { Goblin: 5 } }],
      ['kill 5 goblins but keep the key', 'unverified', ['? I saw 3 of 5 goblins fall.', '? I did not check the limits in your request.'], [{}], { felled: { Goblin: 3 } }],
      ['chop 5 logs, do not bank them', 'done', ['+ Logs +5', '? I did not check the limits in your request.'], [{ bag: axe }, cut]],
      ["chop 5 logs but don't forget to bank them", 'unverified', ['+ Logs +5', '? I did not see the logs go into the bank.'], [{ bag: axe }, cut]],
      ['chop 5 logs and keep them in the bank', 'unverified', ['+ Logs +5', '? I could not check "keep them in the bank" in the game.'], [{ bag: axe }, cut]],
    ]);
  });

  test('a full list of places has lost its first ones, so it can prove a visit and nothing else', () => {
    const trail = [{ x: V[0], z: V[1], plane: 0, worked: true }, ...Array.from({ length: TRAIL_MAX - 1 }, () => ({ x: 2965, z: 3380, plane: 0 }))];
    const ask = (request: string) => judgeRequest(request, { gainedItems: { Logs: 5 }, bank: {}, deeds: { trail, talked: [], hit: {}, felled: {} } } as unknown as RunningInstruction, null, null, noQuests, done);
    const logs = { state: 'yes' as const, text: 'Logs +5' };
    expect(ask('chop 5 logs in varrock')).toEqual({ correction: null, proof: [logs] });
    expect(ask('chop 5 logs in lumbridge')).toEqual({ correction: null, proof: [logs, { state: 'unknown', text: 'I did not check "in lumbridge".' }] });
  });

  test('a long message without sense is judged quickly', () => {
    const started = performance.now();
    for (const word of ['at ', 'at at in ', 'for me ', 'kill x, y, ', 'mine 5 x and 5 y ', ' ']) play('kill 5 cows ' + word.repeat(Math.ceil(4000 / word.length)), [{}], { felled: { Cow: 5 } });
    expect(performance.now() - started).toBeLessThan(1500);
  });

  test('a number, a step or a way of working that no rule knows never gets a seal', () => {
    const sealed: string[] = [];
    const ask = (request: string, looks: Look[], rest?: Rest) => {
      const { ended, facts } = play(request, looks, rest);
      if (ended === 'done' && facts.every(fact => fact.startsWith('+ '))) sealed.push(request);
    };
    const work: [verb: string, what: string, looks: Look[], rest?: Rest][] = [
      ['chop', 'oak logs', [{ bag: axe }, { bag: { ...axe, 'Oak logs': 9 }, xp: { Woodcutting: 337 } }]],
      ['mine', 'iron', [{ bag: pick }, { bag: { ...pick, 'Iron ore': 9 }, xp: { Mining: 315 } }]],
      ['kill', 'cows', [{}, { xp: { Attack: 300 } }], { felled: { Cow: 9 } }],
      ['bury', 'bones', [{ bag: { Bones: 9 } }, { bag: {}, xp: { Prayer: 40 } }]],
      ['cook', 'shrimps', [{ bag: { 'Raw shrimps': 9 } }, { bag: { Shrimps: 9 }, xp: { Cooking: 270 } }]],
      ['bank', 'coal', [{ bag: { Coal: 9 } }, { bag: {}, bank: { Coal: 9 }, at: V }]],
    ];
    for (const [verb, what, looks, rest] of work) {
      ask(verb + ' ' + what, looks, rest);
      expect(sealed.splice(0)).toEqual([verb + ' ' + what]);
      // The game showed nine.
      for (const ten of ['10', 'ten', 'at least 10', 'about ten', 'a total of 10', 'another 10', '10+', '10-15', '10 to 15', '10x', 'x10', 'up to 10', 'exactly 10', 'a dozen', '10 of the', 'all 10']) {
        for (const request of [`${verb} ${ten} ${what}`, `${verb} ${what}, ${ten}`, `${verb} ${what} at lumbridge ${ten}`, `${verb} ${what} for me ${ten}`, `${verb} ${what} until we have ${ten}`]) ask(request, looks, rest);
      }
      // The game showed the first step only.
      for (const join of [' and ', ', ', '. ', '\n', ' - ', ' > ', ' & ', ' + ', ' n ', ' plus ', ' then ', ', later ', ' and finally ', ' and when done ', ' followed by ', ' but first ', ' near lumbridge and ', ' for me and ', ' and please ', ' and dont forget to ']) {
        for (const next of ['kill 5 chickens', 'sell them', 'go to falador', 'smith a sword', 'dance', 'do it again', 'use the furnace']) ask(verb + ' ' + what + join + next, looks, rest);
      }
      // The bot cannot see any of this.
      for (const way of ['in full rune', 'by hand', 'with magic', 'at full health', 'at night', 'in 5 minutes', 'all day', 'twice', '3 times', 'without dying', 'but keep the axe', 'before noon', 'only if it is safe', 'like last time', 'at the old farm', 'for bob', 'for free', 'and stay there']) {
        ask(verb + ' ' + what + ' ' + way, looks, rest);
      }
    }
    expect(sealed).toEqual([]);
  });
});
