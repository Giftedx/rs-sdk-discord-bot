import { describe, expect, test } from 'bun:test';
import type { InstructionResult } from '../agent/loop';
import type { RunningInstruction } from './guild-context';
import type { CompactState } from '../events/compact';
import { observeBank, type BankObservations } from './receipt';
import { addStepProgress, judgeRequest, requestParts, type StepProgress } from './request-outcome';

const checkCompletion = (...args: Parameters<typeof judgeRequest>) => judgeRequest(...args).correction;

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
    expect(run('walk to the bank in Draynor', {}, at(3092, 3243))).toBeNull();
    expect(run('walk to the bank in Draynor', {}, at(3185, 3440))?.summary).toContain('not at the requested bank');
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
      expect(run('bank everything', cur, end)?.summary).toContain('still holds 1 used slots');
    }
    expect(run('bank everything, then chop 10 oak logs', { ...chopped, bank: looks([false, start, bag], [true, { ...start, Shrimps: 3 }, { 'Bronze axe': 1 }]) }, end)?.summary)
      .toContain('still held 1 used slots');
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
    expect(run('mine 10 iron, bank everything, then mine 10 more iron', cur, at(3222, 3218, { 'Bronze pickaxe': 1, 'Iron ore': 15 }))?.summary).toContain('still held 2 used slots');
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
    expect(ask('go to the bank and look around').correction).toBeNull();
    expect(ask('look around').correction).toBeNull();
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
    expect(run('train fishing at Draynor until level 40', xp, here)?.summary).toBe('Fishing is level 20. The requested level was 40.');
    expect(run('train fishing until we hit 20', xp, here)).toBeNull();
    expect(run('train fishing at Draynor', xp, here)).toBeNull();
    expect(run('cook the lobsters', xp, here)).toBeNull();
    expect(run('kill cows for cowhides', xp, here)).toBeNull();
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
    ] as const) expect([request, run(request, banked(name, n), empty)]).toEqual([request, null]);
    expect(run('bank 20 shiny things', banked('Oak logs', 20), empty)?.finishStatus).toBe('unverified');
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

  test('a request splits at its steps and not inside a name', () => {
    expect(requestParts('chop oak logs, then bank them; walk to falador and look around')).toEqual(['chop oak logs', 'bank them', 'walk to falador', 'look around']);
    expect(requestParts('go to the bank and check the time')).toEqual(['go to the bank', 'check the time']);
    expect(requestParts('go to falador, chop and bank oak logs')).toEqual(['go to falador', 'chop oak logs', 'bank oak logs']);
    expect(requestParts('kill the black knight and white knight')).toEqual(['kill the black knight and white knight']);
  });

  test('the report of the agent comes first, then what the bot could not check', () => {
    expect(run('repair the bridge', {}, null)?.summary).toBe('I did it.\nI could not check this in the game.');
    const bare = { ...done, summary: 'Done.' } as InstructionResult;
    expect(checkCompletion('repair the bridge', { gainedItems: {}, bank: {} } as unknown as RunningInstruction, null, null, noQuests, bare)?.summary).toBe('I could not check this in the game.');
  });
});
