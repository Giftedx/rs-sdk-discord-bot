// Kill chickens at the Lumbridge coop and pick up feathers, until the kill or time limit
const MAX_MS = 10 * 60_000;
const MAX_KILLS = 20;
const COOP = { x: 3237, z: 3295 };
const deadline = Date.now() + MAX_MS;
const prot = typeof protections !== 'undefined' ? protections : undefined;
const isFleeing = () => Boolean(prot?.fleeing);
const feathers = () => sdk.countInventoryItems(/^feather$/i);
const startFeathers = feathers();
const startPlayer = sdk.getState()?.player;
if (!startPlayer) return helpers.fail('no player state');
const startLifeId = startPlayer.lifeId;
let kills = 0;
let misses = 0;

const w = await helpers.safeWalkTo(bot, sdk, COOP, { deadline, startLifeId, protections: prot });
if (w === 'failed') {
  const gate = sdk.findNearbyLoc?.(/^gate$/i, { withOption: /^open$/i });
  if (gate) await bot.openDoor(gate);
  else await helpers.openNearbyDoor(bot, sdk, { maxDist: 8, toward: COOP });
  const w2 = await helpers.safeWalkTo(bot, sdk, COOP, { deadline, startLifeId, protections: prot });
  if (w2 !== 'ok') console.log(`walk: ${w2}`);
}
while (Date.now() < deadline && !helpers.shouldWrapUp() && !isFleeing() && kills < MAX_KILLS && misses < 6) {
  if (!helpers.isAlive(sdk, startLifeId)) break;
  await bot.dismissBlockingUI?.();
  const chicken = sdk.getState()?.nearbyNpcs
    .filter(n => /^chicken$/i.test(n.name) && !n.inCombat && n.reachable !== false && n.optionsWithIndex.some(o => /attack/i.test(o.text)))
    .sort((a, b) => a.distance - b.distance)[0];
  if (!chicken) { misses++; await helpers.waitTicks(sdk, 4, { deadline }); continue; }
  const r = await bot.attack(chicken);
  if (!r.success) { misses++; console.log(`attack: ${r.message}`); continue; }
  const gone = await sdk.waitForCondition(
    s => !s.player || s.player.isDead || s.player.lifeId !== startLifeId || !s.nearbyNpcs.some(n => n.index === chicken.index && n.healthPercent !== 0),
    30_000,
  ).then(() => true, () => false);
  await bot.dismissBlockingUI?.();
  if (!helpers.isAlive(sdk, startLifeId) || isFleeing() || helpers.shouldWrapUp() || helpers.timeLeftMs() <= 0) break;
  if (!gone) { misses++; continue; }
  kills++;
  misses = 0;
  await helpers.waitTicks(sdk, 2, { deadline });
  if (sdk.getInventory().length < 28 || feathers() > 0) {
    const loot = (await sdk.scanGroundItems()).filter(g => /^feather$/i.test(g.name) && g.distance <= 6).slice(0, 3);
    for (const g of loot) {
      if (!helpers.isAlive(sdk, startLifeId) || isFleeing() || helpers.shouldWrapUp() || helpers.timeLeftMs() <= 0) break;
      await bot.pickupItem(g);
    }
  }
}
const full = sdk.getInventory().length >= 28 && feathers() === 0 ? ' (inventory full: no room for feathers)' : '';
const summary = `killed ${kills} chickens, picked up ${feathers() - startFeathers} feathers${full}`;
// A run that did nothing is no success.
return kills > 0 ? summary : helpers.fail(summary);
