// Walk to the nearest known bank and deposit every item except tools (pass args: { keep } or edit KEEP)
const KEEP = /^((bronze|iron|steel|black|mithril|adamant|rune|dragon) (axe|pickaxe)|small fishing net|tinderbox|hammer|knife)$/i;
const MAX_MS = 5 * 60_000;
const MAX_DEPOSITS = 28;
const rawKeep: unknown = typeof args !== 'undefined' ? args?.keep : undefined;
const keepMatch = (name: string): boolean => {
  if (rawKeep instanceof RegExp) return rawKeep.test(name);
  if (typeof rawKeep === 'string' && rawKeep.trim()) return new RegExp(rawKeep, 'i').test(name);
  if (Array.isArray(rawKeep)) return rawKeep.some(k => typeof k === 'string' && k.toLowerCase() === name.toLowerCase());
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
const p = sdk.getState()?.player;
if (!p) return 'no player state';
const bank = BANKS.filter(b => b.ok(p.worldX, p.worldZ)).sort((a, b) => Math.hypot(a.x - p.worldX, a.z - p.worldZ) - Math.hypot(b.x - p.worldX, b.z - p.worldZ))[0]!;
// Stay north (z >= 3250) when walking from Lumbridge to Draynor to avoid Dark Wizards.
const waypoints = bank.name === 'Draynor' && p.worldX > 3150 && p.worldZ < 3260
  ? [{ x: 3230, z: 3270 }, { x: 3150, z: 3250 }, { x: bank.x, z: bank.z }]
  : [{ x: bank.x, z: bank.z }];
for (const wp of waypoints) {
  if (Date.now() >= deadline) break;
  const w = await bot.walkTo(wp.x, wp.z);
  if (!w.success) console.log(`walk (${wp.x}, ${wp.z}): ${w.message}`);
}
const open = await bot.openBank();
if (!open.success) return `could not open the ${bank.name} bank: ${open.message}`;
const attempted = new Set<number>();
let deposited = 0;
for (let i = 0; i < MAX_DEPOSITS && Date.now() < deadline; i++) {
  const item = sdk.getInventory().find(it => !keepMatch(it.name) && !attempted.has(it.id));
  if (!item) break;
  attempted.add(item.id);
  const r = await bot.depositItem(item, -1);
  if (!r.success) {
    console.log(`deposit ${item.name}: ${r.message}`);
    if (!sdk.getState()?.player) break;
    continue;
  }
  deposited++;
}
await bot.closeBank();
return `${bank.name} bank: deposited ${deposited} kinds of item; ${sdk.getInventory().length} slots still used`;
