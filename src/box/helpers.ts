// Read-only helper functions exposed inside sandboxed jobs as `helpers`.
// Zero runtime imports so the box user can load this standalone without bot modules.
import type { InventoryItem, PlayerState } from '../../vendor/rs-sdk/sdk/types';

export interface HelperPoint {
  x: number;
  z: number;
}

export interface HelperBot {
  walkTo(x: number, z: number, tolerance?: number, options?: { timeout?: number }): Promise<{ success: boolean; message?: string }>;
  depositItem(target: InventoryItem | string | RegExp, amount?: number): Promise<{ success: boolean; message?: string }>;
}

export interface HelperSdk {
  getState(): { player: PlayerState | null } | null;
  getInventory(): InventoryItem[];
}

export type WalkRouteResult = 'ok' | 'combat' | 'dead' | 'failed' | 'deadline';

export const SAFE_DESTINATIONS: Record<string, HelperPoint> = {
  lumbridge: { x: 3222, z: 3218 },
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
  'al kharid toll gate': { x: 3268, z: 3228 },
};

/** True when the player exists, is alive, and (if provided) still has the expected lifeId. */
export function isAlive(sdk: Pick<HelperSdk, 'getState'>, startLifeId?: number): boolean {
  const p = sdk.getState()?.player;
  if (!p || p.isDead) return false;
  if (startLifeId !== undefined && p.lifeId !== startLifeId) return false;
  return true;
}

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

function dedupeWaypoints(points: HelperPoint[]): HelperPoint[] {
  return points.filter((pt, idx) => idx === 0 || pt.x !== points[idx - 1]!.x || pt.z !== points[idx - 1]!.z);
}

/**
 * Returns safe waypoints between `from` and `to` that route around known F2P aggressive
 * NPC hazard zones (Draynor Dark Wizards / jail guards, Varrock South Gate Dark Wizards).
 */
export function safeWaypoints(from: HelperPoint, to: HelperPoint): HelperPoint[] {
  if (Math.hypot(to.x - from.x, to.z - from.z) <= 20) return [to];

  // Lumbridge / East -> Draynor / Port Sarim (stay north z >= 3250 to avoid Dark Wizards & jail guards)
  if (from.x > 3150 && from.z < 3320 && to.x <= 3150 && to.z < 3280) {
    return dedupeWaypoints([
      { x: 3230, z: 3270 },
      { x: 3150, z: 3250 },
      ...safeWaypoints({ x: 3150, z: 3250 }, to),
    ]);
  }
  // Draynor / Port Sarim -> Lumbridge / East
  if (from.x <= 3150 && from.z < 3280 && to.x >= 3160 && to.z < 3320) {
    return dedupeWaypoints([
      ...safeWaypoints(from, { x: 3150, z: 3250 }),
      { x: 3230, z: 3270 },
      to,
    ]);
  }

  // Within west-of-Lumbridge (Draynor / Port Sarim / Falador): route north (z=3255) / west of 3075 around Dark Wizards (3084, 3236) & Jail Guards (3109, 3237)
  if (from.x <= 3150 && to.x <= 3150 && (from.z < 3250 || to.z < 3250) && passesNearDraynorHazard(from, to)) {
    const waypoints: HelperPoint[] = [];
    const southWestPocket = (p: HelperPoint) => p.z < 3238 && p.x >= 3075 && p.x <= 3100;
    const clampNorthX = (x: number) => Math.min(Math.max(x, 3075), 3128);

    if (southWestPocket(from)) {
      waypoints.push({ x: 3072, z: Math.min(from.z, 3230) });
      if (to.x >= 3075 || to.z >= 3250) waypoints.push({ x: 3072, z: 3255 });
    } else if (from.x >= 3075 && from.z < 3250) {
      waypoints.push({ x: clampNorthX(from.x), z: 3255 });
      if (to.x < 3075) waypoints.push({ x: 3072, z: 3255 });
    } else if (from.x < 3075 && from.z < 3250 && !southWestPocket(to)) {
      waypoints.push({ x: 3072, z: 3255 });
    }

    if (southWestPocket(to)) {
      if (!(from.x < 3075 && from.z < 3250) && !southWestPocket(from)) {
        waypoints.push({ x: 3072, z: 3255 });
      }
      waypoints.push({ x: 3072, z: Math.min(to.z, 3230) });
    } else if (to.x >= 3075 && to.z < 3250) {
      waypoints.push({ x: clampNorthX(to.x), z: 3255 });
    } else if (to.x < 3075 && to.z < 3250 && from.x >= 3075 && !southWestPocket(from)) {
      waypoints.push({ x: 3072, z: 3255 });
    }

    waypoints.push(to);
    return dedupeWaypoints(waypoints);
  }

  // South (Lumbridge / Draynor) -> Varrock / Edgeville (avoid Varrock South Gate Dark Wizards at ~3225, 3368)
  if (from.z < 3320 && to.z >= 3350) {
    if (to.x >= 3265) {
      return from.x <= 3150
        ? dedupeWaypoints([
            ...safeWaypoints(from, { x: 3150, z: 3250 }),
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
        { x: 3175, z: 3415 },
        to,
      ]);
    }
    return from.x > 3155
      ? [{ x: 3230, z: 3270 }, { x: 3150, z: 3270 }, { x: 3120, z: 3360 }, { x: 3175, z: 3415 }, to]
      : [{ x: 3150, z: 3270 }, { x: 3120, z: 3360 }, { x: 3175, z: 3415 }, to];
  }

  // Varrock / Edgeville -> South (Lumbridge / Draynor)
  if (from.z >= 3350 && to.z < 3320) {
    if (from.x >= 3265) {
      return to.x <= 3150
        ? dedupeWaypoints([
            { x: 3275, z: 3325 },
            { x: 3250, z: 3270 },
            { x: 3150, z: 3250 },
            ...safeWaypoints({ x: 3150, z: 3250 }, to),
          ])
        : [{ x: 3275, z: 3325 }, { x: 3250, z: 3270 }, to];
    }
    if (to.x <= 3150) {
      return dedupeWaypoints([
        { x: 3175, z: 3415 },
        { x: 3120, z: 3360 },
        { x: 3150, z: 3270 },
        ...safeWaypoints({ x: 3150, z: 3270 }, to),
      ]);
    }
    return to.x > 3155
      ? [{ x: 3175, z: 3415 }, { x: 3120, z: 3360 }, { x: 3150, z: 3270 }, { x: 3230, z: 3270 }, to]
      : [{ x: 3175, z: 3415 }, { x: 3120, z: 3360 }, { x: 3150, z: 3270 }, to];
  }

  // SE Varrock mine <-> Varrock West (stay north of z=3380 inside east/center Varrock)
  if (from.x >= 3265 && from.z >= 3350 && from.z < 3390 && to.x <= 3210 && to.z >= 3410) {
    return [{ x: 3270, z: 3380 }, { x: 3250, z: 3395 }, { x: 3230, z: 3410 }, { x: 3210, z: 3425 }, to];
  }
  if (from.x <= 3210 && from.z >= 3410 && to.x >= 3265 && to.z >= 3350 && to.z < 3390) {
    return [{ x: 3210, z: 3425 }, { x: 3230, z: 3410 }, { x: 3250, z: 3395 }, { x: 3270, z: 3380 }, to];
  }

  return [to];
}

/** Walks a sequence of waypoints, checking deadline, death, and optional combat interruption. */
export async function walkRoute(
  bot: Pick<HelperBot, 'walkTo'>,
  sdk: Pick<HelperSdk, 'getState'>,
  points: readonly HelperPoint[],
  opts: {
    deadline?: number;
    startLifeId?: number;
    stopOnCombat?: boolean;
    tolerance?: number;
    timeout?: number;
    log?: (line: string) => void;
  } = {},
): Promise<WalkRouteResult> {
  const log = opts.log ?? console.log;
  for (const pt of points) {
    if (opts.deadline !== undefined && Date.now() >= opts.deadline) return 'deadline';
    if (!isAlive(sdk, opts.startLifeId)) return 'dead';
    const w = opts.tolerance !== undefined || opts.timeout !== undefined
      ? await bot.walkTo(pt.x, pt.z, opts.tolerance, opts.timeout !== undefined ? { timeout: opts.timeout } : undefined)
      : await bot.walkTo(pt.x, pt.z);
    if (opts.stopOnCombat && sdk.getState()?.player?.combat?.inCombat) return 'combat';
    if (!isAlive(sdk, opts.startLifeId)) return 'dead';
    if (!w.success) {
      log(`walk (${pt.x}, ${pt.z}): ${w.message ?? 'failed'}`);
      return 'failed';
    }
  }
  return 'ok';
}

/** Walks from the player's current position to a named destination or coordinate via safe waypoints. */
export async function safeWalkTo(
  bot: Pick<HelperBot, 'walkTo'>,
  sdk: Pick<HelperSdk, 'getState'>,
  dest: string | HelperPoint,
  opts: {
    deadline?: number;
    startLifeId?: number;
    stopOnCombat?: boolean;
    tolerance?: number;
    timeout?: number;
    log?: (line: string) => void;
  } = {},
): Promise<WalkRouteResult> {
  const target = typeof dest === 'string' ? SAFE_DESTINATIONS[dest.trim().toLowerCase()] : dest;
  if (!target) {
    (opts.log ?? console.log)(`unknown destination: ${String(dest)}`);
    return 'failed';
  }
  const p = sdk.getState()?.player;
  if (!p || p.isDead || (opts.startLifeId !== undefined && p.lifeId !== opts.startLifeId)) {
    return 'dead';
  }
  const points = safeWaypoints({ x: p.worldX, z: p.worldZ }, target);
  return walkRoute(bot, sdk, points, opts);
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
