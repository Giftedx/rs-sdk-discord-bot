import { describe, expect, test } from 'bun:test';
import type { ButtonBuilder } from 'discord.js';
import { openDb } from '../orchestrator/db';
import { continuationText } from '../shared/continuation';
import type { GuildContext } from './guild-context';
import { CONTINUE_BTN_PREFIX } from './next-moves';
import { endNextSteps, requestOf } from './next-steps';

function fixture() {
  const db = openDb(':memory:');
  const shown = new Map<string, { content: string; components: string[] }>();
  const ctx = {
    db, guildCfg: { name: 'g1' }, log: () => {}, cleanUntrusted: (s: string) => s,
    channel: {
      messages: {
        fetch: async (id: string) => {
          const m = shown.get(id);
          if (!m) throw new Error('Unknown Message');
          return {
            content: m.content,
            edit: async (e: { content: string; components: { components: ButtonBuilder[] }[] }) => {
              shown.set(id, { content: e.content, components: e.components.flatMap(r => r.components.map(b => (b.toJSON() as { custom_id: string }).custom_id)) });
            },
          };
        },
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
    shown.set(`msg-${id}`, { content: `**Continuing** (from ${user}): ${text}\n-# More to do: I go on with step 1 of 6. Say stop to end it.\n🏆 +3 levels`, components: [] });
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
