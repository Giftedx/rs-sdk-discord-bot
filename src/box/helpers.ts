// Read-only and reliability helper functions exposed inside sandboxed jobs as `helpers`.
// Loads the SDK door map only for exact dialogue walks that encounter a door.
import {
  BANKS,
  formatPlace,
  nearestBank as nearestBankCoord,
  onEntrana,
  regionName,
  wildernessLevel,
  type BankLocation,
  type NearestBankResult,
} from '../shared/regions';
import {
  areaAt,
  matchNpcs,
  matchSites,
  parseSiteQuery,
  placeLabel,
  requirementsMet,
  resolvePlaceName,
  worldKnowledge,
  type FishMethod,
  type WorldKnowledge,
} from '../shared/world-knowledge';
import { describeRoute, loadWalkMap, planOnMap, type RoutePlan, type RoutePoint, type RouteStep } from './route';
import type {
  ActionResult,
  BankItem,
  BankState,
  DialogOption,
  DialogState,
  GameMessage,
  GroundItem,
  InterfaceState,
  InventoryItem,
  NearbyLoc,
  NearbyNpc,
  OpFeedbackState,
  PlayerState,
  SkillState,
} from '../../vendor/rs-sdk/sdk/types';

export { BANKS, formatPlace, onEntrana, regionName, wildernessLevel, type BankLocation, type NearestBankResult };

export interface HelperPoint {
  x: number;
  z: number;
}

export interface HelperBot {
  walkTo(x: number, z: number, tolerance?: number, options?: { timeout?: number }): Promise<{ success: boolean; message?: string }>;
  depositItem(target: InventoryItem | string | RegExp, amount?: number): Promise<{ success: boolean; message?: string }>;
  openBank?(timeout?: number): Promise<{ success: boolean; message?: string }>;
  closeBank?(timeout?: number): Promise<{ success: boolean; message?: string }>;
  closeInterface?(timeout?: number): Promise<{ success: boolean; message?: string }>;
  withdrawItem?(target: BankItem | string | RegExp | number, amount?: number, options?: { asNote?: boolean }): Promise<{ success: boolean; message?: string; reason?: string; amountWithdrawn?: number; item?: InventoryItem }>;
  openDoor?(target?: NearbyLoc | string | RegExp): Promise<{ success: boolean; message?: string; door?: NearbyLoc }>;
  interactLoc?(target: NearbyLoc | string | RegExp, option?: number | string | RegExp): Promise<{ success: boolean; message?: string; reason?: string }>;
  talkTo?(target: NearbyNpc | string | RegExp): Promise<{ success: boolean; message?: string }>;
  pickupItem?(target: GroundItem | string | RegExp): Promise<{ success: boolean; message?: string; reason?: string }>;
  eatFood?(target?: InventoryItem | string | RegExp): Promise<{ success: boolean; message?: string }>;
  dismissBlockingUI?(): Promise<void>;
}

export interface HelperWorldState {
  tick?: number;
  player: PlayerState | null;
  skills?: SkillState[];
  inventory?: InventoryItem[];
  equipment?: InventoryItem[];
  nearbyNpcs?: NearbyNpc[];
  nearbyLocs?: NearbyLoc[];
  groundItems?: GroundItem[];
  gameMessages?: GameMessage[];
  dialog?: DialogState;
  interface?: InterfaceState;
  bank?: BankState;
  opFeedback?: OpFeedbackState;
}

export interface HelperSdk {
  getState(): HelperWorldState | null;
  getInventory(): InventoryItem[];
  getEquipment?(): InventoryItem[];
  getSkill?(name: string): SkillState | null;
  getBankItems?(): BankItem[];
  isBankOpen?(): boolean;
  getNearbyNpcs?(): NearbyNpc[];
  getNearbyLocs?(): NearbyLoc[];
  getGroundItems?(): GroundItem[];
  getDialog?(): DialogState | null;
  findInventoryItem?(pattern: string | RegExp): InventoryItem | null;
  findEquipmentItem?(pattern: string | RegExp): InventoryItem | null;
  findBankItem?(pattern: string | RegExp): BankItem | null;
  findNearbyNpc?(pattern: string | RegExp, options?: { reachable?: boolean }): NearbyNpc | null;
  findNearbyLoc?(pattern: string | RegExp, options?: { reachable?: boolean; withOption?: string | RegExp }): NearbyLoc | null;
  scanNearbyLocs?(radius?: number): Promise<NearbyLoc[]>;
  scanGroundItems?(radius?: number): Promise<GroundItem[]>;
  waitForTicks?(ticks?: number): Promise<unknown>;
  sendInteractLoc?(x: number, z: number, locId: number, option?: number): Promise<ActionResult>;
  sendInteractNpc?(index: number, option?: number): Promise<ActionResult>;
  sendTalkToNpc?(npcIndex: number): Promise<ActionResult>;
  sendClickDialog?(option?: number): Promise<ActionResult>;
  clickDialogByText?(pattern: string | RegExp): Promise<ActionResult>;
}

export type WalkRouteResult = 'ok' | 'combat' | 'dead' | 'fleeing' | 'wilderness' | 'failed' | 'deadline';

export interface WalkOptions {
  deadline?: number;
  startLifeId?: number;
  stopOnCombat?: boolean;
  tolerance?: number;
  timeout?: number;
  log?: (line: string) => void;
  protections?: { fleeing?: boolean; signal?: AbortSignal };
  allowWilderness?: boolean;
  /** Pay and pass scripted gates (the Al Kharid toll gate) on the way. Default true. */
  crossings?: boolean;
}

export const SAFE_DESTINATIONS: Record<string, HelperPoint> = {
  lumbridge: { x: 3222, z: 3218 },
  'lumbridge spinning wheel': { x: 3209, z: 3213 },
  'lumbridge trees': { x: 3195, z: 3220 },
  'lumbridge cows': { x: 3253, z: 3290 },
  'lumbridge chickens': { x: 3237, z: 3295 },
  'lumbridge goblins': { x: 3252, z: 3230 },
  'lumbridge range': { x: 3230, z: 3196 },
  'lumbridge general store': { x: 3212, z: 3247 },
  'lumbridge furnace': { x: 3226, z: 3254 },
  'bobs axes': { x: 3230, z: 3203 },
  'draynor bank': { x: 3092, z: 3243 },
  'draynor fishing': { x: 3087, z: 3230 },
  gerrants: { x: 3014, z: 3224 },
  'port sarim': { x: 3023, z: 3218 },
  rimmington: { x: 2956, z: 3214 },
  'wizards tower': { x: 3109, z: 3167 },
  'al kharid bank': { x: 3269, z: 3167 },
  'al kharid toll gate': { x: 3268, z: 3228 },
  'varrock west bank': { x: 3185, z: 3436 },
  'varrock east bank': { x: 3253, z: 3420 },
  'varrock anvil': { x: 3188, z: 3426 },
  'varrock se mine': { x: 3285, z: 3365 },
  'se varrock mine': { x: 3285, z: 3365 },
  'varrock oaks': { x: 3190, z: 3458 },
  'falador west bank': { x: 2946, z: 3368 },
  'falador east bank': { x: 3013, z: 3355 },
  'edgeville bank': { x: 3094, z: 3491 },
  'barbarian village fishing': { x: 3110, z: 3434 },
  karamja: { x: 2915, z: 3170 },
  taverley: { x: 2895, z: 3445 },
  burthorpe: { x: 2898, z: 3545 },
  'catherby bank': { x: 2808, z: 3441 },
  'catherby fishing': { x: 2852, z: 3428 },
  'catherby range': { x: 2817, z: 3444 },
  'seers bank': { x: 2725, z: 3493 },
  'seers village': { x: 2714, z: 3484 },
  camelot: { x: 2757, z: 3477 },
  'ardougne north bank': { x: 2615, z: 3332 },
  'ardougne south bank': { x: 2655, z: 3283 },
  'ardougne market': { x: 2661, z: 3305 },
  'yanille bank': { x: 2612, z: 3093 },
};

const normalizeDestKey = (raw: string): string =>
  raw.trim().toLowerCase().replace(/['\u2019]/g, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');

const NORMALIZED_DESTINATIONS = new Map<string, HelperPoint>(
  Object.entries(SAFE_DESTINATIONS).map(([k, v]) => [normalizeDestKey(k), v]),
);


export interface ResolvedDestination extends HelperPoint {
  plane: number;
  label: string;
  /** Where the tile came from: `safe:<key>`, a bank or site id, `area:<id>`, or `nearest:<kind>`. */
  from: string;
}

/**
 * Resolves a place name to a tile with its source. Order: `'nearest bank'` / `'nearest <kind>'` (by path from the
 * player), SAFE_DESTINATIONS, a bank name (`'catherby bank'`), a named area (`'Fishing Guild'`), then an area plus a
 * site kind (`'al kharid furnace'`). Returns null for an unknown name; never substitutes another place.
 */
export function resolvePlace(name: string, sdk?: Pick<HelperSdk, 'getState'> & Partial<HelperSdk>): ResolvedDestination | null {
  const key = normalizeDestKey(name);
  if (!key) return null;
  if (/^(nearest|closest) bank$|^bank$/.test(key)) {
    if (!sdk) return null;
    const bank = nearestBank(sdk);
    return bank ? { x: bank.x, z: bank.z, plane: bank.plane, label: `${bank.name} bank`, from: 'nearest:bank' } : null;
  }
  const nearest = /^(?:nearest|closest) (.+)$/.exec(key);
  if (nearest) {
    if (!sdk) return null;
    const site = nearestSite(sdk, nearest[1]!);
    return site ? { x: site.x, z: site.z, plane: site.p, label: site.name, from: `nearest:${site.kind}` } : null;
  }
  const safeKey = SAFE_DESTINATIONS[name.trim().toLowerCase()] ? name.trim().toLowerCase() : key;
  const safe = SAFE_DESTINATIONS[name.trim().toLowerCase()] ?? NORMALIZED_DESTINATIONS.get(key);
  if (safe) return { x: safe.x, z: safe.z, plane: 0, label: safeKey, from: `safe:${safeKey}` };
  const place = resolvePlaceName(worldKnowledge(), name);
  return place ? { x: place.x, z: place.z, plane: place.p, label: place.label, from: place.from } : null;
}

/** Resolves a named destination to `{ x, z }` (see resolvePlace), or null for an unknown name. */
export function resolveDestination(name: string, sdk?: Pick<HelperSdk, 'getState'> & Partial<HelperSdk>): HelperPoint | null {
  const r = resolvePlace(name, sdk);
  return r ? { x: r.x, z: r.z } : null;
}

// ============ World Sites, Banks & Crossings ============

const ISLANDS = new Set(['karamja', 'entrana', 'crandor', 'ape-atoll', 'crash-island', 'miscellania', 'tutorial-island']);

function areaByIdMap(areas: ReturnType<WorldKnowledge['areas']>): Map<string, ReturnType<WorldKnowledge['areas']>[number]> {
  const byId = new Map<string, ReturnType<WorldKnowledge['areas']>[number]>();
  for (const a of areas) byId.set(a.id, a);
  return byId;
}

function islandAt(
  areas: ReturnType<WorldKnowledge['areas']>,
  byId: ReadonlyMap<string, ReturnType<WorldKnowledge['areas']>[number]>,
  x: number,
  z: number,
): string {
  let a = areaAt(areas, x, z);
  for (let i = 0; a?.parent && i < 6; i++) a = byId.get(a.parent) ?? null;
  return a && ISLANDS.has(a.id) ? a.id : 'mainland';
}

/** The island id ('karamja', 'entrana', ...) of a surface tile, or 'mainland'. */
export function islandOf(x: number, z: number): string {
  const areas = worldKnowledge().areas();
  return islandAt(areas, areaByIdMap(areas), x, z);
}

interface TollGate {
  label: string;
  west: HelperPoint;
  east: HelperPoint;
  gate: HelperPoint;
}

// The Al Kharid toll gate (border_gate_toll_left/right at 3268, 3227/3228). Its fence runs north-south on the
// x = 3267/3268 line from the river to the Al Kharid mine, so a leg between z 3136 and 3290 that changes side
// must pass the gate. Fee, answer and waiver come from knowledge/world/crossings.json.
const AL_KHARID_TOLL: TollGate = {
  label: 'Al Kharid toll gate',
  west: { x: 3266, z: 3227 },
  east: { x: 3269, z: 3227 },
  gate: { x: 3268, z: 3227 },
};

// East is Al Kharid and the Kharidian Desert south of the river (Shantay Pass); west is Lumbridge and the swamp.
const tollSide = (p: HelperPoint): 'west' | 'east' | null => {
  if (p.z > 3290 || p.z < 2880) return null;
  if (p.x > 3391) return null;
  if (p.x >= 3268 || (p.z < 3136 && p.x >= 3150)) return 'east';
  return p.z >= 3136 ? 'west' : null;
};

/** The scripted gate a straight leg from `from` to `to` must pass, or null. */
export function tollGateBetween(from: HelperPoint, to: HelperPoint): TollGate | null {
  const a = tollSide(from);
  const b = tollSide(to);
  return a && b && a !== b ? AL_KHARID_TOLL : null;
}

const polyline = (from: HelperPoint, points: readonly HelperPoint[]): number => {
  let total = 0;
  let cur = from;
  for (const pt of points) {
    total += Math.hypot(pt.x - cur.x, pt.z - cur.z);
    cur = pt;
  }
  return total;
};

/** Estimated walking cost in tiles along safeWaypoints, with a detour through the toll gate when needed. */
export function estimatePathCost(from: HelperPoint, to: HelperPoint): number {
  const toll = tollGateBetween(from, to);
  if (!toll) return polyline(from, safeWaypoints(from, to));
  const [near, far] = tollSide(from) === 'west' ? [toll.west, toll.east] : [toll.east, toll.west];
  return polyline(from, safeWaypoints(from, near)) + 3 + polyline(far, safeWaypoints(far, to)) + 5;
}

const coinCount = (sdk: Partial<HelperSdk> & Pick<HelperSdk, 'getState'>): number =>
  (sdk.getInventory?.() ?? sdk.getState()?.inventory ?? [])
    .filter(i => /^coins$/i.test(i.name))
    .reduce((n, i) => n + i.count, 0);

const skillOf = (sdk: Partial<HelperSdk> & Pick<HelperSdk, 'getState'>) => (name: string): number => {
  const n = name.toLowerCase();
  const direct = typeof sdk.getSkill === 'function' ? sdk.getSkill(n) : null;
  return (direct ?? sdk.getState()?.skills?.find(s => s.name.toLowerCase() === n))?.baseLevel ?? 0;
};

export interface NearestSiteResult {
  name: string;
  kind: string;
  x: number;
  z: number;
  p: number;
  area: string;
  /** Straight-line tiles from the start. */
  distance: number;
  /** Estimated tiles along the safe route (toll detour included). */
  cost: number;
  f2p: boolean;
  wild: number;
  what: Record<string, number>;
  req?: string[][];
  fish?: FishMethod[];
}

export interface NearestSiteOptions {
  /** Words or a RegExp the site must match: a fish ("shark"), tree ("willow"), ore ("iron"), shop or area. */
  filter?: string | RegExp;
  /** Start tile; default the player. */
  from?: HelperPoint & { plane?: number };
  limit?: number;
  f2pOnly?: boolean;
  allowWilderness?: boolean;
  /** Include sites whose quest/skill/item requirement is not known to be met. Default false. */
  includeRestricted?: boolean;
  /** Include sites on other islands (a boat trip away) and underground. Default false. */
  anyIsland?: boolean;
}

/**
 * Sites of `kind` from knowledge/world, nearest first by estimated path cost. `kind` is a site kind or a phrase
 * such as `'bank'`, `'fishing shark'`, `'willow trees'`, `'iron rocks'`, `'furnace'`, or an NPC name such as `'imp'`.
 * Leaves out Wilderness sites, other islands and unmet requirements unless the options allow them.
 */
export function nearestSites(
  sdk: Pick<HelperSdk, 'getState'> & Partial<HelperSdk>,
  kind: string,
  opts: NearestSiteOptions = {},
): NearestSiteResult[] {
  const p = sdk.getState()?.player;
  const from = opts.from ?? (p ? { x: p.worldX, z: p.worldZ, plane: p.level ?? 0 } : null);
  if (!from) return [];
  const fromPlane = from.plane ?? 0;
  const wk = worldKnowledge();
  const areas = wk.areas();
  const areasById = areaByIdMap(areas);
  const q = parseSiteQuery(kind);
  const textFilter = typeof opts.filter === 'string' ? `${q.filter} ${opts.filter}` : q.filter;
  const reFilter = opts.filter instanceof RegExp ? new RegExp(opts.filter.source, opts.filter.flags.replace(/[gy]/g, '')) : null;
  const ctx = { skill: skillOf(sdk), coins: coinCount(sdk) };
  const island = islandAt(areas, areasById, from.x, from.z);
  const underground = from.z >= 6400;

  type Row = Omit<NearestSiteResult, 'distance' | 'cost'>;
  let rows: Row[];
  if (q.kind === null || q.kind === 'npc') {
    const npcName = textFilter.trim();
    rows = matchNpcs(wk.npcs(), npcName).flatMap(([name, spawns]) => spawns.map(([x, z, plane, count, f2p]) => ({
      name: `${name.charAt(0).toUpperCase()}${name.slice(1)} x${count}`,
      kind: 'npc',
      x,
      z,
      p: plane,
      area: '',
      f2p: f2p === 1,
      wild: wildernessLevel(x, z, plane),
      what: { [name]: count },
    })));
    if (rows.length === 0 && q.kind === null) {
      rows = matchSites(wk.sites(), null, textFilter);
    }
  } else {
    rows = matchSites(wk.sites(), q.kind, textFilter);
  }

  const results: NearestSiteResult[] = [];
  for (const s of rows) {
    if (reFilter) {
      reFilter.lastIndex = 0;
      if (!reFilter.test(`${s.name} ${Object.keys(s.what).join(' ')} ${(s.fish ?? []).flatMap(m => m.catches.map(c => c[0])).join(' ')}`)) continue;
    }
    if (opts.f2pOnly && !s.f2p) continue;
    const wild = wildernessLevel(s.x, s.z, s.p);
    if (!opts.allowWilderness && wild > 0) continue;
    if (!opts.includeRestricted && !requirementsMet(s.req, ctx)) continue;
    if (!opts.anyIsland && (s.z >= 6400) !== underground) continue;
    const siteIsland = !underground ? islandAt(areas, areasById, s.x, s.z) : island;
    if (!underground && !opts.anyIsland && siteIsland !== island) continue;
    const distance = Math.hypot(s.x - from.x, s.z - from.z);
    // A floor costs about one staircase; another island costs a boat trip.
    const offIsland = !underground && siteIsland !== island ? 300 : 0;
    const cost = estimatePathCost(from, s) + Math.abs(s.p - fromPlane) * 30 + offIsland;
    results.push({ ...s, wild, distance, cost });
  }
  results.sort((a, b) => a.cost - b.cost);
  return results.slice(0, Math.max(1, opts.limit ?? 5)).map(r => (
    r.area ? r : { ...r, area: placeLabel(areas, r.x, r.z) }
  ));
}

/** The nearest site (see nearestSites), or null when none is reachable under the options. */
export function nearestSite(
  sdk: Pick<HelperSdk, 'getState'> & Partial<HelperSdk>,
  kind: string,
  opts: NearestSiteOptions = {},
): NearestSiteResult | null {
  return nearestSites(sdk, kind, { ...opts, limit: 1 })[0] ?? null;
}

export interface WorldBankResult extends NearestBankResult {
  /** Estimated tiles along the safe route. */
  cost: number;
  /** True when the route passes the Al Kharid toll gate. */
  toll: boolean;
  id: string;
}

/**
 * The nearest bank by estimated path from the player, from the full knowledge/world bank list. Leaves out banks
 * behind unmet quest or skill requirements and banks on another island. A bank behind the toll gate costs extra and
 * needs 10 coins unless `tollWaived` (Prince Ali Rescue). Upper floors use the shared coordinate hints.
 */
export function nearestBank(
  sdk: Pick<HelperSdk, 'getState'> & Partial<HelperSdk>,
  opts: { from?: HelperPoint; tollWaived?: boolean; f2pOnly?: boolean } = {},
): WorldBankResult | null {
  const p = sdk.getState()?.player;
  const from = opts.from ?? (p ? { x: p.worldX, z: p.worldZ } : null);
  if (!from) return null;
  const plane = opts.from ? 0 : (p?.level ?? 0);
  if (plane > 0 || from.z >= 6400) {
    const b = nearestBankCoord(from.x, from.z, plane);
    return { ...b, cost: b.distance, toll: false, id: `regions:${b.name}` };
  }
  const wk = worldKnowledge();
  const areas = wk.areas();
  const areasById = areaByIdMap(areas);
  const ctx = { skill: skillOf(sdk), coins: coinCount(sdk) };
  const island = islandAt(areas, areasById, from.x, from.z);
  let best: WorldBankResult | null = null;
  for (const b of wk.banks()) {
    if (b.p !== 0 || b.z >= 4000) continue;
    if (opts.f2pOnly && !b.f2p) continue;
    if (!requirementsMet(b.req, ctx)) continue;
    if (islandAt(areas, areasById, b.x, b.z) !== island) continue;
    const toll = tollGateBetween(from, b) !== null;
    let cost = estimatePathCost(from, b);
    if (toll && !opts.tollWaived && ctx.coins < 10) cost += 400;
    if (!best || cost < best.cost) {
      best = {
        name: b.name.replace(/ bank$/i, ''),
        x: b.x,
        z: b.z,
        plane: b.p,
        distance: Math.hypot(b.x - from.x, b.z - from.z),
        cost,
        toll,
        id: b.id,
      };
    }
  }
  return best;
}

/** A bank by name (`'Catherby'`, `'varrock west bank'`), or null. Use it when a player names the bank. */
export function findBank(name: string): WorldBankResult | null {
  const key = normalizeDestKey(name).replace(/ bank$/, '');
  if (!key) return null;
  const b = worldKnowledge().banks().find(bank => normalizeDestKey(bank.name).replace(/ bank$/, '') === key);
  return b ? { name: b.name.replace(/ bank$/i, ''), x: b.x, z: b.z, plane: b.p, distance: 0, cost: 0, toll: false, id: b.id } : null;
}

/**
 * Pays and passes the Al Kharid toll gate from the current side: walks to the gate, opens it (or talks to a Border
 * Guard), answers the toll question with 10 coins, and waits for the guard to move the player through. With fewer
 * than 10 coins it still tries, since Prince Ali Rescue waives the toll; a pay question then fails with a reason.
 */
export async function crossTollGate(
  bot: Pick<HelperBot, 'walkTo'> & Partial<HelperBot>,
  sdk: Pick<HelperSdk, 'getState'> & Partial<HelperSdk>,
  opts: { deadline?: number; signal?: AbortSignal; log?: (line: string) => void } = {},
): Promise<{ ok: boolean; paid: boolean; message: string }> {
  const data = worldKnowledge().crossings().find(c => /al kharid toll/i.test(c.label));
  const fee = data?.coins ?? 10;
  const answers = (data?.choices.length ? data.choices : ['Yes, ok.']).map(c => normalizeDestKey(c));
  const toll = AL_KHARID_TOLL;
  const pos = () => {
    const pl = sdk.getState()?.player;
    return pl ? { x: pl.worldX, z: pl.worldZ } : null;
  };
  const start = pos();
  if (!start) return { ok: false, paid: false, message: 'No player state' };
  const startSide = start.x >= 3268 ? 'east' : 'west';
  const crossed = () => {
    const cur = pos();
    return cur !== null && (cur.x >= 3268 ? 'east' : 'west') !== startSide;
  };
  const approach = startSide === 'west' ? toll.west : toll.east;
  if (Math.hypot(start.x - approach.x, start.z - approach.z) > 2) {
    if (opts.signal?.aborted) return { ok: false, paid: false, message: 'Aborted at the toll gate' };
    const time = opts.deadline !== undefined ? opts.deadline - Date.now() : Infinity;
    if (time <= 0) return { ok: false, paid: false, message: 'Deadline reached at the toll gate' };
    const walkPromise = Number.isFinite(time)
      ? bot.walkTo(approach.x, approach.z, 1, { timeout: Math.min(time, 120_000) })
      : bot.walkTo(approach.x, approach.z, 1);
    const outcome = await raceWalkWithSignal(walkPromise, opts.signal);
    if (crossed()) return { ok: true, paid: false, message: `Passed the ${toll.label}` };
    if (outcome.kind === 'fleeing') return { ok: false, paid: false, message: 'Aborted at the toll gate' };
    if (!outcome.res.success) return { ok: false, paid: false, message: `could not reach the ${toll.label}: ${outcome.res.message ?? 'walk failed'}` };
  }
  const coins = coinCount(sdk);

  const locs = sdk.getNearbyLocs?.() ?? sdk.getState()?.nearbyLocs ?? [];
  const gate = locs
    .filter(l => /gate/i.test(l.name) && Math.hypot(l.x - toll.gate.x, l.z - toll.gate.z) <= 3 && l.optionsWithIndex?.some(o => /^open$/i.test(o.text)))
    .sort((a, b) => Math.hypot(a.x - toll.gate.x, a.z - toll.gate.z) - Math.hypot(b.x - toll.gate.x, b.z - toll.gate.z))[0];
  if (gate) {
    const op = gate.optionsWithIndex.find(o => /^open$/i.test(o.text))!;
    if (typeof bot.interactLoc === 'function') await bot.interactLoc(gate, op.text);
    else if (typeof sdk.sendInteractLoc === 'function') await sdk.sendInteractLoc(gate.x, gate.z, gate.id, op.opIndex);
    else return { ok: false, paid: false, message: 'No interactLoc or sendInteractLoc available' };
  } else {
    const npcs = sdk.getNearbyNpcs?.() ?? sdk.getState()?.nearbyNpcs ?? [];
    const guard = npcs.filter(n => /border guard/i.test(n.name)).sort((a, b) => a.distance - b.distance)[0];
    if (!guard) return { ok: false, paid: false, message: `No gate or Border Guard visible at the ${toll.label}` };
    if (typeof bot.talkTo === 'function') await bot.talkTo(guard);
    else if (typeof sdk.sendTalkToNpc === 'function') await sdk.sendTalkToNpc(guard.index);
    else return { ok: false, paid: false, message: 'No talkTo or sendTalkToNpc available' };
  }

  let paid = false;
  for (let tick = 0; tick < 30; tick++) {
    if (crossed()) {
      await advanceDialog(bot, sdk, { maxPages: 3, deadline: opts.deadline, signal: opts.signal });
      return { ok: true, paid, message: paid ? `Paid ${fee} coins at the ${toll.label}` : `Passed the ${toll.label} (no toll asked)` };
    }
    if (opts.signal?.aborted) return { ok: false, paid, message: 'Aborted at the toll gate' };
    if (opts.deadline !== undefined && Date.now() >= opts.deadline) return { ok: false, paid, message: 'Deadline reached at the toll gate' };
    const d = sdk.getDialog?.() ?? sdk.getState()?.dialog;
    if (d?.isOpen && !d.isWaiting && hasDialogChoices(d)) {
      const pay = d.options.find(o => answers.includes(normalizeDestKey(o.text)));
      if (!pay) return { ok: false, paid, message: `unexpected toll dialog options: ${d.options.map(o => o.text).join(' | ')}` };
      if (coins < fee) {
        const no = d.options.find(o => /^no/i.test(o.text));
        if (no) await chooseDialog(bot, sdk, no.index, opts);
        return { ok: false, paid, message: `the ${toll.label} costs ${fee} coins and only ${coins} are carried (Prince Ali Rescue waives it)` };
      }
      const reply = await chooseDialog(bot, sdk, pay.index, opts);
      if (!reply.ok) return { ok: false, paid, message: `Toll reply failed: ${reply.reason}` };
      paid = true;
      continue;
    }
    if (d?.isOpen && !d.isWaiting) {
      await advanceDialog(bot, sdk, { maxPages: 1, deadline: opts.deadline, signal: opts.signal });
      continue;
    }
    await waitTicks(sdk, 1, opts);
  }
  return { ok: false, paid, message: `did not pass the ${toll.label}` };
}

/**
 * BotActions and job code share this SDK instance. Catch bad calls at their common
 * dispatch point so the job sees the field to fix. The proxy still checks every action.
 */
export function checkLocationCalls(sdk: Pick<HelperSdk, 'getState' | 'sendInteractLoc'>): void {
  const send = sdk.sendInteractLoc?.bind(sdk);
  if (!send) return;
  const invalid = (field: string): ActionResult => ({
    success: false, phase: 'validation', reason: 'malformed',
    message: `interactLoc: invalid ${field}. Use sdk.sendInteractLoc(loc.x, loc.z, loc.id, op.opIndex) with op from loc.optionsWithIndex (1-5).`,
  });
  const uint16 = (v: number) => Number.isInteger(v) && v >= 0 && v <= 65535;
  sdk.sendInteractLoc = async (x, z, locId, option: number | string = 1) => {
    if (!uint16(x)) return invalid('x');
    if (!uint16(z)) return invalid('z');
    if (!uint16(locId)) return invalid('locId');
    // A job may pass the text accepted by bot.interactLoc to the numeric SDK method.
    // Only translate it when one live option on this exact object and floor matches.
    if (typeof option === 'string') {
      const state = sdk.getState();
      const label = option.trim().toLowerCase();
      const level = state?.player?.level;
      if (!state || level === undefined || !label) return invalid('optionIndex');
      const matches = (state.nearbyLocs ?? [])
        .filter(loc => loc.x === x && loc.z === z && loc.id === locId && loc.level === level)
        .flatMap(loc => loc.optionsWithIndex ?? [])
        .filter(op => op.text.toLowerCase() === label);
      if (matches.length !== 1) return invalid('optionIndex');
      option = matches[0]!.opIndex;
    }
    if (!Number.isInteger(option) || option < 1 || option > 5) return invalid('optionIndex');
    return send(x, z, locId, option);
  };
}

// Even a wrong option can make the client chase a moving NPC. Never substitute
// an attack for a missing option. Report it before routing, including to jobs
// that ignore the result and keep trying the same operation.
function checkNpcCalls(sdk: Pick<HelperSdk, 'getState' | 'sendInteractNpc'>): void {
  const send = sdk.sendInteractNpc?.bind(sdk);
  if (!send) return;
  let previous = '';
  let repeats = 0;
  sdk.sendInteractNpc = async (index, option = 1) => {
    const state = sdk.getState();
    const npc = state?.nearbyNpcs?.find(n => n.index === index);
    const ops = npc?.optionsWithIndex;
    const reason = !Number.isInteger(option) || option < 1 || option > 5 ? 'malformed'
      : state?.nearbyNpcs && !npc ? 'npc_not_found'
      : ops && !ops.some(o => o.opIndex === option) ? 'no_matching_option'
      : npc?.reachable === false ? 'cant_reach' : null;
    if (!reason) {
      previous = '';
      return send(index, option);
    }
    const key = `${npc?.id ?? index}:${option}:${reason}`;
    repeats = key === previous ? repeats + 1 : 1;
    previous = key;
    const p = state?.player;
    const message = `interactNpc ${index} option ${option} at (${p?.worldX},${p?.worldZ}): ${reason}. ` +
      `Live options: ${ops?.map(o => o.text + '=' + o.opIndex).join(', ') || 'unknown'}. Check reachability and optionsWithIndex before retrying.`;
    if (repeats >= 3) throw new Error('Repeated rejected NPC interaction. ' + message);
    return { success: false, phase: 'validation', reason, message };
  };
}

/** Installed once on the shared instances used by both saved and ad hoc jobs. */
export function checkJobActions(bot: Partial<HelperBot> & {
  attack?(target: unknown, timeout?: number): Promise<ActionResult & { targetType?: string }>;
}, sdk: Pick<HelperSdk, 'getState' | 'sendInteractNpc' | 'sendInteractLoc'> & {
  findPath?(x: number, z: number): { success: boolean; reachedDestination?: boolean; waypoints: HelperPoint[] };
}): void {
  checkLocationCalls(sdk);
  checkNpcCalls(sdk);
  const attack = bot?.attack?.bind(bot);
  if (attack) {
    let refused = 0;
    bot.attack = async (target, timeout) => {
      const r = await attack(target, timeout);
      if (!r.success && r.targetType === 'npc' && (r.reason === 'already_in_combat' || r.reason === 'out_of_reach')) {
        if (++refused >= 4) throw new Error(`Repeated NPC attack failures (${r.reason}). Choose a reachable free target or another item source. Check ground spawns.`);
      } else refused = 0;
      return r;
    };
  }
  const walk = bot?.walkTo?.bind(bot);
  const findPath = sdk.findPath?.bind(sdk);
  if (!walk || !findPath) return;
  let lastDeadEnd = '';
  let repeats = 0;
  bot.walkTo = async (x, z, tolerance = 3, options) => {
    const p = sdk.getState()?.player;
    // The map masks ordinary doors. A non-empty partial route that still
    // falls short is a dead end even with those doors open. Empty paths and
    // unknown collision data stay with the SDK's normal retry handling.
    if (p && !p.isDead && Number.isInteger(x) && Number.isInteger(z) && tolerance >= 0 &&
        Math.max(Math.abs(x - p.worldX), Math.abs(z - p.worldZ)) > tolerance) {
      const path = findPath(x, z);
      const end = path.waypoints.at(-1);
      // At the SDK waypoint limit the route might just be truncated.
      if (path.success && path.reachedDestination === false && end && path.waypoints.length < 500 &&
          Math.max(Math.abs(x - end.x), Math.abs(z - end.z)) > tolerance) {
        const message = `Partial route from (${p.worldX},${p.worldZ}) to (${x},${z}) ends at (${end.x},${end.z}). Check the floor or quest crossing.`;
        repeats = message === lastDeadEnd ? repeats + 1 : 1;
        lastDeadEnd = message;
        if (repeats >= 3) throw new Error(message);
        return { success: false, message };
      }
    }
    lastDeadEnd = '';
    const result = await walk(x, z, tolerance, options);
    const end = sdk.getState()?.player;
    if (result.success && (!end || end.isDead || end.level !== p?.level || end.lifeId !== p?.lifeId ||
        Math.max(Math.abs(x - end.worldX), Math.abs(z - end.worldZ)) > tolerance)) {
      return { success: false, message: `Could not verify arrival at (${x},${z}). Current tile (${end?.worldX},${end?.worldZ}).` };
    }
    return result;
  };
}

// ============ Job Budget Rails ============

let jobDeadlineMs: number | null = null;

/** Sets the wall-clock deadline (epoch ms) for the active job. */
export function setJobDeadline(ms: number): void {
  jobDeadlineMs = Number.isFinite(ms) ? ms : null;
}

/** Milliseconds remaining until the job deadline, or Infinity if no deadline is set. */
export function timeLeftMs(): number {
  if (jobDeadlineMs === null) return Infinity;
  return Math.max(0, jobDeadlineMs - Date.now());
}

/** True when remaining job time is at or below `marginMs` (default 60s). */
export function shouldWrapUp(marginMs = 60_000): boolean {
  if (jobDeadlineMs === null) return false;
  return timeLeftMs() <= marginMs;
}

// ============ Structured Outcomes ============

export type JobOkOutcome<T extends Record<string, unknown> = Record<string, unknown>> = {
  __jobOutcome: 'ok';
  ok: true;
  summary: string;
} & T;

export type JobFailOutcome<T extends Record<string, unknown> = Record<string, unknown>> = {
  __jobOutcome: 'fail';
  ok: false;
  reason: string;
} & T;

/** Returns a structured success outcome object for job scripts. */
export function ok<T extends Record<string, unknown> = Record<string, unknown>>(
  summary: string,
  data?: T,
): JobOkOutcome<T> {
  return { ...(data ?? ({} as T)), __jobOutcome: 'ok', ok: true, summary };
}

/** Returns a structured failure outcome object for job scripts (recognized by the agent loop). */
export function fail<T extends Record<string, unknown> = Record<string, unknown>>(
  reason: string,
  data?: T,
): JobFailOutcome<T> {
  return { ...(data ?? ({} as T)), __jobOutcome: 'fail', ok: false, reason };
}

// ============ Safe HP & Skill Getters ============

/** Current Hitpoints level (0 if player state is unavailable). */
export function currentHp(sdk: Pick<HelperSdk, 'getState'>): number {
  return sdk.getState()?.player?.hp ?? 0;
}

/** Maximum Hitpoints level (0 if player state is unavailable). */
export function maxHp(sdk: Pick<HelperSdk, 'getState'>): number {
  return sdk.getState()?.player?.maxHp ?? 0;
}

/** Hitpoints ratio in `[0, 1]` (0 when maxHp <= 0 or player state is unavailable). */
export function hpRatio(sdk: Pick<HelperSdk, 'getState'>): number {
  const p = sdk.getState()?.player;
  return p && p.maxHp > 0 ? p.hp / p.maxHp : 0;
}

function findSkill(sdk: Pick<HelperSdk, 'getState' | 'getSkill'>, name: string): SkillState | null {
  const requested = name.trim().toLowerCase();
  const normalized = /^(hp|hitpoint|hitpoints)$/.test(requested) ? 'hitpoints' : requested;
  if (typeof sdk.getSkill === 'function') {
    const direct = sdk.getSkill(normalized);
    if (direct) return direct;
  }
  const skills = sdk.getState()?.skills ?? [];
  return skills.find(s => s.name.toLowerCase() === normalized) ?? null;
}

/** Boosted/current level of a skill (case-insensitive; aliases `hp` -> `Hitpoints`). */
export function skillLevel(sdk: Pick<HelperSdk, 'getState' | 'getSkill'>, name: string): number {
  return findSkill(sdk, name)?.level ?? 0;
}

/** Base (unboosted) level of a skill (case-insensitive; aliases `hp` -> `Hitpoints`). */
export function baseSkillLevel(sdk: Pick<HelperSdk, 'getState' | 'getSkill'>, name: string): number {
  return findSkill(sdk, name)?.baseLevel ?? 0;
}

/** True when the player exists, is alive, and (if provided) still has the expected lifeId. */
export function isAlive(sdk: Pick<HelperSdk, 'getState'>, startLifeId?: number): boolean {
  const p = sdk.getState()?.player;
  if (!p || p.isDead) return false;
  if (startLifeId !== undefined && p.lifeId !== startLifeId) return false;
  return true;
}

// ============ Tick & Action Reliability Rails ============

export interface WaitTicksResult {
  ok: boolean;
  waited: number;
  reason?: 'deadline' | 'aborted' | 'dead';
}

/** Waits up to `ticks` game ticks, stopping early on deadline, AbortSignal, or optional death. */
export async function waitTicks(
  sdk: Pick<HelperSdk, 'getState' | 'waitForTicks'>,
  ticks: number,
  opts: { deadline?: number; signal?: AbortSignal; stopOnDeath?: boolean } = {},
): Promise<WaitTicksResult> {
  const total = Math.max(0, Math.floor(ticks));
  let waited = 0;
  for (let i = 0; i < total; i++) {
    if (opts.signal?.aborted) return { ok: false, waited, reason: 'aborted' };
    if (opts.deadline !== undefined && Date.now() >= opts.deadline) return { ok: false, waited, reason: 'deadline' };
    if (opts.stopOnDeath && !isAlive(sdk)) return { ok: false, waited, reason: 'dead' };
    if (typeof sdk.waitForTicks === 'function') {
      await sdk.waitForTicks(1);
    } else {
      await new Promise(resolve => setTimeout(resolve, 600));
    }
    waited++;
  }
  if (opts.signal?.aborted) return { ok: false, waited, reason: 'aborted' };
  if (opts.deadline !== undefined && Date.now() >= opts.deadline) return { ok: false, waited, reason: 'deadline' };
  if (opts.stopOnDeath && !isAlive(sdk)) return { ok: false, waited, reason: 'dead' };
  return { ok: true, waited };
}

export interface WaitUntilResult {
  ok: boolean;
  ticks: number;
  state: HelperWorldState | null;
  reason: 'matched' | 'timeout' | 'deadline' | 'aborted' | 'dead';
}

/** Polls `predicate` once per tick until it returns true or a limit is reached. */
export async function waitUntil(
  sdk: Pick<HelperSdk, 'getState' | 'waitForTicks'>,
  predicate: (state: HelperWorldState | null) => boolean,
  opts: { maxTicks?: number; deadline?: number; signal?: AbortSignal; stopOnDeath?: boolean } = {},
): Promise<WaitUntilResult> {
  const maxTicks = Math.max(0, Math.floor(opts.maxTicks ?? 50));
  for (let ticks = 0; ticks <= maxTicks; ticks++) {
    const state = sdk.getState();
    if (opts.signal?.aborted) return { ok: false, ticks, state, reason: 'aborted' };
    if (opts.stopOnDeath && !isAlive(sdk)) return { ok: false, ticks, state, reason: 'dead' };
    if (predicate(state)) return { ok: true, ticks, state, reason: 'matched' };
    if (ticks === maxTicks) break;
    if (opts.deadline !== undefined && Date.now() >= opts.deadline) {
      return { ok: false, ticks, state, reason: 'deadline' };
    }
    const w = await waitTicks(sdk, 1, opts);
    if (!w.ok) return { ok: false, ticks: ticks + w.waited, state: sdk.getState(), reason: w.reason ?? 'aborted' };
  }
  return { ok: false, ticks: maxTicks, state: sdk.getState(), reason: 'timeout' };
}

export interface MessageTally {
  pull(): GameMessage[];
  all(): readonly GameMessage[];
  count(re: RegExp): number;
}

/**
 * Tracks new `gameMessages` across the client's 50-entry rolling buffer without double-counting
 * or losing messages within the same tick/observation.
 */
export function messageTally(sdk: Pick<HelperSdk, 'getState'>, typeFilter?: number): MessageTally {
  const seen: GameMessage[] = [];
  const perGroup = new Map<string, number>();
  const pull = (): GameMessage[] => {
    const fresh: GameMessage[] = [];
    const nth = new Map<string, number>();
    const msgs = sdk.getState()?.gameMessages ?? [];
    for (const m of msgs) {
      if (typeFilter !== undefined && m.type !== typeFilter) continue;
      const g = typeof m.observationId === 'number' ? `o${m.observationId}` : `t${m.tick}`;
      const k = (nth.get(g) ?? 0) + 1;
      nth.set(g, k);
      if (k > (perGroup.get(g) ?? 0)) {
        perGroup.set(g, k);
        seen.push(m);
        fresh.push(m);
      }
    }
    return fresh;
  };
  return {
    pull,
    all: () => {
      pull();
      return seen;
    },
    count: (re: RegExp) => {
      pull();
      return seen.filter(m => {
        re.lastIndex = 0;
        return re.test(m.text);
      }).length;
    },
  };
}

export interface CheckedResult<T> {
  ok: boolean;
  label: string;
  rejected: boolean;
  messages: GameMessage[];
  result: T;
  reason?: string;
}

/**
 * Runs an action while watching `opFeedback.opRejectedCount` and newly arrived `gameMessages`,
 * then optionally runs `verify()` to confirm the game-state effect.
 */
export async function checked<T>(
  sdk: Pick<HelperSdk, 'getState'>,
  label: string,
  actionFn: () => Promise<T>,
  verify?: (result: T, state: HelperWorldState | null) => boolean | Promise<boolean>,
): Promise<CheckedResult<T>> {
  const tally = messageTally(sdk);
  tally.pull();
  const rejectedBefore = sdk.getState()?.opFeedback?.opRejectedCount ?? 0;
  const result = await actionFn();
  const messages = tally.pull();
  const stateAfter = sdk.getState();
  const rejectedAfter = stateAfter?.opFeedback?.opRejectedCount ?? rejectedBefore;
  const rejected = rejectedAfter > rejectedBefore;
  const actionSuccess =
    typeof result === 'object' && result !== null && 'success' in result
      ? Boolean((result as { success?: unknown }).success)
      : true;
  const actionMsg =
    typeof result === 'object' && result !== null && 'message' in result && typeof (result as { message?: unknown }).message === 'string'
      ? (result as { message: string }).message
      : undefined;

  if (!actionSuccess) {
    return { ok: false, label, rejected, messages, result, reason: actionMsg ?? `${label} failed` };
  }
  if (rejected) {
    return { ok: false, label, rejected: true, messages, result, reason: `${label} was rejected by server` };
  }
  if (verify) {
    const verified = await verify(result, stateAfter);
    if (!verified) {
      return { ok: false, label, rejected: false, messages, result, reason: `${label} did not pass verification` };
    }
  }
  return { ok: true, label, rejected: false, messages, result };
}

export interface DialogAdvanceResult {
  ok: boolean;
  reason?: string;
  pageId?: string;
  pages: number;
  hasOptions: boolean;
  options: DialogOption[];
  closed: boolean;
}

const CONTINUE_BUTTON = /^click here to continue$/i;

/** Follow only a named conversation and the player's exact, ordered replies.
 * A click acknowledgement alone proves neither a reply nor quest completion. */
export async function questDialogue(
  sdk: Pick<HelperSdk, 'getState' | 'sendInteractNpc' | 'clickDialogByText' | 'waitForTicks'>,
  plan: { npc: string; choices: string[] },
) {
  const failed = { success: false };
  const normalize = (s: string) => s.trim().toLowerCase().replaceAll('’', "'").replace(/\s+/g, ' ');
  const targetNpc = normalize(plan.npc);
  const expectedChoices = plan.choices.map(normalize);
  const start = sdk.getState();
  const player = start?.player;
  const targets = start?.nearbyNpcs?.filter(n => normalize(n.name) === targetNpc);
  const target = targets?.length === 1 ? targets[0] : undefined;
  const talk = target?.optionsWithIndex.find(o => /^talk[- ]to$/i.test(o.text));
  const safe = (s: HelperWorldState | null) => s?.player && s.player.hp > 0 && !s.player.isDead &&
    !s.player.combat?.inCombat && s.player.lifeId === player?.lifeId && s.player.level === player?.level &&
    !s.bank?.isOpen && !s.interface?.isOpen && !shouldWrapUp(3_000);
  if (!player || !safe(start) || start?.dialog?.isOpen || !target || target.reachable === false || !talk ||
      !sdk.sendInteractNpc || !sdk.waitForTicks || !sdk.clickDialogByText) return failed;
  if (!(await sdk.sendInteractNpc(target.index, talk.opIndex)).success) return failed;

  const seen = new Set<string>();
  let chosen = 0, closed = 0, replied = false;
  for (let t = 0; t < 90; t++) {
    await sdk.waitForTicks(1);
    const state = sdk.getState();
    if (!safe(state)) return failed;
    const d = state?.dialog;
    if (!d) return failed;
    if (!d.isOpen) {
      if (seen.size && ++closed >= 3) return { success: replied && chosen === expectedChoices.length };
      continue;
    }
    closed = 0;
    if (d.isWaiting || !d.pageId || seen.has(d.pageId)) continue;
    let button;
    if (hasDialogChoices(d)) {
      const options = d.options.filter(o => normalize(o.text) === expectedChoices[chosen]);
      if (!replied || options.length !== 1) return failed;
      button = options[0];
      chosen++;
      replied = false;
    } else {
      const parts = d.allComponents?.map(c => normalize(c.text)).filter(Boolean) ?? [];
      if (parts.length < 2) return failed;
      if (parts[0] === targetNpc) replied = true;
      else if (parts[0] !== normalize(player.name)) return failed;
      button = d.options[0];
    }
    if (button?.componentId === undefined) return failed;
    seen.add(d.pageId);
    const label = button.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!(await sdk.clickDialogByText(new RegExp('^' + label + '$'))).success) return failed;
  }
  return failed;
}

function hasDialogChoices(dialog: DialogState): boolean {
  return dialog.options.length > 0
    && !(dialog.options.length === 1 && CONTINUE_BUTTON.test(dialog.options[0]!.text));
}

/**
 * Advances click-to-continue dialog pages with a single clean click per page/tick,
 * respecting `dialog.isWaiting` and `dialog.pageId` so it never double-clicks.
 * Stops as soon as options appear or the dialog closes.
 */
export async function advanceDialog(
  _bot: Partial<HelperBot>,
  sdk: Pick<HelperSdk, 'getState' | 'getDialog' | 'sendClickDialog' | 'clickDialogByText' | 'waitForTicks'>,
  opts: { maxPages?: number; deadline?: number; signal?: AbortSignal } = {},
): Promise<DialogAdvanceResult> {
  const maxPages = Math.max(1, opts.maxPages ?? 15);
  let pages = 0;
  let lastClickedPageId: string | undefined;

  for (let step = 0; step < maxPages * 3; step++) {
    if (opts.signal?.aborted) break;
    if (opts.deadline !== undefined && Date.now() >= opts.deadline) break;
    const dialog = sdk.getDialog?.() ?? sdk.getState()?.dialog;
    if (!dialog?.isOpen) {
      return { ok: true, pages, hasOptions: false, options: [], closed: true };
    }
    if (!dialog.isWaiting && hasDialogChoices(dialog)) {
      return { ok: true, pages, hasOptions: true, pageId: dialog.pageId, options: dialog.options, closed: false };
    }
    if (dialog.isWaiting || (dialog.pageId !== undefined && dialog.pageId === lastClickedPageId)) {
      await waitTicks(sdk, 1, opts);
      continue;
    }
    if (pages >= maxPages) break;
    lastClickedPageId = dialog.pageId;
    const button = dialog.options[0];
    const clicked = button?.componentId !== undefined && dialog.pageId && sdk.clickDialogByText
      ? await sdk.clickDialogByText(CONTINUE_BUTTON)
      : await sdk.sendClickDialog?.(button?.index ?? 0);
    if (!clicked?.success) {
      return {
        ok: false, pages, hasOptions: false, options: [], closed: false,
        reason: clicked?.reason ?? clicked?.message ?? 'no_click_method',
      };
    }
    pages++;
    await waitTicks(sdk, 1, opts);
  }

  const finalDialog = sdk.getDialog?.() ?? sdk.getState()?.dialog;
  const hasOptions = Boolean(finalDialog?.isOpen && !finalDialog.isWaiting && hasDialogChoices(finalDialog));
  return {
    ok: !finalDialog?.isOpen || hasOptions,
    pages,
    hasOptions,
    pageId: hasOptions ? finalDialog?.pageId : undefined,
    options: hasOptions ? finalDialog!.options : [],
    closed: !finalDialog?.isOpen,
  };
}

/**
 * Advances any preceding continue pages, then chooses a dialog option by visible text,
 * RegExp, or server-assigned 1-based option index.
 */
export async function chooseDialog(
  bot: Partial<HelperBot>,
  sdk: Pick<HelperSdk, 'getState' | 'getDialog' | 'sendClickDialog' | 'clickDialogByText' | 'waitForTicks'>,
  choice: string | RegExp | number,
  opts: { maxAdvance?: number; deadline?: number; signal?: AbortSignal } = {},
): Promise<{ ok: boolean; chosen?: string; reason?: string }> {
  const adv = await advanceDialog(bot, sdk, {
    maxPages: opts.maxAdvance ?? 15,
    deadline: opts.deadline,
    signal: opts.signal,
  });
  if (opts.signal?.aborted) return { ok: false, reason: 'aborted' };
  if (opts.deadline !== undefined && Date.now() >= opts.deadline) return { ok: false, reason: 'deadline' };
  if (!adv.ok) return { ok: false, reason: adv.reason ?? 'no_options' };
  const dialog = sdk.getDialog?.() ?? sdk.getState()?.dialog;
  if (!dialog?.isOpen) {
    return { ok: false, reason: 'no_dialog' };
  }
  if (!adv.hasOptions || dialog.isWaiting || !hasDialogChoices(dialog)) {
    return { ok: false, reason: 'no_options' };
  }
  if (dialog.pageId !== adv.pageId) return { ok: false, reason: 'stale_dialog' };

  // An index belongs to the server. A missing index must never select a different reply by position.
  const match = dialog.options.find(o => {
    if (typeof choice === 'number') return o.index === choice;
    if (typeof choice === 'string') return o.text.toLowerCase().includes(choice.toLowerCase());
    choice.lastIndex = 0;
    return choice.test(o.text);
  });
  if (!match) return { ok: false, reason: 'no_match' };

  let result: ActionResult;
  if (sdk.clickDialogByText && dialog.pageId && match.componentId !== undefined) {
    // Bind even numeric choices to this page. The SDK clicks the first matching label.
    if (dialog.options.find(o => o.text === match.text) !== match) return { ok: false, reason: 'ambiguous_reply' };
    const label = match.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    result = await sdk.clickDialogByText(new RegExp(`^${label}$`));
  } else if (sdk.sendClickDialog) {
    result = await sdk.sendClickDialog(match.index);
  } else {
    return { ok: false, reason: 'no_click_method' };
  }
  if (!result.success) return { ok: false, reason: result.reason ?? result.message };
  await waitTicks(sdk, 1, opts);
  return { ok: true, chosen: match.text };
}

export interface TalkThroughResult {
  /** The talk ended by itself and every reply was given. */
  ok: boolean;
  /** Continue pages clicked. */
  pages: number;
  /** The replies clicked, in order. */
  chosen: string[];
  /** The replies in `choices` that never came up. */
  left: (string | RegExp)[];
  /** The replies on the open page, when none of `choices` fits it. */
  options: string[];
  reason?: string;
}

/** Turns without a new page before a talk counts as stuck. */
const TALK_STALL_TURNS = 20;

/**
 * Follows an open talk to its real end: clicks every continue page and gives the replies of `choices`,
 * each once, when they come up. A quest script often saves its stage only after the last page, so a
 * talk that stops at the reply changes nothing. A script can also close the window while an NPC walks
 * or a ladder is climbed, and then talk on: the talk has ended after `quietTicks` with no window.
 * A page with no fitting reply stays open, so that the caller can read `options` and go on.
 */
export async function talkThrough(
  bot: Partial<HelperBot>,
  sdk: Pick<HelperSdk, 'getState' | 'getDialog' | 'sendClickDialog' | 'clickDialogByText' | 'waitForTicks'>,
  choices: (string | RegExp)[] = [],
  opts: { maxPages?: number; quietTicks?: number; deadline?: number; signal?: AbortSignal } = {},
): Promise<TalkThroughResult> {
  const maxPages = Math.max(1, opts.maxPages ?? 100);
  const quietTicks = Math.max(1, opts.quietTicks ?? 10);
  const wait = { deadline: opts.deadline, signal: opts.signal };
  const left = [...choices];
  const chosen: string[] = [];
  let pages = 0;
  let quiet = 0;
  let stalled = 0;
  let opened = false;
  let answeredPageId: string | undefined;
  const end = (reason?: string, options: string[] = []): TalkThroughResult =>
    ({ ok: reason === undefined, pages, chosen, left, options, ...(reason === undefined ? {} : { reason }) });

  while (true) {
    if (opts.signal?.aborted) return end('aborted');
    if (opts.deadline !== undefined && Date.now() >= opts.deadline) return end('deadline');
    const dialog = sdk.getDialog?.() ?? sdk.getState()?.dialog;
    if (!dialog?.isOpen) {
      if (quiet >= quietTicks) return end(!opened ? 'no_dialog' : left.length > 0 ? 'choices_left' : undefined);
      quiet++;
      await waitTicks(sdk, 1, wait);
      continue;
    }
    opened = true;
    quiet = 0;
    if (stalled >= TALK_STALL_TURNS) return end('stalled', dialog.options.map(o => o.text));
    if (dialog.isWaiting || (dialog.pageId !== undefined && dialog.pageId === answeredPageId)) {
      stalled++;
      await waitTicks(sdk, 1, wait);
      continue;
    }
    if (hasDialogChoices(dialog)) {
      const fits = (choice: string | RegExp) => dialog.options.find(o =>
        typeof choice === 'string' ? o.text.toLowerCase().includes(choice.toLowerCase()) : o.text.search(choice) >= 0);
      const at = left.findIndex(fits);
      if (at < 0) return end('unexpected_choice', dialog.options.map(o => o.text));
      const option = fits(left[at]!)!;
      const reply = await chooseDialog(bot, sdk, option.index, wait);
      if (reply.ok) {
        left.splice(at, 1);
        chosen.push(option.text);
        answeredPageId = dialog.pageId;
        stalled = 0;
      } else if (reply.reason === 'stale_dialog') {
        stalled++;
      } else return end(reply.reason ?? 'click_failed', dialog.options.map(o => o.text));
      continue;
    }
    if (pages >= maxPages) return end('page_limit');
    const step = await advanceDialog(bot, sdk, { maxPages: 1, ...wait });
    if (!step.ok && step.reason && step.reason !== 'stale_dialog') return end(step.reason);
    pages += step.pages;
    stalled = step.pages > 0 ? 0 : stalled + 1;
  }
}

const toNameRegex = (name: string | RegExp | undefined, fallback: RegExp): RegExp => {
  if (typeof name === 'string') {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(escaped, 'i');
  }
  if (name instanceof RegExp) return new RegExp(name.source, name.flags.replace(/[gy]/g, ''));
  return fallback;
};

/** Opens a nearby closed door or gate within `maxDist` tiles, optionally closest to `toward`. */
export async function openNearbyDoor(
  bot: Partial<HelperBot>,
  sdk: Pick<HelperSdk, 'getState' | 'getNearbyLocs' | 'sendInteractLoc' | 'waitForTicks'>,
  opts: { maxDist?: number; toward?: HelperPoint; name?: string | RegExp } = {},
): Promise<{ ok: boolean; opened: boolean; door?: NearbyLoc; message: string }> {
  const maxDist = opts.maxDist ?? 8;
  const nameRe = toNameRegex(opts.name, /door|gate/i);
  const locs = sdk.getNearbyLocs?.() ?? sdk.getState()?.nearbyLocs ?? [];
  const candidates = locs.filter(l => {
    nameRe.lastIndex = 0;
    return l.distance <= maxDist
      && l.reachable !== false
      && nameRe.test(l.name)
      && l.optionsWithIndex?.some(o => /^open$/i.test(o.text));
  });
  if (candidates.length === 0) {
    return { ok: false, opened: false, message: 'No closed door or gate nearby' };
  }
  candidates.sort((a, b) => {
    if (opts.toward) {
      return Math.hypot(a.x - opts.toward.x, a.z - opts.toward.z) - Math.hypot(b.x - opts.toward.x, b.z - opts.toward.z);
    }
    return a.distance - b.distance;
  });
  const door = candidates[0]!;
  if (typeof bot.openDoor === 'function') {
    const res = await bot.openDoor(door);
    return { ok: res.success, opened: res.success, door: res.door ?? door, message: res.message ?? (res.success ? `Opened ${door.name}` : `Failed to open ${door.name}`) };
  }
  const openOpt = door.optionsWithIndex.find(o => /^open$/i.test(o.text))!;
  if (typeof sdk.sendInteractLoc !== 'function') {
    return { ok: false, opened: false, door, message: 'No openDoor or sendInteractLoc available' };
  }
  const r = await sdk.sendInteractLoc(door.x, door.z, door.id, openOpt.opIndex);
  if (!r.success) {
    return { ok: false, opened: false, door, message: r.message };
  }
  const wait = await waitUntil(sdk, s => {
    const cur = (s?.nearbyLocs ?? []).find(l => l.x === door.x && l.z === door.z && l.id === door.id);
    if (!cur) return true;
    return !cur.optionsWithIndex.some(o => /^open$/i.test(o.text));
  }, { maxTicks: 6 });
  return { ok: wait.ok, opened: wait.ok, door, message: wait.ok ? `Opened ${door.name}` : `Door ${door.name} did not open` };
}

/** Climbs a nearby staircase, ladder, or trapdoor in the requested direction (`'up' | 'down'`). */
export async function climbStairs(
  bot: Partial<HelperBot>,
  sdk: Pick<HelperSdk, 'getState' | 'getNearbyLocs' | 'getDialog' | 'sendInteractLoc' | 'sendClickDialog' | 'clickDialogByText' | 'waitForTicks'>,
  direction: 'up' | 'down',
  opts: { maxDist?: number; name?: string | RegExp } = {},
): Promise<{ ok: boolean; fromPlane: number; toPlane: number; loc?: NearbyLoc; message: string }> {
  const p = sdk.getState()?.player;
  if (!p) return { ok: false, fromPlane: 0, toPlane: 0, message: 'No player state' };
  const fromPlane = p.level ?? 0;
  const fromZ = p.worldZ;
  const maxDist = opts.maxDist ?? 15;
  const nameRe = toNameRegex(opts.name, /stair|ladder|trapdoor|steps/i);
  const dirOptRe = direction === 'up' ? /^climb[- ]?up$/i : /^climb[- ]?down$/i;
  const locs = (sdk.getNearbyLocs?.() ?? sdk.getState()?.nearbyLocs ?? [])
    .filter(l => l.distance <= maxDist && l.reachable !== false);

  const pickOption = (loc: NearbyLoc) => {
    nameRe.lastIndex = 0;
    return loc.optionsWithIndex?.find(o => { dirOptRe.lastIndex = 0; return dirOptRe.test(o.text); })
      ?? (nameRe.test(loc.name) ? loc.optionsWithIndex?.find(o => /^climb$/i.test(o.text)) : undefined);
  };

  const candidates = locs
    .map(loc => ({ loc, opt: pickOption(loc) }))
    .filter((entry): entry is { loc: NearbyLoc; opt: { text: string; opIndex: number } } => {
      if (!entry.opt) return false;
      if (opts.name !== undefined) {
        nameRe.lastIndex = 0;
        return nameRe.test(entry.loc.name);
      }
      return true;
    })
    .sort((a, b) => a.loc.distance - b.loc.distance);

  const chosen = candidates[0];
  if (!chosen) {
    return { ok: false, fromPlane, toPlane: fromPlane, message: `No ${direction} stairs or ladder within ${maxDist} tiles` };
  }

  if (typeof bot.interactLoc === 'function') {
    const res = await bot.interactLoc(chosen.loc, chosen.opt.text);
    if (!res.success && !(sdk.getDialog?.()?.isOpen || sdk.getState()?.dialog?.isOpen)) {
      return { ok: false, fromPlane, toPlane: sdk.getState()?.player?.level ?? fromPlane, loc: chosen.loc, message: res.message ?? 'Climb failed' };
    }
  } else if (typeof sdk.sendInteractLoc === 'function') {
    const res = await sdk.sendInteractLoc(chosen.loc.x, chosen.loc.z, chosen.loc.id, chosen.opt.opIndex);
    if (!res.success) {
      return { ok: false, fromPlane, toPlane: fromPlane, loc: chosen.loc, message: res.message };
    }
  } else {
    return { ok: false, fromPlane, toPlane: fromPlane, loc: chosen.loc, message: 'No interactLoc or sendInteractLoc available' };
  }

  const transitioned = (s: HelperWorldState | null): boolean => {
    const cur = s?.player;
    if (!cur) return false;
    return (cur.level ?? 0) !== fromPlane || Math.abs(cur.worldZ - fromZ) > 100;
  };

  // Handle "Climb up or down?" dialog if a middle-floor staircase opens one.
  await waitUntil(sdk, s => transitioned(s) || Boolean(s?.dialog?.isOpen), { maxTicks: 8 });
  if (!transitioned(sdk.getState()) && (sdk.getDialog?.()?.isOpen || sdk.getState()?.dialog?.isOpen)) {
    await chooseDialog(bot, sdk, direction === 'up' ? /up/i : /down/i, { maxAdvance: 4 });
  }

  const res = await waitUntil(sdk, transitioned, { maxTicks: 10 });
  const toPlane = sdk.getState()?.player?.level ?? fromPlane;
  return {
    ok: res.ok,
    fromPlane,
    toPlane,
    loc: chosen.loc,
    message: res.ok ? `Climbed ${direction} (${fromPlane} -> ${toPlane})` : `Did not change floor after interacting with ${chosen.loc.name}`,
  };
}

// Gangplank loc IDs from vendor/rs-sdk: `_off` exits ship decks, `_on` boards ships.
const DISEMBARK_PLANK_IDS = new Set([2082, 2084, 2086, 2088, 2413, 2415]);
const BOARD_PLANK_IDS = new Set([2081, 2083, 2085, 2087, 2412, 2414]);

interface SailRouteSpec {
  npc: RegExp;
  choices: RegExp[];
  boardPlankOnly?: boolean;
}

const CUSTOMS_OFFICER_RE = /customs officer/i;
/** The customs officer west of this x stands in Brimhaven. That ship goes to Ardougne, every other one to Port Sarim. */
const BRIMHAVEN_OFFICER_MAX_X = 2815;
// The officer asks for a search, then for 30 coins. The last reply is "Ok.".
const CUSTOMS_CHOICES = [/yes|pay|search|journey/i, /^ok\.?$/i];

const SAIL_ROUTES: Record<string, SailRouteSpec> = {
  karamja: { npc: /captain tobias|seaman (?:lorris|thresnor)/i, choices: [/yes/i, /karamja/i] },
  'musa point': { npc: /captain tobias|seaman (?:lorris|thresnor)/i, choices: [/yes/i, /karamja/i] },
  entrana: { npc: /monk of entrana/i, choices: [/yes|okay|search/i, /entrana/i] },
  'port sarim': { npc: /customs officer|monk of entrana/i, choices: [...CUSTOMS_CHOICES, /port sarim/i] },
  mainland: { npc: /customs officer|monk of entrana/i, choices: [...CUSTOMS_CHOICES, /port sarim/i] },
  brimhaven: { npc: /captain barnaby|trader crewmember/i, choices: [/brimhaven/i, /yes|okay/i] },
  ardougne: { npc: /captain barnaby|trader crewmember|customs officer/i, choices: [/ardougne/i, /okay/i, ...CUSTOMS_CHOICES] },
  catherby: { npc: /trader crewmember/i, choices: [/catherby/i, /yes|okay/i] },
  khazard: { npc: /trader crewmember/i, choices: [/khazard/i, /yes|okay/i] },
  crandor: { npc: /ned/i, choices: [/yes|sail/i] },
};

/** Disembarks a ship deck across its exit gangplank using pure SDK loc interactions. */
export async function disembark(
  bot: Partial<HelperBot>,
  sdk: Pick<HelperSdk, 'getState' | 'getNearbyLocs' | 'getDialog' | 'findNearbyLoc' | 'sendInteractLoc' | 'sendClickDialog' | 'clickDialogByText' | 'waitForTicks'>,
  opts: { attempts?: number; deadline?: number; signal?: AbortSignal } = {},
): Promise<{ ok: boolean; message: string }> {
  const attempts = opts.attempts ?? 4;
  for (let i = 0; i < attempts; i++) {
    if (opts.signal?.aborted) return { ok: false, message: 'Aborted while disembarking' };
    if (opts.deadline !== undefined && Date.now() >= opts.deadline) return { ok: false, message: 'Deadline reached while disembarking' };
    if ((sdk.getState()?.player?.level ?? 0) === 0) {
      return { ok: true, message: 'On ground level' };
    }
    await advanceDialog(bot, sdk, { maxPages: 6, deadline: opts.deadline, signal: opts.signal });
    if ((sdk.getState()?.player?.level ?? 0) === 0) {
      return { ok: true, message: 'Disembarked onto dock' };
    }

    const locs = sdk.getNearbyLocs?.() ?? sdk.getState()?.nearbyLocs ?? [];
    const hasCross = (l: NearbyLoc) => /^gangplank$/i.test(l.name) && l.optionsWithIndex?.some(o => /^cross$/i.test(o.text));
    const exitPlanks = locs
      .filter(l => hasCross(l) && DISEMBARK_PLANK_IDS.has(l.id))
      .sort((a, b) => a.distance - b.distance);
    const nonBoard = locs
      .filter(l => hasCross(l) && !BOARD_PLANK_IDS.has(l.id))
      .sort((a, b) => a.distance - b.distance);
    const queried = sdk.findNearbyLoc?.(/^gangplank$/i, { withOption: /^cross$/i, reachable: true }) ?? null;
    const plank = exitPlanks[0] ?? (queried && !BOARD_PLANK_IDS.has(queried.id) ? queried : null) ?? nonBoard[0] ?? queried;

    if (!plank) {
      await waitTicks(sdk, 2, opts);
      continue;
    }

    if (plank.distance > 1 && typeof bot.walkTo === 'function') {
      await bot.walkTo(plank.x, plank.z, 1);
      if ((sdk.getState()?.player?.level ?? 0) === 0) return { ok: true, message: 'Disembarked onto dock' };
    }

    const crossOpt = plank.optionsWithIndex.find(o => /^cross$/i.test(o.text));
    const opIndex = crossOpt?.opIndex ?? 1;
    if (typeof sdk.sendInteractLoc === 'function') {
      await sdk.sendInteractLoc(plank.x, plank.z, plank.id, opIndex);
    } else if (typeof bot.interactLoc === 'function') {
      await bot.interactLoc(plank, 'Cross');
    } else {
      return { ok: false, message: 'No sendInteractLoc or interactLoc available' };
    }

    const landed = await waitUntil(sdk, s => (s?.player?.level ?? 1) === 0, {
      maxTicks: 10,
      deadline: opts.deadline,
      signal: opts.signal,
    });
    if (landed.ok) {
      await advanceDialog(bot, sdk, { maxPages: 4, deadline: opts.deadline, signal: opts.signal });
      return { ok: true, message: 'Disembarked onto dock' };
    }
  }
  return { ok: false, message: 'Failed to disembark ship' };
}

/** Boards or charters a ship to `destination` (e.g. `'karamja'`, `'entrana'`, `'port sarim'`), then disembarks. */
export async function sail(
  bot: Partial<HelperBot>,
  sdk: Pick<HelperSdk, 'getState' | 'getNearbyNpcs' | 'getNearbyLocs' | 'getDialog' | 'findNearbyNpc' | 'findNearbyLoc' | 'sendTalkToNpc' | 'sendInteractLoc' | 'sendClickDialog' | 'clickDialogByText' | 'waitForTicks'>,
  destination: string | { npc: string | RegExp; choices?: (string | RegExp)[]; boardPlank?: boolean },
  opts: { deadline?: number; signal?: AbortSignal } = {},
): Promise<{ ok: boolean; destination: string; message: string }> {
  const destLabel = typeof destination === 'string' ? destination.trim() : 'custom';
  const start = sdk.getState()?.player;
  if (!start) return { ok: false, destination: destLabel, message: 'No player state' };

  // Already on a deck -> just disembark.
  if ((start.level ?? 0) === 1) {
    const off = await disembark(bot, sdk, opts);
    return { ok: off.ok, destination: destLabel, message: off.message };
  }

  const route: SailRouteSpec | null = typeof destination === 'string'
    ? (SAIL_ROUTES[normalizeDestKey(destination)] ?? null)
    : {
        npc: toNameRegex(destination.npc, /.*/),
        choices: (destination.choices ?? [/yes/i]).map(c => toNameRegex(c, /yes/i)),
        boardPlankOnly: destination.boardPlank,
      };

  // Check if a dockside boarding gangplank (`_on`) is right next to us when requested or no NPC is configured.
  const locs = sdk.getNearbyLocs?.() ?? sdk.getState()?.nearbyLocs ?? [];
  const boardPlank = locs.find(
    l => /^gangplank$/i.test(l.name) && BOARD_PLANK_IDS.has(l.id) && l.optionsWithIndex?.some(o => /^cross$/i.test(o.text)),
  );

  if (route?.boardPlankOnly && boardPlank && typeof sdk.sendInteractLoc === 'function') {
    const op = boardPlank.optionsWithIndex.find(o => /^cross$/i.test(o.text))!.opIndex;
    await sdk.sendInteractLoc(boardPlank.x, boardPlank.z, boardPlank.id, op);
    const boarded = await waitUntil(sdk, s => (s?.player?.level ?? 0) === 1, { maxTicks: 10, ...opts });
    if (boarded.ok) {
      const off = await disembark(bot, sdk, opts);
      return { ok: off.ok, destination: destLabel, message: off.message };
    }
  }

  if (!route) {
    return { ok: false, destination: destLabel, message: `Unknown sail destination: ${destLabel}` };
  }

  const npcs = sdk.getNearbyNpcs?.() ?? sdk.getState()?.nearbyNpcs ?? [];
  const npc = sdk.findNearbyNpc?.(route.npc, { reachable: true })
    ?? npcs.filter(n => { route.npc.lastIndex = 0; return route.npc.test(n.name); }).sort((a, b) => a.distance - b.distance)[0];
  if (!npc) {
    if (boardPlank && typeof sdk.sendInteractLoc === 'function') {
      const op = boardPlank.optionsWithIndex.find(o => /^cross$/i.test(o.text))!.opIndex;
      await sdk.sendInteractLoc(boardPlank.x, boardPlank.z, boardPlank.id, op);
      const boarded = await waitUntil(sdk, s => (s?.player?.level ?? 0) === 1, { maxTicks: 10, ...opts });
      if (boarded.ok) {
        const off = await disembark(bot, sdk, opts);
        return { ok: off.ok, destination: destLabel, message: off.message };
      }
    }
    return { ok: false, destination: destLabel, message: `No sailor NPC found for ${destLabel}` };
  }

  const key = normalizeDestKey(destLabel);
  if (CUSTOMS_OFFICER_RE.test(npc.name) && (key === 'port sarim' || key === 'ardougne')) {
    const goesTo = start.worldX < BRIMHAVEN_OFFICER_MAX_X ? 'ardougne' : 'port sarim';
    if (goesTo !== key) {
      return { ok: false, destination: destLabel, message: `This customs officer sails to ${goesTo}, not to ${key}. No coins were paid.` };
    }
  }

  const startX = start.worldX;
  const startZ = start.worldZ;
  if (typeof bot.talkTo === 'function') {
    const t = await bot.talkTo(npc);
    if (!t.success) return { ok: false, destination: destLabel, message: t.message ?? `Could not talk to ${npc.name}` };
  } else if (typeof sdk.sendTalkToNpc === 'function') {
    const t = await sdk.sendTalkToNpc(npc.index);
    if (!t.success) return { ok: false, destination: destLabel, message: t.message };
  }

  for (let tick = 0; tick < 45; tick++) {
    if (opts.signal?.aborted) return { ok: false, destination: destLabel, message: 'Aborted while sailing' };
    if (opts.deadline !== undefined && Date.now() >= opts.deadline) return { ok: false, destination: destLabel, message: 'Deadline reached while sailing' };
    const cur = sdk.getState()?.player;
    if (cur && ((cur.level ?? 0) === 1 || Math.hypot(cur.worldX - startX, cur.worldZ - startZ) > 30)) {
      if ((cur.level ?? 0) === 1) {
        const off = await disembark(bot, sdk, opts);
        return { ok: off.ok, destination: destLabel, message: off.message };
      }
      return { ok: true, destination: destLabel, message: `Sailed to ${destLabel}` };
    }
    const d = sdk.getDialog?.() ?? sdk.getState()?.dialog;
    if (d?.isOpen && !d.isWaiting) {
      if (hasDialogChoices(d)) {
        const match = d.options.find(o => route.choices.some(re => { re.lastIndex = 0; return re.test(o.text); }));
        if (!match) return { ok: false, destination: destLabel, message: 'No matching sailing reply' };
        const reply = await chooseDialog(bot, sdk, match.index, opts);
        if (!reply.ok) return { ok: false, destination: destLabel, message: `Sailing reply failed: ${reply.reason}` };
        continue;
      }
      await advanceDialog(bot, sdk, { maxPages: 1, deadline: opts.deadline, signal: opts.signal });
      continue;
    }
    await waitTicks(sdk, 1, opts);
  }

  return { ok: false, destination: destLabel, message: `Timed out sailing to ${destLabel}` };
}

// ============ Inventory, Equipment, Bank & Scan Helpers ============

/** True when an item matching `nameOrRe` is present in EITHER inventory OR equipped gear. */
export function hasTool(
  sdk: Pick<HelperSdk, 'getState' | 'getInventory' | 'getEquipment' | 'findInventoryItem' | 'findEquipmentItem'>,
  nameOrRe: string | RegExp,
): boolean {
  const re = typeof nameOrRe === 'string'
    ? new RegExp(nameOrRe.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    : new RegExp(nameOrRe.source, nameOrRe.flags.replace(/[gy]/g, ''));
  const inv = sdk.getInventory?.() ?? sdk.getState()?.inventory ?? [];
  if (inv.some(it => re.test(it.name))) return true;
  const eq = sdk.getEquipment?.() ?? sdk.getState()?.equipment ?? [];
  if (eq.some(it => re.test(it.name))) return true;
  if (typeof sdk.findInventoryItem === 'function' && sdk.findInventoryItem(re)) return true;
  if (typeof sdk.findEquipmentItem === 'function' && sdk.findEquipmentItem(re)) return true;
  return false;
}

/**
 * Walks to a bank if needed and opens the bank interface. With `bank` it uses exactly that bank (by name) and fails
 * for an unknown name; without it, the nearest bank by path (see nearestBank).
 */
export async function ensureBank(
  bot: Pick<HelperBot, 'walkTo' | 'openBank' | 'dismissBlockingUI'> & Partial<HelperBot>,
  sdk: Pick<HelperSdk, 'getState' | 'isBankOpen'> & Partial<HelperSdk>,
  opts: { walk?: boolean; bank?: string; deadline?: number; startLifeId?: number; protections?: { fleeing?: boolean; signal?: AbortSignal } } = {},
): Promise<{ ok: boolean; bank: NearestBankResult | null; message: string }> {
  const named = opts.bank?.trim() ? findBank(opts.bank) : null;
  if (opts.bank?.trim() && !named) {
    return { ok: false, bank: null, message: `unknown bank "${opts.bank}": known banks are ${worldKnowledge().banks().map(b => b.name).join(', ')}` };
  }
  const bank = named ?? nearestBank(sdk);
  if (sdk.isBankOpen?.() || sdk.getState()?.bank?.isOpen) {
    return { ok: true, bank, message: 'Bank is already open' };
  }
  const p = sdk.getState()?.player;
  if (!p) return { ok: false, bank: null, message: 'No player state' };
  if (bank && (p.level ?? 0) === 0 && p.worldZ < 6400 && islandOf(bank.x, bank.z) !== islandOf(p.worldX, p.worldZ)) {
    return { ok: false, bank, message: `${bank.name} bank is on another island from ${formatPlace(p.worldX, p.worldZ)}; sail first (helpers.sail)` };
  }

  // bot.openBank reports success for any open interface, so an open shop would pass as a bank.
  if (sdk.getState()?.interface?.isOpen && typeof bot.closeInterface === 'function') {
    const closed = await bot.closeInterface();
    if (!closed.success) {
      return { ok: false, bank, message: `Could not close the open interface before banking: ${closed.message ?? 'unknown reason'}` };
    }
  }

  if (opts.walk !== false && bank) {
    const dist = Math.hypot(bank.x - p.worldX, bank.z - p.worldZ);
    if (bank.plane !== (p.level ?? 0) || p.worldZ >= 6400) {
      return { ok: false, bank, message: `Cannot walk to ${bank.name} bank (floor ${bank.plane}) from floor ${p.level ?? 0} (${p.worldX}, ${p.worldZ})` };
    }
    if (dist > 10) {
      const wr = await safeWalkTo(bot, sdk, { x: bank.x, z: bank.z }, {
        deadline: opts.deadline,
        startLifeId: opts.startLifeId ?? p.lifeId,
        protections: opts.protections,
      });
      if (wr !== 'ok') {
        return { ok: false, bank, message: `Could not reach ${bank.name} bank: ${wr}` };
      }
    }
  }

  await bot.dismissBlockingUI?.();
  if (typeof bot.openBank !== 'function') {
    return { ok: false, bank, message: 'bot.openBank unavailable' };
  }
  const res = await bot.openBank();
  return {
    ok: res.success,
    bank,
    message: res.message ?? (res.success ? `Opened ${bank?.name ?? 'nearest'} bank` : 'Failed to open bank'),
  };
}

export interface WithdrawItemSpec {
  name: string | RegExp;
  amount?: number;
  asNote?: boolean;
  optional?: boolean;
}

/** Withdraws a list of items from an open (or nearby) bank, reporting what was withdrawn vs missing. */
export async function withdrawItems(
  bot: Pick<HelperBot, 'walkTo' | 'openBank' | 'withdrawItem' | 'dismissBlockingUI'> & Partial<HelperBot>,
  sdk: Pick<HelperSdk, 'getState' | 'getBankItems' | 'findBankItem' | 'isBankOpen'> & Partial<HelperSdk>,
  items: readonly WithdrawItemSpec[],
  opts: { walk?: boolean; deadline?: number; startLifeId?: number } = {},
): Promise<{ ok: boolean; withdrew: string[]; missing: string[]; message: string }> {
  const opened = await ensureBank(bot, sdk, { walk: opts.walk ?? false, deadline: opts.deadline, startLifeId: opts.startLifeId });
  if (!opened.ok) {
    return { ok: false, withdrew: [], missing: items.map(i => String(i.name)), message: opened.message };
  }
  if (typeof bot.withdrawItem !== 'function') {
    return { ok: false, withdrew: [], missing: items.map(i => String(i.name)), message: 'bot.withdrawItem unavailable' };
  }

  const withdrew: string[] = [];
  const missing: string[] = [];
  const partial: string[] = [];
  const bankItems = sdk.getBankItems?.() ?? sdk.getState()?.bank?.items ?? [];

  let timedOut = false;
  for (let idx = 0; idx < items.length; idx++) {
    const spec = items[idx]!;
    if (opts.deadline !== undefined && Date.now() >= opts.deadline) {
      timedOut = true;
      for (let rem = idx; rem < items.length; rem++) {
        missing.push(String(items[rem]!.name));
      }
      break;
    }
    const re = typeof spec.name === 'string'
      ? new RegExp(spec.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
      : new RegExp(spec.name.source, spec.name.flags.replace(/[gy]/g, ''));
    const match = sdk.findBankItem?.(re) ?? bankItems.find(b => re.test(b.name)) ?? null;
    if (!match) {
      missing.push(String(spec.name));
      if (!spec.optional) {
        return { ok: false, withdrew, missing, message: `Missing bank item: ${String(spec.name)}` };
      }
      continue;
    }
    const r = await bot.withdrawItem(match, spec.amount ?? 1, { asNote: spec.asNote });
    if (!r.success) {
      // A partial fill put items in the inventory. Report them, and still fail a required item.
      if ((r.amountWithdrawn ?? 0) > 0) {
        withdrew.push(match.name);
        partial.push(`${match.name} x${r.amountWithdrawn} of ${spec.amount === -1 ? 'all' : spec.amount ?? 1}`);
      } else missing.push(match.name);
      if (!spec.optional) {
        return { ok: false, withdrew, missing, message: r.message ?? `Failed to withdraw ${match.name}` };
      }
      continue;
    }
    withdrew.push(match.name);
  }

  if (timedOut) {
    return {
      ok: false,
      withdrew,
      missing,
      message: `Deadline reached after withdrawing ${withdrew.length} item(s); missing: ${missing.join(', ')}`,
    };
  }

  return {
    ok: true,
    withdrew,
    missing,
    message: `Withdrew ${withdrew.length} item(s)${partial.length ? `; only part of: ${partial.join(', ')}` : ''}${missing.length ? `; skipped missing: ${missing.join(', ')}` : ''}`,
  };
}

/** Returns a concise summary of nearby NPCs, locs, and ground items within `radius` tiles. */
export async function scanSummary(
  sdk: Pick<HelperSdk, 'getState' | 'getNearbyNpcs' | 'getNearbyLocs' | 'getGroundItems' | 'scanNearbyLocs' | 'scanGroundItems'>,
  radius = 12,
): Promise<{
  place: string;
  npcs: Array<{ name: string; index: number; distance: number; combatLevel: number; options: string[] }>;
  locs: Array<{ name: string; id: number; x: number; z: number; distance: number; options: string[] }>;
  groundItems: Array<{ name: string; id: number; count: number; x: number; z: number; distance: number }>;
}> {
  const p = sdk.getState()?.player;
  const place = p ? formatPlace(p.worldX, p.worldZ, p.level ?? 0) : 'Unknown';
  const rawLocs = typeof sdk.scanNearbyLocs === 'function'
    ? await sdk.scanNearbyLocs(radius)
    : (sdk.getNearbyLocs?.() ?? sdk.getState()?.nearbyLocs ?? []);
  const rawGround = typeof sdk.scanGroundItems === 'function'
    ? await sdk.scanGroundItems(radius)
    : (sdk.getGroundItems?.() ?? sdk.getState()?.groundItems ?? []);
  const rawNpcs = sdk.getNearbyNpcs?.() ?? sdk.getState()?.nearbyNpcs ?? [];

  return {
    place,
    npcs: rawNpcs
      .filter(n => n.distance <= radius)
      .sort((a, b) => a.distance - b.distance)
      .map(n => ({
        name: n.name,
        index: n.index,
        distance: n.distance,
        combatLevel: n.combatLevel,
        options: n.options?.length ? n.options : (n.optionsWithIndex?.map(o => o.text) ?? []),
      })),
    locs: rawLocs
      .filter(l => l.distance <= radius)
      .sort((a, b) => a.distance - b.distance)
      .map(l => ({
        name: l.name,
        id: l.id,
        x: l.x,
        z: l.z,
        distance: l.distance,
        options: l.options?.length ? l.options : (l.optionsWithIndex?.map(o => o.text) ?? []),
      })),
    groundItems: rawGround
      .filter(g => g.distance <= radius)
      .sort((a, b) => a.distance - b.distance)
      .map(g => ({
        name: g.name,
        id: g.id,
        count: g.count,
        x: g.x,
        z: g.z,
        distance: g.distance,
      })),
  };
}

// ============ Smart Looting ============

/** Default matcher for broadly useful rev-289 combat/Slayer loot. */
export const DEFAULT_LOOT_PATTERN = /^(?:coins|herb|unidentified .+|uncut .+|dragonstone|diamond|ruby|emerald|sapphire|clue scroll.*|(?:tooth |loop )?half of a key|shield (?:left|right) half|.*talisman|[a-z]+ rune|rune essence|pure essence|feather|big bones|dragon bones|babydragon bones|.*dragonhide|limpwurt root|snape grass|white berries|red spiders' eggs|unicorn horn dust|(?:iron|steel|mithril|adamant|rune) (?:arrow|bolts|dart|javelin|knife).*|(?:coal|silver ore|gold ore|mithril ore|adamantite ore|runite ore|steel bar|mithril bar|adamantite bar|runite bar)|(?:mithril|adamant|rune|dragon|mystic|abyssal|granite) .+|lobster|swordfish|shark|tuna|salmon|trout|monkfish|chocolate cake|cake|jug of wine)$/i;

const STACKABLE_LOOT_NAME_RE = /^(?:coins|[a-z]+ rune|feather|.*(?:arrow|bolts|dart|javelin|knife).*|rune essence|pure essence)$/i;
// One bite must free the slot. Cakes and pies have more bites, and wine, stew and curry leave a container.
const DEFAULT_FOOD_NAME_RE = /^(?:shark|swordfish|lobster|tuna|salmon|trout|pike|cod|mackerel|bass|sardine|herring|shrimps|anchovies|meat|cooked .+|slice of cake|chocolate slice|bread|kebab)$/i;

export type LootMatcher = RegExp | string | readonly (RegExp | string)[] | ((item: GroundItem) => boolean);

export interface LootOptions {
  /** Which ground items to collect. Default: `DEFAULT_LOOT_PATTERN`. */
  match?: LootMatcher;
  /** Items to skip even if they match. */
  ignore?: LootMatcher;
  /** Maximum tile distance from the player. Default 8. */
  radius?: number;
  /** Maximum pickup attempts per call. Default 6. */
  maxItems?: number;
  /** Optional game ticks to wait before scanning (e.g. 2 right after a kill). Default 0. */
  waitTicks?: number;
  /** Keep at least this many free slots for non-stackable loot. Default 0. */
  reserveSlots?: number;
  /** Stop looting immediately if the player enters combat. Default false. */
  stopOnCombat?: boolean;
  /** When inventory has no free slot for a non-stackable drop, eat one matching food item to free a slot. */
  eatForSpace?: boolean | RegExp;
  deadline?: number;
  startLifeId?: number;
  protections?: WalkOptions['protections'];
  log?: (line: string) => void;
}

export interface LootResult {
  picked: Array<{ name: string; id: number; count: number }>;
  skippedFull: number;
  failed: number;
}

function compileLootMatcher(m: LootMatcher | undefined): ((item: GroundItem) => boolean) | null {
  if (!m) return null;
  if (typeof m === 'function') return m;
  const list = Array.isArray(m) ? m : [m];
  const testers = list.map(entry => {
    if (entry instanceof RegExp) {
      return (item: GroundItem) => { entry.lastIndex = 0; return entry.test(item.name); };
    }
    const low = entry.trim().toLowerCase();
    return (item: GroundItem) => item.name.toLowerCase().includes(low);
  });
  return (item: GroundItem) => testers.some(fn => fn(item));
}

function canStackIntoInventory(g: GroundItem, inv: readonly InventoryItem[]): boolean {
  const existing = inv.find(i => i.id === g.id);
  if (!existing) return false;
  return existing.count > 1 || g.count > 1 || STACKABLE_LOOT_NAME_RE.test(g.name);
}

/**
 * Scans nearby ground items and picks up matching useful loot while respecting inventory space,
 * stackables (coins/runes/arrows/noted stacks still fit at 28/28), optional eat-for-space,
 * protections, deadlines, and per-tile retry tracking so failed pickups never loop.
 */
export async function lootNearby(
  bot: Pick<HelperBot, 'pickupItem' | 'eatFood'> & Partial<HelperBot>,
  sdk: Pick<HelperSdk, 'getState' | 'getInventory'> & Partial<HelperSdk>,
  opts: LootOptions = {},
): Promise<LootResult> {
  const picked: LootResult['picked'] = [];
  let skippedFull = 0;
  let failed = 0;
  if (!bot.pickupItem) return { picked, skippedFull, failed };

  const matchFn = compileLootMatcher(opts.match ?? DEFAULT_LOOT_PATTERN)!;
  const ignoreFn = compileLootMatcher(opts.ignore);
  const radius = Math.max(1, opts.radius ?? 8);
  const maxItems = Math.max(1, opts.maxItems ?? 6);
  const reserveSlots = Math.max(0, opts.reserveSlots ?? 0);
  const log = opts.log ?? console.log;
  const foodRe = opts.eatForSpace instanceof RegExp
    ? opts.eatForSpace
    : (opts.eatForSpace === true ? DEFAULT_FOOD_NAME_RE : null);

  if (opts.waitTicks && opts.waitTicks > 0 && typeof sdk.waitForTicks === 'function') {
    await waitTicks(sdk, opts.waitTicks, { deadline: opts.deadline });
  }

  const attempted = new Set<string>();
  let canEat = foodRe !== null && bot.eatFood !== undefined;
  const heldItems = () => sdk.getInventory?.() ?? sdk.getState()?.inventory ?? [];
  const shouldStop = () =>
    (opts.deadline !== undefined && Date.now() >= opts.deadline)
    || !isAlive(sdk, opts.startLifeId)
    || isFleeing(opts.protections)
    || shouldWrapUp(3_000)
    || (opts.stopOnCombat === true && Boolean(sdk.getState()?.player?.combat?.inCombat));

  for (let attempt = 0; attempt < maxItems; attempt++) {
    if (shouldStop()) break;
    const rawGround = typeof sdk.scanGroundItems === 'function'
      ? await sdk.scanGroundItems(radius)
      : (sdk.getGroundItems?.() ?? sdk.getState()?.groundItems ?? []);
    const inv = heldItems();
    const freeSlots = Math.max(0, 28 - inv.length);

    const candidates = rawGround
      .filter(g => g.reachable !== false && g.distance <= radius)
      .filter(g => !attempted.has(`${g.id}@${g.x},${g.z}`))
      .filter(g => matchFn(g) && !(ignoreFn?.(g) ?? false))
      .sort((a, b) => a.distance - b.distance);

    if (candidates.length === 0) break;

    let target: GroundItem | null = null;
    for (const g of candidates) {
      if (freeSlots > reserveSlots || canStackIntoInventory(g, inv)) {
        target = g;
        break;
      }
      if (canEat) {
        const food = inv.find(i => { foodRe!.lastIndex = 0; return foodRe!.test(i.name); });
        const ate = food ? await bot.eatFood!(food) : null;
        if (ate?.success && heldItems().length < inv.length) {
          target = g;
          break;
        }
        // No food, a failed bite or a bite that kept its slot: do not eat again for the next item.
        canEat = false;
      }
      skippedFull++;
      attempted.add(`${g.id}@${g.x},${g.z}`);
    }
    if (!target || shouldStop()) break;

    const key = `${target.id}@${target.x},${target.z}`;
    attempted.add(key);
    const res = await bot.pickupItem(target);
    if (res.success) {
      // Identical items can lie on one tile. Only a failed pickup blocks the tile.
      attempted.delete(key);
      picked.push({ name: target.name, id: target.id, count: target.count });
    } else {
      failed++;
      if (res.reason === 'inventory_full') skippedFull++;
      log(`loot ${target.name}: ${res.message ?? res.reason ?? 'failed'}`);
    }
  }

  return { picked, skippedFull, failed };
}

// ============ Safe Waypoints & Walking ============

function distToSegment(p: HelperPoint, a: HelperPoint, b: HelperPoint): number {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const lenSq = dx * dx + dz * dz;
  if (lenSq === 0) return Math.hypot(p.x - a.x, p.z - a.z);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.z - a.z) * dz) / lenSq));
  return Math.hypot(p.x - (a.x + t * dx), p.z - (a.z + t * dz));
}

function passesNearDraynorHazard(from: HelperPoint, to: HelperPoint): boolean {
  return distToSegment({ x: 3084, z: 3236 }, from, to) <= 16
    || distToSegment({ x: 3109, z: 3237 }, from, to) <= 16;
}

// The four Jail guards spawn at (3109, 3237), (3120, 3238), (3121, 3249) and (3127, 3248). They wander up to 5 tiles and attack
// every player within 5 tiles, at any combat level. So the ways past the jail stay more than 10 tiles from each spawn.
const NORTH_Z = 3260;
const NORTH_EAST: HelperPoint = { x: 3150, z: NORTH_Z };
// Without this point the shortest path from NORTH_EAST to the west cuts the corner at the jail.
const NORTH_MID: HelperPoint = { x: 3110, z: NORTH_Z };
const SHORE_WEST: HelperPoint = { x: 3114, z: 3210 };
const SHORE_EAST: HelperPoint = { x: 3139, z: 3232 };
// The shore between Draynor and Lumbridge, and the whole island of the Wizards' Tower.
const southOfJail = (p: HelperPoint): boolean => p.z <= 3232 && p.z >= 3140 && p.x > (p.z < 3200 ? 3085 : 3100) && p.x <= 3150;
const onDraynorShore = (p: HelperPoint): boolean => p.z < 3238 && p.z >= 3200 && p.x >= 3075 && p.x <= 3100;
/** Draynor and all that lies west of it, also far south of the jail: Karamja, Yanille. */
const westOfJail = (p: HelperPoint): boolean => p.x <= 3150 && (p.z >= 3200 || p.x < 3075);

function dedupeWaypoints(points: HelperPoint[]): HelperPoint[] {
  return points.filter((pt, idx) => idx === 0 || pt.x !== points[idx - 1]!.x || pt.z !== points[idx - 1]!.z);
}

/**
 * Returns safe waypoints between `from` and `to` that route around known F2P aggressive
 * NPC hazard zones (Draynor Dark Wizards / jail guards, Varrock South Gate Dark Wizards).
 */
export function safeWaypoints(from: HelperPoint, to: HelperPoint): HelperPoint[] {
  if (Math.hypot(to.x - from.x, to.z - from.z) <= 20) {
    // Draynor bank <-> the fishing shore: east of the Dark Wizards who stand between them.
    const byWizards = onDraynorShore(from) !== onDraynorShore(to) && Math.max(from.z, to.z) >= 3238 && Math.max(from.x, to.x) < 3100;
    return byWizards ? [{ x: 3098, z: 3236 }, to] : [to];
  }

  if (southOfJail(from) && southOfJail(to)) return [to];
  // The Draynor fishing shore has cliffs to its west and the Dark Wizards on the path from the north.
  // The safe way in and out is along the shore, well south of the jail.
  if (onDraynorShore(to) && !onDraynorShore(from)) {
    return southOfJail(from) ? [SHORE_WEST, to] : dedupeWaypoints([...safeWaypoints(from, SHORE_EAST), SHORE_WEST, to]);
  }
  if (onDraynorShore(from) && !onDraynorShore(to)) {
    return southOfJail(to) ? [SHORE_WEST, to] : dedupeWaypoints([SHORE_WEST, ...safeWaypoints(SHORE_EAST, to)]);
  }
  // Wizards' Tower and the shore <-> Draynor and the west: east of the jail, not past it.
  if (southOfJail(from) && !southOfJail(to) && westOfJail(to)) return dedupeWaypoints([SHORE_EAST, NORTH_EAST, ...safeWaypoints(NORTH_EAST, to)]);
  if (southOfJail(to) && !southOfJail(from) && westOfJail(from)) {
    return dedupeWaypoints([...safeWaypoints(from, NORTH_EAST), SHORE_EAST, ...(to.x < SHORE_WEST.x ? [SHORE_WEST] : []), to]);
  }

  // Lumbridge / East -> Draynor / Port Sarim (stay north of the Dark Wizards and Jail guards)
  if (from.x > 3150 && from.z < 3350 && to.x <= 3150 && to.z < 3280) {
    return dedupeWaypoints([
      ...(from.z < 3320 ? [{ x: 3230, z: 3270 }] : []),
      NORTH_EAST,
      ...safeWaypoints(NORTH_EAST, to),
    ]);
  }
  // Draynor / Port Sarim -> Lumbridge / East. The swamp next to the shore has its own way, south of the jail.
  const swamp = southOfJail(from) && to.x < 3160 && to.z < 3240;
  if (from.x <= 3150 && from.z < 3280 && to.x > 3150 && to.z < 3350 && !swamp) {
    return dedupeWaypoints([
      ...safeWaypoints(from, NORTH_EAST),
      ...(to.x >= 3160 && to.z < 3320 ? [{ x: 3230, z: 3270 }] : []),
      to,
    ]);
  }

  // Within west-of-Lumbridge (Draynor / Port Sarim / Falador): route north / west of 3075 around the Dark Wizards and Jail guards
  // Between the houses of Draynor and NORTH_EAST the straight line is clear of the jail, but the shortest path is not.
  const [westEnd, eastEnd] = from.x <= to.x ? [from, to] : [to, from];
  const byJail = westEnd.x < NORTH_MID.x && eastEnd.x >= 3130;
  const houses = westEnd.z >= 3240 && westEnd.z < 3280;
  if (from.x <= 3150 && to.x <= 3150 && ((byJail && houses) || ((from.z < NORTH_Z || to.z < NORTH_Z) && passesNearDraynorHazard(from, to)))) {
    const north = (p: HelperPoint): HelperPoint => (p.x >= 3130 ? NORTH_EAST : { x: p.x < 3075 ? 3072 : p.x, z: NORTH_Z });
    return dedupeWaypoints([
      ...(from.z < NORTH_Z ? [north(from)] : []),
      ...(byJail ? [NORTH_MID] : []),
      ...(to.z < NORTH_Z || (to.x < 3075 && from.z < NORTH_Z) ? [north(to)] : []),
      to,
    ]);
  }

  // The western detour via Lumbridge would put Al Kharid shoppers on the
  // wrong side of the toll fence. Stay east of the south gate and the fence.
  const eastVarrock = (p: HelperPoint) => p.x >= 3248 && p.x <= 3295 && p.z >= 3370 && p.z <= 3440;
  const alKharid = (p: HelperPoint) => p.x >= 3268 && p.x <= 3340 && p.z >= 3136 && p.z <= 3290;
  if ((eastVarrock(from) && alKharid(to)) || (alKharid(from) && eastVarrock(to))) {
    return [{ x: 3280, z: 3324 }, to];
  }

  // SE Varrock mine <-> the west: stay north of z=3380, away from the Dark Wizards at the south gate.
  const seMine = (p: HelperPoint) => p.x >= 3240 && p.z >= 3350 && p.z < 3390;
  const west = (p: HelperPoint) => p.x <= 3210 && p.z >= 3320;
  if (seMine(from) && west(to)) return [{ x: 3270, z: 3380 }, { x: 3250, z: 3395 }, { x: 3230, z: 3410 }, { x: 3210, z: 3425 }, to];
  if (west(from) && seMine(to)) return [{ x: 3210, z: 3425 }, { x: 3230, z: 3410 }, { x: 3250, z: 3395 }, { x: 3270, z: 3380 }, to];

  // The north-south rules below avoid the Varrock south gate. When the northern end is Falador or further west
  // (x < 3060), walk directly, so a Rimmington-Falador or Falador-Lumbridge trip never detours through Varrock.
  // Only the way to the south of Lumbridge needs a point: the shortest one passes the jail.
  const [northEnd, southEnd] = from.z >= to.z ? [from, to] : [to, from];
  if (northEnd.x < 3060) return southEnd.x >= 3130 && southEnd.z < NORTH_Z ? [NORTH_EAST, to] : [to];
  // Edgeville and Barbarian Village are west of this tile: only Varrock needs it.
  const varrockWest = northEnd.x >= 3150 ? [{ x: 3175, z: 3415 }] : [];

  // South (Lumbridge / Draynor) -> Varrock / Edgeville (avoid Varrock South Gate Dark Wizards at ~3225, 3368)
  if (from.z < 3320 && to.z >= 3350) {
    if (to.x >= 3265) {
      return from.x <= 3150
        ? dedupeWaypoints([
            ...safeWaypoints(from, NORTH_EAST),
            { x: 3250, z: 3270 },
            { x: 3275, z: 3325 },
            to,
          ])
        : [{ x: 3250, z: 3270 }, { x: 3275, z: 3325 }, to];
    }
    if (from.x <= 3150) {
      return dedupeWaypoints([
        ...safeWaypoints(from, { x: 3150, z: 3270 }),
        { x: 3120, z: 3360 },
        ...varrockWest,
        to,
      ]);
    }
    return from.x > 3155
      ? [{ x: 3230, z: 3270 }, { x: 3150, z: 3270 }, { x: 3120, z: 3360 }, ...varrockWest, to]
      : [{ x: 3150, z: 3270 }, { x: 3120, z: 3360 }, ...varrockWest, to];
  }

  // Varrock / Edgeville -> South (Lumbridge / Draynor)
  if (from.z >= 3350 && to.z < 3320) {
    if (from.x >= 3265) {
      return to.x <= 3150
        ? dedupeWaypoints([
            { x: 3275, z: 3325 },
            { x: 3250, z: 3270 },
            NORTH_EAST,
            ...safeWaypoints(NORTH_EAST, to),
          ])
        : [{ x: 3275, z: 3325 }, { x: 3250, z: 3270 }, to];
    }
    if (to.x <= 3150) {
      return dedupeWaypoints([
        ...varrockWest,
        { x: 3120, z: 3360 },
        { x: 3150, z: 3270 },
        ...safeWaypoints({ x: 3150, z: 3270 }, to),
      ]);
    }
    return to.x > 3155
      ? [...varrockWest, { x: 3120, z: 3360 }, { x: 3150, z: 3270 }, { x: 3230, z: 3270 }, to]
      : [...varrockWest, { x: 3120, z: 3360 }, { x: 3150, z: 3270 }, to];
  }

  return [to];
}

const isFleeing = (protections?: { fleeing?: boolean; signal?: AbortSignal }): boolean =>
  Boolean(protections?.fleeing || protections?.signal?.aborted);

async function raceWalkWithSignal(
  walkPromise: Promise<{ success: boolean; message?: string }>,
  signal?: AbortSignal,
): Promise<{ kind: 'fleeing' } | { kind: 'walk'; res: { success: boolean; message?: string } }> {
  if (!signal) return { kind: 'walk', res: await walkPromise };
  if (signal.aborted) {
    walkPromise.catch(() => {});
    return { kind: 'fleeing' };
  }
  let onAbort!: () => void;
  const abortPromise = new Promise<{ kind: 'fleeing' }>(resolve => {
    onAbort = () => resolve({ kind: 'fleeing' });
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const result = await Promise.race([
      walkPromise.then(res => ({ kind: 'walk' as const, res })),
      abortPromise,
    ]);
    if (result.kind === 'fleeing') walkPromise.catch(() => {});
    return result;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** Leaving the search area westward has no Guard pages in east_gate.rs2. */
export async function exitVarrockGate(
  sdk: Pick<HelperSdk, 'getState' | 'getInventory' | 'sendInteractLoc' | 'waitForTicks'>,
) {
  const state = sdk.getState();
  const life = state?.player?.lifeId;
  const safe = (s: typeof state) => s?.player && !s.player.isDead && s.player.hp > 0 && s.player.level === 0 &&
    s.player.lifeId === life && !s.player.combat?.inCombat && s.player.worldZ === 3405 &&
    !s.dialog?.isOpen && !s.bank?.isOpen && !shouldWrapUp(3_000);
  const gate = state?.nearbyLocs?.find(l => l.level === 0 && l.x === 3264 && l.z === 3405 &&
    l.id === 2050 && l.name === 'Gate');
  const open = gate?.optionsWithIndex.find(o => /^open$/i.test(o.text));
  if (!safe(state) || state?.player?.worldX !== 3264 || !gate || !open || !sdk.sendInteractLoc ||
      !sdk.waitForTicks || sdk.getInventory().some(i => [415, 416, 417].includes(i.id))) return { success: false };
  if (!(await sdk.sendInteractLoc(gate.x, gate.z, gate.id, open.opIndex)).success) return { success: false };
  for (let t = 0; t < 10; t++) {
    await sdk.waitForTicks(1);
    const current = sdk.getState();
    if (!safe(current)) break;
    if (current?.player?.worldX === 3263) return { success: true };
    if (current?.player?.worldX !== 3264) break;
  }
  return { success: false };
}

/** East Varrock gate in the pinned server's east_gate.rs2. The server moves
 * the player across after two distinct guard pages. Never retry the Open. */
export async function crossGuardedGate(
  sdk: Pick<HelperSdk, 'getState' | 'getInventory' | 'sendInteractLoc' | 'clickDialogByText' | 'waitForTicks'>,
  { x, z }: HelperPoint,
  protections?: WalkOptions['protections'],
) {
  const state = sdk.getState();
  const start = state?.player;
  const safe = (p: PlayerState | null | undefined) => p && !p.isDead && p.hp > 0 && p.level === 0 &&
    p.lifeId === start?.lifeId && !p.combat?.inCombat && !isFleeing(protections) && !shouldWrapUp(3_000);
  if (!start || !safe(start) || start.worldX !== x - 1 || start.worldZ !== z || x !== 3264 ||
      (z !== 3405 && z !== 3406) || state.dialog?.isOpen || state.bank?.isOpen) return fail('Unsafe gate approach');
  // The guard takes Ethenea, Liquid honey and Sulphuric broline during the search.
  if (sdk.getInventory().some(i => [415, 416, 417].includes(i.id))) return fail('Guard would confiscate a vial');
  const gate = state.nearbyLocs?.find(l => l.level === 0 && l.x === x && l.z === z &&
    l.id === (z === 3405 ? 2050 : 2051) && l.name === 'Gate');
  const open = gate?.optionsWithIndex.find(o => /^open$/i.test(o.text));
  if (!gate || !open || !sdk.sendInteractLoc || !sdk.clickDialogByText || !sdk.waitForTicks) return fail('Gate unavailable');
  if (!(await sdk.sendInteractLoc(x, z, gate.id, open.opIndex)).success) return fail('Gate rejected');

  const pages = [/\bconduct a search on you\b/i, /\byou may now pass\b/i];
  let lastPage: string | undefined;
  let clicked = 0;
  for (let t = 0; t < 30; t++) {
    await sdk.waitForTicks(1);
    const current = sdk.getState();
    const p = current?.player;
    if (!p || !safe(p)) return fail('Gate interrupted');
    const dialog = current.dialog;
    if (p.worldX === x && (p.worldZ === 3405 || p.worldZ === 3406) && !dialog?.isOpen) {
      if (clicked !== pages.length) return fail('Search not observed');
      await sdk.waitForTicks(2);
      const end = sdk.getState()?.player;
      if (!end || !safe(end) || end.worldX !== x || ![3405, 3406].includes(end.worldZ)) return fail('Left gate exit');
      return 'Guard search complete';
    }
    if (p.worldX !== x - 1 || ![3405, 3406].includes(p.worldZ)) return fail('Left gate approach');
    if (!dialog?.isOpen || dialog.isWaiting || dialog.pageId === lastPage) continue;
    const parts = dialog.allComponents?.map(c => c.text?.trim()).filter(Boolean) ?? [];
    if (!dialog.pageId || parts[0] !== 'Guard' || !pages[clicked]?.test(parts.join(' ')) ||
        dialog.options.length !== 1 || !CONTINUE_BUTTON.test(dialog.options[0]!.text)) {
      return fail('Unexpected guard dialogue');
    }
    lastPage = dialog.pageId;
    if (!(await sdk.clickDialogByText(CONTINUE_BUTTON)).success) return fail('Guard dialogue changed');
    clicked++;
  }
  return fail('Guard crossing timed out');
}

// Pathfinding assumes ordinary doors are open. A click through a closed door
// can send the player running to a different entrance. Match the wall edge
// before moving, never a nearby quest door or a door beside the route.
async function prepareDoor(
  sdk: Pick<HelperSdk, 'getState' | 'sendInteractLoc'> & { waitForTicks(n: number): Promise<unknown> },
  from: PlayerState, to: HelperPoint,
) {
  const doors = sdk.getState()?.nearbyLocs?.filter(l => l.level === from.level && l.name === 'Door' &&
    ((l.x === from.worldX && l.z === from.worldZ) || (l.x === to.x && l.z === to.z)) &&
    l.optionsWithIndex.some(o => /^open$/i.test(o.text)));
  if (!doors?.length) return true;
  const { getDoorAt } = await import('../../vendor/rs-sdk/sdk/pathfinding');
  const crossing = doors.filter(l => {
    const wall = getDoorAt(l.level, l.x, l.z);
    if (wall?.shape !== 0) return false;
    const dx = [-1, 0, 1, 0][wall.angle];
    const dz = [0, 1, 0, -1][wall.angle];
    const forward = l.x === from.worldX && l.z === from.worldZ;
    return dx !== undefined && dz !== undefined && l.x + dx === (forward ? to.x : from.worldX) && l.z + dz === (forward ? to.z : from.worldZ);
  });
  if (!crossing.length) return true;
  const door = crossing[0]!;
  const open = door.optionsWithIndex.find(o => /^open$/i.test(o.text))!;
  const state = sdk.getState();
  if (crossing.length !== 1 || ![1530, 1533].includes(door.id) || door.reachable === false ||
      !sdk.sendInteractLoc || !state?.player || state.player.isDead || state.player.combat?.inCombat ||
      state.player.lifeId !== from.lifeId || state.player.level !== from.level || state.dialog?.isOpen ||
      state.player.worldX !== from.worldX || state.player.worldZ !== from.worldZ) return false;
  if (!(await sdk.sendInteractLoc(door.x, door.z, door.id, open.opIndex)).success) return false;
  await sdk.waitForTicks(3);
  const after = sdk.getState();
  return !!after?.nearbyLocs && !after.dialog?.isOpen &&
    !after.nearbyLocs.some(l => l.id === door.id && l.x === door.x && l.z === door.z);
}

/** One exact leg. The SDK's normal walkTo both runs and accepts nearby tiles. */
export async function walkExact(
  sdk: Pick<HelperSdk, 'getState' | 'sendInteractLoc'> & {
    findPath(x: number, z: number): {
      success: boolean; reachedDestination?: boolean; waypoints: (HelperPoint & { level?: number })[];
    };
    sendClickComponent(id: number): Promise<ActionResult>;
    sendWalk(x: number, z: number, running: boolean): Promise<ActionResult>;
    waitForTicks(n: number): Promise<unknown>;
  },
  target: HelperPoint & { dialogueRoute?: boolean },
  protections?: WalkOptions['protections'],
) {
  const { x, z } = target;
  const start = sdk.getState()?.player;
  if (!start || !isAlive(sdk) || start.combat?.inCombat || isFleeing(protections)) return fail('Unsafe to walk');
  const valid = (v: number) => Number.isInteger(v) && v > 0 && v < 16384;
  if (!valid(x) || !valid(z)) return fail('Invalid waypoint');
  if (wildernessLevel(x, z, start.level) > 0) return fail('Path enters the Wilderness');
  if (start.worldX === x && start.worldZ === z) return 'Already there';

  // The pinned Client.tryMove always writes a run flag, even for sendWalk(false).
  // Expand the SDK's straight/diagonal segments into adjacent clicks. Never
  // queue a second step until the server has reported the first one.
  const path = sdk.findPath(x, z);
  const end = path.waypoints.at(-1);
  if (!path.success || path.reachedDestination === false || end?.x !== x || end.z !== z) return fail('No path to the exact tile');
  // Allow three game ticks per click/observation and reserve time for mode
  // selection and settling. Count the real detour, not straight-line distance.
  const reserveMs = 8_000;
  const maxSteps = Math.floor((timeLeftMs() - reserveMs) / 1_800);
  const steps: HelperPoint[] = [];
  let sx = start.worldX, sz = start.worldZ;
  for (const corner of path.waypoints) {
    if (!valid(corner.x) || !valid(corner.z) || (corner.level !== undefined && corner.level !== start.level)) {
      return fail('Invalid path segment');
    }
    const dx = corner.x - sx, dz = corner.z - sz;
    if (dx && dz && Math.abs(dx) !== Math.abs(dz)) return fail('Invalid path segment');
    const length = Math.max(Math.abs(dx), Math.abs(dz));
    if (length + steps.length > maxSteps) return fail('Path exceeds job time');
    for (let n = 0; n < length; n++) {
      sx += Math.sign(dx);
      sz += Math.sign(dz);
      if (wildernessLevel(sx, sz, start.level) > 0) return fail('Path enters the Wilderness');
      steps.push({ x: sx, z: sz });
    }
  }
  // controls:com_4 also switches off persistent run.
  if (!(await sdk.sendClickComponent(152)).success) return fail('Cannot select walk mode');
  await sdk.waitForTicks(2);
  const safe = (p: PlayerState | null | undefined) => p && !p.isDead && p.lifeId === start.lifeId &&
    p.level === start.level && !p.combat?.inCombat && !isFleeing(protections);
  let prev = start;
  for (const step of steps) {
    if (shouldWrapUp(reserveMs)) return fail('Path exceeds job time');
    if (target.dialogueRoute && !(await prepareDoor(sdk, prev, step))) return fail('Step blocked');
    const ready = sdk.getState()?.player;
    if (!safe(ready) || ready?.worldX !== prev.worldX || ready.worldZ !== prev.worldZ) return fail('Walk interrupted');
    if (!(await sdk.sendWalk(step.x, step.z, false)).success) return fail('Walk rejected');
    for (let i = 0; i < 8; i++) {
      await sdk.waitForTicks(1);
      const p = sdk.getState()?.player;
      if (!p || !safe(p)) return fail('Walk interrupted');
      if (p.worldX === step.x && p.worldZ === step.z) { prev = p; break; }
      if (p.worldX !== prev.worldX || p.worldZ !== prev.worldZ) return fail('Left the walking path');
    }
    if (prev.worldX !== step.x || prev.worldZ !== step.z) return fail('Step blocked');
  }
  await sdk.waitForTicks(2);
  const arrived = sdk.getState()?.player;
  if (!safe(arrived) || arrived?.worldX !== x || arrived.worldZ !== z) return fail('Did not stay at destination');
  return 'Reached exact tile';
}

/**
 * Walks a sequence of waypoints, checking deadline, death, Wilderness guard (`allowWilderness` default false),
 * protections fleeing signal, and optional combat interruption.
 */
export async function walkRoute(
  bot: Pick<HelperBot, 'walkTo'> & Partial<HelperBot>,
  sdk: Pick<HelperSdk, 'getState'> & Partial<HelperSdk>,
  points: readonly HelperPoint[],
  opts: WalkOptions = {},
): Promise<WalkRouteResult> {
  const log = opts.log ?? console.log;
  const allowWilderness = opts.allowWilderness === true;
  for (const [idx, pt] of points.entries()) {
    if (opts.deadline !== undefined && Date.now() >= opts.deadline) return 'deadline';
    if (!isAlive(sdk, opts.startLifeId)) return 'dead';
    if (isFleeing(opts.protections)) return 'fleeing';
    if (!allowWilderness && wildernessLevel(pt.x, pt.z) > 0) {
      log(`refused walking into Wilderness (${pt.x}, ${pt.z}): pass allowWilderness: true to override`);
      return 'wilderness';
    }
    const here = sdk.getState()?.player;
    if (opts.crossings !== false && here && (here.level ?? 0) === 0 && tollGateBetween({ x: here.worldX, z: here.worldZ }, pt)) {
      const crossing = await crossTollGate(bot, sdk, { deadline: opts.deadline, signal: opts.protections?.signal, log });
      log(`toll gate: ${crossing.message}`);
      if (isFleeing(opts.protections)) return 'fleeing';
      if (!isAlive(sdk, opts.startLifeId)) return 'dead';
      if (!crossing.ok) return 'failed';
    }
    const time = Math.min((opts.deadline ?? Infinity) - Date.now(), timeLeftMs() - 3000);
    if (time <= 0) return 'deadline';
    const timeout = Math.min(time, opts.timeout ?? 120_000);
    // The caller's tolerance is for the destination. A waypoint on the way only gives the direction, and its tile can be blocked.
    const tolerance = opts.tolerance !== undefined && idx < points.length - 1 ? Math.max(3, opts.tolerance) : opts.tolerance;
    const walkPromise = tolerance !== undefined || opts.timeout !== undefined || time < 120_000
      ? bot.walkTo(pt.x, pt.z, tolerance, { timeout })
      : bot.walkTo(pt.x, pt.z);
    const outcome = await raceWalkWithSignal(walkPromise, opts.protections?.signal);
    if (outcome.kind === 'fleeing' || isFleeing(opts.protections)) return 'fleeing';
    if (opts.stopOnCombat && sdk.getState()?.player?.combat?.inCombat) return 'combat';
    if (!isAlive(sdk, opts.startLifeId)) return 'dead';
    if (!outcome.res.success) {
      log(`walk (${pt.x}, ${pt.z}): ${outcome.res.message ?? 'failed'}`);
      return 'failed';
    }
  }
  return 'ok';
}

/**
 * Walks from the player's current position to a named destination (see resolvePlace: `'nearest bank'`, a bank,
 * an area or `'<area> <kind>'`) or a coordinate via safe waypoints, paying the Al Kharid toll gate on the way.
 * An unknown name throws an Error naming it: it never walks somewhere else instead.
 */
export async function safeWalkTo(
  bot: Pick<HelperBot, 'walkTo'> & Partial<HelperBot>,
  sdk: Pick<HelperSdk, 'getState'> & Partial<HelperSdk>,
  dest: string | HelperPoint,
  opts: WalkOptions = {},
): Promise<WalkRouteResult> {
  const log = opts.log ?? console.log;
  const target = typeof dest === 'string' ? resolvePlace(dest, sdk) : dest;
  if (!target) {
    throw new Error(`unknown destination "${String(dest)}": not a SAFE_DESTINATIONS key, bank, area or "<area> <kind>" name; look it up (lookup_game_data kind site) and pass coordinates`);
  }
  const p = sdk.getState()?.player;
  if (!p || p.isDead || (opts.startLifeId !== undefined && p.lifeId !== opts.startLifeId)) {
    return 'dead';
  }
  if (isFleeing(opts.protections)) return 'fleeing';
  if ('plane' in target && typeof target.plane === 'number' && target.plane !== (p.level ?? 0)) {
    log(`destination is on floor ${target.plane}, currently on ${p.level ?? 0}. Use helpers.travelTo, which climbs stairs and ladders.`);
    return 'failed';
  }
  if (opts.allowWilderness !== true && wildernessLevel(target.x, target.z) > 0) {
    log(`refused walking into Wilderness (${target.x}, ${target.z}): pass allowWilderness: true to override`);
    return 'wilderness';
  }
  const points = safeWaypoints({ x: p.worldX, z: p.worldZ }, target);
  return walkRoute(bot, sdk, points, opts);
}

export interface PlannedRoute extends RoutePlan {
  /** The steps as numbered lines. */
  text: string;
}

export type TravelPoint = HelperPoint & { level?: number; plane?: number };

const routePoint = (dest: string | TravelPoint, sdk: Pick<HelperSdk, 'getState'> & Partial<HelperSdk>): RoutePoint => {
  const target: TravelPoint | null = typeof dest === 'string' ? resolvePlace(dest, sdk) : dest;
  if (!target) throw new Error(`unknown destination "${String(dest)}": look it up (lookup_game_data kind site) and pass { x, z, level }`);
  return { x: target.x, z: target.z, level: target.level ?? target.plane ?? 0 };
};

/**
 * Plans the way from the player to a place through ladders, stairs, trapdoors, caves and boats. It moves nothing.
 * `dest` is a place name or `{ x, z, level }`. A dungeon tile has its own z (above 6400). Doors on the way can be locked.
 */
export async function planRoute(
  sdk: Pick<HelperSdk, 'getState'> & Partial<HelperSdk>,
  dest: string | TravelPoint,
  opts: { trips?: boolean; avoid?: ReadonlySet<object> } = {},
): Promise<PlannedRoute> {
  const goal = routePoint(dest, sdk);
  const p = sdk.getState()?.player;
  if (!p) return { ok: false, steps: [], needs: [], reason: 'No player state.', text: 'No player state.' };
  const known = typeof sdk.getSkill === 'function' || (sdk.getState()?.skills?.length ?? 0) > 0;
  const plan = planOnMap(await loadWalkMap(), { x: p.worldX, z: p.worldZ, level: p.level ?? 0 }, goal, {
    ...(known ? { skill: skillOf(sdk) } : {}),
    ...(opts.trips === undefined ? {} : { trips: opts.trips }),
    ...(opts.avoid ? { avoid: opts.avoid as ReadonlySet<never> } : {}),
  });
  return { ...plan, text: describeRoute(plan) };
}

export interface TravelResult {
  ok: boolean;
  /** Why the travel stopped: a walkRoute result, 'no_route', 'trip' (a boat: talk and pay, then call again), or 'blocked'. */
  reason?: string;
  message: string;
  /** Names of the objects that the player used, in order. */
  used: string[];
  /** The boat, glider or cart that comes next, when `reason` is 'trip'. */
  trip?: { name: string; id: string; needs: string[] };
}

/** Uses the options of one link and waits for the landing. */
async function useLink(
  bot: Partial<HelperBot>,
  sdk: Pick<HelperSdk, 'getState'> & Partial<HelperSdk> & { sendWalk?(x: number, z: number, running?: boolean): Promise<ActionResult> },
  step: Extract<RouteStep, { kind: 'use' }>,
  stop: { deadline?: number; signal?: AbortSignal },
): Promise<string | null> {
  const ticks = { ...stop, stopOnDeath: true };
  const start = sdk.getState()?.player;
  const left = (p: PlayerState | null | undefined): number =>
    p && (p.level ?? 0) === step.lands.level ? Math.max(Math.abs(p.worldX - step.lands.x), Math.abs(p.worldZ - step.lands.z)) : Infinity;
  // A script that adds to the player's own tile lands some tiles beside the plan. A short hop (a rock slide, a gate)
  // starts that near too, so the player must also be nearer than before.
  const landed = (): boolean => {
    const now = left(sdk.getState()?.player);
    return step.link.through ? now === 0 : now <= 4 && now < left(start);
  };
  const find = (op: string) => {
    for (const loc of sdk.getNearbyLocs?.() ?? sdk.getState()?.nearbyLocs ?? []) {
      if (loc.x !== step.at.x || loc.z !== step.at.z) continue;
      const option = loc.optionsWithIndex?.find(o => o.text.toLowerCase() === op.toLowerCase());
      if (option) return { loc, option };
    }
    return null;
  };
  for (const [n, op] of step.ops.entries()) {
    let target = find(op);
    // Another player left the trapdoor open: the next option is there and this one is not.
    if (!target && step.ops.slice(n + 1).some(find)) continue;
    // A cut web or an opened trapdoor can need some ticks to show.
    for (let i = 0; !target && i < 4 && !step.link.through; i++) { await waitTicks(sdk, 1, ticks); target = find(op); }
    if (!target) {
      if (step.link.through) break;
      return `${step.name} at (${step.at.x}, ${step.at.z}) has no option "${op}" now`;
    }
    if (!sdk.sendInteractLoc) return 'sendInteractLoc is not available';
    const sent = await sdk.sendInteractLoc(target.loc.x, target.loc.z, target.loc.id, target.option.opIndex);
    if (!sent.success) return `${op}: ${sent.message ?? 'rejected'}`;
    const last = n === step.ops.length - 1;
    for (let i = 0; i < 16; i++) {
      const wait = await waitTicks(sdk, 1, ticks);
      if (!wait.ok) return wait.reason ?? 'stopped';
      if (landed() && !step.link.through) break;
      if (!last && find(step.ops[n + 1]!)) break;
      if (step.link.through && !find(op)) break;
      if (sdk.getDialog?.()?.isOpen ?? sdk.getState()?.dialog?.isOpen) {
        const talk = await talkThrough(bot, sdk as HelperSdk, step.choices, { quietTicks: 2, ...stop });
        if (talk.reason === 'unexpected_choice') return `${step.name} asks for a reply that the plan does not know: ${talk.options.join(' / ')}`;
      }
    }
  }
  if (step.link.through) {
    if (find(step.ops.at(-1)!)) return `${step.name} is still in the way`;
    // The SDK map keeps the wall, so the game client itself must find the way.
    if (!sdk.sendWalk) return 'sendWalk is not available';
    await sdk.sendWalk(step.lands.x, step.lands.z, true);
    await waitTicks(sdk, 4, ticks);
  }
  if (landed()) return null;
  const p = sdk.getState()?.player;
  const moved = p && start && (p.level !== start.level || Math.max(Math.abs(p.worldX - start.worldX), Math.abs(p.worldZ - start.worldZ)) > 4);
  return moved ? `${step.name} led to (${p.worldX}, ${p.worldZ}, floor ${p.level ?? 0}) and not to the planned place` : `${step.name} did not move the player`;
}

/**
 * Travels to a place through ladders, stairs, trapdoors and caves: plans with planRoute, walks, uses each object and
 * plans again from the place where the player stands. An object that fails twice is left out of the next plan.
 * It stops before a boat, glider or cart (`reason: 'trip'`), because a trip costs coins and needs a talk.
 */
export async function travelTo(
  bot: Pick<HelperBot, 'walkTo'> & Partial<HelperBot>,
  sdk: Pick<HelperSdk, 'getState'> & Partial<HelperSdk>,
  dest: string | TravelPoint,
  opts: WalkOptions = {},
): Promise<TravelResult> {
  const log = opts.log ?? console.log;
  const goal = routePoint(dest, sdk);
  // A death on the way starts a new life at the respawn place. This travel must not walk back into the danger.
  const startLifeId = opts.startLifeId ?? sdk.getState()?.player?.lifeId;
  const used: string[] = [];
  const failures = new Map<object, number>();
  const avoid = new Set<object>();
  const stop = { deadline: opts.deadline, signal: opts.protections?.signal };
  const end = (reason: string, message: string, extra: Partial<TravelResult> = {}): TravelResult => ({ ok: false, reason, message, used, ...extra });
  let lastText = '';
  for (let turn = 0; turn < 60; turn++) {
    if (!isAlive(sdk, startLifeId)) return end('dead', 'The player died.');
    if (isFleeing(opts.protections)) return end('fleeing', 'The protections took over.');
    if ((opts.deadline !== undefined && Date.now() >= opts.deadline) || timeLeftMs() <= 5_000) return end('deadline', 'No time left.');
    if (opts.stopOnCombat && sdk.getState()?.player?.combat?.inCombat) return end('combat', 'The player is in combat.');
    const plan = await planRoute(sdk, goal, { avoid });
    if (!plan.ok) return end('no_route', plan.reason ?? 'No route.');
    if (turn === 0) log(`route:\n${plan.text}`);
    lastText = plan.text;
    const first = plan.steps[0];
    if (!first) return { ok: true, message: `At (${goal.x}, ${goal.z}, floor ${goal.level}).`, used };
    if (first.kind === 'walk') {
      const final = plan.steps.length === 1;
      // The safe waypoints are for the ground outside, also on the way to an upper floor or a cave.
      const walkOpts = { ...opts, startLifeId, tolerance: final ? opts.tolerance ?? 1 : 0 };
      const here = sdk.getState()!.player!;
      const onSurface = (here.level ?? 0) === 0 && here.worldZ < 6400 && first.to.level === 0 && first.to.z < 6400;
      const res = onSurface
        ? await safeWalkTo(bot, sdk, { x: first.to.x, z: first.to.z }, walkOpts)
        : await walkRoute(bot, sdk, [{ x: first.to.x, z: first.to.z }], walkOpts);
      const now = sdk.getState()?.player;
      if (res !== 'ok' && res !== 'failed') return end(res, `The walk to (${first.to.x}, ${first.to.z}) stopped: ${res}.`);
      if (final) {
        return res === 'ok' ? { ok: true, message: `At (${now?.worldX}, ${now?.worldZ}, floor ${now?.level ?? 0}).`, used }
          : end('failed', `The last walk to (${goal.x}, ${goal.z}) failed at (${now?.worldX}, ${now?.worldZ}). A door can be locked.`);
      }
      const next = plan.steps[1]!;
      const arrived = now && now.worldX === first.to.x && now.worldZ === first.to.z;
      if (!arrived) {
        // The object can take the player from any tile beside it, so one tile off is good enough.
        const near = now && Math.max(Math.abs(now.worldX - first.to.x), Math.abs(now.worldZ - first.to.z)) <= 1;
        if (!near) {
          const link = next.kind === 'walk' ? first : next.link;
          const count = (failures.get(link) ?? 0) + (now?.worldX === here.worldX && now.worldZ === here.worldZ ? 2 : 1);
          failures.set(link, count);
          log(`walk to (${first.to.x}, ${first.to.z}) for ${next.kind === 'walk' ? 'the next step' : next.name} failed`);
          if (count >= 2) avoid.add(link);
          continue;
        }
      }
      if (next.kind === 'walk') continue;
      const stopped = await take(next);
      if (stopped) return stopped;
      continue;
    }
    const stopped = await take(first);
    if (stopped) return stopped;
  }
  return end('blocked', `Too many steps. The last plan was:\n${lastText}`);

  async function take(step: Extract<RouteStep, { kind: 'use' | 'trip' }>): Promise<TravelResult | null> {
    if (step.kind === 'trip') {
      return end('trip', `Next: ${step.name}. Talk, pay and land, then call travelTo again. lookup_game_data kind "travel" has the replies.`,
        { trip: { name: step.name, id: step.trip, needs: step.needs } });
    }
    const error = await useLink(bot, sdk, step, stop);
    if (error === null) {
      used.push(step.name);
      log(`${step.ops.join(', ')}: ${step.name} at (${step.at.x}, ${step.at.z})`);
      return null;
    }
    if (error === 'dead' || error === 'deadline' || error === 'aborted') return end(error === 'aborted' ? 'fleeing' : error, `Stopped at ${step.name}: ${error}.`);
    log(error);
    // A try that depends on luck gets more turns.
    const tries = (failures.get(step.link) ?? 0) + 1;
    failures.set(step.link, tries);
    if (tries >= (step.needs.some(n => n.startsWith('luck')) ? 8 : 2)) {
      avoid.add(step.link);
      const rest = await planRoute(sdk, goal, { avoid });
      if (!rest.ok) return end('blocked', `${error}.${step.needs.length > 0 ? ` It needs: ${step.needs.join(', ')}.` : ''} No other way is known.`);
    }
    return null;
  }
}

/**
 * Deposits every distinct inventory item that does not match `keep`. A RegExp is tested from
 * the start of each name, so a /g or /y flag cannot carry lastIndex from one item to the next.
 */
export async function depositAllExcept(
  bot: Pick<HelperBot, 'depositItem'>,
  sdk: HelperSdk,
  keep: RegExp | ((item: InventoryItem) => boolean),
  opts: {
    deadline?: number;
    maxDeposits?: number;
    log?: (line: string) => void;
  } = {},
): Promise<{ deposited: number; failed: number; remaining: number }> {
  const keepFn = typeof keep === 'function'
    ? keep
    : (item: InventoryItem) => {
        keep.lastIndex = 0;
        return keep.test(item.name);
      };
  const log = opts.log ?? console.log;
  const maxDeposits = opts.maxDeposits ?? 28;
  const attempted = new Set<number>();
  let deposited = 0;
  let failed = 0;
  for (let i = 0; i < maxDeposits; i++) {
    if (opts.deadline !== undefined && Date.now() >= opts.deadline) break;
    const item = sdk.getInventory().find(it => !keepFn(it) && !attempted.has(it.id));
    if (!item) break;
    attempted.add(item.id);
    const r = await bot.depositItem(item, -1);
    if (!r.success) {
      failed++;
      log(`deposit ${item.name}: ${r.message ?? 'failed'}`);
      if (!sdk.getState()?.player) break;
      continue;
    }
    deposited++;
  }
  return { deposited, failed, remaining: sdk.getInventory().length };
}
