import { BANKS } from '../shared/regions';
import type { AgentDeps } from './types';
import { jobWentWell } from './tools';
import { walkRoute } from './walk';

type Step =
  | { kind: 'walk'; x: number; z: number; bank?: string }
  | { kind: 'exit' | 'open' | 'close' }
  | { kind: 'deposit' | 'withdraw' | 'equip' | 'unequip'; item: string; amount: number };

// Only offer a terminal tool when the complete request has an ordered meaning.
// The model chooses whether to use it, but cannot supply new steps or arguments.
export function requestedSteps(request: string): Step[] | null {
  const text = request.toLowerCase().replaceAll('’', "'").trim().replace(/\s+/g, ' ')
    .replace(/^(?:(?:can|could|would) you )?(?:please )?/, '')
    .replace(/\(\s*(\d+)\s*,\s*(\d+)\s*\)/g, '($1,$2)');
  const limits = /\. no (?:transfers|teleports|trades|item use|combat|other actions)(?:(?:, | or | and )(?:transfers|teleports|trades|item use|combat|other actions))*[.!]?$/.exec(text);
  const clauses = text.slice(0, limits?.index).split(/[.!?;]+|,? (?:and )?then |, | and /).map(c => c.trim()).filter(Boolean);
  const steps: Step[] = [];
  let leaveOpen = false;
  let stop = false;
  for (const clause of clauses) {
    if (clause === 'stop' || clause === 'stop there') { stop = true; continue; }
    if (stop || leaveOpen) return null;
    if (clause === 'leave it open' && steps.at(-1)?.kind === 'open') { leaveOpen = true; continue; }
    const walk = /^walk(?: on foot)? to (?:the )?(.+?) bank( using the westbound exit of the nearby varrock gate)?$/.exec(clause);
    if (walk) {
      const bank = BANKS.find(b => b.name.toLowerCase() === walk[1]);
      if (!bank || bank.plane !== 0) return null;
      if (walk[2]) {
        if (bank.name !== 'Varrock East') return null;
        steps.push({ kind: 'walk', x: 3264, z: 3405 }, { kind: 'exit' });
      }
      steps.push({ kind: 'walk', bank: bank.name, x: bank.x, z: bank.z });
      continue;
    }
    const tile = /^walk to \((\d{1,5}),(\d{1,5})\)$/.exec(clause);
    if (tile) {
      const x = Number(tile[1]), z = Number(tile[2]);
      if (!x || !z || x >= 16384 || z >= 16384) return null;
      steps.push({ kind: 'walk', x, z });
      continue;
    }
    if (/^open (?:the )?bank$/.test(clause)) { steps.push({ kind: 'open' }); continue; }
    if (/^close (?:the )?bank$/.test(clause)) { steps.push({ kind: 'close' }); continue; }
    const transfer = /^(deposit|bank|withdraw) ([1-9]\d{0,8}) (.+)$/.exec(clause);
    const gear = /^(equip|wear|put on|unequip|take off|remove) (?:the |my )?(.+)$/.exec(clause);
    const item = transfer?.[3] ?? gear?.[2];
    if (!item || !/^[a-z0-9][a-z0-9 '()-]{0,59}$/.test(item) ||
        /\b(?:if|unless|until|after|before|except|with|without|or|no|not|only|at|from|to|it|them)\b/.test(item)) return null;
    if (transfer) steps.push({ kind: transfer[1] === 'withdraw' ? 'withdraw' : 'deposit', item, amount: Number(transfer[2]) });
    else steps.push({ kind: /^(equip|wear|put on)$/.test(gear![1]!) ? 'equip' : 'unequip', item, amount: 1 });
  }
  if (steps.length < 2 || steps.length > 8 || !steps.some(s => s.kind !== 'walk' && s.kind !== 'exit')) return null;
  if (limits && steps.some(s => 'item' in s)) return null;
  return steps;
}

function label(s: Step): string {
  if (s.kind === 'walk') return 'walk to ' + (s.bank ? s.bank + ' bank' : '(' + s.x + ', ' + s.z + ')');
  if (s.kind === 'exit') return 'exit the Varrock gate westward';
  if ('item' in s) return s.kind + ' ' + (s.kind === 'deposit' || s.kind === 'withdraw' ? s.amount + ' ' : '') + s.item;
  return s.kind + ' the bank';
}

export function stepsDescription(steps: Step[]): string {
  return 'Execute and verify the full request in this order, then stop. No other actions. ' +
    steps.map(label).join(', then ') + '. Walking is on foot. Use only if all steps and limits match, otherwise finish blocked.';
}

type Stock = readonly { id: number; name: string; count: number }[];
type State = NonNullable<ReturnType<NonNullable<AgentDeps['interactionState']>>>;
const count = (items: Stock, id: number) => items.reduce((n, i) => n + (i.id === id ? i.count : 0), 0);

function resolveItem(items: Stock, name: string, amount: number): number | null {
  const ids = new Set<number>();
  for (const i of items) {
    const key = i.name.toLowerCase();
    if (key === name || key + 's' === name || (/\b(?:coins|logs)$/.test(key) && key === name + 's')) ids.add(i.id);
  }
  const [id] = ids;
  return ids.size === 1 && id !== undefined && count(items, id) >= amount ? id : null;
}

// Require equal and opposite movements, including when later steps restore
// the initial totals. No stale saved bank or model-generated text participates.
function matchesDelta(before: Stock, after: Stock, id?: number, amount = 0): boolean {
  const delta = new Map<number, number>();
  for (const i of before) delta.set(i.id, (delta.get(i.id) ?? 0) - i.count);
  for (const i of after) delta.set(i.id, (delta.get(i.id) ?? 0) + i.count);
  if (id !== undefined) delta.set(id, (delta.get(id) ?? 0) - amount);
  return [...delta.values()].every(v => v === 0);
}

function verified(s: Step, a: State, b: State, id?: number): boolean {
  const p = b.player;
  if (!p || !a.player || p.lifeId !== a.player.lifeId || p.level !== a.player.level ||
      p.isDead || p.combat?.inCombat || !b.inGame) return false;
  if ('item' in s) {
    const n = s.kind === 'withdraw' || s.kind === 'unequip' ? s.amount : -s.amount;
    if (id === undefined || !matchesDelta(a.inventory, b.inventory, id, n)) return false;
    if (s.kind === 'deposit' || s.kind === 'withdraw') {
      return a.bank.isOpen && b.bank.isOpen && matchesDelta(a.bank.items, b.bank.items, id, -n) &&
        matchesDelta(a.equipment, b.equipment);
    }
    return !a.bank.isOpen && !b.bank.isOpen && matchesDelta(a.equipment, b.equipment, id, -n);
  }
  if (!matchesDelta(a.inventory, b.inventory) || !matchesDelta(a.equipment, b.equipment)) return false;
  if (s.kind === 'open') return !a.bank.isOpen && b.bank.isOpen;
  if (s.kind === 'close') return a.bank.isOpen && !b.bank.isOpen;
  if (s.kind === 'exit') return p.worldX === 3263 && p.worldZ === 3405 && !b.bank.isOpen;
  return s.kind === 'walk' && p.worldX === s.x && p.worldZ === s.z && !b.bank.isOpen;
}

// Item names never become code or regular expressions. Resolve a unique ID
// against the observed source and look up its current slot inside the job.
const actionCode = `
const s = sdk.getState();
if (!s?.player || s.player.isDead || s.player.combat?.inCombat || s.dialog?.isOpen) return helpers.fail("Unsafe interaction");
let r;
if (args.kind === 'open') r = await bot.openBank();
else if (args.kind === 'close') r = await bot.closeBank();
else if (args.kind === 'exit') r = await helpers.exitVarrockGate(sdk);
else {
  const bank = args.kind === 'deposit' || args.kind === 'withdraw';
  if (s.bank.isOpen !== bank) return helpers.fail("Bank state changed");
  const source = args.kind === 'withdraw' ? s.bank.items : args.kind === 'unequip' ? s.equipment : s.inventory;
  const item = source.find(i => i.id === args.id);
  if (!item) return helpers.fail("Item missing");
  if (args.kind === 'deposit') r = await bot.depositItem(item, args.amount);
  else if (args.kind === 'withdraw') r = await bot.withdrawItem(item, args.amount);
  else if (args.kind === 'equip') r = await bot.equipItem(item);
  else if (args.kind === 'unequip') r = await bot.unequipItem(item);
}
if (!r?.success) return helpers.fail("Interaction failed");
await sdk.waitForTicks(3);
const safety = protections.status();
if (safety.eats || safety.flees) return helpers.fail("Account protection intervened");
return "Step complete";`;

export async function runSteps(deps: AgentDeps, steps: Step[], signal: AbortSignal, leftMs: () => number, maxS: number) {
  const completed: string[] = [];
  let bank: Extract<Step, { kind: 'walk' }> | undefined;
  for (const [i, step] of steps.entries()) {
    const stop = () => ({ ok: false, summary: 'Stopped at step ' + (i + 1) + ' of ' + steps.length +
      '. I could not verify “' + label(step) + '”.' + (completed.length ? ' Verified earlier: ' + completed.join(', then ') + '.' : '') });
    if (signal.aborted || deps.spend.overCap() || leftMs() <= 0) return stop();
    const a = deps.interactionState?.();
    if (!a?.inGame || !a.player || a.player.isDead || a.player.combat?.inCombat || a.player.lifeId === undefined) return stop();
    deps.onProgress('Step ' + (i + 1) + '/' + steps.length + ' · ' + label(step));
    let id: number | undefined;
    if (step.kind === 'walk') {
      if (a.bank.isOpen || (step.bank && a.player.level !== 0)) return stop();
      if (!(await walkRoute(deps, { steps: [step] }, signal, leftMs, maxS)).ok) return stop();
      bank = step.bank ? step : undefined;
    } else {
      if ((step.kind === 'open' && a.bank.isOpen) || (step.kind === 'close' && !a.bank.isOpen)) return stop();
      if (step.kind === 'exit' && (a.player.level !== 0 || a.player.worldX !== 3264 || a.player.worldZ !== 3405)) return stop();
      if ('item' in step) {
        const transfer = step.kind === 'deposit' || step.kind === 'withdraw';
        if (a.bank.isOpen !== transfer) return stop();
        const items = step.kind === 'withdraw' ? a.bank.items : step.kind === 'unequip' ? a.equipment : a.inventory;
        id = resolveItem(items, step.item, step.amount) ?? undefined;
        if (id === undefined) return stop();
      }
      const args = { kind: step.kind, id, amount: 'amount' in step ? step.amount : undefined };
      const r = await deps.runJob(actionCode, Math.min(maxS * 1000, leftMs()), signal, { args });
      if (!jobWentWell(r)) return stop();
    }
    const b = deps.interactionState?.();
    if (!b || !verified(step, a, b, id)) return stop();
    if (bank && step.kind === 'open' && (!b.player || Math.hypot(b.player.worldX - bank.x, b.player.worldZ - bank.z) > 5)) return stop();
    completed.push(label(step));
  }
  return { ok: true, summary: 'Verified each step in order. ' + completed.join(', then ') + '.' };
}
