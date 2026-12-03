// Spend control over the database: the monthly cap, the daily allowance and a SpendTracker
// that the agent loop can use in place of the JSON file tracker of src/agent/spend.ts.
// All day and period boundaries are UTC.
import { cacheCreationTokens, costUsd, safeTokens, type UsageLike } from '../agent/spend';
import type { OrchestratorDb } from './db';

const DAY_MS = 86_400_000;

/** The start of the period that holds `at`. The period starts on `resetDay` (1..28) of a month. */
export function periodBounds(at: Date, resetDay = 1): { start: number; end: number; days: number } {
  const safeReset = Number.isFinite(resetDay) ? resetDay : 1;
  const day = Math.min(Math.max(Math.round(safeReset), 1), 28);
  let y = at.getUTCFullYear();
  let m = at.getUTCMonth();
  if (at.getUTCDate() < day) { m -= 1; if (m < 0) { m = 11; y -= 1; } }
  const start = Date.UTC(y, m, day);
  const end = Date.UTC(m === 11 ? y + 1 : y, (m + 1) % 12, day);
  return { start, end, days: Math.round((end - start) / DAY_MS) };
}

export function dayBounds(at: Date): { start: number; end: number } {
  const start = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
  return { start, end: start + DAY_MS };
}

/**
 * The allowance of the day that holds `at`. Allowance that earlier days of the period did not use
 * moves forward: (cap - spent before today) / days left in the period, today included.
 * With no spend before today on the first day, it is the cap over the days of the period.
 */
export function dailyAllowanceUsd(monthlyCapUsd: number, at: Date, resetDay = 1, spentBeforeTodayUsd = 0): number {
  const p = periodBounds(at, resetDay);
  const daysLeft = Math.max(1, Math.round((p.end - dayBounds(at).start) / DAY_MS));
  return Math.max(0, monthlyCapUsd - spentBeforeTodayUsd) / daysLeft;
}

/** At or above this part of the monthly cap the bot uses only the routine (small) model. */
export const ROUTINE_ONLY_FRACTION = 0.8;

export type WakeBlock = 'month_cap' | 'day_allowance';

export interface BudgetStatus {
  /** The guild of this budget, or null for one budget over all guilds. */
  guild: string | null;
  /** The cap of this budget: the share of the guild, or the global cap. */
  monthlyCapUsd: number;
  periodSpentUsd: number;
  dailyAllowanceUsd: number;
  todaySpentUsd: number;
  /** The cap and the period spend over all guilds. */
  globalCapUsd: number;
  globalSpentUsd: number;
  /** True at 80% of the guild cap or of the global cap: use the small model and no escalation. */
  routineOnly: boolean;
  canWake: boolean;
  blocked: WakeBlock | null;
  reason: string | null;
}

export function budgetStatus(input: {
  monthlyCapUsd: number;
  periodSpentUsd: number;
  todaySpentUsd: number;
  at: Date;
  resetDay?: number;
  guild?: string | null;
  /** The global cap and spend when this budget is the share of one guild. Omitted: this budget is the global one. */
  global?: { capUsd: number; spentUsd: number };
}): BudgetStatus {
  const cap = input.monthlyCapUsd;
  const global = input.global ?? { capUsd: cap, spentUsd: input.periodSpentUsd };
  const before = Math.max(0, input.periodSpentUsd - input.todaySpentUsd);
  const allowance = dailyAllowanceUsd(cap, input.at, input.resetDay, before);
  let blocked: WakeBlock | null = null;
  let reason: string | null = null;
  if (global.spentUsd >= global.capUsd) {
    blocked = 'month_cap';
    reason = `The monthly spend cap ($${global.capUsd.toFixed(2)}) is reached.`;
  } else if (input.periodSpentUsd >= cap) {
    blocked = 'month_cap';
    reason = `This guild used its monthly share ($${cap.toFixed(2)}).`;
  } else if (input.todaySpentUsd >= allowance) {
    blocked = 'day_allowance';
    reason = `Today used its allowance ($${allowance.toFixed(2)}). Wakes start again tomorrow (UTC). Your own requests still work!`;
  }
  const routineOnly = input.periodSpentUsd >= ROUTINE_ONLY_FRACTION * cap
    || global.spentUsd >= ROUTINE_ONLY_FRACTION * global.capUsd;
  return {
    guild: input.guild ?? null,
    monthlyCapUsd: cap,
    periodSpentUsd: input.periodSpentUsd,
    dailyAllowanceUsd: allowance,
    todaySpentUsd: input.todaySpentUsd,
    globalCapUsd: global.capUsd,
    globalSpentUsd: global.spentUsd,
    routineOnly,
    canWake: blocked === null,
    blocked,
    reason,
  };
}

/** The models of the next wake. In routine-only mode the main loop uses the small model and escalation is off. */
export function modelsFor(
  status: Pick<BudgetStatus, 'routineOnly'>,
  m: { model: string; escalationModel: string | null; smallModel: string },
): { model: string; escalationModel: string | null } {
  return status.routineOnly ? { model: m.smallModel, escalationModel: null } : { model: m.model, escalationModel: m.escalationModel };
}

export interface SpendContext { guild: string | null; instructionId: number | null }

/**
 * A spend tracker with the same shape as createSpendTracker, but it records each call in the
 * spend table. `overCap` is the monthly cap only: a running instruction may finish past the
 * daily allowance, which only blocks new wakes (see `status().canWake`).
 *
 * With `guild` set, this budget is the share of that guild: monthlyCapUsd / guildCount (default 1),
 * counted over the spend rows of that guild. The global cap over all guilds still holds.
 * `capUsd` and `spentUsd()` are then the values of the guild.
 */
export interface BudgetReservation {
  readonly id: symbol;
  readonly usd: number;
  release(): void;
}

const dbReservations = new WeakMap<OrchestratorDb, Map<symbol, { guild: string | null; usd: number }>>();

function getReservations(db: OrchestratorDb): Map<symbol, { guild: string | null; usd: number }> {
  let m = dbReservations.get(db);
  if (!m) {
    m = new Map();
    dbReservations.set(db, m);
  }
  return m;
}

export function createBudget(db: OrchestratorDb, monthlyCapUsd: number, opts: {
  resetDay?: number;
  now?: () => Date;
  context?: () => SpendContext;
  guild?: string;
  guildCount?: number;
  guildCapUsd?: number;
} = {}) {
  const now = opts.now ?? (() => new Date());
  const guild = opts.guild ?? null;
  const context = opts.context ?? (() => ({ guild, instructionId: null }));
  const share = guild === null
    ? monthlyCapUsd
    : (opts.guildCapUsd !== undefined ? Math.max(0, opts.guildCapUsd) : monthlyCapUsd / Math.max(1, Math.round(opts.guildCount ?? 1)));
  const reservations = getReservations(db);
  const between = (from: number, to: number): number => db.spendBetween(from, to, guild);
  const period = (at: Date) => periodBounds(at, opts.resetDay);
  const spendVersion = (): number | null => (typeof db.spendVersion === 'function' ? db.spendVersion() : null);
  let periodCache: { ver: number; start: number; end: number; own?: number; global?: number } | null = null;
  let todayCache: { ver: number; start: number; end: number; own: number } | null = null;
  const ensurePeriodCache = (ver: number, start: number, end: number) => {
    if (!periodCache || periodCache.ver !== ver || periodCache.start !== start || periodCache.end !== end) {
      periodCache = { ver, start, end };
    }
    return periodCache;
  };
  const ownSpent = (at: Date): number => {
    const p = period(at);
    const ver = spendVersion();
    if (ver === null) return between(p.start, p.end);
    const c = ensurePeriodCache(ver, p.start, p.end);
    if (c.own === undefined) c.own = between(p.start, p.end);
    return c.own;
  };
  const globalSpent = (at: Date): number => {
    if (guild === null) return ownSpent(at);
    const p = period(at);
    const ver = spendVersion();
    if (ver === null) return db.spendBetween(p.start, p.end);
    const c = ensurePeriodCache(ver, p.start, p.end);
    if (c.global === undefined) c.global = db.spendBetween(p.start, p.end);
    return c.global;
  };
  const todaySpent = (at: Date): number => {
    const d = dayBounds(at);
    const ver = spendVersion();
    if (ver === null) return between(d.start, d.end);
    if (!todayCache || todayCache.ver !== ver || todayCache.start !== d.start || todayCache.end !== d.end) {
      todayCache = { ver, start: d.start, end: d.end, own: between(d.start, d.end) };
    }
    return todayCache.own;
  };
  const globalReserved = () => {
    let sum = 0;
    for (const r of reservations.values()) sum += r.usd;
    return sum;
  };
  const ownReserved = () => {
    if (guild === null) return globalReserved();
    let sum = 0;
    for (const r of reservations.values()) if (r.guild === guild) sum += r.usd;
    return sum;
  };
  return {
    add(model: string, usage: UsageLike, override?: Partial<SpendContext>): number {
      const usd = costUsd(model, usage);
      const { c5m, c1h } = cacheCreationTokens(usage);
      const c = context();
      db.recordSpend({
        guild: override?.guild !== undefined ? override.guild : (c.guild ?? guild),
        instructionId: override?.instructionId !== undefined ? override.instructionId : c.instructionId,
        model,
        inputTokens: Math.floor(safeTokens(usage.input_tokens)),
        outputTokens: Math.floor(safeTokens(usage.output_tokens)),
        cacheReadTokens: Math.floor(safeTokens(usage.cache_read_input_tokens)),
        cacheWriteTokens: Math.floor(c5m + c1h),
        usd,
        time: now().getTime(),
      });
      return usd;
    },
    /** Reserves up to `estUsd` against guild and global monthly caps while a call is in flight. Returns null when over cap. */
    reserve(estUsd: number): BudgetReservation | null {
      const est = typeof estUsd === 'number' && Number.isFinite(estUsd) && estUsd > 0 ? estUsd : 0;
      const at = now();
      const own = ownSpent(at) + ownReserved();
      const glob = globalSpent(at) + globalReserved();
      if (own >= share || glob >= monthlyCapUsd) return null;
      const headroom = Math.min(share - own, monthlyCapUsd - glob);
      if (headroom <= 0) return null;
      const reserved = Math.min(est, headroom);
      const id = Symbol('budget-reservation');
      reservations.set(id, { guild, usd: reserved });
      return {
        id,
        usd: reserved,
        release() { reservations.delete(id); },
      };
    },
    release(handle: BudgetReservation | null | undefined): void {
      if (handle) reservations.delete(handle.id);
    },
    spentUsd(): number { return ownSpent(now()); },
    capUsd: share,
    overCap(): boolean {
      const at = now();
      return ownSpent(at) + ownReserved() >= share || globalSpent(at) + globalReserved() >= monthlyCapUsd;
    },
    status(): BudgetStatus {
      const at = now();
      const ownRes = ownReserved();
      const globRes = globalReserved();
      return budgetStatus({
        monthlyCapUsd: share,
        periodSpentUsd: ownSpent(at) + ownRes,
        todaySpentUsd: todaySpent(at) + ownRes,
        at,
        resetDay: opts.resetDay,
        guild,
        global: { capUsd: monthlyCapUsd, spentUsd: globalSpent(at) + globRes },
      });
    },
  };
}

export type Budget = ReturnType<typeof createBudget>;
