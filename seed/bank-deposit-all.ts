// Walk to the nearest known bank and deposit every item except tools (pass args: { keep } or edit KEEP)
const KEEP = /^((bronze|iron|steel|black|mithril|adamant|rune) (axe|pickaxe)|small fishing net|tinderbox|hammer|knife)$/i;
const MAX_MS = 5 * 60_000;
const MAX_DEPOSITS = 28;
const rawKeep: unknown = typeof args !== 'undefined' ? args?.keep : undefined;
let compiledKeep: RegExp | null = null;
if (rawKeep instanceof RegExp) {
  compiledKeep = rawKeep;
} else if (typeof rawKeep === 'string' && rawKeep.trim()) {
  try {
    compiledKeep = new RegExp(rawKeep, 'i');
  } catch (err) {
    console.log(`invalid args.keep regex (${err instanceof Error ? err.message : String(err)}); using default KEEP`);
    compiledKeep = KEEP;
  }
}
const keepList = Array.isArray(rawKeep)
  ? new Set(rawKeep.filter((k): k is string => typeof k === 'string').map(k => k.toLowerCase()))
  : null;
const keepMatch = (name: string): boolean => {
  if (compiledKeep) return compiledKeep.test(name);
  if (keepList) return keepList.has(name.toLowerCase());
  return KEEP.test(name);
};
// Al Kharid is behind a toll gate: use it only from inside Al Kharid (x >= 3267, z < 3230).
const BANKS = [
  { name: 'Draynor', x: 3092, z: 3243, ok: (_x: number, _z: number) => true },
  { name: 'Varrock West', x: 3185, z: 3436, ok: (_x: number, _z: number) => true },
  { name: 'Varrock East', x: 3253, z: 3420, ok: (_x: number, _z: number) => true },
  { name: 'Falador West', x: 2946, z: 3368, ok: (_x: number, _z: number) => true },
  { name: 'Falador East', x: 3013, z: 3355, ok: (_x: number, _z: number) => true },
  { name: 'Edgeville', x: 3094, z: 3491, ok: (_x: number, _z: number) => true },
  { name: 'Al Kharid', x: 3269, z: 3167, ok: (x: number, z: number) => x >= 3267 && z < 3230 },
];
const deadline = Date.now() + MAX_MS;
if (!helpers.isAlive(sdk)) return 'no player state';
const p = sdk.getState()!.player!;
if ((p.level ?? 0) > 0 || p.worldZ > 6400) {
  return `cannot walk to a surface bank from level ${p.level ?? 0} (${p.worldX}, ${p.worldZ}); climb down or exit first`;
}
const bank = BANKS.filter(b => b.ok(p.worldX, p.worldZ)).sort((a, b) => Math.hypot(a.x - p.worldX, a.z - p.worldZ) - Math.hypot(b.x - p.worldX, b.z - p.worldZ))[0]!;
const wr = await helpers.safeWalkTo(bot, sdk, { x: bank.x, z: bank.z }, { deadline, startLifeId: p.lifeId });
if (wr === 'dead') return 'lost player state or died';
if (wr !== 'ok') return `could not reach the ${bank.name} bank: ${wr}`;
const open = await bot.openBank();
if (!open.success) return `could not open the ${bank.name} bank: ${open.message}`;
const res = await helpers.depositAllExcept(bot, sdk, it => keepMatch(it.name), { deadline, maxDeposits: MAX_DEPOSITS });
await bot.closeBank();
return `${bank.name} bank: deposited ${res.deposited} kinds of item; ${res.remaining} slots still used`;
