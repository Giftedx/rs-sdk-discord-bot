// Events come from a comparison of two state snapshots. The text of each event comes from a template, not from the AI.
import type { BotWorldState } from '../../vendor/rs-sdk/sdk/types';
import { compactState, detectDeath, isRealSkill, type CompactState } from './compact';

export { compactState, isRealSkill, type CompactState };

export interface DiffOptions {
  /**
   * Optional per-item bank count change (`afterBank - beforeBank`, negative for withdrawals)
   * over the same interval so sub-5s bank withdrawals do not emit false `item_gain` events.
   */
  bankDelta?: Record<string, number>;
}

// by: the display name of the player whose request did it. Only the posts get it, not the events table.
export type GameEvent =
  | { kind: 'level_up'; skill: string; from: number; level: number; by?: string }
  | { kind: 'total_level'; total: number; by?: string }
  // lost and killer are filled by the caller: the inventory before minus after, and the NPC that fought the player last.
  | { kind: 'death'; lost?: { name: string; count: number }[]; killer?: string }
  | { kind: 'item_gain'; items: { name: string; count: number }[] }
  | { kind: 'instruction_done'; instruction: string; outcome: string }
  // A quest ended: the server's "Quest complete!" message (src/events/quest.ts). The state has no quest name.
  | { kind: 'quest'; name?: string; by?: string };

export const TOTAL_LEVEL_STEP = 25;
// A respawn moves the player far. A walk between two snapshots does not.
export const DEATH_JUMP_TILES = 30;

export function totalLevel(s: CompactState): number {
  let t = 0;
  for (const k of Object.values(s.skills)) t += k.level;
  return t;
}

// instruction_done is not made here; the caller makes it when an instruction ends.
export function diffStates(prev: CompactState | null, next: CompactState | null, opts: DiffOptions = {}): GameEvent[] {
  if (!prev || !next) return [];
  const out: GameEvent[] = [];

  for (const [name, k] of Object.entries(next.skills)) {
    const before = prev.skills[name];
    if (before && before.level >= 1 && k.level > before.level) {
      out.push({ kind: 'level_up', skill: name, from: before.level, level: k.level });
    }
  }
  // A missing or mismatched skill list in either snapshot gives a false total, so require equal skill count
  // and initialized skills (>= 1) so initial baseLevel=0 snapshots at login cannot emit fake milestones.
  const prevSkills = Object.values(prev.skills);
  const nextSkillCount = Object.keys(next.skills).length;
  if (prevSkills.length > 0 && prevSkills.length === nextSkillCount && prevSkills.every(s => s.level >= 1)) {
    const a = totalLevel(prev);
    const b = totalLevel(next);
    if (Math.floor(b / TOTAL_LEVEL_STEP) > Math.floor(a / TOTAL_LEVEL_STEP)) {
      out.push({ kind: 'total_level', total: Math.floor(b / TOTAL_LEVEL_STEP) * TOTAL_LEVEL_STEP });
    }
  }

  // The client's own signal when both snapshots have it: lastDeathTick changes on each death.
  // It also sees a death between two snapshots. Without it, the HP and position heuristic.
  const death = detectDeath(prev, next, { jumpTiles: DEATH_JUMP_TILES, requirePrevForZeroHp: true, signalExclusive: true });
  if (death.died) out.push({ kind: 'death' });

  // Suppress item_gain while bank is open in either snapshot; otherwise adjust by known bank withdrawals.
  if (!prev.bankOpen && !next.bankOpen) {
    // An item that moves between the inventory and the equipment is no gain.
    // Only when both snapshots have the equipment: else each worn item looks new.
    const eq = prev.equipment !== undefined && next.equipment !== undefined;
    const before = held(prev, eq);
    const items: { name: string; count: number }[] = [];
    for (const [name, n] of Object.entries(held(next, eq))) {
      let gain = n - (before[name] ?? 0);
      const bankChange = opts.bankDelta?.[name];
      if (typeof bankChange === 'number' && Number.isFinite(bankChange) && bankChange < 0) {
        gain += bankChange;
      }
      if (gain >= 1) items.push({ name, count: gain });
    }
    if (items.length > 0) out.push({ kind: 'item_gain', items: items.sort((a, b) => a.name.localeCompare(b.name)) });
  }
  return out;
}

/** The inventory and the equipment together, by name. */
export function held(s: CompactState, withEquipment: boolean): Record<string, number> {
  const out = { ...s.inventory };
  if (withEquipment) for (const [name, n] of Object.entries(s.equipment ?? {})) out[name] = (out[name] ?? 0) + n;
  return out;
}

export function eventText(e: GameEvent): string {
  switch (e.kind) {
    case 'level_up':
      return `${e.skill} level ${e.level} (was ${e.from}).`;
    case 'total_level':
      return `Total level ${e.total}.`;
    case 'death': {
      const lost = e.lost && e.lost.length > 0 ? ` Lost: ${itemList(e.lost)}.` : '';
      // The killer is a guess from the game state; keep uncertainty honest without "(a guess)".
      const killer = e.killer ? ` Looks like ${e.killer} got me.` : '';
      return `💀 Oh dear, I'm dead!${killer}${lost}`;
    }
    case 'item_gain':
      return `Got ${itemList(e.items)}.`;
    case 'instruction_done':
      return `Instruction ended (${e.outcome}): ${e.instruction}`;
    case 'quest':
      return e.name ? `📜 Quest complete: ${e.name}!` : '📜 Quest complete!';
  }
}

function itemList(items: { name: string; count: number }[]): string {
  return items.map((i) => `${i.count} x ${i.name}`).join(', ');
}

/** The items in `before` and not in `after`, by name. For the death post. */
export function lostItems(before: Record<string, number>, after: Record<string, number>): { name: string; count: number }[] {
  const out: { name: string; count: number }[] = [];
  for (const [name, n] of Object.entries(before)) {
    const loss = n - (after[name] ?? 0);
    if (loss >= 1) out.push({ name, count: loss });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The name of the NPC that hit the player last, or the NPC the player fought, from one state.
 * It is a guess: the NPC can be out of the nearby list, and another NPC can have the same name.
 */
export function guessKiller(s: BotWorldState): string | undefined {
  const npcName = (index: number) => (s.nearbyNpcs ?? []).find((n) => n.index === index)?.name;
  const playerName = (index: number) => (s.nearbyPlayers ?? []).find((p) => p.index === index)?.name;
  const hasTick = typeof s.tick === 'number' && Number.isFinite(s.tick);
  const hits = (s.combatEvents ?? [])
    .filter((e) =>
      e.type === 'damage_taken'
      && (e.sourceType === 'npc' || e.sourceType === 'other_player')
      && (!hasTick || s.tick - e.tick <= 30),
    )
    .sort((a, b) => b.tick - a.tick);
  for (const h of hits) {
    const name = h.sourceType === 'other_player' ? playerName(h.sourceIndex) : npcName(h.sourceIndex);
    if (name) return name;
  }
  const c = s.player?.combat;
  if (!c || c.targetIndex < 0) return undefined;
  if (c.targetType === 'npc') return npcName(c.targetIndex);
  if (c.targetType === 'player') return playerName(c.targetIndex);
  return undefined;
}

type DeathEvent = Extract<GameEvent, { kind: 'death' }>;

/**
 * Adds the lost items and a guess of the killer to death events. At hp 0 the items can still be in
 * the inventory, so a death at hp 0 waits for the respawn (at most holdMs), and the inventory after
 * the respawn is compared with the last inventory while alive.
 */
export function createDeathEnricher(opts: { holdMs?: number; now?: () => number } = {}) {
  const holdMs = opts.holdMs ?? 60_000;
  const now = opts.now ?? Date.now;
  let alive: { state: CompactState; killer?: string } | null = null;
  let pending: { e: DeathEvent; at: number; before: CompactState | null; deathTick: number | null } | null = null;
  let lastEmittedDeathTick: number | null = null;
  const withLost = (e: DeathEvent, before: CompactState | null, after: CompactState | null): DeathEvent => {
    if (!before || !after) return e;
    const eq = before.equipment !== undefined && after.equipment !== undefined;
    const lost = lostItems(held(before, eq), held(after, eq));
    return lost.length > 0 ? { ...e, lost } : e;
  };
  const isDuplicateTick = (tick: number | null): boolean => tick !== null && tick === lastEmittedDeathTick;
  const markEmitted = (tick: number | null): void => {
    if (tick !== null) lastEmittedDeathTick = tick;
  };
  const enrich = (events: GameEvent[], s: CompactState, killerNow: string | undefined): GameEvent[] => {
    const out: GameEvent[] = [];
    const currentTick = typeof s.deathTick === 'number' ? s.deathTick : null;
    for (const e of events) {
      if (e.kind !== 'death') { out.push(e); continue; }
      if (isDuplicateTick(currentTick)) continue;
      const killer = killerNow ?? alive?.killer;
      const base: DeathEvent = killer ? { ...e, killer } : { ...e };
      const before = alive?.state ?? null;
      if (s.hp > 0) {
        out.push(withLost(base, before, s));
        markEmitted(currentTick);
      } else if (!pending || (currentTick !== null && pending.deathTick !== currentTick)) {
        if (pending && !isDuplicateTick(pending.deathTick)) {
          out.push(pending.e);
          markEmitted(pending.deathTick);
        }
        pending = { e: base, at: now(), before, deathTick: currentTick };
      }
    }
    if (pending) {
      const pendingTick = pending.deathTick ?? currentTick;
      if (isDuplicateTick(pendingTick)) {
        pending = null;
      } else if (s.hp > 0) {
        out.push(withLost(pending.e, pending.before, s));
        markEmitted(pendingTick);
        pending = null;
      } else if (now() - pending.at >= holdMs) {
        out.push(pending.e);
        markEmitted(pendingTick);
        pending = null;
      }
    }
    if (s.hp > 0 && !pending) {
      const killer = killerNow ?? (s.inCombat ? alive?.killer : undefined);
      alive = killer ? { state: s, killer } : { state: s };
    }
    return out;
  };
  enrich.flushAndReset = (): DeathEvent[] => {
    let out: DeathEvent[] = [];
    if (pending && !isDuplicateTick(pending.deathTick)) {
      out = [pending.e];
      markEmitted(pending.deathTick);
    }
    pending = null;
    alive = null;
    return out;
  };
  return enrich;
}
