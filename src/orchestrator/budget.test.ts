import { describe, expect, test } from 'bun:test';
import { budgetStatus, createBudget, dailyAllowanceUsd, modelsFor, periodBounds } from './budget';
import { openDb } from './db';
import { costUsd } from '../agent/spend';

const d = (s: string) => new Date(s);
// 100k input + 10k output tokens of Opus 5.5 cost $0.60.
const usage = { input_tokens: 100_000, output_tokens: 10_000 };

describe('budget', () => {
  test('on the first day of the period the allowance is the cap over the days of the period', () => {
    expect(dailyAllowanceUsd(30, d('2026-11-01T12:00:00Z'))).toBeCloseTo(1);
    expect(dailyAllowanceUsd(31, d('2026-12-01T00:00:00Z'))).toBeCloseTo(1);
    expect(dailyAllowanceUsd(28, d('2026-02-01T00:00:00Z'))).toBeCloseTo(1);
  });

  test('unused allowance moves to the next days of the period', () => {
    // Nothing spent on Nov 1..14: the cap is shared over the 16 days left.
    expect(dailyAllowanceUsd(30, d('2026-11-15T12:00:00Z'))).toBeCloseTo(30 / 16);
    // $14 spent before today: $16 over 16 days.
    expect(dailyAllowanceUsd(30, d('2026-11-15T12:00:00Z'), 1, 14)).toBeCloseTo(1);
    // The last day gets all that is left.
    expect(dailyAllowanceUsd(30, d('2026-11-30T23:00:00Z'), 1, 25)).toBeCloseTo(5);
    // Overspent before today: no allowance.
    expect(dailyAllowanceUsd(30, d('2026-11-20T00:00:00Z'), 1, 31)).toBe(0);
    // A reset day: the period Nov 17 .. Dec 17 has 30 days, 13 left on Dec 4.
    expect(dailyAllowanceUsd(30, d('2026-12-04T00:00:00Z'), 17, 4)).toBeCloseTo(2);
  });

  test('a reset day moves the period', () => {
    const p = periodBounds(d('2026-11-10T00:00:00Z'), 15);
    expect(new Date(p.start).toISOString()).toBe('2026-10-15T00:00:00.000Z');
    expect(new Date(p.end).toISOString()).toBe('2026-11-15T00:00:00.000Z');
    expect(p.days).toBe(31);
    const jan = periodBounds(d('2027-01-03T00:00:00Z'), 5);
    expect(new Date(jan.start).toISOString()).toBe('2026-12-05T00:00:00.000Z');
  });

  test('status blocks wakes at the daily allowance and at the monthly cap', () => {
    const at = d('2026-11-15T12:00:00Z');
    // $14.5 before today, $16 left over 16 days: allowance $1.
    expect(budgetStatus({ monthlyCapUsd: 30, periodSpentUsd: 15, todaySpentUsd: 0.5, at }).canWake).toBe(true);
    const day = budgetStatus({ monthlyCapUsd: 30, periodSpentUsd: 15, todaySpentUsd: 1, at });
    expect(day).toMatchObject({ canWake: false, blocked: 'day_allowance' });
    expect(day.dailyAllowanceUsd).toBeCloseTo(1);
    expect(day.reason).toContain('Your own requests still work!');
    const month = budgetStatus({ monthlyCapUsd: 30, periodSpentUsd: 30, todaySpentUsd: 0, at });
    expect(month).toMatchObject({ canWake: false, blocked: 'month_cap', guild: null, globalCapUsd: 30, globalSpentUsd: 30 });
    expect(month.reason).toContain('monthly');
  });

  test('at 80% of the cap the status is routine only', () => {
    const at = d('2026-11-15T12:00:00Z');
    expect(budgetStatus({ monthlyCapUsd: 30, periodSpentUsd: 23.9, todaySpentUsd: 0, at }).routineOnly).toBe(false);
    expect(budgetStatus({ monthlyCapUsd: 30, periodSpentUsd: 24, todaySpentUsd: 0, at }).routineOnly).toBe(true);
    // The global cap also counts: the guild is low, all guilds together are at 80%.
    const g = budgetStatus({ monthlyCapUsd: 15, periodSpentUsd: 1, todaySpentUsd: 0, at, guild: 'a', global: { capUsd: 30, spentUsd: 24 } });
    expect(g).toMatchObject({ routineOnly: true, canWake: true, guild: 'a' });
  });

  test('modelsFor picks the small model and no escalation in routine-only mode', () => {
    const m = { model: 'claude-sonnet-5-5', escalationModel: 'claude-opus-5-5', smallModel: 'claude-haiku-5-5' };
    expect(modelsFor({ routineOnly: false }, m)).toEqual({ model: 'claude-sonnet-5-5', escalationModel: 'claude-opus-5-5' });
    expect(modelsFor({ routineOnly: true }, m)).toEqual({ model: 'claude-haiku-5-5', escalationModel: null });
  });

  test('createBudget records each call in the db and works as a SpendTracker', () => {
    const db = openDb(':memory:');
    let now = d('2026-11-01T12:00:00Z');
    const b = createBudget(db, 30, { now: () => now, context: () => ({ guild: 'g1', instructionId: 7 }) });
    const c = b.add('claude-opus-5-5', usage);
    expect(c).toBeCloseTo(costUsd('claude-opus-5-5', usage));
    expect(b.spentUsd()).toBeCloseTo(c);
    expect(b.overCap()).toBe(false);
    expect(b.status().canWake).toBe(true);
    b.add('claude-opus-5-5', usage);
    expect(b.status()).toMatchObject({ canWake: false, blocked: 'day_allowance' });
    now = d('2026-11-02T00:00:01Z');
    expect(b.status().canWake).toBe(true);
    now = d('2026-12-01T00:00:00Z');
    expect(b.spentUsd()).toBe(0);
    const row = db.raw.query('SELECT guild, instruction_id FROM spend LIMIT 1').get() as { guild: string; instruction_id: number };
    expect(row).toEqual({ guild: 'g1', instruction_id: 7 });
  });

  test('each guild gets an equal share and the global cap still holds', () => {
    const db = openDb(':memory:');
    const now = () => d('2026-11-30T12:00:00Z');
    const a = createBudget(db, 2, { now, guild: 'a', guildCount: 2 });
    const b = createBudget(db, 2, { now, guild: 'b', guildCount: 2 });
    expect(a.capUsd).toBe(1);
    a.add('claude-opus-5-5', usage);
    expect(a.status()).toMatchObject({ guild: 'a', monthlyCapUsd: 1, globalCapUsd: 2, routineOnly: false, canWake: true });
    expect(a.status().periodSpentUsd).toBeCloseTo(0.6);
    expect(b.spentUsd()).toBe(0);
    a.add('claude-opus-5-5', usage);
    expect(a.overCap()).toBe(true);
    expect(a.status()).toMatchObject({ blocked: 'month_cap', routineOnly: true });
    expect(a.status().reason).toContain('This guild used its monthly share');
    expect(a.status().reason).not.toContain('server');
    // Guild b is untouched, but the global spend is $1.20 of $2: 60%.
    expect(b.status()).toMatchObject({ canWake: true, routineOnly: false, globalSpentUsd: expect.closeTo(1.2) });
    // Spend without a guild (for example a channel sort before routing) counts only globally.
    const shared = createBudget(db, 2, { now });
    shared.add('claude-opus-5-5', usage);
    shared.add('claude-opus-5-5', usage);
    expect(b.spentUsd()).toBe(0);
    expect(b.overCap()).toBe(true);
    expect(b.status()).toMatchObject({ blocked: 'month_cap', routineOnly: true });
    expect(b.status().reason).toContain('monthly spend cap');
  });

  test('add() supports overriding instructionId without clearing guild', () => {
    const db = openDb(':memory:');
    const b = createBudget(db, 30, { guild: 'g1', context: () => ({ guild: 'g1', instructionId: 42 }) });
    b.add('claude-haiku-5-5', usage, { instructionId: null });
    const row = db.raw.query('SELECT guild, instruction_id FROM spend LIMIT 1').get() as { guild: string | null; instruction_id: number | null };
    expect(row).toEqual({ guild: 'g1', instruction_id: null });
  });

  test('status() and overCap() read one consistent clock timestamp per call', () => {
    let calls = 0;
    const db = openDb(':memory:');
    const b = createBudget(db, 30, {
      guild: 'g1',
      now: () => new Date(++calls === 1 ? '2026-11-30T23:59:59Z' : '2026-12-01T00:00:00Z'),
    });
    b.status();
    expect(calls).toBe(1);
    b.overCap();
    expect(calls).toBe(2);
  });

  test('add() sanitizes non-finite, negative, nullish, and fractional token counts before recordSpend', () => {
    const db = openDb(':memory:');
    const b = createBudget(db, 30, { guild: 'g1' });
    b.add('claude-haiku-5-5', {
      input_tokens: -5,
      output_tokens: Number.NaN,
      cache_read_input_tokens: Number.POSITIVE_INFINITY,
      cache_creation_input_tokens: 12.9,
    });
    const row = db.raw.query('SELECT input_tokens, output_tokens, cache_read_tokens, cache_write_tokens FROM spend LIMIT 1').get() as {
      input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number;
    };
    expect(row).toEqual({ input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 12 });
  });

  test('supports per-guild monthlyCapUsd override while enforcing global cap', () => {
    const db = openDb(':memory:');
    const now = () => d('2026-11-30T12:00:00Z');
    const a = createBudget(db, 10, { now, guild: 'a', guildCount: 2, guildCapUsd: 1 });
    const b = createBudget(db, 10, { now, guild: 'b', guildCount: 2, guildCapUsd: 8 });
    expect(a.capUsd).toBe(1);
    expect(b.capUsd).toBe(8);
    a.add('claude-opus-5-5', usage);
    a.add('claude-opus-5-5', usage); // $1.20 > $1.00 guild cap
    expect(a.overCap()).toBe(true);
    expect(b.overCap()).toBe(false);
  });

  test('add() records cache_write_tokens from nested cache_creation c5m + c1h breakdown', () => {
    const db = openDb(':memory:');
    const b = createBudget(db, 30, { guild: 'g1' });
    b.add('claude-sonnet-5-5', {
      input_tokens: 10,
      output_tokens: 5,
      cache_creation: { ephemeral_1h_input_tokens: 1_000, ephemeral_5m_input_tokens: 500 },
    });
    const row = db.raw.query('SELECT cache_write_tokens FROM spend LIMIT 1').get() as { cache_write_tokens: number };
    expect(row.cache_write_tokens).toBe(1_500);
  });

  test('reserve() and release() enforce guild and global monthly caps atomically for concurrent calls', () => {
    const db = openDb(':memory:');
    const now = () => d('2026-11-30T12:00:00Z');
    const a = createBudget(db, 1.5, { now, guild: 'a', guildCount: 2, guildCapUsd: 1.0 });
    const b = createBudget(db, 1.5, { now, guild: 'b', guildCount: 2, guildCapUsd: 1.0 });

    const r1 = a.reserve(0.6);
    expect(r1).not.toBeNull();
    // Second concurrent call on guild a clamps to remaining guild share (1.0 - 0.6 = 0.4).
    const r1Clamp = a.reserve(0.6);
    expect(r1Clamp).not.toBeNull();
    expect(r1Clamp!.usd).toBeCloseTo(0.4, 6);
    // Third call on guild a finds zero headroom and returns null.
    expect(a.reserve(0.6)).toBeNull();
    a.release(r1Clamp);

    // Guild b can reserve 0.8 (global 0.6 + 0.8 = 1.4 <= 1.5).
    const r2 = b.reserve(0.8);
    expect(r2).not.toBeNull();
    // Next call on guild b clamps to remaining global headroom (1.5 - 1.4 = 0.1).
    const r2Clamp = b.reserve(0.2);
    expect(r2Clamp).not.toBeNull();
    expect(r2Clamp!.usd).toBeCloseTo(0.1, 6);
    // Once global cap is saturated, further reserve returns null.
    expect(b.reserve(0.2)).toBeNull();
    b.release(r2Clamp);

    // Releasing frees capacity idempotently.
    a.release(r1);
    a.release(r1);
    expect(a.reserve(0.6)).not.toBeNull();
    r2!.release();
    expect(b.reserve(0.2)).not.toBeNull();
  });

  test('F-008: reserve() clamps inside [cap - $0.05, cap) dead-zone so final call executes and crosses overCap()', () => {
    const db = openDb(':memory:');
    const now = () => d('2026-11-30T12:00:00Z');
    const b = createBudget(db, 1.0, { now, guild: 'g1' });
    db.recordSpend({
      guild: 'g1', instructionId: null, model: 'claude-sonnet-5-5',
      inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0,
      usd: 0.96, time: now().getTime(),
    });
    expect(b.overCap()).toBe(false);
    // est = 0.05 exceeds remaining 0.04, so reserve() clamps to 0.04 instead of returning null.
    const r = b.reserve(0.05);
    expect(r).not.toBeNull();
    expect(r!.usd).toBeCloseTo(0.04, 6);
    expect(b.overCap()).toBe(true);
    expect(b.reserve(0.05)).toBeNull();
    b.release(r);
    // Actual spend from the final call crosses cap.
    b.add('claude-opus-5-5', { input_tokens: 10_000, output_tokens: 5_000 });
    expect(b.overCap()).toBe(true);
    expect(b.reserve(0.01)).toBeNull();
    // est === 0 keeps reserving 0 while headroom > 0.
    const db2 = openDb(':memory:');
    const b2 = createBudget(db2, 1.0, { now, guild: 'g2' });
    const zero = b2.reserve(0);
    expect(zero).not.toBeNull();
    expect(zero!.usd).toBe(0);
  });

  test('F-005: caches status/spend queries across repeated calls and invalidates immediately on recordSpend, pruneOldSpend, and day/period rollover', () => {
    const db = openDb(':memory:');
    let now = d('2026-11-15T12:00:00Z');
    let spendQueries = 0;
    const origSpendBetween = db.spendBetween.bind(db);
    db.spendBetween = (...args) => { spendQueries++; return origSpendBetween(...args); };

    const a = createBudget(db, 10, { now: () => now, guild: 'a', guildCount: 2 });
    const b = createBudget(db, 10, { now: () => now, guild: 'b', guildCount: 2 });

    // Initial status() queries ownPeriod, ownToday, globalPeriod once (3 queries).
    expect(a.status()).toMatchObject({ periodSpentUsd: 0, todaySpentUsd: 0, globalSpentUsd: 0, canWake: true });
    expect(spendQueries).toBe(3);

    // Repeated poller.tick()-style calls without spend hit cache (0 additional queries).
    spendQueries = 0;
    expect(a.status()).toMatchObject({ periodSpentUsd: 0, todaySpentUsd: 0, globalSpentUsd: 0 });
    expect(a.overCap()).toBe(false);
    expect(a.spentUsd()).toBe(0);
    expect(spendQueries).toBe(0);

    // Live reservations are still reflected immediately with 0 DB queries.
    const res = a.reserve(4.5);
    expect(res).not.toBeNull();
    expect(a.status().periodSpentUsd).toBeCloseTo(4.5);
    expect(spendQueries).toBe(0);
    a.release(res);
    expect(a.status().periodSpentUsd).toBe(0);
    expect(spendQueries).toBe(0);

    // Direct db.recordSpend() invalidates cache immediately for affected budgets.
    db.recordSpend({
      guild: 'a', instructionId: null, model: 'm',
      inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0,
      usd: 2.5, time: now.getTime(),
    });
    expect(a.status()).toMatchObject({ periodSpentUsd: 2.5, todaySpentUsd: 2.5, globalSpentUsd: 2.5 });
    expect(spendQueries).toBe(3);

    // Sibling guild's add() invalidates globalSpentUsd on guild a as well.
    spendQueries = 0;
    b.add('claude-opus-5-5', usage); // $0.60
    expect(a.status().globalSpentUsd).toBeCloseTo(3.1);
    expect(spendQueries).toBe(3);

    // Day rollover invalidates todaySpentUsd without losing periodSpentUsd.
    now = d('2026-11-16T00:00:01Z');
    spendQueries = 0;
    expect(a.status()).toMatchObject({ periodSpentUsd: 2.5, todaySpentUsd: 0, globalSpentUsd: expect.closeTo(3.1) });
    expect(spendQueries).toBe(1); // only todaySpent re-queried

    // pruneOldSpend() invalidates cached spend.
    db.pruneOldSpend(now.getTime());
    expect(a.status()).toMatchObject({ periodSpentUsd: 0, todaySpentUsd: 0, globalSpentUsd: 0 });

    // Period rollover re-queries for the new billing period.
    db.recordSpend({
      guild: 'a', instructionId: null, model: 'm',
      inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0,
      usd: 1.0, time: d('2026-11-20T12:00:00Z').getTime(),
    });
    expect(a.spentUsd()).toBe(1.0);
    now = d('2026-12-01T00:00:00Z');
    expect(a.spentUsd()).toBe(0);
  });

  test('F-028: periodBounds guards non-finite resetDay (NaN/Infinity) by falling back to 1', () => {
    const at = d('2026-11-15T12:00:00Z');
    const expected = periodBounds(at, 1);
    expect(periodBounds(at, Number.NaN)).toEqual(expected);
    expect(periodBounds(at, Number.POSITIVE_INFINITY)).toEqual(expected);
    expect(periodBounds(at, Number.NEGATIVE_INFINITY)).toEqual(expected);
    expect(dailyAllowanceUsd(30, at, Number.NaN, 0)).toBeCloseTo(30 / 16);
  });
});
