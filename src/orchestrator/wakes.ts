// The wake rules of docs/design.md section 6, as pure logic. The caller feeds one tick per guild
// with the newest compact state, the queue facts and the clock, and carries out the actions.
// A job end needs no rule here: the agent loop already waits for the job.
import { compactState, detectDeath, type CompactState } from '../events/compact';
import { WAKE_KINDS, type EventKind, type WakeKind } from '../shared/runtime';

export { compactState, type CompactState };
export { WAKE_KINDS, type EventKind, type WakeKind };
/**
 * The instruction of the daily review wake. That wake starts on the escalation model and has no game tools.
 * Like each wake that the bot queues for itself, it has a line for the players first. The rest is for the AI.
 */
export const REVIEW_TEXT = 'I tidy my notes.\nDaily review. Read your notes, your diary, and list_scripts (check script health, failures, and duplicates). Tidy the notes: merge repeats, remove what is wrong or old, and keep places, reliable scripts, and goals. Do not edit scripts, run jobs, or take any game action. Add one diary line, then finish.';

export const INVENTORY_SLOTS = 28;

/** NOTES_REVIEW_HOUR_UTC: unset or empty means off, else a whole hour 0..23. Throws on a bad value. */
export function parseNotesReviewHour(value: string | undefined): number | null {
  if (value === undefined || value.trim() === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 23) throw new Error('NOTES_REVIEW_HOUR_UTC must be a whole hour from 0 to 23');
  return n;
}

function nonPosKey(s: CompactState): string {
  let xp = s.xp;
  if (xp === undefined) {
    xp = 0;
    for (const k of Object.values(s.skills)) xp += k.xp;
  }
  const inv = Object.keys(s.inventory).sort().map(k => `${k}:${s.inventory[k]}`).join(',');
  const eq = s.equipment ? Object.keys(s.equipment).sort().map(k => `${k}:${s.equipment![k]}`).join(',') : '';
  return `${xp}|${s.plane ?? s.level ?? 0}|${s.bankOpen ? 1 : 0}|${inv}|${eq}|`;
}

const PACING_BOX_TILES = 4;

// Movement can keep resetting the idle watchdog while a job follows an
// unreachable target. Keep a bounded trail of moves, not stationary polls.
interface Trail {
  progress: string;
  moves: { x: number; z: number; at: number }[];
}

function pacingLoop(trail: Trail, state: CompactState, now: number, progress: string): string | null {
  const { x, z } = state;
  const moves = trail.moves;
  if (progress !== trail.progress) {
    trail.progress = progress;
    moves.length = 0;
  }
  const last = moves.at(-1);
  if (last && (now - last.at < 3000 || (x === last.x && z === last.z))) return null;
  moves.push({ x, z, at: now });
  if (moves.length > 32) moves.shift();
  let bounds: PosBounds | null = null;
  const seen = new Set<string>();
  let returns = 0;
  for (let i = moves.length - 1; i >= 0; i--) {
    const m = moves[i]!;
    bounds = expandBounds(bounds, m.x, m.z);
    if (boundsSpan(bounds) > 12) break;
    const tile = `${m.x},${m.z}`;
    if (seen.has(tile)) returns++;
    seen.add(tile);
    if (returns >= 3 && moves.length - i >= 7 && now - m.at >= 60_000) {
      return moves.slice(i).map(p => `(${p.x},${p.z})`).join(' → ');
    }
  }
  return null;
}

interface PosBounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

function expandBounds(b: PosBounds | null, x: number, z: number): PosBounds {
  if (!b) return { minX: x, maxX: x, minZ: z, maxZ: z };
  return {
    minX: Math.min(b.minX, x),
    maxX: Math.max(b.maxX, x),
    minZ: Math.min(b.minZ, z),
    maxZ: Math.max(b.maxZ, z),
  };
}

function boundsSpan(b: PosBounds): number {
  return Math.max(b.maxX - b.minX, b.maxZ - b.minZ);
}

export interface WakeOptions {
  lowHpFraction?: number;
  /** The low-HP trigger arms again when HP is at or above this fraction. */
  lowHpRearmFraction?: number;
  watchdogMs?: number;
  maxWakesPerHour?: number;
  spawn?: { x: number; z: number; level?: number };
  /** A move to within this many tiles of the spawn point counts as a respawn. */
  spawnRadius?: number;
  /** The player must come from at least this far away for a respawn to count. */
  respawnFromDistance?: number;
  /** A respawn counts only if combat was seen this recently. */
  combatMemoryMs?: number;
  /** One death makes one trigger, even if HP 0 and the respawn both show. */
  deathCooldownMs?: number;
  /** At most one full-inventory wake in this time. */
  fullInventoryCooldownMs?: number;
  /** The UTC hour of the daily notes review wake. Null means off. */
  notesReviewHourUtc?: number | null;
}

const DEFAULTS: Required<WakeOptions> = {
  lowHpFraction: 0.3,
  lowHpRearmFraction: 0.4,
  watchdogMs: 5 * 60_000,
  maxWakesPerHour: 6,
  spawn: { x: 3222, z: 3218, level: 0 },
  spawnRadius: 3,
  respawnFromDistance: 10,
  combatMemoryMs: 120_000,
  deathCooldownMs: 60_000,
  fullInventoryCooldownMs: 30 * 60_000,
  notesReviewHourUtc: null,
};

const DAY_MS = 86_400_000;
const LOW_HP_SKIP_COOLDOWN_MS = 5 * 60_000;
/** The start of the newest review window at or before now: today at hourUtc:00, or yesterday. */
export function reviewWindowStart(now: number, hourUtc: number): number {
  const at = Math.floor(now / DAY_MS) * DAY_MS + hourUtc * 3_600_000;
  return at <= now ? at : at - DAY_MS;
}

export interface DueTimer { id: number; note: string }

export interface WakeInput {
  guild: string;
  now: number;
  /** The newest compact state, or null when none is available. */
  state: CompactState | null;
  /** An instruction (of any wake kind) runs now. */
  instructionRunning: boolean;
  /** A job runs in the box now. */
  jobRunning: boolean;
  /** Optional monotonic ID of the active job, so back-to-back jobs reset the watchdog. */
  jobId?: number | null;
  /** At least one instruction waits in the queue. */
  hasWaiting: boolean;
  /** The timers of this guild that are due, oldest first. */
  dueTimers: DueTimer[];
  /** False when the budget allows no new wake (month cap or daily allowance). */
  budgetOk: boolean;
  /** True when the guild is paused by an operator. */
  paused?: boolean;
  /** When the last review wake was queued, from the database, so a restart does not repeat it. */
  lastReviewAt?: number | null;
  /** True when the running instruction is on a cap-ending / wrap-up turn and cannot react to an abort. */
  wrappingUp?: boolean;
  /** Whether usable food is in inventory (`false` means out of food; `undefined` when unknown). */
  hasFood?: boolean;
  /** Optional activity signature (bank/shop/GE/dialog/equipment/combat) to avoid false watchdog kills. */
  activityKey?: string;
  /** Dialogue, interfaces and actual damage, excluding transient combat targeting. */
  routeActivityKey?: string;
  /**
   * The text of the next autopilot run, when the goal has an active autopilot and no autopilot row
   * waits or runs. An autopilot run makes no model call, so the daily allowance does not hold it back.
   */
  autopilot?: string | null;
}

export type TriggerKind = Extract<EventKind, 'death'> | 'low_hp' | 'inventory_full';
export type WakeEventKind = TriggerKind | 'watchdog' | 'wake_skipped';

export const FULL_INVENTORY_TEXT = 'Our backpack is full. I make room.\nThe inventory is full (28 of 28 slots) and no job runs. Bank, drop or use items, then go on with the current goal.';

/** `text` goes into the events and to the AI. `say` is the line for the players when a wake follows. */
interface Trigger { kind: TriggerKind; say: string; text: string }
const triggerWakeText = (t: Trigger): string => `${t.say}\n${t.text}`;

export type WakeAction =
  | { type: 'wake'; kind: Extract<WakeKind, 'timer' | 'trigger' | 'review' | 'autopilot'>; user: string; text: string; timerId?: number; trigger?: TriggerKind }
  | { type: 'abort_job'; reason: string }
  | { type: 'event'; event: WakeEventKind; text: string };

interface GuildState {
  prev: CompactState | null;
  lowHpArmed: boolean;
  lastLowHpEventAt: number | null;
  lastLowHpSkipAt: number | null;
  lastCombatAt: number | null;
  lastDeathAt: number | null;
  lastReportedDeathTick: number | null;
  pendingDeathWake: { text: string } | null;
  jobWasRunning: boolean;
  lastJobId: number | null;
  nonPosProgress: string | null;
  trail: Trail;
  posBounds: PosBounds | null;
  progressAt: number;
  /** Times of timer, full-inventory and review wakes in the last hour. */
  wakes: number[];
  /** Times of death and low-HP wakes in the last hour: a separate count, so timer wakes never block them. */
  safetyWakes: number[];
  lastFullAt: number | null;
  // Fires once when the inventory gets full; arms again only after it has room.
  fullArmed: boolean;
  lastReviewAt: number | null;
}

export function createWakeCoordinator(options: WakeOptions = {}) {
  const o = { ...DEFAULTS, ...options };
  const guilds = new Map<string, GuildState>();

  const get = (guild: string, now: number): GuildState => {
    let g = guilds.get(guild);
    if (!g) {
      g = {
        prev: null,
        lowHpArmed: true,
        lastLowHpEventAt: null,
        lastLowHpSkipAt: null,
        lastCombatAt: null,
        lastDeathAt: null,
        lastReportedDeathTick: null,
        pendingDeathWake: null,
        jobWasRunning: false,
        lastJobId: null,
        nonPosProgress: null,
        trail: { progress: '', moves: [] },
        posBounds: null,
        progressAt: now,
        wakes: [],
        safetyWakes: [],
        lastFullAt: null,
        fullArmed: true,
        lastReviewAt: null,
      };
      guilds.set(guild, g);
    }
    return g;
  };

  function triggers(g: GuildState, s: CompactState, now: number): Trigger[] {
    const out: Trigger[] = [];
    const prev = g.prev;
    if (s.inCombat) g.lastCombatAt = now;
    const deathFresh = g.lastDeathAt !== null && now - g.lastDeathAt < o.deathCooldownMs;
    const recentCombat = g.lastCombatAt !== null && now - g.lastCombatAt <= o.combatMemoryMs;

    const death = detectDeath(prev, s, {
      spawn: o.spawn,
      spawnRadius: o.spawnRadius,
      respawnFromDistance: o.respawnFromDistance,
      recentCombat,
    });
    const shouldFireDeath = death.died && (
      death.reason === 'client_tick'
        ? (!deathFresh || s.deathTick !== g.lastReportedDeathTick)
        : !deathFresh
    );
    if (shouldFireDeath) {
      g.lastDeathAt = now;
      if (s.deathTick !== undefined) g.lastReportedDeathTick = s.deathTick;
      g.lowHpArmed = true;
      g.lastLowHpEventAt = null;
      const next = 'I look at where we are and what is left.';
      out.push(death.reason === 'respawn'
        ? { kind: 'death', say: `I think we died. ${next}`, text: 'The account respawned at the spawn point after combat. It probably died.' }
        : { kind: 'death', say: `We died. ${next}`, text: 'The account died (HP 0).' });
      return out;
    }

    if (s.maxHp > 0 && s.hp > 0) {
      const f = s.hp / s.maxHp;
      if (f >= o.lowHpRearmFraction) {
        g.lowHpArmed = true;
        g.lastLowHpEventAt = null;
      } else if (f < o.lowHpFraction && g.lowHpArmed) {
        out.push({ kind: 'low_hp', say: 'Our health is low. I look after us first.', text: `HP is low: ${s.hp}/${s.maxHp}.` });
      }
    }
    return out;
  }

  function canRateWake(g: GuildState, now: number): boolean {
    g.wakes = g.wakes.filter(t => now - t < 3_600_000);
    return g.wakes.length < o.maxWakesPerHour;
  }

  // Death and low-HP wakes have their own hourly count of the same size, so a timer chain cannot use it up.
  function canRateSafetyWake(g: GuildState, now: number): boolean {
    g.safetyWakes = g.safetyWakes.filter(t => now - t < 3_600_000);
    return g.safetyWakes.length < o.maxWakesPerHour;
  }

  return {
    options: o,
    /**
     * Takes one wake of the hourly limit for work that the bot gives itself outside tick(). False when none is left.
     * `safety`: a death or low HP is behind it, so it counts with those wakes.
     */
    takeWake(guild: string, now: number, safety = false): boolean {
      const g = get(guild, now);
      if (!(safety ? canRateSafetyWake(g, now) : canRateWake(g, now))) return false;
      (safety ? g.safetyWakes : g.wakes).push(now);
      return true;
    },
    /** Clears per-session snapshot/combat state on an explicit logout/relogin reset (never on transient null ticks). */
    resetSession(guild: string): void {
      const g = guilds.get(guild);
      if (!g) return;
      g.prev = null;
      g.trail.moves.length = 0;
      g.lastCombatAt = null;
    },
    tick(input: WakeInput): WakeAction[] {
      const { now, state } = input;
      const g = get(input.guild, now);
      if (state && (state.slots ?? 0) < INVENTORY_SLOTS) g.fullArmed = true;
      const actions: WakeAction[] = [];

      // Watchdog: a job that makes no XP/inventory/floor/activity progress and stays inside a <=4-tile pacing box for watchdogMs is stopped.
      if (input.jobRunning) {
        const base = state ? nonPosKey(state) : null;
        const npKey = base === null ? null : base + (input.activityKey ?? '');
        const jobChanged = !g.jobWasRunning
          || (input.jobId !== undefined && input.jobId !== null && g.lastJobId !== null && input.jobId !== g.lastJobId);
        if (jobChanged || !state) g.trail.moves.length = 0;
        const loop = state && pacingLoop(g.trail, state, now, base + (input.routeActivityKey ?? ''));
        if (loop) {
          const reason = `Route watchdog: repeated tiles without progress for at least 60 seconds: ${loop}. Check the crossing, reachable targets and live options. Change route or source.`;
          actions.push({ type: 'abort_job', reason }, { type: 'event', event: 'watchdog', text: reason });
          g.trail.moves.length = 0;
        }
        if (loop || jobChanged || (state && npKey !== null && npKey !== g.nonPosProgress)) {
          g.nonPosProgress = npKey;
          g.posBounds = state ? expandBounds(null, state.x, state.z) : null;
          g.progressAt = now;
        } else {
          let movedOut = false;
          if (state && npKey !== null) {
            g.posBounds = expandBounds(g.posBounds, state.x, state.z);
            if (boundsSpan(g.posBounds) > PACING_BOX_TILES) {
              g.posBounds = expandBounds(null, state.x, state.z);
              g.progressAt = now;
              movedOut = true;
            }
          }
          if (!movedOut && now - g.progressAt >= o.watchdogMs) {
            const mins = Math.round(o.watchdogMs / 60_000);
            actions.push({ type: 'abort_job', reason: `No XP, inventory or floor change, and no move out of a ${PACING_BOX_TILES}-tile area, for ${mins} minutes` });
            actions.push({ type: 'event', event: 'watchdog', text: `The watchdog stopped a job: no progress for ${mins} minutes.` });
            g.posBounds = state ? expandBounds(null, state.x, state.z) : null;
            g.progressAt = now;
          }
        }
      }
      g.jobWasRunning = input.jobRunning;
      g.lastJobId = input.jobRunning ? (input.jobId ?? null) : null;

      const fired = state ? triggers(g, state, now) : [];
      if (state) g.prev = state;

      const wakeBlockReason = (kind: TriggerKind): string | null => {
        if (input.paused) return `No wake for "${kind}": the bot is paused.`;
        if (!input.budgetOk) return `No wake for "${kind}": the budget allows no wake.`;
        if (!canRateSafetyWake(g, now)) return `No wake for "${kind}": at most ${o.maxWakesPerHour} death and low-HP wakes per hour.`;
        return null;
      };

      let started = false;
      for (const t of fired) {
        if (input.instructionRunning) {
          // Abort on death immediately; on low_hp abort ONLY on critical HP (< 15%) or fighting with no food,
          // so scripts with food can let protections eat instead of being killed mid-combat.
          const fighting = !!state?.inCombat || (g.lastCombatAt !== null && now - g.lastCombatAt < 10_000);
          const hpFraction = state && state.maxHp > 0 ? state.hp / state.maxHp : 0;
          const criticalHp = hpFraction < 0.15;
          const willAbort = input.jobRunning && (
            t.kind === 'death'
            || (t.kind === 'low_hp' && (criticalHp || (fighting && input.hasFood === false)))
          );
          if (t.kind === 'death' && (!input.jobRunning || input.wrappingUp)) {
            g.pendingDeathWake = { text: triggerWakeText(t) };
          }
          if (t.kind !== 'low_hp' || willAbort) {
            actions.push({ type: 'event', event: t.kind, text: t.text });
            if (willAbort) {
              actions.push({ type: 'abort_job', reason: t.text });
              if (t.kind === 'low_hp') g.lowHpArmed = false;
            }
          } else if (g.lastLowHpEventAt === null || now - g.lastLowHpEventAt >= LOW_HP_SKIP_COOLDOWN_MS) {
            g.lastLowHpEventAt = now;
            actions.push({ type: 'event', event: t.kind, text: t.text });
          }
          continue;
        }
        if (started) {
          actions.push({ type: 'event', event: t.kind, text: t.text });
          continue;
        }
        const blockReason = wakeBlockReason(t.kind);
        if (blockReason !== null) {
          if (t.kind === 'low_hp') {
            if (g.lastLowHpSkipAt === null || now - g.lastLowHpSkipAt >= LOW_HP_SKIP_COOLDOWN_MS) {
              g.lastLowHpSkipAt = now;
              actions.push({ type: 'event', event: t.kind, text: t.text });
              actions.push({ type: 'event', event: 'wake_skipped', text: blockReason });
            }
          } else {
            actions.push({ type: 'event', event: t.kind, text: t.text });
            actions.push({ type: 'event', event: 'wake_skipped', text: blockReason });
          }
          continue;
        }
        actions.push({ type: 'event', event: t.kind, text: t.text });
        g.safetyWakes.push(now);
        started = true;
        if (t.kind === 'death') g.pendingDeathWake = null;
        if (t.kind === 'low_hp') g.lowHpArmed = false;
        actions.push({ type: 'wake', kind: 'trigger', user: 'trigger', text: triggerWakeText(t), trigger: t.kind });
      }

      if (!started && !input.instructionRunning && g.pendingDeathWake !== null) {
        const pending = g.pendingDeathWake;
        g.pendingDeathWake = null;
        const blockReason = wakeBlockReason('death');
        if (blockReason !== null) {
          actions.push({ type: 'event', event: 'wake_skipped', text: blockReason });
        } else {
          g.safetyWakes.push(now);
          started = true;
          actions.push({ type: 'wake', kind: 'trigger', user: 'trigger', text: pending.text, trigger: 'death' });
        }
      }

      if (started || input.instructionRunning || input.paused) return actions;

      // A waiting request runs first: guild.ts starts it on each tick. No wake jumps ahead of it.
      if (input.hasWaiting) return actions;

      // The autopilot comes last: after waiting requests, due timers and the review.
      const autopilot = (): WakeAction[] => {
        if (input.autopilot && !input.jobRunning && !(input.budgetOk && input.dueTimers.length > 0)) {
          actions.push({ type: 'wake', kind: 'autopilot', user: 'autopilot', text: input.autopilot });
        }
        return actions;
      };
      if (!input.budgetOk) return autopilot();

      // A full inventory with no job: one trigger wake when it gets full (and at most one per
      // cooldown); it arms again only after the inventory has room. While an autopilot runs, its
      // script handles the inventory, so a full inventory between runs wakes nobody.
      if (state && !input.autopilot && g.fullArmed && !input.jobRunning && (state.slots ?? 0) >= INVENTORY_SLOTS
        && (g.lastFullAt === null || now - g.lastFullAt >= o.fullInventoryCooldownMs)) {
        g.lastFullAt = now;
        if (!canRateWake(g, now)) {
          actions.push({ type: 'event', event: 'wake_skipped', text: `No wake for "inventory_full": at most ${o.maxWakesPerHour} timer, full-inventory and review wakes per hour.` });
        } else {
          g.fullArmed = false;
          g.wakes.push(now);
          actions.push({ type: 'wake', kind: 'trigger', user: 'trigger', text: FULL_INVENTORY_TEXT, trigger: 'inventory_full' });
          return actions;
        }
      }

      // A timer that cannot fire now stays due and fires on a later tick.
      const timer = input.dueTimers[0];
      if (!input.jobRunning && timer && canRateWake(g, now)) {
        g.wakes.push(now);
        actions.push({ type: 'wake', kind: 'timer', user: 'timer', text: timer.note, timerId: timer.id });
        return actions;
      }

      // The daily notes review: once per window. On first boot (no prior review), wait for today's review hour.
      if (o.notesReviewHourUtc !== null && !input.jobRunning) {
        const last = Math.max(g.lastReviewAt ?? -Infinity, input.lastReviewAt ?? -Infinity);
        const start = last === -Infinity
          ? Math.floor(now / DAY_MS) * DAY_MS + o.notesReviewHourUtc * 3_600_000
          : reviewWindowStart(now, o.notesReviewHourUtc);
        if (now >= start && last < start && canRateWake(g, now)) {
          g.wakes.push(now);
          g.lastReviewAt = now;
          actions.push({ type: 'wake', kind: 'review', user: 'review', text: REVIEW_TEXT });
          return actions;
        }
      }
      return autopilot();
    },
  };
}

export type WakeCoordinator = ReturnType<typeof createWakeCoordinator>;
