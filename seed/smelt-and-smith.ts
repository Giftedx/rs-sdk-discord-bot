// Smelt copper and tin ore into bronze bars at Lumbridge furnace and smith or bank at Varrock West
const MAX_MS = 10 * 60_000;
const FURNACE = helpers.SAFE_DESTINATIONS['lumbridge furnace']!;
const ANVIL = helpers.SAFE_DESTINATIONS['varrock anvil']!;
const BANK = helpers.SAFE_DESTINATIONS['varrock west bank']!;
const product = typeof args !== 'undefined' && typeof args?.product === 'string' && args.product.trim() ? args.product.trim() : 'bronze dagger';
const deadline = Date.now() + MAX_MS;

const startPlayer = sdk.getState()?.player;
if (!startPlayer) return 'no player state';
const startLifeId = startPlayer.lifeId;
const count = (re: RegExp) => sdk.getInventory().filter(i => re.test(i.name)).length;

let smelted = 0;
let smithed = 0;

if (count(/^copper ore$/i) > 0 && count(/^tin ore$/i) > 0) {
  const wf = await helpers.safeWalkTo(bot, sdk, FURNACE, { deadline, startLifeId });
  if (wf === 'dead') return 'lost player state or died before furnace';
  if (wf === 'ok') {
    for (let i = 0; i < 14 && Date.now() < deadline; i++) {
      if (!helpers.isAlive(sdk, startLifeId)) return `lost player state or died; smelted ${smelted} bars`;
      const copper = sdk.findInventoryItem(/^copper ore$/i);
      const tin = sdk.findInventoryItem(/^tin ore$/i);
      const furnace = sdk.findNearbyLoc(/furnace/i, { withOption: /smelt/i });
      if (!copper || !tin || !furnace) break;
      const beforeBars = count(/^bronze bar$/i);
      const r = await bot.useItemOnLoc(copper, furnace);
      if (!r.success) break;
      await sdk.waitForCondition(
        s => !s.player || s.player.isDead || s.player.lifeId !== startLifeId || s.inventory.filter(it => /^bronze bar$/i.test(it.name)).length > beforeBars || s.dialog.isOpen,
        10_000,
      ).catch(() => null);
      await bot.dismissBlockingUI();
      if (count(/^bronze bar$/i) > beforeBars) smelted += count(/^bronze bar$/i) - beforeBars;
      else break;
    }
  }
}

if (count(/^bronze bar$/i) > 0 && sdk.findInventoryItem(/hammer/i)) {
  const wa = await helpers.safeWalkTo(bot, sdk, ANVIL, { deadline, startLifeId });
  if (wa === 'dead') return `lost player state or died; smelted ${smelted}, smithed ${smithed}`;
  if (wa === 'ok') {
    for (let i = 0; i < 28 && Date.now() < deadline && count(/^bronze bar$/i) > 0; i++) {
      if (!helpers.isAlive(sdk, startLifeId)) return `lost player state or died; smelted ${smelted}, smithed ${smithed}`;
      const before = count(/^bronze bar$/i);
      const sr = await bot.smithAtAnvil(product);
      if (!sr.success) break;
      smithed += Math.max(1, before - count(/^bronze bar$/i));
    }
  }
} else if (count(/^bronze bar$/i) > 0) {
  const wb = await helpers.safeWalkTo(bot, sdk, BANK, { deadline, startLifeId });
  if (wb === 'ok') {
    const open = await bot.openBank();
    if (open.success) {
      await bot.depositItem(/^bronze bar$/i, -1);
      await bot.closeBank();
    }
  }
}

return `smelted ${smelted} bronze bars, smithed ${smithed}x ${product}; ${count(/^bronze bar$/i)} bars held`;
