import type { AgentDeps } from './types';
import { jobWentWell } from './tools';

type Tile = { x: number; z: number };
const tile = (p: Tile) => `(${p.x}, ${p.z})`;

const walkStart = /^(?:(?:can|could|would) you\s+)?(?:please\s+)?walk\b\s*(?:to\b\s*)?/i;
const noRun = /\b(?:walk(?:ing)? only|no running|without running|don['’]t run|do not run)\b/i;

// Keep this restriction even if the instruction isn't a standalone route.
export function requiresWalkMode(text: string): boolean {
  return walkStart.test(text.trim()) && noRun.test(text);
}

// walk_route ends the whole instruction. Only offer it for bare coordinates
// or an explicit walk-only itinerary. Let the agent handle approaches and tasks.
export function requestedWalk(text: string): Tile[] | null {
  text = text.trim();
  const start = text.match(walkStart);
  if (!start) return null;
  const strict = requiresWalkMode(text);
  const pairs = [...text.matchAll(/\(\s*(\d{1,5})\s*,\s*(\d{1,5})\s*\)/g)];
  if (!pairs.length || pairs.length > 8) return null;
  let previous = start[0].length;
  for (const [i, pair] of pairs.entries()) {
    let label = text.slice(previous, pair.index).trim();
    if (i) {
      const separator = label.match(/^(?:via\b|then\b|,)\s*/i);
      if (!separator) return null;
      label = label.slice(separator[0].length);
    }
    if (label && (!strict || !/^[\w '’-]+$/.test(label) ||
      /\b(?:near|around|by|and|then|if|after|before|unless|until|via)\b/i.test(label))) return null;
    previous = pair.index + pair[0].length;
  }
  const tail = text.slice(previous).replace(new RegExp(noRun, 'gi'), '');
  for (const sentence of tail.split(/[.!?;\n]+/)) {
    const clause = sentence.replace(/^[\s,]+|[\s,]+$/g, '');
    if (!clause || /^(?:stop|stay) (?:there|on the exact tile)$/i.test(clause)) continue;
    if (strict && !/\b(?:and|then|if|after|before|unless|until)\b/i.test(clause) &&
      /^(?:(?:stop|stay) (?:at|on|outside)|don['’]t|do not) [\w ,'’-]+$/i.test(clause)) continue;
    return null;
  }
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
      Math.min(maxS * 1000, leftMs()), signal, { args: point },
    );
    const actual = deps.playerPos?.();
    if (!jobWentWell(result) || !actual || actual.x !== point.x || actual.z !== point.z) {
      const where = actual ? `The current position is ${tile(actual)}.` : 'The current position is unavailable.';
      const reason = result.timedOut ? 'The walk timed out.' : walkFailure(result.output);
      const summary = [`I couldn't verify the walk to ${dest} (${leg}).`, reason, where].filter(Boolean).join(' ');
      return { ok: false, summary };
    }
    reached.push(dest);
    deps.onProgress(`📍 Reached ${dest} · ${leg}`);
  }
  return { ok: true, summary: `Reached ${reached.at(-1)} one tile at a time.` +
    (reached.length > 1 ? ` Passed through ${reached.slice(0, -1).join(' → ')}.` : '') };
}

// Only include known helper outcomes in a public receipt, never arbitrary job output.
function walkFailure(output: string): string {
  const reason = output.match(/"reason"\s*:\s*"([^"]+)"/)?.[1];
  switch (reason) {
    case 'No path to the exact tile': return 'The map has no complete path to that tile.';
    case 'Path exceeds job time': return 'The path needs more time than this job allows.';
    case 'Path enters the Wilderness': return 'The path enters the Wilderness.';
    case 'Step blocked': return 'A step was blocked.';
    default: return '';
  }
}
