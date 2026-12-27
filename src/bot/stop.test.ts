// Tests of what a stop does to the autopilot and to the request that it works for.
import { describe, expect, test } from 'bun:test';
import { openDb } from '../orchestrator/db';
import { continuationText } from '../shared/continuation';
import type { GuildContext } from './guild-context';
import { createStopper } from './stop';

const sam = { id: 'u-sam', name: 'Sam', operator: false };

function fixture() {
  const db = openDb(':memory:');
  const ask = (user: string, text: string) => db.enqueueInstruction('g1', user, text, 'instruction', { userId: `u-${user}` });
  const ctx = {
    db, guildCfg: { name: 'g1' }, log: () => {}, cleanUntrusted: (s: string) => s, channel: null, current: null,
    stopAutopilot: () => {
      const spec = db.getGoalSpec('g1') as { autopilot: unknown } | null;
      if (!spec?.autopilot) return false;
      db.setGoalSpec('g1', { ...spec, autopilot: null });
      return true;
    },
  } as unknown as GuildContext;
  const stopper = createStopper(ctx, { endOffers: () => {}, takeBack: () => false, dropConfirm: () => null });
  /** Sets a goal with an autopilot in the name of request `request`. */
  const autopilot = (request: number) => db.setGoalSpec('g1', {
    metric: 'skill_level', key: 'Fishing', target: 99, baseline: 0, startedAt: 1, request,
    autopilot: { script: 'fish', timeoutS: 900, maxHours: 12, startedAt: 1, runs: 0, failures: 0 },
  });
  const nextStep = (rootId: number) => db.enqueueInstruction('g1', 'sam', continuationText({ rootId, step: 1, maxSteps: 6, request: 'fish until 99', lastSummary: 'On.' }), 'continue', { userId: 'u-sam' });
  const run = (id: number) => {
    db.startInstruction(id);
    const abort = new AbortController();
    ctx.current = { row: db.getInstruction(id)!, agent: true, abort } as unknown as GuildContext['current'];
    return abort;
  };
  const on = () => !!(db.getGoalSpec('g1') as { autopilot: unknown }).autopilot;
  return { db, ask, stopper, autopilot, nextStep, run, on };
}

describe('a stop and the autopilot', () => {
  test('a stop of the request that just started the autopilot ends both', () => {
    for (const how of ['stop', 'button'] as const) {
      const f = fixture();
      const fish = f.ask('sam', 'fish until 99');
      const abort = f.run(fish);
      f.autopilot(fish);
      if (how === 'stop') expect(f.stopper.stopAll(sam, fish, [])).toBe('Okay, I am stopping what I was doing. The autopilot is off.');
      else expect(f.stopper.endRequest(fish, sam)).toEqual({ stopping: 'what I was doing. The autopilot is off.' });
      expect(abort.signal.aborted).toBe(true);
      expect(f.on()).toBe(false);
    }
  });

  test('a stop of another request keeps the autopilot and the next step of its request', () => {
    const f = fixture();
    const fish = f.ask('sam', 'fish until 99');
    f.db.startInstruction(fish);
    f.db.finishInstruction(fish, 'done', 'On.', 0);
    f.autopilot(fish);
    const step = f.nextStep(fish);
    const dance = f.ask('sam', 'dance');
    f.run(dance);
    expect(f.stopper.stopAll(sam, dance, [])).toBe('Okay, I am stopping what I was doing.');
    expect(f.on()).toBe(true);
    expect(f.db.getInstruction(step)!.status).toBe('waiting');
  });
});
