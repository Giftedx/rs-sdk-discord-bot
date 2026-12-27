// Structured goals: what the AI aims for, how far the account is, and the autopilot that repeats a
// saved script toward it. Pure functions; the bot stores the goal and feeds in the game state.

export const GOAL_METRICS = ['skill_level', 'skill_xp', 'item_count', 'coins', 'quests'] as const;
export type GoalMetric = (typeof GOAL_METRICS)[number];

/** The longest autopilot in hours, and the default. */
export const AUTOPILOT_MAX_HOURS = 24;
export const AUTOPILOT_DEFAULT_HOURS = 12;
/** The default length of one autopilot run in seconds (before the job limit cuts it). */
export const AUTOPILOT_DEFAULT_TIMEOUT_S = 900;
/** Failed runs in a row after which the autopilot stops and wakes the AI. */
export const AUTOPILOT_MAX_FAILURES = 2;

export interface Autopilot {
  script: string;
  args?: Record<string, unknown>;
  timeoutS: number;
  maxHours: number;
  startedAt: number;
  /** Runs done so far. */
  runs: number;
  /** Failed runs in a row. */
  failures: number;
}

export interface GoalSpec {
  metric: GoalMetric;
  /** The skill name or the item name. "Coins" for the coins metric, "Quests" for the quests metric. */
  key: string;
  target: number;
  /** The measured value when the goal was set: XP for skill_level, else the metric. Null until measured. */
  baseline: number | null;
  startedAt: number;
  autopilot: Autopilot | null;
  /** The player request that set the goal. Its next step waits while the autopilot runs. */
  request?: number;
}

/** The parts of the game state that a goal reads. */
export interface GoalState {
  skills: { name: string; baseLevel: number; experience?: number }[];
  inventory: { name: string; count: number }[];
  bank?: { isOpen: boolean; items: { name: string; count: number }[] } | null;
}

/** The last bank contents that the bot saw. */
export interface GoalBank { items: { name: string; count: number }[] }

/**
 * Counts that the game state does not hold. The bot reads them from its database. questsSince is the
 * number of quests finished (quest events) at or after `since` (ms).
 */
export interface GoalCounters {
  questsSince(since: number): number;
}

export interface GoalProgress {
  /** The value to show: the level, the XP or the count. */
  current: number;
  /** XP in the target skill when a level goal has an XP reading. */
  skillXp?: number;
  target: number;
  /** 0..100, whole number. */
  pct: number;
  met: boolean;
  /** Time left at the rate since the baseline, when the rate is above zero. */
  etaMs?: number;
}

export const SKILL_NAMES = [
  'Attack', 'Defence', 'Strength', 'Hitpoints', 'Ranged', 'Prayer', 'Magic', 'Cooking', 'Woodcutting',
  'Fletching', 'Fishing', 'Firemaking', 'Crafting', 'Smithing', 'Mining', 'Herblore', 'Agility', 'Thieving', 'Slayer', 'Runecraft',
] as const;

const SKILL_ALIASES: Record<string, string> = {
  defense: 'Defence', hp: 'Hitpoints', hitpoint: 'Hitpoints', range: 'Ranged', ranging: 'Ranged',
  runecrafting: 'Runecraft', wc: 'Woodcutting', fm: 'Firemaking',
};

/** The canonical skill name, or null when the name is not a skill of the game. */
export function skillName(raw: string): string | null {
  const k = raw.trim().toLowerCase();
  if (Object.hasOwn(SKILL_ALIASES, k)) return SKILL_ALIASES[k]!;
  return SKILL_NAMES.find(s => s.toLowerCase() === k) ?? null;
}

/** rs-sdk Client.levelExperience in displayed XP. Player.ts stores ten times this amount. */
export function xpForLevel(level: number): number {
  if (!Number.isInteger(level) || level < 1 || level > 126) throw new RangeError(`level out of range: ${level}`);
  let points = 0;
  for (let l = 1; l < level; l++) points += Math.floor(l + 300 * 2 ** (l / 10));
  return Math.floor(points / 4);
}

const MAX_TARGET = 2_147_483_647;
const MAX_KEY = 60;
const SCRIPT_NAME = /^[a-z0-9_-]{1,64}$/;

export interface GoalInput {
  metric?: unknown;
  key?: unknown;
  target?: unknown;
  autopilot?: unknown;
}

/**
 * Validates the structured part of a set_goal call. Returns null when no metric is given (a text
 * goal). Throws an Error that says what to change. maxTimeoutS is the longest job in seconds.
 */
export function parseGoalInput(input: GoalInput, now: number, maxTimeoutS: number): GoalSpec | null {
  if (input.metric === undefined || input.metric === null) {
    if (input.autopilot !== undefined && input.autopilot !== null) throw new Error('autopilot needs a metric and a target.');
    return null;
  }
  if (typeof input.metric !== 'string' || !(GOAL_METRICS as readonly string[]).includes(input.metric)) {
    throw new Error(`metric must be one of ${GOAL_METRICS.join(', ')}.`);
  }
  const metric = input.metric as GoalMetric;
  const target = input.target;
  if (typeof target !== 'number' || !Number.isInteger(target) || target < 1 || target > MAX_TARGET) {
    throw new Error('target must be a whole number above 0.');
  }
  let key: string;
  if (metric === 'coins') {
    key = 'Coins';
  } else if (metric === 'quests') {
    key = 'Quests';
  } else {
    if (typeof input.key !== 'string' || !input.key.trim()) throw new Error('key must name the skill or the item.');
    if (metric === 'skill_level' || metric === 'skill_xp') {
      const s = skillName(input.key);
      if (!s) throw new Error(`key must be a skill name: ${SKILL_NAMES.join(', ')}.`);
      key = s;
    } else {
      key = input.key.trim().slice(0, MAX_KEY).toWellFormed();
    }
  }
  if (metric === 'skill_level' && (target < 2 || target > 99)) throw new Error('A skill_level target must be from 2 to 99.');
  return { metric, key, target, baseline: null, startedAt: now, autopilot: parseAutopilot(input.autopilot, now, maxTimeoutS) };
}

function parseAutopilot(raw: unknown, now: number, maxTimeoutS: number): Autopilot | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('autopilot must be an object with a script name.');
  const a = raw as Record<string, unknown>;
  if (typeof a.script !== 'string' || !SCRIPT_NAME.test(a.script)) throw new Error('autopilot.script must be the name of a saved script.');
  if (a.args !== undefined && (typeof a.args !== 'object' || a.args === null || Array.isArray(a.args))) throw new Error('autopilot.args must be a JSON object.');
  const t = a.timeout_s;
  if (t !== undefined && (typeof t !== 'number' || !Number.isFinite(t))) throw new Error('autopilot.timeout_s must be a number of seconds.');
  const h = a.max_hours;
  if (h !== undefined && (typeof h !== 'number' || !Number.isFinite(h) || h <= 0)) throw new Error('autopilot.max_hours must be a number above 0.');
  const maxS = Math.max(10, Math.round(maxTimeoutS));
  return {
    script: a.script,
    ...(a.args !== undefined ? { args: a.args as Record<string, unknown> } : {}),
    timeoutS: Math.min(Math.max(Math.round((t as number | undefined) ?? AUTOPILOT_DEFAULT_TIMEOUT_S), 10), maxS),
    maxHours: Math.min((h as number | undefined) ?? AUTOPILOT_DEFAULT_HOURS, AUTOPILOT_MAX_HOURS),
    startedAt: now,
    runs: 0,
    failures: 0,
  };
}

/** Reads a stored goal back. Returns null for anything that is not a goal. */
export function readGoalSpec(raw: unknown): GoalSpec | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const g = raw as Record<string, unknown>;
  if (!(GOAL_METRICS as readonly string[]).includes(g.metric as string)) return null;
  if (typeof g.key !== 'string' || typeof g.target !== 'number' || typeof g.startedAt !== 'number') return null;
  if (!Number.isInteger(g.target) || g.target < 1 || g.target > MAX_TARGET) return null;
  if (g.metric === 'skill_level' && (g.target < 2 || g.target > 99)) return null;
  const ap = g.autopilot as Record<string, unknown> | null | undefined;
  const autopilot: Autopilot | null = ap && typeof ap === 'object' && typeof ap.script === 'string' && SCRIPT_NAME.test(ap.script)
    && typeof ap.timeoutS === 'number' && typeof ap.maxHours === 'number' && typeof ap.startedAt === 'number'
    ? {
        script: ap.script,
        ...(ap.args && typeof ap.args === 'object' && !Array.isArray(ap.args) ? { args: ap.args as Record<string, unknown> } : {}),
        timeoutS: ap.timeoutS,
        maxHours: ap.maxHours,
        startedAt: ap.startedAt,
        runs: typeof ap.runs === 'number' ? ap.runs : 0,
        failures: typeof ap.failures === 'number' ? ap.failures : 0,
      }
    : null;
  return {
    metric: g.metric as GoalMetric,
    key: g.key,
    target: g.target,
    baseline: typeof g.baseline === 'number' ? g.baseline : null,
    startedAt: g.startedAt,
    autopilot,
    ...(Number.isInteger(g.request) ? { request: g.request as number } : {}),
  };
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const countOf = (items: readonly { name: string; count: number }[], key: string): number =>
  items.reduce((n, it) => (sameName(it.name, key) && Number.isFinite(it.count) && it.count > 0 ? n + it.count : n), 0);

interface Measure { shown: number; value: number; targetValue: number; skillXp?: number }

/** The value to show, the value to rate, and the target in the same unit. Null when the state cannot tell. */
function measure(goal: GoalSpec, state: GoalState | null, bank: GoalBank | null, counters?: GoalCounters): Measure | null {
  // Quests finished since the goal was set: the count of quest events, not a value of the state.
  if (goal.metric === 'quests') {
    if (!counters) return null;
    const n = counters.questsSince(goal.startedAt);
    return Number.isFinite(n) ? { shown: n, value: n, targetValue: goal.target } : null;
  }
  if (!state) return null;
  if (goal.metric === 'skill_level' || goal.metric === 'skill_xp') {
    const k = state.skills.find(s => sameName(s.name, goal.key));
    if (!k) return null;
    const xp = typeof k.experience === 'number' && Number.isFinite(k.experience) ? k.experience : null;
    if (goal.metric === 'skill_xp') return xp === null ? null : { shown: xp, value: xp, targetValue: goal.target };
    if (xp === null) return { shown: k.baseLevel, value: k.baseLevel, targetValue: goal.target };
    return { shown: k.baseLevel, value: xp, targetValue: xpForLevel(goal.target), skillXp: xp };
  }
  // An open bank in the state is newer than the last seen bank.
  const bankItems = state.bank?.isOpen ? state.bank.items : bank?.items ?? [];
  const n = countOf(state.inventory, goal.key) + countOf(bankItems, goal.key);
  return { shown: n, value: n, targetValue: goal.target };
}

/** The value that a new goal stores as its baseline, or null when the state cannot tell. */
export function goalBaseline(goal: GoalSpec, state: GoalState | null, bank: GoalBank | null, counters?: GoalCounters): number | null {
  return measure(goal, state, bank, counters)?.value ?? null;
}

/**
 * How far the account is toward the goal, from fresh state, the last seen bank and the counters.
 * Null when they cannot tell (no state, or no counter for the quests metric).
 */
export function goalProgress(
  goal: GoalSpec, state: GoalState | null, bank: GoalBank | null, now = Date.now(), counters?: GoalCounters,
): GoalProgress | null {
  const m = measure(goal, state, bank, counters);
  if (!m) return null;
  const met = m.shown >= goal.target;
  const pct = met ? 100 : Math.max(0, Math.min(99, Math.floor((m.value / Math.max(1, m.targetValue)) * 100)));
  const out: GoalProgress = { current: m.shown, target: goal.target, pct, met };
  if (m.skillXp !== undefined) out.skillXp = m.skillXp;
  const span = now - goal.startedAt;
  if (!met && goal.baseline !== null && span > 0 && m.value > goal.baseline && m.targetValue > m.value) {
    const rate = (m.value - goal.baseline) / span;
    out.etaMs = Math.round((m.targetValue - m.value) / rate);
  }
  return out;
}

/** A short duration such as "45m", "2h" or "3d". */
export function shortDuration(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

/** A text bar of ten cells, for example "▓▓▓▓▓▓░░░░ 68%". */
export function progressBar(pct: number, cells = 10): string {
  const p = Math.max(0, Math.min(100, Math.round(pct)));
  const full = Math.round((p / 100) * cells);
  return `${'▓'.repeat(full)}${'░'.repeat(cells - full)} ${p}%`;
}

const n = (v: number) => v.toLocaleString('en-US');

/** What the goal measures, for example "Fishing level 99" or "500 Shark". */
export function goalTarget(goal: GoalSpec): string {
  switch (goal.metric) {
    case 'skill_level': return `${goal.key} level ${goal.target}`;
    case 'skill_xp': return `${n(goal.target)} ${goal.key} XP`;
    case 'coins': return `${n(goal.target)} coins`;
    case 'item_count': return `${n(goal.target)} ${goal.key}`;
    case 'quests': return `${n(goal.target)} quest${goal.target === 1 ? '' : 's'}`;
  }
}

/**
 * One line for the wake context and the /goal reply, for example
 * "500 cooked sharks — 340/500 (68%), autopilot shark-combo run 7, ETA ~2h".
 */
export function goalSummary(text: string | null, goal: GoalSpec, p: GoalProgress | null): string {
  const name = text?.trim() || goalTarget(goal);
  const parts: string[] = [];
  parts.push(p ? `${n(p.current)}/${n(p.target)} (${p.pct}%)${p.met ? ' reached' : ''}` : `progress unknown (target ${n(goal.target)})`);
  if (goal.autopilot) parts.push(`autopilot ${goal.autopilot.script} ${goal.autopilot.runs > 0 ? `run ${goal.autopilot.runs}` : 'not started'}`);
  if (p?.etaMs !== undefined) parts.push(`ETA ~${shortDuration(p.etaMs)}`);
  return `${name} — ${parts.join(', ')}`;
}
