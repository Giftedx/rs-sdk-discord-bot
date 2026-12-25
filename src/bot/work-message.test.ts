import { describe, expect, test } from 'bun:test';
import type { ButtonBuilder } from 'discord.js';
import { openDb } from '../orchestrator/db';
import { FULL_INVENTORY_TEXT, REVIEW_TEXT } from '../orchestrator/wakes';
import { CLARIFICATION, continuationText } from '../shared/continuation';
import type { WakeKind } from '../shared/runtime';
import { DISCORD_MAX } from '../shared/sanitize';
import type { GuildContext } from './guild-context';
import { CALL_AFTER_MS, callLate, callPlayer, keepWorkMessage, keptWorkMessage, rowDisplayText, settleWorkMessage } from './work-message';

describe('rowDisplayText', () => {
  const step = continuationText({ rootId: 7, step: 2, maxSteps: 6, request: 'Fish 100 trout.\nThen cook them', lastSummary: 'I caught 40.' });

  test('players read their own words, and the step of a request that goes on', () => {
    expect(rowDisplayText({ wake: 'instruction', text: 'Fish 100 trout.\nThen cook them' })).toBe('Fish 100 trout.\nThen cook them');
    expect(rowDisplayText({ wake: 'continue', text: step })).toBe('Fish 100 trout.\nThen cook them (step 3)');
    expect(rowDisplayText({ wake: 'instruction', text: `get inside${CLARIFICATION}the west gate${CLARIFICATION}yes` })).toBe('get inside (answer: the west gate) (answer: yes)');
  });

  test('a row that the bot queued for itself shows its first line, and none of the orders for the AI', () => {
    const rows: [WakeKind, string, string][] = [
      ['trigger', FULL_INVENTORY_TEXT, 'Our backpack is full. I make room.'],
      ['trigger_urgent', 'We died. I see where we are.\nThe account died (HP 0).', 'We died. I see where we are.'],
      ['review', REVIEW_TEXT, 'I tidy my notes.'],
      ['timer', 'Look at the furnace\nUse run_script smelt-bars', 'Look at the furnace'],
      ['autopilot', 'Our goal: 500 sharks\nAutopilot run of shark-combo: 500 sharks — 340/500 (68%)', 'Our goal: 500 sharks'],
      // Also when nobody can read the step.
      ['continue', 'Continue the last request\nLast step: I caught 40.', 'Continue the last request'],
    ];
    for (const [wake, text, shown] of rows) expect(rowDisplayText({ wake, text })).toBe(shown);
  });
});

describe('callPlayer', () => {
  const message = { content: '**Done** (from alice): chop some trees\nHello <\u200b@999999999999999999>', allowedMentions: { parse: [] } };
  const asked = (o: { ago?: number; userId?: string; messageId?: string }, said = message) => {
    const db = openDb(':memory:');
    const id = db.enqueueInstruction('main', 'alice', 'chop some trees', 'instruction', o.userId ? { userId: o.userId } : {});
    if (o.messageId) db.setMessageId(id, o.messageId);
    db.raw.query('UPDATE instructions SET created_at = ? WHERE id = ?').run(Date.now() - (o.ago ?? CALL_AFTER_MS), id);
    const call = callPlayer({ db }, id, said);
    db.close();
    return call;
  };
  const user = '223456789012345678';

  test('answers the message of the request and names its player, by the ID that Discord gave, and calls nobody else', () => {
    // The message can be the "Queued" notice of the bot, or somebody deleted it. The last line works in both cases.
    const named = `${message.content}\n-# <@${user}>`;
    expect(asked({ userId: user, messageId: 'm1' })).toEqual({ content: named, reply: { messageReference: 'm1', failIfNotExists: false }, allowedMentions: { parse: [], users: [user], repliedUser: true } });
    expect(asked({ userId: user })).toEqual({ content: named, allowedMentions: { parse: [], users: [user], repliedUser: false } });
    for (const userId of [undefined, 'u1', '1> <@&5']) {
      expect(asked({ userId })).toBeNull();
      expect(asked({ userId, messageId: 'm1' })).toEqual({ ...message, reply: { messageReference: 'm1', failIfNotExists: false }, allowedMentions: { parse: [], repliedUser: true } });
    }
  });

  test('the line with the name always fits in the message', () => {
    const { content } = asked({ userId: user }, { ...message, content: 'x'.repeat(DISCORD_MAX) })!;
    expect(content!.length).toBeLessThanOrEqual(DISCORD_MAX);
    expect(content).toEndWith(`\n-# <@${user}>`);
  });

  test('calls nobody while the player can still look at "Working on"', () => {
    expect(asked({ ago: CALL_AFTER_MS - 5_000, userId: user, messageId: 'm1' })).toBeNull();
  });
});

describe('callLate', () => {
  test('a result that comes late calls its player, but not for a step, and not when the player can have stopped it', () => {
    const db = openDb(':memory:');
    const done = { content: 'the result', components: [], files: [], allowedMentions: { parse: [] as [] } };
    const called = (outcome: string, started: boolean, wake: WakeKind = 'instruction') => {
      const id = db.enqueueInstruction('main', 'alice', 'chop some trees', wake, { userId: '223456789012345678' });
      if (started) db.startInstruction(id);
      db.saveRequestOutcome(id, id, outcome);
      db.raw.query('UPDATE instructions SET created_at = ? WHERE id = ?').run(Date.now() - CALL_AFTER_MS, id);
      return callLate({ db }, db.getInstruction(id)!, done)?.content ?? null;
    };
    const call = 'the result\n-# <@223456789012345678>';
    for (const outcome of ['done', 'blocked', 'failed', 'unverified']) expect([outcome, called(outcome, true)]).toEqual([outcome, call]);
    expect(called('continuing', true)).toBeNull();
    expect(called('stopped', true)).toBeNull();
    // No player ended a request that never started.
    expect(called('stopped', false)).toBe(call);
    expect(called('done', true, 'timer')).toBeNull();
    db.close();
  });
});

describe('settleWorkMessage', () => {
  /** A request of Alice whose "Working on" message is `old`. `refuse` and `keep` are the numbers of edits and deletions that Discord refuses. */
  function fixture() {
    const db = openDb(':memory:');
    const shown = new Map([['old', '**Working on** (from alice): fish 100 trout [Stop]']]);
    const note = (id: string, p: { content: string; components: { components: ButtonBuilder[] }[] }) => {
      shown.set(id, `${p.content} [${p.components.flatMap(r => r.components.map(b => (b.toJSON() as { label: string }).label)).join()}]`);
      return { id };
    };
    const f = { db, shown, refuse: 0, keep: 0, id: db.enqueueInstruction('g1', 'alice', 'fish 100 trout', 'instruction', { userId: 'u1' }) };
    const ctx = {
      db, guildCfg: { name: 'g1' }, budget: { overCap: () => false }, stopping: false, log: () => {}, clean: (s: string) => s, cleanUntrusted: (s: string) => s,
      channel: {
        send: async (p: Parameters<typeof note>[1]) => note(`new-${shown.size}`, p),
        messages: {
            edit: async (id: string, p: Parameters<typeof note>[1]) => { if (f.refuse-- > 0) throw new Error('500'); return note(id, p); },
            delete: async (id: string) => { if (f.keep-- > 0) throw new Error('500'); shown.delete(id); },
          },
      },
    } as unknown as GuildContext;
    db.startInstruction(f.id);
    keepWorkMessage(ctx, f.id, 'old');
    const end = (outcome: string) => { db.finishInstruction(f.id, 'done', 'I caught 40.', 0); db.saveRequestOutcome(f.id, f.id, outcome); };
    return Object.assign(f, { ctx, end, settle: async () => { await settleWorkMessage(ctx, keptWorkMessage(ctx)!); await Bun.sleep(0); } });
  }

  test('a result that had to go into a new message takes the old one away, in this try or in the next one', async () => {
    const result = '**Continuing** (from alice): fish 100 trout\nI caught 40.\n-# More to do: I go on with step 2 next. Press **Stop** to end this request. [Stop]';
    for (const keep of [0, 1]) {
      const f = fixture();
      f.end('continuing');
      f.db.enqueueInstruction('g1', 'alice', continuationText({ rootId: f.id, step: 1, maxSteps: 6, request: 'fish 100 trout', lastSummary: 'I caught 40.' }), 'continue', { userId: 'u1' });
      Object.assign(f, { refuse: 1, keep });
      await f.settle();
      expect([...f.shown]).toEqual([...(keep ? [['old', '**Working on** (from alice): fish 100 trout [Stop]']] : []), ['new-1', result]] as [string, string][]);
      if (keep) await f.settle();
      expect([...f.shown]).toEqual([['new-1', result]]);
      expect(keptWorkMessage(f.ctx)).toBeNull();
    }
  });

  test('a result that comes late says when somebody cancelled its next step', async () => {
    const f = fixture();
    f.end('continuing');
    const step = f.db.enqueueInstruction('g1', 'alice', continuationText({ rootId: f.id, step: 1, maxSteps: 6, request: 'fish 100 trout', lastSummary: 'I caught 40.' }), 'continue', { userId: 'u1' });
    f.db.cancelWaiting(step);
    await f.settle();
    expect(f.shown.get('old')).toBe('**Stopped** (from alice): fish 100 trout\nI caught 40.\n-# The next step was cancelled. [Continue]');
  });

  test('a request that waits after a restart and ends without a run shows that it ended', async () => {
    const f = fixture();
    f.db.recoverAfterRestart();
    await f.settle();
    expect(f.shown.get('old')).toBe('**Restarted** (from alice): fish 100 trout\nI go on with this request below. []');
    f.db.cancelWaiting(f.id);
    await f.settle();
    expect(f.shown.get('old')).toBe('**Stopped** (from alice): fish 100 trout\nRemoved from the queue. []');
    expect(keptWorkMessage(f.ctx)).toBeNull();
  });

  test('an older message of a request points to the newer one, whatever happens there', async () => {
    const below = '**Restarted** (from alice): fish 100 trout\nI go on with this request below. []';
    const again = () => {
      const f = fixture();
      const old = keptWorkMessage(f.ctx)!;
      keepWorkMessage(f.ctx, f.id, 'new');
      return { ...f, settleOld: () => settleWorkMessage(f.ctx, old) };
    };
    // A second stop puts the request back before the old message is read.
    const f = again();
    f.db.requeueAfterShutdown(f.id);
    Object.assign(f.ctx, { stopping: true });
    await f.settleOld();
    await f.settle();
    expect(f.shown.get('old')).toBe(below);
    expect(f.shown.get('new')).toBe('**Restarting** (from alice): fish 100 trout\nI go on with this request right after. []');
    expect(keptWorkMessage(f.ctx)).toEqual({ row: f.id, message: 'new' });

    // The request ends first. Its result and the button belong into the newer message.
    const g = again();
    g.end('blocked');
    await g.settleOld();
    await g.settle();
    expect(g.shown.get('old')).toBe(below);
    expect(g.shown.get('new')).toBe('**Needs your input** (from alice): fish 100 trout\nI caught 40. [Answer]');
  });

  test('an end that this version does not know shows as Unverified, with the button for that', async () => {
    for (const outcome of ['paused', 'constructor']) {
      const f = fixture();
      f.end(outcome);
      await f.settle();
      expect(f.shown.get('old')).toBe('**Unverified** (from alice): fish 100 trout\nI caught 40. [Do it again]');
    }
  });
});
