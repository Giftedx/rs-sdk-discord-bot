// Mine copper and tin at the SE Varrock mine and bank the ore and gems at Varrock West, until the limit
const MAX_MS = 13 * 60_000;
const MAX_TRIPS = 4;
const MINE = { x: 3285, z: 3365 };
const BANK = { x: 3185, z: 3436 };
const DEPOSIT_LOOT = /^(copper ore|tin ore|uncut (sapphire|emerald|ruby|diamond))$/i;
const deadline = Date.now() + MAX_MS;
const prot = typeof protections !== 'undefined' ? protections : undefined;
const isFleeing = () => Boolean(prot?.fleeing);
const oreHeld = () => sdk.getInventory().filter(i => /^(copper|tin) ore$/i.test(i.name)).length;
let mined = 0;
let banked = 0;
let trips = 0;
let fails = 0;
let nextTin = false;

// A run that did nothing is no success.
const end = (text: string) => (mined + banked > 0 ? text : helpers.fail(text));
const startPlayer = sdk.getState()?.player;
if (!startPlayer) return helpers.fail('no player state');
const startLifeId = startPlayer.lifeId;
if (!helpers.hasTool(sdk, /pickaxe/i)) {
  return helpers.fail("no pickaxe: buy a bronze pickaxe (1 gp) at Bob's Axes in Lumbridge (3230, 3203)");
}

while (Date.now() < deadline && !helpers.shouldWrapUp() && !isFleeing() && trips < MAX_TRIPS) {
  if (!helpers.isAlive(sdk, startLifeId)) return end(`lost player state or died; mined ${mined} ore, banked ${banked} in ${trips} trips`);
  const p = sdk.getState()!.player!;
  if (sdk.getInventory().length < 28) {
    if (Math.hypot(p.worldX - MINE.x, p.worldZ - MINE.z) > 12) {
      const wr = await helpers.safeWalkTo(bot, sdk, MINE, { deadline, startLifeId, stopOnCombat: true, protections: prot });
      if (wr === 'dead') return end(`lost player state or died; mined ${mined} ore, banked ${banked} in ${trips} trips`);
      if (wr === 'fleeing') break;
      if (wr !== 'ok') { if (++fails >= 3) break; continue; }
    }
    if (Date.now() >= deadline || helpers.timeLeftMs() <= 0 || helpers.shouldWrapUp() || isFleeing()) break;
    const want = nextTin ? /tin ore/i : /copper ore/i;
    const rock = sdk.findNearbyLoc(want, { reachable: true }) ?? sdk.findNearbyLoc(/(copper|tin) ore/i, { reachable: true });
    if (!rock) { if (++fails >= 5) { console.log('no copper or tin rock near'); break; } await helpers.waitTicks(sdk, 5, { deadline }); continue; }
    const before = oreHeld();
    const r = await bot.mineRock(rock);
    let ok = r.success;
    // On the local stack mineRock can report "rejected" while the swing goes on; wait for the ore.
    if (!ok && r.reason === 'rejected') {
      ok = await sdk.waitForCondition(
        s => !s.player || s.player.isDead || s.player.lifeId !== startLifeId || s.inventory.filter(i => /^(copper|tin) ore$/i.test(i.name)).length > before,
        20_000,
      ).then(() => true, () => false);
    }
    if (!helpers.isAlive(sdk, startLifeId)) return end(`lost player state or died; mined ${mined} ore, banked ${banked} in ${trips} trips`);
    if (ok) { mined++; fails = 0; nextTin = !nextTin; } else if (++fails >= 5) { console.log(`mine failed: ${r.message}`); break; }
    continue;
  }
  const before = oreHeld();
  const toBank = await helpers.safeWalkTo(bot, sdk, BANK, { deadline, startLifeId, stopOnCombat: true, protections: prot });
  if (toBank === 'dead') return end(`lost player state or died; mined ${mined} ore, banked ${banked} in ${trips} trips`);
  if (toBank !== 'ok') break;
  const open = await bot.openBank();
  if (!open.success) { console.log(`bank: ${open.message}`); break; }
  const dep = await bot.depositItem(DEPOSIT_LOOT, -1);
  if (!dep.success) console.log(`deposit ore: ${dep.message}`);
  banked += before - oreHeld();
  await bot.closeBank();
  if (!helpers.isAlive(sdk, startLifeId)) return end(`lost player state or died; mined ${mined} ore, banked ${banked} in ${trips} trips`);
  if (!dep.success && oreHeld() >= before) break;
  trips++;
  if (sdk.getInventory().length >= 28) return end(`inventory is full of other items: run bank-deposit-all; mined ${mined}, banked ${banked}`);
  if (trips < MAX_TRIPS && Date.now() < deadline && helpers.timeLeftMs() > 0 && !helpers.shouldWrapUp() && !isFleeing()) {
    const back = await helpers.safeWalkTo(bot, sdk, MINE, { deadline, startLifeId, stopOnCombat: true, protections: prot });
    if (back === 'dead') return end(`lost player state or died; mined ${mined} ore, banked ${banked} in ${trips} trips`);
    if (back !== 'ok') break;
  }
}
return end(`mined ${mined} ore, banked ${banked} in ${trips} trips, ${oreHeld()} ore held`);
