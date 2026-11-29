import { describe, expect, test } from 'bun:test';
import { validateCardData } from './templates';
import { xpChartData } from './xp-chart';

const H = 3_600_000;
const NOW = Date.UTC(2026, 10, 27, 12, 0, 0);
const s = (h: number, wc: number, fm: number, at = 100) => ({
  time: NOW - h * H,
  skills: { Woodcutting: { level: 30, xp: wc }, Firemaking: { level: 20, xp: fm }, Attack: { level: 5, xp: at } },
});

describe('xpChartData', () => {
  test('XP per hour for the total and the top skills, as valid card data', () => {
    const d = xpChartData([s(24, 0, 0), s(2, 1_000, 0), s(1, 3_000, 500), s(0, 3_000, 800)], NOW)!;
    expect(d.labels).toHaveLength(24);
    expect(d.labels.at(-1)).toBe('12');
    expect(d.series.map((x) => x.name)).toEqual(['Total', 'Woodcutting', 'Firemaking']);
    expect(d.series[0]!.values.slice(-3)).toEqual([1_000, 2_500, 300]);
    expect(d.series[1]!.values.slice(-3)).toEqual([1_000, 2_000, 0]);
    expect(d.series[0]!.values.reduce((a, b) => a + b, 0)).toBe(3_800);
    expect(validateCardData('xp_chart', d)).toEqual(d);
  });

  test('at most 3 skills; the gain is 0 before the first sample', () => {
    const first = s(3, 0, 0, 0);
    const last = { ...s(0, 30, 20, 10) };
    last.skills = { ...last.skills, Mining: { level: 1, xp: 5 } } as typeof last.skills;
    const d = xpChartData([first, last], NOW)!;
    expect(d.series.map((x) => x.name)).toEqual(['Total', 'Woodcutting', 'Firemaking', 'Attack']);
    expect(d.series[0]!.values.slice(0, 20).every((v) => v === 0)).toBe(true);
  });

  test('null without 2 samples or without XP gained', () => {
    expect(xpChartData([s(1, 0, 0)], NOW)).toBeNull();
    expect(xpChartData([s(2, 5, 5), s(1, 5, 5)], NOW)).toBeNull();
  });

  test('the card rejects a series that does not have one value per label, and no series', () => {
    expect(() => validateCardData('xp_chart', { title: 't', labels: ['a', 'b'], series: [{ name: 'Total', values: [1] }] })).toThrow();
    expect(() => validateCardData('xp_chart', { title: 't', labels: ['a', 'b'], series: [] })).toThrow();
  });

  test('clamps hours/top to card limits and avoids spike when a skill appears mid-window', () => {
    const first = { time: NOW - 2 * H, skills: { Woodcutting: { level: 30, xp: 1_000 } } };
    const second = { time: NOW - H, skills: { Woodcutting: { level: 30, xp: 1_100 }, Mining: { level: 50, xp: 100_000 } } };
    const third = { time: NOW, skills: { Woodcutting: { level: 30, xp: 1_200 }, Mining: { level: 50, xp: 100_050 } } };
    const d = xpChartData([first, second, third], NOW, 40, 10)!;
    expect(d.labels).toHaveLength(25);
    expect(d.series.length).toBeLessThanOrEqual(4);
    expect(d.series[0]!.values.reduce((a, b) => a + b, 0)).toBe(250);
    expect(validateCardData('xp_chart', d)).toEqual(d);
  });

  test('rejects invalid now/start dates and filters invalid sample times or xp values', () => {
    expect(xpChartData([s(1, 0, 0), s(0, 100, 0)], Number.NaN)).toBeNull();
    expect(xpChartData([s(1, 0, 0), s(0, 100, 0)], 1e20)).toBeNull();
    // Only 1 finite-time sample remains after filtering NaN time -> null.
    expect(xpChartData([
      { time: Number.NaN, skills: { Attack: { level: 1, xp: 0 } } },
      { time: NOW, skills: { Attack: { level: 1, xp: 100 } } },
    ], NOW)).toBeNull();
    // Ignores negative / non-finite xp, rounds fractional gains, and clamps to 200_000_000.
    const d = xpChartData([
      { time: NOW - 2 * H, skills: { Attack: { level: 1, xp: 10 }, Woodcutting: { level: 1, xp: -5 }, Mining: { level: 1, xp: Number.POSITIVE_INFINITY } } },
      { time: NOW - H, skills: { Attack: { level: 1, xp: 20.6 }, Woodcutting: { level: 1, xp: 50 } } },
      { time: NOW, skills: { Attack: { level: 99, xp: 300_000_000 } } },
    ], NOW)!;
    expect(d).not.toBeNull();
    expect(d.series[0]!.values.every(v => Number.isInteger(v) && v >= 0 && v <= 200_000_000)).toBe(true);
    expect(validateCardData('xp_chart', d)).toEqual(d);
  });

  test('ignores uninitialized skill entries (level < 1) and matches across many samples', () => {
    const samples = [
      { time: NOW - 3 * H, skills: { Attack: { level: 0, xp: 0 }, Mining: { level: 1, xp: 0 } } },
      { time: NOW - 2 * H, skills: { Attack: { level: 50, xp: 101_333 }, Mining: { level: 1, xp: 100 } } },
      { time: NOW - H, skills: { Attack: { level: 50, xp: 101_833 }, Mining: { level: 2, xp: 200 } } },
      { time: NOW, skills: { Attack: { level: 0, xp: 0 }, Mining: { level: 2, xp: 250 } } },
    ];
    const d = xpChartData(samples, NOW, 4)!;
    // Attack started at 101_333 (level 0 entry at -3h ignored, trailing level 0 at NOW ignored) -> +500 XP; Mining -> +250 XP.
    expect(d.series.map((x) => x.name)).toEqual(['Total', 'Attack', 'Mining']);
    expect(d.series[1]!.values.reduce((a, b) => a + b, 0)).toBe(500);
    expect(d.series[2]!.values.reduce((a, b) => a + b, 0)).toBe(250);
  });
});
