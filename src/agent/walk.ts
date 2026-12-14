import type { AgentDeps } from './types';
import { jobWentWell } from './tools';

type Tile = { x: number; z: number };
const tile = (p: Tile) => `(${p.x}, ${p.z})`;

// Offer a bounded walk for direct coordinate requests. The model must still
// choose the action, so a conditional request never moves the account by parsing alone.
export function requestedWalk(text: string): Tile[] | null {
  if (!/^(?:(?:can|could|would) you\s+)?(?:please\s+)?walk\b/i.test(text.trim())) return null;
  const pairs = [...text.matchAll(/\(\s*(\d{1,5})\s*,\s*(\d{1,5})\s*\)/g)];
  if (!pairs.length || pairs.length > 8) return null;
  const points = pairs.map(m => ({ x: Number(m[1]), z: Number(m[2]) }));
  if (points.some(p => p.x < 1 || p.x >= 16384 || p.z < 1 || p.z >= 16384)) return null;
  // "Walk to A via B, C" visits B and C first. "Walk to B then A" is already ordered.
  if (pairs[1] && /\bvia\b/i.test(text.slice(pairs[0].index, pairs[1].index))) points.push(points.shift()!);
  return points;
}

export async function walkRoute(
  deps: AgentDeps, points: Tile[], signal: AbortSignal, leftMs: () => number, maxS: number,
) {
  const reached: string[] = [];
  for (const point of points) {
    if (signal.aborted || deps.spend.overCap() || leftMs() <= 0) return { ok: false, summary: 'Walk interrupted.' };
    const dest = tile(point);
    const leg = `${reached.length + 1}/${points.length}`;
    deps.onProgress(`🚶 Walking to ${dest} · ${leg}`);
    const result = await deps.runJob(
      'return await helpers.walkExact(sdk, args, typeof protections === "undefined" ? undefined : protections);',
      Math.min(180_000, maxS * 1000, leftMs()), signal, { args: point },
    );
    const actual = deps.playerPos?.();
    if (!jobWentWell(result) || !actual || actual.x !== point.x || actual.z !== point.z) {
      const where = actual ? `The current position is ${tile(actual)}.` : 'The current position is unavailable.';
      return { ok: false, summary: `I couldn't verify the walk to ${dest} (${leg}). ${where}` };
    }
    reached.push(dest);
    deps.onProgress(`📍 Reached ${dest} · ${leg}`);
  }
  return { ok: true, summary: `Reached ${reached.at(-1)} one tile at a time.` +
    (reached.length > 1 ? ` Passed through ${reached.slice(0, -1).join(' → ')}.` : '') };
}
