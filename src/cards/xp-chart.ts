// Builds the data of the XP chart card from stored skill samples: XP gained in each hour of a period,
// for the total and for the skills with the most XP gained.
import type { SkillSample } from '../discord/status-card';
import type { XpChartCard } from './templates';

const HOUR = 3_600_000;

function skillXpAt(sorted: SkillSample[], t: number, skill: string, baseline: number): number {
  let xp: number | undefined;
  for (const x of sorted) {
    if (x.time > t) break;
    const v = x.skills[skill]?.xp;
    if (v !== undefined) xp = v;
  }
  return xp ?? baseline;
}

/**
 * XP gained per hour over the `hours` before `now`: the total and the top `top` skills.
 * Before the first sample the gain is 0. Returns null with fewer than 2 samples or no XP gained.
 */
export function xpChartData(samples: SkillSample[], now: number, hours = 24, top = 3): XpChartCard | null {
  if (samples.length < 2 || !Number.isFinite(hours) || hours < 2 || !Number.isFinite(top) || top < 0) return null;
  const h = Math.min(25, Math.max(2, Math.floor(hours)));
  const topN = Math.min(3, Math.max(0, Math.floor(top)));
  const sorted = [...samples].sort((a, b) => a.time - b.time);
  const start = now - h * HOUR;
  const edges = Array.from({ length: h + 1 }, (_, i) => start + i * HOUR);
  const names = new Set(sorted.flatMap((s) => Object.keys(s.skills)));
  const baselines = new Map<string, number>();
  for (const name of names) {
    for (const s of sorted) {
      const v = s.skills[name]?.xp;
      if (v !== undefined) { baselines.set(name, v); break; }
    }
  }
  const gains = (skill: string) => {
    const base = baselines.get(skill) ?? 0;
    return edges.slice(1).map((e, i) => Math.max(0, skillXpAt(sorted, e, skill, base) - skillXpAt(sorted, edges[i]!, skill, base)));
  };
  const skills = [...names]
    .map((name) => ({ name, values: gains(name) }))
    .map((s) => ({ ...s, sum: s.values.reduce((a, b) => a + b, 0) }))
    .filter((s) => s.sum > 0)
    .sort((a, b) => b.sum - a.sum || a.name.localeCompare(b.name));
  if (skills.length === 0) return null;
  const total = Array.from({ length: h }, (_, i) => skills.reduce((sum, s) => sum + s.values[i]!, 0));
  if (total.every((v) => v === 0)) return null;
  const labels = edges.slice(1).map((e) => String(new Date(e).getUTCHours()).padStart(2, '0'));
  return {
    title: `Last ${h} hours, UTC`,
    labels,
    series: [{ name: 'Total', values: total }, ...skills.slice(0, topN).map(({ name, values }) => ({ name, values }))],
  };
}
