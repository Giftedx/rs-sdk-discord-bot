// Protections that run inside every job. The job runner imports this file into the job and
// starts it before the job body. A timer reads the state about every 600 ms:
// - at HP <= 40% it eats the inventory food that heals the most;
// - at HP <= 25% with no food it walks away from the attacker.
// The job body can call protections.off(), protections.on() or protections.status().
// This file has no runtime import, so the box user can load it without the bot modules.
import type { InventoryItem, NearbyNpc, PlayerState } from '../../vendor/rs-sdk/sdk/types';

export interface ProtectionBot {
  eatFood(target?: InventoryItem | string | RegExp): Promise<{ success: boolean; hpGained: number; message: string }>;
}

export interface ProtectionState {
  tick?: number;
  player: PlayerState | null;
  bank?: { isOpen?: boolean } | null;
  shop?: { isOpen?: boolean } | null;
  dialog?: { isOpen?: boolean } | null;
  interface?: { isOpen?: boolean } | null;
  modalOpen?: boolean;
}

export interface ProtectionSdk {
  getState(): ProtectionState | null;
  getInventory(): InventoryItem[];
  getNearbyNpc(index: number): NearbyNpc | null;
  getNearbyNpcs(): NearbyNpc[];
  sendWalk(x: number, z: number, running?: boolean): Promise<{ success: boolean; message?: string }>;
  waitForTicks?(ticks?: number): Promise<unknown>;
}

export interface FleeEventInfo {
  attacker: NearbyNpc | null;
  to: { x: number; z: number };
  hp: number;
  maxHp: number;
}

export interface ProtectionOptions {
  intervalMs?: number;
  eatAtPct?: number;          // 0..1
  fleeAtPct?: number;         // 0..1
  fleeTiles?: number;
  fleeEveryMs?: number;       // minimum time between two flee walks
  onFlee?: (info: FleeEventInfo) => void;
  log?: (line: string) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface Protections {
  off(): void;
  on(): void;
  stop(): void;               // the runner calls this when the job ends
  status(): { enabled: boolean; eats: number; flees: number };
  tick(): Promise<void>;      // one check; the timer calls it
  readonly fleeing: boolean;
  readonly signal: AbortSignal;
  onFlee(listener: (info: FleeEventInfo) => void): () => void;
}

// Hitpoints that a food item restores. A food that is not in this table counts as 1.
export const FOOD_HEAL: Record<string, number> = {
  anchovies: 1, shrimps: 3, 'cooked chicken': 3, 'cooked meat': 3, 'cooked rabbit': 5, bread: 5,
  sardine: 4, herring: 5, mackerel: 6, trout: 7, cod: 7, pike: 8, salmon: 9, tuna: 10,
  lobster: 12, bass: 13, swordfish: 14, monkfish: 16, shark: 20, 'sea turtle': 21, 'manta ray': 22,
  cake: 4, '2/3 cake': 4, 'slice of cake': 4, 'chocolate cake': 5, '2/3 chocolate cake': 5, 'chocolate slice': 5,
  'redberry pie': 5, 'half a redberry pie': 5, 'meat pie': 6, 'half a meat pie': 6,
  'apple pie': 7, 'half an apple pie': 7, 'plain pizza': 7, '1/2 plain pizza': 7,
  'meat pizza': 8, '1/2 meat pizza': 8, 'anchovy pizza': 9, '1/2 anchovy pizza': 9,
  'pineapple pizza': 11, '1/2 pineapple pizza': 11, stew: 11, curry: 19, 'jug of wine': 11,
  kebab: 4, 'ugthanki kebab': 19, 'baked potato': 4, 'potato with butter': 14,
  'potato with cheese': 16, 'egg potato': 16, 'mushroom potato': 20, 'tuna potato': 22,
  'cooked karambwan': 18, 'plain omelette': 3, potato: 1, onion: 1, cabbage: 1,
};

const FOOD_FAIL_COOLDOWN_MS = 5_000;
const RECENT_DAMAGE_TICKS = 8;
const FALLBACK_FLEE_ANGLES = [Math.PI / 4, -Math.PI / 4, Math.PI / 2, -Math.PI / 2];
const FALLBACK_FLEE_TILES = 6;

const canConsume = (item: InventoryItem): boolean => {
  if (item.optionsWithIndex.some(o => /^eat$/i.test(o.text))) return true;
  const key = item.name.toLowerCase();
  return Object.hasOwn(FOOD_HEAL, key) && item.optionsWithIndex.some(o => /^drink$/i.test(o.text));
};

export function bestFood(items: InventoryItem[], excludeIds?: ReadonlySet<number>): InventoryItem | null {
  let best: InventoryItem | null = null;
  let bestHeal = -1;
  for (const item of items) {
    if (excludeIds?.has(item.id)) continue;
    if (!canConsume(item)) continue;
    const key = item.name.toLowerCase();
    const heal = Object.hasOwn(FOOD_HEAL, key) ? FOOD_HEAL[key]! : 1;
    if (heal > bestHeal) { best = item; bestHeal = heal; }
  }
  return best;
}

export function isRecentlyDamaged(player: PlayerState, currentTick?: number): boolean {
  const last = player.combat?.lastDamageTick;
  if (typeof currentTick !== 'number' || typeof last !== 'number' || last < 0) return false;
  const age = currentTick - last;
  return age >= 0 && age <= RECENT_DAMAGE_TICKS;
}

// The NPC that fights the player: our own target, else the nearest NPC in combat (wider range if recently hit).
export function findAttacker(
  player: PlayerState,
  sdk: Pick<ProtectionSdk, 'getNearbyNpc' | 'getNearbyNpcs'>,
  currentTick?: number,
): NearbyNpc | null {
  if (player.combat?.targetType === 'npc' && player.combat.targetIndex >= 0) {
    const npc = sdk.getNearbyNpc(player.combat.targetIndex);
    if (npc) return npc;
  }
  const maxDist = isRecentlyDamaged(player, currentTick) ? 10 : 2;
  const close = sdk.getNearbyNpcs().filter(n => n.inCombat && n.distance <= maxDist).sort((a, b) => a.distance - b.distance);
  return close[0] ?? null;
}

function fleeUnitVector(player: { worldX: number; worldZ: number }, attacker: { x: number; z: number } | null): { ux: number; uz: number } {
  let dx = attacker ? player.worldX - attacker.x : 1;
  let dz = attacker ? player.worldZ - attacker.z : 0;
  if (dx === 0 && dz === 0) dx = 1;
  const len = Math.hypot(dx, dz);
  return { ux: dx / len, uz: dz / len };
}

// A tile `tiles` away from the attacker, on the line from the attacker through the player.
export function fleeTarget(player: { worldX: number; worldZ: number }, attacker: { x: number; z: number } | null, tiles: number): { x: number; z: number } {
  const { ux, uz } = fleeUnitVector(player, attacker);
  return { x: Math.round(player.worldX + ux * tiles), z: Math.round(player.worldZ + uz * tiles) };
}

function fleeCandidates(player: { worldX: number; worldZ: number }, attacker: { x: number; z: number } | null, tiles: number): { x: number; z: number }[] {
  const primary = fleeTarget(player, attacker, tiles);
  const { ux, uz } = fleeUnitVector(player, attacker);
  const out = [primary];
  const seen = new Set([`${primary.x},${primary.z}`]);
  for (const angle of FALLBACK_FLEE_ANGLES) {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    const x = Math.round(player.worldX + (ux * c - uz * s) * FALLBACK_FLEE_TILES);
    const z = Math.round(player.worldZ + (ux * s + uz * c) * FALLBACK_FLEE_TILES);
    const key = `${x},${z}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ x, z });
    }
  }
  return out;
}

const isUiBlocking = (state: ProtectionState): boolean =>
  !!(state.bank?.isOpen || state.shop?.isOpen || state.dialog?.isOpen || state.interface?.isOpen || state.modalOpen);

export function startProtections(bot: ProtectionBot, sdk: ProtectionSdk, opts: ProtectionOptions = {}): Protections {
  const intervalMs = opts.intervalMs ?? 600;
  const eatAt = opts.eatAtPct ?? 0.4;
  const fleeAt = opts.fleeAtPct ?? 0.25;
  const fleeTiles = opts.fleeTiles ?? 10;
  const fleeEveryMs = opts.fleeEveryMs ?? 4_000;
  const log = opts.log ?? ((line: string) => console.log(line));
  const now = opts.now ?? Date.now;
  const setTimer = opts.setTimer ?? ((fn, ms) => { const t = setInterval(fn, ms); (t as { unref?: () => void }).unref?.(); return t; });
  const clearTimer = opts.clearTimer ?? (h => clearInterval(h as ReturnType<typeof setInterval>));

  let enabled = true;
  let busy = false;
  let errorShown = false;
  let eats = 0;
  let flees = 0;
  let lastFleeAt = -Infinity;
  let noFoodShown = false;
  let fleeingState = false;
  let fleeController = new AbortController();
  const failedFoodUntil = new Map<number, number>();
  const fleeListeners = new Set<(info: FleeEventInfo) => void>();

  const resetFleeState = () => {
    fleeingState = false;
    if (fleeController.signal.aborted) fleeController = new AbortController();
  };

  const notifyFlee = (info: FleeEventInfo) => {
    fleeingState = true;
    if (!fleeController.signal.aborted) fleeController.abort('fleeing');
    if (opts.onFlee) {
      try { opts.onFlee(info); } catch { /* listener errors must not break protections */ }
    }
    for (const fn of fleeListeners) {
      try { fn(info); } catch { /* listener errors must not break protections */ }
    }
  };

  const activeFailedIds = (t: number): Set<number> => {
    for (const [id, until] of failedFoodUntil) {
      if (until <= t) failedFoodUntil.delete(id);
    }
    return new Set(failedFoodUntil.keys());
  };

  const tick = async () => {
    if (!enabled || busy) return;
    busy = true;
    try {
      const state = sdk.getState();
      const player = state?.player;
      if (!player || player.isDead || !(player.maxHp > 0)) {
        resetFleeState();
        return;
      }
      const inCombat = !!player.combat?.inCombat;
      const recentlyDamaged = isRecentlyDamaged(player, state?.tick);
      if (!inCombat && !recentlyDamaged && state && isUiBlocking(state)) {
        return;
      }

      const excluded = activeFailedIds(now());
      const pct = player.hp / player.maxHp;
      if (pct > eatAt) {
        resetFleeState();
        if (bestFood(sdk.getInventory(), excluded)) noFoodShown = false;
        return;
      }

      // At emergency HP (<= fleeAt), try all remaining non-excluded edible items before declaring no food / fleeing.
      // Between fleeAt and eatAt, try one item per tick so failed food enters cooldown without spamming eatFood.
      let attemptedFood = false;
      for (;;) {
        const food = bestFood(sdk.getInventory(), excluded);
        if (!food) break;
        attemptedFood = true;
        noFoodShown = false;
        const r = await bot.eatFood(food);
        if (!enabled) return;
        if (r.success) {
          eats++;
          resetFleeState();
          log(`[protections] HP ${player.hp}/${player.maxHp}: ate ${food.name} (+${r.hpGained})`);
          return;
        }
        failedFoodUntil.set(food.id, now() + FOOD_FAIL_COOLDOWN_MS);
        excluded.add(food.id);
        log(`[protections] HP ${player.hp}/${player.maxHp}: failed to eat ${food.name} (${r.message})`);
        if (pct > fleeAt) return;
      }

      if (pct > fleeAt) return;
      if (!attemptedFood || !bestFood(sdk.getInventory(), excluded)) {
        if (!noFoodShown) { noFoodShown = true; log(`[protections] HP ${player.hp}/${player.maxHp} and no food`); }
      }
      if (now() - lastFleeAt < fleeEveryMs) return;
      const attacker = findAttacker(player, sdk, state?.tick);
      if (!attacker && !inCombat && !recentlyDamaged) return;
      const candidates = fleeCandidates(player, attacker, fleeTiles);
      notifyFlee({ attacker, to: candidates[0]!, hp: player.hp, maxHp: player.maxHp });
      let lastFailMsg = 'walk rejected';
      for (const to of candidates) {
        if (!enabled) return;
        const before = sdk.getState();
        if (!before?.player || before.player.isDead) {
          resetFleeState();
          return;
        }
        const startX = before.player.worldX;
        const startZ = before.player.worldZ;
        const startTick = before.tick;
        const walkRes = await sdk.sendWalk(to.x, to.z, true) as { success?: boolean; message?: string } | undefined;
        if (!enabled) return;
        let after = sdk.getState();
        if (!after?.player || after.player.isDead) {
          resetFleeState();
          return;
        }
        if (walkRes && typeof walkRes === 'object' && 'success' in walkRes && !walkRes.success) {
          lastFailMsg = walkRes.message ?? 'walk rejected';
          continue;
        }
        if (after.player.worldX === startX && after.player.worldZ === startZ && sdk.waitForTicks) {
          await sdk.waitForTicks(2).catch(() => {});
          if (!enabled) return;
          after = sdk.getState();
          if (!after?.player || after.player.isDead) {
            resetFleeState();
            return;
          }
        }
        if (after.player.worldX === startX && after.player.worldZ === startZ) {
          const tickAdvanced = typeof startTick === 'number' && typeof after.tick === 'number' && after.tick > startTick;
          if (sdk.waitForTicks || tickAdvanced) {
            lastFailMsg = 'no tile movement';
            continue;
          }
        }
        lastFleeAt = now();
        flees++;
        log(`[protections] HP ${player.hp}/${player.maxHp}: ran from ${attacker?.name ?? 'combat'} to (${to.x}, ${to.z})`);
        return;
      }
      log(`[protections] HP ${player.hp}/${player.maxHp}: flee failed (${lastFailMsg})`);
    } catch (err) {
      if (!errorShown) {
        errorShown = true;
        log(`[protections] error (shown once): ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      busy = false;
    }
  };

  let handle: unknown = setTimer(() => { void tick(); }, intervalMs);
  const stop = () => { if (handle !== null) { clearTimer(handle); handle = null; } };

  return {
    off: () => { enabled = false; resetFleeState(); },
    on: () => { enabled = true; },
    stop: () => { enabled = false; resetFleeState(); stop(); },
    status: () => ({ enabled, eats, flees }),
    tick,
    get fleeing() { return fleeingState; },
    get signal() { return fleeController.signal; },
    onFlee(listener) {
      fleeListeners.add(listener);
      return () => { fleeListeners.delete(listener); };
    },
  };
}
