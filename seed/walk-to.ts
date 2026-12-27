// Walk to a named place or coordinates via safe waypoints. Pass {place} or {x,z,level}, optional tolerance (0 for exact). Uses ladders, stairs and caves when needed.
const MAX_MS = 5 * 60_000;
const place = typeof args?.place === 'string' ? args.place.trim() : '';
const coords = args?.x !== undefined || args?.z !== undefined;
const valid = (n: number) => Number.isInteger(n) && n > 0 && n < 16384;
if (coords && (!valid(args.x) || !valid(args.z))) return helpers.fail('invalid x,z');
const target = coords ? { x: args.x, z: args.z, ...(Number.isInteger(args.level) ? { plane: args.level } : {}) } : helpers.resolvePlace(place, sdk);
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
let res: string = await helpers.safeWalkTo(bot, sdk, target, {
  deadline, startLifeId: startPlayer.lifeId, tolerance, protections: prot,
  timeout: MAX_MS, log: line => { last = line; console.log(line); },
});
const way = res === 'failed' && !helpers.shouldWrapUp(20_000) ? await helpers.planRoute(sdk, target) : null;
const travels = !!way?.ok && way.steps.some(s => s.kind !== 'walk');
if (travels) {
  const trip = await helpers.travelTo(bot, sdk, target, { deadline, startLifeId: startPlayer.lifeId, tolerance, protections: prot });
  res = trip.ok ? 'ok' : trip.reason ?? 'failed';
  last = trip.message;
}
const end = sdk.getState()?.player;
const actual = '(' + end?.worldX + ',' + end?.worldZ + ')';
const expectedLevel = 'plane' in target && typeof target.plane === 'number' ? target.plane : travels ? 0 : (startPlayer.level ?? 0);
if (res !== 'ok' || !end || (end.level ?? 0) !== expectedLevel ||
    Math.max(Math.abs(end.worldX - target.x), Math.abs(end.worldZ - target.z)) > tolerance) {
  return helpers.fail('did not reach ' + label + ' from (' + startPlayer.worldX + ',' + startPlayer.worldZ + ') at ' + actual + ' (' + res + ') ' + last);
}
return 'at ' + label + ' ' + actual + ' from (' + startPlayer.worldX + ',' + startPlayer.worldZ + ')';
