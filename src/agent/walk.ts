import type { AgentDeps } from './types';
import { jobWentWell } from './tools';

type Tile = { x: number; z: number };
const tile = (p: Tile) => `(${p.x}, ${p.z})`;

const walkStart = /^(?:(?:can|could|would) you\s+)?(?:please\s+)?walk\b\s*(?:to\b\s*)?/i;
// "without running into the wizards" and "don't run out of feathers" are no limits on how to move.
const noRun = /\b(?:walk(?:ing)? only|(?:no running|without running|don['’]t run|do not run)(?!\s+(?:into|out|low|away|past|across|over)\b))\b/i;

// Keep this restriction even if the instruction isn't a standalone route.
export function requiresWalkMode(text: string): boolean {
  return walkStart.test(text.trim()) && noRun.test(text);
}

type Step = Tile & { gate?: boolean };
type WalkPlan = { steps: Step[]; closeBank?: boolean; dialogueRoute?: boolean };

const validTile = (p: Tile) => p.x > 0 && p.x < 16384 && p.z > 0 && p.z < 16384;

// A guarded crossing is an interaction, never a waypoint. Consume every clause
// or decline the terminal tool. Only the east Varrock search has a known protocol.
function guardedWalk(text: string): WalkPlan | null {
  const clauses = text.toLowerCase().replaceAll('’', "'").replace(/\s+/g, ' ')
    .replace(/\(\s*(\d+)\s*,\s*(\d+)\s*\)/g, '($1,$2)')
    .replace(/^(?:(?:can|could|would) you )?(?:please )?/, '')
    .split(/[.!?;]+|,? (?:and )?then |, (?=open )/).map(c => c.trim()).filter(Boolean);
  const steps: Step[] = [];
  let destination: Tile | undefined;
  let closeBank = false;
  let crossed = false;
  const point = (m: RegExpExecArray) => ({ x: Number(m[1]), z: Number(m[2]) });
  for (const [i, clause] of clauses.entries()) {
    const header = /^walk (?:back to |(?:back )?to (?:my |the )?(?:exact )?(?:original |starting )?tile )\((\d+),(\d+)\)(?: on foot only)?(?: and verify the coordinates)?$/.exec(clause);
    if (i === 0 && header) { destination = point(header); continue; }
    if (clause === 'close the bank first' && !steps.length && !closeBank) { closeBank = true; continue; }
    const leg = /^walk (?:back )?to \((\d+),(\d+)\)( immediately west of the varrock gate)?(?: on foot only)?$/.exec(clause);
    if (leg) {
      const p = point(leg);
      if (leg[3] && (p.x !== 3263 || ![3405, 3406].includes(p.z))) return null;
      steps.push(p);
      continue;
    }
    const gate = /^open the (?:varrock )?gate at \((\d+),(\d+)\) once and continue through the guard's search dialogue(?: until you are across)?$/.exec(clause);
    if (gate && !crossed) {
      const p = point(gate);
      const prev = steps.at(-1);
      if (p.x !== 3264 || ![3405, 3406].includes(p.z) || prev?.x !== p.x - 1 || prev.z !== p.z) return null;
      steps.push({ ...p, gate: true });
      crossed = true;
      continue;
    }
    if (clause === "only click continue on the guard's dialogue" || clause === 'i have no vials that can be confiscated') continue;
    if (/^no (?:teleports|item use|trading|combat|other actions)(?:(?:, | or | and )(?:teleports|item use|trading|combat|other actions))*$/.test(clause)) continue;
    return null;
  }
  const end = steps.at(-1);
  if (!crossed || !end || end.gate || steps.length > 8 || !steps.every(validTile)) return null;
  if (destination && (end.x !== destination.x || end.z !== destination.z)) return null;
  return { steps, closeBank };
}

// walk_route ends the whole instruction. Do not consume approaches or unrelated tasks.
export function requestedWalk(text: string): WalkPlan | null {
  text = text.trim();
  const start = text.match(walkStart);
  if (!start) return null;
  if (/\bgate\b/i.test(text) && /\bopen\b/i.test(text)) return guardedWalk(text);
  const strict = requiresWalkMode(text);
  const pairs = [...text.matchAll(/\(\s*(\d{1,5})\s*,\s*(\d{1,5})\s*\)/g)];
  if (!pairs.length || pairs.length > 8) return null;
  const points: Tile[] = [];
  let via: Tile | undefined;
  let previous = start[0].length;
  for (const [i, pair] of pairs.entries()) {
    let label = text.slice(previous, pair.index).trim();
    if (i) {
      const separator = label.match(/^(?:via\b|[,.;]?\s*(?:and\s+)?then\b|[,.;])\s*(?:walk\s+(?:back\s+)?to(?:\s+|$))?/i);
      if (!separator) return null;
      // A via clause belongs to the preceding destination, not the whole itinerary.
      if (/^via\b/i.test(separator[0])) {
        if (via) return null;
        via = points.pop();
      } else if (via && /\b(?:then|walk)\b|[.;]/i.test(separator[0])) {
        points.push(via);
        via = undefined;
      }
      label = label.slice(separator[0].length);
    }
    if (label && (!strict || !/^[\w '’-]+$/.test(label) ||
      /\b(?:not|don['’]?t|never|avoid(?:ing)?|skip|except|instead|without|near|around|by|and|then|if|after|before|unless|until|via|collect|pick|open|talk|use|buy|sell|deposit|withdraw|check|look|take|drop|equip|enter|climb)\b/i.test(label))) return null;
    points.push({ x: Number(pair[1]), z: Number(pair[2]) });
    previous = pair.index + pair[0].length;
  }
  const tail = text.slice(previous).replace(new RegExp(noRun, 'gi'), '');
  for (const sentence of tail.split(/[.!?;\n]+/)) {
    const clause = sentence.replace(/^[\s,]+|[\s,]+$/g, '');
    if (!clause || /^(?:(?:and |then )?stop|(?:stop|stay) (?:there|on the exact tile))$/i.test(clause)) continue;
    if (strict && !/\b(?:and|then|if|after|before|unless|until)\b/i.test(clause) &&
      /^(?:(?:stop|stay) (?:at|on|outside)|don['’]t|do not) [\w ,'’-]+$/i.test(clause)) continue;
    return null;
  }
  if (via) points.push(via);
  if (!points.every(validTile)) return null;
  return { steps: points };
}

export function walkDescription(plan: WalkPlan): string {
  const steps = plan.steps.map(p => p.gate
    ? 'open the gate at ' + tile(p) + ' once, click Continue only on the guard’s search and permission pages, verify crossing east'
    : 'walk to ' + tile(p));
  if (plan.closeBank) steps.unshift('close the bank if open');
  return 'Perform and verify the entire route on foot without running. In order, ' +
    steps.join(', then ') + '. No other actions. Ends this request. If unsafe or unsuitable, finish blocked.';
}

const closeBankFirst = `
if (sdk.getState()?.bank?.isOpen) await bot.closeBank();
if (sdk.getState()?.bank?.isOpen !== false) return helpers.fail("Bank closure not verified");
`;
// Only these fixed job bodies can verify a route. Keep protections enabled,
// but do not certify a no-other-actions walk if they had to intervene.
function legCode(gate: boolean, closeBank: boolean): string {
  const helper = gate ? 'crossGuardedGate' : 'walkExact';
  return `${closeBank ? closeBankFirst : ''}
const safety = typeof protections === "undefined" ? undefined : protections;
const result = await helpers.${helper}(sdk, args, safety);
const intervention = safety?.status();
if (intervention?.eats || intervention?.flees) return helpers.fail("Walk interrupted by protections");
return result;`;
}

export async function walkRoute(
  deps: AgentDeps, plan: WalkPlan, signal: AbortSignal, leftMs: () => number, maxS: number,
) {
  const reached: string[] = [];
  const start = deps.playerPos?.();
  const guarded = plan.steps.some(p => p.gate);
  if (guarded && (start?.level !== 0 || start.lifeId === undefined)) {
    return { ok: false, summary: 'I could not verify the starting floor and life at the gate.' };
  }
  for (const [i, point] of plan.steps.entries()) {
    if (signal.aborted || deps.spend.overCap() || leftMs() <= 0) return { ok: false, summary: 'Walk interrupted.' };
    const dest = tile(point);
    const leg = `${i + 1}/${plan.steps.length}`;
    deps.onProgress(point.gate ? `Checking the gate at ${dest} · ${leg}` : `🚶 Walking to ${dest} · ${leg}`);
    const code = legCode(!!point.gate, i === 0 && !!plan.closeBank);
    const args = { x: point.x, z: point.z, ...(plan.dialogueRoute ? { dialogueRoute: true } : {}) };
    const result = await deps.runJob(code, Math.min(maxS * 1000, leftMs()), signal, { args });
    const actual = deps.playerPos?.();
    const sameLife = actual && actual.level === start?.level && actual.lifeId === start?.lifeId;
    const arrived = point.gate
      ? actual?.x === point.x && (actual.z === 3405 || actual.z === 3406) &&
        /(?:^|\n)── Result ──\r?\nGuard search complete\r?(?:\n|$)/.test(result.output)
      : actual?.x === point.x && actual.z === point.z;
    if (!jobWentWell(result) || !sameLife || !arrived) {
      const where = actual ? `The current position is ${tile(actual)}.` : 'The current position is unavailable.';
      const reason = result.timedOut ? 'The walk timed out.' : walkFailure(result.output);
      const action = point.gate ? 'the guard search and crossing at' : 'the walk to';
      const summary = [`I couldn't verify ${action} ${dest} (${leg}).`, reason, where].filter(Boolean).join(' ');
      return { ok: false, summary };
    }
    reached.push(point.gate ? `the gate at ${dest} (opened once, guard search completed)` : dest);
    deps.onProgress(point.gate ? `Crossed the gate at ${dest} · ${leg}` : `📍 Reached ${dest} · ${leg}`);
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
    case 'Guard would confiscate a vial': return 'I stopped before the guard could confiscate a vial.';
    case 'Unexpected guard dialogue': return 'I stopped at an unexpected dialogue.';
    case 'Bank closure not verified': return 'I could not confirm the bank closed.';
    case 'Walk interrupted by protections': return 'Account protection intervened.';
    case 'Step blocked': return 'A step was blocked.';
    default: return '';
  }
}
