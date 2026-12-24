import { BANKS } from '../shared/regions';
import { describeShop, shopCode, shopEvidence, shopReady, shopSteps, type ShopStep } from './shops';
import type { AgentDeps } from './types';
import { jobWentWell } from './tools';
import { walkRoute } from './walk';

// Pinned obj.pack, interface.pack and skill_crafting. Only Make 1 buttons.
// The SDK's generic leather action can fall back to another product.
type Recipe = { name: string; input: number; output: number; level: number; button?: number };
const recipes: Recipe[] = [
  { name: 'leather gloves', input: 1741, output: 1059, level: 1, button: 8638 },
  { name: 'leather boots', input: 1741, output: 1061, level: 7, button: 8641 },
  { name: 'leather cowl', input: 1741, output: 1167, level: 9, button: 8653 },
  { name: 'leather vambraces', input: 1741, output: 1063, level: 11, button: 8644 },
  { name: 'leather body', input: 1741, output: 1129, level: 14, button: 8635 },
  { name: 'leather chaps', input: 1741, output: 1095, level: 18, button: 8647 },
  { name: 'coif', input: 1741, output: 1169, level: 38, button: 8650 },
  { name: 'sapphire', input: 1623, output: 1607, level: 20 },
  { name: 'emerald', input: 1621, output: 1605, level: 27 },
  { name: 'ruby', input: 1619, output: 1603, level: 34 },
  { name: 'diamond', input: 1617, output: 1601, level: 43 },
  { name: 'dragonstone', input: 1631, output: 1615, level: 55 },
];

function recipeFor(clause: string) {
  const leather = /^(?:craft|make|sew) (?:(a|one|[1-8]) )?(?:pairs? of )?(.+?)(?: with (?:a )?needle and thread)?$/.exec(clause);
  const gem = /^cut (?:(a|one|[1-8]) )?(?:uncut )?(.+?)(?: with (?:a )?chisel)?$/.exec(clause);
  const m = leather ?? gem;
  if (!m) return null;
  const name = m[2]!.replace(/^leather armour$/, 'leather body');
  const recipe = recipes.find(r => !!r.button === !!leather &&
    (name === r.name || name === (r.name === 'ruby' ? 'rubies' : r.name + 's')));
  // "cut sapphires" gives no count: one gem is not the request, and all of them is a guess.
  if (recipe && !m[1] && name !== recipe.name) return null;
  return recipe && { recipe, amount: Number(m[1]) || 1 };
}

type Step =
  | ShopStep
  | { kind: 'dialogue'; npc: string; choices: string[] }
  | { kind: 'craft'; recipe: Recipe }
  | { kind: 'walk'; x: number; z: number; bank?: string }
  | { kind: 'exit' | 'open' | 'close' }
  | { kind: 'deposit' | 'withdraw' | 'equip' | 'unequip'; item: string; amount: number };

// Only offer a terminal tool when the complete request has an ordered meaning.
// The model chooses whether to use it, but cannot supply new steps or arguments.
export function requestedSteps(request: string, bankIsOpen = false): Step[] | null {
  const text = request.toLowerCase().replaceAll('’', "'").trim().replace(/\s+/g, ' ')
    .replace(/^(?:(?:can|could|would) you )?(?:please )?/, '')
    .replace(/\(\s*(\d+)\s*,\s*(\d+)\s*\)/g, '($1,$2)');
  const shopping = shopSteps(text);
  if (shopping) return shopping;
  const limits = /\. no (?:transfers|teleports|trades|item use|combat|other actions)(?:(?:, | or | and )(?:transfers|teleports|trades|item use|combat|other actions))*[.!]?$/.exec(text);
  if (text.includes('#')) return null;
  const quotes: string[] = [];
  const clauses = text.slice(0, limits?.index)
    .replace(/["“]([^"“”]{1,200})["”]/g, (_, q: string) => { quotes.push(q.trim()); return '#'; })
    .replace(/ with (a )?needle and thread/g, ' with $1needle & thread')
    .split(/[.!?;]+|,? (?:and )?then |, | and /)
    .map(c => c.trim().replace('needle & thread', 'needle and thread')).filter(Boolean);
  const steps: Step[] = [];
  let leaveOpen = false;
  let stop = false;
  while (clauses.length) {
    const clause = clauses.shift()!;
    if (clause === 'stop' || clause === 'stop there') { stop = true; continue; }
    if (stop || leaveOpen) return null;
    if (clause === 'leave it open' && steps.at(-1)?.kind === 'open') { leaveOpen = true; continue; }
    const craft = recipeFor(clause);
    if (craft) {
      for (let n = 0; n < craft.amount; n++) steps.push({ kind: 'craft', recipe: craft.recipe });
      continue;
    }
    const talk = /^(?:talk|speak) to ([a-z][a-z0-9 '-]{0,39})$/.exec(clause);
    if (talk) {
      const choices: string[] = [];
      while (clauses[0] === 'choose #') {
        clauses.shift();
        const choice = quotes.shift();
        if (!choice || choices.length >= 6) return null;
        choices.push(choice);
      }
      if (!/^(?:finish|complete) (?:the )?dialog(?:ue)?$/.test(clauses.shift() ?? '')) return null;
      steps.push({ kind: 'dialogue', npc: talk[1]!, choices });
      continue;
    }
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
        /\b(?:if|unless|until|after|before|except|with|without|or|no|not|only|at|from|to|it|them|all|everything|every|each|best|your|some|any|full|a|an|different|something|anything|spare|other)\b/.test(item)) return null;
    if (transfer) steps.push({ kind: transfer[1] === 'withdraw' ? 'withdraw' : 'deposit', item, amount: Number(transfer[2]) });
    else steps.push({ kind: /^(equip|wear|put on)$/.test(gear![1]!) ? 'equip' : 'unequip', item, amount: 1 });
  }
  const specialized = steps.some(s => s.kind === 'craft' || s.kind === 'dialogue');
  if (quotes.length || (limits && specialized)) return null;
  if ((!specialized && steps.length < 2) || steps.length > 8 || !steps.some(s => s.kind !== 'walk' && s.kind !== 'exit')) return null;
  if (limits && steps.some(s => 'item' in s)) return null;
  // Each step checks the bank window. A transfer while the bank is closed, or gear while it is open, always stops the plan half way. The usual tools can do such a request.
  let bankOpen = bankIsOpen;
  for (const s of steps) {
    if (s.kind === 'open' || s.kind === 'close') {
      if (bankOpen === (s.kind === 'open')) return null;
      bankOpen = !bankOpen;
    } else if ('item' in s ? bankOpen !== (s.kind === 'deposit' || s.kind === 'withdraw') : bankOpen) return null;
  }
  return steps;
}

function label(s: Step): string {
  if ('merchant' in s) return describeShop(s);
  if (s.kind === 'craft') return 'craft ' + s.recipe.name;
  if (s.kind === 'dialogue') return ['talk to ' + s.npc, ...s.choices.map(c => 'choose “' + c + '”'), 'finish the dialogue'].join(', ');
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
function matchesDelta(before: Stock, after: Stock, id?: number, amount = 0, ...other: [number, number][]): boolean {
  const delta = new Map<number, number>();
  for (const i of before) delta.set(i.id, (delta.get(i.id) ?? 0) - i.count);
  for (const i of after) delta.set(i.id, (delta.get(i.id) ?? 0) + i.count);
  if (id !== undefined) delta.set(id, (delta.get(id) ?? 0) - amount);
  for (const [key, n] of other) delta.set(key, (delta.get(key) ?? 0) - n);
  return [...delta.values()].every(v => v === 0);
}

const crafting = (s: State) => s.skills.find(k => k.name === 'Crafting');

function verified(s: Step, a: State, b: State, id?: number): boolean {
  const p = b.player;
  if (!p || !a.player || p.lifeId !== a.player.lifeId || p.level !== a.player.level ||
      p.isDead || p.combat?.inCombat || !b.inGame) return false;
  if ('merchant' in s) {
    if (!shopEvidence(s, a, b) || !matchesDelta(a.equipment, b.equipment)) return false;
    if (s.kind !== 'buy') return matchesDelta(a.inventory, b.inventory);
    const paid = count(a.inventory, 995) - count(b.inventory, 995);
    return matchesDelta(a.inventory, b.inventory, s.product.id, s.product.quantity ?? 1, [995, -paid]);
  }
  if (s.kind === 'craft' || s.kind === 'dialogue') {
    if (a.bank.isOpen || b.bank.isOpen || b.interface?.isOpen || b.shop?.isOpen ||
        !matchesDelta(a.equipment, b.equipment)) return false;
    if (s.kind === 'dialogue') return b.dialog?.isOpen === false && matchesDelta(a.inventory, b.inventory);
    const before = crafting(a), after = crafting(b);
    if (!before || !after || after.experience <= before.experience) return false;
    const thread = count(b.inventory, 1734) - count(a.inventory, 1734);
    // A reel is consumed on every fifth leather item.
    return (thread === 0 || (!!s.recipe.button && thread === -1)) &&
      matchesDelta(a.inventory, b.inventory, s.recipe.input, -1, [s.recipe.output, 1], [1734, thread]);
  }
  if ('item' in s) {
    if (id === undefined) return false;
    if (s.kind === 'deposit' || s.kind === 'withdraw') {
      const n = s.kind === 'withdraw' ? s.amount : -s.amount;
      // The bank turns a note into its item, and gives notes when that is set. Both have the same name.
      const [from, to] = s.kind === 'withdraw' ? [a.bank.items, b.inventory] : [a.inventory, b.bank.items];
      const name = from.find(i => i.id === id)?.name;
      const other = [id, ...to.filter(i => i.name === name).map(i => i.id)];
      const [bagIds, bankIds] = s.kind === 'withdraw' ? [other, [id]] : [[id], other];
      return a.bank.isOpen && b.bank.isOpen &&
        bagIds.some(i => matchesDelta(a.inventory, b.inventory, i, n)) &&
        bankIds.some(i => matchesDelta(a.bank.items, b.bank.items, i, -n)) &&
        matchesDelta(a.equipment, b.equipment);
    }
    if (a.bank.isOpen || b.bank.isOpen) return false;
    if (s.kind === 'unequip') {
      const moved = count(a.equipment, id) - count(b.equipment, id);
      return moved >= s.amount &&
        matchesDelta(a.inventory, b.inventory, id, moved) &&
        matchesDelta(a.equipment, b.equipment, id, -moved);
    }
    // Equip: allow stackable ammo (whole stack moves) and slot swaps (previous worn item moves to inventory).
    const moved = count(a.inventory, id) - count(b.inventory, id);
    if (moved < s.amount || count(b.equipment, id) - count(a.equipment, id) !== moved) return false;
    const eqDelta = new Map<number, number>();
    const invDelta = new Map<number, number>();
    for (const i of a.equipment) eqDelta.set(i.id, (eqDelta.get(i.id) ?? 0) - i.count);
    for (const i of b.equipment) eqDelta.set(i.id, (eqDelta.get(i.id) ?? 0) + i.count);
    for (const i of a.inventory) invDelta.set(i.id, (invDelta.get(i.id) ?? 0) - i.count);
    for (const i of b.inventory) invDelta.set(i.id, (invDelta.get(i.id) ?? 0) + i.count);
    const allIds = new Set([...eqDelta.keys(), ...invDelta.keys()]);
    for (const k of allIds) {
      const eq = eqDelta.get(k) ?? 0;
      const inv = invDelta.get(k) ?? 0;
      if (inv !== -eq) return false;
      if (k !== id && eq > 0) return false;
    }
    return true;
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


// Check the slots again in the job. A dedicated Make 1 component avoids
// selecting a batch or a different recipe by interface position.
const craftCode = `
const s = sdk.getState();
if (!s?.player || s.player.isDead || s.player.combat?.inCombat || s.bank.isOpen || s.dialog.isOpen ||
    s.interface?.isOpen || s.shop?.isOpen) return helpers.fail("Unsafe craft");
const material = s.inventory.find(i => i.id === args.input);
const tool = s.inventory.find(i => i.id === (args.button ? 1733 : 1755));
if (!material || !tool || (args.button && !s.inventory.some(i => i.id === 1734))) return helpers.fail("Materials missing");
const xp = sdk.getSkill("Crafting")?.experience;
if (!(await sdk.sendUseItemOnItem(tool.slot, material.slot)).success) return helpers.fail("Craft rejected");
if (args.button) {
  await sdk.waitForCondition(s => s.interface?.isOpen || s.dialog.isOpen, 8000);
  const panel = sdk.getState()?.interface;
  if (!panel?.isOpen || panel.interfaceId !== 2311 ||
      !panel.options.some(o => o.componentId === args.button)) return helpers.fail("Recipe unavailable");
  if (!(await sdk.sendClickComponent(args.button)).success) return helpers.fail("Recipe rejected");
}
await sdk.waitForCondition(s => s.skills.some(k => k.name === "Crafting" && k.experience > xp), 10000);
await sdk.waitForTicks(2);
const safety = protections.status();
if (safety.eats || safety.flees) return helpers.fail("Account protection intervened");
return "Craft complete";`;

const dialogueCode = `
const r = await helpers.questDialogue(sdk, args);
const safety = protections.status();
if (!r.success || safety.eats || safety.flees) return helpers.fail("Dialogue not verified");
return "Conversation verified";`;

export async function runSteps(deps: AgentDeps, steps: Step[], signal: AbortSignal, leftMs: () => number, maxS: number) {
  const completed: string[] = [];
  let initialCoins = 0;
  const dialogueRoute = steps.some(s => s.kind === 'dialogue');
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
      if (!(await walkRoute(deps, { steps: [step], dialogueRoute }, signal, leftMs, maxS)).ok) return stop();
      bank = step.bank ? step : undefined;
    } else if ('merchant' in step) {
      if (step.kind === 'trade') initialCoins = count(a.inventory, 995);
      if (!shopReady(step, a, initialCoins)) return stop();
      const result = await deps.runJob(shopCode, Math.min(maxS * 1000, leftMs()), signal, { args: step });
      if (!jobWentWell(result)) return stop();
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
      if (step.kind === 'craft' || step.kind === 'dialogue') {
        if (a.bank.isOpen || a.dialog?.isOpen !== false || a.interface?.isOpen || a.shop?.isOpen) return stop();
        if (step.kind === 'craft') {
          const { input, level, button } = step.recipe;
          if ((crafting(a)?.level ?? 0) < level || !count(a.inventory, input) ||
              !count(a.inventory, button ? 1733 : 1755) || (button && !count(a.inventory, 1734))) return stop();
        }
      }
      const args = step.kind === 'craft' ? { kind: step.kind, ...step.recipe }
        : step.kind === 'dialogue' ? step : { kind: step.kind, id, amount: 'amount' in step ? step.amount : undefined };
      const code = step.kind === 'craft' ? craftCode : step.kind === 'dialogue' ? dialogueCode : actionCode;
      const r = await deps.runJob(code, Math.min(maxS * 1000, leftMs()), signal, { args });
      if (!jobWentWell(r)) return stop();
      if (step.kind === 'dialogue' && !/(?:^|\n)── Result ──\r?\nConversation verified\r?(?:\n|$)/.test(r.output)) return stop();
    }
    const b = deps.interactionState?.();
    if (!b || !verified(step, a, b, id)) return stop();
    if (bank && step.kind === 'open' && (!b.player || Math.hypot(b.player.worldX - bank.x, b.player.worldZ - bank.z) > 5)) return stop();
    completed.push(label(step));
  }
  return { ok: true, summary: 'Verified each step in order. ' + completed.join(', then ') + '.' };
}
