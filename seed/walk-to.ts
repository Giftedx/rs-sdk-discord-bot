// Walk to a named place or coordinates via safe waypoints. Pass {place} or {x,z}, optional tolerance (0 for exact).
const MAX_MS = 5 * 60_000;
const place = typeof args?.place === 'string' ? args.place.trim() : '';
const coords = args?.x !== undefined || args?.z !== undefined;
const valid = (n: number) => Number.isInteger(n) && n > 0 && n < 16384;
if (coords && (!valid(args.x) || !valid(args.z))) return helpers.fail('invalid x,z');
const target = coords ? { x: args.x, z: args.z } : helpers.resolvePlace(place, sdk);
if (!target) return helpers.fail('unknown or missing place', { known: Object.keys(helpers.SAFE_DESTINATIONS) });
const deadline = Date.now() + MAX_MS;
const label = coords ? '(' + target.x + ',' + target.z + ')' : place;
const tolerance = args?.tolerance ?? (coords ? 1 : 3);
if (!Number.isFinite(tolerance) || tolerance < 0) return helpers.fail('invalid tolerance');
const startPlayer = sdk.getState()?.player;
if (!startPlayer) return helpers.fail('no player state');
const prot = typeof protections !== 'undefined' ? protections : undefined;
let last = '';
// walkTo already opens doors and replans. Do not restart the same failed path.
const res = await helpers.safeWalkTo(bot, sdk, target, {
  deadline, startLifeId: startPlayer.lifeId, tolerance, protections: prot,
  timeout: MAX_MS, log: line => { last = line; console.log(line); },
});
const end = sdk.getState()?.player;
const actual = '(' + end?.worldX + ',' + end?.worldZ + ')';
const expectedLevel = 'plane' in target && typeof target.plane === 'number' ? target.plane : (startPlayer.level ?? 0);
if (res !== 'ok' || !end || (end.level ?? 0) !== expectedLevel ||
    Math.max(Math.abs(end.worldX - target.x), Math.abs(end.worldZ - target.z)) > tolerance) {
  return helpers.fail('did not reach ' + label + ' from (' + startPlayer.worldX + ',' + startPlayer.worldZ + ') at ' + actual + ' (' + res + ') ' + last);
}
return 'at ' + label + ' ' + actual + ' from (' + startPlayer.worldX + ',' + startPlayer.worldZ + ')';
