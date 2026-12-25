// What the account did during a request, from the game states: where it stood, which NPCs spoke to it and
// which NPCs fell in its fights. The state before and after a request cannot show these. The outcome check
// (src/bot/request-outcome.ts) reads them.
import type { BotWorldState } from '../../vendor/rs-sdk/sdk/types';
import { createPageReader, NPC_PAGES, orderOf } from '../events/speech';

export interface Deeds {
  /** The tiles where the account stood, oldest first, at least TRAIL_GAP tiles apart. `worked`: XP came in there. `banked`: it used the bank there. `got`: a new item came in there. */
  trail: { x: number; z: number; plane: number; worked?: true; banked?: true; got?: true }[];
  /** The NPCs that spoke, by the name on the page. */
  talked: string[];
  /** Hits of the account by NPC name. */
  hit: Record<string, number>;
  /** NPCs that the account hit and that then left the world, by name. */
  felled: Record<string, number>;
}

const TRAIL_GAP = 4;
/** The trail keeps the last places. A longer one loses its start. */
export const TRAIL_MAX = 600;
const NAMES_MAX = 100;
/** An NPC that disappears farther away can be out of view and still alive. */
const VIEW_TILES = 10;

export const noDeeds = (): Deeds => ({ trail: [], talked: [], hit: {}, felled: {} });

const total = (a: Record<string, number>, b: Record<string, number>): Record<string, number> => {
  const out = { ...a };
  for (const [name, n] of Object.entries(b)) out[name] = (Object.hasOwn(out, name) ? out[name]! : 0) + n;
  return out;
};

/** The deeds of two steps of one request, in order. */
export function addDeeds(a: Deeds | undefined, b: Deeds | undefined): Deeds {
  if (!a || !b) return a ?? b ?? noDeeds();
  return {
    trail: [...a.trail, ...b.trail].slice(-TRAIL_MAX),
    talked: [...new Set([...a.talked, ...b.talked])].slice(-NAMES_MAX),
    hit: total(a.hit, b.hit),
    felled: total(a.felled, b.felled),
  };
}

type State = Pick<BotWorldState, 'tick' | 'revision' | 'player' | 'skills' | 'bank' | 'nearbyNpcs' | 'recentDialogs' | 'dialog' | 'combatEvents'>;

/**
 * Give it every state, also between requests: the client keeps old pages and hits, and only what is newer
 * than the last state belongs to the running request. `got`: the poller found a new item in this state.
 */
export function createDeedsWatcher() {
  let life: unknown;
  let pages = createPageReader();
  let mark: number | null = null;
  let plane: number | null = null;
  let xp = 0;
  let stock: string | null = null;
  let targets = new Map<number, { name: string; x: number; z: number; hit: boolean; dead: boolean }>();
  return {
    observe(s: State | null, into: { deeds?: Deeds } | null, got = false): void {
      const p = s?.player;
      if (!s || !p) return;
      // A new login starts its own ticks and NPC indexes.
      if (life !== p.lifeId) { life = p.lifeId; mark = null; targets.clear(); pages = createPageReader(); }
      const deeds = into ? into.deeds ??= noDeeds() : null;
      const newXp = (s.skills ?? []).reduce((n, k) => n + k.experience, 0);
      const worked = xp > 0 && newXp > xp;
      // A login can show a part of the skills first. That is no loss, and the rest is no gain.
      if (newXp > xp) xp = newXp;
      const items = (s.bank?.items ?? []).map(i => i.id + ' ' + i.count).join();
      // The bot can miss a short visit. New counts at a closed bank show it. The list is empty until the first visit after a login.
      const banked = s.bank?.isOpen === true || stock !== null && items !== '' && items !== stock;
      if (items || stock === null) stock = items;

      if (deeds) {
        const last = deeds.trail.at(-1);
        if (!last || last.plane !== p.level || Math.max(Math.abs(last.x - p.worldX), Math.abs(last.z - p.worldZ)) >= TRAIL_GAP) {
          deeds.trail.push({ x: p.worldX, z: p.worldZ, plane: p.level });
          if (deeds.trail.length > TRAIL_MAX) deeds.trail.shift();
        }
        if (worked) deeds.trail.at(-1)!.worked = true;
        if (banked) deeds.trail.at(-1)!.banked = true;
        if (got) deeds.trail.at(-1)!.got = true;
      }

      const now: typeof targets = new Map();
      for (const n of s.nearbyNpcs ?? []) now.set(n.index, { name: n.name, x: n.x, z: n.z, hit: targets.get(n.index)?.name === n.name && targets.get(n.index)!.hit, dead: n.healthPercent === 0 });

      let newest = mark ?? Number.NEGATIVE_INFINITY;
      const fresh = (m: Parameters<typeof orderOf>[0]): boolean => {
        const at = orderOf(m);
        if (!Number.isFinite(at)) return false;
        if (at > newest) newest = at;
        return mark !== null && at > mark;
      };
      for (const d of pages(s)) {
        const speaker = fresh(d) && NPC_PAGES.has(d.interfaceId) ? d.text?.[0]?.trim() : '';
        if (speaker && deeds && !deeds.talked.includes(speaker) && deeds.talked.length < NAMES_MAX) deeds.talked.push(speaker);
      }
      for (const e of s.combatEvents ?? []) {
        if (!fresh(e) || e.type !== 'damage_dealt' || e.targetType !== 'npc') continue;
        const was = targets.get(e.targetIndex), is = now.get(e.targetIndex);
        const npc = is ?? was;
        if (!npc) continue;
        if (is) is.hit = true;
        if (was) was.hit = true;
        if (deeds) deeds.hit = total(deeds.hit, { [npc.name]: 1 });
      }
      const fell = (name: string) => { if (deeds) deeds.felled = total(deeds.felled, { [name]: 1 }); };
      // An NPC lies with an empty health bar for some ticks before it leaves. It counts once, at the bar.
      for (const [index, is] of now) if (is.hit && is.dead && !targets.get(index)?.dead) fell(is.name);
      for (const [index, was] of targets) {
        // On another floor every NPC of the last floor is gone, and none of them fell.
        if (!was.hit || was.dead || now.has(index) || plane !== p.level) continue;
        if (Math.max(Math.abs(was.x - p.worldX), Math.abs(was.z - p.worldZ)) <= VIEW_TILES) fell(was.name);
      }
      targets = now;
      plane = p.level;
      mark = newest;
    },
  };
}
