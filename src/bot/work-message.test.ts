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
  /** A request of Alice whose "Working on" message is `old`. */
  function fixture() {
    const db = openDb(':memory:');
    const shown = new Map([['old', '**Working on** (from alice): fish 100 trout [Stop]']]);
    const note = (id: string, p: { content: string; components: { components: ButtonBuilder[] }[] }) => {
      shown.set(id, `${p.content} [${p.components.flatMap(r => r.components.map(b => (b.toJSON() as { label: string }).label)).join()}]`);
      return { id };
    };
    const f = { db, shown, id: db.enqueueInstruction('g1', 'alice', 'fish 100 trout', 'instruction', { userId: 'u1' }) };
    const ctx = {
      db, guildCfg: { name: 'g1' }, budget: { overCap: () => false }, stopping: false, log: () => {}, clean: (s: string) => s, cleanUntrusted: (s: string) => s,
      channel: {
        messages: { edit: async (id: string, p: Parameters<typeof note>[1]) => note(id, p) },
      },
    } as unknown as GuildContext;
    db.startInstruction(f.id);
    keepWorkMessage(ctx, f.id, 'old');
    const end = (outcome: string) => { db.finishInstruction(f.id, 'done', 'I caught 40.', 0); db.saveRequestOutcome(f.id, f.id, outcome); };
    return Object.assign(f, { ctx, end, settle: async () => { await settleWorkMessage(ctx, keptWorkMessage(ctx)!); await Bun.sleep(0); } });
  }

  test('an end that this version does not know shows as Unverified, with the button for that', async () => {
    for (const outcome of ['paused', 'constructor']) {
      const f = fixture();
      f.end(outcome);
      await f.settle();
      expect(f.shown.get('old')).toBe('**Unverified** (from alice): fish 100 trout\nI caught 40. [Do it again]');
    }
  });
});
