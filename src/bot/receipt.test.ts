import { describe, expect, test } from 'bun:test';
import { validateCardData } from '../cards/schema';
import { LOGGED_OUT_REASON } from '../gamelink/link';
import { redactNames, sanitizeDiscordText, sanitizeForDiscord } from '../shared/sanitize';
import {
  buildReceipt, cardFor, cardLastEvent, cardView, createItemIdBook,
  endedOf, friendlyTabNote, observeBank, type BankObservations, receiptChanges, receiptEvent, RESTING_CARD_NOTE, restingCardNote, tabLine, WAKE_LABELS, wakeLabel, receiptLines, RECEIPT_LINES_MAX,
} from './receipt';

const state = { hp: 5, maxHp: 10, x: 3222, z: 3218, plane: 0, skills: { Woodcutting: { level: 10, xp: 1200 } }, inventory: {}, inCombat: false };

test('the items of a closed bank give the counts from before and after a visit that the bot did not see', () => {
  const see = (...looks: [boolean, number][]) => {
    const bank: BankObservations = {};
    for (const [isOpen, n] of looks) observeBank(bank, { bank: { isOpen, items: n ? [{ id: 1521, name: 'Oak logs', count: n }] : [] } } as never);
    return { opened: bank.opened === true, twice: bank.first !== bank.last, change: (bank.last?.get('Oak logs') ?? 0) - (bank.first?.get('Oak logs') ?? 0) };
  };
  expect(see([false, 5], [false, 5])).toEqual({ opened: false, twice: false, change: 0 });
  expect(see([false, 5], [false, 25])).toEqual({ opened: false, twice: true, change: 20 });
  expect(see([true, 5], [false, 25])).toEqual({ opened: true, twice: true, change: 20 });
  // Nothing from before: one look, after the deposit, proves nothing.
  expect(see([false, 0], [true, 25], [true, 25], [false, 25])).toEqual({ opened: true, twice: false, change: 0 });
  // With the counts from before, an open bank with the same counts shows that nothing moved.
  expect(see([false, 5], [true, 5])).toEqual({ opened: true, twice: true, change: 0 });
});

describe('cardView', () => {
  const base = { goal: null, running: null, step: null, hp: null, queueLength: 0, spend: { usedUsd: 1, capUsd: 30 }, tabStatus: 'in_game', frame: null };
  test('live meters use known prayer flags and distinguish empty resources from missing ones', () => {
    const prayers = { prayerLevel: 87, prayerPoints: 23, activePrayers: Array.from({ length: 16 }, (_, i) => i === 7 || i >= 14) };
    const live = cardView({ ...base, runEnergy: 0, prayers });
    expect(live.runEnergy).toBe(0);
    expect(live.prayer).toEqual({ points: 23, level: 87, active: ['Rapid Heal', 'Protect from Melee'] });
    expect(cardView({ ...base, prayers: { ...prayers, prayerPoints: 0 } }).prayer).toEqual({ points: 0, level: 87, active: [] });
    for (const v of [
      cardView({ ...base, prayers, runEnergy: 90, tabStatus: 'out_of_game', tabReason: LOGGED_OUT_REASON }),
      cardView({ ...base, prayers: { ...prayers, prayerLevel: 0 }, runEnergy: 101 }),
      cardView({ ...base, prayers: { ...prayers, prayerPoints: NaN }, runEnergy: -1 }),
    ]) {
      expect(v.prayer).toBeUndefined();
      expect(v.runEnergy).toBeUndefined();
    }
  });
  test('the login frame can arrive before Hitpoints load', () => {
    for (const [hp, maxHp] of [[0, 0], [1, NaN], [-1, 99], [0, 256], [1.5, 99]] as const) {
      expect(cardView({ ...base, hp: { hp, maxHp } }).hp).toBeNull();
    }
    for (const hp of [0, 99, 112]) {
      expect(cardView({ ...base, hp: { hp, maxHp: 99 } }).hp).toEqual({ hp, maxHp: 99 });
    }
  });
  test('idle', () => {
    const v = cardView(base);
    expect(v.running).toBe(false);
    expect(v.step).toBe('Idle.');
    expect(v.note).toBeUndefined();
    expect(v.frame).toBeUndefined();
  });
  test('running, with the tab status before the budget note', () => {
    const png = new Uint8Array([1]);
    const v = cardView({ ...base, running: 'chop', by: 'Robin', step: 'job 1', tabStatus: 'reloading', budget: { blocked: 'day_allowance', routineOnly: false, resetsAt: 0 }, frame: png });
    expect(v).toMatchObject({ goal: '', request: 'chop', by: 'Robin' });
    expect(v.step).toBe('job 1');
    expect(v.note).toBe('Reconnecting to the game...');
    expect(v.frame).toBe(png);
  });
  test('the budget shows as what it means for the players, with no amounts', () => {
    const budget = { blocked: null, routineOnly: false, resetsAt: Date.UTC(2027, 0, 1) };
    expect(cardView({ ...base, budget })).toMatchObject({ stateKind: 'idle' });
    expect(cardView({ ...base, budget }).note).toBeUndefined();
    // Nothing starts without a budget, so the card is not "Ready".
    const out = { ...budget, blocked: 'month_cap' as const, routineOnly: true };
    expect(cardView({ ...base, budget: out })).toMatchObject({ stateKind: 'paused', note: 'My budget is used up. I play again from 1 January.' });
    expect(cardView({ ...base, budget: out, running: 'chop' })).toMatchObject({ stateKind: 'live', note: 'My budget is used up. I play again from 1 January.' });
    expect(cardView({ ...base, budget: out, paused: true }).note).toStartWith('Paused by an operator.');
    expect(cardView({ ...base, budget: { ...budget, blocked: 'day_allowance' } })).toMatchObject({
      stateKind: 'idle', noteTone: 'warn', note: 'I save my budget for the rest of the day and make no checks of my own. Your requests still work.',
    });
    expect(cardView({ ...base, budget: { ...budget, routineOnly: true } }).note).toBe('My budget runs low, so I play with my smaller model.');
  });
  test('the reason of the tab, the inventory, xp samples, the last event and the script', () => {
    const samples = [{ time: 0, skills: {} }, { time: 60_000, skills: {} }];
    const v = cardView({ ...base, running: 'chop', tabStatus: 'login_refused', tabReason: 'Invalid username or password.', inventory: { used: 3, max: 28 }, xpSamples: samples, lastEvent: 'Got 1 x Logs.', script: 'chop-trees', readAll: true, place: 'Lumbridge (3222, 3218)', queueItems: [{ text: 'chop oaks', user: 'sam', votes: 2 }] });
    expect(v.note).toBe('The game refused my login. An operator needs to check the account.');
    expect(v.readAll).toBe(true);
    expect(v.place).toBe('Lumbridge (3222, 3218)');
    expect(v.queueItems).toEqual([{ text: 'chop oaks', user: 'sam', votes: 2 }]);
    expect(v.inventory).toEqual({ used: 3, max: 28 });
    expect(v.xpSamples).toBe(samples);
    expect(v.lastEvent).toBe('Got 1 x Logs.');
    expect(v.script).toBe('chop-trees');
    const idle = cardView({ ...base, script: 'chop-trees', xpSamples: [samples[0]!] });
    expect(idle.script).toBeUndefined();
    expect(idle.xpSamples).toBeUndefined();
  });
});

describe('tabLine', () => {
  test('adds the reason only out of the game', () => {
    expect(tabLine('in_game', 'old')).toBe('in_game');
    expect(tabLine('reloading', null)).toBe('reloading');
    expect(tabLine('out_of_game', 'The server is being updated.')).toBe('out_of_game (The server is being updated.)');
  });
});

describe('receiptChanges', () => {
  test('lists the skills that gained xp and the items whose count changed, including worn equipment', () => {
    const before = { ...state, skills: { Woodcutting: { level: 10, xp: 1200 }, Attack: { level: 1, xp: 0 } }, inventory: { 'Bronze axe': 1, Coins: 5 } };
    const after = { ...state, skills: { Woodcutting: { level: 11, xp: 1400 }, Attack: { level: 1, xp: 0 } }, inventory: { 'Bronze axe': 1, Logs: 7 } };
    expect(receiptChanges(before, after)).toEqual({
      skills: [{ name: 'Woodcutting', before: 10, after: 11, xp: 200 }],
      inventory: [{ name: 'Logs', before: 0, after: 7 }, { name: 'Coins', before: 5, after: 0 }],
    });
    expect(receiptChanges(null, after)).toEqual({ skills: [], inventory: [] });

    const eqBefore = { ...state, inventory: { Logs: 2 }, equipment: { 'Bronze axe': 1 } };
    const eqAfter = { ...state, inventory: { Logs: 2, 'Bronze axe': 1 }, equipment: {} };
    expect(receiptChanges(eqBefore, eqAfter).inventory).toEqual([]);

    // Count deposits and withdrawals separately from the four logs still held.
    expect(receiptChanges(eqBefore, { ...eqBefore, inventory: { Logs: 6 } }, {
      first: new Map([['Logs', 3], ['Coins', 7]]), last: new Map([['Logs', 27]]),
    }).inventory).toEqual([
      { name: 'Bank · Logs', before: 3, after: 27 },
      { name: 'Bank · Coins', before: 7, after: 0 },
      { name: 'Logs', before: 2, after: 6 },
    ]);
  });

  test('wakeLabel and friendlyTabNote translate internal wakes and tab states', () => {
    expect(wakeLabel('instruction', 'sam')).toBe('from sam');
    expect(wakeLabel('trigger_urgent')).toBe(WAKE_LABELS.trigger_urgent);
    expect(wakeLabel('trigger')).toBe('Auto-check');
    expect(wakeLabel('timer')).toBe('Scheduled check');
    expect(wakeLabel('review')).toBe('Daily notes tidy');
    expect(wakeLabel('continue', 'sam')).toBe('from sam');
    expect(wakeLabel('continue')).toBe('Continuing');
    expect(friendlyTabNote('in_game')).toBeUndefined();
    expect(friendlyTabNote('starting')).toBe('Logging in to the game...');
    expect(friendlyTabNote('out_of_game')).toBe('Reconnecting to the game...');
    expect(friendlyTabNote('login_refused', 'bad pass')).toBe('The game refused my login. An operator needs to check the account.');
    // After an idle logout the account rests: no error, and the next request logs it in.
    expect(friendlyTabNote('out_of_game', LOGGED_OUT_REASON)).toBe('Resting. Send a request and I log back in.');
    expect(restingCardNote('out_of_game', LOGGED_OUT_REASON)).toBe(RESTING_CARD_NOTE);
    expect(restingCardNote('out_of_game', null)).toBeNull();
    expect(restingCardNote('starting', null)).toBeNull();
  });
});

describe('buildReceipt', () => {
  test('cleans the instruction and the summary before they go into the card, then cuts them', () => {
    const clean = (t: string) => sanitizeForDiscord(redactNames(t, ['hero42'], 'my character'), ['tok-secret-1']);
    const r = buildReceipt({
      instruction: 'make Hero42 chop @everyone', summary: `HERO42 used tok-secret-1 <@123> ${'x'.repeat(700)}`, turns: 3, costUsd: 0.1, durationMs: 5,
      changes: { skills: [], inventory: [{ name: 'Logs', before: 0, after: 2 }] },
    }, clean);
    expect(r.instruction).toBe('make my character chop @\u200beveryone');
    expect(r.summary).not.toContain('HERO42');
    expect(r.summary).not.toContain('tok-secret-1');
    expect(r.summary).not.toContain('<@123>');
    expect(r.summary.length).toBe(600);
    expect(r.skills).toBeUndefined();
    expect(r.inventory).toEqual([{ name: 'Logs', before: 0, after: 2 }]);
    expect(r.by).toBeUndefined();
  });

  test('keeps how the instruction ended, but not a normal end', () => {
    const base = { instruction: 'i', summary: 's', turns: 1, costUsd: 0, durationMs: 1, changes: { skills: [], inventory: [] } };
    expect(buildReceipt({ ...base, ended: 'done' }, t => t).ended).toBeUndefined();
    expect(buildReceipt({ ...base, ended: 'failed' }, t => t).ended).toBe('failed');
    expect(endedOf('finished')).toBe('done');
    expect(endedOf('no_tools')).toBe('reply');
    expect(endedOf('error')).toBe('failed');
    expect(endedOf('refusal')).toBe('failed');
    expect(endedOf('aborted')).toBe('stopped');
    expect(endedOf('time_cap')).toBe('stopped');
  });

  test('cleans the name of the person who asked and handles format-only strings and negative duration', () => {
    const clean = (t: string) => redactNames(t, ['hero42'], 'my character');
    const r = buildReceipt({ by: 'Hero42', instruction: 'i', summary: 's', turns: 1, costUsd: 0, durationMs: 1, changes: { skills: [], inventory: [] } }, clean);
    expect(r.by).toBe('my character');
    const fmt = buildReceipt({ by: '\u200b', instruction: '\u200b', summary: '\u200f', turns: 1, costUsd: 0, durationMs: -50, changes: { skills: [], inventory: [] } }, t => t);
    expect(fmt.by).toBeUndefined();
    expect(fmt.instruction).toBe('Request');
    expect(fmt.summary).toBe('Done.');
    expect(fmt.durationMs).toBe(0);
  });
});

describe('cardFor', () => {
  const at = new Date('2026-11-27T10:15:00Z');
  test('level up takes the xp from the state', () => {
    expect(cardFor({ kind: 'level_up', skill: 'Woodcutting', from: 9, level: 10 }, state, null, at))
      .toEqual({ kind: 'level_up', data: { skill: 'Woodcutting', level: 10, xp: 1200, from: 9, totalLevel: 10 } });
  });
  test('death carries the lost items and the killer guess', () => {
    expect(cardFor({ kind: 'death', lost: [{ name: 'Bronze axe', count: 1 }], killer: 'Goblin' }, state, null, at)?.data)
      .toEqual({ place: 'Lumbridge (3222, 3218)', time: '2026-11-27 10:15 UTC', items: [{ name: 'Bronze axe', count: 1 }], killer: 'Goblin' });
  });
  test('recap carries the xp per skill', () => {
    const recap = { levelUps: 0, items: 0, deaths: 0, spendUsd: null, xpBySkill: [{ skill: 'Attack', xp: 300 }] };
    expect(cardFor({ kind: 'recap', recap }, null, null, at)?.data).toMatchObject({ xp: [{ skill: 'Attack', xp: 300 }] });
  });
  test('a recap at 00:00 UTC names the day that just ended', () => {
    const recap = { levelUps: 0, items: 0, deaths: 0, spendUsd: null };
    expect(cardFor({ kind: 'recap', recap }, null, null, new Date('2026-11-28T00:00:00Z'))?.data).toMatchObject({ date: '2026-11-27' });
    expect(cardFor({ kind: 'recap', recap }, null, null, at)?.data).toMatchObject({ date: '2026-11-27' });
  });
  test('death and receipt items get the ids of the item book', () => {
    const book = createItemIdBook();
    book.learn([{ id: 1351, name: 'Bronze axe' }, { id: 995, name: 'Coins' }]);
    expect(cardFor({ kind: 'death', lost: [{ name: 'Bronze axe', count: 1 }, { name: 'Rock', count: 2 }] }, state, null, at, book.get)?.data)
      .toMatchObject({ items: [{ id: 1351, name: 'Bronze axe', count: 1 }, { name: 'Rock', count: 2 }] });
    const r = { instruction: 'chop', summary: 'ok', turns: 3, costUsd: 0.1, inventory: [{ name: 'Coins', before: 5, after: 9 }] };
    expect(cardFor(receiptEvent('chop', 'finished'), null, r, at, book.get)?.data).toMatchObject({ inventory: [{ id: 995, name: 'Coins', before: 5, after: 9 }] });
  });
  test('death names the floor above the ground', () => {
    expect(cardFor({ kind: 'death' }, { ...state, plane: 1 }, null, at)?.data).toMatchObject({ place: 'Lumbridge, floor 1 (3222, 3218)' });
  });
  test('death names the tile and the time', () => {
    expect(cardFor({ kind: 'death' }, state, null, at)).toEqual({ kind: 'death', data: { place: 'Lumbridge (3222, 3218)', time: '2026-11-27 10:15 UTC' } });
  });
  test('receipt only with a receipt', () => {
    const e = receiptEvent('chop', 'finished');
    expect(cardFor(e, null, null, at)).toBeNull();
    const r = { instruction: 'chop', summary: 'ok', turns: 3, costUsd: 0.1 };
    expect(cardFor(e, null, r, at)).toEqual({ kind: 'instruction_receipt', data: r });
  });
  test('the recap card starts with the XP, names the feats and the party, and shows no empty tile but the deaths', () => {
    const recap = {
      levelUps: 2, items: 50, distinctItems: 4, coins: 1_200, deaths: 0, requests: 1, spendUsd: null,
      xpBySkill: [{ skill: 'Woodcutting', xp: 4_000 }, { skill: 'Firemaking', xp: 500 }],
      party: [{ name: 'Robin', levels: 2, quests: 0, requests: 1 }],
      feats: [{ kind: 'level' as const, name: 'Woodcutting', value: 31, from: 29, by: 'Robin', when: 'today' }],
    };
    const c = cardFor({ kind: 'recap', recap }, null, null, at);
    expect(c?.kind).toBe('daily_recap');
    if (c?.kind !== 'daily_recap') throw new Error('expected daily_recap');
    expect(c.data.counts).toEqual([
      { label: 'XP gained', value: 4_500 },
      { label: 'Level-ups', value: 2 },
      { label: 'Items', value: 50 },
      { label: 'Coins', value: 1_200 },
      { label: 'Requests', value: 1 },
      { label: 'Deaths', value: 0 },
    ]);
    expect(c.data.party).toEqual(recap.party);
    expect(c.data.feats).toEqual(recap.feats);
    expect(() => validateCardData('daily_recap', c.data)).not.toThrow();
    expect(cardFor({ kind: 'total_level', total: 50 }, null, null, at)).toBeNull();
  });
});

describe('recap quests and last-event cuts', () => {
  test('a recap with finished quests shows them, keeps the spend and stays within eight counts', () => {
    const recap = { levelUps: 2, items: 50, distinctItems: 4, coins: 1_200, deaths: 0, requests: 6, quests: 2, spendUsd: 1.25 };
    const c = cardFor({ kind: 'recap', recap }, null, null, new Date('2026-12-23T12:00:00Z'));
    if (c?.kind !== 'daily_recap') throw new Error('expected daily_recap');
    expect(c.data.counts.map(x => x.label)).toEqual(['XP gained', 'Level-ups', 'Quests', 'Items', 'Coins', 'Requests', 'Deaths', 'Spend']);
    expect(c.data.counts.at(-1)).toEqual({ label: 'Spend', value: 125, display: '$1.25' });
    expect(() => validateCardData('daily_recap', c.data)).not.toThrow();
  });

  test('a cut never leaves half of an emoji', () => {
    for (let pad = 80; pad < 92; pad++) {
      const cut = cardLastEvent([{ type: 'death', text: 'a'.repeat(pad) + '\u{1F41F}'.repeat(10) }])!;
      expect(cut.isWellFormed()).toBe(true);
      expect(cut.length).toBeLessThanOrEqual(90);
    }
  });
});

describe('cardLastEvent', () => {
  test('skips item gains, shortens a finished request, cuts long text at a word', () => {
    expect(cardLastEvent([{ type: 'item_gain', text: 'Got 1 x Logs.' }, { type: 'level_up', text: 'Woodcutting level 62 (was 61).' }])).toBe('Woodcutting level 62 (was 61).');
    expect(cardLastEvent([{ type: 'instruction_done', text: 'Instruction ended (finished: long summary (with brackets)): chop trees', data: { kind: 'instruction_done', instruction: 'chop trees', outcome: 'finished: long summary (with brackets)' } }])).toBe('Finished: chop trees');
    expect(cardLastEvent([{ type: 'instruction_done', text: 'x', data: { instruction: 'fish', outcome: 'time_cap' } }])).toBe('Ended: fish');
    const long = cardLastEvent([{ type: 'death', text: 'word '.repeat(40) }])!;
    expect(long.length).toBeLessThanOrEqual(90);
    expect(long.endsWith('…')).toBe(true);
    expect(cardLastEvent([{ type: 'item_gain', text: 'x' }])).toBeNull();
  });

  test('labels an instruction Finished exactly when its Done message says Done', () => {
    const last = (outcome: string) =>
      cardLastEvent([{ type: 'instruction_done', text: 'x', data: receiptEvent('what is my combat level?', outcome) }]);
    expect(last('no_tools: Your combat level is 50.')).toBe('Reply: what is my combat level?');
    expect(last('finished: Chopped 28 logs.')).toBe('Finished: what is my combat level?');
    expect(last('continuing: Making progress.')).toStartWith('Continuing:');
    expect(last('blocked: Which quest?')).toStartWith('Needs your input:');
    expect(last('incomplete: Limit reached.')).toStartWith('Unfinished:');
    expect(last('time_cap: This instruction used its time limit. I stopped.')).toBe('Ended: what is my combat level?');
    expect(last('aborted: Stopped by a user.')).toBe('Ended: what is my combat level?');
    expect(last('error: Error: boom')).toBe('Ended: what is my combat level?');
  });

  test('hides secrets and 3-char account names before cutting text', () => {
    const secret = 'hunter2secretvalue';
    const text = `${'word '.repeat(16)}${secret} and more words after it`;
    const out = cardLastEvent([{ type: 'death', text }], [secret])!;
    expect(out).not.toContain('hunter2');
    expect(cardLastEvent([{ type: 'death', text: 'abc died' }], [], 90, ['abc'])).toBe('my character died');
  });

  test('receiptEvent cleans secrets and account names before slicing across cut boundaries', () => {
    const secret = 'sk-secret-boundary-token';
    const account = 'hero42acct';
    const clean = (t: string) => sanitizeDiscordText(t, [secret], [account], 'my character', undefined, true);
    const instr = `${'a'.repeat(192)}${secret} trailing ${account}`;
    const outcome = `${'b'.repeat(292)}${account} and ${secret}`;
    const ev = receiptEvent(instr, outcome, clean);
    expect(ev.kind).toBe('instruction_done');
    if (ev.kind !== 'instruction_done') throw new Error('unexpected kind');
    expect(ev.instruction.length).toBeLessThanOrEqual(200);
    expect(ev.outcome.length).toBeLessThanOrEqual(300);
    expect(ev.instruction).not.toContain('sk-secret');
    expect(ev.instruction).not.toContain('hero42');
    expect(ev.outcome).not.toContain('hero42');
    expect(ev.outcome).not.toContain('sk-secret');
  });
});

describe('createItemIdBook', () => {
  test('keeps the newest id per name and drops the oldest name past the limit', () => {
    const book = createItemIdBook(2);
    book.learn([{ id: 1, name: 'a' }, { id: 2, name: 'b' }, { id: -1, name: 'bad' }]);
    expect(book.get('a')).toBe(1);
    expect(book.get('bad')).toBeUndefined();
    book.learn([{ id: 3, name: 'c' }]);
    expect(book.get('a')).toBeUndefined();
    expect(book.size()).toBe(2);
    book.learn([{ id: 4, name: 'b' }]);
    expect(book.get('b')).toBe(4);
  });
});

test('receiptLines counts the lines that the card draws, so a long list is not lost', () => {
  expect(receiptLines('Done.')).toBe(1);
  expect(receiptLines(Array.from({ length: 12 }, (_, i) => `${i + 1}. item`).join('\n'))).toBeGreaterThan(RECEIPT_LINES_MAX);
  // 8 lines of 65 characters: fewer than 11 newlines and 600 characters, but 16 drawn lines.
  expect(receiptLines(Array.from({ length: 8 }, () => 'x'.repeat(65)).join('\n'))).toBeGreaterThan(RECEIPT_LINES_MAX);
  expect(receiptLines('\u9b5a'.repeat(40))).toBe(2);
});

test('a receipt cuts a long request and a long report after a whole word', () => {
  const r = buildReceipt({
    instruction: 'chop oak logs '.repeat(40), summary: 'I walked to Draynor and chopped logs. '.repeat(40),
    turns: 1, costUsd: 0, durationMs: 1_000, changes: { skills: [], inventory: [] },
  }, t => t);
  for (const [text, max] of [[r.instruction, 300], [r.summary, 600]] as const) {
    expect(text.length).toBeLessThanOrEqual(max);
    expect(text).toMatch(/(?:chop|oak|logs|I|walked|to|Draynor|and|chopped)\.?…$/);
  }
});

test('the recap keeps the XP of every skill, so the list and the total agree', () => {
  const xpBySkill = Array.from({ length: 15 }, (_, i) => ({ skill: `Skill${i}`, xp: 10 }));
  const c = cardFor({ kind: 'recap', recap: { levelUps: 0, items: 0, deaths: 0, spendUsd: null, xpBySkill } as never }, null, null, new Date('2026-12-01T00:00:00Z'));
  if (c?.kind !== 'daily_recap') throw new Error('expected daily_recap');
  expect(c.data.xp).toHaveLength(15);
  expect(validateCardData('daily_recap', c.data)).toBeDefined();
});
