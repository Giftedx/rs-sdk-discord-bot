// Chop trees at Lumbridge and bank the logs at Draynor by the safe north route, until the time or trip limit
const MAX_MS = 13 * 60_000;
const MAX_TRIPS = 5;
const TREES = { x: 3195, z: 3220 };
const BANK = { x: 3092, z: 3243 };
// learnings/walking.md: stay north of z=3240 on the way west; a straight line meets aggressive NPCs.
const ROUTE_TO_BANK = [{ x: 3230, z: 3270 }, { x: 3150, z: 3250 }, BANK];
const ROUTE_TO_TREES = [{ x: 3150, z: 3250 }, { x: 3230, z: 3270 }, TREES];
const deadline = Date.now() + MAX_MS;
const logsHeld = () => sdk.getInventory().filter(i => /logs$/i.test(i.name)).length;
const fighting = () => !!sdk.getState()?.player?.combat?.inCombat;
let chopped = 0;
let banked = 0;
let trips = 0;
let fails = 0;

const AXE = /^(bronze|iron|steel|black|mithril|adamant|rune|dragon) axe$/i;
const hasAxe = () => !!sdk.findInventoryItem(AXE) || !!sdk.findEquipmentItem(AXE);
const startPlayer = sdk.getState()?.player;
if (!startPlayer) return 'no player state';
const startLifeId = startPlayer.lifeId;
if (!hasAxe()) return 'no axe: buy a bronze axe (16 gp) at Bob\'s Axes in Lumbridge (3230, 3203)';

// Walks the waypoints. Reports combat, deadline, or failed waypoint.
async function walkRoute(points: { x: number; z: number }[]): Promise<'ok' | 'combat' | 'failed' | 'deadline'> {
  for (const pt of points) {
    if (Date.now() >= deadline) return 'deadline';
    const cur = sdk.getState()?.player;
    if (!cur || cur.isDead || cur.lifeId !== startLifeId) return 'failed';
    const w = await bot.walkTo(pt.x, pt.z);
    if (fighting()) return 'combat';
    if (!w.success) { console.log(`walk (${pt.x}, ${pt.z}): ${w.message}`); return 'failed'; }
  }
  return 'ok';
}

while (Date.now() < deadline && trips < MAX_TRIPS) {
  const p = sdk.getState()?.player;
  if (!p || p.isDead || p.lifeId !== startLifeId) return `lost player state or died; chopped ${chopped}, banked ${banked} in ${trips} trips`;
  if (sdk.getInventory().length < 28) {
    if (p.worldX < 3160) {
      const wr = await walkRoute(ROUTE_TO_TREES);
      if (wr === 'combat') return `attacked on the way to the trees; chopped ${chopped}, banked ${banked}`;
      if (wr !== 'ok') break;
    } else if (Math.hypot(p.worldX - TREES.x, p.worldZ - TREES.z) > 15) {
      const w = await bot.walkTo(TREES.x, TREES.z);
      if (!w.success) { console.log(`walk to trees: ${w.message}`); if (++fails >= 3) break; continue; }
    }
    if (Date.now() >= deadline) break;
    const r = await bot.chopTree(/^tree$/i);
    const after = sdk.getState()?.player;
    if (!after || after.isDead || after.lifeId !== startLifeId) return `lost player state or died; chopped ${chopped}, banked ${banked} in ${trips} trips`;
    if (r.success) { chopped++; fails = 0; } else if (++fails >= 5) { console.log(`chop failed: ${r.message}`); break; }
    continue;
  }
  const before = logsHeld();
  const toBank = await walkRoute(ROUTE_TO_BANK);
  if (toBank === 'combat') {
    await bot.walkTo(TREES.x, TREES.z);
    return `attacked on the way to the bank, went back to the Lumbridge trees; chopped ${chopped}, banked ${banked}, ${logsHeld()} logs held`;
  }
  if (toBank !== 'ok') break;
  const open = await bot.openBank();
  if (!open.success) { console.log(`bank: ${open.message}`); break; }
  const dep = await bot.depositItem(/logs$/i, -1);
  if (!dep.success) console.log(`deposit logs: ${dep.message}`);
  banked += before - logsHeld();
  await bot.closeBank();
  if (!dep.success && logsHeld() >= before) break;
  trips++;
  if (sdk.getInventory().length >= 28) return `inventory is full of other items: run bank-deposit-all; chopped ${chopped}, banked ${banked}`;
  if (trips < MAX_TRIPS && Date.now() < deadline) {
    const toTrees = await walkRoute(ROUTE_TO_TREES);
    if (toTrees === 'combat') return `attacked on the way back to the trees; chopped ${chopped}, banked ${banked}`;
    if (toTrees !== 'ok') break;
  }
}
return `chopped ${chopped} logs, banked ${banked} in ${trips} trips, ${logsHeld()} logs held`;
