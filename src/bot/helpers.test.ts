import { describe, expect, test } from 'bun:test';
import { validateCardData } from '../cards/templates';
import {
  buildReceipt, endedOf, cardFor, retryBackoff, cardLastEvent, cardView, retryUntil,
  createAdmission, createChannelHistoryBuffer, createDeathEnricher, createItemIdBook,
  createKeyedLock, createRateLimit, createSemaphore, createShutdownLifecycle,
  jobSignal, mentionsBot, receiptChanges, receiptEvent,
  scriptFromProgress, stripMentions, tabLine, takeRevisionFlag, wakeContextText,
} from './helpers';
import { redactNames, sanitizeDiscordText, sanitizeForDiscord } from '../shared/sanitize';
import { gamelinkWaitReason } from '../gamelink/client';

const state = { hp: 5, maxHp: 10, x: 3222, z: 3218, plane: 0, skills: { Woodcutting: { level: 10, xp: 1200 } }, inventory: {}, inCombat: false };

describe('createKeyedLock', () => {
  test('one key runs one at a time; other keys run at once', async () => {
    const withLock = createKeyedLock();
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const a = withLock('box', async () => { order.push('a start'); await gate; order.push('a end'); });
    const b = withLock('box', async () => { order.push('b'); });
    const c = withLock('other', async () => { order.push('c'); });
    await c;
    expect(order).toEqual(['a start', 'c']);
    release();
    await Promise.all([a, b]);
    expect(order).toEqual(['a start', 'c', 'a end', 'b']);
  });
  test('a failed holder releases the key', async () => {
    const withLock = createKeyedLock();
    // An abort ends the wait at once, and the order of the other waiters stays.
    let open!: () => void;
    const gate = new Promise<void>(r => { open = r; });
    const order: string[] = [];
    const first = withLock('w', async () => { await gate; order.push('first'); });
    const ac = new AbortController();
    const waiting = withLock('w', async () => { order.push(ac.signal.aborted ? 'aborted' : 'ran'); }, ac.signal);
    const third = withLock('w', async () => { order.push('third'); });
    ac.abort();
    await waiting;
    expect(order).toEqual(['aborted']);
    open();
    await Promise.all([first, third]);
    expect(order).toEqual(['aborted', 'first', 'third']);
    await expect(withLock('k', async () => { throw new Error('x'); })).rejects.toThrow('x');
    expect(await withLock('k', async () => 7)).toBe(7);
  });

  test('an aborted last waiter does not let a new caller pass the holder', async () => {
    const withLock = createKeyedLock();
    const order: string[] = [];
    let open!: () => void;
    const gate = new Promise<void>(r => { open = r; });
    const holder = withLock('w', async () => { await gate; order.push('holder end'); });
    const ac = new AbortController();
    const waiting = withLock('w', async () => { order.push('aborted'); }, ac.signal);
    ac.abort();
    await waiting;
    const late = withLock('w', async () => { order.push('late'); });
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['aborted']);
    open();
    await Promise.all([holder, late]);
    expect(order).toEqual(['aborted', 'holder end', 'late']);
  });
});

describe('createAdmission', () => {
  test('checks text, cooldown, queue length, and per-user waiting limit', () => {
    let t = 0;
    const admit = createAdmission({ max: 5, userCooldownMs: 1_000, now: () => t, maxPerUser: 2 });
    expect(admit('u', '  ', 0)).toEqual({ ok: false, reason: 'empty' });
    expect(admit('u', 'x'.repeat(1_001), 0)).toEqual({ ok: false, reason: 'too_long' });
    expect(admit('u', ' chop ', 0, 0)).toEqual({ ok: true, text: 'chop' });
    expect(admit('u', 'again', 0, 1)).toEqual({ ok: false, reason: 'cooldown' });
    t = 2_000;
    expect(admit('u', 'again', 5, 1)).toEqual({ ok: false, reason: 'full' });
    expect(admit('u', 'again', 2, 2)).toEqual({ ok: false, reason: 'user_limit' });
    expect(admit('v', 'fish', 2, 0)).toEqual({ ok: true, text: 'fish' });
  });
});

describe('cardView', () => {
  const base = { goal: null, running: null, step: null, hp: null, queueLength: 0, spend: { usedUsd: 1, capUsd: 30 }, budgetNote: null, tabStatus: 'in_game', frame: null };
  test('idle', () => {
    const v = cardView(base);
    expect(v.running).toBe(false);
    expect(v.step).toBe('Idle.');
    expect(v.note).toBeUndefined();
    expect(v.frame).toBeUndefined();
  });
  test('running, with the tab status before the budget note', () => {
    const png = new Uint8Array([1]);
    const v = cardView({ ...base, running: 'chop', step: 'job 1', tabStatus: 'reloading', budgetNote: 'daily allowance used', frame: png });
    expect(v.goal).toBe('chop');
    expect(v.step).toBe('job 1');
    expect(v.note).toBe('game tab: reloading');
    expect(v.frame).toBe(png);
  });
  test('the reason of the tab, the inventory, xp samples, the last event and the script', () => {
    const samples = [{ time: 0, skills: {} }, { time: 60_000, skills: {} }];
    const v = cardView({ ...base, running: 'chop', tabStatus: 'login_refused', tabReason: 'Invalid username or password.', inventory: { used: 3, max: 28 }, xpSamples: samples, lastEvent: 'Got 1 x Logs.', script: 'chop-trees' });
    expect(v.note).toBe('game tab: login_refused (Invalid username or password.)');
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
  test('lists the skills that gained xp and the items whose count changed', () => {
    const before = { ...state, skills: { Woodcutting: { level: 10, xp: 1200 }, Attack: { level: 1, xp: 0 } }, inventory: { 'Bronze axe': 1, Coins: 5 } };
    const after = { ...state, skills: { Woodcutting: { level: 11, xp: 1400 }, Attack: { level: 1, xp: 0 } }, inventory: { 'Bronze axe': 1, Logs: 7 } };
    expect(receiptChanges(before, after)).toEqual({
      skills: [{ name: 'Woodcutting', before: 10, after: 11, xp: 200 }],
      inventory: [{ name: 'Logs', before: 0, after: 7 }, { name: 'Coins', before: 5, after: 0 }],
    });
    expect(receiptChanges(null, after)).toEqual({ skills: [], inventory: [] });
  });
});

describe('createDeathEnricher', () => {
  const alive = { ...state, hp: 8, inCombat: true, inventory: { 'Bronze axe': 1, Logs: 3 } };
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
});

describe('scriptFromProgress', () => {
  test('reads the saved script name, null for new code, undefined for other lines', () => {
    expect(scriptFromProgress('Running saved script `chop-trees`.')).toBe('chop-trees');
    expect(scriptFromProgress('Running new code.')).toBeNull();
    expect(scriptFromProgress('Looking at the game.')).toBeUndefined();
  });
});

describe('wakeContextText', () => {
  test('one short block with goal, queue, tab, timers, and state', () => {
    expect(wakeContextText({ goal: null, queue: ['mine copper', 'bank'], tab: 'in_game', hp: { hp: 5, maxHp: 10 }, position: { x: 1, z: 2, plane: 0 }, inventoryUsed: 4, routineOnly: true }))
      .toBe('Goal: none set. Queue: 2 waiting, next: mine copper. Game tab: in_game. HP 5/10. Position 1, 2, level 0. Inventory 4/28. The budget is low: do only routine work, keep it short.');
    expect(wakeContextText({ goal: 'level 20', queue: [], tab: 'reloading', hp: null, position: null, inventoryUsed: null, routineOnly: false }))
      .toBe('Goal: level 20. Queue: empty. Game tab: reloading. No fresh game state.');
    expect(wakeContextText({
      goal: 'cook', queue: [], timers: [{ id: 7, due: Date.UTC(2026, 10, 27, 14, 30), note: 'check fish' }],
      tab: 'in_game', hp: null, position: null, inventoryUsed: null, routineOnly: false,
    })).toContain('Timers: #7 at 14:30 UTC (check fish).');
    const reviewCtx = wakeContextText({
      goal: 'cook', queue: ['secret queue instruction'], timers: [{ id: 7, due: Date.UTC(2026, 10, 27, 14, 30), note: 'check fish' }],
      tab: 'in_game', hp: null, position: null, inventoryUsed: null, routineOnly: false, includeQueue: false,
    });
    expect(reviewCtx).not.toContain('Queue:');
    expect(reviewCtx).not.toContain('secret queue instruction');
    expect(reviewCtx).toContain('Timers: #7 at 14:30 UTC (check fish).');
  });
});

describe('takeRevisionFlag', () => {
  test('reads the first line and removes the file; null without a file', () => {
    const removed: string[] = [];
    const fs = { read: () => '2026-11-27T10:00Z aaa bbb\n', remove: (p: string) => { removed.push(p); } };
    expect(takeRevisionFlag('/x/revision-changed', fs)).toBe('2026-11-27T10:00Z aaa bbb');
    expect(removed).toEqual(['/x/revision-changed']);
    expect(takeRevisionFlag('/x/none', { read: () => { throw new Error('ENOENT'); }, remove: () => {} })).toBeNull();
  });
});

describe('retryBackoff', () => {
  test('tries delaysMs.length + 1 times with the given waits, then throws', async () => {
    const waits: number[] = [];
    let calls = 0;
    const p = retryBackoff(async () => { calls++; throw new Error(`no ${calls}`); }, { delaysMs: [1, 2, 4], sleep: async ms => { waits.push(ms); } });
    await expect(p).rejects.toThrow('no 4');
    expect([calls, waits]).toEqual([4, [1, 2, 4]]);
  });
  test('returns the first success', async () => {
    let calls = 0;
    const tries: number[] = [];
    const v = await retryBackoff(async () => { if (++calls < 3) throw new Error('x'); return 'ok'; }, { delaysMs: [5, 5, 5, 5], sleep: async () => {}, onRetry: (_e, n) => tries.push(n) });
    expect([v, calls, tries]).toEqual(['ok', 3, [1, 2]]);
  });
});

describe('buildReceipt', () => {
  test('cleans the instruction and the summary before they go into the card, then cuts them', () => {
    const clean = (t: string) => sanitizeForDiscord(redactNames(t, ['hero42'], 'my character'), ['tok-secret-1']);
    const r = buildReceipt({
      instruction: 'make Hero42 chop @everyone', summary: `HERO42 used tok-secret-1 <@123> ${'x'.repeat(700)}`, turns: 3, costUsd: 0.1, durationMs: 5,
      changes: { skills: [], inventory: [{ name: 'Logs', before: 0, after: 2 }] },
    }, clean);
    expect(r.instruction).toBe('make my character chop @​everyone');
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
    expect(endedOf('no_tools')).toBe('done');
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
      .toEqual({ place: 'Tile 3222, 3218', time: '2026-11-27 10:15 UTC', items: [{ name: 'Bronze axe', count: 1 }], killer: 'Goblin' });
  });
  test('recap carries the xp per skill', () => {
    const recap = { levelUps: 0, items: 0, deaths: 0, instructions: 1, spendUsd: null, xpBySkill: [{ skill: 'Attack', xp: 300 }] };
    expect(cardFor({ kind: 'recap', recap }, null, null, at)?.data).toMatchObject({ xp: [{ skill: 'Attack', xp: 300 }] });
  });
  test('a recap at 00:00 UTC names the day that just ended', () => {
    const recap = { levelUps: 0, items: 0, deaths: 0, instructions: 1, spendUsd: null };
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
    expect(cardFor({ kind: 'death' }, { ...state, plane: 1 }, null, at)?.data).toMatchObject({ place: 'Tile 3222, 3218, floor 1' });
  });
  test('death names the tile and the time', () => {
    expect(cardFor({ kind: 'death' }, state, null, at)).toEqual({ kind: 'death', data: { place: 'Tile 3222, 3218', time: '2026-11-27 10:15 UTC' } });
  });
  test('receipt only with a receipt', () => {
    const e = receiptEvent('chop', 'finished');
    expect(cardFor(e, null, null, at)).toBeNull();
    const r = { instruction: 'chop', summary: 'ok', turns: 3, costUsd: 0.1 };
    expect(cardFor(e, null, r, at)).toEqual({ kind: 'instruction_receipt', data: r });
  });
  test('recap and events without a card; daily recap includes Total XP, Spend, distinct loot and coins', () => {
    const recap = {
      levelUps: 2, items: 50, distinctItems: 4, coins: 1_200, deaths: 0, instructions: 1, spendUsd: 1.25,
      xpBySkill: [{ skill: 'Woodcutting', xp: 4_000 }, { skill: 'Firemaking', xp: 500 }],
    };
    const c = cardFor({ kind: 'recap', recap }, null, null, at);
    expect(c?.kind).toBe('daily_recap');
    if (c?.kind !== 'daily_recap') throw new Error('expected daily_recap');
    expect(c.data.counts).toEqual([
      { label: 'Level-ups', value: 2 },
      { label: 'Items', value: 50 },
      { label: 'Distinct loot', value: 4 },
      { label: 'Coins', value: 1_200 },
      { label: 'Deaths', value: 0 },
      { label: 'Instructions', value: 1 },
      { label: 'Total XP', value: 4_500 },
      { label: 'Spend', value: 125, display: '$1.25' },
    ]);
    expect(() => validateCardData('daily_recap', c.data)).not.toThrow();
    expect(cardFor({ kind: 'total_level', total: 50 }, null, null, at)).toBeNull();
  });
});

describe('jobSignal', () => {
  test('the orchestrator stops the job, not the instruction', () => {
    const instr = new AbortController();
    const js = jobSignal(instr.signal);
    js.abort('no progress');
    expect(js.signal.aborted).toBe(true);
    expect(js.reason()).toBe('no progress');
    expect(instr.signal.aborted).toBe(false);
  });
  test('the instruction signal stops the job with no reason', () => {
    const instr = new AbortController();
    const js = jobSignal(instr.signal);
    instr.abort();
    expect(js.signal.aborted).toBe(true);
    expect(js.reason()).toBeNull();
  });
  test('the job signal carries the abort reason of the instruction, also when it was aborted before', () => {
    const instr = new AbortController();
    const js = jobSignal(instr.signal);
    instr.abort('shutdown');
    expect(js.signal.reason).toBe('shutdown');
    const done = new AbortController();
    done.abort('shutdown');
    expect(jobSignal(done.signal).signal.reason).toBe('shutdown');
  });
});

describe('mentions', () => {
  test('a mention of the bot user or of the role of the bot counts', () => {
    expect(mentionsBot(['1'], [], '1', null)).toBe(true);
    expect(mentionsBot([], ['9'], '1', '9')).toBe(true);
    expect(mentionsBot([], ['8'], '1', '9')).toBe(false);
    expect(mentionsBot(['2'], ['9'], '1', null)).toBe(false);
  });
  test('stripMentions removes user and role mentions', () => {
    expect(stripMentions('<@&123> help')).toBe('help');
    expect(stripMentions('<@!12> <@34> chop trees')).toBe('chop trees');
    expect(stripMentions('<@!12> tell <@99> stop', ['12', '55'])).toBe('tell <@99> stop');
  });
});

describe('createRateLimit', () => {
  test('allows max per window, per key', () => {
    let t = 0;
    const allow = createRateLimit(2, 60_000, () => t);
    expect([allow('a'), allow('a'), allow('a'), allow('b')]).toEqual([true, true, false, true]);
    t = 61_000;
    expect(allow('a')).toBe(true);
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
});

describe('retryUntil', () => {
  test('retries until it works, stops on a final error, and gives up at the deadline', async () => {
    let t = 0;
    const clock = { now: () => t, sleep: async (ms: number) => { t += ms; } };
    let calls = 0;
    expect(await retryUntil(async () => { if (++calls < 3) throw new Error('down'); return 'ok'; }, { deadlineMs: 60_000, delayMs: 2_000, shouldRetry: () => true, ...clock })).toBe('ok');
    expect(calls).toBe(3);
    await expect(retryUntil(async () => { throw new Error('bad token'); }, { deadlineMs: 60_000, delayMs: 2_000, shouldRetry: () => false, ...clock })).rejects.toThrow('bad token');
    t = 0; calls = 0;
    await expect(retryUntil(async () => { calls++; throw new Error('down'); }, { deadlineMs: 10_000, delayMs: 2_000, shouldRetry: () => true, ...clock })).rejects.toThrow('down');
    expect(calls).toBe(6);
  });
});

describe('secrets and cuts', () => {
  test('cardLastEvent hides a secret and 3-char account names before it cuts the text', () => {
    const secret = 'hunter2secretvalue';
    const text = `${'word '.repeat(16)}${secret} and more words after it`;
    const out = cardLastEvent([{ type: 'death', text }], [secret])!;
    expect(out).not.toContain('hunter2');
    expect(cardLastEvent([{ type: 'death', text: 'abc died' }], [], 90, ['abc'])).toBe('my character died');
  });

  test('sanitizeDiscordText redacts secrets longest-first before account names and hides embedded names', () => {
    const apiKey = 'sk-ant-api03-SUPERSECRETKEY';
    const out = sanitizeDiscordText(`key=${apiKey} short=pass long=pass1234 bot=ant other=mybot_2`, [apiKey, 'pass', 'pass1234'], ['ant', 'mybot'], 'my character', 2_000, true);
    expect(out).not.toContain('SUPERSECRETKEY');
    expect(out).not.toContain('pass1234');
    expect(out).not.toContain('1234');
    expect(out).toContain('key=<secret>');
    expect(out).toContain('bot=my character');
    expect(out).not.toContain('mybot_2');
    expect(sanitizeForDiscord('abcdefghij', [], 5)).toBe('abcde');
  });

  test('receiptEvent cleans secrets and account names before slicing across cut boundaries', () => {
    const secret = 'sk-secret-boundary-token';
    const account = 'hero42acct';
    const clean = (t: string) => sanitizeDiscordText(t, [secret], [account], 'my character', undefined, true);
    // Place the secret and account name straddling indices 200 and 300.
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

  test('receiptChanges and createDeathEnricher account for worn equipment', () => {
    const before = { ...state, inventory: { Logs: 2 }, equipment: { 'Bronze axe': 1 } };
    const after = { ...state, inventory: { Logs: 2, 'Bronze axe': 1 }, equipment: {} };
    expect(receiptChanges(before, after).inventory).toEqual([]);
    const enrich = createDeathEnricher();
    enrich([], { ...before, hp: 8 }, 'Goblin');
    expect(enrich([{ kind: 'death' }], { ...before, hp: 10, inventory: {}, equipment: {} }, undefined))
      .toEqual([{ kind: 'death', killer: 'Goblin', lost: [{ name: 'Bronze axe', count: 1 }, { name: 'Logs', count: 2 }] }]);
  });
});

describe('gamelinkWaitReason', () => {
  const sock = '/run/rs-gamelink/gamelink.sock';
  test('names a missing socket in place of the URL hint of Bun', () => {
    const err = Object.assign(new Error('Was there a typo in the url or port?'), { code: 'FailedToOpenSocket' });
    expect(gamelinkWaitReason(err, sock)).toBe(`no socket at ${sock} yet`);
  });
  test('names a socket with no listener', () => {
    expect(gamelinkWaitReason(Object.assign(new Error('x'), { code: 'ConnectionRefused' }), sock)).toBe(`nothing listens on ${sock} yet`);
  });
  test('keeps the message of other errors', () => {
    expect(gamelinkWaitReason(new Error('HTTP 503'), sock)).toBe('HTTP 503');
    expect(gamelinkWaitReason('odd', sock)).toBe('odd');
  });
});

describe('createShutdownLifecycle', () => {
  test('aborts startup signal and waits for startup cleanup before closing link and exiting', async () => {
    const events: string[] = [];
    const exits: number[] = [];
    let releaseStartup!: () => void;
    const startupCleaned = new Promise<void>(r => { releaseStartup = r; });

    const lifecycle = createShutdownLifecycle({
      capMs: 5_000,
      cleanup: async () => {
        events.push('cleanup:start');
        if (link) { await link.close(); }
        events.push('cleanup:end');
      },
      exit: code => { exits.push(code); events.push(`exit:${code}`); },
    });

    let link: { close: () => Promise<void> } | null = null;
    const startPromise = (async () => {
      const sig = lifecycle.startupSignal;
      expect(sig.aborted).toBe(false);
      await new Promise<void>(r => { sig.addEventListener('abort', () => r(), { once: true }); });
      events.push('startup:aborted');
      await startupCleaned;
      events.push('startup:cleaned');
      throw new Error('aborted');
    })();
    void lifecycle.trackStartup(startPromise, l => { link = l; }).catch(() => {});

    const shutting = lifecycle.shutdown(0);
    // Repeated shutdown call returns the same promise and preserves exit code 0.
    expect(lifecycle.shutdown(1)).toBe(shutting);
    expect(lifecycle.startupSignal.aborted).toBe(true);
    await Promise.resolve();
    expect(exits).toEqual([]);
    expect(events).toEqual(['startup:aborted']);

    releaseStartup();
    await shutting;
    expect(exits).toEqual([0]);
    expect(events).toEqual(['startup:aborted', 'startup:cleaned', 'cleanup:start', 'cleanup:end', 'exit:0']);
  });

  test('closes link when startup resolves concurrently with shutdown', async () => {
    const events: string[] = [];
    const exits: number[] = [];
    let link: { close: () => Promise<void> } | null = null;
    let resolveStart!: (v: { close: () => Promise<void> }) => void;
    const startPromise = new Promise<{ close: () => Promise<void> }>(r => { resolveStart = r; });

    const lifecycle = createShutdownLifecycle({
      capMs: 5_000,
      cleanup: async () => {
        await link?.close();
      },
      exit: code => { exits.push(code); events.push(`exit:${code}`); },
    });

    void lifecycle.trackStartup(startPromise, l => { link = l; });
    const shutting = lifecycle.shutdown(0);
    resolveStart({ close: async () => { events.push('link:closed'); } });
    await shutting;
    expect(exits).toEqual([0]);
    expect(events).toEqual(['link:closed', 'exit:0']);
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

describe('createSemaphore and createChannelHistoryBuffer and retryUntil abort', () => {
  test('createSemaphore caps concurrent executions', async () => {
    const sem = createSemaphore(2);
    let running = 0;
    let peak = 0;
    await Promise.all(Array.from({ length: 6 }, () => sem.acquire(async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise(r => setTimeout(r, 10));
      running--;
    })));
    expect(peak).toBe(2);
    expect(sem.active()).toBe(0);
  });

  test('createChannelHistoryBuffer seeds once, updates edits, and filters bots and unauthorized members', () => {
    const buf = createChannelHistoryBuffer<{ ok: boolean }>(8, 16);
    expect(buf.isSeeded('c1')).toBe(false);
    buf.seed('c1', [
      { id: '1', author: 'unauth', isBot: false, otherBot: false, member: { ok: false }, text: 'ignore me' },
      { id: '2', author: 'otherbot', isBot: false, otherBot: true, member: { ok: true }, text: 'bot spam' },
      { id: '3', author: 'alice', isBot: false, otherBot: false, member: { ok: true }, text: 'hi' },
      { id: '4', author: 'rsbot', isBot: true, otherBot: false, member: { ok: false }, text: 'hello' },
    ]);
    expect(buf.isSeeded('c1')).toBe(true);
    buf.push('c1', { id: '5', author: 'bob', isBot: false, otherBot: false, member: { ok: true }, text: 'cur' });
    buf.update('c1', '4', 'hello edited');
    expect(buf.getBefore('c1', '5', m => m.ok)).toEqual([
      { author: 'alice', isBot: false, text: 'hi' },
      { author: 'rsbot', isBot: true, text: 'hello edited' },
    ]);
  });

  test('retryUntil stops immediately when signal aborts during sleep', async () => {
    const ac = new AbortController();
    let calls = 0;
    const p = retryUntil(async () => {
      calls++;
      setTimeout(() => ac.abort(), 5);
      throw new Error('not ready');
    }, { deadlineMs: 30_000, delayMs: 5_000, shouldRetry: () => true, signal: ac.signal });
    await expect(p).rejects.toThrow('not ready');
    expect(calls).toBe(1);
  });

  test('D-03 + D-06 + D-07 + D-08: semaphore queue cap, history remove, death flushAndReset, retryBackoff abort, and async bounded onCap', async () => {
    const sem = createSemaphore(1, 1);
    let releaseFirst!: () => void;
    const p1 = sem.acquire(() => new Promise<void>(r => { releaseFirst = r; }));
    const p2 = sem.acquire(async () => 'second');
    await expect(sem.acquire(async () => 'overflow')).rejects.toThrow(/queue full/);
    releaseFirst();
    await p1;
    expect(await p2).toBe('second');

    const buf = createChannelHistoryBuffer<{ ok: boolean }>(8, 16);
    buf.push('c1', { id: '1', author: 'a', isBot: false, otherBot: false, member: { ok: true }, text: 'one' });
    buf.push('c1', { id: '2', author: 'b', isBot: false, otherBot: false, member: { ok: true }, text: 'two' });
    buf.remove('c1', '1');
    expect(buf.getBefore('c1', '9', m => m.ok)).toEqual([{ author: 'b', isBot: false, text: 'two' }]);

    const enrich = createDeathEnricher();
    const s0 = { hp: 10, maxHp: 10, x: 3200, z: 3200, plane: 0, inCombat: true, skills: {}, inventory: { Shark: 1 } };
    const sDead = { ...s0, hp: 0 };
    expect(enrich([{ kind: 'death' }], sDead, 'Goblin')).toEqual([]);
    expect(enrich.flushAndReset()).toEqual([{ kind: 'death', killer: 'Goblin' }]);
    expect(enrich.flushAndReset()).toEqual([]);

    const ac = new AbortController();
    let tries = 0;
    await expect(retryBackoff(async () => {
      tries++;
      setTimeout(() => ac.abort(), 5);
      throw new Error('fail');
    }, { delaysMs: [5_000, 5_000], signal: ac.signal })).rejects.toThrow('fail');
    expect(tries).toBe(1);

    const events: string[] = [];
    const lc = createShutdownLifecycle({
      capMs: 10,
      capOnCapMs: 500,
      cleanup: () => new Promise<void>(() => {}),
      onCap: async () => {
        await new Promise(r => setTimeout(r, 15));
        events.push('onCap:done');
      },
      exit: code => { events.push(`exit:${code}`); },
    });
    void lc.shutdown(1);
    await new Promise(r => setTimeout(r, 60));
    expect(events).toEqual(['onCap:done', 'exit:1']);
  });
});
