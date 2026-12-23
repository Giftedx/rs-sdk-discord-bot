// Cards that answer a question about the account: what it wears and carries, its skills, and the
// last bank and exchange that the bot saw. Plain functions from the game state to card data.
import type { BankCard, CardItem, EquipmentCard, EquipSlot, GeCard, GeOffer, InventoryCard, LiveStatusCard, NearbyCard, PrayerCard, QuestEntry, QuestsCard, ShopCard, ShopItemCard, SkillsCard, StatusCard, TradeCard } from '../cards/schema';
import type { NearbyMarker } from '../cards/route-map';
import type { SlayerTask } from '../events/slayer';
import { PRAYER_LEVELS, PRAYER_NAMES, type PlayerCombatState } from '../../vendor/rs-sdk/sdk/types';
import { skillName } from '../shared/goal';
import { hasVisible } from '../shared/sanitize';
import { normalizeName, worldKnowledge, type WorldQuest } from '../shared/world-knowledge';

export type InfoKind = 'equipment' | 'inventory' | 'bank' | 'skills' | 'quests' | 'ge' | 'shop' | 'prayer' | 'nearby' | 'trade' | 'frame' | 'xp_chart' | 'dialogue' | 'story';
export const INFO_KINDS: readonly InfoKind[] = ['equipment', 'inventory', 'bank', 'skills', 'quests', 'ge', 'shop', 'prayer', 'nearby', 'trade', 'frame', 'xp_chart', 'dialogue', 'story'];

// The words that ask for each card. The first match wins, so the narrow kinds come first.
const PICK: [InfoKind, RegExp][] = [
  ['story', /\b(?:(?:our|your) (?:story|history|party|feats)|hall of fame|who(?: has)? (?:helped|played)(?: (?:you|us))? (?:the )?most|(?:in|joined) (?:the|our) party)\b/i],
  ['dialogue', /\b(dialogues?|dialogs?|conversations?|what did .+ say)\b/i],
  ['ge', /\b(ge|grand exchange|exchange|offers?)\b/i],
  ['trade', /\b(trade|trading|traded)\b/i],
  ['shop', /\b(shop|shops|store|shopkeeper|stock)\b/i],
  ['bank', /\bbank(ed)?\b/i],
  ['frame', /\b(?:where (?:are you|you are)|screenshots?|what (?:do you|can you) see|game view|frame)\b|\bshow\s+(?:me\s+)?(?:the\s+)?game\b/i],
  ['xp_chart', /\b(xp today|recap|progress|gains?|chart)\b/i],
  ['quests', /\b(quests?|quest\s*points?|qp)\b/i],
  ['equipment', /\b(wear|wearing|worn|equip|equipped|equipment|gear|armou?r|weapons?|wield|wielding|outfit|axe|pickaxe|sword|shield|bow)\b/i],
  ['inventory', /\b(inventory|invent|inv|backpack|bag|carry|carrying|holding|gp|gold|coins?|money)\b/i],
  ['prayer', /\b(pray|praying|prayers?)\b/i],
  ['nearby', /\b(nearby|around (you|here|us)|near (you|us|here)|close by|next to you|npcs?|monsters?|players?|on the ground)\b/i],
  ['skills', /\b(skills?|stats|levels?|xp|experience|woodcutting|mining|fishing|cooking|smithing|attack|strength|defence|magic|ranged|thieving|combat|total)\b/i],
];

/** The card that a question asks for, or null. */
export function pickInfoCard(question: string): InfoKind | null {
  for (const [kind, re] of PICK) if (re.test(question)) return kind;
  return null;
}

// An instruction that asks to show something: "show bank", "check your inventory", "what's in the bank".
const SHOW = /^\s*(please\s+)?(show|display|check|see|view|look at|open|list|post|what'?s in|what is in)\b/i;

/**
 * The card that an instruction asks to see, or null. Only a show request counts: "show bank" gets
 * the bank card on its Done post, but "buy a weapon" does not get the equipment card.
 */
export function showCardKind(instruction: string): InfoKind | null {
  return SHOW.test(instruction) ? pickInfoCard(instruction) : null;
}

type NearbyTile = { x?: number; z?: number; distance: number };

/** The parts of the game state that the cards read. */
export interface InfoState {
  player: { combatLevel: number; hp?: number; maxHp?: number; worldX?: number; worldZ?: number } | null;
  skills: { name: string; level: number; baseLevel: number; experience?: number }[];
  inventory: { slot: number; id: number; name: string; count: number }[];
  equipment: { slot: number; id: number; name: string; count: number }[];
  bank?: { isOpen: boolean; items: { id: number; name: string; count: number }[] };
  ge?: { isOpen: boolean; offers: { item: number; name: string; side: 'buy' | 'sell'; quantity: number; price: number; filled: number; state: 'open' | 'completed' | 'cancelled' }[] } | null;
  combatStyle?: { currentStyle: number; known: boolean; styles: { index: number; name: string; type: string }[] };
  shop?: { isOpen: boolean; title: string; shopItems: { id: number; name: string; count: number; buyPrice: number }[] };
  prayers?: { activePrayers: boolean[]; prayerPoints: number; prayerLevel: number };
  nearbyNpcs?: (NearbyTile & {
    name: string; combatLevel: number; healthPercent: number | null;
    id?: number; index?: number; options?: string[]; inCombat?: boolean; hp?: number | null;
  })[];
  nearbyPlayers?: (NearbyTile & { name: string; combatLevel: number })[];
  groundItems?: (NearbyTile & { id: number; name: string; count: number })[];
  trade?: { isOpen: boolean; screen: 'offer' | 'confirm' | null; partner: string | null; myOffer: { id: number; name: string; count: number }[]; theirOffer: { id: number; name: string; count: number }[]; myAccepted: boolean; partnerAccepted: boolean };
}

// The wear position numbers of the game (ObjType.getWearPosId) and the slot that each fills.
const WEAR_POS: Record<number, EquipSlot> = { 0: 'head', 1: 'cape', 2: 'neck', 3: 'weapon', 4: 'body', 5: 'shield', 7: 'legs', 9: 'hands', 10: 'feet', 12: 'ring', 13: 'ammo' };

const validId = (id: unknown): number | undefined =>
  typeof id === 'number' && Number.isInteger(id) && id >= 0 && id <= 999_999 ? id : undefined;
const clampInt = (n: unknown, min: number, max: number, fallback = min): number =>
  typeof n === 'number' && Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
const item = (it: { id: number; name: string; count: number }): CardItem => {
  const id = validId(it.id);
  return { ...(id !== undefined ? { id } : {}), name: it.name, count: clampInt(it.count, 1, 2_147_483_647, 1) };
};

export function equipmentData(s: InfoState): EquipmentCard {
  const worn: EquipmentCard['worn'] = [];
  const used = new Set<EquipSlot>();
  for (const it of s.equipment) {
    const slot = WEAR_POS[it.slot];
    if (!slot || used.has(slot) || !hasVisible(it.name)) continue;
    used.add(slot);
    worn.push({ slot, ...item(it) });
  }
  const out: EquipmentCard = { worn };
  if (s.player && Number.isFinite(s.player.combatLevel) && s.player.combatLevel >= 3) {
    out.combatLevel = clampInt(s.player.combatLevel, 3, 200);
  }
  const cs = s.combatStyle;
  const style = cs?.known ? cs.styles.find(x => x.index === cs.currentStyle) : undefined;
  if (style && hasVisible(style.type) && hasVisible(style.name)) out.style = `${style.type} (${style.name})`;
  return out;
}

export function inventoryData(s: InfoState): InventoryCard {
  const seen = new Set<number>();
  const items: InventoryCard['items'] = [];
  for (const it of s.inventory) {
    if (it.slot < 0 || it.slot > 27 || seen.has(it.slot) || !hasVisible(it.name)) continue;
    seen.add(it.slot);
    items.push({ slot: it.slot, ...item(it) });
  }
  const bag: InventoryCard = { items };
  const { hp, maxHp } = s.player ?? {};
  if (hp !== undefined && maxHp !== undefined && Number.isInteger(hp) && Number.isInteger(maxHp) &&
      hp >= 0 && hp <= 255 && maxHp > 0 && maxHp <= 255) bag.health = { hp, maxHp };
  const magic = s.skills.find(k => k.name.toLowerCase() === 'magic')?.level;
  if (magic !== undefined && Number.isInteger(magic) && magic >= 0 && magic <= 126) bag.magic = magic;
  const held = validId(s.equipment.find(it => WEAR_POS[it.slot] === 'weapon')?.id);
  if (held !== undefined) bag.rightHandId = held;
  return bag;
}

function namedSkills(skills: InfoState['skills']) {
  const seen = new Set<string>();
  return skills.flatMap(skill => {
    const name = skillName(skill.name);
    if (!name || seen.has(name)) return [];
    seen.add(name);
    return [{ ...skill, name }];
  });
}

export function skillsData(s: InfoState): SkillsCard {
  const out: SkillsCard = {
    skills: namedSkills(s.skills).map(k => ({
      name: k.name,
      level: clampInt(k.level, 0, 126, 0),
      base: clampInt(k.baseLevel, 1, 126, 1),
      ...(Number.isInteger(k.baseLevel) && k.baseLevel > 0 && k.experience !== undefined &&
        Number.isInteger(k.experience) && k.experience >= 0 && k.experience <= 200_000_000
        ? { xp: k.experience } : {}),
    })),
  };
  if (s.player && Number.isFinite(s.player.combatLevel) && s.player.combatLevel >= 3) {
    out.combatLevel = clampInt(s.player.combatLevel, 3, 200);
  }
  return out;
}

/** What the bot keeps of an open bank. */
export interface BankSeen { items: CardItem[] }
/** What the bot keeps of an open exchange. */
export interface GeSeen { offers: GeOffer[] }

export function bankSeen(s: InfoState): BankSeen | null {
  if (!s.bank?.isOpen) return null;
  return { items: s.bank.items.filter(it => hasVisible(it.name) && it.count > 0).map(item) };
}

export function geSeen(s: InfoState): GeSeen | null {
  if (!s.ge?.isOpen) return null;
  return {
    offers: s.ge.offers.filter(o => hasVisible(o.name)).slice(0, 8).map(o => {
      const id = validId(o.item);
      const quantity = clampInt(o.quantity, 1, 2_147_483_647, 1);
      return {
        ...(id !== undefined ? { id } : {}),
        name: o.name,
        side: o.side === 'sell' ? 'sell' : 'buy',
        quantity,
        price: clampInt(o.price, 0, 2_147_483_647, 0),
        filled: clampInt(o.filled, 0, quantity, 0),
        state: o.state === 'completed' || o.state === 'cancelled' ? o.state : 'open',
      };
    }),
  };
}

/** The Slayer task as one fact line, or null when the game never named one. */
export function slayerLine(seen: { time: number; value: SlayerTask | null } | null, now: number): string | null {
  const task = seen?.value;
  if (!seen || !task) return null;
  const when = ago(now - seen.time);
  return task.left > 0
    ? `Slayer task: ${task.name}, ${task.left} to kill when the game last said it, ${when}. The enchanted gem gives the count now.`
    : `Slayer task: none. The last one${task.name ? ` (${task.name})` : ''} was finished ${when}.`;
}

/** A time span in words, for example "5 minutes ago". */
export function ago(ms: number): string {
  const m = Math.floor(Math.max(0, ms) / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'} ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} hour${h === 1 ? '' : 's'} ago`;
  const d = Math.floor(h / 24);
  return `${d} days ago`;
}

export const BANK_CARD_ITEMS = 80;

export function bankData(seen: BankSeen, ageMs: number): BankCard {
  return { seen: ago(ageMs), items: seen.items.slice(0, BANK_CARD_ITEMS), total: seen.items.length };
}

export function geData(seen: GeSeen, ageMs: number): GeCard {
  return { seen: ago(ageMs), offers: seen.offers };
}

/** One line of facts for the answer prompt. */
export function bankText(seen: BankSeen, ageMs: number): string {
  const list = seen.items.slice(0, 200).map(it => `${it.name} x${it.count.toLocaleString('en-US')}`).join(', ');
  return `Bank, seen ${ago(ageMs)} (${seen.items.length} different items): ${list || 'empty'}.`;
}

export function geText(seen: GeSeen, ageMs: number): string {
  const list = seen.offers.map(o => `${o.side} ${o.quantity} ${o.name} at ${o.price} gp, ${o.filled} filled, ${o.state}`).join('; ');
  return `Grand Exchange offers, seen ${ago(ageMs)}: ${list || 'none'}.`;
}

/** What the bot keeps of an open shop. */
export interface ShopSeen { title: string; items: ShopItemCard[] }
/** What the bot keeps of an open trade. */
export interface TradeSeen { partner: string; screen: 'offer' | 'confirm'; mine: CardItem[]; theirs: CardItem[]; myAccepted: boolean; theirAccepted: boolean }

export const SHOP_CARD_ITEMS = 40;

export function shopSeen(s: InfoState): ShopSeen | null {
  if (!s.shop?.isOpen) return null;
  return {
    title: hasVisible(s.shop.title) ? s.shop.title : 'Shop',
    items: s.shop.shopItems.filter(it => hasVisible(it.name)).slice(0, SHOP_CARD_ITEMS).map(it => {
      const id = validId(it.id);
      return {
        ...(id !== undefined ? { id } : {}),
        name: it.name,
        count: clampInt(it.count, 0, 2_147_483_647, 0),
        price: clampInt(it.buyPrice, 0, 2_147_483_647, 0),
      };
    }),
  };
}

export function tradeSeen(s: InfoState): TradeSeen | null {
  const t = s.trade;
  if (!t?.isOpen || !t.partner || !hasVisible(t.partner)) return null;
  return {
    partner: t.partner, screen: t.screen === 'confirm' ? 'confirm' : 'offer',
    mine: t.myOffer.filter(it => hasVisible(it.name)).slice(0, 28).map(item),
    theirs: t.theirOffer.filter(it => hasVisible(it.name)).slice(0, 28).map(item),
    myAccepted: t.myAccepted, theirAccepted: t.partnerAccepted,
  };
}

export function shopData(seen: ShopSeen, ageMs: number): ShopCard {
  return { title: seen.title, seen: ago(ageMs), items: seen.items };
}

export function tradeData(seen: TradeSeen, ageMs: number): TradeCard {
  return { ...seen, seen: ago(ageMs) };
}

// "thick_skin" becomes "Thick Skin"; the short words stay small.
const prayerTitle = (key: string) => key.split('_').map((w, i) => (i > 0 && (w === 'of' || w === 'from') ? w : w.charAt(0).toUpperCase() + w.slice(1))).join(' ');

export function prayerData(s: Pick<InfoState, 'prayers'>): PrayerCard | null {
  const p = s.prayers;
  if (!p) return null;
  const level = clampInt(p.prayerLevel, 1, 126, 1);
  const active = Array.isArray(p.activePrayers) ? p.activePrayers : [];
  return {
    points: clampInt(p.prayerPoints, 0, 255, 0), level,
    prayers: PRAYER_NAMES.map((key, i) => ({ name: prayerTitle(key), level: PRAYER_LEVELS[i] ?? 1, active: active[i] === true })),
  };
}

const NEARBY = 8;
const nearest = <T extends NearbyTile & { name: string }>(list?: T[]) =>
  (list ?? []).filter(r => hasVisible(r.name)).sort((a, b) => a.distance - b.distance).slice(0, NEARBY);
const validTile = (n?: number): n is number => n !== undefined && Number.isInteger(n) && n > 0 && n < 16384;
const validNpc = (id?: number): id is number => id !== undefined && Number.isInteger(id) && id >= 0 && id < 65536;

// Prefer a specific service over the generic Talk-to option. Fishing spots share a name
// but their available methods vary, so keep both options in the order the client reports.
function npcDetails(n: NonNullable<InfoState['nearbyNpcs']>[number]) {
  const options = Array.isArray(n.options) ? n.options : [];
  const fishing = options.filter(o => ['Net', 'Bait', 'Harpoon', 'Lure', 'Cage', 'Fish'].includes(o));
  const service = fishing.slice(0, 2).join(' / ') ||
    ['Bank', 'Trade', 'Heal', 'Teleport', 'Pay', 'Talk-to', 'Talk'].find(o => options.includes(o));
  return { ...(validNpc(n.id) ? { npcId: n.id } : {}), ...(service ? { service } : {}) };
}

// A facing target alone can be a conversation. Require the client's visible hit bar too.
export function npcOpponent(combat: PlayerCombatState | undefined, npcs: InfoState['nearbyNpcs']): LiveStatusCard['opponent'] {
  if (!combat?.inCombat || combat.targetType !== 'npc' || !Number.isInteger(combat.targetIndex) || combat.targetIndex < 0) return;
  const n = npcs?.find(row => row.index === combat.targetIndex);
  if (!n?.inCombat || !validNpc(n.id) || !hasVisible(n.name) || n.hp === 0 || n.healthPercent === null ||
      !Number.isInteger(n.healthPercent) || n.healthPercent < 0 || n.healthPercent > 100) return;
  return { npcId: n.id, name: n.name, level: clampInt(n.combatLevel, 0, 2000, 0), hpPct: n.healthPercent };
}

export function nearbyData(s: InfoState): { data: NearbyCard; markers: NearbyMarker[] } {
  const markers: NearbyMarker[] = [];
  const { worldX, worldZ } = s.player ?? {};
  function position(kind: NearbyMarker['kind'], { x, z, distance }: NearbyTile) {
    const range = { distance: clampInt(distance, 0, 200, 0) };
    if (!validTile(x) || !validTile(z) || !validTile(worldX) || !validTile(worldZ)) return range;
    if (x === worldX && z === worldZ) return { distance: 0 };
    markers.push({ kind, x, z });
    const bearing = (Math.round(Math.atan2(x - worldX, z - worldZ) * 180 / Math.PI) + 360) % 360;
    return { ...range, bearing };
  }
  // Coordinates stay in the map worker input, separate from the text shared with the agent.
  const data = {
    npcs: nearest(s.nearbyNpcs).map(n => ({
      name: n.name, level: clampInt(n.combatLevel, 0, 2_000, 0), ...position('npc', n), ...npcDetails(n),
      ...(n.healthPercent === null || n.healthPercent === undefined || !Number.isFinite(n.healthPercent) ? {} : { hpPct: clampInt(n.healthPercent, 0, 100, 0) }),
    })),
    players: nearest(s.nearbyPlayers).map(p => ({ name: p.name, level: clampInt(p.combatLevel, 0, 200, 0), ...position('player', p) })),
    items: nearest(s.groundItems).map(it => ({ ...item(it), ...position('item', it) })),
  };
  return { data, markers };
}

/** Builds a StatusCard payload from live game state, or null when player/skills are not ready. */
export function statusCardData(s: InfoState, goal: string): StatusCard | null {
  const p = s.player;
  if (!p || typeof p.maxHp !== 'number' || !Number.isFinite(p.maxHp) || p.maxHp < 1) return null;
  const skills = namedSkills(s.skills)
    .map(k => ({
      name: k.name,
      level: clampInt(k.baseLevel, 1, 126, 1),
      xp: clampInt(k.experience, 0, 200_000_000, 0),
    }));
  const items = s.inventory
    .filter(it => hasVisible(it.name) && it.count >= 1)
    .slice(0, 28)
    .map(item);
  return {
    hp: clampInt(p.hp, 0, 255, 0),
    maxHp: clampInt(p.maxHp, 1, 10_000, 1),
    goal: hasVisible(goal) ? goal.slice(0, 200) : 'Waiting for an instruction.',
    skills,
    ...(items.length > 0 ? { items } : {}),
  };
}

type QuestMeta = Pick<WorldQuest, 'name' | 'alias' | 'qp'>;

function questCatalog(given?: readonly QuestMeta[]): readonly QuestMeta[] | null {
  if (given) return given;
  try {
    return worldKnowledge().quests();
  } catch {
    return null;
  }
}

const questKey = (s: string) => normalizeName(s).replace(/^the /, '');

function resolveQuestMeta(rawName: string, byKey: Map<string, QuestMeta>): QuestMeta | undefined {
  return byKey.get(questKey(rawName));
}

function questEntries(
  finished: readonly { name: string; at: number }[],
  catalog?: readonly QuestMeta[],
): { entries: QuestEntry[]; questPoints?: number; totalQuests?: number; totalQp?: number } {
  const list = questCatalog(catalog);
  const byKey = new Map<string, QuestMeta>();
  if (list) {
    for (const q of list) {
      byKey.set(questKey(q.name), q);
      if (q.alias) byKey.set(questKey(q.alias), q);
    }
  }
  const entries = finished
    .filter(q => hasVisible(q.name))
    .map(q => {
      const meta = resolveQuestMeta(q.name, byKey);
      const entry: QuestEntry = { name: meta?.name ?? q.name };
      if (meta && Number.isFinite(meta.qp) && meta.qp >= 0) entry.qp = meta.qp;
      if (Number.isFinite(q.at) && q.at > 0) entry.date = new Date(q.at).toISOString().slice(0, 10);
      return entry;
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  let questPoints: number | undefined;
  let totalQuests: number | undefined;
  let totalQp: number | undefined;
  if (list) {
    questPoints = entries.reduce((sum, e) => sum + (e.qp ?? 0), 0);
    totalQuests = list.length;
    totalQp = list.reduce((sum, q) => sum + (Number.isFinite(q.qp) ? q.qp : 0), 0);
  }
  return { entries, questPoints, totalQuests, totalQp };
}

/** Builds a QuestsCard from the recorded finished quests and the committed quest catalog. */
export function questsData(
  finished: readonly { name: string; at: number }[],
  catalog?: readonly QuestMeta[],
): QuestsCard {
  const { entries, questPoints, totalQuests, totalQp } = questEntries(finished, catalog);
  return {
    completed: entries,
    ...(questPoints !== undefined ? { questPoints } : {}),
    ...(totalQuests !== undefined ? { totalQuests } : {}),
    ...(totalQp !== undefined ? { totalQp } : {}),
  };
}

/** One line of finished-quest facts for the answer prompt. */
export function questsText(
  finished: readonly { name: string; at: number }[],
  catalog?: readonly QuestMeta[],
): string {
  const { entries, questPoints, totalQuests, totalQp } = questEntries(finished, catalog);
  if (entries.length === 0) return 'Finished quests recorded: none yet.';
  const head = totalQuests !== undefined && questPoints !== undefined && totalQp !== undefined
    ? `Finished quests recorded (${entries.length} of ${totalQuests}, ${questPoints}/${totalQp} QP)`
    : `Finished quests recorded (${entries.length})`;
  const list = entries.map(e => (e.qp !== undefined && e.qp > 0 ? `${e.name} (${e.qp} QP)` : e.name)).join(', ');
  return `${head}: ${list}.`;
}
