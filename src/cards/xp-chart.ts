// Builds the data of the XP chart card from stored skill samples: XP gained in each hour of a period,
// for the total and for the skills with the most XP gained.
import type { SkillSample } from '../discord/status-card';
import type { XpChartCard } from './templates';

const HOUR = 3_600_000;
const MAX_XP = 200_000_000;

const validXp = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const clampXp = (v: number): number => Math.max(0, Math.min(MAX_XP, Math.round(v)));

function skillXpAt(sorted: SkillSample[], t: number, skill: string, baseline: number): number {
  let xp: number | undefined;
  for (const x of sorted) {
    if (x.time > t) break;
    const v = x.skills[skill]?.xp;
    if (validXp(v)) xp = v;
  }
  return xp ?? baseline;
}

/**
 * XP gained per hour over the `hours` before `now`: the total and the top `top` skills.
 * Before the first sample the gain is 0. Returns null with fewer than 2 samples or no XP gained.
 */
export function xpChartData(samples: SkillSample[], now: number, hours = 24, top = 3): XpChartCard | null {
  if (!Number.isFinite(now) || !Number.isFinite(hours) || hours < 2 || !Number.isFinite(top) || top < 0) return null;
  const h = Math.min(25, Math.max(2, Math.floor(hours)));
  const topN = Math.min(3, Math.max(0, Math.floor(top)));
  const start = now - h * HOUR;
  if (!Number.isFinite(start) || Number.isNaN(new Date(now).getTime()) || Number.isNaN(new Date(start).getTime())) return null;
  const sorted = samples.filter((s) => Number.isFinite(s.time)).sort((a, b) => a.time - b.time);
  if (sorted.length < 2) return null;
  const edges = Array.from({ length: h + 1 }, (_, i) => start + i * HOUR);
  const names = new Set(sorted.flatMap((s) => Object.keys(s.skills)));
  const baselines = new Map<string, number>();
  for (const name of names) {
    for (const s of sorted) {
      const v = s.skills[name]?.xp;
      if (validXp(v)) { baselines.set(name, v); break; }
    }
  }
  const gains = (skill: string) => {
    const base = baselines.get(skill) ?? 0;
    return edges.slice(1).map((e, i) => clampXp(skillXpAt(sorted, e, skill, base) - skillXpAt(sorted, edges[i]!, skill, base)));
  };
  const skills = [...names]
    .map((name) => ({ name, values: gains(name) }))
    .map((s) => ({ ...s, sum: s.values.reduce((a, b) => a + b, 0) }))
    .filter((s) => s.sum > 0)
    .sort((a, b) => b.sum - a.sum || a.name.localeCompare(b.name));
  if (skills.length === 0) return null;
  const total = Array.from({ length: h }, (_, i) => clampXp(skills.reduce((sum, s) => sum + s.values[i]!, 0)));
  if (total.every((v) => v === 0)) return null;
  const labels = edges.slice(1).map((e) => String(new Date(e).getUTCHours()).padStart(2, '0'));
  return {
    title: `Last ${h} hours, UTC`,
    labels,
    series: [{ name: 'Total', values: total }, ...skills.slice(0, topN).map(({ name, values }) => ({ name, values }))],
  };
}
