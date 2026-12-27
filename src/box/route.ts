// Plans a way between two places that no plain walk joins: through ladders, stairs, trapdoors and caves.
// The links come from knowledge/world/links.json (scripts/build-links.ts). This module only computes. helpers.travelTo walks.
import { wildernessLevel } from '../shared/regions';
import { worldKnowledge, type WorldKnowledge, type WorldLink } from '../shared/world-knowledge';

export interface RoutePoint { x: number; z: number; level: number }

export type RouteStep =
  | { kind: 'walk'; to: RoutePoint }
  /** Use the options of the object at `at` in order, from the tile where the walk before it ends. */
  | { kind: 'use'; link: WorldLink; name: string; at: { x: number; z: number }; ops: string[]; choices: string[]; lands: RoutePoint; needs: string[] }
  /** A boat, glider or cart. The caller talks and pays (lookup_game_data kind "travel"). */
  | { kind: 'trip'; link: WorldLink; name: string; trip: string; from: RoutePoint; lands: RoutePoint; needs: string[] };

export interface RoutePlan {
  ok: boolean;
  steps: RouteStep[];
  /** Conditions of the objects on the way that the planner could not check. */
  needs: string[];
  reason?: string;
}

export interface RouteOptions {
  /** Base level of a skill, for the conditions "<skill> level <n>". */
  skill?: (name: string) => number;
  /** Links not to use again, because they failed. */
  avoid?: ReadonlySet<WorldLink>;
  /** Also use boats, gliders and carts. Default true. */
  trips?: boolean;
  world?: Pick<WorldKnowledge, 'links' | 'voids'>;
}

/** Whether a player can step from a walkable tile to a neighbour. */
export interface WalkMap {
  open(x: number, z: number, level: number): boolean;
  step(x: number, z: number, level: number, dx: number, dz: number): boolean;
}

const key = (x: number, z: number, level: number): number => (level * 16_384 + x) * 16_384 + z;
const gap = (a: RoutePoint, b: RoutePoint): number => Math.max(Math.abs(a.x - b.x), Math.abs(a.z - b.z));
const point = (e: WorldLink['from']): RoutePoint => ({ x: e[0], z: e[1], level: e[2] });

/** Costs in tiles: time at the object, a condition that nobody checked, a try that can fail, a trip that costs coins. */
const USE_COST = 8;
const CHECK_COST = 150;
const LUCK_COST = 60;
const TRIP_COST = 300;
/** The account often lacks a quest stage, so another way wins when there is one. */
const QUEST_COST = 700;

let sdkMap: Promise<WalkMap> | undefined;
/** The map of the pinned SDK. It loads on first use, because it takes about 300 MB. */
export function loadWalkMap(): Promise<WalkMap> {
  return sdkMap ??= (async () => {
    const { initPathfinding, isTileWalkable } = await import('../../vendor/rs-sdk/sdk/pathfinding');
    const { canTravel } = await import('../../vendor/rs-sdk/server/vendor/rsmod-pathfinder');
    initPathfinding();
    return {
      open: (x, z, level) => isTileWalkable(level, x, z),
      step: (x, z, level, dx, dz) => canTravel(level, x, z, dx, dz, 1, 0, 0),
    } satisfies WalkMap;
  })();
}

/** The area number of a tile, or the tiles of a small area that has no link. */
type Place = { area: number } | { tiles: Set<number> };

function locate(map: WalkMap, ends: ReadonlyMap<number, number>, voids: ReadonlySet<number>, from: RoutePoint): Place {
  const { level } = from;
  const seen = new Set<number>([key(from.x, from.z, level)]);
  const queue: number[] = [from.x, from.z];
  for (let i = 0; i < queue.length; i += 2) {
    const [x, z] = [queue[i]!, queue[i + 1]!];
    const area = ends.get(key(x, z, level));
    if (area !== undefined) return { area };
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const [nx, nz] = [x + dx, z + dz];
      const k = key(nx, nz, level);
      if (seen.has(k) || !map.step(x, z, level, dx, dz) || wildernessLevel(nx, nz, level) > 0) continue;
      if (level === 0 && voids.has(key(nx & ~7, nz & ~7, 0))) continue;
      seen.add(k);
      queue.push(nx, nz);
    }
  }
  return { tiles: seen };
}

/** Finds the area of a place. A destination is often an object or a stair, so the open tiles within 2 count too, nearest first. */
function areaOf(map: WalkMap, ends: ReadonlyMap<number, number>, voids: ReadonlySet<number>, p: RoutePoint): { at: RoutePoint; place: Place } | null {
  let first: { at: RoutePoint; place: Place } | null = null;
  const seen = new Set<number>();
  for (let r = 0; r <= 2; r++) {
    for (let x = p.x - r; x <= p.x + r; x++) {
      for (let z = p.z - r; z <= p.z + r; z++) {
        const at = { x, z, level: p.level };
        if (gap(at, p) !== r || seen.has(key(x, z, p.level)) || !map.open(x, z, p.level)) continue;
        const place = locate(map, ends, voids, at);
        if ('area' in place) return { at, place };
        for (const k of place.tiles) seen.add(k);
        first ??= { at, place };
      }
    }
  }
  return first;
}

const tileText = (p: RoutePoint): string => `(${p.x}, ${p.z}${p.level > 0 ? `, floor ${p.level}` : ''})`;

export function planOnMap(map: WalkMap, start: RoutePoint, goal: RoutePoint, opts: RouteOptions = {}): RoutePlan {
  const none = (reason: string): RoutePlan => ({ ok: false, steps: [], needs: [], reason });
  const world = opts.world ?? worldKnowledge();
  for (const [name, p] of [['The start', start], ['The destination', goal]] as const) {
    if (wildernessLevel(p.x, p.z, p.level) > 0) return none(`${name} is in the Wilderness. The planner does not go there.`);
  }
  const all = world.links();
  const ends = new Map<number, number>();
  for (const l of all) for (const e of [l.from, l.to]) ends.set(key(e[0], e[1], e[2]), e[3]);
  const voids = new Set(world.voids().map(([x, z]) => key(x, z, 0)));
  const here = areaOf(map, ends, voids, start);
  const there = areaOf(map, ends, voids, goal);
  if (!here) return none(`No open tile near the start ${tileText(start)}.`);
  if (!there) return none(`No open tile near the destination ${tileText(goal)}. Check the coordinates and the floor.`);
  const { at: from, place: a } = here;
  const { at: to, place: b } = there;
  const walk: RoutePlan = { ok: true, steps: [{ kind: 'walk', to: goal }], needs: [] };
  if ('tiles' in a) return a.tiles.has(key(to.x, to.z, to.level)) ? walk : none(`No known way leaves the area of ${tileText(start)}.`);
  if ('tiles' in b) return none(`No known way enters the area of ${tileText(goal)}.`);
  if (a.area === b.area) return walk;

  const low = new Set<string>();
  const usable = (l: WorldLink): boolean => {
    if (opts.avoid?.has(l) || (l.trip !== undefined && opts.trips === false)) return false;
    for (const need of l.needs ?? []) {
      const m = /^(\w+) level (\d+)$/.exec(need);
      if (m && opts.skill && opts.skill(m[1]!) < Number(m[2])) { low.add(need); return false; }
    }
    return true;
  };
  const unknown = (l: WorldLink) => (l.needs ?? []).filter(n => !(opts.skill && /^\w+ level \d+$/.test(n)));
  const price = (l: WorldLink) => (l.trip !== undefined ? TRIP_COST : USE_COST) + unknown(l).reduce((sum, n) =>
    sum + (n.startsWith('luck') ? LUCK_COST : n.startsWith('quest stage') ? QUEST_COST : /coins$/.test(n) ? 0 : CHECK_COST), 0);

  // Dijkstra over the links. The distance inside an area is a straight line, because a real path costs too much to compute.
  const byArea = new Map<number, WorldLink[]>();
  for (const l of all) if (usable(l)) byArea.set(l.from[3], [...(byArea.get(l.from[3]) ?? []), l]);
  const cost = new Map<WorldLink, number>();
  const before = new Map<WorldLink, WorldLink>();
  const open = new Set<WorldLink>();
  const spread = (area: number, at: RoutePoint, sum: number, via?: WorldLink) => {
    for (const l of byArea.get(area) ?? []) {
      const next = sum + gap(at, point(l.from)) + price(l);
      if (next >= (cost.get(l) ?? Infinity)) continue;
      cost.set(l, next);
      if (via) before.set(l, via); else before.delete(l);
      open.add(l);
    }
  };
  spread(a.area, from, 0);
  let last: WorldLink | undefined;
  let best = Infinity;
  while (open.size > 0) {
    let l: WorldLink | undefined;
    for (const o of open) if (!l || cost.get(o)! < cost.get(l)!) l = o;
    if (!l || cost.get(l)! >= best) break;
    open.delete(l);
    if (l.to[3] === b.area) {
      const total = cost.get(l)! + gap(point(l.to), to);
      if (total < best) { best = total; last = l; }
    }
    spread(l.to[3], point(l.to), cost.get(l)!, l);
  }
  if (!last) {
    return none(`No known way from ${tileText(start)} to ${tileText(goal)}.${low.size > 0 ? ` Some ways need a higher level: ${[...low].slice(0, 6).join(', ')}.` : ''}`);
  }
  const chain: WorldLink[] = [];
  for (let l: WorldLink | undefined = last; l; l = before.get(l)) chain.unshift(l);
  const steps: RouteStep[] = [];
  let at = from;
  for (const l of chain) {
    const stand = point(l.from);
    if (gap(at, stand) > 0) steps.push({ kind: 'walk', to: stand });
    at = point(l.to);
    steps.push(l.trip !== undefined
      ? { kind: 'trip', link: l, name: l.name, trip: l.trip, from: stand, lands: at, needs: unknown(l) }
      : { kind: 'use', link: l, name: l.name, at: { x: l.at![0], z: l.at![1] }, ops: l.ops, choices: l.choices ?? [], lands: at, needs: unknown(l) });
  }
  if (gap(at, to) > 0) steps.push({ kind: 'walk', to: goal });
  return { ok: true, steps, needs: [...new Set(chain.flatMap(unknown))] };
}

const condition = (needs: string[]): string => (needs.length > 0 ? ` Condition: ${needs.join(', ')}.` : '');

/** One line for each step, for a log or an answer. */
export function describeRoute(plan: RoutePlan): string {
  if (!plan.ok) return plan.reason ?? 'No route.';
  return plan.steps.map((s, i) => `${i + 1}. ${s.kind === 'walk' ? `Walk to ${tileText(s.to)}.`
    : s.kind === 'trip' ? `Take the ${s.name} at ${tileText(s.from)}. It lands at ${tileText(s.lands)}.${condition(s.needs)}`
      : `${s.ops.join(', then ')}: ${s.name} at (${s.at.x}, ${s.at.z}). It leads to ${tileText(s.lands)}.${s.choices.length > 0 ? ` Replies: ${s.choices.map(c => `"${c}"`).join(', ')}.` : ''}${condition(s.needs)}`}`).join('\n');
}
