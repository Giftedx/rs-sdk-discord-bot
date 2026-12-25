import { describe, expect, test } from 'bun:test';
import { openDb } from '../orchestrator/db';
import type { GuildContext } from './guild-context';
import { CONFIRM_INST_PREFIX, createAdmission, createSubmitter, DEFAULT_MAX_QUEUED_PER_USER, type Submitted } from './submit';

/** A queue that takes 4 requests. `runs` false keeps the work from starting, like the pause does. */
function fixture(opts: { confirm?: boolean; runs?: boolean } = {}) {
  const db = openDb(':memory:');
  const order: string[] = [];
  const forgotten: string[] = [];
  const state = { overCap: false };
  const ctx = {
    cfg: { queueMax: 4, userCooldownMs: 30_000, confirmDestructive: opts.confirm ?? false },
    guildCfg: { name: 'g1', allowedRoleId: null },
    db,
    budget: { overCap: () => state.overCap },
    cleanUntrusted: (s: string) => s,
    instructionHistory: new Map(),
    current: null,
    card: { update: async () => { order.push('card'); } },
    endEarly: () => false,
    runNext: () => {
      order.push('run');
      const row = db.nextWaiting('g1');
      if (opts.runs === false || ctx.current || !row) return;
      db.startInstruction(row.id);
      ctx.current = { row: db.getInstruction(row.id)! } as GuildContext['current'];
    },
  } as unknown as GuildContext;
  const queue = createSubmitter(ctx, userId => { order.push('offer'); forgotten.push(userId); });
  /** A result that a player can take further. */
  const result = (outcome = 'blocked') => {
    const id = db.enqueueInstruction('g1', 'Robin', 'get inside the castle', 'instruction', { userId: 'robin' });
    db.startInstruction(id);
    db.finishInstruction(id, 'done', 'Which gate?', 0);
    db.saveRequestOutcome(id, id, outcome);
    return id;
  };
  const fill = (n: number, userId?: string) => {
    for (let i = 0; i < n; i++) db.enqueueInstruction('g1', 'Mia', `chop ${i}`, 'instruction', { userId: userId ?? `mia-${i}` });
  };
  const queued = (s: Submitted) => {
    if (s.kind !== 'queued') throw new Error(`not queued: ${JSON.stringify(s)}`);
    return s;
  };
  return { db, ctx, queue, order, forgotten, state, result, fill, queued };
}

describe('createSubmitter', () => {
  test('refuses for the first reason that holds: the cap, a taken result, the limits, the confirmation', () => {
    const f = fixture({ confirm: true, runs: false });
    const id = f.result();
    f.db.markResumed(id, 999);
    f.fill(4);
    f.state.overCap = true;
    const request = { userId: 'robin', author: 'Robin', text: 'drop all my logs', resumeId: id };
    expect(f.queue.submit(request)).toEqual({ kind: 'refused', reason: 'cap' });
    f.state.overCap = false;
    expect(f.queue.submit(request)).toEqual({ kind: 'refused', reason: 'taken' });
    f.db.raw.query('UPDATE request_results SET resumed_by = NULL').run();
    expect(f.queue.submit(request)).toEqual({ kind: 'refused', reason: 'full' });
    f.db.cancelWaitingWakes('g1', 'instruction', 'test');
    expect(f.queue.submit(request).kind).toBe('confirm');
    expect(f.db.countWaiting('g1')).toBe(0);
    f.db.close();
  });

  test('an answer to a question skips the cooldown and no other limit', () => {
    const f = fixture({ runs: false });
    const id = f.result();
    f.queued(f.queue.submit({ userId: 'robin', author: 'Robin', text: 'chop logs' }));
    const answer = { userId: 'robin', author: 'Robin', text: 'get inside the castle\nPlayer clarification: the west gate', resumeId: id };
    expect(f.queue.submit(answer)).toEqual({ kind: 'refused', reason: 'cooldown' });
    f.queued(f.queue.submit({ ...answer, answer: true }));
    expect(f.db.countWaitingByUser('g1', 'robin')).toBe(DEFAULT_MAX_QUEUED_PER_USER);
    expect(f.queue.submit({ ...answer, resumeId: f.result(), answer: true })).toEqual({ kind: 'refused', reason: 'user_limit' });
    f.db.close();
  });

  test('one request leaves one row with its message, its result and the chat before it, and ends the offer of its player', () => {
    const f = fixture();
    const from = f.result('stopped');
    const history = Array.from({ length: 9 }, (_, i) => ({ author: 'Mia', isBot: false, text: `line ${i}` }));
    const { id, text, started } = f.queued(f.queue.submit({ userId: 'robin', author: 'Robin', text: '  get inside the castle ', messageId: 'm1', resumeId: from, history }));
    expect([text, started]).toEqual(['get inside the castle', true]);
    expect(f.db.getInstruction(id)).toMatchObject({ user: 'Robin', userId: 'robin', text: 'get inside the castle', wake: 'instruction' });
    expect(f.db.messageIdOf(id)).toBe('m1');
    expect(f.db.resumedFrom(id)?.id).toBe(from);
    expect(f.ctx.instructionHistory!.get(id)!.map(l => l.text)).toEqual(['line 3', 'line 4', 'line 5', 'line 6', 'line 7', 'line 8']);
    expect(f.queue.asked.get('m1')).toBe('get inside the castle');
    expect(f.forgotten).toEqual(['robin']);
    expect(f.order).toEqual(['offer', 'card', 'run']);
    // The next request waits behind it.
    expect(f.queued(f.queue.submit({ userId: 'sam', author: 'Sam', text: 'fish shrimps', messageId: 'm2', said: 'yes' })).started).toBe(false);
    expect(f.queue.asked.get('m2')).toBe('yes');
    f.db.close();
  });

  test('the prompt for Confirm shows an answer as an answer', () => {
    const f = fixture({ confirm: true });
    const staged = f.queue.submit({ userId: 'robin', author: 'Robin', text: 'drop everything\nPlayer clarification: the bones too' });
    if (staged.kind !== 'confirm') throw new Error(staged.kind);
    expect(staged.prompt.content).toContain('"drop everything (answer: the bones too)"');
    f.db.close();
  });

  test('a dangerous request waits for its player and then goes in as it was sent', () => {
    const f = fixture({ confirm: true });
    const from = f.result();
    const staged = f.queue.submit({ userId: 'robin', author: 'Robin', text: 'drop the key', messageId: 'm1', resumeId: from, answer: true });
    if (staged.kind !== 'confirm') throw new Error(staged.kind);
    expect(staged.prompt.content).toContain('drop the key');
    expect(f.forgotten).toEqual(['robin']);
    const token = JSON.stringify(staged.prompt.components).match(new RegExp(`${CONFIRM_INST_PREFIX}(\\d+)`))![1]!;
    const request = f.queue.stagedRequest(token)!;
    f.queue.unstage(token);
    expect(f.queue.stagedRequest(token)).toBeNull();
    const { id } = f.queued(f.queue.submit(request, true));
    expect(f.db.messageIdOf(id)).toBe('m1');
    expect(f.db.resumedFrom(id)?.id).toBe(from);
    // The limits of the moment of the press count.
    expect(f.queue.submit({ ...request, answer: false }, true)).toEqual({ kind: 'refused', reason: 'taken' });
    f.db.close();
  });

  test('a Confirm button from before a restart confirms nothing', async () => {
    const f = fixture({ confirm: true });
    const ask = (queue: typeof f.queue, text: string) => {
      const staged = queue.submit({ userId: 'robin', author: 'Robin', text });
      return JSON.stringify(staged).match(new RegExp(`${CONFIRM_INST_PREFIX}(\\d+)`))![1]!;
    };
    const old = ask(f.queue, 'drop the key');
    await Bun.sleep(2);
    const restarted = createSubmitter(f.ctx, () => {});
    const next = ask(restarted, 'sell all my runes');
    expect(restarted.stagedRequest(old)).toBeNull();
    expect(restarted.stagedRequest(next)?.text).toBe('sell all my runes');
    f.db.close();
  });

  test('a player has at most four open confirmations', () => {
    const f = fixture({ confirm: true });
    const ask = (userId: string) => f.queue.submit({ userId, author: userId, text: 'drop all my logs' });
    for (let i = 0; i < 4; i++) expect(ask('robin').kind).toBe('confirm');
    expect(ask('robin')).toEqual({ kind: 'refused', reason: 'confirmations' });
    expect(ask('sam').kind).toBe('confirm');
    f.queue.clear();
    expect(ask('robin').kind).toBe('confirm');
    f.db.close();
  });
});

test('createAdmission takes no request without a visible character', () => {
  const admit = createAdmission({ max: 2, userCooldownMs: 30_000 });
  for (const text of ['', ' \n ', '\u200b\u2060', '\u202e \ufeff']) expect([text, admit.check('u1', text, 0)]).toEqual([text, { ok: false, reason: 'empty' }]);
  expect(admit.check('u1', '\u200bgo', 0).ok).toBe(true);
});

test('createAdmission skips only the cooldown for an answer', () => {
  const admit = createAdmission({ max: 2, userCooldownMs: 30_000, now: () => 1_000 });
  admit.commit('u1');
  expect(admit.check('u1', 'go', 0)).toEqual({ ok: false, reason: 'cooldown' });
  expect(admit.check('u1', ' go ', 0, 0, true)).toEqual({ ok: true, text: 'go' });
  expect(admit.check('u1', 'go', 2, 0, true)).toEqual({ ok: false, reason: 'full' });
  expect(admit.check('u1', 'go', 1, 2, true)).toEqual({ ok: false, reason: 'user_limit' });
});
