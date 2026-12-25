import { describe, expect, test } from 'bun:test';
import type { ButtonBuilder } from 'discord.js';
import { openDb } from '../orchestrator/db';
import { FULL_INVENTORY_TEXT, REVIEW_TEXT } from '../orchestrator/wakes';
import { continuationText } from '../shared/continuation';
import type { WakeKind } from '../shared/runtime';
import type { GuildContext } from './guild-context';
import { keepWorkMessage, keptWorkMessage, rowDisplayText, settleWorkMessage } from './work-message';

describe('rowDisplayText', () => {
  const step = continuationText({ rootId: 7, step: 2, maxSteps: 6, request: 'Fish 100 trout.\nThen cook them', lastSummary: 'I caught 40.' });

  test('players read their own words, and the step of a request that goes on', () => {
    expect(rowDisplayText({ wake: 'instruction', text: 'Fish 100 trout.\nThen cook them' })).toBe('Fish 100 trout.\nThen cook them');
    expect(rowDisplayText({ wake: 'continue', text: step })).toBe('Fish 100 trout.\nThen cook them (step 2 of 6)');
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

describe('settleWorkMessage', () => {
  /** A request of Alice whose "Working on" message is `old`. `refuse` is the number of edits that Discord refuses. */
  function fixture() {
    const db = openDb(':memory:');
    const shown = new Map([['old', '**Working on** (from alice): fish 100 trout [Stop]']]);
    const note = (id: string, p: { content: string; components: { components: ButtonBuilder[] }[] }) => {
      shown.set(id, `${p.content} [${p.components.flatMap(r => r.components.map(b => (b.toJSON() as { label: string }).label)).join()}]`);
      return { id };
    };
    const f = { db, shown, refuse: 0, id: db.enqueueInstruction('g1', 'alice', 'fish 100 trout', 'instruction', { userId: 'u1' }) };
    const ctx = {
      db, guildCfg: { name: 'g1' }, budget: { overCap: () => false }, stopping: false, log: () => {}, clean: (s: string) => s, cleanUntrusted: (s: string) => s,
      channel: {
        send: async (p: Parameters<typeof note>[1]) => note(`new-${shown.size}`, p),
        messages: { edit: async (id: string, p: Parameters<typeof note>[1]) => { if (f.refuse-- > 0) throw new Error('500'); return note(id, p); } },
      },
    } as unknown as GuildContext;
    db.startInstruction(f.id);
    keepWorkMessage(ctx, f.id, 'old');
    const end = (outcome: string) => { db.finishInstruction(f.id, 'done', 'I caught 40.', 0); db.saveRequestOutcome(f.id, f.id, outcome); };
    return Object.assign(f, { ctx, end, settle: async () => { await settleWorkMessage(ctx, keptWorkMessage(ctx)!); await Bun.sleep(0); } });
  }

  test('a result that had to go into a new message: the next try takes the Stop button off the old one', async () => {
    const f = fixture();
    f.end('continuing');
    f.db.enqueueInstruction('g1', 'alice', continuationText({ rootId: f.id, step: 1, maxSteps: 6, request: 'fish 100 trout', lastSummary: 'I caught 40.' }), 'continue', { userId: 'u1' });
    f.refuse = 1;
    await f.settle();
    const result = '**Continuing** (from alice): fish 100 trout\nI caught 40.\n-# More to do: I go on with step 1 of 6 next. Press **Stop** to end this request. [Stop]';
    expect([...f.shown]).toEqual([['old', '**Working on** (from alice): fish 100 trout [Stop]'], ['new-1', result]]);
    await f.settle();
    // Only the message with the button follows the next step, so the old one does not promise it.
    expect([...f.shown]).toEqual([['old', '**Continuing** (from alice): fish 100 trout\nI caught 40. []'], ['new-1', result]]);
    expect(keptWorkMessage(f.ctx)).toBeNull();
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
