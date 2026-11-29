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

/** True when the player exists, is alive, and (if provided) still has the expected lifeId. */
export function isAlive(sdk: Pick<HelperSdk, 'getState'>, startLifeId?: number): boolean {
  const p = sdk.getState()?.player;
  if (!p || p.isDead) return false;
  if (startLifeId !== undefined && p.lifeId !== startLifeId) return false;
  return true;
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
    log?: (line: string) => void;
  } = {},
): Promise<WalkRouteResult> {
  const log = opts.log ?? console.log;
  for (const pt of points) {
    if (opts.deadline !== undefined && Date.now() >= opts.deadline) return 'deadline';
    if (!isAlive(sdk, opts.startLifeId)) return 'dead';
    const w = await bot.walkTo(pt.x, pt.z);
    if (opts.stopOnCombat && sdk.getState()?.player?.combat?.inCombat) return 'combat';
    if (!isAlive(sdk, opts.startLifeId)) return 'dead';
    if (!w.success) {
      log(`walk (${pt.x}, ${pt.z}): ${w.message ?? 'failed'}`);
      return 'failed';
    }
  }
  return 'ok';
}

/** Deposits every distinct inventory item that does not match `keep`. */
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
  const keepFn = typeof keep === 'function' ? keep : (item: InventoryItem) => keep.test(item.name);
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
