// Net shrimp at Draynor, then cook them on the fireplace north of the spot; repeats until the limit
const MAX_MS = 13 * 60_000;
const MAX_ROUNDS = 3;
const SPOT = { x: 3087, z: 3230 };   // stay south of z 3232: dark wizards
const FIRE = { x: 3100, z: 3256 };
const deadline = Date.now() + MAX_MS;
const prot = typeof protections !== 'undefined' ? protections : undefined;
const isFleeing = () => Boolean(prot?.fleeing);
const count = (re: RegExp) => sdk.getInventory().filter(i => re.test(i.name)).length;
let caught = 0;
let cooked = 0;
let rounds = 0;

// A run that did nothing is no success.
const end = (text: string) => (caught + cooked > 0 ? text : helpers.fail(text));
const startPlayer = sdk.getState()?.player;
if (!startPlayer) return helpers.fail('no player state');
const startLifeId = startPlayer.lifeId;
if (!helpers.hasTool(sdk, /small fishing net/i)) {
  return helpers.fail("no small fishing net in the inventory: buy one (5 gp) at Gerrant's Fishy Business in Port Sarim (3014, 3224)");
}
if (sdk.getInventory().length >= 28 && count(/^raw /i) === 0) {
  return helpers.fail('inventory is full: run bank-deposit-all first');
}

while (Date.now() < deadline && !helpers.shouldWrapUp() && !isFleeing() && rounds < MAX_ROUNDS) {
  if (!helpers.isAlive(sdk, startLifeId)) return end(`lost player state or died; caught ${caught}, cooked ${cooked}`);
  if (sdk.getInventory().length >= 28) {
    if (count(/^raw /i) === 0) break;
  } else {
    const wSpot = await helpers.safeWalkTo(bot, sdk, SPOT, { deadline, startLifeId, stopOnCombat: true, protections: prot });
    if (wSpot === 'dead') return end(`lost player state or died; caught ${caught}, cooked ${cooked}`);
    if (wSpot !== 'ok') break;
    let idle = 0;
    while (Date.now() < deadline && helpers.timeLeftMs() > 0 && !helpers.shouldWrapUp() && !isFleeing() && sdk.getInventory().length < 28 && idle < 5) {
      if (!helpers.isAlive(sdk, startLifeId)) return end(`lost player state or died; caught ${caught}, cooked ${cooked}`);
      const spot = sdk.getState()?.nearbyNpcs
        .filter(n => /fishing\s*spot/i.test(n.name) && n.reachable !== false && n.optionsWithIndex.some(o => /^net$/i.test(o.text)))
        .sort((a, b) => a.distance - b.distance)[0];
      if (!spot) { idle++; await helpers.waitTicks(sdk, 3, { deadline }); continue; }
      const before = count(/^raw /i);
      const r = await bot.interactNpc(spot, /^net$/i);
      if (!r.success) { idle++; continue; }
      await sdk.waitForCondition(s => !s.player || s.player.isDead || s.player.lifeId !== startLifeId || s.inventory.filter(i => /^raw /i.test(i.name)).length > before || s.dialog.isOpen, 20_000).catch(() => null);
      await bot.dismissBlockingUI();
      const got = count(/^raw /i) - before;
      if (got > 0) { caught += got; idle = 0; } else idle++;
    }
  }
  if (!helpers.isAlive(sdk, startLifeId)) return end(`lost player state or died; caught ${caught}, cooked ${cooked}`);
  if (count(/^raw /i) === 0 || helpers.shouldWrapUp(20_000) || isFleeing()) break;

  const wFire = await helpers.safeWalkTo(bot, sdk, FIRE, { deadline, startLifeId, stopOnCombat: true, protections: prot });
  if (wFire === 'dead') return end(`lost player state or died; caught ${caught}, cooked ${cooked}`);
  if (wFire !== 'ok') break;
  let tries = 0;
  while (Date.now() < deadline && !helpers.shouldWrapUp(10_000) && !isFleeing() && count(/^raw /i) > 0 && tries++ < 40) {
    if (!helpers.isAlive(sdk, startLifeId)) return end(`lost player state or died; caught ${caught}, cooked ${cooked}`);
    const source = sdk.findNearbyLoc(/^(range|fireplace|fire|cooking pot)$/i);
    const raw = sdk.findInventoryItem(/^raw /i);
    if (!source || !raw) break;
    const beforeRaw = count(/^raw /i);
    const beforeBurnt = count(/^burnt /i);
    const r = await bot.useItemOnLoc(raw, source);
    if (!r.success) { console.log(`cook: ${r.message}`); break; }
    await sdk.waitForCondition(s => !s.player || s.player.isDead || s.player.lifeId !== startLifeId || s.inventory.filter(i => /^raw /i.test(i.name)).length < beforeRaw || s.dialog.isOpen, 10_000).catch(() => null);
    await bot.dismissBlockingUI();
    const rawUsed = Math.max(0, beforeRaw - count(/^raw /i));
    const newlyBurnt = Math.max(0, count(/^burnt /i) - beforeBurnt);
    cooked += Math.max(0, rawUsed - newlyBurnt);
  }
  for (let d = 0; d < 28 && Date.now() < deadline && helpers.timeLeftMs() > 0 && !helpers.shouldWrapUp(5_000) && !isFleeing(); d++) {
    if (!helpers.isAlive(sdk, startLifeId)) return end(`lost player state or died; caught ${caught}, cooked ${cooked}`);
    const burnt = sdk.findInventoryItem(/^burnt /i);
    if (!burnt) break;
    const dr = await bot.dropItem(burnt, -1);
    if (!dr.success) { console.log(`drop burnt: ${dr.message}`); break; }
  }
  rounds++;
}
return end(`caught ${caught}, cooked ${cooked} (burnt ones dropped), ${count(/^(shrimps|anchovies)$/i)} shrimps/anchovies held after ${rounds} rounds`);
