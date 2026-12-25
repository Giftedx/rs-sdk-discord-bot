import { describe, expect, test } from 'bun:test';
import {
  AUTOPILOT_DEFAULT_HOURS, AUTOPILOT_MAX_HOURS, goalBaseline, goalProgress, goalSummary, goalTarget, parseGoalInput,
  progressBar, readGoalSpec, shortDuration, skillName, xpForLevel, type GoalSpec, type GoalState,
} from './goal';

const T0 = 1_000_000;
const HOUR = 3_600_000;

const state = (o: Partial<GoalState> = {}): GoalState => ({
  skills: [{ name: 'Fishing', baseLevel: 60, experience: 66_193 }, { name: 'Cooking', baseLevel: 50, experience: 32_619 }],
  inventory: [{ name: 'Shark', count: 20 }, { name: 'Coins', count: 1_000 }, { name: 'Raw shark', count: 5 }],
  bank: null,
  ...o,
});

const spec = (o: Partial<GoalSpec>): GoalSpec => ({ metric: 'item_count', key: 'Shark', target: 500, baseline: null, startedAt: T0, autopilot: null, ...o });

describe('xpForLevel and skillName', () => {
  test('matches the rs-sdk client XP table', () => {
    expect(xpForLevel(1)).toBe(0);
    expect(xpForLevel(2)).toBe(80);
    expect(xpForLevel(10)).toBe(980);
    expect(xpForLevel(99)).toBe(998_458);
  });

  test('accepts names in any case and common aliases, refuses others', () => {
    expect(skillName('fishing')).toBe('Fishing');
    expect(skillName('Defense')).toBe('Defence');
    expect(skillName('runecrafting')).toBe('Runecraft');
    expect(skillName('Sailing')).toBeNull();
    expect(skillName('constructor')).toBeNull();
  });
});

describe('parseGoalInput', () => {
  test('returns null for a text goal and refuses autopilot without a metric', () => {
    expect(parseGoalInput({}, T0, 900)).toBeNull();
    expect(() => parseGoalInput({ autopilot: { script: 'a' } }, T0, 900)).toThrow('autopilot needs a metric');
  });

  test('validates the metric, the key and the target', () => {
    expect(() => parseGoalInput({ metric: 'gold' }, T0, 900)).toThrow('metric must be one of');
    expect(() => parseGoalInput({ metric: 'coins', target: 0 }, T0, 900)).toThrow('target must be a whole number');
    expect(() => parseGoalInput({ metric: 'coins', target: 1.5 }, T0, 900)).toThrow('target must be a whole number');
    expect(() => parseGoalInput({ metric: 'skill_level', key: 'Sailing', target: 50 }, T0, 900)).toThrow('key must be a skill name');
    expect(() => parseGoalInput({ metric: 'skill_level', key: 'fishing', target: 120 }, T0, 900)).toThrow('from 2 to 99');
    expect(() => parseGoalInput({ metric: 'item_count', target: 5 }, T0, 900)).toThrow('key must name');
  });

  test('normalises the key, and the coins metric needs no key', () => {
    expect(parseGoalInput({ metric: 'skill_level', key: 'fishing', target: 99 }, T0, 900))
      .toEqual({ metric: 'skill_level', key: 'Fishing', target: 99, baseline: null, startedAt: T0, autopilot: null });
    expect(parseGoalInput({ metric: 'coins', target: 1_000_000 }, T0, 900)?.key).toBe('Coins');
  });

  test('Slayer goals require a named skill reading, never the legacy Stat18 slot', () => {
    const skill = (name: string) => state({ skills: [{ name, baseLevel: 10, experience: 980 }] });
    expect(skillName('Stat18')).toBeNull();
    for (const metric of ['skill_level', 'skill_xp']) {
      const target = metric === 'skill_level' ? 10 : 980;
      const goal = parseGoalInput({ metric, key: 'slayer', target }, T0, 900)!;
      expect(goal.key).toBe('Slayer');
      expect(goalProgress(goal, skill('Stat18'), null)).toBeNull();
      expect(goalProgress(goal, skill('Slayer'), null)).toMatchObject({ current: target, met: true });
    }
  });

  test('fills autopilot defaults and caps the hours and the timeout', () => {
    const g = parseGoalInput({ metric: 'coins', target: 10, autopilot: { script: 'sell-fish' } }, T0, 600)!;
    expect(g.autopilot).toEqual({ script: 'sell-fish', timeoutS: 600, maxHours: AUTOPILOT_DEFAULT_HOURS, startedAt: T0, runs: 0, failures: 0 });
    const capped = parseGoalInput({ metric: 'coins', target: 10, autopilot: { script: 'x', max_hours: 100, timeout_s: 1, args: { a: 1 } } }, T0, 900)!;
    expect(capped.autopilot).toMatchObject({ maxHours: AUTOPILOT_MAX_HOURS, timeoutS: 10, args: { a: 1 } });
    expect(() => parseGoalInput({ metric: 'coins', target: 10, autopilot: { script: 'Bad Name' } }, T0, 900)).toThrow('autopilot.script');
    expect(() => parseGoalInput({ metric: 'coins', target: 10, autopilot: { script: 'x', args: [1] } }, T0, 900)).toThrow('autopilot.args');
    expect(() => parseGoalInput({ metric: 'coins', target: 10, autopilot: { script: 'x', max_hours: 0 } }, T0, 900)).toThrow('max_hours');
  });

  test('readGoalSpec reads back what was stored and refuses junk', () => {
    const g = parseGoalInput({ metric: 'coins', target: 10, autopilot: { script: 'x' } }, T0, 900)!;
    expect(readGoalSpec(JSON.parse(JSON.stringify(g)))).toEqual(g);
    expect(readGoalSpec({ metric: 'nope' })).toBeNull();
    expect(readGoalSpec(null)).toBeNull();
    expect(readGoalSpec({ ...g, target: 0 })).toBeNull();
    expect(readGoalSpec({ ...g, target: -5 })).toBeNull();
    expect(readGoalSpec({ ...g, target: 1.5 })).toBeNull();
    expect(readGoalSpec({ ...g, target: 2_147_483_648 })).toBeNull();
    expect(readGoalSpec({ metric: 'skill_level', key: 'Fishing', target: 1, baseline: null, startedAt: T0, autopilot: null })).toBeNull();
    expect(readGoalSpec({ metric: 'skill_level', key: 'Fishing', target: 100, baseline: null, startedAt: T0, autopilot: null })).toBeNull();
    const badAp = readGoalSpec({ ...g, autopilot: { ...g.autopilot!, script: '../bad name!' } });
    expect(badAp).not.toBeNull();
    expect(badAp!.autopilot).toBeNull();
  });
});

describe('goalProgress', () => {
  test('is null without state or with an unknown skill', () => {
    expect(goalProgress(spec({}), null, null)).toBeNull();
    expect(goalProgress(spec({ metric: 'skill_xp', key: 'Mining' }), state(), null)).toBeNull();
  });

  test('counts items in the inventory and the last seen bank, by exact name in any case', () => {
    const p = goalProgress(spec({}), state(), { items: [{ name: 'shark', count: 320 }, { name: 'Raw shark', count: 99 }] }, T0);
    expect(p).toEqual({ current: 340, target: 500, pct: 68, met: false });
  });

  test('an open bank in the state wins over the seen bank', () => {
    const s = state({ bank: { isOpen: true, items: [{ name: 'Shark', count: 30 }] } });
    expect(goalProgress(spec({}), s, { items: [{ name: 'Shark', count: 999 }] }, T0)?.current).toBe(50);
  });

  test('coins add inventory and bank', () => {
    expect(goalProgress(spec({ metric: 'coins', key: 'Coins', target: 2_000 }), state(), { items: [{ name: 'Coins', count: 500 }] }, T0))
      .toEqual({ current: 1_500, target: 2_000, pct: 75, met: false });
  });

  test('a skill level shows the level and measures the percent in XP', () => {
    const p = goalProgress(spec({ metric: 'skill_level', key: 'Fishing', target: 99 }), state(), null, T0)!;
    expect(p.current).toBe(60);
    expect(p.pct).toBe(6);
    expect(p.met).toBe(false);
  });

  test('a met goal is 100%, and an unmet one stays at most 99%', () => {
    expect(goalProgress(spec({ target: 20 }), state(), null, T0)).toEqual({ current: 20, target: 20, pct: 100, met: true });
    expect(goalProgress(spec({ target: 21 }), state(), null, T0)?.pct).toBe(95);
    expect(goalProgress(spec({ target: 20_000 }), state({ inventory: [{ name: 'Shark', count: 19_999 }] }), null, T0)?.pct).toBe(99);
  });

  test('the ETA follows the rate since the baseline', () => {
    // 100 sharks in 1 hour from a baseline of 240: 160 left is 1.6 hours.
    const g = spec({ baseline: 240 });
    const p = goalProgress(g, state(), { items: [{ name: 'Shark', count: 320 }] }, T0 + HOUR)!;
    expect(p.etaMs).toBe(Math.round(1.6 * HOUR));
    expect(goalProgress(spec({ baseline: 340 }), state(), { items: [{ name: 'Shark', count: 320 }] }, T0 + HOUR)?.etaMs).toBeUndefined();
    // skill_level where XP already exceeds targetValue must not emit negative/zero etaMs.
    const lvl = spec({ metric: 'skill_level', key: 'Fishing', target: 60, baseline: 1_000 });
    const lvlState = state({ skills: [{ name: 'Fishing', baseLevel: 59, experience: xpForLevel(60) + 500 }] });
    expect(goalProgress(lvl, lvlState, null, T0 + HOUR)?.etaMs).toBeUndefined();
  });

  test('goalBaseline stores XP for a skill level goal', () => {
    expect(goalBaseline(spec({ metric: 'skill_level', key: 'Fishing', target: 99 }), state(), null)).toBe(66_193);
    expect(goalBaseline(spec({}), null, null)).toBeNull();
  });
});

describe('text helpers', () => {
  test('progressBar draws ten cells', () => {
    expect(progressBar(68)).toBe('▓▓▓▓▓▓▓░░░ 68%');
    expect(progressBar(0)).toBe('░░░░░░░░░░ 0%');
    expect(progressBar(100)).toBe('▓▓▓▓▓▓▓▓▓▓ 100%');
    expect(progressBar(140)).toBe('▓▓▓▓▓▓▓▓▓▓ 100%');
  });

  test('shortDuration rounds to minutes, hours or days', () => {
    expect(shortDuration(10_000)).toBe('1m');
    expect(shortDuration(45 * 60_000)).toBe('45m');
    expect(shortDuration(2 * HOUR)).toBe('2h');
    expect(shortDuration(72 * HOUR)).toBe('3d');
  });

  test('goalSummary names the progress, the autopilot and the ETA', () => {
    const g = spec({ autopilot: { script: 'shark-combo', timeoutS: 900, maxHours: 12, startedAt: T0, runs: 7, failures: 0 } });
    expect(goalSummary('500 cooked sharks', g, { current: 340, target: 500, pct: 68, met: false, etaMs: 2 * HOUR }))
      .toBe('500 cooked sharks — 340/500 (68%), autopilot shark-combo run 7, ETA ~2h');
    expect(goalSummary(null, spec({}), null)).toBe('500 Shark — progress unknown (target 500)');
  });
});

describe('the quests metric', () => {
  // Quest-complete events at these times; the counter counts the ones at or after `since`.
  const questTimes = [T0 - HOUR, T0 + HOUR, T0 + 2 * HOUR];
  const counters = { questsSince: (since: number) => questTimes.filter(t => t >= since).length };

  test('needs no key, and an autopilot stays optional', () => {
    expect(parseGoalInput({ metric: 'quests', target: 5 }, T0, 900))
      .toEqual({ metric: 'quests', key: 'Quests', target: 5, baseline: null, startedAt: T0, autopilot: null });
    expect(parseGoalInput({ metric: 'quests', key: 'anything', target: 2 }, T0, 900)?.key).toBe('Quests');
    expect(readGoalSpec(JSON.parse(JSON.stringify(parseGoalInput({ metric: 'quests', target: 5 }, T0, 900)))))
      .toMatchObject({ metric: 'quests', target: 5, autopilot: null });
  });

  test('counts the quests finished since the goal was set, with or without game state', () => {
    const g = spec({ metric: 'quests', key: 'Quests', target: 5, baseline: 0 });
    expect(goalProgress(g, null, null, T0 + 2 * HOUR, counters)).toMatchObject({ current: 2, target: 5, pct: 40, met: false });
    expect(goalProgress(g, state(), null, T0 + 2 * HOUR, counters)?.current).toBe(2);
    expect(goalProgress({ ...g, target: 2 }, null, null, T0 + 2 * HOUR, counters)).toMatchObject({ current: 2, pct: 100, met: true });
    // 2 quests in 2 hours from a baseline of 0: 3 left is 3 hours.
    expect(goalProgress(g, null, null, T0 + 2 * HOUR, counters)?.etaMs).toBe(3 * HOUR);
  });

  test('without a counter the progress is unknown', () => {
    const g = spec({ metric: 'quests', key: 'Quests', target: 5 });
    expect(goalProgress(g, state(), null, T0)).toBeNull();
    expect(goalBaseline(g, state(), null)).toBeNull();
    expect(goalBaseline({ ...g, startedAt: T0 + 3 * HOUR }, null, null, counters)).toBe(0);
  });

  test('names the target in quests', () => {
    expect(goalTarget(spec({ metric: 'quests', key: 'Quests', target: 5 }))).toBe('5 quests');
    expect(goalTarget(spec({ metric: 'quests', key: 'Quests', target: 1 }))).toBe('1 quest');
  });
});
