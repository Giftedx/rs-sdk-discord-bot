import { describe, expect, test } from 'bun:test';
import type { ButtonBuilder } from 'discord.js';
import { openDb } from '../orchestrator/db';
import { continuationText } from '../shared/continuation';
import { sanitizeDiscordText } from '../shared/sanitize';
import type { GuildContext } from './guild-context';
import { REFUSED_SUMMARY } from '../agent/loop';
import { CONTINUE_BTN_PREFIX, STOP_BTN_PREFIX } from './next-moves';
import { endNextSteps, heldRequest, linkResult, promiseLine, promiseNow, refreshLate, refreshResult, requestOf, resultText } from './next-steps';

function fixture() {
  const db = openDb(':memory:');
  const shown = new Map<string, { content: string; components: string[] }>();
  type Edit = { content?: string; components: { components: ButtonBuilder[] }[] };
  const edit = async (id: string, e: Edit) => {
    const m = shown.get(id);
    if (!m) throw new Error('Unknown Message');
    shown.set(id, { content: e.content ?? m.content, components: e.components.flatMap(r => r.components.map(b => (b.toJSON() as { custom_id: string }).custom_id)) });
  };
  const ctx = {
    db, guildCfg: { name: 'g1' }, log: () => {}, cleanUntrusted: (s: string) => s,
    channel: {
      messages: {
        // Without force, discord.js can give the text from before the last edit.
        fetch: async ({ message, force }: { message: string; force?: boolean }) => {
          const m = shown.get(message);
          if (!m) throw new Error('Unknown Message');
          return { content: force ? m.content : '**Working on** (from Alice): fish 100 trout', edit: (e: Edit) => edit(message, e) };
        },
        edit,
      },
    },
  } as unknown as GuildContext;
  /** A request whose first step ended and promised the next one. */
  const promise = (user: string, text: string): number => {
    const id = db.enqueueInstruction('g1', user, text, 'instruction', { userId: `u-${user}` });
    db.startInstruction(id);
    db.finishInstruction(id, 'done', 'Half done.', 0);
    db.saveRequestOutcome(id, id, 'continuing');
    db.linkReceipt(id, `msg-${id}`);
    shown.set(`msg-${id}`, { content: `**Continuing** (from ${user}): ${text}\n-# More to do: I go on with step 2 next. Press **Stop** to end this request.\n🏆 +3 levels`, components: [] });
    db.enqueueInstruction('g1', user, continuationText({ rootId: id, step: 1, maxSteps: 6, request: text, lastSummary: 'Half done.' }), 'continue', { userId: `u-${user}` });
    return id;
  };
  const waiting = () => db.listQueue('g1').filter(r => r.status === 'waiting').map(requestOf);
  return { db, ctx, shown, promise, waiting };
}

describe('endNextSteps', () => {
  test('ends the next step of one request and turns its promise into a Continue button', async () => {
    const f = fixture();
    const fish = f.promise('Alice', 'fish 100 trout');
    const train = f.promise('Robin', 'train fletching to 40');
    expect(endNextSteps(f.ctx, { summary: 'Stopped by a user.', why: 'Sam stopped this request.', request: fish }))
      .toEqual([{ request: fish, user: 'Alice', userId: 'u-Alice', text: 'fish 100 trout' }]);
    await Bun.sleep(0);
    expect(f.waiting()).toEqual([train]);
    expect(f.shown.get(`msg-${fish}`)).toEqual({
      content: '**Stopped** (from Alice): fish 100 trout\n-# Sam stopped this request.\n🏆 +3 levels',
      components: [`${CONTINUE_BTN_PREFIX}${fish}`],
    });
    // The button works: the result can be taken further.
    expect(f.db.resumeTarget('g1', fish)?.request).toBe('fish 100 trout');
    expect(f.shown.get(`msg-${train}`)!.content).toStartWith('**Continuing**');
  });

  test('ends every next step, also when a message is gone', async () => {
    const f = fixture();
    const fish = f.promise('Alice', 'fish 100 trout');
    const train = f.promise('Robin', 'train fletching to 40');
    f.shown.delete(`msg-${fish}`);
    expect(endNextSteps(f.ctx, { summary: 'Stopped: the bot was paused.', why: 'An operator paused the bot.' }).map(l => l.request)).toEqual([fish, train]);
    await Bun.sleep(0);
    expect(f.waiting()).toEqual([]);
    expect(f.shown.get(`msg-${train}`)!.content).toContain('An operator paused the bot.');
    expect(endNextSteps(f.ctx, { summary: 'x', why: 'x' })).toEqual([]);
  });
});

describe('refreshResult', () => {
  const buttons = (f: ReturnType<typeof fixture>, id: number) => f.shown.get(`msg-${id}`)!.components;

  test('a result that promised a step has Stop while the step waits, and says when the step runs', async () => {
    const f = fixture();
    const fish = f.promise('Alice', 'fish 100 trout');
    await refreshResult(f.ctx, fish);
    expect(f.shown.get(`msg-${fish}`)).toEqual({
      content: '**Continuing** (from Alice): fish 100 trout\n-# More to do: I go on with step 2 next. Press **Stop** to end this request.\n🏆 +3 levels',
      components: [`${STOP_BTN_PREFIX}${fish}`],
    });

    const step = f.db.nextWaiting('g1')!;
    f.db.startInstruction(step.id);
    await refreshResult(f.ctx, fish);
    const goesOn = { content: '**Continuing** (from Alice): fish 100 trout\n-# More to do: this request goes on below.\n🏆 +3 levels', components: [] };
    expect(f.shown.get(`msg-${fish}`)).toEqual(goesOn);

    // The step promised another one. Only the result of that step has the button.
    f.db.finishInstruction(step.id, 'done', 'More done.', 0);
    f.db.saveRequestOutcome(step.id, fish, 'continuing');
    f.db.linkReceipt(step.id, 'msg-step');
    f.shown.set('msg-step', { content: '**Continuing** (from Alice): fish 100 trout (step 2)', components: [] });
    f.db.enqueueInstruction('g1', 'Alice', continuationText({ rootId: fish, step: 2, maxSteps: 6, request: 'fish 100 trout', lastSummary: 'More done.' }), 'continue', { userId: 'u-Alice' });
    await refreshResult(f.ctx, fish);
    await refreshResult(f.ctx, step.id);
    expect(f.shown.get(`msg-${fish}`)).toEqual(goesOn);
    expect(f.shown.get('msg-step')!.components).toEqual([`${STOP_BTN_PREFIX}${step.id}`]);
  });

  test('a result whose step was cancelled has Continue, until a player takes it further', async () => {
    const f = fixture();
    const fish = f.promise('Alice', 'fish 100 trout');
    endNextSteps(f.ctx, { summary: 'Stopped by a user.', why: 'Sam stopped this request.' });
    await Bun.sleep(0);
    f.shown.get(`msg-${fish}`)!.components = [];
    await refreshResult(f.ctx, fish);
    expect(f.shown.get(`msg-${fish}`)).toEqual({ content: '**Stopped** (from Alice): fish 100 trout\n-# Sam stopped this request.\n🏆 +3 levels', components: [`${CONTINUE_BTN_PREFIX}${fish}`] });
    f.db.markResumed(fish, f.db.enqueueInstruction('g1', 'Alice', 'fish 100 trout'));
    await refreshResult(f.ctx, fish);
    expect(buttons(f, fish)).toEqual([]);
  });

  test('a result that Discord did not change gets its change with a later try, unless its message is gone', async () => {
    const f = fixture();
    let tries = 0;
    Object.assign(f.ctx, { retryLater: () => { tries++; } });
    const fish = f.promise('Alice', 'fish 100 trout');
    const messages = f.ctx.channel!.messages as unknown as { fetch(q: unknown): Promise<unknown> };
    const { fetch } = messages;
    messages.fetch = async () => { throw new Error('500 Internal Server Error'); };
    endNextSteps(f.ctx, { summary: 'Stopped by a user.', why: 'Sam stopped this request.' });
    await Bun.sleep(0);
    expect(tries).toBe(1);
    messages.fetch = fetch;
    refreshLate(f.ctx);
    await Bun.sleep(0);
    expect(f.shown.get(`msg-${fish}`)).toEqual({ content: '**Stopped** (from Alice): fish 100 trout\n-# The next step did not start.\n🏆 +3 levels', components: [`${CONTINUE_BTN_PREFIX}${fish}`] });

    f.shown.get(`msg-${fish}`)!.components = [];
    refreshLate(f.ctx);
    messages.fetch = async () => { throw Object.assign(new Error('Unknown Message'), { code: 10008 }); };
    await refreshResult(f.ctx, fish);
    messages.fetch = fetch;
    refreshLate(f.ctx);
    await Bun.sleep(0);
    expect(tries).toBe(1);
    expect(f.shown.get(`msg-${fish}`)!.components).toEqual([]);
  });

  test('a step that left the queue on its own takes its promise along', async () => {
    const f = fixture();
    const fish = f.promise('Alice', 'fish 100 trout');
    f.db.cancelWaiting(f.db.nextWaiting('g1')!.id);
    await refreshResult(f.ctx, fish);
    expect(f.shown.get(`msg-${fish}`)).toEqual({
      content: '**Stopped** (from Alice): fish 100 trout\n-# The next step did not start.\n🏆 +3 levels', components: [`${CONTINUE_BTN_PREFIX}${fish}`],
    });
  });

  test('of two changes at once, the one that reads the message last writes what fits then', async () => {
    const f = fixture();
    const fish = f.promise('Alice', 'fish 100 trout');
    const messages = f.ctx.channel!.messages as unknown as { fetch(q: unknown): Promise<unknown> };
    const { fetch } = messages;
    const read = Promise.withResolvers<void>();
    messages.fetch = async q => { const message = await fetch(q); await read.promise; return message; };
    // The step waits when this one starts, and the step runs when it gets its message.
    const older = refreshResult(f.ctx, fish);
    messages.fetch = fetch;
    f.db.startInstruction(f.db.nextWaiting('g1')!.id);
    await refreshResult(f.ctx, fish);
    read.resolve();
    await older;
    expect(f.shown.get(`msg-${fish}`)).toEqual({ content: '**Continuing** (from Alice): fish 100 trout\n-# More to do: this request goes on below.\n🏆 +3 levels', components: [] });
  });

  test('a change of plan fits under a long report, and a line of the report that looks like a promise stays', async () => {
    const f = fixture();
    const fish = f.promise('Alice', 'fish 100 trout');
    const report = `**Continuing** (from Alice): fish 100 trout\n-# More to do: as the AI wrote it.\n${'I caught a trout. '.repeat(200)}`;
    f.shown.get(`msg-${fish}`)!.content = resultText(f.ctx, report, promiseLine({ step: 1 }));
    const why = 'The game did not log in within 60 s, so this did not start. Please try again in a few minutes, or ask an operator to look at the game.';
    endNextSteps(f.ctx, { summary: 'Not started.', why });
    await Bun.sleep(0);
    const { content } = f.shown.get(`msg-${fish}`)!;
    expect(content.length).toBeLessThanOrEqual(2_000);
    expect(content).toStartWith('**Stopped** (from Alice): fish 100 trout\n-# More to do: as the AI wrote it.\nI caught a trout. ');
    expect(content).toEndWith(`\n[... cut ...]\n-# ${why}`);
  });

  /** A request that ended, with its result in the channel. */
  const ended = (f: ReturnType<typeof fixture>, outcome: string, summary = 'Ended.') => {
    const id = f.db.enqueueInstruction('g1', 'Alice', 'open the gate', 'instruction', { userId: 'u-Alice' });
    f.db.startInstruction(id);
    f.db.finishInstruction(id, 'done', summary, 0);
    f.db.saveRequestOutcome(id, id, outcome);
    f.shown.set(`msg-${id}`, { content: 'the result', components: ['idea:bank', 'board'] });
    return id;
  };

  test('a finished or refused request has no button, and a failed one keeps it', async () => {
    const f = fixture();
    const kept = async (outcome: string, summary?: string) => {
      const id = ended(f, outcome, summary);
      f.db.linkReceipt(id, `msg-${id}`);
      await refreshResult(f.ctx, id);
      return buttons(f, id).map(b => b.split(':')[0]);
    };
    expect(await kept('done')).toEqual([]);
    expect(await kept('failed')).toEqual(['next']);
    expect(await kept('blocked')).toEqual(['answer']);
    expect(await kept('failed', REFUSED_SUMMARY)).toEqual([]);
    expect([...f.shown.values()].every(m => m.content === 'the result')).toBe(true);
  });

  test('a new result takes the ideas from the one before it, and the end of a timer takes nothing', async () => {
    const f = fixture();
    const first = ended(f, 'incomplete');
    linkResult(f.ctx, first, `msg-${first}`);
    const timer = f.db.enqueueInstruction('g1', 'timer', 'look at the furnace', 'timer');
    f.db.startInstruction(timer);
    f.db.finishInstruction(timer, 'done', 'It is cold.', 0);
    linkResult(f.ctx, timer, 'msg-timer');
    await Bun.sleep(0);
    expect(buttons(f, first)).toEqual(['idea:bank', 'board']);

    const second = ended(f, 'done');
    linkResult(f.ctx, second, `msg-${second}`);
    await Bun.sleep(0);
    expect(buttons(f, first)).toEqual([`${CONTINUE_BTN_PREFIX}${first}`]);
    expect(buttons(f, second)).toEqual(['idea:bank', 'board']);
  });
});

describe('resultText', () => {
  const ctx = { cleanUntrusted: (t: string) => sanitizeDiscordText(t, [], [], undefined, undefined, false, true) };

  test('a long report loses its end, and the lines under it stay', () => {
    const under = `-# 3 turns, $0.01\n${promiseLine({ step: 2 })}`;
    // Each length puts the cut on another character of a link.
    for (let n = 1_700; n < 1_990; n += 7) {
      const text = resultText(ctx, `${'x'.repeat(n)} https://example.com/${'a'.repeat(400)} @everyone`, under);
      expect(text.length).toBeLessThanOrEqual(2_000);
      expect(text).toEndWith(`[... cut ...]\n${under}`);
      expect(text.match(/https:[^\s>]*(.)/g)?.every(link => link.endsWith('>')) ?? true).toBe(true);
    }
    expect(resultText(ctx, 'Short.', '')).toBe('Short.');
    expect(resultText(ctx, 'Short.', under)).toBe(`Short.\n${under}`);
  });
});

test('the next step of a request waits while the autopilot does its work', () => {
  const f = fixture();
  const fish = f.promise('Alice', 'fish until level 99');
  const train = f.promise('Robin', 'train fletching to 40');
  const spec = { metric: 'skill_level', key: 'Fishing', target: 99, baseline: 0, startedAt: 1, request: fish };
  const autopilot = { script: 'fish', timeoutS: 900, maxHours: 12, startedAt: 1, runs: 0, failures: 0 };
  f.db.setGoalSpec('g1', { ...spec, autopilot });
  expect(heldRequest(f.ctx)).toBe(fish);
  // Another request goes on.
  expect(requestOf(f.db.nextWaiting('g1', heldRequest(f.ctx)))).toBe(train);
  expect(f.db.countWaiting('g1', heldRequest(f.ctx))).toBe(1);
  expect(promiseNow(f.ctx, f.db.getInstruction(fish)!)).toBe('-# More to do: the autopilot repeats the work, and I check the result when it ends. Press **Stop** to end this request.');
  expect(promiseNow(f.ctx, f.db.getInstruction(train)!)).toBe(promiseLine({ step: 1 }));
  // The autopilot ended.
  f.db.setGoalSpec('g1', { ...spec, autopilot: null });
  expect(heldRequest(f.ctx)).toBeNull();
  expect(requestOf(f.db.nextWaiting('g1', heldRequest(f.ctx)))).toBe(fish);
  expect(f.db.countWaiting('g1')).toBe(2);
});
