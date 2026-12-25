// Protections that run inside every job. The job runner imports this file into the job and
// starts it before the job body. A timer reads the state about every 600 ms:
// - eats when hp / maxHp <= eatAt OR hp <= Math.max(6, 2 * recentMaxHit) (with 1800ms cooldown);
// - eats at critical HP (<= 25%) even if a UI modal is open (catches poison);
// - at HP <= fleeAt with no food it backtracks along the recent trail / out of Wilderness or away from the attacker.
// The job body can call protections.off(), protections.on(), protections.configure(...) or protections.status().
// This file has no runtime import, so the box user can load it without the bot modules.
import type { CombatEvent, InventoryItem, NearbyNpc, PlayerState } from '../../vendor/rs-sdk/sdk/types';

export interface ProtectionBot {
  eatFood(target?: InventoryItem | string | RegExp): Promise<{ success: boolean; hpGained: number; message: string }>;
}

export interface ProtectionState {
  tick?: number;
  player: PlayerState | null;
  combatEvents?: CombatEvent[];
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

export interface ProtectionConfigureOptions {
  eatAt?: number;
  fleeAt?: number;
  reserve?: RegExp | string[] | null;
}

export interface ProtectionOptions {
  intervalMs?: number;
  eatAtPct?: number;          // 0..1
  fleeAtPct?: number;         // 0..1
  fleeTiles?: number;
  fleeEveryMs?: number;       // minimum time between two flee walks
  reserve?: RegExp | string[];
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
  configure(opts: ProtectionConfigureOptions): void;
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
  'apple pie': 7, 'half an apple pie': 7, 'garden pie': 6, 'half a garden pie': 6,
  'fish pie': 6, 'half a fish pie': 6, 'admiral pie': 8, 'half an admiral pie': 8,
  'wild pie': 11, 'half a wild pie': 11, 'summer pie': 11, 'half a summer pie': 11,
  'plain pizza': 7, '1/2 plain pizza': 7, 'meat pizza': 8, '1/2 meat pizza': 8,
  'anchovy pizza': 9, '1/2 anchovy pizza': 9, 'pineapple pizza': 11, '1/2 pineapple pizza': 11,
  stew: 11, curry: 19, 'jug of wine': 11, kebab: 4, 'ugthanki kebab': 19, 'ugthanki meat': 3,
  'baked potato': 4, 'potato with butter': 14, 'potato with cheese': 16, 'chilli potato': 14,
  'egg potato': 16, 'mushroom potato': 20, 'tuna potato': 22,
  'cooked karambwan': 18, 'plain omelette': 3, potato: 1, onion: 1, cabbage: 1,
  'cooked sweetcorn': 10, sweetcorn: 10, 'cooked slimy eel': 6, 'cave eel': 7, 'lava eel': 11,
  'giant carp': 6, 'cooked chompy': 10, 'cooked jubbly': 15, 'roast bird meat': 6,
  'roast rabbit': 7, 'roast beast meat': 8, 'spinach roll': 2, 'cooked oomlie wrap': 14,
  'thin snail meat': 5, 'lean snail meat': 8, 'fat snail meat': 9, 'spider on stick': 7,
  'spider on shaft': 7, banana: 2, orange: 2, strawberry: 2, 'watermelon slice': 4,
  'pineapple ring': 2, 'pineapple chunks': 2, peach: 8, tomato: 2, cheese: 2,
  'chocolate bar': 3, 'choc-ice': 6, 'purple sweets': 2, pumpkin: 14, 'easter egg': 12,
  tea: 3, 'cup of tea': 3, bandages: 1,
};

const FOOD_FAIL_COOLDOWN_MS = 5_000;
const EAT_COOLDOWN_MS = 1_800; // 3 game ticks
const CRITICAL_HP_RATIO = 0.25;
const RECENT_DAMAGE_TICKS = 8;
const MAX_HIT_WINDOW_MS = 30_000;
const TRAIL_MAX_LEN = 12;
const FALLBACK_FLEE_ANGLES = [Math.PI / 4, -Math.PI / 4, Math.PI / 2, -Math.PI / 2];
const FALLBACK_FLEE_TILES = 6;

// This job module must run standalone. Mirror shared/regions.ts and wilderness_zones.dbrow.
const wildyLevel = (x: number, z: number, plane = 0): number => {
  if (x < 2944 || x > 3391 || plane < 0 || plane > 3) return 0;
  if (z >= 3520 && z < 6400) return Math.floor((z - 3520) / 8) + 1;
  if (plane === 0 && z >= 9920 && z < 12800) return Math.floor((z - 9920) / 8) + 1;
  return 0;
};

// Quest items with an "Eat" option that hurt: nightshade.rs2 (15) and quest_itwatchtower.rs2 (4).
const HARMFUL_FOOD = /^(?:nightshade|rock cake)$/;
/** Its name is "Cooked karambwan" too, but it is poorly cooked and poisons for 5 HP (poison_karambwan.rs2). */
const POOR_KARAMBWAN_ID = 3146;
/** The bot asks this too, before it leaves a hurt account in a fight (src/bot/poller.ts). */
export const canConsume = (item: Pick<InventoryItem, 'id' | 'name' | 'optionsWithIndex'>): boolean => {
  const key = item.name.toLowerCase();
  if (HARMFUL_FOOD.test(key) || item.id === POOR_KARAMBWAN_ID) return false;
  if (item.optionsWithIndex.some(o => /^eat$/i.test(o.text))) return true;
  return Object.hasOwn(FOOD_HEAL, key) && item.optionsWithIndex.some(o => /^drink$/i.test(o.text));
};

function compileReserveMatcher(reserve?: RegExp | string[] | null): ((name: string) => boolean) | null {
  if (!reserve) return null;
  if (reserve instanceof RegExp) {
    const re = new RegExp(reserve.source, reserve.flags.replace(/[gy]/g, ''));
    return (name: string) => re.test(name);
  }
  const names = new Set(reserve.map(s => s.trim().toLowerCase()).filter(Boolean));
  if (names.size === 0) return null;
  return (name: string) => names.has(name.toLowerCase());
}

function bestFoodWithMatcher(
  items: InventoryItem[],
  excludeIds: ReadonlySet<number> | undefined,
  isReserved: ((name: string) => boolean) | null,
): InventoryItem | null {
  let best: InventoryItem | null = null;
  let bestHeal = -1;
  for (const item of items) {
    if (excludeIds?.has(item.id)) continue;
    if (isReserved?.(item.name)) continue;
    if (!canConsume(item)) continue;
    const key = item.name.toLowerCase();
    const heal = Object.hasOwn(FOOD_HEAL, key) ? FOOD_HEAL[key]! : 1;
    if (heal > bestHeal) { best = item; bestHeal = heal; }
  }
  return best;
}

export function bestFood(
  items: InventoryItem[],
  excludeIds?: ReadonlySet<number>,
  reserve?: RegExp | string[] | null,
): InventoryItem | null {
  return bestFoodWithMatcher(items, excludeIds, compileReserveMatcher(reserve));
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

function fleeCandidates(
  player: { worldX: number; worldZ: number; level?: number },
  attacker: { x: number; z: number } | null,
  tiles: number,
  trail: ReadonlyArray<{ x: number; z: number }> = [],
): { x: number; z: number }[] {
  const levelAt = (x: number, z: number) => wildyLevel(x, z, player.level);
  const currentWildy = levelAt(player.worldX, player.worldZ);
  const nearWildyBorder = currentWildy === 0 && levelAt(player.worldX, player.worldZ + tiles) > 0;
  const primary = fleeTarget(player, attacker, tiles);
  const { ux, uz } = fleeUnitVector(player, attacker);
  const out: { x: number; z: number }[] = [];
  const seen = new Set<string>();
  const add = (pt: { x: number; z: number }) => {
    const key = `${pt.x},${pt.z}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(pt);
    }
  };

  // Prefer recent trail tiles: the account walked there, so the way is open. In the Wilderness each one must be
  // safer. Elsewhere it must be a full flight away and not on the side of the attacker, else the next flight
  // goes back into the fight.
  const trailBacktrack = [...trail]
    .reverse()
    .filter(pt => {
      const dist = Math.hypot(pt.x - player.worldX, pt.z - player.worldZ);
      if (dist < 3) return false;
      if (currentWildy === 0 && (dist < tiles || (attacker && (pt.x - player.worldX) * ux + (pt.z - player.worldZ) * uz <= 0))) return false;
      if (currentWildy > 0 && levelAt(pt.x, pt.z) >= currentWildy) return false;
      if (nearWildyBorder && levelAt(pt.x, pt.z) > 0) return false;
      return true;
    });

  if (currentWildy > 0) {
    // Strictly prefer lower Wilderness level (trail backtrack first, then due south).
    for (const pt of trailBacktrack.slice(0, 2)) add(pt);
    add({ x: player.worldX, z: Math.max(3515, player.worldZ - tiles) });
    add(primary);
  } else {
    for (const pt of trailBacktrack.slice(0, 2)) add(pt);
    add(primary);
  }

  for (const angle of FALLBACK_FLEE_ANGLES) {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    const x = Math.round(player.worldX + (ux * c - uz * s) * FALLBACK_FLEE_TILES);
    const z = Math.round(player.worldZ + (ux * s + uz * c) * FALLBACK_FLEE_TILES);
    add({ x, z });
  }

  if (currentWildy > 0) {
    // Put candidates with strictly lower Wilderness level ahead of deeper Wilderness tiles.
    out.sort((a, b) => {
      const wa = levelAt(a.x, a.z);
      const wb = levelAt(b.x, b.z);
      const sa = wa < currentWildy ? 0 : 1;
      const sb = wb < currentWildy ? 0 : 1;
      if (sa !== sb) return sa - sb;
      return wa - wb;
    });
  } else if (nearWildyBorder) {
    out.sort((a, b) => (levelAt(a.x, a.z) > 0 ? 1 : 0) - (levelAt(b.x, b.z) > 0 ? 1 : 0));
  }

  return out;
}

const isUiBlocking = (state: ProtectionState): boolean =>
  !!(state.bank?.isOpen || state.shop?.isOpen || state.dialog?.isOpen || state.interface?.isOpen || state.modalOpen);

export function startProtections(bot: ProtectionBot, sdk: ProtectionSdk, opts: ProtectionOptions = {}): Protections {
  const intervalMs = opts.intervalMs ?? 600;
  let eatAt = opts.eatAtPct ?? 0.4;
  let fleeAt = opts.fleeAtPct ?? 0.25;
  let reserveMatcher = compileReserveMatcher(opts.reserve ?? null);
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
  let lastEatAt = -Infinity;
  let lastFleeAt = -Infinity;
  let noFoodShown = false;
  let fleeingState = false;
  let fleeController = new AbortController();
  let lastObservedHp: number | null = null;
  let lastObservedLifeId: number | null = null;
  const recentHits: Array<{ dmg: number; at: number }> = [];
  const seenCombatGroups = new Map<string, number>();
  const trail: Array<{ x: number; z: number }> = [];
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

  const recordTrail = (player: PlayerState) => {
    if (player.worldX === 0 && player.worldZ === 0) return;
    const prev = trail.at(-1);
    if (!prev || prev.x !== player.worldX || prev.z !== player.worldZ) {
      trail.push({ x: player.worldX, z: player.worldZ });
      if (trail.length > TRAIL_MAX_LEN) trail.shift();
    }
  };

  const pullCombatEvents = (events: CombatEvent[] | undefined): CombatEvent[] => {
    const fresh: CombatEvent[] = [];
    if (!events || events.length === 0) return fresh;
    const nth = new Map<string, number>();
    for (const ev of events) {
      const g = typeof ev.observationId === 'number' ? `o${ev.observationId}` : `t${ev.tick}`;
      const k = (nth.get(g) ?? 0) + 1;
      nth.set(g, k);
      if (k > (seenCombatGroups.get(g) ?? 0)) {
        seenCombatGroups.set(g, k);
        fresh.push(ev);
      }
    }
    return fresh;
  };

  const updateRecentMaxHit = (state: ProtectionState, player: PlayerState, t: number): number => {
    if (lastObservedLifeId !== null && player.lifeId !== lastObservedLifeId) {
      // Snapshot pre-respawn combatEvents counts as already seen before clearing recentHits.
      pullCombatEvents(state.combatEvents);
      recentHits.length = 0;
      lastObservedHp = player.hp;
      lastObservedLifeId = player.lifeId;
      return 0;
    }
    lastObservedLifeId = player.lifeId;
    if (lastObservedHp !== null && player.hp < lastObservedHp) {
      recentHits.push({ dmg: lastObservedHp - player.hp, at: t });
    }
    lastObservedHp = player.hp;

    for (const ev of pullCombatEvents(state.combatEvents)) {
      // The client gives this type to a hit on a nearby NPC too.
      if (ev.type === 'damage_taken' && ev.targetType !== 'npc' && ev.damage > 0) {
        recentHits.push({ dmg: ev.damage, at: t });
      }
    }
    while (recentHits.length > 0 && t - recentHits[0]!.at > MAX_HIT_WINDOW_MS) {
      recentHits.shift();
    }
    let maxHit = 0;
    for (const h of recentHits) {
      if (h.dmg > maxHit) maxHit = h.dmg;
    }
    return maxHit;
  };

  const tick = async () => {
    if (!enabled || busy) return;
    busy = true;
    try {
      const state = sdk.getState();
      const player = state?.player;
      if (!player || player.isDead || !(player.maxHp > 0)) {
        resetFleeState();
        lastObservedHp = null;
        return;
      }

      const t = now();
      recordTrail(player);
      const recentMaxHit = updateRecentMaxHit(state!, player, t);

      const inCombat = !!player.combat?.inCombat;
      const recentlyDamaged = isRecentlyDamaged(player, state?.tick);
      const pct = player.hp / player.maxHp;
      const criticalHp = pct <= CRITICAL_HP_RATIO;

      if (!inCombat && !recentlyDamaged && !criticalHp && state && isUiBlocking(state)) {
        return;
      }

      const excluded = activeFailedIds(t);
      const hpFloor = Math.max(6, 2 * recentMaxHit);
      const shouldEat = pct <= eatAt || (player.hp < player.maxHp && player.hp <= hpFloor);

      if (!shouldEat && pct > fleeAt) {
        resetFleeState();
        if (bestFoodWithMatcher(sdk.getInventory(), excluded, reserveMatcher)) noFoodShown = false;
        return;
      }

      // At emergency HP (<= fleeAt), try all remaining non-excluded edible items before declaring no food / fleeing.
      // Between fleeAt and eat threshold, try one item per tick so failed food enters cooldown without spamming eatFood.
      let attemptedFood = false;
      const onEatCooldown = t - lastEatAt < EAT_COOLDOWN_MS;
      if (shouldEat && !onEatCooldown) {
        for (;;) {
          const food = bestFoodWithMatcher(sdk.getInventory(), excluded, reserveMatcher);
          if (!food) break;
          attemptedFood = true;
          noFoodShown = false;
          const r = await bot.eatFood(food);
          if (!enabled) return;
          if (r.success) {
            eats++;
            lastEatAt = now();
            resetFleeState();
            log(`[protections] HP ${player.hp}/${player.maxHp}: ate ${food.name} (+${r.hpGained})`);
            return;
          }
          failedFoodUntil.set(food.id, now() + FOOD_FAIL_COOLDOWN_MS);
          excluded.add(food.id);
          log(`[protections] HP ${player.hp}/${player.maxHp}: failed to eat ${food.name} (${r.message})`);
          if (pct > fleeAt) return;
        }
      } else if (onEatCooldown && bestFoodWithMatcher(sdk.getInventory(), excluded, reserveMatcher)) {
        // Still have food on 3-tick eat cooldown; don't flee prematurely.
        return;
      }

      if (pct > fleeAt) return;
      if (!attemptedFood || !bestFoodWithMatcher(sdk.getInventory(), excluded, reserveMatcher)) {
        if (!noFoodShown) { noFoodShown = true; log(`[protections] HP ${player.hp}/${player.maxHp} and no food`); }
      }
      const attacker = findAttacker(player, sdk, state?.tick);
      if (!attacker && !inCombat && !recentlyDamaged) {
        // The escape worked. HP can stay low for minutes, and the job may walk on.
        resetFleeState();
        return;
      }
      if (now() - lastFleeAt < fleeEveryMs) return;
      const candidates = fleeCandidates(player, attacker, fleeTiles, trail);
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
    configure: (c: ProtectionConfigureOptions) => {
      if (typeof c.eatAt === 'number' && Number.isFinite(c.eatAt)) {
        eatAt = Math.min(1, Math.max(0, c.eatAt));
      }
      if (typeof c.fleeAt === 'number' && Number.isFinite(c.fleeAt)) {
        fleeAt = Math.min(1, Math.max(0, c.fleeAt));
      }
      if (c.reserve !== undefined) {
        reserveMatcher = compileReserveMatcher(c.reserve);
      }
    },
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
