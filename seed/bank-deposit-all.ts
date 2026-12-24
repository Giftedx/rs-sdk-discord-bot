// Walk to a bank (default nearest bank) and deposit items except tools and food (pass args: { bank?, keep?, replaceKeep?, depositFood? })
const DEFAULT_TOOL_KEEP = /^((?:bronze|iron|steel|black|mithril|adamant|rune|dragon) (?:axe|pickaxe)|(?:small|big) fishing net|lobster pot|harpoon|fly fishing rod|fishing rod|feather|fishing bait|tinderbox|hammer|knife|chisel|needle|thread|shears|bucket|jug|spade|rake|seed dibber|secateurs|pestle and mortar|rope|coins)$/i;
const DEFAULT_FOOD_KEEP = /^(?:shrimps?|anchovies|sardine|herring|mackerel|trout|cod|pike|salmon|tuna|lobster|bass|swordfish|monkfish|shark|sea turtle|manta ray|cooked (?:chicken|meat|rabbit|karambwan|sweetcorn|chompy)|bread|cake|2\/3 cake|slice of cake|chocolate cake|2\/3 chocolate cake|chocolate slice|(?:redberry|meat|apple|garden|fish|admiral|wild|summer) pie|half a (?:redberry|meat|apple|garden|fish|admiral|wild|summer) pie|(?:plain|meat|anchovy|pineapple) pizza|1\/2 (?:plain|meat|anchovy|pineapple) pizza|stew|curry|jug of wine|kebab|ugthanki kebab|baked potato|potato with (?:butter|cheese)|(?:chilli|egg|mushroom|tuna) potato)$/i;
const MAX_MS = 5 * 60_000;
const MAX_DEPOSITS = 28;

const rawKeep: unknown = typeof args !== 'undefined' ? args?.keep : undefined;
const replaceKeep = typeof args !== 'undefined' && args?.replaceKeep === true;
const depositFood = typeof args !== 'undefined' && args?.depositFood === true;

let compiledKeep: RegExp | null = null;
if (rawKeep instanceof RegExp) {
  compiledKeep = new RegExp(rawKeep.source, rawKeep.flags.replace(/[gy]/g, ''));
} else if (typeof rawKeep === 'string' && rawKeep.trim()) {
  try {
    compiledKeep = new RegExp(rawKeep, 'i');
  } catch (err) {
    console.log(`invalid args.keep regex (${err instanceof Error ? err.message : String(err)}); using default keep rules`);
  }
}
const keepList = Array.isArray(rawKeep)
  ? new Set(rawKeep.filter((k): k is string => typeof k === 'string').map(k => k.toLowerCase()))
  : null;

const matchesDefaultKeep = (name: string): boolean =>
  DEFAULT_TOOL_KEEP.test(name) || (!depositFood && DEFAULT_FOOD_KEEP.test(name));

const matchesCustomKeep = (name: string): boolean => {
  if (compiledKeep) return compiledKeep.test(name);
  if (keepList) return keepList.has(name.toLowerCase());
  return false;
};

const hasCustomKeep = compiledKeep !== null || keepList !== null;
const keepMatch = (name: string): boolean => {
  if (replaceKeep && hasCustomKeep) return matchesCustomKeep(name);
  return matchesDefaultKeep(name) || matchesCustomKeep(name);
};

const deadline = Date.now() + MAX_MS;
if (!helpers.isAlive(sdk)) return helpers.fail('no player state');
const p = sdk.getState()!.player!;
const prot = typeof protections !== 'undefined' ? protections : undefined;
const bankArg = typeof args !== 'undefined' && typeof args?.bank === 'string' && args.bank.trim()
  ? args.bank.trim()
  : 'nearest bank';

let bank: { name: string; x: number; z: number; plane: number } | null = null;
if (bankArg.toLowerCase() === 'nearest bank') {
  bank = helpers.nearestBank(sdk);
} else {
  const pt = helpers.resolvePlace(bankArg, sdk);
  if (!pt) return helpers.fail(`unknown bank "${bankArg}"`);
  bank = { name: pt.label || bankArg, x: pt.x, z: pt.z, plane: pt.plane ?? 0 };
}
if (!bank) return helpers.fail('could not resolve bank');

if ((p.level ?? 0) !== bank.plane || p.worldZ > 6400) {
  return helpers.fail(`cannot walk to a surface bank from level ${p.level ?? 0} (${p.worldX}, ${p.worldZ}); climb down or exit first`);
}

if (Math.hypot(bank.x - p.worldX, bank.z - p.worldZ) > 2) {
  const wr = await helpers.safeWalkTo(bot, sdk, { x: bank.x, z: bank.z }, {
    deadline,
    startLifeId: p.lifeId,
    protections: prot,
  });
  if (wr === 'dead') return helpers.fail('lost player state or died');
  if (wr === 'fleeing') return helpers.fail('interrupted to flee before banking');
  if (wr !== 'ok') return helpers.fail(`could not reach the ${bank.name} bank: ${wr}`);
}

const open = await bot.openBank();
if (!open.success) return helpers.fail(`could not open the ${bank.name} bank: ${open.message ?? 'failed'}`);
const res = await helpers.depositAllExcept(bot, sdk, it => keepMatch(it.name), { deadline, maxDeposits: MAX_DEPOSITS });
await bot.closeBank();
return `${bank.name} bank: deposited ${res.deposited} kinds of item; ${res.remaining} slots still used`;
