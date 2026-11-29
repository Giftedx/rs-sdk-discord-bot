// Unified compact snapshot and shared death detection used by both event diffing and wake scheduling.
import type { BotWorldState } from '../../vendor/rs-sdk/sdk/types';

export interface CompactState {
  hp: number;
  maxHp: number;
  x: number;
  z: number;
  /** Map plane/floor (0..3). `level` is kept as an alias for older callers/snapshots. */
  plane: number;
  level?: number;
  inCombat: boolean;
  skills: Record<string, { level: number; xp: number }>;
  inventory: Record<string, number>;
  /** Worn items by name. Absent in old snapshots. */
  equipment?: Record<string, number>;
  /** The number of used inventory slots. Absent in old snapshots. */
  slots?: number;
  /** Whether the bank interface was open when this snapshot was taken. */
  bankOpen?: boolean;
  /** Sum of XP across all real skills. */
  xp?: number;
  /** The client's death signal (PlayerState.lastDeathTick): the game tick of the last death, or null. Absent on old clients. */
  deathTick?: number | null;
}

// The 2004 game has two unused skill slots, "Stat18" and "Stat19" (server engine/data/symbols/stat.sym).
// The game state lists them, but they are not skills: no card or total counts them.
export const isRealSkill = (name: string): boolean => !/^stat\d+$/i.test(name.trim());

/** Extracts the unified compact state from a world snapshot. Returns null when out of game or uninitialized. */
export function compactState(s: BotWorldState | null | undefined): CompactState | null {
  if (!s || !s.inGame || !s.player) return null;
  const p = s.player;
  if (!Number.isFinite(p.maxHp) || p.maxHp <= 0) return null;
  const skills: CompactState['skills'] = {};
  let xp = 0;
  // baseLevel is the real level; level can be boosted or drained.
  for (const k of s.skills ?? []) {
    if (!isRealSkill(k.name)) continue;
    if (!Number.isFinite(k.baseLevel) || k.baseLevel < 1 || !Number.isFinite(k.experience)) return null;
    skills[k.name] = { level: k.baseLevel, xp: k.experience };
    xp += k.experience;
  }
  if (Object.keys(skills).length === 0) return null;
  const inventory: CompactState['inventory'] = {};
  for (const it of s.inventory ?? []) inventory[it.name] = (inventory[it.name] ?? 0) + it.count;
  const equipment: Record<string, number> = {};
  for (const it of s.equipment ?? []) equipment[it.name] = (equipment[it.name] ?? 0) + it.count;
  const out: CompactState = {
    hp: p.hp,
    maxHp: p.maxHp,
    x: p.worldX,
    z: p.worldZ,
    plane: p.level,
    level: p.level,
    inCombat: !!p.combat?.inCombat,
    skills,
    inventory,
    equipment,
    slots: (s.inventory ?? []).length,
    bankOpen: !!s.bank?.isOpen,
    xp,
  };
  if (p.lastDeathTick !== undefined) out.deathTick = p.lastDeathTick;
  return out;
}

export interface DetectDeathOptions {
  /** Minimum horizontal tile jump for respawn heuristic when `spawn` is not provided (default 30). */
  jumpTiles?: number;
  /** Optional spawn point for wake-style respawn detection. */
  spawn?: { x: number; z: number; level?: number };
  /** Max Chebyshev distance from `spawn` to count as standing at spawn (default 3). */
  spawnRadius?: number;
  /** Minimum distance from `spawn` in `prev` for a spawn respawn to count (default 10). */
  respawnFromDistance?: number;
  /** Whether combat was observed recently (used with `spawn` respawn detection). */
  recentCombat?: boolean;
  /** When true, require a non-null `prev` with `prev.hp > 0` for zero-HP detection. */
  requirePrevForZeroHp?: boolean;
  /** When true and both snapshots carry `deathTick`, rely exclusively on `deathTick` advances. */
  signalExclusive?: boolean;
}

export interface DeathDetection {
  died: boolean;
  reason: 'client_tick' | 'zero_hp' | 'respawn' | null;
}

const chebyshev = (a: { x: number; z: number }, b: { x: number; z: number }) =>
  Math.max(Math.abs(a.x - b.x), Math.abs(a.z - b.z));

const statePlane = (s: CompactState): number => s.plane ?? s.level ?? 0;

/** Shared death detector combining client `lastDeathTick`, HP=0 transitions, and respawn jumps. */
export function detectDeath(
  prev: CompactState | null,
  next: CompactState,
  opts: DetectDeathOptions = {},
): DeathDetection {
  const signal = prev !== null && prev.deathTick !== undefined && next.deathTick !== undefined;
  if (signal) {
    if (next.deathTick !== null && next.deathTick !== prev.deathTick) {
      return { died: true, reason: 'client_tick' };
    }
    if (opts.signalExclusive) return { died: false, reason: null };
  }

  const zeroHp = next.maxHp > 0 && next.hp <= 0 && (prev === null ? !opts.requirePrevForZeroHp : prev.hp > 0);
  if (zeroHp) return { died: true, reason: 'zero_hp' };

  if (!signal && prev !== null) {
    if (opts.spawn) {
      const radius = opts.spawnRadius ?? 3;
      const fromDist = opts.respawnFromDistance ?? 10;
      const atSpawn = (s: CompactState) =>
        (opts.spawn!.level === undefined || statePlane(s) === opts.spawn!.level)
        && chebyshev(s, opts.spawn!) <= radius;
      if (!atSpawn(prev) && chebyshev(prev, opts.spawn) >= fromDist && atSpawn(next) && !!opts.recentCombat) {
        return { died: true, reason: 'respawn' };
      }
    } else {
      const jumpTiles = opts.jumpTiles ?? 30;
      const horizontalJump = chebyshev(prev, next) >= jumpTiles;
      const jump = horizontalJump || (statePlane(next) !== statePlane(prev) && prev.inCombat);
      const respawned = prev.hp > 0 && prev.hp < prev.maxHp && next.hp === next.maxHp && next.maxHp > 0 && jump;
      if (respawned) return { died: true, reason: 'respawn' };
    }
  }

  return { died: false, reason: null };
}
