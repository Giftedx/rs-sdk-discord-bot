// Chop trees at Lumbridge and bank the logs at Draynor by the safe north route, until the time or trip limit
const MAX_MS = 13 * 60_000;
const MAX_TRIPS = 5;
const TREES = { x: 3195, z: 3220 };
const BANK = { x: 3092, z: 3243 };
const deadline = Date.now() + MAX_MS;
const logsHeld = () => sdk.getInventory().filter(i => /logs$/i.test(i.name)).length;
let chopped = 0;
let banked = 0;
let trips = 0;
let fails = 0;

const AXE = /^(bronze|iron|steel|black|mithril|adamant|rune|dragon) axe$/i;
const prot = typeof protections !== 'undefined' ? protections : undefined;
const isFleeing = () => Boolean(prot?.fleeing);
// A run that did nothing is no success.
const end = (text: string) => (chopped + banked > 0 ? text : helpers.fail(text));
const startPlayer = sdk.getState()?.player;
if (!startPlayer) return helpers.fail('no player state');
const startLifeId = startPlayer.lifeId;
if (!helpers.hasTool(sdk, AXE)) {
  return helpers.fail("no axe: buy a bronze axe (16 gp) at Bob's Axes in Lumbridge (3230, 3203)");
}

while (Date.now() < deadline && !helpers.shouldWrapUp() && !isFleeing() && trips < MAX_TRIPS) {
  if (!helpers.isAlive(sdk, startLifeId)) return end(`lost player state or died; chopped ${chopped}, banked ${banked} in ${trips} trips`);
  const p = sdk.getState()!.player!;
  if (sdk.getInventory().length < 28) {
    if (Math.hypot(p.worldX - TREES.x, p.worldZ - TREES.z) > 15) {
      const wr = await helpers.safeWalkTo(bot, sdk, TREES, { deadline, startLifeId, stopOnCombat: true, protections: prot });
      if (wr === 'combat' || wr === 'fleeing') return end(`attacked on the way to the trees; chopped ${chopped}, banked ${banked}`);
      if (wr === 'dead') return end(`lost player state or died; chopped ${chopped}, banked ${banked} in ${trips} trips`);
      if (wr !== 'ok') break;
    }
    if (Date.now() >= deadline || helpers.shouldWrapUp() || isFleeing()) break;
    const r = await bot.chopTree(/^tree$/i);
    if (!helpers.isAlive(sdk, startLifeId)) return end(`lost player state or died; chopped ${chopped}, banked ${banked} in ${trips} trips`);
    if (r.success) { chopped++; fails = 0; } else if (++fails >= 5) { console.log(`chop failed: ${r.message}`); break; }
    continue;
  }
  const before = logsHeld();
  const toBank = await helpers.safeWalkTo(bot, sdk, BANK, { deadline, startLifeId, stopOnCombat: true, protections: prot });
  if (toBank === 'combat' || toBank === 'fleeing') {
    await helpers.safeWalkTo(bot, sdk, TREES, { deadline, startLifeId, protections: prot });
    return end(`attacked on the way to the bank, went back to the Lumbridge trees; chopped ${chopped}, banked ${banked}, ${logsHeld()} logs held`);
  }
  if (toBank === 'dead') return end(`lost player state or died; chopped ${chopped}, banked ${banked} in ${trips} trips`);
  if (toBank !== 'ok') break;
  const open = await bot.openBank();
  if (!open.success) { console.log(`bank: ${open.message}`); break; }
  const dep = await bot.depositItem(/logs$/i, -1);
  if (!dep.success) console.log(`deposit logs: ${dep.message}`);
  banked += before - logsHeld();
  await bot.closeBank();
  if (!dep.success && logsHeld() >= before) break;
  trips++;
  if (sdk.getInventory().length >= 28) return end(`inventory is full of other items: run bank-deposit-all; chopped ${chopped}, banked ${banked}`);
  if (trips < MAX_TRIPS && Date.now() < deadline && !helpers.shouldWrapUp() && !isFleeing()) {
    const toTrees = await helpers.safeWalkTo(bot, sdk, TREES, { deadline, startLifeId, stopOnCombat: true, protections: prot });
    if (toTrees === 'combat' || toTrees === 'fleeing') return end(`attacked on the way back to the trees; chopped ${chopped}, banked ${banked}`);
    if (toTrees === 'dead') return end(`lost player state or died; chopped ${chopped}, banked ${banked} in ${trips} trips`);
    if (toTrees !== 'ok') break;
  }
}
return end(`chopped ${chopped} logs, banked ${banked} in ${trips} trips, ${logsHeld()} logs held`);
