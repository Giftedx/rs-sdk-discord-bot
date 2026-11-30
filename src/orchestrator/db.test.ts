import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chmodDbFiles, openDb, SCHEMA_VERSION } from './db';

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

  test('refuses a file from a newer program', () => {
    const file = tmpFile();
    const raw = new Database(file, { create: true });
    raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    raw.close();
    expect(() => openDb(file)).toThrow(/newer/);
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
    expect(db.getInstruction(a)).toMatchObject({ status: 'waiting', startedAt: null });
    expect(db.recoverAfterRestart()).toBe(0);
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
    expect(db.snapshotsSince<{ skills: Record<string, { xp: number }> }>('g1', 1_000).map(s => [s.time, s.state.skills.Attack!.xp])).toEqual([[1_500, 90], [2_500, 200]]);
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

    // Script stats upsert and ordering.
    d.recordScriptRun('g1', 'mine-and-bank', { ok: true, durationMs: 12_000, xpGained: 500, at: 2_000 });
    d.recordScriptRun('g1', 'mine-and-bank', { ok: false, durationMs: 3_000, xpGained: 0, at: 3_000 });
    d.recordScriptRun('g1', 'chop-and-bank', { ok: true, durationMs: 5_000, xpGained: 200, at: 4_000 });
    expect(d.listScriptStats('g1')).toEqual([
      { guild: 'g1', name: 'mine-and-bank', runs: 2, successes: 1, totalMs: 15_000, totalXp: 500, lastRunAt: 3_000 },
      { guild: 'g1', name: 'chop-and-bank', runs: 1, successes: 1, totalMs: 5_000, totalXp: 200, lastRunAt: 4_000 },
    ]);

    expect(() => d.maintenance()).not.toThrow();
    d.close();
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
