// Walk to a named place (pass args: { place } or edit PLACE; uses safe waypoints); opens gates and retries
const PLACE = 'lumbridge';
const place = typeof args !== 'undefined' && typeof args?.place === 'string' && args.place.trim() ? args.place.trim() : PLACE;
const MAX_MS = 5 * 60_000;
const MAX_TRIES = 4;
const target = helpers.SAFE_DESTINATIONS[place.toLowerCase()];
if (!target) return `unknown place ${place}; known: ${Object.keys(helpers.SAFE_DESTINATIONS).join(', ')}`;
const deadline = Date.now() + MAX_MS;
const startPlayer = sdk.getState()?.player;
if (!startPlayer) return 'no player state';
const startLifeId = startPlayer.lifeId;
const distance = () => { const p = sdk.getState()?.player; return p ? Math.hypot(p.worldX - target.x, p.worldZ - target.z) : Infinity; };
let last = '';
for (let i = 1; i <= MAX_TRIES && Date.now() < deadline; i++) {
  if (!helpers.isAlive(sdk, startLifeId)) return `lost player state or died on the way to ${place}`;
  const res = await helpers.safeWalkTo(bot, sdk, target, {
    deadline,
    startLifeId,
    tolerance: 3,
    timeout: Math.min(180_000, Math.max(5_000, deadline - Date.now())),
    log: line => { last = line; console.log(line); },
  });
  if (res === 'dead') return `lost player state or died on the way to ${place}`;
  if (res === 'ok' || distance() <= 4) return `at ${place} (${target.x}, ${target.z}) after ${i} tries`;
  const gate = sdk.findNearbyLoc(/^(gate|door|large door)$/i, { withOption: /^open$/i });
  if (gate) await bot.openDoor(gate);
  await sdk.waitForTicks(2);
}
return `not at ${place}: ${Math.round(distance())} tiles away; last walk: ${last}`;
