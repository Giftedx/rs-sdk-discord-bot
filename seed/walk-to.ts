// Walk to a named place via safe waypoints (pass args: { place }); opens nearby gates and retries
const MAX_MS = 5 * 60_000;
const MAX_TRIES = 4;
const place = typeof args !== 'undefined' && typeof args?.place === 'string' ? args.place.trim() : '';
if (!place) {
  return helpers.fail('missing required args.place', { known: Object.keys(helpers.SAFE_DESTINATIONS) });
}
const target = helpers.resolveDestination(place, sdk);
if (!target) {
  return helpers.fail(`unknown place "${place}"`, { known: Object.keys(helpers.SAFE_DESTINATIONS) });
}
const deadline = Date.now() + MAX_MS;
const startPlayer = sdk.getState()?.player;
if (!startPlayer) return helpers.fail('no player state');
const startLifeId = startPlayer.lifeId;
const prot = typeof protections !== 'undefined' ? protections : undefined;
const isFleeing = () => Boolean(prot?.fleeing);
const distance = () => {
  const p = sdk.getState()?.player;
  return p ? Math.hypot(p.worldX - target.x, p.worldZ - target.z) : Infinity;
};
let last = '';
for (let i = 1; i <= MAX_TRIES && Date.now() < deadline && !helpers.shouldWrapUp(10_000) && !isFleeing(); i++) {
  if (!helpers.isAlive(sdk, startLifeId)) {
    return helpers.fail(`lost player state or died on the way to ${place}`);
  }
  const res = await helpers.safeWalkTo(bot, sdk, target, {
    deadline,
    startLifeId,
    tolerance: 3,
    timeout: Math.min(180_000, Math.max(5_000, deadline - Date.now())),
    protections: prot,
    log: line => { last = line; console.log(line); },
  });
  if (res === 'dead') return helpers.fail(`lost player state or died on the way to ${place}`);
  if (res === 'wilderness') return helpers.fail(`refused walking into Wilderness toward ${place}`);
  if (res === 'fleeing') return helpers.fail(`interrupted to flee on the way to ${place}`);
  if (res === 'ok' || distance() <= 4) return `at ${place} (${target.x}, ${target.z}) after ${i} tries`;
  await helpers.openNearbyDoor(bot, sdk, { maxDist: 8, toward: target });
  await helpers.waitTicks(sdk, 2, { deadline });
}
return helpers.fail(`not at ${place}: ${Math.round(distance())} tiles away; last walk: ${last}`);
