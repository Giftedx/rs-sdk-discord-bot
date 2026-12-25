import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ACTIVE_WAKE_SQL, chmodDbFiles, openDb, SCHEMA_VERSION } from './db';

const tmpFile = () => join(mkdtempSync(join(tmpdir(), 'orch-db-')), 'bot.sqlite');

describe('orchestrator db', () => {
  test('queue votes: a new order changes nextWaiting, and later rows stay after it', () => {
    const d = openDb(tmpFile());
    const a = d.enqueueInstruction('g1', 'alice', 'a');
    const b = d.enqueueInstruction('g1', 'bob', 'b');
    const c = d.enqueueInstruction('g1', 'cy', 'c');
    d.setMessageId(c, '111');
    expect(d.waitingByMessage('g1', '111')).toBe(c);
    expect(d.waitingByMessage('g2', '111')).toBeNull();
    d.setWaitingOrder('g1', [a, c, b]);
    expect(d.waitingOrder('g1')).toEqual([a, c, b]);
    const e = d.enqueueInstruction('g1', 'eve', 'e');
    expect(d.waitingOrder('g1')).toEqual([a, c, b, e]);
    expect(d.startInstruction(d.nextWaiting('g1')!.id)).toBe(true);
    expect(d.nextWaiting('g1')!.id).toBe(c);
    expect(d.listQueue('g1').map(r => r.id)).toEqual([a, c, b, e]);
    expect(d.waitingByMessage('g1', '111')).toBe(c);
    d.startInstruction(c);
    expect(d.waitingByMessage('g1', '111')).toBeNull();
    // An id that is not waiting leaves the order as it is.
    d.setWaitingOrder('g1', [e, a]);
    expect(d.waitingOrder('g1')).toEqual([b, e]);
    d.close();
  });

  test('rowByMessage finds the row of a request message and of a result, in any status', () => {
    const d = openDb(':memory:');
    const a = d.enqueueInstruction('g1', 'alice', 'fish 100 trout', 'instruction', { userId: 'u1' });
    d.setMessageId(a, '111');
    expect(d.rowByMessage('g1', '111')).toMatchObject({ id: a, status: 'waiting', userId: 'u1' });
    d.startInstruction(a);
    d.finishInstruction(a, 'done', 'Half done.', 0);
    d.saveRequestOutcome(a, a, 'continuing');
    d.linkReceipt(a, '222');
    expect(['111', '222'].map(id => d.rowByMessage('g1', id)?.id)).toEqual([a, a]);
    expect(d.rowByMessage('g2', '222')).toBeNull();
    expect(d.rowByMessage('g1', '333')).toBeNull();
    d.close();
  });

  test('lastWakeAt gives the newest instruction time of one wake kind and guild', () => {
    let t = 1_000;
    const d = openDb(tmpFile(), () => t);
    expect(d.lastWakeAt('g1', 'review')).toBeNull();
    d.enqueueInstruction('g1', 'review', 'tidy', 'review');
    t = 5_000;
    d.enqueueInstruction('g1', 'review', 'tidy', 'review');
    d.enqueueInstruction('g1', 'alice', 'chop', 'instruction');
    t = 9_000;
    d.enqueueInstruction('g2', 'review', 'tidy', 'review');
    expect(d.lastWakeAt('g1', 'review')).toBe(5_000);
    expect(d.lastWakeAt('g1', 'timer')).toBeNull();
    d.close();
  });

  test('keeps one seen value per guild and key, and replaces it', () => {
    const d = openDb(tmpFile());
    expect(d.getSeen('g1', 'bank')).toBeNull();
    d.setSeen('g1', 'bank', { items: [1] }, 100);
    d.setSeen('g1', 'bank', { items: [2] }, 200);
    d.setSeen('g2', 'bank', { items: [3] }, 300);
    expect(d.getSeen('g1', 'bank')).toEqual({ time: 200, value: { items: [2] } });
    expect(d.getSeen('g2', 'bank')?.value).toEqual({ items: [3] });
    expect(d.getSeen('g1', 'ge')).toBeNull();
    d.close();
  });

  test('migrates a new file to the current schema version, and opens it again', () => {
    const file = tmpFile();
    const a = openDb(file);
    expect(a.schemaVersion()).toBe(SCHEMA_VERSION);
    const indexes = (a.raw.query("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]).map(r => r.name);
    for (const idx of ['snapshots_guild_time', 'events_guild_time', 'events_guild_id', 'spend_guild_time', 'instructions_guild_wake_created', 'events_visible_guild_id', 'timers_guild_due']) {
      expect(indexes).toContain(idx);
    }
    expect(a.raw.query('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
    a.enqueueInstruction('g1', 'alice', 'chop trees');
    a.close();
    const b = openDb(file);
    expect(b.schemaVersion()).toBe(SCHEMA_VERSION);
    expect(b.countWaiting('g1')).toBe(1);
    b.close();
  });

  test.each<[string, RegExp, (file: string) => void]>([
    ['is not a database', /not a database/, file => writeFileSync(file, 'not a database, '.repeat(300))],
    ['is cut off', /malformed/, file => {
      openDb(file).close();
      writeFileSync(file, readFileSync(file).subarray(0, 12_000));
    }],
    ['is from a newer program', /newer/, file => {
      const raw = new Database(file, { create: true });
      raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
      raw.close();
    }],
  ])('a file that %s is refused and closed again', (_what, why, spoil) => {
    const file = tmpFile();
    spoil(file);
    expect(() => openDb(file)).toThrow(why);
    // Windows does not delete a file that is open. Linux does, so there the test looks for an open file.
    if (process.platform === 'linux') {
      const open = readdirSync('/proc/self/fd').map(fd => { try { return readlinkSync(`/proc/self/fd/${fd}`); } catch { return ''; } });
      expect(open.filter(path => path.startsWith(file))).toEqual([]);
    }
    rmSync(dirname(file), { recursive: true });
  });

  test('queue: waiting -> running -> done, per guild, in order', () => {
    let t = 1000;
    const db = openDb(':memory:', () => t);
    const a = db.enqueueInstruction('g1', 'alice', 'one');
    const b = db.enqueueInstruction('g1', 'bob', 'two');
    db.enqueueInstruction('g2', 'carol', 'other guild');
    expect(db.nextWaiting('g1')!.id).toBe(a);
    expect(db.startInstruction(a)).toBe(true);
    expect(db.startInstruction(a)).toBe(false);
    expect(db.runningInstruction('g1')!.text).toBe('one');
    expect(db.nextWaiting('g1')!.id).toBe(b);
    t = 2000;
    db.finishInstruction(a, 'done', 'Chopped.', 0.12);
    const row = db.getInstruction(a)!;
    expect(row).toMatchObject({ status: 'done', summary: 'Chopped.', usd: 0.12, startedAt: 1000, endedAt: 2000 });
    expect(db.listQueue('g1').map(r => r.id)).toEqual([b]);
    expect(db.cancelWaiting(b)).toBe(true);
    expect(db.getInstruction(b)!.status).toBe('stopped');
    expect(db.listQueue('g2').length).toBe(1);
  });

  test('recoverAfterRestart puts running rows back to waiting', () => {
    const db = openDb(':memory:');
    const a = db.enqueueInstruction('g1', 'alice', 'one');
    db.startInstruction(a);
    expect(db.recoverAfterRestart()).toBe(1);
    // The start time stays: it shows that a part of the work happened before.
    expect(db.getInstruction(a)).toMatchObject({ status: 'waiting', startedAt: expect.any(Number) });
    expect(db.recoverAfterRestart()).toBe(0);
  });

  test('a result is open again when the row that takes it further never runs', () => {
    let at = 0;
    const db = openDb(':memory:', () => ++at);
    const step = (text: string, outcome: string, wake: 'instruction' | 'continue' = 'instruction', root?: number) => {
      const id = db.enqueueInstruction('g1', 'alice', text, wake, { userId: 'u1' });
      db.startInstruction(id);
      db.finishInstruction(id, 'done', 'Half.', 0);
      db.saveRequestOutcome(id, root ?? id, outcome);
      return id;
    };
    const a = step('bank 20 oak logs', 'blocked');
    const again = db.enqueueInstruction('g1', 'alice', 'bank 20 oak logs', 'instruction', { userId: 'u1' });
    db.markResumed(a, again);
    expect(db.resumedFrom(again)).toMatchObject({ id: a, rootId: a });
    expect(db.resumeTarget('g1', a)).toBeNull();
    expect(db.cancelWaiting(again)).toBe(true);
    expect(db.resumeTarget('g1', a)).toMatchObject({ id: a });

    for (const end of [(id: number) => { db.cancelWaiting(id); }, () => { db.cancelWaitingWakes('g1', 'continue', 'Stopped: the bot was paused.'); }]) {
      const b = step('complete 3 quests', 'continuing');
      const c = step(`Continue request #${b} (step 1 of 6): complete 3 quests\nLast step: One.`, 'continuing', 'continue', b);
      const next = db.enqueueInstruction('g1', 'alice', `Continue request #${b} (step 2 of 6): complete 3 quests\nLast step: Two.`, 'continue', { userId: 'u1' });
      expect(db.newestResult('g1', { userId: 'u1' })?.id).toBe(c);
      expect(db.resumeTarget('g1', c)).toBeNull();
      // Another request of the player ends in between. The one that ends last is still the one that loses its step.
      step('chop logs', 'done');
      expect(db.newestResult('g1', { userId: 'u1' })?.text).toBe('chop logs');
      end(next);
      expect(db.getInstruction(next)!.status).toBe('stopped');
      expect([b, c].map(id => db.requestOutcome(id))).toEqual(['continuing', 'stopped']);
      expect(db.newestResult('g1', { userId: 'u1' })?.id).toBe(c);
      expect(db.resumeTarget('g1', c)).toMatchObject({ id: c, request: 'complete 3 quests' });
    }
  });

  test('a message of an older step means the newest result of its request', () => {
    const db = openDb(':memory:');
    const step = (text: string, outcome: string, root?: number) => {
      const id = db.enqueueInstruction('g1', 'alice', text, root ? 'continue' : 'instruction', { userId: 'u1' });
      db.startInstruction(id);
      db.finishInstruction(id, 'done', 'Half.', 0);
      db.saveRequestOutcome(id, root ?? id, outcome);
      db.linkReceipt(id, `result-${id}`);
      return id;
    };
    const a = step('complete 3 quests', 'continuing');
    db.setMessageId(a, 'asked');
    const b = step(`Continue request #${a} (step 1 of 6): complete 3 quests\nLast step: One.`, 'incomplete', a);
    step('dance', 'done');
    for (const target of ['asked', `result-${a}`, `result-${b}`]) {
      expect(db.newestResult('g1', { target })?.id).toBe(b);
      expect(db.newestResult('g2', { target })).toBeNull();
    }
    expect(db.resumeTarget('g1', b)).toMatchObject({ id: b, request: 'complete 3 quests' });
    expect(db.newestResult('g1', { userId: 'u1' })?.text).toBe('dance');
    expect(db.newestResult('g1', { userId: 'u2' })).toBeNull();
    db.close();
  });

  test('the quests of an ended request count for the request that takes it further', () => {
    const db = openDb(':memory:');
    const a = db.enqueueInstruction('g1', 'alice', 'complete 3 quests');
    db.saveRequestOutcome(a, a, 'blocked');
    const b = db.enqueueInstruction('g1', 'alice', 'complete 3 quests');
    db.markResumed(a, b);
    db.addEvent('g1', 'quest', 'Quest complete!', { instructionId: a });
    db.addEvent('g1', 'quest', 'Quest complete!', { instructionId: b });
    expect(db.requestQuests('g1', b, b)).toBe(2);
    expect(db.requestQuests('g1', a, a)).toBe(1);
  });

  test('recoverAfterRestart stops a row that was running at 3 restarts', () => {
    const db = openDb(':memory:');
    const a = db.enqueueInstruction('g1', 'alice', 'one');
    for (let i = 0; i < 2; i++) {
      expect(db.startInstruction(a)).toBe(true);
      expect(db.recoverAfterRestart()).toBe(1);
      expect(db.getInstruction(a)!.status).toBe('waiting');
    }
    expect(db.startInstruction(a)).toBe(true);
    expect(db.recoverAfterRestart()).toBe(0);
    expect(db.getInstruction(a)).toMatchObject({ status: 'stopped' });
    expect(db.getInstruction(a)!.summary).toContain('restarted');
  });

  test('the third restart leaves a result that a player can take further', () => {
    let t = 1_000;
    const db = openDb(':memory:', () => t);
    const giveUp = (id: number) => {
      for (let i = 0; i < 3; i++) {
        expect(db.startInstruction(id)).toBe(true);
        db.recoverAfterRestart();
      }
      expect(db.getInstruction(id)).toMatchObject({ status: 'stopped', summary: 'I restarted three times during this request, so I stopped it.' });
    };
    const ended = (text: string, outcome: string) => {
      const id = db.enqueueInstruction('g1', 'alice', text, 'instruction', { userId: 'u1' });
      db.startInstruction(id);
      db.finishInstruction(id, 'done', 'Half.', 0);
      db.saveRequestOutcome(id, id, outcome);
      return id;
    };

    // A request that takes an older result further: both can go on, because this one did not do its work.
    const older = ended('bank 20 oak logs', 'incomplete');
    const again = db.enqueueInstruction('g1', 'alice', 'bank 20 oak logs', 'instruction', { userId: 'u1' });
    db.markResumed(older, again);
    giveUp(again);
    expect(db.requestOutcome(again)).toBe('stopped');
    expect(db.resumeTarget('g1', again)).toMatchObject({ id: again, request: 'bank 20 oak logs' });
    expect(db.resumeTarget('g1', older)).toMatchObject({ id: older });

    // A next step: the request goes on from the step that ended, and only from there.
    const root = ended('complete 3 quests', 'continuing');
    const step = db.enqueueInstruction('g1', 'alice', `Continue request #${root} (step 1 of 6): complete 3 quests\nLast step: One.`, 'continue', { userId: 'u1' });
    giveUp(step);
    expect(db.newestResult('g1', { userId: 'u1' })?.id).toBe(step);
    expect(db.resumeTarget('g1', step)).toMatchObject({ request: 'complete 3 quests', outcome: 'stopped' });
    expect(db.resumeTarget('g1', root)).toBeNull();

    // Nobody asked for a timer, so it leaves no result.
    const timer = db.enqueueInstruction('g1', 'timer', 'check the farm', 'timer');
    giveUp(timer);
    expect(db.requestOutcome(timer)).toBeNull();

    // Every result that no message shows is missing. A message that can still change is left alone, unless a restart was the end.
    const missing = (other: number | null) => db.unshownResults('g1', other).map(r => r.id);
    expect(missing(null)).toEqual([older, again, root, step]);
    expect(missing(root)).toEqual([older, again, step]);
    expect(missing(step)).toEqual([older, again, root, step]);
    expect(db.unshownResults('g2', null)).toEqual([]);
    db.linkReceipt(again, 'msg-1');
    expect(missing(root)).toEqual([older, step]);
    t += 86_400_001;
    expect(missing(null)).toEqual([]);
  });

  test('a result is a broken promise when its next step was cancelled, for a day or until a player goes on', () => {
    let t = 1_000;
    const db = openDb(':memory:', () => t);
    const ask = (guild: string, status: 'done' | 'stopped', outcome: string) => {
      const id = db.enqueueInstruction(guild, 'alice', 'fish 100 trout', 'instruction', { userId: 'u1' });
      db.startInstruction(id);
      db.finishInstruction(id, status, 'I caught 40.', 0);
      db.saveRequestOutcome(id, id, outcome);
      return id;
    };
    const promise = (guild: string) => {
      const id = ask(guild, 'done', 'continuing');
      return { id, step: db.enqueueInstruction(guild, 'alice', `Continue request #${id} (step 1 of 6): fish 100 trout\nLast step: I caught 40.`, 'continue', { userId: 'u1' }) };
    };
    const [kept, first, second, elsewhere] = [promise('g1'), promise('g1'), promise('g1'), promise('g2')];
    // A member stopped this one while it ran, so it promised nothing.
    ask('g1', 'stopped', 'stopped');
    expect(db.brokenPromises('g1')).toEqual([]);
    for (const { step } of [first, second, elsewhere]) db.cancelWaiting(step);
    db.startInstruction(kept.step);
    expect(db.brokenPromises('g1')).toEqual([second.id, first.id]);
    db.markResumed(second.id, db.enqueueInstruction('g1', 'alice', 'fish 100 trout'));
    expect(db.brokenPromises('g1')).toEqual([first.id]);
    t += 86_400_001;
    expect(db.brokenPromises('g1')).toEqual([]);
  });

  test('a clean stop requeues the row and does not count as a restart', () => {
    const db = openDb(':memory:');
    const a = db.enqueueInstruction('g1', 'alice', 'one');
    for (let i = 0; i < 5; i++) {
      expect(db.startInstruction(a)).toBe(true);
      expect(db.requeueAfterShutdown(a)).toBe(true);
      expect(db.recoverAfterRestart()).toBe(0);
      expect(db.getInstruction(a)!.status).toBe('waiting');
    }
    expect(db.requeueAfterShutdown(a)).toBe(false);
  });

  test('finishInstruction does not change a row that already ended', () => {
    const db = openDb(':memory:');
    const a = db.enqueueInstruction('g1', 'alice', 'one');
    db.startInstruction(a);
    db.finishInstruction(a, 'done', 'Chopped.', 0.1);
    db.finishInstruction(a, 'stopped', 'Error: x', 0);
    expect(db.getInstruction(a)).toMatchObject({ status: 'done', summary: 'Chopped.' });
  });

  test('spend sums by time range', () => {
    const db = openDb(':memory:');
    const row = { guild: 'g1', instructionId: null, model: 'm', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
    db.recordSpend({ ...row, usd: 1, time: 100 });
    db.recordSpend({ ...row, usd: 2, time: 200 });
    db.recordSpend({ ...row, usd: 4, time: 300 });
    expect(db.spendBetween(100, 300)).toBe(3);
    expect(db.spendBetween(0, 1000)).toBe(7);
    expect(db.spendBetween(400, 500)).toBe(0);
  });

  test('events keep their data as JSON, newest first', () => {
    const db = openDb(':memory:');
    db.addEvent('g1', 'low_hp', 'HP low', { hp: 3 });
    db.addEvent(null, 'boot', 'Started');
    const ev = db.recentEvents(10);
    expect(ev.map(e => e.type)).toEqual(['boot', 'low_hp']);
    expect(ev[1]!.data).toEqual({ hp: 3 });
    expect(db.recentEvents(10, 'g1').length).toBe(1);
  });

  test('F-031: lastVisibleEvent finds newest non-excluded event past 10+ item_gain/wake_skipped rows', () => {
    const db = openDb(':memory:');
    db.addEvent('g1', 'level_up', 'Woodcutting level 50', { kind: 'level_up' });
    db.addEvent('g2', 'death', 'other guild death');
    for (let i = 0; i < 12; i++) db.addEvent('g1', 'item_gain', `Logs ${i}`);
    for (let i = 0; i < 3; i++) db.addEvent('g1', 'wake_skipped', 'No wake');
    const vis = db.lastVisibleEvent('g1', ['item_gain', 'wake_skipped']);
    expect(vis).not.toBeNull();
    expect(vis!.type).toBe('level_up');
    expect(vis!.text).toBe('Woodcutting level 50');
    expect(db.lastVisibleEvent('g1', ['wake_skipped', 'item_gain'])?.type).toBe('level_up');
    expect(db.lastVisibleEvent('g1', ['level_up'])?.type).toBe('wake_skipped');
    expect(db.lastVisibleEvent('g1')?.type).toBe('wake_skipped');
    expect(db.lastVisibleEvent('g-empty', ['item_gain', 'wake_skipped'])).toBeNull();
  });

  test('F-005: lastVisibleEvent and dueTimers use partial/guild indexes via EXPLAIN QUERY PLAN, and spendVersion tracks mutations', () => {
    const db = openDb(':memory:');
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(9);
    const capturedSql: string[] = [];
    const origQuery = db.raw.query.bind(db.raw);
    db.raw.query = ((sql: string) => {
      capturedSql.push(sql);
      return origQuery(sql);
    }) as typeof db.raw.query;

    db.lastVisibleEvent('g1', ['item_gain', 'wake_skipped']);
    const visibleSql = capturedSql.pop()!;
    const visiblePlan = origQuery(`EXPLAIN QUERY PLAN ${visibleSql}`).all('g1') as { detail: string }[];
    expect(visiblePlan.some(r => r.detail.includes('events_visible_guild_id'))).toBe(true);
    expect(visiblePlan.some(r => r.detail.includes('events_guild_id'))).toBe(false);

    db.dueTimers('g1', 1_000);
    const timerSql = capturedSql.pop()!;
    const timerPlan = origQuery(`EXPLAIN QUERY PLAN ${timerSql}`).all('g1', 1_000) as { detail: string }[];
    expect(timerPlan.some(r => r.detail.includes('timers_guild_due'))).toBe(true);

    const v0 = db.spendVersion();
    db.recordSpend({ guild: 'g1', instructionId: null, model: 'm', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, usd: 1, time: 100 });
    const v1 = db.spendVersion();
    expect(v1).toBeGreaterThan(v0);
    db.pruneOldSpend(200);
    expect(db.spendVersion()).toBeGreaterThan(v1);
  });

  test('snapshots: latest and prune', () => {
    const db = openDb(':memory:');
    db.addSnapshot('g1', { hp: 10 }, 100);
    db.addSnapshot('g1', { hp: 7 }, 200);
    expect(db.latestSnapshot<{ hp: number }>('g1')).toEqual({ time: 200, state: { hp: 7 } });
    expect(db.pruneSnapshots(150)).toBe(1);
    expect(db.latestSnapshot()!.time).toBe(200);
  });

  test('timers: due, list, delete', () => {
    const db = openDb(':memory:', () => 0);
    const a = db.addTimer('g1', 500, 'later');
    const b = db.addTimer('g1', 100, 'sooner');
    db.addTimer('g2', 50, 'other');
    expect(db.dueTimers('g1', 99)).toEqual([]);
    expect(db.dueTimers('g1', 600).map(t => t.id)).toEqual([b, a]);
    expect(db.listTimers('g1').length).toBe(2);
    expect(db.deleteTimer(b)).toBe(true);
    expect(db.deleteTimer(b)).toBe(false);
    expect(db.dueTimers('g1', 600).map(t => t.note)).toEqual(['later']);
  });
});

describe('orchestrator db: since queries', () => {
  test('snapshotsSince (oldest first) and eventsSince (newest first) return the rows of one guild from a time', () => {
    let t = 1_000;
    const db = openDb(tmpFile(), () => t);
    db.addSnapshot('g1', { skills: { Attack: { level: 1, xp: 0 } } }, 500);
    db.addSnapshot('g1', { skills: { Attack: { level: 2, xp: 90 } } }, 1_500);
    db.addSnapshot('g1', { skills: { Attack: { level: 3, xp: 200 } } }, 2_500);
    db.addSnapshot('g2', { skills: {} }, 2_000);
    // Rows are written on change: the newest row before the start time is the state at it.
    expect(db.snapshotsSince<{ skills: Record<string, { xp: number }> }>('g1', 1_000).map(s => [s.time, s.state.skills.Attack!.xp])).toEqual([[1_000, 0], [1_500, 90], [2_500, 200]]);
    expect(db.snapshotsSince<{ skills: Record<string, { xp: number }> }>('g1', 1_500).map(s => [s.time, s.state.skills.Attack!.xp])).toEqual([[1_500, 90], [2_500, 200]]);
    expect(db.snapshotsSince('g1', 400)).toHaveLength(3);
    expect(db.snapshotsSince<{ skills: Record<string, { xp: number }> }>('g1', 9_000).map(s => [s.time, s.state.skills.Attack!.xp])).toEqual([[9_000, 200]]);
    expect(db.snapshotsSince('g3', 0)).toEqual([]);
    db.addEvent('g1', 'death', 'old');
    t = 3_000;
    db.addEvent('g1', 'level_up', 'new', { kind: 'level_up', skill: 'Attack', from: 1, level: 2 });
    db.addEvent('g2', 'death', 'other guild');
    expect(db.eventsSince('g1', 2_000)).toEqual([{ time: 3_000, type: 'level_up', data: { kind: 'level_up', skill: 'Attack', from: 1, level: 2 } }]);
    expect(db.eventsSince('g1', 0).map(e => e.data)).toEqual([{ kind: 'level_up', skill: 'Attack', from: 1, level: 2 }, null]);
    db.close();
  });

  test('eventsSince puts item gains last, so a limit never drops a level-up or a death', () => {
    const db = openDb(':memory:', () => 1_000);
    db.addEvent('g1', 'level_up', 'a');
    for (let i = 0; i < 5; i++) db.addEvent('g1', 'item_gain', `item ${i}`);
    db.addEvent('g1', 'death', 'b');
    expect(db.eventsSince('g1', 0, 3).map(e => e.type)).toEqual(['death', 'level_up', 'item_gain']);
  });

  test('pruneEvents removes the events before a time', () => {
    let t = 100;
    const db = openDb(':memory:', () => t);
    db.addEvent('g1', 'item_gain', 'old');
    t = 200;
    db.addEvent('g1', 'death', 'new');
    expect(db.pruneEvents(150)).toBe(1);
    expect(db.recentEvents(10).map(e => e.text)).toEqual(['new']);
  });

  test('priority enqueue puts emergency wakes ahead of waiting rows', () => {
    const db = openDb(':memory:');
    const a = db.enqueueInstruction('g1', 'alice', 'first');
    const b = db.enqueueInstruction('g1', 'bob', 'second');
    const emergency = db.enqueueInstruction('g1', 'trigger', 'low hp', 'trigger', { priority: true });
    const later = db.enqueueInstruction('g1', 'carol', 'third');
    expect(db.waitingOrder('g1')).toEqual([emergency, a, b, later]);
    expect(db.nextWaiting('g1')!.id).toBe(emergency);
    // Priority enqueue on an empty queue still works and stays ahead of later normal rows.
    const empty = db.enqueueInstruction('g2', 'trigger', 'death', 'trigger', { priority: true });
    const g2Normal = db.enqueueInstruction('g2', 'dave', 'normal');
    expect(db.waitingOrder('g2')).toEqual([empty, g2Normal]);
  });

  test('F-022: migrate() uses BEGIN IMMEDIATE so concurrent openDb waits and re-reads updated user_version', async () => {
    const file = tmpFile();
    const prep = new Database(file, { create: true, strict: true });
    prep.exec('PRAGMA journal_mode = WAL;');
    prep.close();

    let resolveLocked!: () => void;
    const locked = new Promise<void>(r => { resolveLocked = r; });
    const workerSrc = `
      import { Database } from 'bun:sqlite';
      self.onmessage = ({ data }) => {
        const db = new Database(data.file, { create: true, strict: true });
        db.exec('BEGIN IMMEDIATE;');
        self.postMessage('locked');
        Bun.sleepSync(120);
        db.exec('CREATE TABLE instructions (id INTEGER PRIMARY KEY); PRAGMA user_version = ' + data.schemaVersion + '; COMMIT;');
        db.close();
        self.postMessage('done');
      };
    `;
    const worker = new Worker(URL.createObjectURL(new Blob([workerSrc], { type: 'application/typescript' })));
    const done = new Promise<void>(r => {
      worker.onmessage = e => {
        if (e.data === 'locked') resolveLocked();
        else if (e.data === 'done') r();
      };
    });
    worker.postMessage({ file, schemaVersion: SCHEMA_VERSION });
    await locked;

    const opened = openDb(file);
    expect(opened.schemaVersion()).toBe(SCHEMA_VERSION);
    opened.close();
    await done;
    worker.terminate();
  });

  test('F-028: fireTimer only deletes and fires timers belonging to the given guild', () => {
    const db = openDb(':memory:', () => 1_000);
    const tid = db.addTimer('g1', 500, 'guild 1 timer');
    expect(db.fireTimer(tid, 'g2', 'timer', 'spoofed')).toBeNull();
    expect(db.listTimers('g1').map(t => t.id)).toEqual([tid]);
    expect(db.countWaiting('g2')).toBe(0);
    const fired = db.fireTimer(tid, 'g1', 'timer', 'guild 1 timer');
    expect(fired).not.toBeNull();
    expect(db.listTimers('g1')).toEqual([]);
  });

  test('fireTimer atomically deletes the timer and queues a timer wake once', () => {
    const db = openDb(':memory:', () => 1_000);
    const tid = db.addTimer('g1', 500, 'check fishing');
    const id = db.fireTimer(tid, 'g1', 'timer', 'check fishing');
    expect(id).not.toBeNull();
    expect(db.listTimers('g1')).toEqual([]);
    const row = db.getInstruction(id!)!;
    expect(row).toMatchObject({ guild: 'g1', user: 'timer', text: 'check fishing', wake: 'timer', status: 'waiting' });
    // Second fire on the same timer returns null and inserts no duplicate row.
    expect(db.fireTimer(tid, 'g1', 'timer', 'check fishing')).toBeNull();
    expect(db.countWaiting('g1')).toBe(1);
  });

  test('latestSnapshot orders by time DESC, id DESC even when inserted out of order', () => {
    const db = openDb(':memory:');
    db.addSnapshot('g1', { hp: 5 }, 500);
    db.addSnapshot('g1', { hp: 10 }, 200);
    expect(db.latestSnapshot<{ hp: number }>('g1')).toEqual({ time: 500, state: { hp: 5 } });
    expect(db.latestSnapshot<{ hp: number }>()).toEqual({ time: 500, state: { hp: 5 } });
  });

  test('pruneOldInstructions keeps active rows and newest review per guild, and pruneOldSpend removes old spend', () => {
    let t = 100;
    const db = openDb(':memory:', () => t);
    const oldDone = db.enqueueInstruction('g1', 'alice', 'old done');
    db.startInstruction(oldDone);
    db.finishInstruction(oldDone, 'done', 'ok', 0.1);
    const oldStopped = db.enqueueInstruction('g1', 'bob', 'old stopped');
    db.cancelWaiting(oldStopped);
    const oldReview1 = db.enqueueInstruction('g1', 'review', 'r1', 'review');
    db.startInstruction(oldReview1);
    db.finishInstruction(oldReview1, 'done', 'r1', 0.1);
    t = 200;
    const oldReview2 = db.enqueueInstruction('g1', 'review', 'r2', 'review');
    db.startInstruction(oldReview2);
    db.finishInstruction(oldReview2, 'done', 'r2', 0.1);
    const oldWaiting = db.enqueueInstruction('g1', 'alice', 'still waiting');
    t = 500;
    const recentDone = db.enqueueInstruction('g1', 'alice', 'recent');
    db.startInstruction(recentDone);
    db.finishInstruction(recentDone, 'done', 'ok', 0.1);

    expect(db.pruneOldInstructions(300)).toBe(3); // oldDone, oldStopped, oldReview1
    expect(db.getInstruction(oldDone)).toBeNull();
    expect(db.getInstruction(oldStopped)).toBeNull();
    expect(db.getInstruction(oldReview1)).toBeNull();
    expect(db.getInstruction(oldReview2)).not.toBeNull();
    expect(db.lastWakeAt('g1', 'review')).toBe(200);
    expect(db.getInstruction(oldWaiting)).not.toBeNull();
    expect(db.getInstruction(recentDone)).not.toBeNull();

    const row = { guild: 'g1', instructionId: null, model: 'm', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, usd: 1 };
    db.recordSpend({ ...row, time: 100 });
    db.recordSpend({ ...row, time: 400 });
    expect(db.pruneOldSpend(300)).toBe(1);
    expect(db.spendBetween(0, 1000)).toBe(1);
  });

  test('pins non-instruction wakes ahead of instructions, tracks userId, pause state, guild-scoped timers, and maintenance', () => {
    const d = openDb(tmpFile());
    const a = d.enqueueInstruction('g1', 'alice', 'first', 'instruction', { userId: 'u1' });
    const b = d.enqueueInstruction('g1', 'alice', 'second', 'instruction', { userId: 'u1' });
    const trig = d.enqueueInstruction('g1', 'trigger', 'low hp', 'trigger', { priority: true });
    // Even if a caller passes an order trying to move instruction above trigger, trigger stays pinned first.
    d.setWaitingOrder('g1', [a, trig, b]);
    expect(d.waitingOrder('g1')).toEqual([trig, a, b]);
    expect(d.countWaitingByUser('g1', 'u1')).toBe(2);
    expect(d.getInstruction(a)?.userId).toBe('u1');

    expect(d.isPaused('g1')).toBe(false);
    d.setPaused('g1', true);
    expect(d.isPaused('g1')).toBe(true);
    expect(d.isPaused('g2')).toBe(false);
    d.setPaused('g1', false);
    expect(d.isPaused('g1')).toBe(false);

    const t1 = d.addTimer('g1', 500, 't1');
    const t2 = d.addTimer('g2', 500, 't2');
    expect(d.deleteTimerForGuild('g1', t2)).toBe(false);
    expect(d.deleteTimerForGuild('g1', t1)).toBe(true);

    expect(() => d.maintenance()).not.toThrow();
    d.close();
  });

  test('A-08: goal persistence, queue_votes + prune, script_stats, and trigger_urgent priority ordering', () => {
    let t = 1_000;
    const d = openDb(tmpFile(), () => t);

    // Goal persistence on guild_state.
    expect(d.getGoal('g1')).toBeNull();
    d.setGoal('g1', 'Reach 40 Mining');
    expect(d.getGoal('g1')).toBe('Reach 40 Mining');
    expect(d.isPaused('g1')).toBe(false);
    d.setPaused('g1', true);
    expect(d.getGoal('g1')).toBe('Reach 40 Mining');
    d.setGoal('g1', null);
    expect(d.getGoal('g1')).toBeNull();

    // trigger_urgent beats trigger/timer/review which beat instruction.
    const instr = d.enqueueInstruction('g1', 'alice', 'mine ore', 'instruction');
    const timer = d.enqueueInstruction('g1', 'timer', 'check ore', 'timer');
    const trig = d.enqueueInstruction('g1', 'trigger', 'low hp', 'trigger');
    const urgent = d.enqueueInstruction('g1', 'trigger', 'death!', 'trigger_urgent');
    expect(d.nextWaiting('g1')!.id).toBe(urgent);
    expect(d.waitingOrder('g1')).toEqual([urgent, timer, trig, instr]);
    d.setWaitingOrder('g1', [instr, trig, urgent, timer]);
    expect(d.waitingOrder('g1')).toEqual([urgent, trig, timer, instr]);

    // Queue votes CRUD + pruned when old instructions are deleted.
    expect(d.addQueueVote(instr, 'u1')).toBe(true);
    expect(d.addQueueVote(instr, 'u1')).toBe(false);
    expect(d.addQueueVote(instr, 'u2')).toBe(true);
    expect(d.countQueueVotes(instr)).toBe(2);
    expect(d.getQueueVotes(instr)).toEqual(['u1', 'u2']);
    expect(d.removeQueueVote(instr, 'u1')).toBe(true);
    expect(d.countQueueVotes(instr)).toBe(1);
    d.startInstruction(instr);
    d.finishInstruction(instr, 'done', 'ok', 0.05);
    t = 5_000;
    expect(d.pruneOldInstructions(2_000)).toBe(1);
    expect(d.countQueueVotes(instr)).toBe(0);

    // Script stats upsert, ordering, reset, and delete.
    d.recordScriptRun('g1', 'mine-and-bank', { ok: true, durationMs: 12_000, xpGained: 500, at: 2_000 });
    d.recordScriptRun('g1', 'mine-and-bank', { ok: false, durationMs: 3_000, xpGained: 0, at: 3_000 });
    d.recordScriptRun('g1', 'chop-and-bank', { ok: true, durationMs: 5_000, xpGained: 200, at: 4_000 });
    expect(d.listScriptStats('g1')).toEqual([
      { guild: 'g1', name: 'mine-and-bank', runs: 2, successes: 1, totalMs: 15_000, totalXp: 500, lastRunAt: 3_000 },
      { guild: 'g1', name: 'chop-and-bank', runs: 1, successes: 1, totalMs: 5_000, totalXp: 200, lastRunAt: 4_000 },
    ]);
    expect(d.resetScriptStats('g1', 'mine-and-bank')).toBe(true);
    expect(d.resetScriptStats('g1', 'missing')).toBe(false);
    expect(d.listScriptStats('g1')).toEqual([
      { guild: 'g1', name: 'chop-and-bank', runs: 1, successes: 1, totalMs: 5_000, totalXp: 200, lastRunAt: 4_000 },
      { guild: 'g1', name: 'mine-and-bank', runs: 0, successes: 0, totalMs: 0, totalXp: 0, lastRunAt: null },
    ]);
    expect(d.deleteScriptStats('g1', 'mine-and-bank')).toBe(true);
    expect(d.deleteScriptStats('g1', 'mine-and-bank')).toBe(false);
    expect(d.listScriptStats('g1').map(s => s.name)).toEqual(['chop-and-bank']);

    expect(() => d.maintenance()).not.toThrow();
    d.close();
  });

  test('story credits levels, quests and requests to players, and forgetPlayer takes a name out', () => {
    let t = 1_000;
    const d = openDb(tmpFile(), () => t);
    expect(d.story('g1')).toEqual({ since: null, feats: [], party: [], players: 0 });
    const robin = { user: 'RobinOld', userId: 'u1' };
    d.addFeat('g1', { kind: 'level', name: 'Mining', value: 12, gain: 2 }, robin);
    d.addFeat('g2', { kind: 'level', name: 'Mining', value: 90, gain: 9 }, { user: 'Other', userId: 'u9' });
    t = 2_000;
    d.addFeat('g1', { kind: 'request' }, { ...robin, user: 'Robin' });
    d.addFeat('g1', { kind: 'quest', name: 'Imp Catcher' }, { user: 'Sam', userId: 'u2' });
    // A row without a user ID and a death name nobody.
    d.addFeat('g1', { kind: 'total', value: 100 }, { user: 'legacy', userId: null });
    d.addFeat('g1', { kind: 'death' });
    const story = d.story('g1');
    expect(story.since).toBe(1_000);
    expect(story.players).toBe(2);
    expect(story.party).toEqual([
      { name: 'Robin', levels: 2, quests: 0, requests: 1 },
      { name: 'Sam', levels: 0, quests: 1, requests: 0 },
    ]);
    expect(story.feats.map(f => [f.kind, f.name, f.value, f.by])).toEqual([
      ['death', '', 0, null], ['total', '', 100, null], ['quest', 'Imp Catcher', 0, 'Sam'], ['level', 'Mining', 12, 'RobinOld'],
    ]);
    expect(d.story('g1', { from: 1_500, feats: 1, party: 1 })).toMatchObject({ players: 2, party: [{ name: 'Sam' }], feats: [{ kind: 'death' }] });
    // Another player with the same display name gets no feat of Robin and removes none.
    d.addFeat('g1', { kind: 'request' }, { user: 'Robin', userId: 'u3' });
    expect(d.story('g1').party.filter(p => p.name === 'Robin').map(p => [p.levels, p.requests])).toEqual([[2, 1], [0, 1]]);
    expect(d.forgetPlayer('g1', 'u3')).toBe(1);
    expect(d.story('g1').party[0]).toEqual({ name: 'Robin', levels: 2, quests: 0, requests: 1 });
    expect(d.forgetPlayer('g1', 'u1')).toBe(2);
    expect(d.story('g1').party.map(p => p.name)).toEqual(['Sam']);
    expect(d.story('g1').feats.at(-1)).toMatchObject({ name: 'Mining', by: null });
    expect(d.story('g2').players).toBe(1);
    d.close();
  });

  test('the feats migration rebuilds the story from the rows that retention left', () => {
    const file = tmpFile();
    let t = 0;
    const old = openDb(file, () => t);
    const run = (user: string, userId: string | null, wake: 'instruction' | 'timer', from: number, to: number, outcome?: string) => {
      t = from;
      const id = old.enqueueInstruction('g1', user, 'x', wake, { userId });
      old.startInstruction(id);
      return { id, end: () => { t = to; old.finishInstruction(id, 'done', 'ok', 0); if (outcome) old.saveRequestOutcome(id, id, outcome); } };
    };
    const a = run('Robin', 'u1', 'instruction', 1_000, 5_000, 'done');
    t = 2_000; old.addEvent('g1', 'level_up', 'x', { kind: 'level_up', skill: 'Mining', from: 10, level: 12 });
    t = 2_500; old.addEvent('g1', 'death', 'x', { kind: 'death' });
    t = 3_000; old.addEvent('g1', 'quest', 'x', { kind: 'quest' });
    old.recordQuest('g1', 'Imp Catcher', a.id);
    a.end();
    const b = run('timer', null, 'timer', 6_000, 7_000);
    t = 6_500; old.addEvent('g1', 'level_up', 'x', { kind: 'level_up', skill: 'Fishing', from: 4, level: 5 });
    b.end();
    t = 7_500; old.addEvent('g1', 'total_level', 'x', { kind: 'total_level', total: 100 });
    old.raw.query('INSERT INTO events (guild, type, text, data, time) VALUES (?, ?, ?, ?, ?)').run('g1', 'level_up', 'x', '{broken', 7_600);
    // The game announced no quest near this record: a player only confirmed an older one.
    const c = run('Sam', 'u2', 'instruction', 9_000_000, 9_001_000, 'reply');
    old.recordQuest('g1', 'Sheep Shearer', c.id);
    c.end();
    // Rows from before the user_id column: a display name without a known ID names nobody.
    old.setMessageId(run('Robin', null, 'instruction', 100, 200).id, 'm1');
    old.setMessageId(run('Alex', null, 'instruction', 300, 400).id, 'm2');
    run('operator', null, 'instruction', 500, 600);
    old.raw.exec("UPDATE instructions SET status = 'done', ended_at = started_at + 100 WHERE status = 'running'");
    old.raw.exec('DROP TABLE feats; PRAGMA user_version = 13;');
    old.close();

    const d = openDb(file);
    expect(d.schemaVersion()).toBe(SCHEMA_VERSION);
    const story = d.story('g1');
    expect(story.party).toEqual([{ name: 'Robin', levels: 2, quests: 1, requests: 2 }]);
    expect(d.raw.query("SELECT COUNT(*) AS n FROM feats WHERE user = 'Alex' OR (user IS NOT NULL AND user_id IS NULL)").get()).toEqual({ n: 0 });
    expect(story.feats.map(f => [f.kind, f.name, f.value, f.by, f.at])).toEqual([
      ['quest', 'Sheep Shearer', 0, null, 9_000_000], ['total', '', 100, null, 7_500], ['level', 'Fishing', 5, null, 6_500],
      ['quest', 'Imp Catcher', 0, 'Robin', 3_000], ['death', '', 0, null, 2_500], ['level', 'Mining', 12, 'Robin', 2_000],
    ]);
    d.close();
  });

  test('maintenance prunes >24h item_gain only', () => {
    const H = 3_600_000;
    let t = 100 * H;
    const d = openDb(tmpFile(), () => t);

    // Events: item_gain >24h should be pruned by maintenance(), while <24h item_gain and >24h non-item_gain stay.
    t = 100 * H;
    d.addEvent('g1', 'item_gain', 'old loot');
    d.addEvent('g1', 'level_up', 'old level');
    t = 120 * H;
    d.addEvent('g1', 'item_gain', 'recent loot');
    t = 130 * H; // old events are 30h old (>24h), recent loot is 10h old (<24h).
    d.maintenance();
    expect(d.recentEvents(10, 'g1').map(e => e.text)).toEqual(['recent loot', 'old level']);
    d.close();
  });

  test('a pruned instruction leaves no copy of its text, requester or summary in the database file', () => {
    const DAY = 24 * 3_600_000;
    let t = 1_000 * DAY;
    const file = tmpFile();
    const d = openDb(file, () => t);
    const secureDelete = (d.raw.query('PRAGMA secure_delete').get() as { secure_delete: number }).secure_delete;
    const finished = d.enqueueInstruction('g1', 'BobDisplayName', 'MARKER_FINISHED_TEXT mine iron, my email is x@y', 'instruction', { userId: '333333333333333333' });
    d.startInstruction(finished);
    d.finishInstruction(finished, 'done', 'MARKER_SUMMARY mined 28 iron ore', 0.1);
    // Later instructions share the pages of the pruned row, so those pages stay in use.
    for (let i = 0; i < 30; i++) {
      t += DAY;
      const id = d.enqueueInstruction('g1', 'carol', `filler ${i}`);
      d.startInstruction(id);
      d.finishInstruction(id, 'done', `filler summary ${i}`, 0.01);
    }
    t += 90 * DAY;
    expect(d.pruneOldInstructions(t - 90 * DAY)).toBeGreaterThanOrEqual(1);
    expect(d.getInstruction(finished)).toBeNull();
    d.maintenance();
    d.close();
    const bytes = readFileSync(file).toString('latin1') + (existsSync(`${file}-wal`) ? readFileSync(`${file}-wal`).toString('latin1') : '');
    for (const marker of ['MARKER_FINISHED_TEXT', 'MARKER_SUMMARY', 'BobDisplayName', '333333333333333333']) {
      expect({ marker, inFile: bytes.includes(marker) }).toEqual({ marker, inFile: false });
    }
    expect(secureDelete).toBe(1);
  });

  test('a pruned instruction with a long text and summary leaves no copy in a database created without auto_vacuum', () => {
    const DAY = 24 * 3_600_000;
    let t = 1_000 * DAY;
    const file = tmpFile();
    // A bot.sqlite from a build before auto_vacuum: a table already exists, so openDb cannot switch
    // auto_vacuum on, and freed pages go to the freelist instead of being truncated.
    const legacy = new Database(file, { create: true });
    legacy.exec('CREATE TABLE legacy_placeholder (x INTEGER);');
    legacy.close();
    const d = openDb(file, () => t);
    // Over 4 KB each in UTF-8, so the text and summary need overflow pages.
    const longText = `MARKER_LONG_TEXT ${'é'.repeat(3_000)}`;
    const longSummary = `MARKER_LONG_SUMMARY ${'s'.repeat(5_000)}`;
    const finished = d.enqueueInstruction('g1', 'BobDisplayName', longText, 'instruction', { userId: '333333333333333333' });
    d.startInstruction(finished);
    d.finishInstruction(finished, 'done', longSummary, 0.1);
    for (let i = 0; i < 30; i++) {
      t += DAY;
      const id = d.enqueueInstruction('g1', 'carol', `filler ${i}`);
      d.startInstruction(id);
      d.finishInstruction(id, 'done', `filler summary ${i}`, 0.01);
    }
    t += 90 * DAY;
    expect(d.pruneOldInstructions(t - 90 * DAY)).toBeGreaterThanOrEqual(1);
    d.maintenance();
    const autoVacuum = (d.raw.query('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum;
    const freelist = (d.raw.query('PRAGMA freelist_count').get() as { freelist_count: number }).freelist_count;
    d.close();
    expect({ autoVacuum, freedPagesKept: freelist > 0 }).toEqual({ autoVacuum: 0, freedPagesKept: true });
    const bytes = readFileSync(file).toString('latin1') + (existsSync(`${file}-wal`) ? readFileSync(`${file}-wal`).toString('latin1') : '');
    for (const marker of ['MARKER_LONG_TEXT', 'MARKER_LONG_SUMMARY', 's'.repeat(64), 'BobDisplayName', '333333333333333333']) {
      expect({ marker, inFile: bytes.includes(marker) }).toEqual({ marker, inFile: false });
    }
  });

  test('F-018: chmodDbFiles hardens db, wal, and shm files to 0o600 on POSIX and ignores ENOENT', () => {
    const calls: { path: string; mode: number }[] = [];
    chmodDbFiles('/tmp/test.sqlite', {
      platform: 'linux',
      chmod(path, mode) {
        if (path.endsWith('-wal')) {
          throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        }
        calls.push({ path, mode });
      },
    });
    expect(calls).toEqual([
      { path: '/tmp/test.sqlite', mode: 0o600 },
      { path: '/tmp/test.sqlite-shm', mode: 0o600 },
    ]);

    const skipped: string[] = [];
    chmodDbFiles(':memory:', { platform: 'linux', chmod: p => { skipped.push(p); } });
    chmodDbFiles('/tmp/test.sqlite', { platform: 'win32', chmod: p => { skipped.push(p); } });
    expect(skipped).toEqual([]);

    const file = tmpFile();
    const d = openDb(file);
    d.enqueueInstruction('g1', 'alice', 'ping');
    d.maintenance();
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    d.close();
  });
});

describe('orchestrator db: data of a guild that is no longer configured', () => {
  const DAY = 24 * 3_600_000;
  const rowsOf = (d: ReturnType<typeof openDb>, guild: string) => {
    const count = (sql: string) => (d.raw.query(sql).get(guild) as { n: number }).n;
    return {
      instructions: count('SELECT COUNT(*) AS n FROM instructions WHERE guild = ?'),
      queueVotes: count('SELECT COUNT(*) AS n FROM queue_votes WHERE instruction_id IN (SELECT id FROM instructions WHERE guild = ?)'),
      timers: count('SELECT COUNT(*) AS n FROM timers WHERE guild = ?'),
      guildState: count('SELECT COUNT(*) AS n FROM guild_state WHERE guild = ?'),
      seen: count('SELECT COUNT(*) AS n FROM seen WHERE guild = ?'),
      scriptStats: count('SELECT COUNT(*) AS n FROM script_stats WHERE guild = ?'),
    };
  };
  const seedGuild = (d: ReturnType<typeof openDb>, guild: string) => {
    const waiting = d.enqueueInstruction(guild, 'AliceDisplayName', 'MARKER_WAITING_TEXT please mine iron', 'instruction', { userId: '111111111111111111' });
    d.setMessageId(waiting, '999999999999999999');
    d.addQueueVote(waiting, '222222222222222222');
    const review = d.enqueueInstruction(guild, 'review', 'tidy notes', 'review');
    d.startInstruction(review);
    d.finishInstruction(review, 'done', 'notes tidied', 0.01);
    d.setGoal(guild, 'MARKER_GOAL get 99 mining for Alice');
    d.setPaused(guild, true);
    d.addTimer(guild, 10_000 * DAY, 'MARKER_TIMER check the furnace');
    d.setSeen(guild, 'bank', { items: [1] });
    d.recordScriptRun(guild, 'mine-and-bank', { ok: true, durationMs: 1_000 });
    return waiting;
  };

  test('a guild left out of the configuration has its queue stopped at once and all its rows deleted after the retention period', () => {
    let t = 1_000 * DAY;
    const d = openDb(tmpFile(), () => t);
    const orphanWaiting = seedGuild(d, 'oldguild');
    const keptWaiting = seedGuild(d, 'g1');
    const detachedWaiting = seedGuild(d, 'g2');
    const configured = ['g1', 'g2'];

    d.pruneOrphanGuilds(configured, t - 90 * DAY);
    expect(d.getInstruction(orphanWaiting)?.status).toBe('stopped');
    expect(d.getInstruction(orphanWaiting)?.endedAt).toBe(t);
    expect(d.listQueue('oldguild')).toEqual([]);

    // A day short of the retention period nothing more is deleted.
    t += 89 * DAY;
    d.pruneOrphanGuilds(configured, t - 90 * DAY);
    d.pruneOldInstructions(t - 90 * DAY);
    expect(rowsOf(d, 'oldguild')).toEqual({ instructions: 2, queueVotes: 1, timers: 1, guildState: 1, seen: 1, scriptStats: 1 });

    t += 2 * DAY;
    d.pruneOrphanGuilds(configured, t - 90 * DAY);
    d.pruneOldInstructions(t - 90 * DAY);
    expect(rowsOf(d, 'oldguild')).toEqual({ instructions: 0, queueVotes: 0, timers: 0, guildState: 0, seen: 0, scriptStats: 0 });

    // The configured guilds, a detached one included, keep their waiting rows and the rest.
    for (const [guild, id] of [['g1', keptWaiting], ['g2', detachedWaiting]] as const) {
      expect(d.getInstruction(id)?.status).toBe('waiting');
      expect(d.getQueueVotes(id)).toEqual(['222222222222222222']);
      expect(d.getGoal(guild)).toBe('MARKER_GOAL get 99 mining for Alice');
      expect(d.isPaused(guild)).toBe(true);
      expect(rowsOf(d, guild)).toEqual({ instructions: 2, queueVotes: 1, timers: 1, guildState: 1, seen: 1, scriptStats: 1 });
    }
    d.close();
  });

  test('a guild that is configured again within the retention period keeps its goal, pause, timers and script stats', () => {
    let t = 1_000 * DAY;
    const d = openDb(tmpFile(), () => t);
    const waiting = seedGuild(d, 'g2');
    seedGuild(d, 'g1');
    d.pruneOrphanGuilds(['g1'], t - 90 * DAY);
    t += 60 * DAY;
    d.pruneOrphanGuilds(['g1', 'g2'], t - 90 * DAY);
    t += 60 * DAY;
    d.pruneOrphanGuilds(['g1', 'g2'], t - 90 * DAY);
    expect(d.getGoal('g2')).toBe('MARKER_GOAL get 99 mining for Alice');
    expect(d.isPaused('g2')).toBe(true);
    expect(d.listTimers('g2')).toHaveLength(1);
    expect(d.listScriptStats('g2')).toHaveLength(1);
    expect(d.getSeen('g2', 'bank')).not.toBeNull();
    // Its queue was stopped while it was left out.
    expect(d.getInstruction(waiting)?.status).toBe('stopped');
    d.close();
  });

  test('an empty configured set deletes nothing', () => {
    const t = 1_000 * DAY;
    const d = openDb(tmpFile(), () => t);
    const waiting = seedGuild(d, 'g1');
    d.pruneOrphanGuilds([], t + 1);
    expect(d.getInstruction(waiting)?.status).toBe('waiting');
    expect(rowsOf(d, 'g1')).toEqual({ instructions: 2, queueVotes: 1, timers: 1, guildState: 1, seen: 1, scriptStats: 1 });
    d.close();
  });
});

describe('structured goals and autopilot rows', () => {
  test('schema version 11 adds guild_state.goal_spec to an older file and keeps the goal text', () => {
    const file = tmpFile();
    const old = openDb(file);
    old.setGoal('g1', 'chop trees');
    old.raw.exec('ALTER TABLE guild_state DROP COLUMN goal_spec; PRAGMA user_version = 10;');
    old.close();
    const d = openDb(file);
    expect(d.schemaVersion()).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(11);
    expect(d.getGoal('g1')).toBe('chop trees');
    expect(d.getGoalSpec('g1')).toBeNull();
    d.close();
  });

  test('stores, replaces and clears the goal spec per guild without touching the goal text or pause', () => {
    const d = openDb(':memory:');
    expect(d.getGoalSpec('g1')).toBeNull();
    d.setPaused('g1', true);
    d.setGoal('g1', '500 sharks');
    d.setGoalSpec('g1', { metric: 'item_count', key: 'Shark', target: 500 });
    d.setGoalSpec('g2', { metric: 'coins', key: 'Coins', target: 9 });
    expect(d.getGoalSpec('g1')).toEqual({ metric: 'item_count', key: 'Shark', target: 500 });
    expect(d.getGoal('g1')).toBe('500 sharks');
    expect(d.isPaused('g1')).toBe(true);
    d.setGoalSpec('g1', null);
    expect(d.getGoalSpec('g1')).toBeNull();
    expect(d.getGoalSpec('g2')).toEqual({ metric: 'coins', key: 'Coins', target: 9 });
    d.close();
  });

  test('an autopilot row runs after waiting instructions and other wakes', () => {
    const d = openDb(':memory:');
    const auto = d.enqueueInstruction('g1', 'autopilot', 'run', 'autopilot');
    const inst = d.enqueueInstruction('g1', 'alice', 'chop', 'instruction');
    const timer = d.enqueueInstruction('g1', 'timer', 'check', 'timer');
    expect(d.waitingOrder('g1')).toEqual([timer, inst, auto]);
    expect(d.nextWaiting('g1')!.id).toBe(timer);
    expect(d.hasActiveWake('g1', 'autopilot')).toBe(true);
    expect(d.hasActiveWake('g2', 'autopilot')).toBe(false);
    expect(d.cancelWaitingWakes('g1', 'autopilot', 'Autopilot stopped.')).toBe(1);
    expect(d.getInstruction(auto)).toMatchObject({ status: 'stopped', summary: 'Autopilot stopped.' });
    expect(d.hasActiveWake('g1', 'autopilot')).toBe(false);
    d.close();
  });

  test('hasActiveWake reads only active rows, not every finished autopilot run', () => {
    const d = openDb(':memory:');
    const q = d.raw.query("INSERT INTO instructions (guild, user, text, wake, status, created_at, ended_at) VALUES ('g1', 'u', 'run', 'autopilot', 'done', ?, ?)");
    d.raw.transaction(() => { for (let i = 0; i < 500; i++) q.run(i, i + 1); })();
    const running = d.enqueueInstruction('g1', 'alice', 'chop', 'instruction');
    expect(d.hasActiveWake('g1', 'autopilot')).toBe(false);
    expect(d.hasActiveWake('g1', 'instruction')).toBe(true);
    expect(d.cancelWaitingWakes('g1', 'instruction', 'stopped')).toBe(1);
    expect(d.getInstruction(running)!.status).toBe('stopped');
    const plan = d.raw.query(`EXPLAIN QUERY PLAN ${ACTIVE_WAKE_SQL}`)
      .all('g1', 'autopilot') as { detail: string }[];
    expect(plan.map(r => r.detail).join('\n')).toContain('USING INDEX instructions_queue (guild=? AND status=?)');
    d.close();
  });

  test('lastFinishedInstruction gives the newest ended player instruction of the guild', () => {
    let t = 1_000;
    const d = openDb(':memory:', () => t);
    expect(d.lastFinishedInstruction('g1')).toBeNull();
    const a = d.enqueueInstruction('g1', 'alice', 'fish 500 sharks');
    const b = d.enqueueInstruction('g1', 'bob', 'chop');
    const w = d.enqueueInstruction('g1', 'timer', 'check', 'timer');
    d.startInstruction(a); t = 2_000; d.finishInstruction(a, 'done', 'Caught 20 sharks.', 0);
    d.startInstruction(w); t = 3_000; d.finishInstruction(w, 'done', 'Checked.', 0);
    d.startInstruction(b);
    expect(d.lastFinishedInstruction('g1')).toMatchObject({ id: a, text: 'fish 500 sharks', summary: 'Caught 20 sharks.' });
    t = 4_000; d.finishInstruction(b, 'stopped', 'Stopped by a user.', 0);
    expect(d.lastFinishedInstruction('g1')?.id).toBe(b);
    expect(d.lastFinishedInstruction('g2')).toBeNull();
    d.close();
  });

  test('a continuation row waits behind player instructions and runs before an autopilot run', () => {
    const d = openDb(':memory:');
    const auto = d.enqueueInstruction('g1', 'autopilot', 'run', 'autopilot');
    const cont = d.enqueueInstruction('g1', 'alice', 'Continue request #1', 'continue');
    const inst = d.enqueueInstruction('g1', 'bob', 'chop', 'instruction');
    const timer = d.enqueueInstruction('g1', 'timer', 'check', 'timer');
    expect(d.waitingOrder('g1')).toEqual([timer, inst, cont, auto]);
    expect(d.listQueue('g1').map(r => r.id)).toEqual([timer, inst, cont, auto]);
    // A new order of the player rows keeps the continuation behind them.
    d.setWaitingOrder('g1', [cont, inst]);
    expect(d.waitingOrder('g1')).toEqual([timer, inst, cont, auto]);
    d.close();
  });

  test('lastFinishedInstruction also gives a continuation of a player request', () => {
    let t = 1_000;
    const d = openDb(':memory:', () => t);
    const a = d.enqueueInstruction('g1', 'alice', 'do 5 quests');
    d.startInstruction(a); t = 2_000; d.finishInstruction(a, 'done', 'Quest 1 done.', 0);
    const c = d.enqueueInstruction('g1', 'alice', 'Continue request', 'continue');
    d.startInstruction(c); t = 3_000; d.finishInstruction(c, 'done', 'Quest 2 done.', 0);
    expect(d.lastFinishedInstruction('g1')).toMatchObject({ id: c, summary: 'Quest 2 done.' });
    d.close();
  });

  test('requestSpend adds the spend of a player instruction and of its continuations only', () => {
    const d = openDb(':memory:');
    // The spend table counts, not instructions.usd: each model call has a spend row of its instruction.
    const spend = (guild: string, id: number, usd: number) => d.recordSpend({
      guild, instructionId: id, model: 'm', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, usd,
    });
    const run = (id: number, usd: number) => {
      const row = d.getInstruction(id)!;
      d.startInstruction(id); spend(row.guild, id, usd); d.finishInstruction(id, 'done', 's', usd);
    };
    const root = d.enqueueInstruction('g1', 'alice', 'do 5 quests');
    // A restart cut the first run: its spend counts, though the row stores the usd of the second run only.
    d.startInstruction(root); spend('g1', root, 1); d.requeueAfterShutdown(root);
    run(root, 0.25);
    // Ids whose prefix is the root id, another guild, and LIKE wildcards in the text must not count.
    const other = d.enqueueInstruction('g1', 'bob', 'chop');
    run(other, 5);
    run(d.enqueueInstruction('g1', 'alice', `Continue request #${root} (step 1 of 6): do 5 quests\nLast step: a`, 'continue'), 0.5);
    run(d.enqueueInstruction('g1', 'alice', `Continue request #${root}0 (step 1 of 6): x\nLast step: a`, 'continue'), 7);
    run(d.enqueueInstruction('g1', 'alice', 'Continue request #% (step 1 of 6): x\nLast step: a', 'continue'), 9);
    run(d.enqueueInstruction('g2', 'alice', `Continue request #${root} (step 1 of 6): x\nLast step: a`, 'continue'), 11);
    run(d.enqueueInstruction('g1', 'timer', `Continue request #${root} (step 1 of 6): x\nLast step: a`, 'timer'), 13);
    // A running continuation counts with the model calls it made so far.
    const running = d.enqueueInstruction('g1', 'alice', `Continue request #${root} (step 2 of 6): do 5 quests\nLast step: b`, 'continue');
    d.startInstruction(running); spend('g1', running, 0.125);
    // Spend with no instruction (the message sort) does not count.
    d.recordSpend({ guild: 'g1', instructionId: null, model: 'm', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, usd: 100 });
    expect(d.requestSpend('g1', root)).toBeCloseTo(1.875, 9);
    expect(d.requestSpend('g2', root)).toBeCloseTo(11, 9);
    expect(d.requestSpend('g1', 9_999)).toBe(0);
    d.close();
  });

  test('countEventsSince counts the events of one type and guild at or after a time', () => {
    let t = 1_000;
    const d = openDb(':memory:', () => t);
    d.addEvent('g1', 'quest', 'Quest complete!');
    t = 2_000;
    d.addEvent('g1', 'quest', 'Quest complete!');
    d.addEvent('g1', 'death', 'Died.');
    d.addEvent('g2', 'quest', 'Quest complete!');
    t = 3_000;
    d.addEvent('g1', 'quest', 'Quest complete!');
    expect(d.countEventsSince('g1', 'quest', 0)).toBe(3);
    expect(d.countEventsSince('g1', 'quest', 2_000)).toBe(2);
    expect(d.countEventsSince('g1', 'quest', 3_001)).toBe(0);
    expect(d.countEventsSince('g2', 'quest', 0)).toBe(1);
    expect(d.countEventsSince('g1', 'death', 0)).toBe(1);
    d.close();
  });
});

describe('the item ledger and the finished quests', () => {
  const DAY = 86_400_000;

  test('a file at the previous schema gets both tables, and the migration runs again without harm', () => {
    const file = tmpFile();
    const old = openDb(file);
    old.raw.exec(`DROP TABLE item_ledger; DROP TABLE finished_quests; PRAGMA user_version = 11;`);
    old.close();
    const d = openDb(file);
    expect(d.schemaVersion()).toBe(SCHEMA_VERSION);
    d.addItemGains('g1', [{ name: 'Raw shark', count: 1 }], { x: 2837, z: 3431, plane: 0 }, 'shark-catherby');
    expect(d.itemLedger('g1', 'raw shark')).toHaveLength(1);
    expect(d.recordQuest('g1', 'Imp Catcher', 7).added).toBe(true);
    // The step creates only what is missing, so a reordered merge can run it on a file that has the tables.
    d.raw.exec(`PRAGMA user_version = 11;`);
    d.close();
    const again = openDb(file);
    expect(again.itemLedger('g1', 'raw shark')).toHaveLength(1);
    expect(again.finishedQuests('g1')).toHaveLength(1);
    again.close();
  });

  test('gains add up per item, 8x8 region, plane and source, and count each gain event as one run', () => {
    let t = 1_000 * DAY;
    const d = openDb(':memory:', () => t);
    d.addItemGains('g1', [{ name: 'Raw shark', count: 2 }, { name: 'Raw tuna', count: 1 }], { x: 2837, z: 3431, plane: 0 }, 'shark-catherby');
    t += 60_000;
    // The same 8x8 region (2832..2839, 3424..3431): one row.
    d.addItemGains('g1', [{ name: 'Raw shark', count: 3 }], { x: 2833, z: 3425, plane: 0 }, 'shark-catherby');
    // Another region, another plane, another guild, and entries that are no gain.
    d.addItemGains('g1', [{ name: 'Raw shark', count: 1 }], { x: 2840, z: 3431, plane: 0 }, 'instruction');
    d.addItemGains('g1', [{ name: 'Raw shark', count: 1 }], { x: 2837, z: 3431, plane: 1 }, 'shark-catherby');
    d.addItemGains('g2', [{ name: 'Raw shark', count: 9 }], { x: 2837, z: 3431, plane: 0 }, 'manual');
    d.addItemGains('g1', [{ name: 'Raw shark', count: 0 }, { name: '', count: 4 }, { name: 'Raw shark', count: Number.NaN }], { x: 2837, z: 3431, plane: 0 }, 'manual');

    const rows = d.itemLedger('g1', 'Raw shark');
    expect(rows[0]).toEqual({
      item: 'Raw shark', regionX: 354, regionZ: 428, plane: 0, source: 'shark-catherby',
      total: 5, runs: 2, firstAt: 1_000 * DAY, lastAt: 1_000 * DAY + 60_000,
    });
    expect(rows.map(r => [r.regionX, r.plane, r.source, r.total])).toEqual([
      [354, 0, 'shark-catherby', 5], [355, 0, 'instruction', 1], [354, 1, 'shark-catherby', 1],
    ]);
    expect(d.itemLedger('g2', 'raw shark').map(r => r.total)).toEqual([9]);
    d.close();
  });

  test('a lookup matches part of the name and a plural, and puts the exact name first', () => {
    const d = openDb(':memory:');
    d.addItemGains('g1', [{ name: 'Raw shark', count: 50 }], { x: 2837, z: 3431, plane: 0 }, 'shark-catherby');
    d.addItemGains('g1', [{ name: 'Shark', count: 2 }], { x: 2816, z: 3440, plane: 0 }, 'cook-shark');
    expect(d.itemLedger('g1', 'shark').map(r => r.item)).toEqual(['Shark', 'Raw shark']);
    expect(d.itemLedger('g1', 'SHARKS').map(r => r.item)).toEqual(['Shark', 'Raw shark']);
    // LIKE wildcards in the query are plain characters.
    expect(d.itemLedger('g1', '%')).toEqual([]);
    expect(d.itemLedger('g1', '_')).toEqual([]);
    expect(d.itemLedger('g1', 'r_w')).toEqual([]);
    d.addItemGains('g1', [{ name: '100%_wild', count: 1 }], { x: 3200, z: 3200, plane: 0 }, 'manual');
    expect(d.itemLedger('g1', '%_w').map(r => r.item)).toEqual(['100%_wild']);
    expect(d.itemLedger('g1', '  ')).toEqual([]);
    expect(d.itemLedger('g1', 'shark', 1)).toHaveLength(1);
    d.close();
  });

  test('the prune drops ledger rows with no gain since the cut-off and keeps the rest', () => {
    let t = 1_000 * DAY;
    const d = openDb(':memory:', () => t);
    d.addItemGains('g1', [{ name: 'Logs', count: 1 }], { x: 3200, z: 3200, plane: 0 }, 'manual');
    d.addItemGains('g1', [{ name: 'Oak logs', count: 1 }], { x: 3200, z: 3200, plane: 0 }, 'manual');
    t += 80 * DAY;
    d.addItemGains('g1', [{ name: 'Oak logs', count: 1 }], { x: 3200, z: 3200, plane: 0 }, 'manual');
    t += 20 * DAY;
    expect(d.pruneItemLedger(t - 90 * DAY)).toBe(1);
    expect(d.itemLedger('g1', 'logs').map(r => r.item)).toEqual(['Oak logs']);
    d.close();
  });

  test('a finished quest is stored once per guild with its time and instruction, newest first', () => {
    let t = 5_000;
    const d = openDb(':memory:', () => t);
    expect(d.finishedQuests('g1')).toEqual([]);
    expect(d.recordQuest('g1', 'The Restless Ghost', 11)).toEqual({ added: true, at: 5_000 });
    t = 6_000;
    expect(d.recordQuest('g1', 'Imp Catcher', null)).toEqual({ added: true, at: 6_000 });
    t = 7_000;
    // A second record of one quest keeps the first time.
    expect(d.recordQuest('g1', 'the restless ghost', 12)).toEqual({ added: false, at: 5_000 });
    expect(d.finishedQuests('g1')).toEqual([
      { name: 'Imp Catcher', at: 6_000, instructionId: null },
      { name: 'The Restless Ghost', at: 5_000, instructionId: 11 },
    ]);
    expect(d.finishedQuests('g2')).toEqual([]);
    d.close();
  });

  test('a guild has at most 200 finished quests', () => {
    const d = openDb(':memory:');
    for (let i = 0; i < 200; i++) d.recordQuest('g1', `Quest ${i}`, null);
    expect(() => d.recordQuest('g1', 'Quest 200', null)).toThrow('at most 200');
    expect(d.recordQuest('g1', 'Quest 5', null).added).toBe(false);
    d.close();
  });

  test('the purge of a guild that is no longer configured removes its ledger and quest rows', () => {
    let t = 1_000 * DAY;
    const d = openDb(':memory:', () => t);
    for (const g of ['old', 'g1']) {
      d.addItemGains(g, [{ name: 'Logs', count: 1 }], { x: 3200, z: 3200, plane: 0 }, 'manual');
      d.recordQuest(g, 'Imp Catcher', null);
    }
    d.pruneOrphanGuilds(['g1'], t - 90 * DAY);
    t += 91 * DAY;
    expect(d.pruneOrphanGuilds(['g1'], t - 90 * DAY).purged).toEqual(['old']);
    expect(d.itemLedger('old', 'logs')).toEqual([]);
    expect(d.finishedQuests('old')).toEqual([]);
    expect(d.itemLedger('g1', 'logs')).toHaveLength(1);
    expect(d.finishedQuests('g1')).toHaveLength(1);
    d.close();
  });

  test('addItemGains rounds before checking count <= 0', () => {
    const d = openDb(':memory:');
    d.addItemGains('g1', [{ name: 'Logs', count: 0.4 }], { x: 3200, z: 3200, plane: 0 }, 'manual');
    expect(d.itemLedger('g1', 'Logs')).toEqual([]);
    d.addItemGains('g1', [{ name: 'Logs', count: 0.6 }], { x: 3200, z: 3200, plane: 0 }, 'manual');
    expect(d.itemLedger('g1', 'Logs').map(r => r.total)).toEqual([1]);
    d.close();
  });

  test('ensurePerformanceIndexes creates indexes idempotently without bumping SCHEMA_VERSION and plans use them', () => {
    const file = tmpFile();
    const d = openDb(file);
    expect(d.schemaVersion()).toBe(SCHEMA_VERSION);
    const indexes = (d.raw.query("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]).map(r => r.name);
    for (const idx of ['spend_instruction', 'instructions_finished_player', 'events_guild_type_time']) {
      expect(indexes).toContain(idx);
    }

    const captured: { sql: string; params: unknown[] }[] = [];
    const origQuery = d.raw.query.bind(d.raw);
    const spyQuery = ((sql: string) => {
      const stmt = origQuery(sql);
      return {
        get: (...args: unknown[]) => {
          captured.push({ sql, params: args });
          return stmt.get(...(args as Parameters<typeof stmt.get>));
        },
        all: (...args: unknown[]) => {
          captured.push({ sql, params: args });
          return stmt.all(...(args as Parameters<typeof stmt.all>));
        },
        run: (...args: unknown[]) => {
          captured.push({ sql, params: args });
          return stmt.run(...(args as Parameters<typeof stmt.run>));
        },
        finalize: () => stmt.finalize(),
      };
    }) as typeof d.raw.query;

    const planFor = (fn: () => void, match: string): string => {
      captured.length = 0;
      d.raw.query = spyQuery;
      try {
        fn();
      } finally {
        d.raw.query = origQuery;
      }
      const hit = captured.find(c => c.sql.includes(match));
      expect(hit).toBeDefined();
      const stmt = origQuery(`EXPLAIN QUERY PLAN ${hit!.sql}`);
      try {
        const rows = stmt.all(...(hit!.params as never[])) as { detail: string }[];
        return rows.map(r => r.detail).join('\n');
      } finally {
        stmt.finalize();
      }
    };

    expect(planFor(() => d.lastFinishedInstruction('g1'), 'ORDER BY ended_at DESC')).toContain('instructions_finished_player');
    expect(planFor(() => d.countEventsSince('g1', 'quest', 0), 'FROM events WHERE guild = ? AND type = ?')).toContain('events_guild_type_time');
    expect(planFor(() => d.pruneOldSpend(100), 'DELETE FROM spend')).toContain('instructions_queue');
    expect(planFor(() => d.pruneOldInstructions(100), 'DELETE FROM instructions')).toContain('instructions_queue');
    expect(planFor(() => d.hasInstructionFrom('g1', 'u1'), 'user_id = ?')).toContain('instructions_guild_status_user');
    expect(planFor(() => d.newestResult('g1', { target: '111' }), 'root_id IN')).toContain('SEARCH i USING INTEGER PRIMARY KEY');
    expect(planFor(() => d.newestResult('g1', { userId: 'u1' }), "r.outcome <> 'reply'")).toContain('instructions_finished_player');
    const byMessage = planFor(() => d.rowByMessage('g1', '111'), 'receipt_id = ?');
    expect(byMessage).toContain('instructions_message');
    expect(byMessage).toContain('request_receipts');
    expect(byMessage).toContain('SEARCH instructions USING INTEGER PRIMARY KEY');
    const rqPlan = planFor(() => d.requestQuests('g1', 1, 1), "type = 'quest'");
    expect(rqPlan).toMatch(/events_guild_type_time|events_visible_guild_id/);

    d.close();

    // Reopening with all 3 indexes already present succeeds cleanly.
    const d2 = openDb(file);
    expect(d2.schemaVersion()).toBe(SCHEMA_VERSION);
    d2.close();
  });

  test('saveRequestOutcome preserves receipt_id and resumed_by on conflict update', () => {
    const d = openDb(':memory:');
    const id = d.enqueueInstruction('g1', 'alice', 'first');
    const nextId = d.enqueueInstruction('g1', 'alice', 'second');
    d.saveRequestOutcome(id, id, 'incomplete');
    d.linkReceipt(id, 'receipt-123');
    d.markResumed(id, nextId);
    d.saveRequestOutcome(id, id, 'done');
    const row = d.raw.query('SELECT root_id, outcome, receipt_id, resumed_by FROM request_results WHERE instruction_id = ?').get(id) as {
      root_id: number; outcome: string; receipt_id: string | null; resumed_by: number | null;
    };
    expect(row).toEqual({ root_id: id, outcome: 'done', receipt_id: 'receipt-123', resumed_by: nextId });
    d.close();
  });

  test('a result can go further once, for one day, in its own guild', () => {
    let now = 1_000_000_000_000;
    const d = openDb(':memory:', () => now);
    const step = (outcome: string, user = 'u1', guild = 'g1', status: 'done' | 'stopped' = 'done') => {
      const id = d.enqueueInstruction(guild, 'alice', 'work ' + outcome, 'instruction', { userId: user });
      d.raw.query('UPDATE instructions SET status = ?, ended_at = ? WHERE id = ?').run(status, now, id);
      d.saveRequestOutcome(id, id, outcome as never);
      return id;
    };
    const ids = Object.fromEntries(['blocked', 'incomplete', 'unverified', 'unsuccessful', 'failed', 'done', 'reply', 'continuing'].map(o => [o, step(o)]));
    ids.stopped = step('stopped', 'u1', 'g1', 'stopped');
    expect(Object.entries(ids).filter(([, id]) => d.resumeTarget('g1', id)).map(([o]) => o)).toEqual(['blocked', 'incomplete', 'unverified', 'unsuccessful', 'failed', 'stopped']);
    expect(d.resumeTarget('g2', ids.blocked!)).toBeNull();
    // "Continue" with no reply means the last result of the player, and an answer to a question is no result.
    step('reply');
    expect(d.newestResult('g1', { userId: 'u1' })?.id).toBe(ids.stopped!);
    const last = step('done');
    expect(d.newestResult('g1', { userId: 'u1' })?.id).toBe(last);
    expect(d.newestResult('g1', { userId: 'u2' })).toBeNull();
    d.markResumed(ids.blocked!, ids.done!);
    expect(d.resumeTarget('g1', ids.blocked!)).toBeNull();
    now += 86_400_001;
    expect(d.resumeTarget('g1', ids.failed!)).toBeNull();
    d.close();
  });

  test('recordScriptRun rolls back script_stats if script_effects write fails', () => {
    const d = openDb(':memory:');
    d.raw.exec("CREATE TRIGGER fail_effects BEFORE INSERT ON script_effects BEGIN SELECT RAISE(ABORT, 'boom'); END;");
    expect(() => d.recordScriptRun('g1', 'test-script', { ok: true, durationMs: 1_000, effect: 'ok' })).toThrow(/boom/);
    expect(d.listScriptStats('g1')).toEqual([]);
    d.close();
  });
});
