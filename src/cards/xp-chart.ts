// Builds the data of the XP chart card from stored skill samples: XP gained in each hour of a period,
// for the total and for the skills with the most XP gained.
import type { SkillSample } from '../discord/status-card';
import type { XpChartCard } from './templates';

const HOUR = 3_600_000;
const MAX_XP = 200_000_000;

const validSkill = (k: { level: number; xp: number } | undefined): k is { level: number; xp: number } =>
  k !== undefined && typeof k.level === 'number' && Number.isFinite(k.level) && k.level >= 1 && typeof k.xp === 'number' && Number.isFinite(k.xp) && k.xp >= 0;

const clampXp = (v: number): number => Math.max(0, Math.min(MAX_XP, Math.round(v)));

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

  const skillIndex = new Map<string, number>();
  const skillNames: string[] = [];
  const baselines: number[] = [];
  for (const s of sorted) {
    for (const [name, k] of Object.entries(s.skills)) {
      if (!validSkill(k)) continue;
      if (!skillIndex.has(name)) {
        skillIndex.set(name, skillNames.length);
        skillNames.push(name);
        baselines.push(k.xp);
      }
    }
  }
  const numSkills = skillNames.length;
  if (numSkills === 0) return null;

  const edges = Array.from({ length: h + 1 }, (_, i) => start + i * HOUR);
  const cur = Float64Array.from(baselines);
  let p = 0;
  while (p < sorted.length && sorted[p]!.time <= edges[0]!) {
    for (const [name, k] of Object.entries(sorted[p]!.skills)) {
      if (!validSkill(k)) continue;
      const idx = skillIndex.get(name);
      if (idx !== undefined) cur[idx] = k.xp;
    }
    p++;
  }

  const prev = Float64Array.from(cur);
  const values: number[][] = Array.from({ length: numSkills }, () => new Array<number>(h).fill(0));
  const sums = new Float64Array(numSkills);
  const total = new Array<number>(h).fill(0);

  for (let i = 0; i < h; i++) {
    const end = edges[i + 1]!;
    while (p < sorted.length && sorted[p]!.time <= end) {
      for (const [name, k] of Object.entries(sorted[p]!.skills)) {
        if (!validSkill(k)) continue;
        const idx = skillIndex.get(name);
        if (idx !== undefined) cur[idx] = k.xp;
      }
      p++;
    }
    let hourTotal = 0;
    for (let s = 0; s < numSkills; s++) {
      const gain = clampXp(cur[s]! - prev[s]!);
      values[s]![i] = gain;
      sums[s]! += gain;
      hourTotal += gain;
      prev[s] = cur[s]!;
    }
    total[i] = clampXp(hourTotal);
  }

  const ranked = Array.from({ length: numSkills }, (_, idx) => idx)
    .filter((idx) => sums[idx]! > 0)
    .sort((a, b) => sums[b]! - sums[a]! || skillNames[a]!.localeCompare(skillNames[b]!));
  if (ranked.length === 0 || total.every((v) => v === 0)) return null;
  const labels = edges.slice(1).map((e) => String(new Date(e).getUTCHours()).padStart(2, '0'));
  return {
    title: `Last ${h} hours, UTC`,
    labels,
    series: [
      { name: 'Total', values: total },
      ...ranked.slice(0, topN).map((idx) => ({ name: skillNames[idx]!, values: values[idx]! })),
    ],
  };
}
